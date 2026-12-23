import { ItemView, MarkdownRenderer, Menu, Notice, Platform, WorkspaceLeaf, setIcon, type ViewStateResult } from "obsidian";
import { Component, Scope } from "obsidian";
import type MemosViewPlugin from "../../main";
import { VIEW_TYPE_MEMOS, VIEW_TYPE_MEMOS_SIDEBAR } from "../../types";
import type { MemosSortOrder } from "../core/viewModel";
import { StreamState, type StreamTransitionResult } from "../core/streamState";
import { t } from "../../i18n";
import type { MemoEntry, MemosViewState, StreamSourceMode } from "../../types";
import type { JournalConcept } from "../core/journalCapture";
import { openMemoShareModal } from "../share";
import { type RichEditorHost } from "../../editor/memoEditor";
import { toggleTaskCheckboxAtIndex } from "../../editor/markdownFormat";
import { MemosRandomWalkModal } from "./modals/randomWalkModal";
import { PermanentDeleteModal } from "./modals/permanentDeleteModal";
import { ConfirmModal } from "./modals/confirmModal";
import { VoiceRecorder } from "./voiceRecorder";
import { MemoComposer } from "./memoComposer";
import { InlineEditSession } from "./inlineEditSession";
import { MemosSidebarPanel, getViewFilterLabel } from "./memosSidebarPanel";
import { bindRenderedInternalLinks } from "./renderedLinks";
import { MemoStream, highlightSearchMatches, memoDisclosureKey } from "./memoStream";
import { isEinkModeActive } from "../../ui/einkMode";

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

	private get memos(): MemoEntry[] { return this.streamState.entries; }
	private set memos(next: MemoEntry[]) { this.streamState.setEntries(next); }
	private get searchTerm(): string { return this.streamState.searchTerm; }
	private set searchTerm(value: string) { this.streamState.setSearch(value); }
	private get activeTag(): string | null { return this.streamState.activeTag; }
	private get activeDayKey(): string | null { return this.streamState.activeDayKey; }
	private get sortOrder(): MemosSortOrder { return this.streamState.sortOrder; }
	private get statusFilter() { return this.streamState.statusFilter; }
	private set statusFilter(value: StreamState["statusFilter"]) { this.streamState.statusFilter = value; }
	private get visibleMemoCount(): number { return this.streamState.visibleCount; }
	private set visibleMemoCount(value: number) { this.streamState.visibleCount = value; }
	private _composer: MemoComposer | null = null;
	get composer(): MemoComposer {
		if (!this._composer) {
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
				saveMemo: async (content) => Boolean(await this.plugin.appendMemoToToday(content, { refresh: false })),
				saveJournal: async (concept, content, day) => Boolean(await this.plugin.appendJournalEntry(concept, content, { refresh: false, day })),
				openJournal: (day) => this.plugin.openJournalNote(day),
				getJournalToday: () => this.plugin.entryStore.getJournalDate(),
				isVoiceBusy: () => this.voiceRecorder.busy,
				afterSave: () => this.refreshAfterMutation(),
				scheduleTimeout: (callback, delay) => this.scheduleTimeout(callback, delay),
			});
		}
		return this._composer;
	}
	private _inlineEdit: InlineEditSession | null = null;
	get inlineEdit(): InlineEditSession {
		if (!this._inlineEdit) {
			this._inlineEdit = new InlineEditSession({
				getRootContainer: () => this.contentEl ?? null,
				createEditorHost: (owner) => this.createEditorHost(owner),
				saveMemo: (entry, content) => this.plugin.updateMemoEntry(entry, content, { refresh: false }),
				saveJournal: (entry, content) => this.plugin.updateJournalEntry(entry, content, { refresh: false }),
				migrateExpandedDisclosureKey: (oldKey, nextKey) => {
					if (this.memoStream.expandedIds.delete(oldKey)) {
						this.memoStream.expandedIds.add(nextKey);
					}
				},
				replaceVisibleCard: (entry) => this.replaceVisibleCard(entry),
				rerenderStream: () => this.renderFilteredMemoStream(),
				afterSave: () => this.refreshAfterMutation(),
				scheduleTimeout: (callback, delay) => this.scheduleTimeout(callback, delay),
			});
		}
		return this._inlineEdit;
	}
	private get composerValue(): string { return this.composer.value; }
	private set composerValue(value: string) { this.composer.value = value; }
	private get isComposerExpanded(): boolean { return this.composer.isExpanded; }
	private set isComposerExpanded(value: boolean) { this.composer.isExpanded = value; }
	private get inlineEditingMemoId(): string | null { return this.inlineEdit.editingId; }
	private set inlineEditingMemoId(value: string | null) { this.inlineEdit.editingId = value; }
	get inlineEditingTarget(): MemoEntry | null { return this.inlineEdit.target; }
	private set inlineEditingTarget(value: MemoEntry | null) { this.inlineEdit.target = value; }
	private get inlineEditorValue(): string { return this.inlineEdit.value; }
	private set inlineEditorValue(value: string) { this.inlineEdit.value = value; }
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
			if (this.containerEl.ownerDocument.body?.querySelector?.(".menu")) return;
			if (this.dismissActiveCompletion(this.containerEl.ownerDocument.activeElement)) return false;
			if (this._sidebarPanel?.isOpen) {
				this.closeSidebar();
				return false;
			}
			if (this.inlineEdit.isActive()) {
				this.inlineEdit.cancel();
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
			if (this.containerEl.ownerDocument.body?.querySelector?.(".menu")) {
				return;
			}

			if (target instanceof HTMLInputElement && target.classList.contains("memos-search")) {
				event.preventDefault();
				event.stopPropagation();
				this.clearSearchDebounce();
				if (target.value || this.searchTerm) {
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
				this.cancelInlineEditing();
			}
		}, { capture: true });
		// Obsidian normally calls setState immediately after onOpen. A fallback
		// covers hosts opening an empty view without restoring any state.
		this.scheduleFrame(() => {
			if (this.renderGeneration === 0) void this.render();
		});
	}

	async onClose(): Promise<void> {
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
			this.plugin.clearSourceCaches?.();
		} else {
			this.plugin.scheduleUnusedCacheRelease?.();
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
			this.searchTerm = searchInput.value;
		}
		this.state = { ...this.state, sourceMode: nextMode };
		this.streamState.applySourceMode(nextMode);
		this.composer.onSourceModeChange();
		this.resetScrollPosition();
		this.closeSidebar();
		this.app?.workspace?.requestSaveLayout?.();
		this.plugin.scheduleUnusedCacheRelease?.();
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
		this.renderedSettingsKey = settingsKey;
		this.inlineEdit.rememberFocus(this.contentEl);
		this.removeChild(this.shellRenderOwner);
		this.shellRenderOwner = new Component();
		this.addChild(this.shellRenderOwner);
		const { contentEl } = this;
		contentEl.empty();

		const shellEl = contentEl.createDiv({ cls: "memos-shell" });
		const isCompact = this.isCompactLayout();
		shellEl.toggleClass("is-compact", isCompact);
		shellEl.addEventListener("click", (event) => {
			this.inlineEdit.handleOutsideClick(event);
		});

		const sidebarOverlayEl = shellEl.createDiv({ cls: "memos-sidebar-overlay" });
		const layoutEl = shellEl.createDiv({ cls: "memos-layout" });
		const sidebarEl = layoutEl.createDiv({ cls: "memos-sidebar" });

		const mainEl = layoutEl.createDiv({ cls: "memos-main" });
		const mainHeaderEl = mainEl.createDiv({ cls: "memos-main-header" });
		this.renderTopbar(mainHeaderEl);
		this.composer.render(mainHeaderEl, this.shellRenderOwner);
		const { bodyEl } = this.memoStream.mount(mainEl, (callback) => this.scheduleFrame(callback));

		const filtered = this.streamState.getFilteredEntries();
		this.sidebarPanel.mount(sidebarEl, sidebarOverlayEl, isCompact);
		this.renderMemoStream(bodyEl, filtered);
		if (this.compactMode) this.memoStream.pinScrollToBottom();
		// Newly mounted scrollers start at zero: the sticky header is already hidden.
		// Measuring it here forces layout of the entire first Markdown batch.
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
			sortButton.setAttribute("aria-label", `${t("view.sortOrderLabel")}, ${getSortLabel(this.sortOrder)}`);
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

	private renderTopbar(parentEl: HTMLElement): HTMLInputElement {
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
		searchEl.value = this.searchTerm;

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
				"aria-label": `${t("view.sortOrderLabel")}, ${getSortLabel(this.sortOrder)}`,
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
				getBounds: () => this.contentEl?.querySelector(".memos-main")?.getBoundingClientRect() ?? null,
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

	private renderActiveFilterBar(parentEl: HTMLElement, matchedCount: number): void {
		const chips = this.streamState.getActiveFilterChips();
		if (!chips.length) {
			return;
		}

		const barEl = parentEl.createDiv({ cls: "memos-active-filter-bar" });
		barEl.createSpan({
			cls: "memos-active-filter-count",
			text: t("view.activeFilterCount", matchedCount),
		});

		for (const chip of chips) {
			const label = chip.kind === "status"
				? (chip.value === "archived" ? t("view.archived") : t("view.deleted"))
				: chip.kind === "view"
					? getViewFilterLabel(chip.value)
					: chip.kind === "search"
						? `"${chip.value}"`
						: chip.value;
			const chipEl = barEl.createEl("button", {
				cls: "memos-filter-chip",
				attr: { type: "button", "aria-label": `${t("view.clearFilters")}: ${label}` },
			});
			chipEl.createSpan({ cls: "memos-filter-chip-label", text: label });
			const closeEl = chipEl.createSpan({ cls: "memos-filter-chip-close" });
			setIcon(closeEl, "x");
			chipEl.addEventListener("click", () => {
				this.applyStateTransition(this.streamState.clearFilter(chip.kind), {
					syncSearchInput: chip.kind === "search",
				});
			});
		}

		const clearBtn = barEl.createEl("button", {
			cls: "memos-active-filter-clear",
			text: t("view.clearFilters"),
			attr: { type: "button" },
		});
		clearBtn.addEventListener("click", () => {
			this.clearAllFilters();
		});
	}

	private renderMemoStream(parentEl: HTMLElement, memos: MemoEntry[]): void {
		this.memoStream.render(parentEl, memos, {
			beforeRebuild: (container) => this.inlineEdit.rememberFocus(container),
			renderActiveFilterBar: (listEl, matchedCount) => this.renderActiveFilterBar(listEl, matchedCount),
			renderEmptyState: (listEl) => this.renderEmptyStreamState(listEl),
			renderCard: (listEl, memo, owner, options) => this.renderMemoCard(listEl, memo, owner, options.previous),
			getPendingInlineTarget: () => this.inlineEdit.getStreamTarget(),
			getVisibleCount: () => this.visibleMemoCount,
			onLoadMore: (step) => {
				this.visibleMemoCount += step;
			},
			scheduleTimeout: (callback, delay) => this.scheduleTimeout(callback, delay),
			scheduleFrame: (callback) => this.scheduleFrame(callback),
			isClosed: () => this.isClosed,
		});
	}

	private renderEmptyStreamState(listEl: HTMLElement): void {
		const mode = this.getActiveSourceMode();
		const emptyEl = listEl.createDiv({ cls: "memos-empty" });
		emptyEl.createEl("h3", {
			text: mode === "journal"
				? t("view.noMatchingJournal")
				: mode === "all"
					? t("view.noMatchingAll")
					: t("view.noMatchingMemos"),
		});
		emptyEl.createEl("p", {
			text: mode === "journal"
				? t("view.noMatchingJournalDesc")
				: mode === "all"
					? t("view.noMatchingAllDesc")
					: t("view.noMatchingMemosDesc"),
		});
		if (!this.compactMode && mode !== "all" && (this.searchTerm.trim() || this.activeTag || this.activeDayKey)) {
			const switchBtn = emptyEl.createEl("button", {
				cls: "memos-empty-action",
				text: t("view.searchInAll"),
				attr: { type: "button" },
			});
			switchBtn.addEventListener("click", () => {
				this.setSourceMode("all");
			});
		}
	}

	private renderFilteredMemoStream(): void {
		if (!this.memoStreamContainerEl) {
			return;
		}

		// 保存滚动位置(重建 .memos-stream DOM 会丢失 scrollTop)
		const savedScrollTop = this.memoStreamContainerEl.scrollTop;

		const filteredMemos = this.streamState.getFilteredEntries();
		this.renderMemoStream(this.memoStreamContainerEl, filteredMemos);
		this.memoStream.updateStickyDayHead();

		const container = this.memoStreamContainerEl;
		this.memoStream.trackLayout(() => {
			if (container.scrollTop !== savedScrollTop) container.scrollTop = savedScrollTop;
		}, 1000);
	}

	private async refreshAfterMutation(): Promise<void> {
		await Promise.all([this.refreshMemoStream(), this.plugin.refreshOtherMemosViews(this)]);
	}

	async refreshMemoStream(followNewMemo = true): Promise<void> {
		if (this.isClosed) return;
		if (!this.memoStreamContainerEl) {
			await this.render();
			return;
		}

		const wasNearBottom = this.memoStream.isNearBottom();

		const generation = ++this.renderGeneration;
		const memos = await this.readSnapshot();
		if (generation !== this.renderGeneration || this.isClosed) return;
		if (!followNewMemo && this.streamState.matchesSnapshot(memos)) return;
		this.applySnapshot(memos);
		if (followNewMemo) this.memoStream.scrollToNewMemoIfNeeded(wasNearBottom);
	}

	private applySnapshot(memos: MemoEntry[]): void {
		this.streamState.setEntries(memos);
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

				menuItem.setIcon(this.sortOrder === item.value ? "check" : item.icon);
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
		await this.plugin.openSourceFileAtLine(memo.sourcePath, memo.sourceLine);
	}

	private purgeDeletedMemos(): void {
		const deletedMemos = this.memos.filter((memo) => Boolean(memo.deletedAt));
		if (!deletedMemos.length) {
			new Notice(t("notices.noDeletedMemos"));
			return;
		}
		const remainingMemos = this.memos.filter((memo) => !memo.deletedAt);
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
		const remainingMemos = this.memos.filter((item) => item.id !== memo.id);
		this.confirmPermanentDelete([memo], remainingMemos, t("notices.permanentlyDeleteConfirm"), true);
	}

	private confirmPermanentDelete(
		targetMemos: MemoEntry[],
		remainingMemos: MemoEntry[],
		confirmText: string,
		single: boolean,
	): void {
		const attachments = this.plugin.entryStore.collectDeletableAttachments(targetMemos, remainingMemos);
		if (attachments.length) {
			new PermanentDeleteModal(this.app, targetMemos.length, attachments, (selectedAttachments) =>
				this.plugin
					.permanentlyDeleteMarkedMemos(targetMemos, selectedAttachments)
					.then((saved) => {
						if (saved) return this.finalizePermanentDeletion(targetMemos, single);
					}),
			).open();
			return;
		}

		new ConfirmModal(this.app, confirmText, async () => {
			if (await this.plugin.permanentlyDeleteMarkedMemos(targetMemos)) {
				await this.finalizePermanentDeletion(targetMemos, single);
			}
		}).open();
	}

	private async finalizePermanentDeletion(deleted: MemoEntry[], single: boolean): Promise<void> {
		const count = deleted.length;
		if (this.inlineEdit.isActive()) deleted.some(memo => this.inlineEdit.clearIfMatching(memo));
		new Notice(single ? t("notices.memoPermanentlyDeleted") : t("notices.permanentlyDeleted", count));
		if (!single && this.statusFilter === "deleted") {
			this.applyStateTransition(this.streamState.selectStatus("all"));
			return;
		}
		await this.render();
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

	private renderMemoCard(
		parentEl: HTMLElement,
		memo: MemoEntry,
		renderOwner: Component,
		previous?: HTMLElement,
	): HTMLElement {
		const isJournal = memo.kind === "journal";
		const cardEl = parentEl.createDiv({ cls: isJournal ? "memos-card is-journal" : "memos-card" });
		if (previous) previous.replaceWith(cardEl);
		cardEl.addEventListener("dblclick", (event) => {
			const target = event.target as HTMLElement | null;
			if (target?.closest("button, a, input, textarea")) {
				return;
			}

			void this.beginInlineEditingMemo(memo);
		});

		const metaEl = cardEl.createDiv({ cls: "memos-card-meta" });
		const metaInfoEl = metaEl.createDiv({ cls: "memos-card-meta-info" });
		if (isJournal) {
			if (this.getActiveSourceMode() !== "journal") {
				const journalBadgeBtn = metaInfoEl.createEl("button", {
					cls: "memos-journal-badge is-clickable",
					attr: { type: "button", "aria-label": `${t("view.openSourceFile")}: ${memo.sourcePath}` },
				});
				const badgeIconEl = journalBadgeBtn.createSpan({ cls: "memos-status-badge-icon" });
				setIcon(badgeIconEl, "book-open");
				journalBadgeBtn.createSpan({ text: t("view.journalBadge") });
				journalBadgeBtn.addEventListener("click", () => {
					void this.plugin.openSourceFileAtLine(memo.sourcePath, memo.sourceLine);
				});
			}
			if (memo.sourceBasename && memo.sourceBasename !== memo.dayKey) {
				const fileButton = metaInfoEl.createEl("button", {
					cls: "memos-timestamp-button",
					text: memo.sourceBasename,
					attr: { type: "button", "aria-label": `${t("view.openSourceFile")}: ${memo.sourcePath}` },
				});
				fileButton.addEventListener("click", () => {
					void this.plugin.openSourceFileAtLine(memo.sourcePath, memo.sourceLine);
				});
			}
		} else {
			const timestampButton = metaInfoEl.createEl("button", {
				cls: "memos-timestamp-button",
				text: memo.createdLabel === "--:--" ? t("view.timeUnknown") : memo.createdLabel,
			});
			timestampButton.addEventListener("click", () => {
				void this.plugin.openSourceFileAtLine(memo.sourcePath, memo.sourceLine);
			});
			if (memo.archivedAt) {
				this.renderStatusBadge(metaInfoEl, t("view.archived"), "archive");
			}
			if (memo.deletedAt) {
				this.renderStatusBadge(metaInfoEl, t("view.deleted"), "trash-2");
			}
			if (memo.pinnedAt) {
				this.renderStatusBadge(metaInfoEl, t("view.pinned"), "pin");
				cardEl.addClass("is-pinned");
			}
		}

		const metaActionsEl = metaEl.createDiv({ cls: "memos-card-actions" });

		if (isJournal) {
			const editJournalButton = metaActionsEl.createEl("button", {
				cls: "memos-menu-button",
				attr: { "aria-label": t("view.edit"), type: "button" },
			});
			setIcon(editJournalButton, "pencil");
			editJournalButton.addEventListener("click", (event) => {
				event.preventDefault();
				event.stopPropagation();
				void this.beginInlineEditingMemo(memo);
			});

			const openSourceButton = metaActionsEl.createEl("button", {
				cls: "memos-menu-button",
				attr: { "aria-label": t("view.openSourceFile"), type: "button" },
			});
			setIcon(openSourceButton, "external-link");
			openSourceButton.addEventListener("click", (event) => {
				event.preventDefault();
				event.stopPropagation();
				void this.plugin.openSourceFileAtLine(memo.sourcePath, memo.sourceLine);
			});
		}

		if (!isJournal || this.getActiveSourceMode() === "all") {
			const quoteButton = metaActionsEl.createEl("button", {
				cls: "memos-menu-button",
				attr: { "aria-label": t("view.quote"), type: "button" },
			});
			setIcon(quoteButton, "quote");
			quoteButton.addEventListener("click", (event) => {
				event.preventDefault();
				event.stopPropagation();
				this.quoteMemo(memo);
			});
		}

		const menuButton = metaActionsEl.createEl("button", {
			cls: "memos-menu-button",
			attr: { "aria-label": t("view.moreActions"), type: "button" },
		});
		setIcon(menuButton, "ellipsis");
		menuButton.addEventListener("click", (event) => {
			event.preventDefault();
			event.stopPropagation();
			if (isJournal) {
				this.openJournalMenu(event, memo);
			} else {
				this.openMemoMenu(event, memo, menuButton);
			}
		});

		let key: string | undefined;
		const disclosureKey = (): string => key ??= memoDisclosureKey(memo);
		if (this.inlineEdit.isActive() && this.inlineEdit.isEditingKey(disclosureKey())) {
			cardEl.addClass("is-editing");
			this.inlineEdit.render(cardEl, memo, renderOwner);
			return cardEl;
		}

		const contentEl = cardEl.createDiv({ cls: "memos-card-content markdown-rendered" });
		const body = contentEl.createDiv({ cls: "memos-markdown-body" });
		void this.populateMemoCardBody(cardEl, contentEl, body, memo, renderOwner, disclosureKey);
		return cardEl;
	}

	private async populateMemoCardBody(
		cardEl: HTMLElement,
		contentEl: HTMLElement,
		body: HTMLElement,
		memo: MemoEntry,
		renderOwner: Component,
		disclosureKey: () => string,
	): Promise<void> {
		await MarkdownRenderer.render(this.app, memo.content, body, memo.sourcePath, renderOwner);
		if (!cardEl.isConnected || this.isClosed) return;
		this.memoStream.attachDisclosure(renderOwner, cardEl, contentEl, body, disclosureKey);
		this.bindRenderedInternalLinks(contentEl, memo.sourcePath);
		this.bindCardTagClick(contentEl);
		this.bindCardTaskCheckbox(contentEl, memo);
		highlightSearchMatches(contentEl, this.searchTerm);
	}

	private bindCardTaskCheckbox(contentEl: HTMLElement, memo: MemoEntry): void {
		contentEl.addEventListener("change", (event) => {
			const target = event.target;
			if (!(target instanceof HTMLInputElement) || !target.classList.contains("task-list-item-checkbox")) {
				return;
			}
			const checkboxes = Array.from(contentEl.querySelectorAll<HTMLInputElement>("input.task-list-item-checkbox"));
			const index = checkboxes.indexOf(target);
			if (index < 0) return;

			const nextChecked = target.checked;
			const nextContent = toggleTaskCheckboxAtIndex(memo.content, index, nextChecked);
			if (!nextContent) {
				target.checked = !nextChecked;
				return;
			}

			const listItem = target.closest("li.task-list-item");
			listItem?.toggleClass("is-checked", nextChecked);
			target.disabled = true;
			void (async () => {
				const saved = memo.kind === "journal"
					? await this.plugin.updateJournalEntry(memo, nextContent, { refresh: false })
					: await this.plugin.updateMemoEntry(memo, nextContent, { refresh: false });
				if (this.isClosed) return;
				if (saved) {
					await this.refreshAfterMutation();
					return;
				}
				if (target.isConnected) {
					target.checked = !nextChecked;
					target.disabled = false;
					listItem?.toggleClass("is-checked", !nextChecked);
				}
			})();
		});
	}

	private bindCardTagClick(contentEl: HTMLElement): void {
		contentEl.addEventListener("click", (event) => {
			const target = event.target as HTMLElement | null;
			const tagEl = target?.closest("a.tag");
			if (!(tagEl instanceof HTMLAnchorElement) || !contentEl.contains(tagEl)) {
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			const tagHref = tagEl.getAttribute("href") ?? tagEl.textContent ?? "";
			const tag = tagHref.startsWith("#") ? tagHref : `#${tagHref}`;
			if (!tag) {
				return;
			}
			this.applyStateTransition(this.streamState.selectTag(tag), { closeSidebar: true });
		});
	}

	bindRenderedInternalLinks(contentEl: HTMLElement, sourcePath: string): void {
		bindRenderedInternalLinks(this.app, this.leaf, contentEl, sourcePath);
	}


	private openJournalMenu(event: MouseEvent, entry: MemoEntry): void {
		const menu = new Menu();
		menu.addItem((item) =>
			item
				.setTitle(t("view.edit"))
				.setIcon("pencil")
				.onClick(() => {
					void this.beginInlineEditingMemo(entry);
				}),
		);
		menu.addItem((item) =>
			item
				.setTitle(t("view.openSourceFile"))
				.setIcon("external-link")
				.onClick(() => {
					void this.plugin.openSourceFileAtLine(entry.sourcePath, entry.sourceLine);
				}),
		);
		menu.addSeparator();
		menu.addItem((item) =>
			item
				.setTitle(t("view.share"))
				.setIcon("share")
				.onClick(() => {
					void this.shareMemo(entry);
				}),
		);
		menu.showAtMouseEvent(event);
	}

	private openMemoMenu(event: MouseEvent, memo: MemoEntry, anchorEl: HTMLElement): void {
		const menu = new Menu();
		menu.addItem((item) =>
			item
				.setTitle(memo.pinnedAt ? t("view.unpin") : t("view.pin"))
				.setIcon("pin")
				.onClick(() => {
					void this.togglePinMemo(memo);
				}),
		);
		menu.addItem((item) =>
			item
				.setTitle(t("view.edit"))
				.setIcon("pencil")
				.onClick(() => {
					void this.beginInlineEditingMemo(memo);
				}),
		);
		menu.addItem((item) =>
			item
				.setTitle(memo.archivedAt ? t("view.unarchive") : t("view.archive"))
				.setIcon("archive")
				.onClick(() => {
					void this.toggleArchiveMemo(memo);
				}),
		);
		menu.addItem((item) =>
			item
				.setTitle(memo.deletedAt ? t("view.restore") : t("view.delete"))
				.setIcon(memo.deletedAt ? "rotate-ccw" : "trash")
				.setWarning(!memo.deletedAt)
				.onClick(() => {
					void this.deleteMemo(memo);
				}),
		);
		if (memo.deletedAt) {
			menu.addItem((item) =>
				item
					.setTitle(t("notices.permanentlyDelete"))
					.setIcon("trash")
					.setWarning(true)
					.onClick(() => {
						void this.permanentlyDeleteMemo(memo);
					}),
			);
		}
		menu.addSeparator();
		menu.addItem((item) =>
			item
				.setTitle(t("view.share"))
				.setIcon("share")
				.onClick(() => {
					void this.shareMemo(memo);
				}),
		);
		// menu.addSeparator();
		// menu.addItem((item) =>
		// 	item
		// 		.setTitle("Show history")
		// 		.setIcon("history")
		// 		.onClick(() => {
		// 			new Notice("Use Obsidian's file history in the source note to review older versions.");
		// 		}),
		// );
		menu.showAtMouseEvent(event);
	}

	private shareMemo(memo: MemoEntry): void {
		openMemoShareModal(this.app, memo, this.plugin.settings.shareTitle);
	}

	private async beginInlineEditingMemo(memo: MemoEntry): Promise<void> {
		this.inlineEdit.begin(memo);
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

	private async saveComposerMemo(): Promise<void> {
		await this.composer.save();
	}

	private setComposerCollapsed(collapsed: boolean): void {
		this.composer.setCollapsed(collapsed);
	}

	private clearComposerDraft(focusInput = true): void {
		this.composer.clearDraft(focusInput);
	}

	private syncComposerDraftUI(composerEl?: HTMLElement | null): void {
		this.composer.syncDraftUI(composerEl);
	}

	private async saveInlineEditedMemo(memo: MemoEntry): Promise<void> {
		await this.inlineEdit.save(memo);
	}

	private cancelInlineEditing(): void {
		this.inlineEdit.cancel();
	}

	private replaceVisibleCard(memo: MemoEntry): boolean {
		return this.memoStream.replaceVisibleCard(memo);
	}

	private renderStatusBadge(parentEl: HTMLElement, label: string, icon: string): void {
		const badgeEl = parentEl.createSpan({ cls: "memos-status-badge" });
		const iconEl = badgeEl.createSpan({ cls: "memos-status-badge-icon" });
		setIcon(iconEl, icon);
		badgeEl.createSpan({ text: label });
	}

	private async toggleArchiveMemo(memo: MemoEntry): Promise<void> {
		if (!await this.plugin.archiveMemoEntry(memo, { refresh: false })) return;
		this.inlineEdit.clearIfMatching(memo);
		new Notice(memo.archivedAt ? t("notices.memoUnarchived") : t("notices.memoArchived"));
		await this.refreshAfterMutation();
	}

	private async togglePinMemo(memo: MemoEntry): Promise<void> {
		if (!await this.plugin.pinMemoEntry(memo, { refresh: false })) return;
		new Notice(memo.pinnedAt ? t("notices.memoUnpinned") : t("notices.memoPinned"));
		await this.refreshAfterMutation();
	}

	private quoteMemo(memo: MemoEntry): void {
		this.composer.quote(memo);
	}

	private async deleteMemo(memo: MemoEntry): Promise<void> {
		if (!await this.plugin.deleteMemoEntry(memo, { refresh: false })) return;
		this.inlineEdit.clearIfMatching(memo);
		new Notice(memo.deletedAt ? t("notices.memoRestored") : t("notices.memoDeleted"));
		await this.refreshAfterMutation();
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
