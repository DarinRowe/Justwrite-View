import { App, MarkdownView, Notice, TFile, WorkspaceLeaf } from "obsidian";
import { EntryStore, type MutationStatus } from "./core/entryStore";
import type { CapturedMemo } from "./core/memoCapture";
import type { JournalConcept } from "./core/journalCapture";
import type { MemoStatusKey } from "./core/parser";
import { MemosView } from "./ui/memosView";
import type { MobileEntry } from "../ui/mobileEntry";
import { VIEW_TYPE_MEMOS, VIEW_TYPE_MEMOS_SIDEBAR } from "../types";
import type { MemoEntry, MemosPluginSettings, StreamSourceMode } from "../types";
import { t } from "../i18n";
import { normalizeBoundPath } from "../utils/path";

export interface EntryCoordinatorHost {
	app: App;
	getEntryStore: () => EntryStore;
	getSettings: () => MemosPluginSettings;
	getMobileEntry?: () => MobileEntry | undefined;
	isUnloading?: () => boolean;
}

/**
 * Deep application coordinator owning entry-mutation Notice feedback,
 * origin-aware multi-view synchronization, debounced vault refreshes,
 * idle source-cache release, and bound-file / leaf activation.
 */
export class EntryCoordinator {
	private readonly host: EntryCoordinatorHost;
	private pendingBoundFileTimer: number | null = null;
	private cacheReleaseTimer: number | null = null;
	private vaultRefreshTimer: number | null = null;
	private refreshPromise: Promise<void> | null = null;
	private refreshRequested = false;
	private disposed = false;

	constructor(host: EntryCoordinatorHost) {
		this.host = host;
	}

	private get app(): App {
		return this.host.app;
	}

	private get entryStore(): EntryStore {
		return this.host.getEntryStore();
	}

	private get settings(): MemosPluginSettings {
		return this.host.getSettings();
	}

	private isStopped(): boolean {
		return this.disposed || Boolean(this.host.isUnloading?.());
	}

	dispose(): void {
		this.disposed = true;
		if (this.vaultRefreshTimer !== null) {
			window.clearTimeout(this.vaultRefreshTimer);
			this.vaultRefreshTimer = null;
		}
		if (this.cacheReleaseTimer !== null) {
			window.clearTimeout(this.cacheReleaseTimer);
			this.cacheReleaseTimer = null;
		}
		if (this.pendingBoundFileTimer !== null) {
			window.clearTimeout(this.pendingBoundFileTimer);
			this.pendingBoundFileTimer = null;
		}
		this.entryStore.clearAllCaches();
	}

	// ---- View & workspace synchronization ----

	openViews(): MemosView[] {
		if (!this.app?.workspace) return [];
		return [
			...this.app.workspace.getLeavesOfType(VIEW_TYPE_MEMOS),
			...this.app.workspace.getLeavesOfType(VIEW_TYPE_MEMOS_SIDEBAR),
		]
			.map((leaf) => leaf.view)
			.filter((view): view is MemosView => view instanceof MemosView);
	}

	async activateView(
		boundFilePath?: string,
		leaf?: WorkspaceLeaf,
		sourceMode?: StreamSourceMode,
	): Promise<void> {
		if (this.isStopped()) return;
		const mobileEntry = this.host.getMobileEntry?.();
		if (!leaf && mobileEntry) return mobileEntry.open(sourceMode);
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
		if (!this.isStopped()) await this.app.workspace.revealLeaf(targetLeaf);
	}

	async activateSidebarView(): Promise<void> {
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

	async refreshAllViews(): Promise<void> {
		if (this.isStopped()) return;
		this.refreshRequested = true;
		if (!this.refreshPromise) {
			this.refreshPromise = this.flushViews().finally(() => {
				this.refreshPromise = null;
			});
		}
		await this.refreshPromise;
	}

	updateViewHeaders(): void {
		for (const view of this.openViews()) {
			(view.leaf as { updateHeader?: () => void }).updateHeader?.();
		}
	}

	async refreshOtherViews(origin: MemosView): Promise<void> {
		if (this.isStopped()) return;
		await Promise.all(
			this.openViews()
				.filter((view) => view !== origin)
				.map((view) => view.refreshMemoStream(false)),
		);
	}

	async refreshAfterMutation(origin?: MemosView, followNewMemo = true): Promise<void> {
		if (this.isStopped()) return;
		if (origin) {
			await Promise.all([origin.refreshMemoStream(followNewMemo), this.refreshOtherViews(origin)]);
			return;
		}
		await this.refreshAllViews();
	}

	private async flushViews(): Promise<void> {
		do {
			this.refreshRequested = false;
			await Promise.all(this.openViews().map((view) => view.refresh()));
		} while (this.refreshRequested && !this.isStopped());
	}

	clearSourceCaches(): void {
		this.entryStore.clearAllCaches();
	}

	/** Release caches whose source is no longer active in any open view after an idle grace window. */
	scheduleUnusedCacheRelease(delayMs = 30_000): void {
		if (this.isStopped()) return;
		if (this.cacheReleaseTimer !== null) {
			window.clearTimeout(this.cacheReleaseTimer);
			this.cacheReleaseTimer = null;
		}
		if (!this.app?.workspace) return;
		this.cacheReleaseTimer = window.setTimeout(() => {
			this.cacheReleaseTimer = null;
			if (this.isStopped()) return;
			const views = this.openViews();
			if (!views.some((view) => view.includesJournalSource())) {
				this.entryStore.clearJournalCache();
			}
			if (!views.some((view) => view.includesMemoSource())) {
				this.entryStore.clearMemoCache();
			}
		}, delayMs);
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

	async openJournalNote(day?: string): Promise<void> {
		try {
			const file = await this.entryStore.ensureJournalNote(day);
			await this.app.workspace.getLeaf(false).openFile(file);
		} catch (error) {
			console.error("Failed to open journal note", error);
			new Notice(t("notices.journalSaveFailed"));
		}
	}

	// ---- Storage mutations (unified Notice feedback + origin-aware refresh) ----

	async captureJournal(
		concept: JournalConcept,
		content: string,
		options: { refresh?: boolean; origin?: MemosView; timestamp?: Date; day?: string } = {},
	): Promise<string | null> {
		try {
			const filePath = await this.entryStore.captureJournal(concept, content, options.timestamp, options.day);
			if (!filePath) return null;
			if (options.refresh !== false) await this.refreshAfterMutation(options.origin);
			return filePath;
		} catch (error) {
			console.error("Failed to append journal entry", error);
			new Notice(t("notices.journalSaveFailed"));
			return null;
		}
	}

	async captureMemo(
		content: string,
		options: { refresh?: boolean; origin?: MemosView; timestamp?: Date } = {},
	): Promise<CapturedMemo | null> {
		try {
			const captured = await this.entryStore.captureMemo(content, options.timestamp);
			if (!captured) return null;
			if (options.refresh !== false) await this.refreshAfterMutation(options.origin);
			return captured;
		} catch (error) {
			console.error("Failed to append memo", error);
			new Notice(t("notices.memoUpdateFailed"));
			return null;
		}
	}

	async undoCapturedMemo(capture: CapturedMemo): Promise<"ok" | "not_found" | "conflict"> {
		const status = await this.entryStore.undoCapturedMemo(capture);
		if (status === "ok") await this.refreshAllViews();
		return status;
	}

	updateJournal(
		entry: MemoEntry,
		nextContent: string,
		options: { refresh?: boolean; origin?: MemosView } = {},
	): Promise<boolean> {
		return this.runEntryMutation(
			() => this.entryStore.updateJournal(entry, nextContent),
			{
				refresh: options.refresh,
				origin: options.origin,
				conflictNotice: entry.kind === "journal" ? "notices.journalChangedExternally" : null,
				errorNotice: "notices.journalSaveFailed",
				logLabel: "Failed to update journal entry",
			},
		);
	}

	updateMemo(
		memo: MemoEntry,
		nextContent: string,
		options: { refresh?: boolean; origin?: MemosView } = {},
	): Promise<boolean> {
		return this.runEntryMutation(
			() => this.entryStore.updateMemo(memo, nextContent),
			{
				refresh: options.refresh,
				origin: options.origin,
				conflictNotice: "notices.couldNotLocateBlock",
				errorNotice: "notices.memoUpdateFailed",
				logLabel: "Failed to update memo entry",
			},
		);
	}

	async toggleMemoStatus(
		memo: MemoEntry,
		key: MemoStatusKey,
		options: { refresh?: boolean; origin?: MemosView; onSuccess?: () => void } = {},
	): Promise<boolean> {
		const enabled = key === "archived"
			? !memo.archivedAt
			: key === "pinned"
				? !memo.pinnedAt
				: !memo.deletedAt;
		const saved = await this.runEntryMutation(
			() => this.entryStore.updateMemoStatus(memo, key, enabled),
			{
				refresh: false,
				conflictNotice: "notices.couldNotLocateBlock",
				errorNotice: "notices.memoUpdateFailed",
				logLabel: "Failed to update memo status",
			},
		);
		if (!saved) return false;
		options.onSuccess?.();
		const noticeKey = key === "archived"
			? (enabled ? "notices.memoArchived" : "notices.memoUnarchived")
			: key === "pinned"
				? (enabled ? "notices.memoPinned" : "notices.memoUnpinned")
				: (enabled ? "notices.memoDeleted" : "notices.memoRestored");
		new Notice(t(noticeKey));
		if (options.refresh !== false) {
			await this.refreshAfterMutation(options.origin);
		}
		return true;
	}

	async permanentlyDeleteMemos(
		memos: MemoEntry[],
		attachments: TFile[] = [],
		options: { origin?: MemosView; single?: boolean; onBeforeRefresh?: () => void } = {},
	): Promise<boolean> {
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
			options.onBeforeRefresh?.();
			new Notice(
				options.single
					? t("notices.memoPermanentlyDeleted")
					: t("notices.permanentlyDeleted", memos.length),
			);
			await this.refreshAfterMutation(options.origin, false);
			return true;
		} catch (error) {
			console.error("Failed to permanently delete marked memos", error);
			new Notice(t("notices.memoUpdateFailed"));
			return false;
		}
	}

	private async runEntryMutation(
		mutate: () => Promise<MutationStatus>,
		feedback: {
			refresh?: boolean;
			origin?: MemosView;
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
			if (feedback.refresh !== false) {
				await this.refreshAfterMutation(feedback.origin);
			}
			return true;
		} catch (error) {
			console.error(feedback.logLabel, error);
			new Notice(t(feedback.errorNotice));
			return false;
		}
	}

	// ---- Workspace & vault listeners ----

	scheduleBoundFileActivation(file: TFile | null): void {
		if (this.pendingBoundFileTimer !== null) {
			window.clearTimeout(this.pendingBoundFileTimer);
			this.pendingBoundFileTimer = null;
		}
		const boundPath = this.settings.boundFilePath;
		if (!file || !boundPath || normalizeBoundPath(file.path) !== normalizeBoundPath(boundPath)) return;
		this.pendingBoundFileTimer = window.setTimeout(() => {
			this.pendingBoundFileTimer = null;
			void this.handleFileOpen(file);
		}, 40);
	}

	handleVaultChange(file: unknown, oldPath?: string): void {
		if (this.isStopped()) return;
		const views = this.openViews();
		const shouldRefresh = this.entryStore.handleVaultChange(file, oldPath, {
			hasOpenJournalView: views.some((view) => view.includesJournalSource()),
			hasOpenMemoView: views.some((view) => view.includesMemoSource()),
		});
		if (!shouldRefresh) return;

		if (this.vaultRefreshTimer !== null) window.clearTimeout(this.vaultRefreshTimer);
		this.vaultRefreshTimer = window.setTimeout(() => {
			this.vaultRefreshTimer = null;
			void this.refreshAllViews();
		}, 120);
	}

	async handleFileOpen(file: TFile | null): Promise<void> {
		if (!file) return;
		const boundFilePath = normalizeBoundPath(this.settings.boundFilePath);
		if (!boundFilePath || normalizeBoundPath(file.path) !== boundFilePath) return;

		const targetLeaf = this.app.workspace.getMostRecentLeaf();
		if (!(targetLeaf?.view instanceof MarkdownView) || normalizeBoundPath(targetLeaf.view.file?.path) !== boundFilePath) return;
		await this.activateView(file.path, targetLeaf);
	}
}
