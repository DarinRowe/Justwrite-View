import { captureMemo, type CapturedMemo, type CaptureSection } from "./memos/core/memoCapture";
import { MarkdownView, Notice, Plugin, TFile, TFolder, WorkspaceLeaf, normalizePath } from "obsidian";
import {
	normalizeMemoBody,
	serializeMemoBlock,
} from "./memos/core/parser";
import {
	buildNextMemoStatus,
	applyMemoRewrite,
	removeMarkedMemoContent,
} from "./memos/core/memoWriter";
import { captureDate } from "./memos/core/captureClock";
import { MemosView } from "./memos/ui/memosView";
import { MemosSidebarView } from "./memos/ui/memosSidebar";
import { DEFAULT_SETTINGS, MemosSettingTab } from "./settings";
import { VIEW_TYPE_MEMOS, VIEW_TYPE_MEMOS_SIDEBAR } from "./types";
import type { DailyNotesConfig, MemoEntry, MemosPluginSettings, StreamSourceMode } from "./types";
import type { MemoStatusKey } from "./memos/core/parser";
import { t } from "./i18n";
import { normalizeBoundPath } from "./utils/path";
import { readDailyNoteTemplate, renderDailyNoteTemplate } from "./dailyNotes/template";
import { WechatIntegration } from "./wechat/wechatPlugin";
import { DEFAULT_WECHAT_SETTINGS } from "./wechat/types";
import { isNodeTransportAvailable } from "./wechat/http";
import { MemoStoreCache, isMemoStorePath } from "./memos/core/memoStore";
import { JournalStoreCache } from "./memos/core/journalStore";
import { isJournalStorePath, replaceJournalBody } from "./memos/core/journalParser";
import {
	captureJournalEntry,
	formatJournalEntryLines,
	parseJustwriteConfig,
	resolveJournalHeading,
	type JournalConcept,
	type JustwriteJournalConfig,
} from "./memos/core/journalCapture";
import { loadCompatibleSettings } from "./settings/legacyMigration";

export default class MemosViewPlugin extends Plugin {
	settings: MemosPluginSettings = DEFAULT_SETTINGS;
	dailyNotesConfig: DailyNotesConfig | null = null;
	wechat = new WechatIntegration(this);
	settingTab: MemosSettingTab | null = null;
	private pendingBoundFileTimer: number | null = null;
	readonly memoStoreCache = new MemoStoreCache();
	private _journalStoreCache: JournalStoreCache | null = null;
	private _justwriteConfigCache: { path: string; mtime: number; size: number; value: JustwriteJournalConfig } | null = null;
	private cacheReleaseTimer: number | null = null;
	private vaultRefreshTimer: number | null = null;
	private refreshPromise: Promise<void> | null = null;
	private refreshRequested = false;
	private unloading = false;

	async onload(): Promise<void> {
		await this.loadSettings();
		await this.loadDailyNotesConfig();

		this.registerView(
			VIEW_TYPE_MEMOS,
			(leaf) => new MemosView(leaf, this),
		);
		this.registerView(
			VIEW_TYPE_MEMOS_SIDEBAR,
			(leaf) => new MemosSidebarView(leaf, this),
		);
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
			callback: () => {
				void this.activateMemosView();
			},
		});

		this.addCommand({
			id: "open-journal-view",
			name: t("commands.openJournalView"),
			callback: () => {
				void this.activateMemosView(undefined, undefined, "journal");
			},
		});

		this.addCommand({
			id: "open-sidebar",
			name: t("commands.openMemosSidebar"),
			callback: () => {
				void this.activateMemosSidebarView();
			},
		});

		this.addCommand({
			id: "wechat-start",
			name: t("commands.wechatStart"),
			callback: () => {
				void this.wechat.start();
			},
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
			callback: () => {
				this.wechat.openLogin();
			},
		});

		if (
		isNodeTransportAvailable() &&
		this.settings.wechat.botToken.trim()
	) {
		void this.wechat.start();
	}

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

		this.registerEvent(this.app.vault.on("create", (file) => this.handleVaultChange(file)));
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
		this.memoStoreCache.clear();
		this._journalStoreCache?.clear();
		this._journalStoreCache = null;
		this._justwriteConfigCache = null;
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
		const rawData = await loadCompatibleSettings(this.app, this) as Partial<MemosPluginSettings> & {
			boundFilePaths?: string[];
			maxMemos?: number;
		};
		const { boundFilePaths, wechat: rawWechat, ...restData } = rawData;
		// maxMemos 设置已废弃,删除遗留字段避免回写
		delete restData.maxMemos;
		const migratedBoundFilePath =
			restData.boundFilePath ??
			(boundFilePaths && boundFilePaths.length ? boundFilePaths[0] : "");
		const data = Object.assign({}, DEFAULT_SETTINGS, restData, {
			boundFilePath: migratedBoundFilePath,
		});
		const rawSourceMode = data.defaultSourceMode;
		const defaultSourceMode: StreamSourceMode =
			rawSourceMode === "journal" || rawSourceMode === "all" ? rawSourceMode : "memos";
		this.settings = {
			...data,
			defaultSourceMode,
			boundFilePath: normalizeBoundPath(data.boundFilePath),
			wechat: { ...DEFAULT_WECHAT_SETTINGS, ...(rawWechat ?? {}) },
		};
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	async activateMemosView(
		boundFilePath?: string,
		leaf?: WorkspaceLeaf,
		sourceMode?: StreamSourceMode,
	): Promise<void> {
		// 未指定 leaf 时优先复用已存在的视图,避免出现重复的 memos-view
		let targetLeaf: WorkspaceLeaf | null = leaf ?? null;
		if (!targetLeaf) {
			const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_MEMOS);
			targetLeaf = existing[0] ?? this.app.workspace.getLeaf(false);
		}
		if (!targetLeaf) {
			new Notice(t("notices.noWorkspaceLeaf"));
			return;
		}

		const existingState = targetLeaf.view instanceof MemosView ? targetLeaf.view.getState() : undefined;
		const resolvedSourceMode = sourceMode ?? existingState?.sourceMode;
		const nextState: Record<string, unknown> = {};
		if (boundFilePath !== undefined) nextState.boundFilePath = boundFilePath;
		if (resolvedSourceMode !== undefined) nextState.sourceMode = resolvedSourceMode;
		await targetLeaf.setViewState({
			type: VIEW_TYPE_MEMOS,
			active: true,
			state: nextState,
		});
		void this.app.workspace.revealLeaf(targetLeaf);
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

	/** 微信登录状态等外部变化后刷新设置界面；未打开时重建无副作用。 */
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

	getJournalStoreCache(): JournalStoreCache {
		if (!this._journalStoreCache) {
			this._journalStoreCache = new JournalStoreCache();
		}
		return this._journalStoreCache;
	}

	clearJournalStoreCache(): void {
		this._journalStoreCache?.clear();
		this._journalStoreCache = null;
		this._justwriteConfigCache = null;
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
				this.clearJournalStoreCache();
			}
			if (!this.hasOpenMemoView()) {
				this.memoStoreCache.clear();
			}
		}, delayMs);
	}

	invalidateMemoFile(path: string): void {
		this.memoStoreCache.invalidate(path);
		this._journalStoreCache?.invalidate(path);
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

		await leaf.openFile(file, {
			eState: {
				line,
				mode: "source",
			},
		});
	}

	async openSourceFileAtHeading(path: string, heading: string): Promise<void> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) {
			new Notice(t("notices.sourceFileNoLongerExists"));
			return;
		}

		await this.app.workspace.openLinkText(`${file.basename}#${heading}`, file.path, false);
	}

	async loadDailyNotesConfig(): Promise<void> {
		const configPath = normalizePath(`${this.app.vault.configDir}/daily-notes.json`);
		try {
			const raw = await this.app.vault.adapter.read(configPath);
			const parsed = JSON.parse(raw) as Partial<DailyNotesConfig>;
			this.dailyNotesConfig = {
				folder: (parsed.folder ?? "").trim(),
				format: (parsed.format ?? "YYYY-MM-DD").trim(),
				template: parsed.template,
			};
		} catch (error) {
			this.dailyNotesConfig = null;
			console.error("Failed to read daily-notes config", error);
		}
	}

	getDailyNotesFolder(): string {
		return this.dailyNotesConfig?.folder ?? "";
	}

	getDailyNotesFormat(): string {
		return this.dailyNotesConfig?.format?.trim() || "YYYY-MM-DD";
	}

	getMemoFolder(): string {
		return this.settings.memoFolder?.trim() || this.getDailyNotesFolder();
	}

	/** Exclude memoReadHeading from journal cards only when Memos and Journal share the same folder. */
	getJournalExcludedHeading(): string {
		const memoFolder = this.getMemoFolder().trim().replace(/^\/+|\/+$/g, "");
		const journalFolder = this.getDailyNotesFolder().trim().replace(/^\/+|\/+$/g, "");
		return memoFolder === journalFolder ? this.settings.memoReadHeading.trim() : "";
	}

	getTodayJournalNotePath(timezone?: string): string {
		const folder = this.getDailyNotesFolder().trim().replace(/^\/+|\/+$/g, "");
		const now = captureDate(new Date(), timezone || this.settings.captureTimezone);
		const fileName = this.formatDateByPattern(now, this.getDailyNotesFormat());
		return normalizePath(folder ? `${folder}/${fileName}.md` : `${fileName}.md`);
	}

	async loadJustwriteConfig(): Promise<JustwriteJournalConfig> {
		const folder = this.getDailyNotesFolder().trim().replace(/^\/+|\/+$/g, "");
		const candidates = folder && folder !== "Journal"
			? [normalizePath(`${folder}/_justwrite_config.md`), "Journal/_justwrite_config.md"]
			: ["Journal/_justwrite_config.md"];
		let file: TFile | null = null;
		for (const candidate of candidates) {
			const found = this.app.vault.getAbstractFileByPath(candidate);
			if (found instanceof TFile) {
				file = found;
				break;
			}
		}
		if (!file) {
			this._justwriteConfigCache = null;
			return parseJustwriteConfig("");
		}
		const cached = this._justwriteConfigCache;
		if (cached && cached.path === file.path && cached.mtime === file.stat.mtime && cached.size === file.stat.size) {
			return cached.value;
		}
		try {
			const raw = await this.app.vault.cachedRead(file);
			const value = parseJustwriteConfig(raw);
			this._justwriteConfigCache = { path: file.path, mtime: file.stat.mtime, size: file.stat.size, value };
			return value;
		} catch {
			return parseJustwriteConfig("");
		}
	}

	async appendJournalEntry(
		concept: JournalConcept,
		content: string,
		options: { refresh?: boolean; timestamp?: Date } = {},
	): Promise<string | null> {
		const normalized = normalizeMemoBody(content);
		if (!normalized) {
			return null;
		}

		try {
			const config = await this.loadJustwriteConfig();
			const timezone = this.settings.captureTimezone || config.timezone;
			const now = captureDate(options.timestamp ?? new Date(), timezone);
			const timeLabel = this.formatTimeByPattern(now, "HH:mm");
			const { items, separator } = formatJournalEntryLines(concept, normalized, timeLabel);
			if (!items.length) {
				return null;
			}

			const folder = this.getDailyNotesFolder().trim().replace(/^\/+|\/+$/g, "");
			const fileName = this.formatDateByPattern(now, this.getDailyNotesFormat());
			const filePath = normalizePath(folder ? `${folder}/${fileName}.md` : `${fileName}.md`);
			const heading = resolveJournalHeading(concept, config);
			const templatePath = this.dailyNotesConfig?.template;
			const template = async (): Promise<string> => (
				templatePath
					? renderDailyNoteTemplate(await readDailyNoteTemplate(this.app, templatePath), now, fileName, true)
					: ""
			);

			this.invalidateMemoFile(filePath);
			await captureJournalEntry(this.app.vault, filePath, heading, items, separator, template);

			if (options.refresh !== false) {
				await this.refreshAllMemosViews();
			}
			return filePath;
		} catch (error) {
			console.error("Failed to append journal entry", error);
			new Notice(t("notices.journalSaveFailed"));
			return null;
		}
	}

	async openTodayJournalNote(): Promise<void> {
		await this.loadDailyNotesConfig();
		const path = this.getTodayJournalNotePath();
		let file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) {
			const parent = path.slice(0, Math.max(0, path.lastIndexOf("/")));
			if (parent && !this.app.vault.getAbstractFileByPath(parent)) {
				try {
					await this.app.vault.createFolder(parent);
				} catch {
					if (!this.app.vault.getAbstractFileByPath(parent)) throw new Error(`Failed to create folder: ${parent}`);
				}
			}
			const now = captureDate(new Date(), this.settings.captureTimezone);
			const fileName = this.formatDateByPattern(now, this.getDailyNotesFormat());
			const templatePath = this.dailyNotesConfig?.template;
			const initial = templatePath
				? renderDailyNoteTemplate(await readDailyNoteTemplate(this.app, templatePath), now, fileName, true)
				: "";
			try {
				file = await this.app.vault.create(path, initial);
			} catch {
				file = this.app.vault.getAbstractFileByPath(path);
			}
		}
		if (file instanceof TFile) {
			await this.app.workspace.getLeaf(false).openFile(file);
		}
	}

	private getMemoDateFormat(): string {
		return this.settings.memoFolder?.trim() ? "YYYY-MM-DD" : this.dailyNotesConfig?.format ?? "YYYY-MM-DD";
	}

	getTodayDailyNotePath(): string {
		if (this.settings.memoStoreMode === "yearly") {
			return this.getYearlyNotePath(captureDate(new Date(), this.settings.captureTimezone));
		}
		const folder = this.getMemoFolder();
		const fileName = this.formatDateByPattern(captureDate(new Date(), this.settings.captureTimezone), this.getMemoDateFormat());
		return normalizePath(folder ? `${folder}/${fileName}.md` : `${fileName}.md`);
	}

	private getYearlyNotePath(date: Date): string {
		const folder = this.getMemoFolder();
		const year = String(date.getUTCFullYear());
		return normalizePath(folder ? `${folder}/${year}.md` : `${year}.md`);
	}

	private getYearlyDayHeading(date: Date): string {
		const year = date.getUTCFullYear();
		const month = String(date.getUTCMonth() + 1).padStart(2, "0");
		const day = String(date.getUTCDate()).padStart(2, "0");
		const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
		return `## ${year}-${month}-${day} ${weekdays[date.getUTCDay()]}`;
	}

	async appendMemoToToday(
		content: string,
		options: { refresh?: boolean; timestamp?: Date } = {},
	): Promise<CapturedMemo | null> {
		const normalized = normalizeMemoBody(content);
		if (!normalized) {
			return null;
		}

		try {
			const now = captureDate(options.timestamp ?? new Date(), this.settings.captureTimezone);
			const timestampLabel = this.formatTimeByPattern(now, this.settings.timestampFormat);
			const payload = serializeMemoBlock(normalized, timestampLabel);

			let filePath: string;
			let section: CaptureSection;
			let template = (): Promise<string> => Promise.resolve("");
			if (this.settings.memoStoreMode === "yearly") {
				filePath = this.getYearlyNotePath(now);
				section = {mode: "yearly", year: String(now.getUTCFullYear()), heading: this.getYearlyDayHeading(now)};
			} else {
				const useTemplate = !this.settings.memoFolder?.trim();
				if (useTemplate) await this.loadDailyNotesConfig();
				const folder = this.getMemoFolder();
				const fileName = this.formatDateByPattern(now, this.getMemoDateFormat());
				filePath = normalizePath(folder ? folder + "/" + fileName + ".md" : fileName + ".md");
				section = {mode: "daily", heading: this.settings.memoStoreHeading.trim()};
				if (useTemplate) {
					const templatePath = this.dailyNotesConfig?.template;
					template = async () => renderDailyNoteTemplate(await readDailyNoteTemplate(this.app, templatePath), now, fileName, true);
				}
			}
			this.invalidateMemoFile(filePath);
			await captureMemo(this.app.vault, filePath, section, payload, template);

			if (options.refresh !== false) {
				await this.refreshAllMemosViews();
			}
			return { filePath, payload, section };
		} catch (error) {
			console.error("Failed to append memo", error);
			new Notice(t("notices.memoUpdateFailed"));
			return null;
		}
	}

	async updateJournalEntry(
		entry: MemoEntry,
		nextContent: string,
		options: { refresh?: boolean } = {},
	): Promise<boolean> {
		if (entry.kind !== "journal") {
			return false;
		}
		const normalized = normalizeMemoBody(nextContent);
		if (!normalized) {
			return false;
		}

		const file = this.app.vault.getAbstractFileByPath(entry.sourcePath);
		if (!(file instanceof TFile)) {
			new Notice(t("notices.sourceFileNoLongerExists"));
			return false;
		}

		try {
			const excludedHeading = this.getJournalExcludedHeading();
			let saved = false;
			let conflict = false;
			await this.app.vault.process(file, (raw) => {
				const next = replaceJournalBody(raw, entry.content, normalized, excludedHeading);
				if (next === null) {
					conflict = true;
					return raw;
				}
				saved = true;
				return next;
			});

			if (conflict) {
				new Notice(t("notices.journalChangedExternally"));
				return false;
			}
			if (!saved) {
				return false;
			}

			this.invalidateMemoFile(entry.sourcePath);
			if (options.refresh !== false) {
				await this.refreshAllMemosViews();
			}
			return true;
		} catch (error) {
			console.error("Failed to update journal entry", error);
			new Notice(t("notices.journalSaveFailed"));
			return false;
		}
	}

	async updateMemoEntry(
		memo: MemoEntry,
		nextContent: string,
		options: { refresh?: boolean } = {},
	): Promise<boolean> {
		const normalized = normalizeMemoBody(nextContent);
		if (!normalized) {
			return false;
		}

		try {
			const result = await applyMemoRewrite(
				this.app,
				memo,
				this.settings.timestampFormat,
				(parsedBlock) => serializeMemoBlock(normalized, parsedBlock.timestampLabel, {
					deletedAt: parsedBlock.deletedAt,
					archivedAt: parsedBlock.archivedAt,
					pinnedAt: parsedBlock.pinnedAt,
				}),
			);
			if (!result) {
				return false;
			}

			this.invalidateMemoFile(memo.sourcePath);
			if (options.refresh !== false) {
				await this.refreshAllMemosViews();
			}
			return true;
		} catch (error) {
			console.error("Failed to update memo entry", error);
			new Notice(t("notices.memoUpdateFailed"));
			return false;
		}
	}

	async deleteMemoEntry(memo: MemoEntry, options: { refresh?: boolean } = {}): Promise<boolean> {
		return this.updateMemoStatus(memo, "deleted", !memo.deletedAt, options);
	}

	async archiveMemoEntry(memo: MemoEntry, options: { refresh?: boolean } = {}): Promise<boolean> {
		return this.updateMemoStatus(memo, "archived", !memo.archivedAt, options);
	}

	async pinMemoEntry(memo: MemoEntry, options: { refresh?: boolean } = {}): Promise<boolean> {
		return this.updateMemoStatus(memo, "pinned", !memo.pinnedAt, options);
	}

	async permanentlyDeleteMarkedMemos(memos: MemoEntry[], attachments: TFile[] = []): Promise<boolean> {
		const memoGroups = new Map<string, MemoEntry[]>();
		memos.forEach((memo) => {
			const currentGroup = memoGroups.get(memo.sourcePath) ?? [];
			currentGroup.push(memo);
			memoGroups.set(memo.sourcePath, currentGroup);
		});

		try {
			for (const [sourcePath, groupMemos] of memoGroups.entries()) {
				const file = this.app.vault.getAbstractFileByPath(sourcePath);
				if (!(file instanceof TFile)) continue;
				await this.app.vault.process(file, raw => {
					const next = removeMarkedMemoContent(raw, groupMemos, this.settings.timestampFormat);
					if (next === null) throw new Error("Deleted memo changed; refresh before deleting");
					return next;
				});
			}

			// 将用户勾选的附件按用户删除偏好移入回收站(FileManager 会遵循「删除文件」设置)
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

	private async updateMemoStatus(memo: MemoEntry, key: MemoStatusKey, enabled: boolean, options: { refresh?: boolean } = {}): Promise<boolean> {
		try {
			const result = await applyMemoRewrite(
				this.app,
				memo,
				this.settings.timestampFormat,
				(parsedBlock) => {
					if (parsedBlock.deletedAt !== memo.deletedAt || parsedBlock.archivedAt !== memo.archivedAt || parsedBlock.pinnedAt !== memo.pinnedAt) return null;
					const nextStatus = buildNextMemoStatus(parsedBlock, key, enabled);
					return serializeMemoBlock(parsedBlock.content, parsedBlock.timestampLabel, nextStatus);
				},
			);
			if (!result) return false;

			this.invalidateMemoFile(memo.sourcePath);
			if (options.refresh !== false) {
				await this.refreshAllMemosViews();
			}
			return true;
		} catch (error) {
			console.error("Failed to update memo status", error);
			new Notice(t("notices.memoUpdateFailed"));
			return false;
		}
	}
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
		if (this.unloading || !(file instanceof TFile || file instanceof TFolder)) {
			return;
		}
		const isFolder = file instanceof TFolder;
		if (this._justwriteConfigCache && (
			file.path === this._justwriteConfigCache.path ||
			oldPath === this._justwriteConfigCache.path ||
			(isFolder && this._justwriteConfigCache.path.startsWith(`${file.path}/`))
		)) {
			this._justwriteConfigCache = null;
		}
		this.memoStoreCache.invalidate(file.path, isFolder);
		this._journalStoreCache?.invalidate(file.path, isFolder);
		if (oldPath) {
			this.memoStoreCache.invalidate(oldPath, isFolder);
			this._journalStoreCache?.invalidate(oldPath, isFolder);
		}
		const configuredFolder = this.getMemoFolder().trim();
		const folder = configuredFolder.replace(/^\/+|\/+$/g, "");
		const memoRelevant = (path: string): boolean => isFolder
			? !folder || path === folder || path.startsWith(`${folder}/`) || folder.startsWith(`${path}/`)
			: isMemoStorePath(path, folder, this.settings.memoReadMode) && path !== this.settings.boundFilePath;
		const matchesMemo = Boolean(configuredFolder) && (memoRelevant(file.path) || (Boolean(oldPath) && memoRelevant(oldPath!)));

		let matchesJournal = false;
		if (!matchesMemo && this.hasOpenJournalView()) {
			const configuredJournalFolder = this.getDailyNotesFolder().trim();
			const journalFolder = configuredJournalFolder.replace(/^\/+|\/+$/g, "");
			const journalFormat = this.getDailyNotesFormat();
			const journalRelevant = (path: string): boolean => isFolder
				? !journalFolder || path === journalFolder || path.startsWith(`${journalFolder}/`) || journalFolder.startsWith(`${path}/`)
				: isJournalStorePath(path, journalFolder, journalFormat) && path !== this.settings.boundFilePath;
			matchesJournal = journalRelevant(file.path) || (Boolean(oldPath) && journalRelevant(oldPath!));
		}

		if (!matchesMemo && !matchesJournal) return;

		if (this.vaultRefreshTimer !== null) window.clearTimeout(this.vaultRefreshTimer);
		this.vaultRefreshTimer = window.setTimeout(() => {
			this.vaultRefreshTimer = null;
			void this.refreshAllMemosViews();
		}, 120);
	}

	private async handleFileOpen(file: TFile | null): Promise<void> {
		if (!file) {
			return;
		}

		const boundFilePath = normalizeBoundPath(this.settings.boundFilePath);
		if (!boundFilePath || normalizeBoundPath(file.path) !== boundFilePath) {
			return;
		}

		const targetLeaf = this.findLeafForFile(file.path);
		if (!targetLeaf || targetLeaf.view.getViewType() === VIEW_TYPE_MEMOS) {
			return;
		}

		await this.activateMemosView(file.path, targetLeaf);
	}

	private formatDateByPattern(date: Date, pattern: string): string {
		const year = String(date.getUTCFullYear());
		const month = String(date.getUTCMonth() + 1).padStart(2, "0");
		const day = String(date.getUTCDate()).padStart(2, "0");
		return pattern
			.replace(/YYYY/g, year)
			.replace(/MM/g, month)
			.replace(/DD/g, day);
	}

	private formatTimeByPattern(date: Date, pattern: string): string {
		const hours = String(date.getUTCHours()).padStart(2, "0");
		const minutes = String(date.getUTCMinutes()).padStart(2, "0");
		const seconds = String(date.getUTCSeconds()).padStart(2, "0");
		return (pattern || "HH:mm")
			.replace(/HH/g, hours)
			.replace(/mm/g, minutes)
			.replace(/ss/g, seconds);
	}

	private findLeafForFile(path: string): WorkspaceLeaf | null {
		const normalizedPath = normalizeBoundPath(path);

		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			if (
				leaf.view instanceof MarkdownView &&
				normalizeBoundPath(leaf.view.file?.path) === normalizedPath
			) {
				return leaf;
			}
		}

		return null;
	}
}
