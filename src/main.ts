import { MarkdownView, Notice, Platform, Plugin, WorkspaceLeaf } from "obsidian";
import { MobileEntry } from "./ui/mobileEntry";
import { EinkModeController } from "./ui/einkMode";
import { EntryStore } from "./memos/core/entryStore";
import { EntryCoordinator } from "./memos/entryCoordinator";
import { MemosView } from "./memos/ui/memosView";
import { MemosSidebarView } from "./memos/ui/memosSidebar";
import { DEFAULT_SETTINGS, MemosSettingTab } from "./settings";
import { SettingsStore } from "./settings/settingsStore";
import { VIEW_TYPE_MEMOS, VIEW_TYPE_MEMOS_SIDEBAR } from "./types";
import type { DailyNotesConfig, MemosPluginSettings, StreamSourceMode } from "./types";
import { t } from "./i18n";
import { WechatIntegration } from "./wechat/wechatPlugin";
import { isNodeTransportAvailable } from "./wechat/http";

export default class MemosViewPlugin extends Plugin {
	settings: MemosPluginSettings = DEFAULT_SETTINGS;
	wechat = new WechatIntegration(this);
	mobileEntry?: MobileEntry;
	einkMode?: EinkModeController;
	settingTab: MemosSettingTab | null = null;
	private _entryStore: EntryStore | null = null;
	private _coordinator: EntryCoordinator | null = null;
	private _settingsStore: SettingsStore | null = null;
	private unloading = false;

	get settingsStore(): SettingsStore {
		if (!this._settingsStore) {
			this._settingsStore = new SettingsStore({
				getApp: () => this.app,
				loadData: () => this.loadData(),
				saveData: (data) => this.saveData(data),
				onEffects: async (effects) => {
					if (effects.refreshMobileEntry) this.mobileEntry?.refresh();
					if (effects.updateHeaders) this.coordinator.updateViewHeaders();
					if (effects.redrawTab) this.settingTab?.display();
					if (effects.refreshViews) await this.coordinator.refreshAllViews();
				},
			});
			this._settingsStore.current = this.settings;
		}
		return this._settingsStore;
	}

	get entryStore(): EntryStore {
		if (!this._entryStore) {
			this._entryStore = new EntryStore(this.app, () => this.settings);
		}
		return this._entryStore;
	}

	get coordinator(): EntryCoordinator {
		if (!this._coordinator) {
			this._coordinator = new EntryCoordinator({
				app: this.app,
				getEntryStore: () => this.entryStore,
				getSettings: () => this.settings,
				getMobileEntry: () => this.mobileEntry,
				isUnloading: () => this.unloading,
			});
		}
		return this._coordinator;
	}

	get dailyNotesConfig(): DailyNotesConfig | null {
		return this.entryStore.dailyNotesConfig;
	}

	set dailyNotesConfig(value: DailyNotesConfig | null) {
		this.entryStore.dailyNotesConfig = value;
	}

	async onload(): Promise<void> {
		const startingUp = !this.app.workspace.layoutReady;
		await Promise.all([this.loadSettings(), this.entryStore.loadDailyNotesConfig()]);
		if (this.unloading) return;

		this.registerView(VIEW_TYPE_MEMOS, (leaf) => new MemosView(leaf, this));
		this.registerView(VIEW_TYPE_MEMOS_SIDEBAR, (leaf) => new MemosSidebarView(leaf, this));
		this.registerHoverLinkSource(VIEW_TYPE_MEMOS, {
			display: "Justwrite-View",
			defaultMod: false,
		});

		this.addRibbonIcon("lightbulb", t("commands.openMemosView"), () => {
			void this.activateMemosView();
		});

		this.addCommand({
			id: "open-view",
			name: t("commands.openMemosView"),
			callback: () => { void this.activateMemosView(); },
		});

		this.addCommand({
			id: "open-journal-view",
			name: t("commands.openJournalView"),
			callback: () => { void this.activateMemosView(undefined, undefined, "journal"); },
		});

		this.addCommand({
			id: "open-sidebar",
			name: t("commands.openMemosSidebar"),
			callback: () => { void this.activateMemosSidebarView(); },
		});

		this.addCommand({
			id: "wechat-start",
			name: t("commands.wechatStart"),
			callback: () => { void this.wechat.start(); },
		});

		this.addCommand({
			id: "wechat-stop",
			name: t("commands.wechatStop"),
			callback: async () => {
				if (!isNodeTransportAvailable()) {
					new Notice(t("notices.wechatDesktopOnly"));
					return;
				}
				await this.wechat.stop({ notify: true });
				new Notice(t("notices.wechatStopped"));
			},
		});

		this.addCommand({
			id: "wechat-login",
			name: t("commands.wechatLogin"),
			callback: () => { this.wechat.openLogin(); },
		});

		if (isNodeTransportAvailable() && this.settings.wechat.botToken.trim()) {
			void this.wechat.start();
		}

		this.einkMode = new EinkModeController(this, undefined, () => {
			for (const view of this.coordinator.openViews()) {
				view.syncEinkMode();
			}
		});

		this.addCommand({
			id: "toggle-eink-mode",
			name: t("commands.toggleEinkMode"),
			callback: () => {
				const enabled = this.einkMode?.toggle() ?? false;
				new Notice(t(enabled ? "notices.einkModeEnabled" : "notices.einkModeDisabled"));
			},
		});

		if (Platform.isMobile) this.mobileEntry = new MobileEntry(this, startingUp);

		this.settingTab = new MemosSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);

		this.registerEvent(
			this.app.workspace.on("file-open", (file) => {
				this.coordinator.scheduleBoundFileActivation(file);
			}),
		);

		this.registerEvent(
			this.app.workspace.on("active-leaf-change", (leaf) => {
				const file = leaf?.view instanceof MarkdownView ? leaf.view.file : null;
				this.coordinator.scheduleBoundFileActivation(file);
			}),
		);

		this.app.workspace.onLayoutReady(() => {
			if (this.unloading) return;
			this.registerEvent(this.app.vault.on("create", (file) => this.coordinator.handleVaultChange(file)));
		});
		this.registerEvent(this.app.vault.on("modify", (file) => this.coordinator.handleVaultChange(file)));
		this.registerEvent(this.app.vault.on("delete", (file) => this.coordinator.handleVaultChange(file)));
		this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.coordinator.handleVaultChange(file, oldPath)));
	}

	onunload(): void {
		this.unloading = true;
		this._coordinator?.dispose();
		this._entryStore?.clearAllCaches();
		void this.wechat?.stop();

		const leaves = [
			...this.app.workspace.getLeavesOfType(VIEW_TYPE_MEMOS),
			...this.app.workspace.getLeavesOfType(VIEW_TYPE_MEMOS_SIDEBAR),
		];
		for (const leaf of leaves) {
			void leaf.setViewState({ type: "empty" });
		}
	}

	async loadSettings(): Promise<void> {
		this.settings = await this.settingsStore.load();
	}

	async saveSettings(): Promise<void> {
		this.settingsStore.current = this.settings;
		await this.settingsStore.save();
	}

	refreshSettingTab(): void {
		this.settingTab?.display();
	}

	activateMemosView(
		boundFilePath?: string,
		leaf?: WorkspaceLeaf,
		sourceMode?: StreamSourceMode,
	): Promise<void> {
		return this.coordinator.activateView(boundFilePath, leaf, sourceMode);
	}

	activateMemosSidebarView(): Promise<void> {
		return this.coordinator.activateSidebarView();
	}

	refreshAllMemosViews(): Promise<void> {
		return this.coordinator.refreshAllViews();
	}
}
