import { MobileEntry } from "./ui/mobileEntry";
import { EinkModeController } from "./ui/einkMode";
import { MarkdownView, Notice, Platform, Plugin, TFile, WorkspaceLeaf } from "obsidian";
import { EntryStore, type MutationStatus } from "./memos/core/entryStore";
import type { CapturedMemo } from "./memos/core/memoCapture";
import type { JournalConcept } from "./memos/core/journalCapture";
import type { MemoStatusKey } from "./memos/core/parser";
import { MemosView } from "./memos/ui/memosView";
import { MemosSidebarView } from "./memos/ui/memosSidebar";
import { DEFAULT_SETTINGS, MemosSettingTab } from "./settings";
import { loadValidatedSettings } from "./settings/settingsStore";
import { VIEW_TYPE_MEMOS, VIEW_TYPE_MEMOS_SIDEBAR } from "./types";
import type { DailyNotesConfig, MemoEntry, MemosPluginSettings, StreamSourceMode } from "./types";
import { t } from "./i18n";
import { normalizeBoundPath } from "./utils/path";
import { WechatIntegration } from "./wechat/wechatPlugin";
import { isNodeTransportAvailable } from "./wechat/http";

export default class MemosViewPlugin extends Plugin {
	settings: MemosPluginSettings = DEFAULT_SETTINGS;
	wechat = new WechatIntegration(this);
	mobileEntry?: MobileEntry;
	einkMode?: EinkModeController;
	settingTab: MemosSettingTab | null = null;
	private _entryStore: EntryStore | null = null;
	private pendingBoundFileTimer: number | null = null;
	private cacheReleaseTimer: number | null = null;
	private vaultRefreshTimer: number | null = null;
	private refreshPromise: Promise<void> | null = null;
	private refreshRequested = false;
	private unloading = false;

	get entryStore(): EntryStore {
		if (!this._entryStore) {
			this._entryStore = new EntryStore(this.app, () => this.settings);
		}
		return this._entryStore;
	}

	get dailyNotesConfig(): DailyNotesConfig | null {
		return this.entryStore.dailyNotesConfig;
	}

	set dailyNotesConfig(value: DailyNotesConfig | null) {
		this.entryStore.dailyNotesConfig = value;
	}

	async onload(): Promise<void> {
		const startingUp = !this.app.workspace.layoutReady;
		await this.loadSettings();
		await this.entryStore.loadDailyNotesConfig();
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
			for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_MEMOS)) {
				if (leaf.view instanceof MemosView) leaf.view.syncEinkMode();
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
				this.scheduleBoundFileActivation(file);
			}),
		);

		this.registerEvent(
			this.app.workspace.on("active-leaf-change", (leaf) => {
				const file = leaf?.view instanceof MarkdownView ? leaf.view.file : null;
				this.scheduleBoundFileActivation(file);
			}),
		);

		this.app.workspace.onLayoutReady(() => {
			if (this.unloading) return;
			this.registerEvent(this.app.vault.on("create", (file) => this.handleVaultChange(file)));
		});
		this.registerEvent(this.app.vault.on("modify", (file) => this.handleVaultChange(file)));
		this.registerEvent(this.app.vault.on("delete", (file) => this.handleVaultChange(file)));
		this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.handleVaultChange(file, oldPath)));
	}

	onunload(): void {
		this.unloading = true;
		if (this.vaultRefreshTimer !== null) window.clearTimeout(this.vaultRefreshTimer);
		if (this.cacheReleaseTimer !== null) {
			window.clearTimeout(this.cacheReleaseTimer);
			this.cacheReleaseTimer = null;
		}
		this._entryStore?.clearAllCaches();
		if (this.pendingBoundFileTimer !== null) {
			window.clearTimeout(this.pendingBoundFileTimer);
			this.pendingBoundFileTimer = null;
		}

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
		this.settings = await loadValidatedSettings(this.app, this);
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	async activateMemosView(
		boundFilePath?: string,
		leaf?: WorkspaceLeaf,
		sourceMode?: StreamSourceMode,
	): Promise<void> {
		if (this.unloading) return;
		if (!leaf && this.mobileEntry) return this.mobileEntry.open(sourceMode);
		let targetLeaf: WorkspaceLeaf | null = leaf ?? null;
		if (!targetLeaf) {
			const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_MEMOS);
			targetLeaf = existing[0] ?? this.app.workspace.getLeaf(false);
		}
		if (!targetLeaf) {
			new Notice(t("notices.noWorkspaceLeaf"));
			return;
		}

		if (targetLeaf.view instanceof MemosView && boundFilePath === undefined) {
			if (sourceMode) targetLeaf.view.setSourceMode(sourceMode);
			await this.app.workspace.revealLeaf(targetLeaf);
			return;
		}
		const nextState: Record<string, unknown> = {};
		if (boundFilePath !== undefined) nextState.boundFilePath = boundFilePath;
		if (sourceMode !== undefined) nextState.sourceMode = sourceMode;
		await targetLeaf.setViewState({
			type: VIEW_TYPE_MEMOS,
			active: true,
			state: nextState,
		});
		if (!this.unloading) await this.app.workspace.revealLeaf(targetLeaf);
	}

	async activateMemosSidebarView(): Promise<void> {
		const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_MEMOS_SIDEBAR);
		const targetLeaf = existing[0] ?? this.app.workspace.getRightLeaf(false);
		if (!targetLeaf) {
			new Notice(t("notices.noWorkspaceLeaf"));
			return;
		}

		await targetLeaf.setViewState({
			type: VIEW_TYPE_MEMOS_SIDEBAR,
			active: true,
		});
		void this.app.workspace.revealLeaf(targetLeaf);
	}

	refreshSettingTab(): void {
		this.settingTab?.display();
	}

	async refreshAllMemosViews(): Promise<void> {
		if (this.unloading) return;
		this.refreshRequested = true;
		if (!this.refreshPromise) {
			this.refreshPromise = this.flushMemosViews().finally(() => { this.refreshPromise = null; });
		}
		await this.refreshPromise;
	}

	private openMemosViews(): MemosView[] {
		return [...this.app.workspace.getLeavesOfType(VIEW_TYPE_MEMOS), ...this.app.workspace.getLeavesOfType(VIEW_TYPE_MEMOS_SIDEBAR)]
			.map(leaf => leaf.view).filter((view): view is MemosView => view instanceof MemosView);
	}

	updateMemosViewHeaders(): void {
		for (const view of this.openMemosViews()) {
			(view.leaf as { updateHeader?: () => void }).updateHeader?.();
		}
	}

	async refreshOtherMemosViews(origin: MemosView): Promise<void> {
		if (this.unloading) return;
		await Promise.all(this.openMemosViews().filter(view => view !== origin).map(view => view.refreshMemoStream(false)));
	}

	private async flushMemosViews(): Promise<void> {
		do {
			this.refreshRequested = false;
			await Promise.all(this.openMemosViews().map(view => view.refresh()));
		} while (this.refreshRequested && !this.unloading);
	}

	clearSourceCaches(): void {
		this.entryStore.clearAllCaches();
	}

	/** Release caches whose source is no longer active in any open view after an idle grace window. */
	scheduleUnusedCacheRelease(delayMs = 30_000): void {
		if (this.unloading) return;
		if (this.cacheReleaseTimer !== null) {
			window.clearTimeout(this.cacheReleaseTimer);
			this.cacheReleaseTimer = null;
		}
		if (!this.app?.workspace) return;
		this.cacheReleaseTimer = window.setTimeout(() => {
			this.cacheReleaseTimer = null;
			if (this.unloading) return;
			if (!this.hasOpenJournalView()) {
				this.entryStore.clearJournalCache();
			}
			if (!this.hasOpenMemoView()) {
				this.entryStore.clearMemoCache();
			}
		}, delayMs);
	}

	async openSourceFile(path: string): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) {
			new Notice(t("notices.sourceFileNoLongerExists"));
			return;
		}
		await this.app.workspace.getLeaf(true).openFile(file);
	}

	async openSourceFileAtLine(path: string, line: number): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) {
			new Notice(t("notices.sourceFileNoLongerExists"));
			return;
		}
		const leaf = this.app.workspace.getLeaf(false);
		if (!leaf) {
			new Notice(t("notices.noWorkspaceLeaf"));
			return;
		}
		await leaf.openFile(file, { eState: { line, mode: "source" } });
	}

	async openSourceFileAtHeading(path: string, heading: string): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) {
			new Notice(t("notices.sourceFileNoLongerExists"));
			return;
		}
		await this.app.workspace.openLinkText(`${file.basename}#${heading}`, file.path, false);
	}

	async openJournalNote(day?: string): Promise<void> {
		try {
			const file = await this.entryStore.ensureJournalNote(day);
			await this.app.workspace.getLeaf(false).openFile(file);
		} catch (error) {
			console.error("Failed to open journal note", error);
			new Notice(t("notices.journalSaveFailed"));
		}
	}

	// ---- Storage mutations (UI Notice feedback + view refresh over EntryStore) ----

	async appendJournalEntry(
		concept: JournalConcept,
		content: string,
		options: { refresh?: boolean; timestamp?: Date; day?: string } = {},
	): Promise<string | null> {
		try {
			const filePath = await this.entryStore.captureJournal(concept, content, options.timestamp, options.day);
			if (!filePath) return null;
			if (options.refresh !== false) await this.refreshAllMemosViews();
			return filePath;
		} catch (error) {
			console.error("Failed to append journal entry", error);
			new Notice(t("notices.journalSaveFailed"));
			return null;
		}
	}

	async appendMemoToToday(
		content: string,
		options: { refresh?: boolean; timestamp?: Date } = {},
	): Promise<CapturedMemo | null> {
		try {
			const captured = await this.entryStore.captureMemo(content, options.timestamp);
			if (!captured) return null;
			if (options.refresh !== false) await this.refreshAllMemosViews();
			return captured;
		} catch (error) {
			console.error("Failed to append memo", error);
			new Notice(t("notices.memoUpdateFailed"));
			return null;
		}
	}

	async undoCapturedMemo(capture: CapturedMemo): Promise<"ok" | "not_found" | "conflict"> {
		const status = await this.entryStore.undoCapturedMemo(capture);
		if (status === "ok") await this.refreshAllMemosViews();
		return status;
	}

	updateJournalEntry(
		entry: MemoEntry,
		nextContent: string,
		options: { refresh?: boolean } = {},
	): Promise<boolean> {
		return this.runEntryMutation(
			() => this.entryStore.updateJournal(entry, nextContent),
			{
				refresh: options.refresh,
				conflictNotice: entry.kind === "journal" ? "notices.journalChangedExternally" : null,
				errorNotice: "notices.journalSaveFailed",
				logLabel: "Failed to update journal entry",
			},
		);
	}

	updateMemoEntry(
		memo: MemoEntry,
		nextContent: string,
		options: { refresh?: boolean } = {},
	): Promise<boolean> {
		return this.runEntryMutation(
			() => this.entryStore.updateMemo(memo, nextContent),
			{
				refresh: options.refresh,
				conflictNotice: "notices.couldNotLocateBlock",
				errorNotice: "notices.memoUpdateFailed",
				logLabel: "Failed to update memo entry",
			},
		);
	}

	deleteMemoEntry(memo: MemoEntry, options: { refresh?: boolean } = {}): Promise<boolean> {
		return this.updateMemoStatus(memo, "deleted", !memo.deletedAt, options);
	}

	archiveMemoEntry(memo: MemoEntry, options: { refresh?: boolean } = {}): Promise<boolean> {
		return this.updateMemoStatus(memo, "archived", !memo.archivedAt, options);
	}

	pinMemoEntry(memo: MemoEntry, options: { refresh?: boolean } = {}): Promise<boolean> {
		return this.updateMemoStatus(memo, "pinned", !memo.pinnedAt, options);
	}

	async permanentlyDeleteMarkedMemos(memos: MemoEntry[], attachments: TFile[] = []): Promise<boolean> {
		try {
			const status = await this.entryStore.permanentlyDeleteMemos(memos);
			if (status !== "ok") {
				new Notice(t("notices.memoUpdateFailed"));
				return false;
			}
			for (const attachment of attachments) {
				try {
					await this.app.fileManager.trashFile(attachment);
				} catch (error) {
					console.error("Failed to trash attachment", attachment.path, error);
				}
			}
			await this.refreshAllMemosViews();
			return true;
		} catch (error) {
			console.error("Failed to permanently delete marked memos", error);
			new Notice(t("notices.memoUpdateFailed"));
			return false;
		}
	}

	private updateMemoStatus(
		memo: MemoEntry,
		key: MemoStatusKey,
		enabled: boolean,
		options: { refresh?: boolean } = {},
	): Promise<boolean> {
		return this.runEntryMutation(
			() => this.entryStore.updateMemoStatus(memo, key, enabled),
			{
				refresh: options.refresh,
				conflictNotice: "notices.couldNotLocateBlock",
				errorNotice: "notices.memoUpdateFailed",
				logLabel: "Failed to update memo status",
			},
		);
	}

	private async runEntryMutation(
		mutate: () => Promise<MutationStatus>,
		feedback: {
			refresh?: boolean;
			conflictNotice: "notices.journalChangedExternally" | "notices.couldNotLocateBlock" | null;
			errorNotice: "notices.journalSaveFailed" | "notices.memoUpdateFailed";
			logLabel: string;
		},
	): Promise<boolean> {
		try {
			const status = await mutate();
			if (status === "not_found") {
				new Notice(t("notices.sourceFileNoLongerExists"));
				return false;
			}
			if (status === "conflict") {
				if (feedback.conflictNotice) new Notice(t(feedback.conflictNotice));
				return false;
			}
			if (status !== "ok") return false;
			if (feedback.refresh !== false) await this.refreshAllMemosViews();
			return true;
		} catch (error) {
			console.error(feedback.logLabel, error);
			new Notice(t(feedback.errorNotice));
			return false;
		}
	}

	// ---- Workspace & vault listeners ----

	private scheduleBoundFileActivation(file: TFile | null): void {
		if (this.pendingBoundFileTimer !== null) {
			window.clearTimeout(this.pendingBoundFileTimer);
			this.pendingBoundFileTimer = null;
		}
		if (!file || !this.settings.boundFilePath || normalizeBoundPath(file.path) !== normalizeBoundPath(this.settings.boundFilePath)) return;
		this.pendingBoundFileTimer = window.setTimeout(() => {
			this.pendingBoundFileTimer = null;
			void this.handleFileOpen(file);
		}, 40);
	}

	private hasOpenJournalView(): boolean {
		if (!this.app?.workspace) return false;
		return this.openMemosViews().some((view) => view.includesJournalSource());
	}

	private hasOpenMemoView(): boolean {
		if (!this.app?.workspace) return false;
		return this.openMemosViews().some((view) => view.includesMemoSource());
	}

	private handleVaultChange(file: unknown, oldPath?: string): void {
		if (this.unloading) return;
		const views = this.openMemosViews();
		const shouldRefresh = this.entryStore.handleVaultChange(file, oldPath, {
			hasOpenJournalView: views.some(view => view.includesJournalSource()),
			hasOpenMemoView: views.some(view => view.includesMemoSource()),
		});
		if (!shouldRefresh) return;

		if (this.vaultRefreshTimer !== null) window.clearTimeout(this.vaultRefreshTimer);
		this.vaultRefreshTimer = window.setTimeout(() => {
			this.vaultRefreshTimer = null;
			void this.refreshAllMemosViews();
		}, 120);
	}

	private async handleFileOpen(file: TFile | null): Promise<void> {
		if (!file) return;
		const boundFilePath = normalizeBoundPath(this.settings.boundFilePath);
		if (!boundFilePath || normalizeBoundPath(file.path) !== boundFilePath) return;

		const targetLeaf = this.app.workspace.getMostRecentLeaf();
		if (!(targetLeaf?.view instanceof MarkdownView) || normalizeBoundPath(targetLeaf.view.file?.path) !== boundFilePath) return;
		await this.activateMemosView(file.path, targetLeaf);
	}
}
