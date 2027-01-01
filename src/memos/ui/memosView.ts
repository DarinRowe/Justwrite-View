import { Component, ItemView, Menu, Notice, Platform, Scope, TFile, WorkspaceLeaf, setIcon, type ViewStateResult } from "obsidian";
import type MemosViewPlugin from "../../main";
import { VIEW_TYPE_MEMOS, VIEW_TYPE_MEMOS_SIDEBAR } from "../../types";
import type { MemosSortOrder } from "../core/viewModel";
import type { MemoStatusKey } from "../core/parser";
import { StreamState, type StreamTransitionResult } from "../core/streamState";
import { t } from "../../i18n";
import type { MemoEntry, MemosViewState, StreamSourceMode } from "../../types";
import type { JournalConcept } from "../core/journalCapture";
import { openMemoShareModal } from "../share";
import { type RichEditorHost } from "../../editor/memoEditor";
import { MemosRandomWalkModal } from "./modals/randomWalkModal";
import { PermanentDeleteModal } from "./modals/permanentDeleteModal";
import { ConfirmModal } from "./modals/confirmModal";
import { VoiceRecorder } from "./voiceRecorder";
import { MemoComposer } from "./memoComposer";
import { InlineEditSession } from "./inlineEditSession";
import { MemosSidebarPanel } from "./memosSidebarPanel";
import { MemoStream } from "./memoStream";
import { populateMemoCardBody, type MemoCardActions } from "./memoCardRenderer";
import { isEinkModeActive } from "../../ui/einkMode";
import {
	loadComposerDraft,
	loadInlineEditDraft,
	saveComposerDraft,
	saveInlineEditDraft,
	type DraftScope,
} from "../core/draftStore";

const MEMOS_PAGE_SIZE = 50;

export interface MemosViewOptions {
	compact?: boolean;
	defaultSortOrder?: MemosSortOrder;
}

export class MemosView extends ItemView {
	private plugin: MemosViewPlugin;
	private readonly compactMode: boolean;
	private state: MemosViewState = {};
	private _streamState: StreamState | null = null;
	get streamState(): StreamState {
		if (!this._streamState) {
			this._streamState = new StreamState(MEMOS_PAGE_SIZE);
		}
		return this._streamState;
	}
	private _memoStream: MemoStream | null = null;
	get memoStream(): MemoStream {
		if (!this._memoStream) {
			this._memoStream = new MemoStream({
				compact: Boolean(this.compactMode),
				pageSize: MEMOS_PAGE_SIZE,
				parentComponent: this,
			});
		}
		return this._memoStream;
	}
	private get memoStreamContainerEl(): HTMLElement | null {
		return this._memoStream?.containerEl ?? null;
	}
	private isSearchComposing = false;
	private searchDebounceTimer: number | null = null;
	private getDraftScope(): DraftScope {
		return this.compactMode ? "sidebar" : "main";
	}

	private flushAndPersistDrafts(): void {
		this._composer?.flushAndPersist();
		this._inlineEdit?.flushAndPersist();
	}

	private _composer: MemoComposer | null = null;
	get composer(): MemoComposer {
		if (!this._composer) {
			const scope = this.getDraftScope();
			this._composer = new MemoComposer({
				getSourceMode: () => this.getActiveSourceMode(),
				getSourcePath: () => this.getComposerSourcePath(),
				getRootContainer: () => this.contentEl ?? null,
				getScrollContainer: () => this.memoStreamContainerEl,
				getSavedJournalConcept: () => this.state.journalConcept,
				onJournalConceptChange: (concept) => {
					this.state = { ...this.state, journalConcept: concept };
					// Keep settingsKey aligned so changing section dropdown does not rebuild the shell.
					this.renderedSettingsKey = this.computeSettingsKey();
					this.app?.workspace?.requestSaveLayout?.();
				},
				createEditorHost: (owner) => this.createEditorHost(owner),
				saveMemo: async (content) => Boolean(await this.plugin.coordinator.captureMemo(content, { refresh: false })),
				saveJournal: async (concept, content, day) => Boolean(await this.plugin.coordinator.captureJournal(concept, content, { refresh: false, day })),
				openJournal: (day) => this.plugin.coordinator.openJournalNote(day),
				getJournalToday: () => this.plugin.entryStore.getJournalDate(),
				isVoiceBusy: () => this.voiceRecorder.busy,
				loadDraft: () => (typeof loadComposerDraft === "function" ? loadComposerDraft(this.app, scope) : null),
				saveDraft: (draft) => {
					if (typeof saveComposerDraft === "function") saveComposerDraft(this.app, scope, draft);
				},
				confirmClearDraft: (onConfirm) => {
					new ConfirmModal(this.app, t("notices.clearDraftConfirm"), onConfirm, t("view.clearDraft")).open();
				},
				onCollapseChange: (collapsed) => {
					this.shellEl?.toggleClass("is-composer-expanded", !collapsed);
				},
				afterSave: () => this.plugin.coordinator.refreshAfterMutation(this),
				scheduleTimeout: (callback, delay) => this.scheduleTimeout(callback, delay),
			});
		}
		return this._composer;
	}
	private _inlineEdit: InlineEditSession | null = null;
	get inlineEdit(): InlineEditSession {
		if (!this._inlineEdit) {
			const scope = this.getDraftScope();
			this._inlineEdit = new InlineEditSession({
				getRootContainer: () => this.contentEl ?? null,
				createEditorHost: (owner) => this.createEditorHost(owner),
				saveMemo: (entry, content) => this.plugin.coordinator.updateMemo(entry, content, { refresh: false }),
				saveJournal: (entry, content) => this.plugin.coordinator.updateJournal(entry, content, { refresh: false }),
				migrateExpandedDisclosureKey: (oldKey, nextKey) => {
					this.memoStream.migrateDisclosureKey(oldKey, nextKey);
				},
				replaceVisibleCard: (entry) => this.memoStream.replaceVisibleCard(entry),
				rerenderStream: () => this.renderFilteredMemoStream(),
				loadDraft: () => (typeof loadInlineEditDraft === "function" ? loadInlineEditDraft(this.app, scope) : null),
				saveDraft: (draft) => {
					if (typeof saveInlineEditDraft === "function") saveInlineEditDraft(this.app, scope, draft);
				},
				confirmDiscard: (onConfirm) => {
					new ConfirmModal(this.app, t("notices.discardUnsavedChangesConfirm"), onConfirm, t("notices.discardChanges")).open();
				},
				onEditingChange: (editing) => {
					this.shellEl?.toggleClass("is-inline-editing", editing);
				},
				afterSave: () => this.plugin.coordinator.refreshAfterMutation(this),
				scheduleTimeout: (callback, delay) => this.scheduleTimeout(callback, delay),
			});
		}
		return this._inlineEdit;
	}
	get inlineEditingTarget(): MemoEntry | null { return this.inlineEdit.target; }
	private _sidebarPanel: MemosSidebarPanel | null = null;
	get sidebarPanel(): MemosSidebarPanel {
		if (!this._sidebarPanel) {
			this._sidebarPanel = new MemosSidebarPanel({
				getApp: () => this.app,
				getStreamState: () => this.streamState,
				getSourceMode: () => this.getActiveSourceMode(),
				getShellOwner: () => this.shellRenderOwner,
				renderSourceModeSwitcher: (parentEl, mobile) => this.renderSourceModeSwitcher(parentEl, mobile),
				onTransition: (result, options) => this.applyStateTransition(result, options),
				onOpenDeletedMenu: (event) => this.openDeletedFilterMenu(event),
			});
		}
		return this._sidebarPanel;
	}
	private shellEl: HTMLElement | null = null;
	private mainEl: HTMLElement | null = null;
	private shellRenderOwner = new Component();
	private renderGeneration = 0;
	private renderedSettingsKey = "";
	/** 异步渲染/滚动恢复的定时器与 rAF id,在 onClose 中统一清理 */
	private pendingTimeoutIds = new Set<number>();
	private pendingFrameIds = new Set<number>();
	private isClosed = false;
	private voiceRecorder = new VoiceRecorder();

	constructor(leaf: WorkspaceLeaf, plugin: MemosViewPlugin, options: MemosViewOptions = {}) {
		super(leaf);
		this.plugin = plugin;
		this.compactMode = Boolean(options.compact);
		if (options.defaultSortOrder) {
			this.streamState.setSortOrder(options.defaultSortOrder);
		}
		this.addChild(this.shellRenderOwner);
		void this.memoStream;
	}

	getViewType(): string {
		return VIEW_TYPE_MEMOS;
	}

	getDisplayText(): string {
		return this.plugin.settings.displayName || t("view.displayName");
	}

	getIcon(): string {
		return "lightbulb";
	}

	async onOpen(): Promise<void> {
		this.containerEl.addClass("memos-view");
		this.scope = new Scope(this.app.scope);
		this.scope.register([], "Escape", event => {
			if (event.isComposing) return;
			if (this.containerEl.ownerDocument.body?.querySelector?.(".menu, .modal-container")) return;
			if (this.dismissActiveCompletion(this.containerEl.ownerDocument.activeElement)) return false;
			if (this._sidebarPanel?.isOpen) {
				this.closeSidebar();
				return false;
			}
			if (this.inlineEdit.isActive()) {
				this.inlineEdit.requestCancel();
				return false;
			}
		});
		this.registerDomEvent(window, "keydown", (event: KeyboardEvent) => {
			if (event.isComposing) return;
			if (isEscapeKey(event) && this.dismissActiveCompletion(event.target as Element)) {
				event.preventDefault();
				event.stopImmediatePropagation();
				return;
			}
			if (isEscapeKey(event) && this.inlineEdit.handleWindowEscape(event, this.containerEl)) {
				return;
			}

			if (!isSaveShortcut(event)) {
				return;
			}

			const target = event.target as HTMLElement | null;
			if (!target || !this.containerEl.contains(target)) {
				return;
			}

			const textareaEl = target.closest("textarea");
			if (!(textareaEl instanceof HTMLTextAreaElement)) {
				return;
			}

			if (!textareaEl.matches(".memos-composer-input, .memos-inline-editor-input")) {
				return;
			}

			event.preventDefault();
			event.stopPropagation();
			event.stopImmediatePropagation();
			void this.saveActiveTextareaMemo(textareaEl);
		}, { capture: true });
		this.registerDomEvent(this.containerEl, "keydown", (event: KeyboardEvent) => {
			if (event.isComposing) {
				return;
			}
			const target = event.target as HTMLElement | null;
			if (!target || !this.containerEl.contains(target)) {
				return;
			}

			const isEditableTarget =
				target.tagName === "INPUT" ||
				target.tagName === "TEXTAREA" ||
				target.tagName === "SELECT" ||
				target.isContentEditable;

			// "/" focuses search when not typing in an editable control.
			if (
				event.key === "/" &&
				!event.ctrlKey && !event.metaKey && !event.altKey &&
				!isEditableTarget
			) {
				const searchEl = this.contentEl.querySelector<HTMLInputElement>(".memos-search");
				if (searchEl) {
					event.preventDefault();
					searchEl.focus();
					searchEl.select();
				}
				return;
			}

			// Hardware PageUp/PageDown keys flip pages instantly in E-ink mode.
			if (
				(event.key === "PageDown" || event.key === "PageUp") &&
				!event.ctrlKey && !event.metaKey && !event.altKey &&
				!isEditableTarget &&
				!this._sidebarPanel?.isOpen &&
				(typeof isEinkModeActive === "function"
					? isEinkModeActive(this.containerEl.ownerDocument)
					: Boolean(this.containerEl.ownerDocument?.body?.classList?.contains?.("justwrite-eink-mode")))
			) {
				event.preventDefault();
				this._memoStream?.pageBy(event.key === "PageDown" ? 1 : -1);
				return;
			}

			if (!isEscapeKey(event)) {
				return;
			}
			if (this.containerEl.ownerDocument.body?.querySelector?.(".menu, .modal-container")) {
				return;
			}

			if (target instanceof HTMLInputElement && target.classList.contains("memos-search")) {
				event.preventDefault();
				event.stopPropagation();
				this.clearSearchDebounce();
				if (target.value || this.streamState.searchTerm) {
					target.value = "";
					this.syncSearchClearButton("");
					this.updateSearch("");
				} else {
					target.blur();
				}
				return;
			}

			if (this._sidebarPanel?.isOpen) {
				event.preventDefault();
				event.stopPropagation();
				this.closeSidebar();
				return;
			}

			if (target.closest(".memos-inline-editor")) {
				event.preventDefault();
				event.stopPropagation();
				event.stopImmediatePropagation();
				this.inlineEdit.requestCancel();
			}
		}, { capture: true });
		// Persist unsaved composer/inline drafts immediately when the app goes to background or loses focus.
		const ownerDoc = this.containerEl?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
		const ownerWin = ownerDoc?.defaultView ?? (typeof window !== "undefined" ? window : null);
		if (ownerDoc) {
			this.registerDomEvent(ownerDoc, "visibilitychange", () => {
				if (ownerDoc.visibilityState === "hidden") {
					this.flushAndPersistDrafts();
				}
			});
			if (typeof ownerDoc.addEventListener === "function") {
				const onFreeze = (): void => {
					this.flushAndPersistDrafts();
				};
				ownerDoc.addEventListener("freeze", onFreeze);
				this.register(() => ownerDoc.removeEventListener("freeze", onFreeze));
			}
		}
		if (ownerWin) {
			this.registerDomEvent(ownerWin, "pagehide", () => {
				this.flushAndPersistDrafts();
			});
			this.registerDomEvent(ownerWin, "beforeunload", () => {
				this.flushAndPersistDrafts();
			});
			this.registerDomEvent(ownerWin, "blur", () => {
				this.flushAndPersistDrafts();
			});
		}
		if (typeof this.app?.workspace?.on === "function") {
			this.registerEvent(this.app.workspace.on("quit", () => {
				this.flushAndPersistDrafts();
			}));
		}
		// Obsidian normally calls setState immediately after onOpen. A fallback
		// covers hosts opening an empty view without restoring any state.
		this.scheduleFrame(() => {
			if (this.renderGeneration === 0) void this.render();
		});
	}

	async onClose(): Promise<void> {
		this._composer?.dispose(true);
		this._inlineEdit?.dispose(true);
		this.isClosed = true;
		this.renderGeneration++;
		this.voiceRecorder.cancel();
		this.shellRenderOwner.unload();
		this.pendingTimeoutIds.forEach((id) => {
			window.clearTimeout(id);
		});
		this.pendingTimeoutIds.clear();
		this.pendingFrameIds.forEach((id) => {
			window.cancelAnimationFrame(id);
		});
		this.pendingFrameIds.clear();
		this._memoStream?.dispose();
		this._sidebarPanel?.dispose();
		this.streamState.clearEntries();
		this.contentEl.empty();
		const others = [...this.app.workspace.getLeavesOfType(VIEW_TYPE_MEMOS), ...this.app.workspace.getLeavesOfType(VIEW_TYPE_MEMOS_SIDEBAR)].some(leaf => leaf.view !== this);
		if (!others) {
			this.plugin.coordinator?.clearSourceCaches?.();
		} else {
			this.plugin.coordinator?.scheduleUnusedCacheRelease?.();
		}
	}

	/** 注册一个延迟回调,视图关闭时自动清理 */
	private scheduleTimeout(callback: () => void, delay: number): void {
		if (this.isClosed) {
			return;
		}
		const id = window.setTimeout(() => {
			this.pendingTimeoutIds.delete(id);
			if (!this.isClosed) {
				callback();
			}
		}, delay);
		this.pendingTimeoutIds.add(id);
	}

	/** 注册一个 rAF 回调,视图关闭时自动清理 */
	private scheduleFrame(callback: () => void): void {
		if (this.isClosed) {
			return;
		}
		const id = window.requestAnimationFrame(() => {
			this.pendingFrameIds.delete(id);
			if (!this.isClosed) {
				callback();
			}
		});
		this.pendingFrameIds.add(id);
	}

	async setState(state: MemosViewState, result: ViewStateResult): Promise<void> {
		this.state = state ?? {};
		this._inlineEdit?.releaseAutoRestoredForMode(this.getActiveSourceMode());
		await super.setState(state, result);
		await this.render();
	}

	getState(): MemosViewState {
		return this.state;
	}

	async refresh(): Promise<void> {
		await this.render();
	}

	syncEinkMode(): void {
		const doc = this.containerEl?.ownerDocument;
		const einkOn = typeof isEinkModeActive === "function"
			? isEinkModeActive(doc)
			: Boolean(doc?.body?.classList?.contains?.("justwrite-eink-mode"));
		if (this._composer && einkOn && !this._composer.value.trim() && !this._composer.isPreview) {
			this._composer.setCollapsed(true);
		}
	}

	getActiveSourceMode(): StreamSourceMode {
		if (this.compactMode) return "memos";
		const stateMode = this.state?.sourceMode;
		if (stateMode === "memos" || stateMode === "journal" || stateMode === "all") return stateMode;
		const defaultMode = this.plugin?.settings?.defaultSourceMode;
		return defaultMode === "journal" || defaultMode === "all" ? defaultMode : "memos";
	}

	includesJournalSource(): boolean {
		return this.getActiveSourceMode() !== "memos";
	}

	includesMemoSource(): boolean {
		return this.getActiveSourceMode() !== "journal";
	}

	setSourceMode(nextMode: StreamSourceMode): void {
		if (this.getActiveSourceMode() === nextMode || !this.inlineEdit.handleSourceModeChange(nextMode)) return;
		this._memoStream?.cancelPendingRender?.();
		// Returning to an interrupted mode must not reuse its canceled page/pagination.
		this.renderedSettingsKey = "";
		// Flush un-debounced search input so rapid type -> switch never drops the query.
		const searchInput = this.contentEl?.querySelector<HTMLInputElement>(".memos-search");
		if (searchInput && !this.isSearchComposing) {
			this.streamState.setSearch(searchInput.value);
		}
		this.state = { ...this.state, sourceMode: nextMode };
		this.streamState.applySourceMode(nextMode);
		this.composer.onSourceModeChange();
		this.resetScrollPosition();
		this.closeSidebar();
		this.app?.workspace?.requestSaveLayout?.();
		this.plugin.coordinator?.scheduleUnusedCacheRelease?.();
		void this.render();
	}

	private setJournalConcept(concept: JournalConcept): void {
		this.composer.setJournalConcept(concept);
	}

	private isCompactLayout(): boolean {
		return this.compactMode || this.isSidebarLeaf();
	}

	private computeSettingsKey(): string {
		return JSON.stringify([
			this.plugin.settings,
			this.getActiveSourceMode() === "journal" ? this.composer.journalSections : null,
			this.state,
			this.isCompactLayout(),
			new Date().toDateString(),
		]);
	}

	private async readSnapshot(): Promise<MemoEntry[]> {
		const generation = this.renderGeneration;
		const stale = () => this.isClosed || generation !== this.renderGeneration;
		const mode = this.getActiveSourceMode();
		const store = this.plugin.entryStore;
		if (mode === "journal") {
			const [journals, config] = await Promise.all([
				store.readEntries("journal", stale),
				store.loadJustwriteConfig?.(),
			]);
			if (!stale() && config?.sections?.length) {
				this.composer.updateJournalSections(config.sections);
			}
			return journals;
		}
		return store.readEntries(mode, stale);
	}

	async render(): Promise<void> {
		if (this.isClosed) return;
		const generation = ++this.renderGeneration;
		const memos = await this.readSnapshot();
		if (generation !== this.renderGeneration || this.isClosed) return;
		const settingsKey = this.computeSettingsKey();
		if (this.memoStreamContainerEl?.isConnected && settingsKey === this.renderedSettingsKey) {
			if (!this.streamState.matchesSnapshot(memos)) this.applySnapshot(memos);
			return;
		}
		this.streamState.setEntries(memos);
		this.inlineEdit.restoreDraftIfMatching(memos, this.getActiveSourceMode());
		this.renderedSettingsKey = settingsKey;
		this._composer?.rememberFocus(this.contentEl);
		this.inlineEdit.rememberFocus(this.contentEl);
		this.removeChild(this.shellRenderOwner);
		this.shellRenderOwner = new Component();
		this.addChild(this.shellRenderOwner);
		const { contentEl } = this;
		contentEl.empty();

		const shellEl = contentEl.createDiv({ cls: "memos-shell" });
		this.shellEl = shellEl;
		const isCompact = this.isCompactLayout();
		shellEl.toggleClass("is-compact", isCompact);
		shellEl.toggleClass("is-inline-editing", this.inlineEdit.isActive());
		shellEl.addEventListener("click", (event) => {
			this.inlineEdit.handleOutsideClick(event);
		});

		const sidebarOverlayEl = shellEl.createDiv({ cls: "memos-sidebar-overlay" });
		const layoutEl = shellEl.createDiv({ cls: "memos-layout" });
		const sidebarEl = layoutEl.createDiv({ cls: "memos-sidebar" });

		const mainEl = layoutEl.createDiv({ cls: "memos-main" });
		this.mainEl = mainEl;
		const mainHeaderEl = mainEl.createDiv({ cls: "memos-main-header" });
		const { bodyEl, scrollButtonEl } = this.memoStream.mount(mainEl, (callback) => this.scheduleFrame(callback));
		this.renderTopbar(mainHeaderEl, Platform.isMobile && !isCompact ? scrollButtonEl : undefined);
		this.composer.render(mainHeaderEl, this.shellRenderOwner);
		shellEl.toggleClass("is-composer-expanded", this.composer.isExpanded);
		this.bindMobileKeyboardInset(mainEl, this.shellRenderOwner, mainHeaderEl);

		const filtered = this.streamState.getFilteredEntries();
		this.sidebarPanel.mount(sidebarEl, sidebarOverlayEl, isCompact);
		this.renderMemoStream(bodyEl, filtered);
		if (this.compactMode) this.memoStream.pinScrollToBottom();
		// Newly mounted scrollers start at zero: the sticky header is already hidden.
		// Measuring it here forces layout of the entire first Markdown batch.
	}

	/**
	 * Syncs `--memos-keyboard-inset` on mobile WebViews where the soft keyboard overlays the viewport.
	 * Targets `.memos-main-header` (and active `.memos-card.is-editing`) instead of `.memos-main`
	 * so inherited custom-property invalidation never cascades through the 50–500 cards in `.memos-main-body`.
	 */
	private bindMobileKeyboardInset(mainEl: HTMLElement, owner: Component, mainHeaderEl: HTMLElement = mainEl): void {
		if (!Platform?.isMobile) return;
		if (typeof mainEl.getBoundingClientRect !== "function" || typeof mainHeaderEl.style?.setProperty !== "function") return;
		const win = mainEl.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : null);
		const vv = win?.visualViewport;
		if (!vv || typeof vv.addEventListener !== "function") return;

		let lastInset = "";
		let lastEditingCard: HTMLElement | null = null;
		let pendingFrame: number | null = null;
		const findEditingCard = (): HTMLElement | null => (
			this._inlineEdit?.isActive()
				? mainEl.querySelector?.<HTMLElement>(".memos-card.is-editing") ?? null
				: null
		);
		const applyInset = (nextInset: string): void => {
			const editingCard = findEditingCard();
			if (lastEditingCard && lastEditingCard !== editingCard) {
				lastEditingCard.style?.removeProperty("--memos-keyboard-inset");
			}
			lastEditingCard = editingCard;
			if (nextInset) {
				mainHeaderEl.style.setProperty("--memos-keyboard-inset", nextInset);
				editingCard?.style?.setProperty("--memos-keyboard-inset", nextInset);
			} else {
				mainHeaderEl.style.removeProperty("--memos-keyboard-inset");
				editingCard?.style?.removeProperty("--memos-keyboard-inset");
			}
		};
		const clearInset = (): void => {
			if (!lastInset && !lastEditingCard) return;
			lastInset = "";
			applyInset("");
		};
		const sync = (): void => {
			pendingFrame = null;
			if (!mainEl.isConnected) return;
			if (vv.scale !== undefined && Math.abs(vv.scale - 1) >= 0.05) {
				clearInset();
				return;
			}
			const rect = mainEl.getBoundingClientRect();
			if (rect.height <= 0) {
				clearInset();
				return;
			}
			const visualBottom = (vv.offsetTop ?? 0) + vv.height;
			const rawInset = Math.ceil(rect.bottom - visualBottom);
			const clampedInset = rawInset > 20
				? Math.min(rawInset, Math.max(0, Math.floor(rect.height - 140)))
				: 0;
			const nextInset = clampedInset > 0 ? `${clampedInset}px` : "";
			const activeEditingCard = findEditingCard();
			if (nextInset === lastInset && activeEditingCard === lastEditingCard) return;
			lastInset = nextInset;
			applyInset(nextInset);
		};
		const scheduleSync = (): void => {
			if (pendingFrame !== null) return;
			if (typeof win.requestAnimationFrame === "function") {
				pendingFrame = win.requestAnimationFrame(sync);
			} else {
				sync();
			}
		};
		const onViewportScroll = (): void => {
			// Skip synchronous geometry reads during normal reading/scrolling when no editable input is focused.
			const activeEl = mainEl.ownerDocument?.activeElement as HTMLElement | null;
			const isEditable = Boolean(
				activeEl
				&& (activeEl.tagName === "TEXTAREA" || activeEl.tagName === "INPUT" || activeEl.isContentEditable)
				&& mainEl.contains?.(activeEl),
			);
			if (!lastInset && !isEditable) return;
			scheduleSync();
		};

		vv.addEventListener("resize", scheduleSync);
		vv.addEventListener("scroll", onViewportScroll, { passive: true });
		mainEl.addEventListener("focusin", scheduleSync);
		mainEl.addEventListener("focusout", scheduleSync);
		owner.register(() => {
			if (pendingFrame !== null && typeof win.cancelAnimationFrame === "function") {
				win.cancelAnimationFrame(pendingFrame);
				pendingFrame = null;
			}
			vv.removeEventListener("resize", scheduleSync);
			vv.removeEventListener("scroll", onViewportScroll);
			mainEl.removeEventListener("focusin", scheduleSync);
			mainEl.removeEventListener("focusout", scheduleSync);
			clearInset();
		});
		scheduleSync();
	}

	private openSidebar(): void {
		this.sidebarPanel.open();
	}

	private closeSidebar(): void {
		this.sidebarPanel.close();
	}

	/** 判断当前视图是否位于左右侧边栏,用于切换紧凑布局 */
	private isSidebarLeaf(): boolean {
		const root = this.leaf?.getRoot?.();
		return Boolean(root) && (root === this.app?.workspace?.leftSplit || root === this.app?.workspace?.rightSplit);
	}

	private updateTitleDateState(): void {
		const sortButton = this.contentEl.querySelector<HTMLElement>(".memos-title-menu-button");
		if (sortButton) {
			sortButton.setAttribute("aria-label", `${t("view.sortOrderLabel")}, ${getSortLabel(this.streamState.sortOrder)}`);
			return;
		}
		const titleEl = this.contentEl.querySelector<HTMLElement>(".memos-title");
		if (titleEl) {
			this.renderTitleDateState(titleEl);
		}
	}

	private renderSourceModeSwitcher(parentEl: HTMLElement, mobile: boolean): void {
		const activeMode = this.getActiveSourceMode();
		const switcherEl = parentEl.createDiv({
			cls: mobile ? "memos-source-switcher is-mobile" : "memos-source-switcher",
			attr: {
				role: "tablist",
				"aria-label": t("view.sourceModeLabel"),
			},
		});
		const modes: Array<{ id: StreamSourceMode; label: string }> = [
			{ id: "memos", label: t("view.sourceModeMemos") },
			{ id: "journal", label: t("view.sourceModeJournal") },
			{ id: "all", label: t("view.sourceModeAll") },
		];
		for (let i = 0; i < modes.length; i++) {
			const { id, label } = modes[i]!;
			const isActive = activeMode === id;
			const btn = switcherEl.createEl("button", {
				cls: `memos-source-switcher-button${isActive ? " is-active" : ""}`,
				text: label,
				attr: {
					type: "button",
					role: "tab",
					"aria-selected": String(isActive),
					"data-source-mode": id,
				},
			});
			btn.addEventListener("click", () => {
				this.setSourceMode(id);
			});
			btn.addEventListener("keydown", (event: KeyboardEvent) => {
				if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
				event.preventDefault();
				const delta = event.key === "ArrowRight" ? 1 : -1;
				const next = modes[(i + delta + modes.length) % modes.length]!;
				this.setSourceMode(next.id);
			});
		}
	}

	private getComposerSourcePath(): string {
		const store = this.plugin.entryStore;
		if (this.getActiveSourceMode() === "journal") {
			return store?.getJournalNotePath?.(store.getJournalDate(this.composer.journalDay)) ?? store?.getTodayDailyNotePath?.() ?? "";
		}
		return store?.getTodayDailyNotePath?.() ?? "";
	}

	private getSearchPlaceholder(): string {
		const isPhone = Boolean(Platform?.isPhone);
		switch (this.getActiveSourceMode()) {
			case "journal":
				return isPhone ? t("view.searchPlaceholderJournalCompact") : t("view.searchPlaceholderJournal");
			case "all":
				return isPhone ? t("view.searchPlaceholderAllCompact") : t("view.searchPlaceholderAll");
			case "memos":
			default:
				return isPhone ? t("view.searchPlaceholderCompact") : t("view.searchPlaceholder");
		}
	}

	private syncSearchClearButton(value?: string): void {
		const clearBtn = this.contentEl?.querySelector<HTMLButtonElement>(".memos-search-clear");
		if (!clearBtn) return;
		const current = value ?? this.contentEl?.querySelector<HTMLInputElement>(".memos-search")?.value ?? "";
		clearBtn.hidden = current.length === 0;
	}

	private renderTopbar(parentEl: HTMLElement, backToTop?: HTMLButtonElement): HTMLInputElement {
		const topbarEl = parentEl.createDiv({ cls: "memos-topbar" });

		const sidebarToggleEl = topbarEl.createEl("button", {
			cls: "memos-sidebar-toggle",
			attr: {
				type: "button",
				"aria-label": t("view.toggleSidebar"),
			},
		});
		setIcon(sidebarToggleEl, "panel-left");
		sidebarToggleEl.addEventListener("click", () => {
			this.openSidebar();
		});

		const titleEl = topbarEl.createDiv({ cls: "memos-title" });
		this.renderTitleDateState(titleEl);

		const randomWalkButtonEl = topbarEl.createEl("button", {
			cls: "memos-topbar-icon-button",
			attr: {
				type: "button",
				"aria-label": t("view.randomWalk"),
			},
		});
		setIcon(randomWalkButtonEl, "shuffle");
		randomWalkButtonEl.addEventListener("click", () => {
			void this.startRandomWalk();
		});

		if (backToTop) {
			backToTop.addClass("memos-topbar-icon-button");
			topbarEl.appendChild(backToTop);
		}

		if (!this.compactMode) {
			this.renderSourceModeSwitcher(topbarEl, true);
		}

		const actionsEl = topbarEl.createDiv({ cls: "memos-topbar-actions" });

		const searchWrapEl = actionsEl.createDiv({ cls: "memos-search-wrap" });
		const searchIconEl = searchWrapEl.createSpan({
			cls: "memos-search-icon",
			attr: { "aria-hidden": "true" },
		});
		setIcon(searchIconEl, "search");

		const searchEl = searchWrapEl.createEl("input", {
			type: "search",
			cls: "memos-search",
			placeholder: this.getSearchPlaceholder(),
		});
		searchEl.value = this.streamState.searchTerm;

		const searchClearBtn = searchWrapEl.createEl("button", {
			cls: "memos-search-clear",
			attr: {
				type: "button",
				"aria-label": t("view.clearSearch"),
				title: t("view.clearSearch"),
			},
		});
		setIcon(searchClearBtn, "x");
		searchClearBtn.hidden = searchEl.value.length === 0;

		searchEl.addEventListener("compositionstart", () => {
			this.clearSearchDebounce();
			this.isSearchComposing = true;
		});
		searchEl.addEventListener("compositionend", () => {
			this.isSearchComposing = false;
			this.clearSearchDebounce();
			searchClearBtn.hidden = searchEl.value.length === 0;
			this.updateSearch(searchEl.value);
		});
		this.shellRenderOwner.register(() => {
			this.isSearchComposing = false;
			this.clearSearchDebounce();
		});
		searchEl.addEventListener("input", () => {
			searchClearBtn.hidden = searchEl.value.length === 0;
			if (this.isSearchComposing) {
				return;
			}

			this.clearSearchDebounce();
			this.searchDebounceTimer = window.setTimeout(() => {
				this.searchDebounceTimer = null;
				this.updateSearch(searchEl.value);
			}, 200);
		});
		searchClearBtn.addEventListener("pointerdown", (event) => {
			event.preventDefault();
		});
		searchClearBtn.addEventListener("click", (event) => {
			event.preventDefault();
			event.stopPropagation();
			this.clearSearchDebounce();
			searchEl.value = "";
			searchClearBtn.hidden = true;
			this.updateSearch("");
			searchEl.focus();
		});
		return searchEl;
	}

	private clearSearchDebounce(): void {
		if (this.searchDebounceTimer !== null) {
			window.clearTimeout(this.searchDebounceTimer);
			this.searchDebounceTimer = null;
		}
	}

	private renderTitleDateState(titleEl: HTMLElement): void {
		titleEl.empty();
		const sortButton = titleEl.createEl("button", {
			cls: "memos-title-menu-button",
			attr: {
				type: "button",
				"aria-label": `${t("view.sortOrderLabel")}, ${getSortLabel(this.streamState.sortOrder)}`,
			},
		});
		const chevronEl = sortButton.createSpan({ cls: "memos-title-date-chevron" });
		setIcon(chevronEl, "arrow-down-wide-narrow");
		sortButton.addEventListener("click", (event) => {
			event.preventDefault();
			event.stopPropagation();
			this.openSortMenu(event);
		});
	}

	private updateSearch(value: string): void {
		this.applyStateTransition(this.streamState.setSearch(value));
	}

	private dismissActiveCompletion(target: Element | null): boolean {
		return this.composer.dismissCompletion(target) || this.inlineEdit.dismissCompletion(target);
	}

	private createEditorHost(owner: Component): RichEditorHost {
		return {
			app: this.app,
			owner,
			voiceRecorder: this.voiceRecorder,
			getScrollContainer: () => this.memoStreamContainerEl,
			getImageEmbedStyle: () => this.plugin.settings.imageEmbedStyle,
			getSuggestionTags: () => this.streamState.getSuggestionTags(),
			ensureBlockId: (path, offset, createId) =>
				this.plugin.entryStore.ensureParagraphBlockId(path, offset, createId),
			onBlockError: (reason) => {
				new Notice(t(reason === "not_found" ? "notices.sourceFileNoLongerExists" : "notices.couldNotLocateParagraph"));
			},
			placement: {
				preferAbove: () => this.isCompactLayout(),
				getBounds: () => (this.mainEl?.isConnected ? this.mainEl : this.contentEl?.querySelector(".memos-main"))?.getBoundingClientRect() ?? null,
			},
			scheduleTimeout: (callback, delay) => this.scheduleTimeout(callback, delay),
			isClosed: () => this.isClosed,
		};
	}

	/** Single UI reconciliation path for all StreamState query/filter transitions. */
	private applyStateTransition(
		result: StreamTransitionResult,
		options: { closeSidebar?: boolean; syncSearchInput?: boolean } = {},
	): void {
		if (!result.changed) return;
		if (options.syncSearchInput) {
			this.clearSearchDebounce();
			const searchInput = this.contentEl?.querySelector<HTMLInputElement>(".memos-search");
			if (searchInput) searchInput.value = this.streamState.searchTerm;
			this.syncSearchClearButton(this.streamState.searchTerm);
		}
		if (result.resetScroll) this.resetScrollPosition();
		this.sidebarPanel.syncTransition(result, Boolean(options.closeSidebar));
		this.updateTitleDateState();
		this.renderFilteredMemoStream();
	}

	private clearAllFilters(): void {
		this.applyStateTransition(this.streamState.clearAllFilters(), { syncSearchInput: true });
	}

	private renderMemoStream(parentEl: HTMLElement, memos: MemoEntry[]): void {
		this.memoStream.renderStream(parentEl, memos, {
			streamState: this.streamState,
			beforeRebuild: (container) => this.inlineEdit.rememberFocus(container),
			getPendingInlineTarget: () => this.inlineEdit.getStreamTarget(),
			scheduleTimeout: (callback, delay) => this.scheduleTimeout(callback, delay),
			scheduleFrame: (callback) => this.scheduleFrame(callback),
			isClosed: () => this.isClosed,
			populateCardBody: (cardEl, contentEl, body, memo, owner, disclosureKey, actions) => (
				this.populateMemoCardBody(cardEl, contentEl, body, memo, owner, disclosureKey, actions)
			),
			cardActions: {
				app: this.app,
				hoverParent: this.leaf,
				getSourceMode: () => this.getActiveSourceMode(),
				getSearchTerm: () => this.streamState.searchTerm,
				isClosed: () => this.isClosed,
				isEditingMemo: (resolveKey) => this.inlineEdit.isActive() && this.inlineEdit.isEditingKey(resolveKey()),
				renderInlineEditor: (cardEl, memo, owner) => this.inlineEdit.render(cardEl, memo, owner),
				beginInlineEdit: (memo) => this.inlineEdit.begin(memo),
				openSourceAtLine: (path, line) => this.plugin.coordinator.openSourceFileAtLine(path, line),
				quoteMemo: (memo) => this.composer.quote(memo),
				shareMemo: (memo) => this.shareMemo(memo),
				togglePin: (memo) => this.toggleMemoStatus(memo, "pinned"),
				toggleArchive: (memo) => this.toggleMemoStatus(memo, "archived"),
				toggleDelete: (memo) => this.toggleMemoStatus(memo, "deleted"),
				permanentlyDelete: (memo) => this.permanentlyDeleteMemo(memo),
				saveTaskToggle: (memo, nextContent) => (
					memo.kind === "journal"
						? this.plugin.coordinator.updateJournal(memo, nextContent, { refresh: false })
						: this.plugin.coordinator.updateMemo(memo, nextContent, { refresh: false })
				),
				afterTaskToggle: () => this.plugin.coordinator.refreshAfterMutation(this),
				onTransition: (result, options) => this.applyStateTransition(result, options),
				onSwitchToAll: () => this.setSourceMode("all"),
			},
		});
	}

	private async populateMemoCardBody(
		cardEl: HTMLElement,
		contentEl: HTMLElement,
		body: HTMLElement,
		memo: MemoEntry,
		renderOwner: Component,
		disclosureKey: () => string,
		actions: MemoCardActions,
	): Promise<void> {
		await populateMemoCardBody(cardEl, contentEl, body, memo, renderOwner, disclosureKey, this.streamState, actions);
	}

	private renderFilteredMemoStream(): void {
		if (!this.memoStreamContainerEl) {
			return;
		}

		// 保存滚动位置(重建 .memos-stream DOM 会丢失 scrollTop) 与行内编辑焦点/未同步 IME 文本
		const savedScrollTop = this.memoStreamContainerEl.scrollTop;
		this._inlineEdit?.rememberFocus(this.contentEl);

		const filteredMemos = this.streamState.getFilteredEntries();
		this.renderMemoStream(this.memoStreamContainerEl, filteredMemos);
		this.memoStream.updateStickyDayHead();

		const container = this.memoStreamContainerEl;
		if (savedScrollTop > 0) {
			this.memoStream.trackLayout(() => {
				if (container.scrollTop !== savedScrollTop) container.scrollTop = savedScrollTop;
			}, 1000);
		}
	}

	async refreshMemoStream(followNewMemo = true): Promise<void> {
		if (this.isClosed) return;
		if (!this.memoStreamContainerEl) {
			await this.render();
			return;
		}

		const wasNearBottom = followNewMemo && this.compactMode ? this.memoStream.isNearBottom() : false;

		const generation = ++this.renderGeneration;
		const memos = await this.readSnapshot();
		if (generation !== this.renderGeneration || this.isClosed) return;
		if (this.streamState.matchesSnapshot(memos)) {
			if (followNewMemo) this.memoStream.scrollToNewMemoIfNeeded(wasNearBottom);
			return;
		}
		this.applySnapshot(memos);
		if (followNewMemo) this.memoStream.scrollToNewMemoIfNeeded(wasNearBottom);
	}

	private applySnapshot(memos: MemoEntry[]): void {
		this.streamState.setEntries(memos);
		this.inlineEdit.restoreDraftIfMatching(memos, this.getActiveSourceMode());
		this.sidebarPanel.syncSnapshot();
		this.renderFilteredMemoStream();
	}

	private openSortMenu(event: MouseEvent): void {
		const menu = new Menu();
		getSortMenuItems().forEach((item) => {
			menu.addItem((menuItem) => {
				menuItem.setTitle(item.title).onClick(() => {
					this.applyStateTransition(this.streamState.setSortOrder(item.value));
				});

				menuItem.setIcon(this.streamState.sortOrder === item.value ? "check" : item.icon);
			});
		});
		menu.showAtMouseEvent(event);
	}

	private resetScrollPosition(): void {
		this._memoStream?.resetScrollTop();
	}

	private getFilteredMemos(): MemoEntry[] {
		return this.streamState.getFilteredEntries();
	}

	async startRandomWalk(): Promise<void> {
		const randomWalkMemos = this.getFilteredMemos().filter((memo) => !memo.archivedAt && !memo.deletedAt);
		if (!randomWalkMemos.length) {
			new Notice(t("notices.noActiveMemosForRandomWalk"));
			return;
		}

		new MemosRandomWalkModal(
			{
				app: this.app,
				hoverParent: this.leaf,
				parentComponent: this,
				openSourceAtLine: (memo) => this.openMemoSourceAtLine(memo),
			},
			randomWalkMemos,
		).open();
	}

	async openMemoSourceAtLine(memo: MemoEntry): Promise<void> {
		await this.plugin.coordinator.openSourceFileAtLine(memo.sourcePath, memo.sourceLine);
	}

	private purgeDeletedMemos(): void {
		const entries = this.streamState.entries;
		const deletedMemos = entries.filter((memo) => Boolean(memo.deletedAt));
		if (!deletedMemos.length) {
			new Notice(t("notices.noDeletedMemos"));
			return;
		}
		const remainingMemos = entries.filter((memo) => !memo.deletedAt);
		this.confirmPermanentDelete(
			deletedMemos,
			remainingMemos,
			t("notices.permanentlyDeleteAllConfirm", deletedMemos.length),
			false,
		);
	}

	private permanentlyDeleteMemo(memo: MemoEntry): void {
		if (!memo.deletedAt) {
			return;
		}
		const remainingMemos = this.streamState.entries.filter((item) => item.id !== memo.id);
		this.confirmPermanentDelete([memo], remainingMemos, t("notices.permanentlyDeleteConfirm"), true);
	}

	private confirmPermanentDelete(
		targetMemos: MemoEntry[],
		remainingMemos: MemoEntry[],
		confirmText: string,
		single: boolean,
	): void {
		const runDelete = (selectedAttachments: TFile[] = []) =>
			this.plugin.coordinator.permanentlyDeleteMemos(targetMemos, selectedAttachments, {
				origin: this,
				single,
				onBeforeRefresh: () => {
					if (this.inlineEdit.isActive()) targetMemos.some((memo) => this.inlineEdit.clearIfMatching(memo));
					if (!single && this.streamState.statusFilter === "deleted") {
						this.streamState.selectStatus("all");
						this.resetScrollPosition();
						this.updateTitleDateState();
					}
				},
			});
		const attachments = this.plugin.entryStore.collectDeletableAttachments(targetMemos, remainingMemos);
		if (attachments.length) {
			new PermanentDeleteModal(this.app, targetMemos.length, attachments, (selectedAttachments) =>
				runDelete(selectedAttachments).then(() => undefined),
			).open();
			return;
		}

		new ConfirmModal(this.app, confirmText, async () => {
			await runDelete();
		}).open();
	}

	private openDeletedFilterMenu(event: MouseEvent): void {
		const menu = new Menu();
		menu.addItem((item) =>
			item
				.setTitle(t("notices.deleteAll"))
				.setIcon("trash")
				.onClick(() => {
					void this.purgeDeletedMemos();
				}),
		);
		menu.showAtMouseEvent(event);
	}

	private shareMemo(memo: MemoEntry): void {
		openMemoShareModal(this.app, memo, this.plugin.settings.shareTitle);
	}

	private async saveActiveTextareaMemo(textareaEl: HTMLTextAreaElement): Promise<void> {
		if (textareaEl.matches(".memos-composer-input")) {
			await this.composer.save();
			return;
		}
		if (textareaEl.matches(".memos-inline-editor-input")) {
			await this.inlineEdit.save();
		}
	}

	private async toggleMemoStatus(memo: MemoEntry, key: MemoStatusKey): Promise<void> {
		await this.plugin.coordinator.toggleMemoStatus(memo, key, {
			origin: this,
			onSuccess: key === "pinned" ? undefined : () => {
				this.inlineEdit.clearIfMatching(memo);
			},
		});
	}
}

function getSortMenuItems(): Array<{ title: string; value: MemosSortOrder; icon: string }> {
	return [
		{ title: t("view.sortCreatedDesc"), value: "created-desc", icon: "arrow-down-wide-narrow" },
		{ title: t("view.sortCreatedAsc"), value: "created-asc", icon: "arrow-up-narrow-wide" },
		{ title: t("view.sortUpdatedDesc"), value: "updated-desc", icon: "arrow-down-wide-narrow" },
		{ title: t("view.sortUpdatedAsc"), value: "updated-asc", icon: "arrow-up-narrow-wide" },
	];
}

function getSortLabel(sortOrder: MemosSortOrder): string {
	switch (sortOrder) {
		case "created-asc":
			return t("view.sortCreatedAsc");
		case "updated-desc":
			return t("view.sortUpdatedDesc");
		case "updated-asc":
			return t("view.sortUpdatedAsc");
		case "created-desc":
		default:
			return t("view.sortCreatedDesc");
	}
}

function isSaveShortcut(event: KeyboardEvent): boolean {
	return event.key === "Enter" && (event.ctrlKey || event.metaKey);
}

function isEscapeKey(event: KeyboardEvent): boolean {
	return event.key === "Escape" || event.key === "Esc";
}
