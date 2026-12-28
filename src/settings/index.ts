import { App, PluginSettingTab, Setting } from "obsidian";
import type MemosViewPlugin from "../main";
import type { MemosPluginSettings } from "../types";
import type { WechatSettings } from "../wechat/types";
import { t } from "../i18n";
import { isNodeTransportAvailable } from "../wechat/http";
import { DEFAULT_SETTINGS, type SettingsChangeEffects } from "./settingsStore";

export { DEFAULT_SETTINGS };

type TopLevelSettingKey = keyof Omit<MemosPluginSettings, "wechat">;
type BooleanSettingKey = "mobileShowButton" | "mobileOpenOnStartup";
type StringSettingKey = Exclude<TopLevelSettingKey, BooleanSettingKey>;
type WechatBooleanKey = "autoClipPureLink" | "localiseArticleImages" | "saveVoiceAudio" | "useMessageTime";
type WechatStringKey = Exclude<keyof WechatSettings, WechatBooleanKey>;

interface TextBindingOptions {
	placeholder?: string;
	debounce?: boolean;
	invalidMessage?: string;
}

export class MemosSettingTab extends PluginSettingTab {
	plugin: MemosViewPlugin;
	private pendingTimers = new Map<string, number>();

	constructor(app: App, plugin: MemosViewPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	private debounceCommit(key: string, fn: () => void | Promise<void>, delayMs = 300): void {
		const prev = this.pendingTimers.get(key);
		if (prev !== undefined) window.clearTimeout(prev);
		this.pendingTimers.set(key, window.setTimeout(() => {
			this.pendingTimers.delete(key);
			void fn();
		}, delayMs));
	}

	private flushOrCommit(key: string, fn: () => void | Promise<void>): void {
		const prev = this.pendingTimers.get(key);
		if (prev !== undefined) {
			window.clearTimeout(prev);
			this.pendingTimers.delete(key);
		}
		void fn();
	}

	hide(): void {
		for (const timer of this.pendingTimers.values()) window.clearTimeout(timer);
		this.pendingTimers.clear();
	}

	private bindToggle(setting: Setting, key: BooleanSettingKey): void {
		setting.addToggle((toggle) =>
			toggle.setValue(this.plugin.settings[key]).onChange(async (value) => {
				await this.plugin.settingsStore.update(key, value);
			}),
		);
	}

	private bindDropdown(setting: Setting, key: StringSettingKey, options: Array<[string, string]>): void {
		setting.addDropdown((dropdown) => {
			for (const [value, label] of options) dropdown.addOption(value, label);
			dropdown.setValue(this.plugin.settings[key]).onChange(async (value) => {
				await this.plugin.settingsStore.update(key, value);
			});
		});
	}

	private bindText(setting: Setting, key: StringSettingKey, options: TextBindingOptions = {}): void {
		setting.addText((text) => {
			if (options.placeholder) text.setPlaceholder(options.placeholder);
			text.setValue(this.plugin.settings[key]);
			const commit = async (value: string) => {
				const result = await this.plugin.settingsStore.update(key, value);
				this.syncInputValidity(text.inputEl, result, options.invalidMessage);
			};
			if (options.debounce) {
				text.onChange((value) => this.debounceCommit(key, () => commit(value)));
			}
			text.inputEl.addEventListener("change", () => this.flushOrCommit(key, () => commit(text.getValue())));
		});
	}

	private bindWechatToggle(setting: Setting, key: WechatBooleanKey): void {
		setting.addToggle((toggle) =>
			toggle.setValue(this.plugin.settings.wechat[key]).onChange(async (value) => {
				await this.plugin.settingsStore.updateWechat(key, value);
			}),
		);
	}

	private bindWechatText(setting: Setting, key: WechatStringKey, options: TextBindingOptions = {}): void {
		setting.addText((text) => {
			if (options.placeholder) text.setPlaceholder(options.placeholder);
			text.setValue(this.plugin.settings.wechat[key]);
			const commit = async (value: string) => {
				const result = await this.plugin.settingsStore.updateWechat(key, value);
				this.syncInputValidity(text.inputEl, result, options.invalidMessage);
			};
			if (options.debounce) {
				text.onChange((value) => this.debounceCommit(`wechat.${key}`, () => commit(value)));
			}
			text.inputEl.addEventListener("change", () => this.flushOrCommit(`wechat.${key}`, () => commit(text.getValue())));
		});
	}

	private syncInputValidity(inputEl: HTMLInputElement, result: SettingsChangeEffects, invalidMessage?: string): void {
		if (!invalidMessage) return;
		if (result.invalid) {
			inputEl.setCustomValidity(invalidMessage);
			inputEl.reportValidity();
		} else {
			inputEl.setCustomValidity("");
		}
	}

	display(): void {
		const { containerEl } = this;
		this.hide();
		containerEl.empty();

		const entry = this.plugin.mobileEntry;
		if (entry) {
			new Setting(containerEl)
				.setName(t("commands.openMemosView"))
				.addButton((button) =>
					button.setButtonText(t("settings.openNow")).setCta().onClick(() => {
						// Obsidian does not expose a public settings dismissal method.
						(this.app as App & { setting?: { close?: () => void } }).setting?.close?.();
						void entry.open();
					}),
				);

			this.bindToggle(
				new Setting(containerEl).setName(t("settings.mobileShowButton")).setDesc(t("settings.mobileShowButtonDesc")),
				"mobileShowButton",
			);
			this.bindToggle(
				new Setting(containerEl).setName(t("settings.mobileOpenOnStartup")).setDesc(t("settings.mobileOpenOnStartupDesc")),
				"mobileOpenOnStartup",
			);
		}

		new Setting(containerEl)
			.setName(t("settings.einkMode"))
			.setDesc(t("settings.einkModeDesc"))
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.einkMode?.isEnabled() ?? false).onChange((value) => {
					this.plugin.einkMode?.setEnabled(value);
				}),
			);

		new Setting(containerEl)
			.setName(t("settings.dailyNotesPath"))
			.setDesc(this.buildDailyNotesPathDesc());

		this.bindText(
			new Setting(containerEl).setName(t("settings.displayName")).setDesc(t("settings.displayNameDesc")),
			"displayName",
			{ placeholder: "Your name", debounce: true },
		);

		this.bindText(
			new Setting(containerEl).setName(t("settings.shareTitle")).setDesc(t("settings.shareTitleDesc")),
			"shareTitle",
			{ placeholder: t("settings.shareTitlePlaceholder"), debounce: true },
		);

		this.bindDropdown(
			new Setting(containerEl).setName(t("settings.imageEmbedStyle")).setDesc(t("settings.imageEmbedStyleDesc")),
			"imageEmbedStyle",
			[
				["wikilink", t("settings.imageEmbedStyleWikilink")],
				["markdown", t("settings.imageEmbedStyleMarkdown")],
			],
		);

		this.bindDropdown(
			new Setting(containerEl).setName(t("settings.defaultSourceMode")).setDesc(t("settings.defaultSourceModeDesc")),
			"defaultSourceMode",
			[
				["memos", t("view.sourceModeMemos")],
				["journal", t("view.sourceModeJournal")],
				["all", t("view.sourceModeAll")],
			],
		);

		this.bindText(
			new Setting(containerEl).setName(t("settings.memoFolder")).setDesc(t("settings.memoFolderDesc")),
			"memoFolder",
		);

		this.bindText(
			new Setting(containerEl).setName(t("settings.captureTimezone")).setDesc(t("settings.captureTimezoneDesc")),
			"captureTimezone",
			{ invalidMessage: t("settings.captureTimezoneDesc") },
		);

		this.bindText(
			new Setting(containerEl).setName(t("settings.timestampFormat")).setDesc(t("settings.timestampFormatDesc")),
			"timestampFormat",
			{ placeholder: "Time format" },
		);

		this.bindText(
			new Setting(containerEl).setName(t("settings.boundFile")).setDesc(t("settings.boundFileDesc")),
			"boundFilePath",
			{ placeholder: "Notes/inbox.md", debounce: true },
		);

		this.bindDropdown(
			new Setting(containerEl).setName(t("settings.memoStoreMode")).setDesc(t("settings.memoStoreModeDesc")),
			"memoStoreMode",
			[
				["daily", t("settings.memoStoreModeDaily")],
				["yearly", t("settings.memoStoreModeYearly")],
			],
		);

		if (this.plugin.settings.memoStoreMode === "daily") {
			this.bindText(
				new Setting(containerEl).setName(t("settings.memoStoreHeading")).setDesc(t("settings.memoStoreHeadingDesc")),
				"memoStoreHeading",
				{ placeholder: "## memos", debounce: true },
			);
		}

		this.bindDropdown(
			new Setting(containerEl).setName(t("settings.memoReadMode")).setDesc(t("settings.memoReadModeDesc")),
			"memoReadMode",
			[
				["all", t("settings.memoReadModeAll")],
				["daily", t("settings.memoReadModeDaily")],
				["yearly", t("settings.memoReadModeYearly")],
			],
		);

		if (this.plugin.settings.memoReadMode === "all" || this.plugin.settings.memoReadMode === "daily") {
			this.bindText(
				new Setting(containerEl).setName(t("settings.memoReadHeading")).setDesc(t("settings.memoReadHeadingDesc")),
				"memoReadHeading",
				{ placeholder: "## memos" },
			);
		}

		this.displayWechatSettings(containerEl);
	}

	private displayWechatSettings(containerEl: HTMLElement): void {
		// 微信收信依赖 Node 传输，移动端隐藏整块设置
		if (!isNodeTransportAvailable()) return;
		const wechat = this.plugin.settings.wechat;

		new Setting(containerEl).setName(t("settings.wechat.heading")).setHeading();

		const loggedIn = wechat.botToken.trim().length > 0;
		const statusSetting = new Setting(containerEl)
			.setName(t("settings.wechat.status"))
			.setDesc(loggedIn ? t("settings.wechat.loggedIn") : t("settings.wechat.notLoggedIn"));

		if (loggedIn) {
			statusSetting
				.addButton((btn) =>
					btn.setButtonText(t("settings.wechat.reloginButton")).onClick(() => {
						this.plugin.wechat.openLogin();
					}),
				)
				.addButton((btn) =>
					btn.setButtonText(t("settings.wechat.logoutButton")).setCta().onClick(async () => {
						await this.plugin.wechat.logout();
					}),
				);
		} else {
			statusSetting.addButton((btn) =>
				btn.setButtonText(t("settings.wechat.loginButton")).setCta().onClick(() => {
					this.plugin.wechat.openLogin();
				}),
			);
		}

		this.bindWechatText(
			new Setting(containerEl).setName(t("settings.wechat.attachmentFolder")).setDesc(t("settings.wechat.attachmentFolderDesc")),
			"attachmentFolder",
			{ placeholder: "Attachments/wechat", debounce: true, invalidMessage: t("settings.wechat.attachmentFolderDesc") },
		);

		this.bindWechatText(
			new Setting(containerEl).setName(t("settings.wechat.articleFolder")).setDesc(t("settings.wechat.articleFolderDesc")),
			"articleFolder",
			{ placeholder: "Wechat articles", debounce: true, invalidMessage: t("settings.wechat.articleFolderDesc") },
		);

		this.bindWechatText(
			new Setting(containerEl).setName(t("settings.wechat.clipConfirmKeyword")).setDesc(t("settings.wechat.clipConfirmKeywordDesc")),
			"clipConfirmKeyword",
			{ placeholder: "剪藏", debounce: true },
		);

		this.bindWechatToggle(
			new Setting(containerEl).setName(t("settings.wechat.autoClipPureLink")).setDesc(t("settings.wechat.autoClipPureLinkDesc")),
			"autoClipPureLink",
		);
		this.bindWechatToggle(
			new Setting(containerEl).setName(t("settings.wechat.localiseArticleImages")).setDesc(t("settings.wechat.localiseArticleImagesDesc")),
			"localiseArticleImages",
		);
		this.bindWechatToggle(
			new Setting(containerEl).setName(t("settings.wechat.saveVoiceAudio")).setDesc(t("settings.wechat.saveVoiceAudioDesc")),
			"saveVoiceAudio",
		);
		this.bindWechatToggle(
			new Setting(containerEl).setName(t("settings.wechat.useMessageTime")).setDesc(t("settings.wechat.useMessageTimeDesc")),
			"useMessageTime",
		);
	}

	private buildDailyNotesPathDesc(): DocumentFragment {
		const folder = this.plugin.entryStore.getDailyNotesFolder();
		const text = folder
			? t("settings.dailyNotesPathValue", folder)
			: t("settings.dailyNotesPathEmpty");
		const frag = document.createDocumentFragment();
		text.split("\n").forEach((line, i) => {
			if (i > 0) frag.createEl("br");
			frag.appendText(line);
		});
		return frag;
	}
}
