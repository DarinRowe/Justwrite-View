import { App, PluginSettingTab, Setting } from "obsidian";
import type MemosViewPlugin from "../main";
import type { StreamSourceMode } from "../types";
import { t } from "../i18n";
import { normalizeBoundPath } from "../utils/path";
import { isNodeTransportAvailable } from "../wechat/http";
import {
	DEFAULT_SETTINGS,
	normalizeTimestampFormat,
	validateCaptureTimezone,
	validateMemoFolder,
} from "./settingsStore";

export { DEFAULT_SETTINGS };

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

	display(): void {
		const { containerEl } = this;
		this.hide();
		containerEl.empty();

		const entry = this.plugin.mobileEntry;
		if (entry) {
			new Setting(containerEl)
				.setName(t("commands.openMemosView"))
				.addButton(button => button.setButtonText(t("settings.openNow")).setCta().onClick(() => {
					// Obsidian does not expose a public settings dismissal method.
					(this.app as App & { setting?: { close?: () => void } }).setting?.close?.();
					void entry.open();
				}));

			new Setting(containerEl)
				.setName(t("settings.mobileShowButton"))
				.setDesc(t("settings.mobileShowButtonDesc"))
				.addToggle(toggle => toggle.setValue(this.plugin.settings.mobileShowButton).onChange(async value => {
					this.plugin.settings.mobileShowButton = value;
					entry.refresh();
					await this.plugin.saveSettings();
				}));

			new Setting(containerEl)
				.setName(t("settings.mobileOpenOnStartup"))
				.setDesc(t("settings.mobileOpenOnStartupDesc"))
				.addToggle(toggle => toggle.setValue(this.plugin.settings.mobileOpenOnStartup).onChange(async value => {
					this.plugin.settings.mobileOpenOnStartup = value;
					await this.plugin.saveSettings();
				}));
		}

		new Setting(containerEl)
			.setName(t("settings.einkMode"))
			.setDesc(t("settings.einkModeDesc"))
			.addToggle(toggle => toggle.setValue(this.plugin.einkMode?.isEnabled() ?? false).onChange(value => {
				this.plugin.einkMode?.setEnabled(value);
			}));

		new Setting(containerEl)
			.setName(t("settings.dailyNotesPath"))
			.setDesc(this.buildDailyNotesPathDesc());

		new Setting(containerEl)
			.setName(t("settings.displayName"))
			.setDesc(t("settings.displayNameDesc"))
			.addText((text) => {
				const commit = async (value: string) => {
					const next = value.trim();
					if (next === this.plugin.settings.displayName) return;
					this.plugin.settings.displayName = next;
					await this.plugin.saveSettings();
					this.plugin.updateMemosViewHeaders();
					await this.plugin.refreshAllMemosViews();
				};
				text
					.setPlaceholder("Your name")
					.setValue(this.plugin.settings.displayName)
					.onChange((value) => this.debounceCommit("displayName", () => commit(value)));
				text.inputEl.addEventListener("change", () => this.flushOrCommit("displayName", () => commit(text.getValue())));
			});

		new Setting(containerEl)
			.setName(t("settings.shareTitle"))
			.setDesc(t("settings.shareTitleDesc"))
			.addText((text) =>
				text
					.setPlaceholder(t("settings.shareTitlePlaceholder"))
					.setValue(this.plugin.settings.shareTitle)
					.onChange(async (value) => {
						this.plugin.settings.shareTitle = value.trim();
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName(t("settings.imageEmbedStyle"))
			.setDesc(t("settings.imageEmbedStyleDesc"))
			.addDropdown((dropdown) =>
				dropdown
					.addOption("wikilink", t("settings.imageEmbedStyleWikilink"))
					.addOption("markdown", t("settings.imageEmbedStyleMarkdown"))
					.setValue(this.plugin.settings.imageEmbedStyle)
					.onChange(async (value) => {
						this.plugin.settings.imageEmbedStyle = value as "wikilink" | "markdown";
						await this.plugin.saveSettings();
					}),
			);
			
		new Setting(containerEl)
			.setName(t("settings.defaultSourceMode"))
			.setDesc(t("settings.defaultSourceModeDesc"))
			.addDropdown((dropdown) =>
				dropdown
					.addOption("memos", t("view.sourceModeMemos"))
					.addOption("journal", t("view.sourceModeJournal"))
					.addOption("all", t("view.sourceModeAll"))
					.setValue(this.plugin.settings.defaultSourceMode ?? "memos")
					.onChange(async (value) => {
						this.plugin.settings.defaultSourceMode = value as StreamSourceMode;
						await this.plugin.saveSettings();
						await this.plugin.refreshAllMemosViews();
					}),
			);

		new Setting(containerEl)
			.setName(t("settings.memoFolder"))
			.setDesc(t("settings.memoFolderDesc"))
			.addText((text) => {
				const commit = async (value: string) => {
					const folder = validateMemoFolder(value);
					if (folder === null || folder === this.plugin.settings.memoFolder) return;
					this.plugin.settings.memoFolder = folder;
					await this.plugin.saveSettings();
					await this.plugin.refreshAllMemosViews();
				};
				text.setValue(this.plugin.settings.memoFolder);
				text.inputEl.addEventListener("change", () => this.flushOrCommit("memoFolder", () => commit(text.getValue())));
			});

		new Setting(containerEl)
			.setName(t("settings.captureTimezone"))
			.setDesc(t("settings.captureTimezoneDesc"))
			.addText((text) => {
				text.setValue(this.plugin.settings.captureTimezone);
				text.inputEl.addEventListener("change", () => {
					const zone = validateCaptureTimezone(text.getValue());
					if (zone === null) {
						text.inputEl.setCustomValidity(t("settings.captureTimezoneDesc"));
						text.inputEl.reportValidity();
						return;
					}
					text.inputEl.setCustomValidity("");
					this.plugin.settings.captureTimezone = zone;
					void this.plugin.saveSettings();
				});
			});

		new Setting(containerEl)
			.setName(t("settings.timestampFormat"))
			.setDesc(t("settings.timestampFormatDesc"))
			.addText((text) => {
				const commit = async (value: string) => {
					const next = normalizeTimestampFormat(value);
					if (next === this.plugin.settings.timestampFormat) return;
					this.plugin.settings.timestampFormat = next;
					await this.plugin.saveSettings();
					await this.plugin.refreshAllMemosViews();
				};
				text
					.setPlaceholder("Time format")
					.setValue(this.plugin.settings.timestampFormat);
				text.inputEl.addEventListener("change", () => this.flushOrCommit("timestampFormat", () => commit(text.getValue())));
			});

		new Setting(containerEl)
			.setName(t("settings.boundFile"))
			.setDesc(t("settings.boundFileDesc"))
			.addText((text) =>
				text
					.setPlaceholder("Notes/inbox.md")
					.setValue(this.plugin.settings.boundFilePath)
					.onChange(async (value) => {
						this.plugin.settings.boundFilePath = normalizeBoundPath(value);
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName(t("settings.memoStoreMode"))
			.setDesc(t("settings.memoStoreModeDesc"))
			.addDropdown((dropdown) =>
				dropdown
					.addOption("daily", t("settings.memoStoreModeDaily"))
					.addOption("yearly", t("settings.memoStoreModeYearly"))
					.setValue(this.plugin.settings.memoStoreMode)
					.onChange(async (value) => {
						this.plugin.settings.memoStoreMode = value as "daily" | "yearly";
						await this.plugin.saveSettings();
						this.display();
						await this.plugin.refreshAllMemosViews();
					}),
			);

		if (this.plugin.settings.memoStoreMode === "daily") {
			new Setting(containerEl)
				.setName(t("settings.memoStoreHeading"))
				.setDesc(t("settings.memoStoreHeadingDesc"))
				.addText((text) => {
					const commit = async (value: string) => {
						const next = value.trim();
						if (next === this.plugin.settings.memoStoreHeading) return;
						this.plugin.settings.memoStoreHeading = next;
						await this.plugin.saveSettings();
					};
					text
						.setPlaceholder("## memos")
						.setValue(this.plugin.settings.memoStoreHeading)
						.onChange((value) => this.debounceCommit("memoStoreHeading", () => commit(value)));
					text.inputEl.addEventListener("change", () => this.flushOrCommit("memoStoreHeading", () => commit(text.getValue())));
				});
		}

		new Setting(containerEl)
			.setName(t("settings.memoReadMode"))
			.setDesc(t("settings.memoReadModeDesc"))
			.addDropdown((dropdown) =>
				dropdown
					.addOption("all", t("settings.memoReadModeAll"))
					.addOption("daily", t("settings.memoReadModeDaily"))
					.addOption("yearly", t("settings.memoReadModeYearly"))
					.setValue(this.plugin.settings.memoReadMode)
					.onChange(async (value) => {
						this.plugin.settings.memoReadMode = value as "all" | "daily" | "yearly";
						await this.plugin.saveSettings();
						this.display();
						await this.plugin.refreshAllMemosViews();
					}),
			);

		if (this.plugin.settings.memoReadMode === "all" || this.plugin.settings.memoReadMode === "daily") {
			new Setting(containerEl)
				.setName(t("settings.memoReadHeading"))
				.setDesc(t("settings.memoReadHeadingDesc"))
				.addText((text) => {
					const commit = async (value: string) => {
						const next = value.trim();
						if (next === this.plugin.settings.memoReadHeading) return;
						this.plugin.settings.memoReadHeading = next;
						await this.plugin.saveSettings();
						await this.plugin.refreshAllMemosViews();
					};
					text
						.setPlaceholder("## memos")
						.setValue(this.plugin.settings.memoReadHeading);
					text.inputEl.addEventListener("change", () => this.flushOrCommit("memoReadHeading", () => commit(text.getValue())));
				});
		}

		this.displayWechatSettings(containerEl);
	}

	private displayWechatSettings(containerEl: HTMLElement): void {
		// 微信收信依赖 Node 传输，移动端隐藏整块设置
		if (!isNodeTransportAvailable()) {
			return;
		}
		const wechat = this.plugin.settings.wechat;

		new Setting(containerEl).setName(t("settings.wechat.heading")).setHeading();

		const loggedIn = wechat.botToken.trim().length > 0;
		const statusSetting = new Setting(containerEl)
			.setName(t("settings.wechat.status"))
			.setDesc(loggedIn ? t("settings.wechat.loggedIn") : t("settings.wechat.notLoggedIn"));

		if (loggedIn) {
			statusSetting
				.addButton((btn) =>
					btn
						.setButtonText(t("settings.wechat.reloginButton"))
						.onClick(() => {
							this.plugin.wechat.openLogin();
						}),
				)
				.addButton((btn) =>
					btn
						.setButtonText(t("settings.wechat.logoutButton"))
						.setCta()
						.onClick(async () => {
							await this.plugin.wechat.logout();
						}),
				);
		} else {
			statusSetting.addButton((btn) =>
				btn
					.setButtonText(t("settings.wechat.loginButton"))
					.setCta()
					.onClick(() => {
						this.plugin.wechat.openLogin();
					}),
			);
		}

		new Setting(containerEl)
			.setName(t("settings.wechat.attachmentFolder"))
			.setDesc(t("settings.wechat.attachmentFolderDesc"))
			.addText((text) =>
				text
					.setPlaceholder("Attachments/wechat")
					.setValue(wechat.attachmentFolder)
					.onChange(async (value) => {
						wechat.attachmentFolder = value.trim();
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName(t("settings.wechat.articleFolder"))
			.setDesc(t("settings.wechat.articleFolderDesc"))
			.addText((text) =>
				text
					.setPlaceholder("Wechat articles")
					.setValue(wechat.articleFolder)
					.onChange(async (value) => {
						wechat.articleFolder = value.trim();
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName(t("settings.wechat.clipConfirmKeyword"))
			.setDesc(t("settings.wechat.clipConfirmKeywordDesc"))
			.addText((text) =>
				text
					.setPlaceholder("剪藏")
					.setValue(wechat.clipConfirmKeyword)
					.onChange(async (value) => {
						wechat.clipConfirmKeyword = value.trim();
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName(t("settings.wechat.autoClipPureLink"))
			.setDesc(t("settings.wechat.autoClipPureLinkDesc"))
			.addToggle((toggle) =>
				toggle
					.setValue(wechat.autoClipPureLink)
					.onChange(async (value) => {
						wechat.autoClipPureLink = value;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName(t("settings.wechat.localiseArticleImages"))
			.setDesc(t("settings.wechat.localiseArticleImagesDesc"))
			.addToggle((toggle) =>
				toggle
					.setValue(wechat.localiseArticleImages)
					.onChange(async (value) => {
						wechat.localiseArticleImages = value;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName(t("settings.wechat.saveVoiceAudio"))
			.setDesc(t("settings.wechat.saveVoiceAudioDesc"))
			.addToggle((toggle) =>
				toggle
					.setValue(wechat.saveVoiceAudio)
					.onChange(async (value) => {
						wechat.saveVoiceAudio = value;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName(t("settings.wechat.useMessageTime"))
			.setDesc(t("settings.wechat.useMessageTimeDesc"))
			.addToggle((toggle) =>
				toggle
					.setValue(wechat.useMessageTime)
					.onChange(async (value) => {
						wechat.useMessageTime = value;
						await this.plugin.saveSettings();
					}),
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
