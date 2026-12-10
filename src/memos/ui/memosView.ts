import { ItemView, MarkdownRenderer, Menu, Notice, Platform, WorkspaceLeaf, setIcon, type ViewStateResult } from "obsidian";
import { Component, Scope } from "obsidian";
import type MemosViewPlugin from "../../main";
import { TFile } from "obsidian";
import { VIEW_TYPE_MEMOS, VIEW_TYPE_MEMOS_SIDEBAR } from "../../types";
import type { MemosViewFilter, MemosSortOrder, MemosStatusFilter } from "../core/viewModel";
import { t, isZhLocale } from "../../i18n";
import type { MemoEntry, MemosViewState, StreamSourceMode } from "../../types";
import { loadMemosFromDailyNotes } from "../core/memoStore";
import { loadJournalEntries } from "../core/journalStore";
import {
	DEFAULT_JOURNAL_HEADINGS,
	type JournalConcept,
	type JournalSectionOption,
} from "../core/journalCapture";
import { buildMemoHeatmap, buildViewModel, compareTagNames, computeViewFilterCounts, filterMemos } from "../core/viewModel";
import type { HeatmapWeek, HeatmapMonthLabel, ViewFilterCounts } from "../core/viewModel";
import { createBlockId, type WikilinkSuggestion } from "../wikilink";
import { openMemoShareModal } from "../share";
import { buildAttachmentEmbedLink } from "../../utils/embed";
import { wikilinkSource } from "../../editor/wikilinkSuggest";
import { CompletionPanel, measureTextareaCaretOffset } from "../../editor/completionPanel";
import { tagSource } from "../../editor/tagSuggest";
import { insertTextAtCaret } from "../../utils/text";
import { MemosRandomWalkModal } from "./modals/randomWalkModal";
import { AttachmentPickerModal } from "./modals/attachmentPickerModal";
import { PermanentDeleteModal, collectDeletableAttachments } from "./modals/permanentDeleteModal";
import { ConfirmModal } from "./modals/confirmModal";
import { MemosFullscreenEditorModal } from "./modals/fullscreenEditorModal";
import { VoiceRecorder } from "./voiceRecorder";

import { attachMemoDisclosure, memoDisclosureKey } from "./memoDisclosure";

const MEMOS_PAGE_SIZE = 50;

interface TagTreeNode {
	name: string;
	path: string;
	count: number;
	children: TagTreeNode[];
}

interface MutableTagTreeNode extends TagTreeNode {
	childMap: Map<string, MutableTagTreeNode>;
}

export class MemosView extends ItemView {
	private plugin: MemosViewPlugin;
	private state: MemosViewState = {};
	private memos: MemoEntry[] = [];
	protected memoStreamContainerEl: HTMLElement | null = null;
	private dayHeads: HTMLElement[] = [];
	private stickyDayHeadEl: HTMLElement | null = null;
	private collapsedTagPaths = new Set<string>();
	private searchTerm = "";
	private suggestionTags: string[] | null = null;
	private isSearchComposing = false;
	private activeTag: string | null = null;
	private activeDayKey: string | null = null;
	/** 子类可覆盖默认排序(侧边栏视图使用时间升序:最新在最底部) */
	protected sortOrder: MemosSortOrder = "created-desc";
	private statusFilter: MemosStatusFilter = "all";
	private viewFilter: MemosViewFilter = "none";
	private visibleMemoCount = MEMOS_PAGE_SIZE;
	private composerValue = "";
	private isSavingComposer = false;
	private isComposerExpanded = !Platform?.isPhone;
	private journalSections: JournalSectionOption[] = DEFAULT_JOURNAL_HEADINGS
		? DEFAULT_JOURNAL_HEADINGS.map((item) => ({ ...item }))
		: [];
	private expandedMemoIds = new Set<string>();
	private renderedCards = new WeakMap<MemoEntry, { card: HTMLElement; owner: Component }>();
	private memoRenderOwner = new Component();
	private shellRenderOwner = new Component();
	private heatmapOwner: Component | null = null;
	private renderGeneration = 0;
	private renderedSettingsKey = "";
	private scrollFramePending = false;
	private previewOwners = new WeakMap<HTMLElement, { owner: Component; parent: Component }>();
	private stopScrollTracking: (() => void) | null = null;
	private isComposerPreview = false;
	private hasScrolledMemoStream = false;
	private editingMemo: MemoEntry | null = null;
	private inlineEditingMemoId: string | null = null;
	private inlineEditingTarget: MemoEntry | null = null;
	private isSavingInline = false;
	private inlineEditorValue = "";
	private isInlineEditorPreview = false;
	private inlineFocus: "end" | { start: number; end: number; scrollTop: number } | null = null;
	private sidebarEl: HTMLElement | null = null;
	private sidebarOverlayEl: HTMLElement | null = null;
	private isSidebarOpen = false;
	private isAllViewsExpanded = false;
	private viewFiltersTreeEl: HTMLElement | null = null;
	/** 子类可设为 true 强制使用紧凑布局(侧边栏视图) */
	protected forceCompactLayout = false;
	/** 异步渲染/滚动恢复的定时器与 rAF id,在 onClose 中统一清理 */
	private pendingFrameIds = new Set<number>();
	private isClosed = false;
	private completionPanels: CompletionPanel[] = [];
	private voiceRecorder = new VoiceRecorder();

	constructor(leaf: WorkspaceLeaf, plugin: MemosViewPlugin) {
		super(leaf);
		this.plugin = plugin;
		this.addChild(this.memoRenderOwner);
		this.addChild(this.shellRenderOwner);
	}

	getViewType(): string {
		return VIEW_TYPE_MEMOS;
	}

	getDisplayText(): string {
		return t("view.displayName");
	}

	getIcon(): string {
		return "lightbulb";
	}

	async onOpen(): Promise<void> {
		this.containerEl.addClass("memos-view");
		this.scope = new Scope(this.app.scope);
		this.scope.register([], "Escape", event => {
			if (event.isComposing) return;
			if (this.completionPanels.some(panel => panel.dismiss(this.containerEl.ownerDocument.activeElement))) return false;
			if (this.inlineEditingMemoId) {
				this.cancelInlineEditing();
			}
			return false;
		});
		this.registerDomEvent(window, "keydown", (event: KeyboardEvent) => {
			if (event.isComposing) return;
			if (isEscapeKey(event) && this.completionPanels.some(panel => panel.dismiss(event.target as Element))) {
				event.preventDefault();
				event.stopImmediatePropagation();
				return;
			}
			if (this.handleInlineEditorEscape(event)) {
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

			// "/" focuses search when not typing in an editable control.
			if (
				event.key === "/" &&
				!event.ctrlKey && !event.metaKey && !event.altKey &&
				target.tagName !== "INPUT" &&
				target.tagName !== "TEXTAREA" &&
				target.tagName !== "SELECT" &&
				!target.isContentEditable
			) {
				const searchEl = this.contentEl.querySelector<HTMLInputElement>(".memos-search");
				if (searchEl) {
					event.preventDefault();
					searchEl.focus();
					searchEl.select();
				}
				return;
			}

			if (!isEscapeKey(event)) {
				return;
			}

			if (target instanceof HTMLInputElement && target.classList.contains("memos-search")) {
				event.preventDefault();
				event.stopPropagation();
				if (target.value || this.searchTerm) {
					target.value = "";
					this.updateSearch("");
				} else {
					target.blur();
				}
				return;
			}

			if (target.closest(".memos-inline-editor")) {
				event.preventDefault();
				event.stopPropagation();
				event.stopImmediatePropagation();
				this.cancelInlineEditing();
				return;
			}

			event.preventDefault();
			event.stopPropagation();
		}, { capture: true });
		this.registerDomEvent(this.containerEl, "keyup", (event: KeyboardEvent) => {
			if (event.isComposing || !isEscapeKey(event)) {
				return;
			}

			const target = event.target as HTMLElement | null;
			if (!target || !this.containerEl.contains(target)) {
				return;
			}

			event.preventDefault();
			event.stopPropagation();
		}, { capture: true });
		await this.render();
	}

	async onClose(): Promise<void> {
		this.isClosed = true;
		this.renderGeneration++;
		this.voiceRecorder.cancel();
		this.shellRenderOwner.unload();
		this.pendingFrameIds.forEach((id) => {
			window.clearTimeout(id);
			window.cancelAnimationFrame(id);
		});
		this.pendingFrameIds.clear();
		this.memoRenderOwner.unload();
		this.suggestionTags = null;
		this.memos = [];
		this.dayHeads = [];
		this.contentEl.empty();
		this.renderedCards = new WeakMap();
		this.memoStreamContainerEl = this.stickyDayHeadEl = this.sidebarEl = this.sidebarOverlayEl = this.viewFiltersTreeEl = null;
		this.heatmapOwner = null;
		const others = [...this.app.workspace.getLeavesOfType(VIEW_TYPE_MEMOS), ...this.app.workspace.getLeavesOfType(VIEW_TYPE_MEMOS_SIDEBAR)].some(leaf => leaf.view !== this);
		if (!others) {
			this.plugin.memoStoreCache.clear();
			this.plugin.clearJournalStoreCache?.();
		} else {
			this.plugin.scheduleUnusedCacheRelease?.();
		}
	}

	/** 注册一个延迟回调,视图关闭时自动清理 */
	protected scheduleTimeout(callback: () => void, delay: number): void {
		if (this.isClosed) {
			return;
		}
		const id = window.setTimeout(() => {
			this.pendingFrameIds.delete(id);
			if (!this.isClosed) {
				callback();
			}
		}, delay);
		this.pendingFrameIds.add(id);
	}

	/** 注册一个 rAF 回调,视图关闭时自动清理 */
	protected scheduleFrame(callback: () => void): void {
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

	getActiveSourceMode(): StreamSourceMode {
		if (this.forceCompactLayout) return "memos";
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

	private setSourceMode(nextMode: StreamSourceMode): void {
		if (this.getActiveSourceMode() === nextMode) return;
		// Flush un-debounced search input so rapid type -> switch never drops the query.
		const searchInput = this.contentEl?.querySelector<HTMLInputElement>(".memos-search");
		if (searchInput && !this.isSearchComposing) {
			this.searchTerm = searchInput.value;
		}
		this.state = { ...this.state, sourceMode: nextMode };
		if (nextMode === "journal") {
			if (this.inlineEditingTarget && this.inlineEditingTarget.kind !== "journal") {
				this.inlineEditingMemoId = null;
				this.inlineEditingTarget = null;
				this.inlineEditorValue = "";
			}
			this.editingMemo = null;
			if (this.statusFilter === "archived" || this.statusFilter === "deleted") {
				this.statusFilter = "all";
			}
		} else if (nextMode === "memos" && this.inlineEditingTarget?.kind === "journal") {
			this.inlineEditingMemoId = null;
			this.inlineEditingTarget = null;
			this.inlineEditorValue = "";
		}
		if (Platform?.isPhone && !this.composerValue.trim() && !this.editingMemo) {
			this.isComposerExpanded = false;
		}
		this.resetVisibleMemoCount();
		this.closeSidebar();
		this.app?.workspace?.requestSaveLayout?.();
		this.plugin.scheduleUnusedCacheRelease?.();
		void this.render();
	}

	private getActiveJournalConcept(): JournalConcept {
		const saved = this.state.journalConcept;
		if (saved && this.journalSections.some((item) => item.concept === saved)) {
			return saved as JournalConcept;
		}
		if (this.journalSections.some((item) => item.concept === "Summary")) {
			return "Summary";
		}
		return this.journalSections[0]?.concept ?? "Summary";
	}

	private getJournalComposerPlaceholder(concept: JournalConcept): string {
		switch (concept) {
			case "Done":
				return t("view.journalPlaceholderDone");
			case "Todo":
				return t("view.journalPlaceholderTodo");
			case "Highlights":
			case "Grateful":
				return t("view.journalPlaceholderBullet");
			case "Weather":
				return t("view.journalComposerPlaceholder");
			default:
				return t("view.journalPlaceholderProse");
		}
	}

	private setJournalConcept(concept: JournalConcept): void {
		if (this.state.journalConcept === concept) return;
		this.state = { ...this.state, journalConcept: concept };
		// Keep settingsKey aligned so changing section dropdown does not rebuild the shell.
		this.renderedSettingsKey = this.computeSettingsKey();
		const placeholder = this.getJournalComposerPlaceholder(concept);
		const textareaEl = this.contentEl?.querySelector<HTMLTextAreaElement>(".memos-composer-input");
		if (textareaEl) {
			textareaEl.placeholder = placeholder;
		}
		const collapsedBarEl = this.contentEl?.querySelector<HTMLElement>(".memos-composer-collapsed-bar");
		if (collapsedBarEl) {
			collapsedBarEl.dataset.placeholder = placeholder;
		}
		const collapsedTextEl = this.contentEl?.querySelector<HTMLElement>(".memos-composer-collapsed-text");
		if (collapsedTextEl && !this.composerValue.trim()) {
			collapsedTextEl.textContent = placeholder;
		}
		this.app?.workspace?.requestSaveLayout?.();
	}

	private computeSettingsKey(): string {
		return JSON.stringify([
			this.plugin.settings,
			this.state,
			this.forceCompactLayout || this.isSidebarLeaf(),
			new Date().toDateString(),
		]);
	}

	private async readSnapshot(): Promise<MemoEntry[]> {
		const mode = this.getActiveSourceMode();
		const memoFolder = mode === "journal" ? "" : this.plugin.getMemoFolder();
		const memosPromise = memoFolder
			? loadMemosFromDailyNotes(
				this.app,
				memoFolder,
				this.plugin.settings.timestampFormat,
				this.plugin.settings.memoReadMode,
				this.plugin.settings.memoReadHeading,
				this.plugin.settings.boundFilePath || undefined,
				this.plugin.memoStoreCache,
			)
			: Promise.resolve<MemoEntry[]>([]);

		if (mode === "memos") return memosPromise;

		const journalFolder = this.plugin.getDailyNotesFolder();
		const journalFormat = this.plugin.getDailyNotesFormat();
		const excludedHeading = this.plugin.getJournalExcludedHeading();
		const journalPromise = loadJournalEntries(
			this.app,
			journalFolder,
			journalFormat,
			excludedHeading,
			this.plugin.settings.boundFilePath || undefined,
			this.plugin.getJournalStoreCache(),
		);

		if (mode === "journal") {
			const [journals, config] = await Promise.all([
				journalPromise,
				this.plugin.loadJustwriteConfig?.(),
			]);
			if (config?.sections?.length) {
				this.journalSections = config.sections;
			}
			return journals;
		}
		const [memos, journals] = await Promise.all([memosPromise, journalPromise]);
		if (!journals.length) return memos;
		if (!memos.length) return journals;
		return [...memos, ...journals];
	}

	protected async render(): Promise<void> {
		if (this.isClosed) return;
		const generation = ++this.renderGeneration;
		const memos = await this.readSnapshot();
		if (generation !== this.renderGeneration || this.isClosed) return;
		const settingsKey = this.computeSettingsKey();
		if (this.memoStreamContainerEl?.isConnected && settingsKey === this.renderedSettingsKey) {
			if (!this.snapshotMatches(memos)) this.applySnapshot(memos);
			return;
		}
		this.suggestionTags = null;
		this.memos = memos;
		this.renderedSettingsKey = settingsKey;
		this.rememberInlineFocus(this.contentEl);
		this.removeChild(this.shellRenderOwner);
		this.shellRenderOwner = new Component();
		this.addChild(this.shellRenderOwner);
		this.removeChild(this.memoRenderOwner);
		this.memoRenderOwner = new Component();
		this.addChild(this.memoRenderOwner);
		this.heatmapOwner = null;
		const { contentEl } = this;
		contentEl.empty();

		const shellEl = contentEl.createDiv({ cls: "memos-shell" });
		const isCompact = this.forceCompactLayout || this.isSidebarLeaf();
		shellEl.toggleClass("is-compact", isCompact);
		shellEl.addEventListener("click", (event) => {
			if (!this.inlineEditingMemoId) {
				return;
			}
			const target = event.target as HTMLElement | null;
			if (target?.closest(".memos-inline-editor") || target?.closest(".memos-card")) {
				return;
			}
			this.cancelInlineEditing();
		});

		this.sidebarOverlayEl = shellEl.createDiv({ cls: "memos-sidebar-overlay" });
		this.sidebarOverlayEl.addEventListener("click", () => {
			this.closeSidebar();
		});

		const layoutEl = shellEl.createDiv({ cls: "memos-layout" });
		const sidebarEl = layoutEl.createDiv({ cls: "memos-sidebar" });
		this.sidebarEl = sidebarEl;
		sidebarEl.createEl("div", {
			cls: "memos-brand",
			text: this.plugin.settings.displayName || t("view.displayName"),
		});

		const mainEl = layoutEl.createDiv({ cls: "memos-main" });
		const mainHeaderEl = mainEl.createDiv({ cls: "memos-main-header" });
		this.renderTopbar(mainHeaderEl);
		const composerEl = this.renderComposer(mainHeaderEl);
		const bodyEl = mainEl.createDiv({ cls: "memos-main-body" });
		const stickyDayHeadEl = bodyEl.createDiv({ cls: "memos-sticky-day-head" });
		stickyDayHeadEl.createSpan({ cls: "memos-sticky-day-head-label" });
		stickyDayHeadEl.addEventListener("click", () => {
			const labelText = stickyDayHeadEl.querySelector(".memos-sticky-day-head-label")?.textContent ?? "";
			if (!labelText) {
				return;
			}
			const dayHeads = bodyEl.querySelectorAll<HTMLElement>(".memos-day-head, .memos-journal-card-date");
			for (const head of Array.from(dayHeads)) {
				const text = head.querySelector(".memos-day-head-label")?.textContent ?? head.textContent;
				if (text === labelText) {
					(head.closest(".memos-card") ?? head).scrollIntoView({ behavior: "smooth", block: "start" });
					break;
				}
			}
		});
		const backToTopButtonEl = this.createBackToTopButton(mainEl, bodyEl);
		this.memoStreamContainerEl = bodyEl;
		this.stickyDayHeadEl = stickyDayHeadEl;
		this.bindMainInteractions(shellEl, composerEl, bodyEl, backToTopButtonEl);


		let filtered: MemoEntry[];
		if (isCompact) {
			filtered = this.getFilteredMemos();
		} else {
			const viewModel = buildViewModel(
				this.memos, this.searchTerm, this.activeTag, this.activeDayKey,
				this.sortOrder, this.statusFilter, this.viewFilter,
			);
			filtered = viewModel.filteredMemos;
			this.populateSidebar(
				sidebarEl,
				viewModel.totalMemos,
				viewModel.totalTags,
				viewModel.totalDays,
				viewModel.heatmap,
				viewModel.heatmapMonths,
				viewModel.tagStats,
				this.getStatusCounts(),
			);
		}
		this.renderMemoStream(bodyEl, filtered);
		this.updateStickyDayHead();
		if (this.isSidebarOpen) {
			this.openSidebar();
		}
	}

	private openSidebar(): void {
		this.isSidebarOpen = true;
		this.sidebarEl?.addClass("is-open");
		this.sidebarOverlayEl?.addClass("is-visible");
	}

	private closeSidebar(): void {
		this.isSidebarOpen = false;
		this.sidebarEl?.removeClass("is-open");
		this.sidebarOverlayEl?.removeClass("is-visible");
	}

	/** 判断当前视图是否位于左右侧边栏,用于切换紧凑布局 */
	private isSidebarLeaf(): boolean {
		const root = this.leaf?.getRoot?.();
		return Boolean(root) && (root === this.app?.workspace?.leftSplit || root === this.app?.workspace?.rightSplit);
	}

	private populateSidebar(
		sidebarEl: HTMLElement,
		totalMemos: number,
		totalTags: number,
		totalDays: number,
		heatmap: Array<{
			key: string;
			cells: Array<{ dayKey: string; count: number; level: number; isToday: boolean; previews: Array<{ time: string; content: string }> }>;
		}>,
		heatmapMonths: Array<{ label: string; column: number }>,
		tagStats: Array<{ tag: string; count: number }>,
		statusCounts: Record<MemosStatusFilter, number>,
	): void {
		sidebarEl.empty();
		sidebarEl.style.setProperty("--memos-heatmap-columns", String(heatmap.length));
		sidebarEl.createEl("div", {
			cls: "memos-brand",
			text: this.plugin.settings.displayName || t("view.displayName"),
		});
		this.renderSourceModeSwitcher(sidebarEl, false);

		const statsEl = sidebarEl.createDiv({ cls: "memos-stats" });
		this.renderStat(statsEl, String(totalMemos), t("view.notes"));
		this.renderStat(statsEl, String(totalTags), t("view.tags"));
		this.renderStat(statsEl, String(totalDays), t("view.days"));

		const heatmapSectionEl = sidebarEl.createDiv({ cls: "memos-heatmap-section" });
		this.populateHeatmapSection(heatmapSectionEl, heatmap, heatmapMonths);

		const filtersEl = sidebarEl.createDiv({ cls: "memos-filters" });
		this.renderStatusFilters(filtersEl, statusCounts);
		filtersEl.createEl("div", { cls: "memos-filters-heading", text: t("view.allTags") });
		const treeEl = filtersEl.createDiv({ cls: "memos-filter-tree" });
		this.renderTagTree(treeEl, buildTagTree(tagStats), 0);
	}

	private renderStatusFilters(
		parentEl: HTMLElement,
		statusCounts: Record<MemosStatusFilter, number>,
	): void {
		const wrapEl = parentEl.createDiv({ cls: "memos-status-filters" });
		this.createAllStatusFilterGroup(wrapEl, statusCounts.all);
		if (this.getActiveSourceMode() !== "journal") {
			this.createStatusFilterButton(wrapEl, "archived", t("view.archived"), "archive", statusCounts.archived);
			this.createStatusFilterButton(wrapEl, "deleted", t("view.deleted"), "trash-2", statusCounts.deleted);
		}
	}

	private createAllStatusFilterGroup(parentEl: HTMLElement, count: number): void {
		const groupEl = parentEl.createDiv({ cls: "memos-status-all-group" });
		const isAllActive = this.statusFilter === "all";
		const rowEl = groupEl.createDiv({
			cls: `memos-status-all-row${isAllActive ? " is-active" : ""}`,
		});

		const toggleEl = rowEl.createEl("button", {
			cls: `memos-status-all-toggle${this.isAllViewsExpanded ? " is-expanded" : ""}`,
			attr: {
				type: "button",
				"aria-expanded": String(this.isAllViewsExpanded),
				"aria-label": t("viewFilters.views"),
			},
		});
		setIcon(toggleEl, "chevron-right");

		const buttonEl = rowEl.createEl("button", {
			cls: `memos-status-filter-button${isAllActive ? " is-active" : ""}`,
			attr: {
				type: "button",
				"aria-pressed": String(isAllActive),
				"aria-label": `${t("view.all")} (${count})`,
				"data-status-filter": "all",
			},
		});
		const labelEl = buttonEl.createSpan({ cls: "memos-status-filter-label" });
		labelEl.createSpan({ text: t("view.all") });
		buttonEl.createSpan({ cls: "memos-status-filter-count", text: String(count) });

		const subTreeEl = groupEl.createDiv({ cls: "memos-view-filters" });
		this.viewFiltersTreeEl = subTreeEl;
		if (this.isAllViewsExpanded) {
			this.populateViewFilters(subTreeEl);
		} else {
			subTreeEl.hidden = true;
		}

		toggleEl.addEventListener("click", (event) => {
			event.stopPropagation();
			this.toggleAllViewsExpanded();
		});

		buttonEl.addEventListener("click", () => {
			const isPlainAll =
				this.statusFilter === "all" &&
				this.viewFilter === "none" &&
				!this.activeTag &&
				!this.activeDayKey;
			if (isPlainAll) {
				this.toggleAllViewsExpanded();
				return;
			}
			this.statusFilter = "all";
			this.viewFilter = "none";
			this.activeTag = null;
			this.activeDayKey = null;
			this.resetVisibleMemoCount();
			this.updateStatusFilterButtonStates();
			this.updateViewFilterButtonStates();
			this.updateTagFilterButtonStates();
			this.updateHeatmapCellStates();
			this.updateTitleDateState();
			this.refreshSidebarTagTree();
			this.closeSidebar();
			this.renderFilteredMemoStream();
		});
	}

	private toggleAllViewsExpanded(force?: boolean): void {
		const next = force ?? !this.isAllViewsExpanded;
		if (next === this.isAllViewsExpanded && this.viewFiltersTreeEl && !this.viewFiltersTreeEl.hidden === next) {
			return;
		}
		this.isAllViewsExpanded = next;
		const toggleEl = this.sidebarEl?.querySelector<HTMLElement>(".memos-status-all-toggle");
		if (toggleEl) {
			toggleEl.toggleClass("is-expanded", next);
			toggleEl.setAttribute("aria-expanded", String(next));
		}
		const treeEl = this.viewFiltersTreeEl;
		if (!treeEl) return;
		if (next) {
			treeEl.hidden = false;
			this.populateViewFilters(treeEl);
		} else {
			treeEl.hidden = true;
			treeEl.empty();
		}
	}

	private populateViewFilters(wrapEl: HTMLElement): void {
		wrapEl.empty();
		const counts = computeViewFilterCounts(this.memos);
		const filters: Array<{ id: Exclude<MemosViewFilter, "none" | "has-attachment" | "has-image" | "has-audio" | "has-video" | "has-file">; label: string; icon: string }> = [
			{ id: "today", label: t("viewFilters.today"), icon: "sun" },
			{ id: "week", label: t("viewFilters.week"), icon: "calendar-range" },
			{ id: "todo", label: t("viewFilters.todo"), icon: "check-square" },
			{ id: "tagged", label: t("viewFilters.tagged"), icon: "tag" },
			{ id: "has-link", label: t("viewFilters.hasLink"), icon: "link" },
		];
		for (const { id, label, icon } of filters) {
			const isActive = this.viewFilter === id;
			const buttonEl = wrapEl.createEl("button", {
				cls: `memos-view-filter-button${isActive ? " is-active" : ""}`,
				attr: {
					type: "button",
					"aria-pressed": String(isActive),
					"data-view-filter": id,
				},
			});
			const mainEl = buttonEl.createSpan({ cls: "memos-view-filter-main" });
			const iconEl = mainEl.createSpan({ cls: "memos-view-filter-icon" });
			setIcon(iconEl, icon);
			mainEl.createSpan({ cls: "memos-view-filter-label", text: label });
			buttonEl.createSpan({ cls: "memos-view-filter-count", text: String(counts[id]) });
			buttonEl.addEventListener("click", () => {
				const statusChanged = this.statusFilter !== "all";
				this.statusFilter = "all";
				this.viewFilter = this.viewFilter === id ? "none" : id;
				this.resetVisibleMemoCount();
				if (statusChanged) {
					this.updateStatusFilterButtonStates();
					this.refreshSidebarTagTree();
				}
				this.updateViewFilterButtonStates();
				this.closeSidebar();
				this.renderFilteredMemoStream();
			});
		}

		// 有附件:放在最后,点击弹出二级菜单选择附件类型(全部/图片/音频/视频/文件)
		const attachmentActive = this.isAttachmentFilterActive();
		const attachmentButtonEl = wrapEl.createEl("button", {
			cls: `memos-view-filter-button${attachmentActive ? " is-active" : ""}`,
			attr: {
				type: "button",
				"aria-pressed": String(attachmentActive),
				"aria-haspopup": "menu",
				"data-view-filter": "has-attachment",
			},
		});
		const attachmentMainEl = attachmentButtonEl.createSpan({ cls: "memos-view-filter-main" });
		const attachmentIconEl = attachmentMainEl.createSpan({ cls: "memos-view-filter-icon" });
		setIcon(attachmentIconEl, "paperclip");
		attachmentMainEl.createSpan({ cls: "memos-view-filter-label", text: this.getAttachmentFilterLabel() });
		attachmentButtonEl.createSpan({
			cls: "memos-view-filter-count",
			text: String(this.getActiveAttachmentCount(counts)),
		});
		attachmentButtonEl.addEventListener("click", (event) => {
			this.openAttachmentFilterMenu(event);
		});
	}

	private getActiveAttachmentCount(counts: ViewFilterCounts): number {
		switch (this.viewFilter) {
			case "has-image":
				return counts["has-image"];
			case "has-audio":
				return counts["has-audio"];
			case "has-video":
				return counts["has-video"];
			case "has-file":
				return counts["has-file"];
			default:
				return counts["has-attachment"];
		}
	}

	private refreshViewFilterCounts(): void {
		if (!this.isAllViewsExpanded || !this.viewFiltersTreeEl || this.viewFiltersTreeEl.hidden) {
			return;
		}
		const counts = computeViewFilterCounts(this.memos);
		this.viewFiltersTreeEl.querySelectorAll<HTMLElement>(".memos-view-filter-button").forEach((buttonEl) => {
			const id = buttonEl.dataset.viewFilter as MemosViewFilter | undefined;
			const countEl = buttonEl.querySelector(".memos-view-filter-count");
			if (!id || !countEl) return;
			if (id === "has-attachment") {
				countEl.textContent = String(this.getActiveAttachmentCount(counts));
			} else if (id in counts) {
				countEl.textContent = String(counts[id as keyof ViewFilterCounts]);
			}
		});
	}

	private updateViewFilterButtonStates(): void {
		const counts = this.isAllViewsExpanded ? computeViewFilterCounts(this.memos) : null;
		this.sidebarEl?.querySelectorAll(".memos-view-filter-button").forEach((buttonEl) => {
			if (!(buttonEl instanceof HTMLElement)) {
				return;
			}
			const id = buttonEl.dataset.viewFilter as MemosViewFilter | undefined;
			const isActive = id === "has-attachment" ? this.isAttachmentFilterActive() : id === this.viewFilter;
			buttonEl.toggleClass("is-active", isActive);
			buttonEl.setAttribute("aria-pressed", String(isActive));
			if (id === "has-attachment") {
				const labelEl = buttonEl.querySelector(".memos-view-filter-label");
				if (labelEl) {
					labelEl.textContent = this.getAttachmentFilterLabel();
				}
				const countEl = buttonEl.querySelector(".memos-view-filter-count");
				if (countEl && counts) {
					countEl.textContent = String(this.getActiveAttachmentCount(counts));
				}
			}
		});
	}

	/** 当前是否启用了任意附件类筛选(has-attachment 或任一子类型) */
	private isAttachmentFilterActive(): boolean {
		return (
			this.viewFilter === "has-attachment" ||
			this.viewFilter === "has-image" ||
			this.viewFilter === "has-audio" ||
			this.viewFilter === "has-video" ||
			this.viewFilter === "has-file"
		);
	}

	/** 附件筛选项当前应显示的标签(选中子类型时显示子类型名) */
	private getAttachmentFilterLabel(): string {
		switch (this.viewFilter) {
			case "has-image":
				return t("viewFilters.attachmentImage");
			case "has-audio":
				return t("viewFilters.attachmentAudio");
			case "has-video":
				return t("viewFilters.attachmentVideo");
			case "has-file":
				return t("viewFilters.attachmentFile");
			case "has-attachment":
			default:
				return t("viewFilters.hasAttachment");
		}
	}

	/** 附件筛选二级菜单:选择全部附件或指定类型,再次点击已选项则清除筛选 */
	private openAttachmentFilterMenu(event: MouseEvent): void {
		const menu = new Menu();
		const options: Array<{ id: MemosViewFilter; label: string; icon: string }> = [
			{ id: "has-attachment", label: t("viewFilters.hasAttachment"), icon: "paperclip" },
			{ id: "has-image", label: t("viewFilters.attachmentImage"), icon: "image" },
			{ id: "has-audio", label: t("viewFilters.attachmentAudio"), icon: "audio-file" },
			{ id: "has-video", label: t("viewFilters.attachmentVideo"), icon: "film" },
			{ id: "has-file", label: t("viewFilters.attachmentFile"), icon: "file-text" },
		];
		for (const { id, label, icon } of options) {
			menu.addItem((item) => {
				item.setTitle(label).setIcon(icon);
				if (this.viewFilter === id) {
					item.setChecked(true);
				}
				item.onClick(() => {
					const statusChanged = this.statusFilter !== "all";
					this.statusFilter = "all";
					this.viewFilter = this.viewFilter === id ? "none" : id;
					this.resetVisibleMemoCount();
					if (statusChanged) {
						this.updateStatusFilterButtonStates();
						this.refreshSidebarTagTree();
					}
					this.updateViewFilterButtonStates();
					this.closeSidebar();
					this.renderFilteredMemoStream();
				});
			});
		}
		menu.showAtMouseEvent(event);
	}

	private updateTagFilterButtonStates(): void {
		this.sidebarEl?.querySelectorAll(".memos-filter-item").forEach((buttonEl) => {
			if (!(buttonEl instanceof HTMLElement)) {
				return;
			}
			const tagPath = buttonEl.dataset.tagPath;
			const isActive = tagPath === this.activeTag;
			buttonEl.toggleClass("is-active", isActive);
		});
	}

	private createStatusFilterButton(
		parentEl: HTMLElement,
		filter: Exclude<MemosStatusFilter, "active">,
		label: string,
		icon: string,
		count: number,
	): void {
		const buttonEl = parentEl.createEl("button", {
			cls: `memos-status-filter-button${this.statusFilter === filter ? " is-active" : ""}`,
			attr: {
				type: "button",
				"aria-pressed": String(this.statusFilter === filter),
				"aria-label": `${label} memos (${count})`,
				"data-status-filter": filter,
			},
		});
		const labelEl = buttonEl.createSpan({ cls: "memos-status-filter-label" });
		const iconEl = labelEl.createSpan({ cls: "memos-status-filter-icon" });
		setIcon(iconEl, icon);
		labelEl.createSpan({ text: label });
		buttonEl.createSpan({ cls: "memos-status-filter-count", text: String(count) });
		buttonEl.addEventListener("click", () => {
			if (filter === "all") {
				this.statusFilter = "all";
			} else {
				this.statusFilter = this.statusFilter === filter ? "all" : filter;
			}
			this.viewFilter = "none";
			this.activeTag = null;
			this.resetVisibleMemoCount();
			this.updateStatusFilterButtonStates();
			this.updateViewFilterButtonStates();
			this.updateTagFilterButtonStates();
			this.refreshSidebarTagTree();
			this.closeSidebar();
			this.renderFilteredMemoStream();
		});
		if (filter === "deleted") {
			buttonEl.addEventListener("contextmenu", (event) => {
				event.preventDefault();
				this.openDeletedFilterMenu(event);
			});
		}
	}

	private updateStatusFilterButtonStates(): void {
		this.contentEl.querySelectorAll<HTMLElement>(".memos-status-all-row").forEach((rowEl) => {
			rowEl.toggleClass("is-active", this.statusFilter === "all");
		});
		this.contentEl.querySelectorAll<HTMLElement>(".memos-status-filter-button").forEach((buttonEl) => {
			const filter = buttonEl.dataset.statusFilter;
			const isActive = filter === this.statusFilter;
			buttonEl.toggleClass("is-active", isActive);
			buttonEl.setAttribute("aria-pressed", String(isActive));
		});
	}

	private updateHeatmapCellStates(): void {
		this.contentEl.querySelectorAll<HTMLElement>(".memos-heatmap-cell").forEach((cellEl) => {
			const isActive = cellEl.dataset.dayKey === this.activeDayKey;
			cellEl.toggleClass("is-active", isActive);
			cellEl.setAttribute("aria-pressed", String(isActive));
		});
	}

	private updateTitleDateState(): void {
		const titleEl = this.contentEl.querySelector<HTMLElement>(".memos-title");
		if (!titleEl) {
			return;
		}

		this.renderTitleDateState(titleEl);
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
		if (this.editingMemo) return this.editingMemo.sourcePath;
		if (this.getActiveSourceMode() === "journal") {
			return this.plugin.getTodayJournalNotePath?.() ?? this.plugin.getTodayDailyNotePath();
		}
		return this.plugin.getTodayDailyNotePath();
	}

	private getSearchPlaceholder(): string {
		switch (this.getActiveSourceMode()) {
			case "journal":
				return t("view.searchPlaceholderJournal");
			case "all":
				return t("view.searchPlaceholderAll");
			case "memos":
			default:
				return t("view.searchPlaceholder");
		}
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
		if (!this.forceCompactLayout) {
			this.renderSourceModeSwitcher(topbarEl, true);
		}

		const actionsEl = topbarEl.createDiv({ cls: "memos-topbar-actions" });
		const randomWalkButtonEl = actionsEl.createEl("button", {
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

		const searchEl = actionsEl.createEl("input", {
			type: "search",
			cls: "memos-search",
			placeholder: this.getSearchPlaceholder(),
		});
		searchEl.value = this.searchTerm;
		searchEl.addEventListener("compositionstart", () => {
			this.isSearchComposing = true;
		});
		searchEl.addEventListener("compositionend", () => {
			this.isSearchComposing = false;
			this.updateSearch(searchEl.value);
		});
		let searchDebounceTimer: number | null = null;
		this.shellRenderOwner.register(() => {
			if (searchDebounceTimer !== null) window.clearTimeout(searchDebounceTimer);
		});
		searchEl.addEventListener("input", () => {
			if (this.isSearchComposing) {
				return;
			}

			if (searchDebounceTimer !== null) {
				window.clearTimeout(searchDebounceTimer);
			}
			searchDebounceTimer = window.setTimeout(() => {
				this.updateSearch(searchEl.value);
			}, 200);
		});
		return searchEl;
	}

	private renderTitleDateState(titleEl: HTMLElement): void {
		titleEl.empty();
		if (this.activeDayKey) {
			const homeButton = titleEl.createEl("button", {
				cls: "memos-title-home is-icon",
				attr: {
					type: "button",
					"aria-label": `Clear date filter ${this.activeDayKey}`,
				},
			});
			setIcon(homeButton, "home");
			homeButton.addEventListener("click", () => {
				this.activeDayKey = null;
				this.resetVisibleMemoCount();
				this.updateHeatmapCellStates();
				this.updateTitleDateState();
				this.renderFilteredMemoStream();
			});

			titleEl.createSpan({ cls: "memos-title-separator", text: "/" });
			titleEl.createSpan({ cls: "memos-title-date-label", text: this.activeDayKey });
		} else {
			const homeButton = titleEl.createEl("button", {
				cls: "memos-title-home is-icon",
				attr: {
					type: "button",
					"aria-label": t("view.displayName"),
				},
			});
			setIcon(homeButton, "home");
		}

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
		if (this.searchTerm === value) {
			return;
		}

		this.searchTerm = value;
		this.resetVisibleMemoCount();
		this.renderFilteredMemoStream();
	}

	private renderComposer(parentEl: HTMLElement): HTMLElement {
		const sourceMode = this.getActiveSourceMode();
		const isJournalMode = sourceMode === "journal";
		const composerEl = parentEl.createDiv({
			cls: `memos-composer${this.editingMemo ? " is-editing" : ""}${isJournalMode ? " is-journal-composer" : ""}`,
		});
		const composerPlaceholder = isJournalMode
			? this.getJournalComposerPlaceholder(this.getActiveJournalConcept())
			: sourceMode === "all"
				? t("view.composerPlaceholderAll")
				: t("view.composerPlaceholder");
		// 收缩条:空闲时显示占位文案,有未发草稿/引用时明确提示并支持一键清空
		const collapsedRowEl = composerEl.createDiv({ cls: "memos-composer-collapsed-row" });
		const collapsedBarEl = collapsedRowEl.createEl("button", {
			cls: "memos-composer-collapsed-bar",
			attr: { type: "button", "aria-expanded": "false" },
		});
		collapsedBarEl.dataset.placeholder = composerPlaceholder;
		const collapsedIconEl = collapsedBarEl.createSpan({ cls: "memos-composer-collapsed-icon" });
		setIcon(collapsedIconEl, isJournalMode ? "book-open" : "plus");
		collapsedBarEl.createSpan({ cls: "memos-composer-collapsed-text", text: composerPlaceholder });
		const collapsedClearBtn = collapsedRowEl.createEl("button", {
			cls: "memos-composer-collapsed-clear",
			attr: {
				type: "button",
				"aria-label": t("view.clearDraft"),
				title: t("view.clearDraft"),
			},
		});
		setIcon(collapsedClearBtn, "x");
		collapsedClearBtn.hidden = true;
		collapsedClearBtn.addEventListener("click", (event) => {
			event.preventDefault();
			event.stopPropagation();
			this.clearComposerDraft(false);
		});
		if (isJournalMode) {
			const headerRowEl = composerEl.createDiv({ cls: "memos-composer-journal-header" });
			const selectorWrapEl = headerRowEl.createDiv({ cls: "memos-journal-section-wrap" });
			const iconEl = selectorWrapEl.createSpan({ cls: "memos-journal-bar-icon" });
			setIcon(iconEl, "book-open");
			const selectEl = selectorWrapEl.createEl("select", {
				cls: "memos-journal-section-select",
				attr: { "aria-label": t("view.journalSectionLabel") },
			});
			const activeConcept = this.getActiveJournalConcept();
			for (const section of this.journalSections) {
				const optionLabel = section.heading.replace(/^#+\s+/, "");
				const opt = selectEl.createEl("option", {
					text: optionLabel,
					attr: { value: section.concept },
				});
				if (section.concept === activeConcept) {
					opt.selected = true;
				}
			}
			selectEl.value = activeConcept;
			selectEl.addEventListener("change", () => {
				this.setJournalConcept(selectEl.value as JournalConcept);
			});

			const openTodayBtn = headerRowEl.createEl("button", {
				cls: "memos-journal-open-today-ghost",
				attr: { type: "button", "aria-label": t("view.openTodayJournal") },
			});
			const btnIcon = openTodayBtn.createSpan({ cls: "memos-journal-open-today-icon" });
			setIcon(btnIcon, "file-pen-line");
			openTodayBtn.createSpan({ text: t("view.openTodayJournal") });
			openTodayBtn.addEventListener("click", () => {
				void this.plugin.openTodayJournalNote();
			});
		}
		const editorWrapEl = composerEl.createDiv({ cls: "memos-composer-editor" });
		const textareaEl = editorWrapEl.createEl("textarea", {
			cls: "memos-composer-input",
			attr: { placeholder: composerPlaceholder },
		});
		const previewEl = editorWrapEl.createDiv({ cls: "memos-composer-preview markdown-rendered" });
		previewEl.addEventListener("dblclick", () => {
			if (!this.isComposerPreview) {
				return;
			}
			this.isComposerPreview = false;
			const previewBtn = composerEl.querySelector(".memos-preview-toggle");
			if (previewBtn instanceof HTMLElement) {
				setIcon(previewBtn, "eye");
				previewBtn.removeClass("is-active");
			}
			void renderPreviewState();
			textareaEl.focus();
		});
		const wikilinkSuggestEl = editorWrapEl.createDiv({ cls: "memos-wikilink-suggest", attr: { hidden: "hidden" } });
		const tagSuggestEl = editorWrapEl.createDiv({ cls: "memos-wikilink-suggest memos-tag-suggest", attr: { hidden: "hidden" } });
		const selectionToolbar = editorWrapEl.createDiv({ cls: "memos-selection-toolbar" });
		this.createSelectionToolbar(selectionToolbar, textareaEl, (value) => {
			this.composerValue = value;
			this.syncComposerDraftUI(composerEl);
		});
		textareaEl.value = this.composerValue;
		this.autosizeTextarea(textareaEl);
		if (!this.isComposerExpanded && !this.editingMemo && !this.composerValue) {
			composerEl.addClass("is-collapsed");
		}
		collapsedBarEl.addEventListener("click", () => {
			this.isComposerExpanded = true;
			this.setComposerCollapsed(false);
			this.scheduleTimeout(() => textareaEl.focus(), 0);
		});
		textareaEl.addEventListener("focus", () => {
			this.isComposerExpanded = true;
			this.setComposerCollapsed(false);
		});
		let lastComposerInteractionAt = 0;
		const markComposerInteraction = (): void => {
			lastComposerInteractionAt = Date.now();
		};
		composerEl.addEventListener("pointerdown", markComposerInteraction, { capture: true, passive: true });
		composerEl.addEventListener("touchstart", markComposerInteraction, { capture: true, passive: true });
		textareaEl.addEventListener("blur", () => {
			if (!Platform?.isPhone) {
				return;
			}
			// 延迟检查:点击工具栏按钮或分区下拉框会造成瞬时失焦,此时不应收缩
			this.scheduleTimeout(() => {
				if (this.editingMemo || this.composerValue.trim() || this.isComposerPreview) {
					return;
				}
				if (Date.now() - lastComposerInteractionAt < 600) {
					return;
				}
				if (composerEl.contains(document.activeElement)) {
					return;
				}
				this.setComposerCollapsed(true);
			}, 150);
		});
		textareaEl.addEventListener("input", () => {
			this.composerValue = textareaEl.value;
			this.autosizeTextarea(textareaEl);
			this.syncComposerDraftUI(composerEl);
			if (this.isComposerPreview) {
				void this.renderComposerPreview(previewEl);
			}
		});
		textareaEl.addEventListener("paste", (event) => {
			void this.handleTextareaPaste(
				event,
				textareaEl,
				this.getComposerSourcePath(),
				(value) => {
					this.composerValue = value;
					this.syncComposerDraftUI(composerEl);
					if (this.isComposerPreview) {
						void this.renderComposerPreview(previewEl);
					}
				},
			);
		});

		const renderPreviewState = async (): Promise<void> => {
			if (this.isComposerPreview) {
				textareaEl.addClass("is-hidden");
				selectionToolbar.addClass("is-hidden");
				previewEl.addClass("is-visible");
				await this.renderComposerPreview(previewEl);
			} else {
				textareaEl.removeClass("is-hidden");
				selectionToolbar.removeClass("is-hidden");
				previewEl.removeClass("is-visible");
				this.clearMarkdownPreview(previewEl);
			}
		};

		const footerEl = composerEl.createDiv({ cls: "memos-composer-footer" });
		const toolsEl = footerEl.createDiv({ cls: "memos-composer-tools" });
		this.createFormattingTools(toolsEl, textareaEl, (value) => {
			this.composerValue = value;
			this.syncComposerDraftUI(composerEl);
			if (this.isComposerPreview) {
				void this.renderComposerPreview(previewEl);
			}
		}, this.getComposerSourcePath());
		this.createToolDivider(toolsEl);
		this.createToolButton(toolsEl, this.isComposerPreview ? "pencil" : "eye", t("view.togglePreview"), () => {
			this.isComposerPreview = !this.isComposerPreview;
			const previewBtn = toolsEl.querySelector(".memos-preview-toggle");
			if (previewBtn instanceof HTMLElement) {
				setIcon(previewBtn, this.isComposerPreview ? "pencil" : "eye");
				previewBtn.toggleClass("is-active", this.isComposerPreview);
			}
			void renderPreviewState();
		});
		const previewToggle = toolsEl.querySelector(".memos-tool-button:last-child");
		if (previewToggle instanceof HTMLElement) {
			previewToggle.addClass("memos-preview-toggle");
			if (this.isComposerPreview) {
				previewToggle.addClass("is-active");
			}
		}
		// 移动端:全屏编辑,缓解小输入框编辑长文本的体验问题
		if (Platform?.isPhone) {
			this.createToolDivider(toolsEl);
			this.createToolButton(toolsEl, "maximize", t("view.expandEditor"), () => {
				new MemosFullscreenEditorModal(
					this.app,
					this.composerValue,
					(value) => {
						this.composerValue = value;
						textareaEl.value = value;
						this.autosizeTextarea(textareaEl);
						this.syncComposerDraftUI(composerEl);
						composerEl.removeClass("is-collapsed");
						if (this.isComposerPreview) {
							void this.renderComposerPreview(previewEl);
						}
					},
				).open();
			});
		}
		this.bindEditorCompletion(textareaEl, wikilinkSuggestEl, tagSuggestEl,
			this.getComposerSourcePath(), value => {
				this.composerValue = value;
				this.syncComposerDraftUI(composerEl);
			});

		void renderPreviewState();

		const footerActionsEl = footerEl.createDiv({ cls: "memos-composer-footer-actions" });
		const clearDraftButton = footerActionsEl.createEl("button", {
			cls: "memos-tool-button memos-composer-clear",
			attr: {
				type: "button",
				"aria-label": t("view.clearDraft"),
				title: t("view.clearDraft"),
			},
		});
		setIcon(clearDraftButton, "eraser");
		clearDraftButton.hidden = true;
		clearDraftButton.addEventListener("click", () => {
			this.clearComposerDraft(true);
		});

		const collapseButton = footerActionsEl.createEl("button", {
			cls: "memos-tool-button memos-composer-collapse",
			attr: {
				type: "button",
				"aria-label": t("view.collapseComposer"),
				title: t("view.collapseComposer"),
			},
		});
		setIcon(collapseButton, "chevron-up");
		collapseButton.addEventListener("click", () => {
			this.setComposerCollapsed(true);
			collapsedBarEl.focus();
		});

		const submitLabel = isJournalMode ? t("view.saveJournal") : t("view.saveMemo");
		const submitButton = footerActionsEl.createEl("button", {
			cls: "memos-submit",
			text: submitLabel,
		});
		submitButton.setAttribute("aria-label", submitLabel);
		submitButton.addEventListener("click", () => {
			void this.saveComposerMemo();
		});

		this.syncComposerDraftUI(composerEl);
		return composerEl;
	}

	private async renderComposerPreview(previewEl: HTMLElement): Promise<void> {
		this.clearMarkdownPreview(previewEl);
		if (!this.composerValue.trim()) {
			previewEl.createDiv({ cls: "memos-composer-preview-empty", text: t("view.composerPlaceholder") });
			return;
		}
		await this.renderOwnedPreview(previewEl, this.composerValue,
			this.getComposerSourcePath(), this.shellRenderOwner);
	}

	private clearMarkdownPreview(element: HTMLElement): void {
		const previous = this.previewOwners.get(element);
		if (previous) previous.parent.removeChild(previous.owner);
		this.previewOwners.delete(element);
		element.empty();
	}

	private async renderOwnedPreview(element: HTMLElement, content: string, sourcePath: string, parent: Component): Promise<void> {
		if (this.isClosed || !element.isConnected) return;
		this.clearMarkdownPreview(element);
		const owner = new Component();
		parent.addChild(owner);
		const container = element.createDiv();
		this.previewOwners.set(element, { owner, parent });
		owner.register(() => { container.remove(); this.previewOwners.delete(element); });
		await MarkdownRenderer.render(this.app, content, container, sourcePath, owner);
	}

	private getViewFilterLabel(filter: MemosViewFilter): string {
		switch (filter) {
			case "today":
				return t("viewFilters.today");
			case "week":
				return t("viewFilters.week");
			case "todo":
				return t("viewFilters.todo");
			case "tagged":
				return t("viewFilters.tagged");
			case "has-link":
				return t("viewFilters.hasLink");
			case "has-image":
				return t("viewFilters.attachmentImage");
			case "has-audio":
				return t("viewFilters.attachmentAudio");
			case "has-video":
				return t("viewFilters.attachmentVideo");
			case "has-file":
				return t("viewFilters.attachmentFile");
			case "has-attachment":
				return t("viewFilters.hasAttachment");
			case "none":
			default:
				return "";
		}
	}

	private clearAllFilters(): void {
		this.searchTerm = "";
		this.activeTag = null;
		this.activeDayKey = null;
		this.viewFilter = "none";
		this.statusFilter = "all";
		const searchInput = this.contentEl?.querySelector<HTMLInputElement>(".memos-search");
		if (searchInput) searchInput.value = "";
		this.resetVisibleMemoCount();
		this.updateStatusFilterButtonStates();
		this.updateViewFilterButtonStates();
		this.updateTagFilterButtonStates();
		this.updateHeatmapCellStates();
		this.updateTitleDateState();
		this.refreshSidebarTagTree();
		this.renderFilteredMemoStream();
	}

	private renderActiveFilterBar(parentEl: HTMLElement, matchedCount: number): void {
		const trimmedSearch = this.searchTerm.trim();
		const hasStatus = this.statusFilter === "archived" || this.statusFilter === "deleted";
		const hasView = this.viewFilter !== "none";
		if (!trimmedSearch && !this.activeTag && !this.activeDayKey && !hasView && !hasStatus) {
			return;
		}

		const barEl = parentEl.createDiv({ cls: "memos-active-filter-bar" });
		barEl.createSpan({
			cls: "memos-active-filter-count",
			text: t("view.activeFilterCount", matchedCount),
		});

		const addChip = (label: string, onRemove: () => void): void => {
			const chipEl = barEl.createEl("button", {
				cls: "memos-filter-chip",
				attr: { type: "button", "aria-label": `${t("view.clearFilters")}: ${label}` },
			});
			chipEl.createSpan({ cls: "memos-filter-chip-label", text: label });
			const closeEl = chipEl.createSpan({ cls: "memos-filter-chip-close" });
			setIcon(closeEl, "x");
			chipEl.addEventListener("click", () => {
				onRemove();
				this.resetVisibleMemoCount();
				this.updateStatusFilterButtonStates();
				this.updateViewFilterButtonStates();
				this.updateTagFilterButtonStates();
				this.updateHeatmapCellStates();
				this.updateTitleDateState();
				this.renderFilteredMemoStream();
			});
		};

		if (hasStatus) {
			addChip(
				this.statusFilter === "archived" ? t("view.archived") : t("view.deleted"),
				() => {
					this.statusFilter = "all";
					this.refreshSidebarTagTree();
				},
			);
		}
		if (hasView) {
			addChip(this.getViewFilterLabel(this.viewFilter), () => {
				this.viewFilter = "none";
			});
		}
		if (this.activeDayKey) {
			addChip(this.activeDayKey, () => {
				this.activeDayKey = null;
			});
		}
		if (this.activeTag) {
			addChip(this.activeTag, () => {
				this.activeTag = null;
			});
		}
		if (trimmedSearch) {
			addChip(`"${trimmedSearch}"`, () => {
				this.searchTerm = "";
				const searchInput = this.contentEl?.querySelector<HTMLInputElement>(".memos-search");
				if (searchInput) searchInput.value = "";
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
		this.rememberInlineFocus(parentEl);
		this.removeChild(this.memoRenderOwner);
		this.memoRenderOwner = new Component();
		this.addChild(this.memoRenderOwner);
		// 先创建新容器再删除旧 DOM,避免高度坍缩导致的闪动
		this.dayHeads = [];
		this.renderedCards = new WeakMap();
		const oldStreams = parentEl.querySelectorAll(".memos-stream");
		const listEl = parentEl.createDiv({ cls: "memos-stream" });
		// 新容器已插入 DOM,现在安全删除旧容器
		oldStreams.forEach((el) => el.remove());
		this.renderActiveFilterBar(listEl, memos.length);
		const pending = this.inlineEditingTarget;
		if (pending && !memos.some(memo => memoDisclosureKey(memo) === this.inlineEditingMemoId)) {
			void this.renderMemoCard(listEl, pending, undefined, true);
		}
		if (!memos.length && !pending) {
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
			if (!this.forceCompactLayout && mode !== "all" && (this.searchTerm.trim() || this.activeTag || this.activeDayKey)) {
				const switchBtn = emptyEl.createEl("button", {
					cls: "memos-empty-action",
					text: t("view.searchInAll"),
					attr: { type: "button" },
				});
				switchBtn.addEventListener("click", () => {
					this.setSourceMode("all");
				});
			}
			return;
		}

		const isJournalOnlyMode = this.getActiveSourceMode() === "journal";
		let visibleEnd = Math.min(memos.length, this.visibleMemoCount);
		const batchSize = 10;
		let lastDayKey = "";
		let index = 0;

		const renderBatch = (): void => {
			if (this.isClosed || !listEl.isConnected) return;
			const end = Math.min(index + batchSize, visibleEnd);
			for (; index < end; index++) {
				const memo = memos[index]!;
				if (!isJournalOnlyMode && memo.dayKey !== lastDayKey) {
					lastDayKey = memo.dayKey;
					const dayHeadEl = listEl.createDiv({ cls: "memos-day-head" });
					this.dayHeads.push(dayHeadEl);
					dayHeadEl.createSpan({ cls: "memos-day-head-label", text: formatReadableDay(memo.dayKey) });
				}
				void this.renderMemoCard(listEl, memo);
			}
			if (index < visibleEnd) {
				this.scheduleTimeout(renderBatch, 0);
			} else if (this.forceCompactLayout) {
				listEl.querySelector(".memos-new-memo-hint")?.remove();
				// 所有卡片渲染完成后,在列表底部添加虚线框占位符
				const hintEl = listEl.createDiv({ cls: "memos-new-memo-hint" });
				setIcon(hintEl, "plus");
				// 把回到底部按钮移到内容末尾(sticky bottom 需要正确的 DOM 顺序)
				const scrollBtn = parentEl.querySelector(":scope > .memos-scroll-to-bottom");
				if (scrollBtn) {
					parentEl.appendChild(scrollBtn);
				}
			}
			if (index === visibleEnd) renderLoadMore();
		};

		const renderLoadMore = (): void => {
		if (visibleEnd < memos.length) {
			const loadMoreWrapEl = listEl.createDiv({ cls: "memos-load-more-wrap" });
			const remainingCount = memos.length - visibleEnd;
			const loadMoreButtonEl = loadMoreWrapEl.createEl("button", {
				cls: "memos-load-more-button",
				text: t("view.loadMore", remainingCount),
				attr: {
					type: "button",
					"aria-label": `Load ${Math.min(MEMOS_PAGE_SIZE, remainingCount)} more memos`,
				},
			});
			loadMoreButtonEl.addEventListener("click", () => {
				loadMoreWrapEl.remove();
				listEl.querySelector(".memos-new-memo-hint")?.remove();
				this.visibleMemoCount += MEMOS_PAGE_SIZE;
				visibleEnd = Math.min(memos.length, this.visibleMemoCount);
				renderBatch();
			});
		}
		};
		renderBatch();
	}

	private renderFilteredMemoStream(): void {
		if (!this.memoStreamContainerEl) {
			return;
		}

		// 保存滚动位置(重建 .memos-stream DOM 会丢失 scrollTop)
		const savedScrollTop = this.memoStreamContainerEl.scrollTop;

		const filteredMemos = filterMemos(
			this.memos,
			this.searchTerm,
			this.activeTag,
			this.activeDayKey,
			this.sortOrder,
			this.statusFilter,
			this.viewFilter,
		);
		this.renderMemoStream(this.memoStreamContainerEl, filteredMemos);
		this.updateStickyDayHead();

		const container = this.memoStreamContainerEl;
		this.trackMemoStreamLayout(() => {
			if (container.scrollTop !== savedScrollTop) container.scrollTop = savedScrollTop;
		}, 250);
	}

	/** Adjust only when async Markdown changes layout, and stop on user navigation. */
	protected trackMemoStreamLayout(adjust: () => void, durationMs = 1000): void {
		this.stopScrollTracking?.();
		const container = this.memoStreamContainerEl;
		const stream = container?.querySelector(".memos-stream");
		if (!container || !stream) return;
		adjust();
		const observer = new ResizeObserver(adjust);
		observer.observe(stream);
		const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
		const stop = (): void => {
			observer.disconnect();
			window.clearTimeout(timer);
			for (const event of events) container.removeEventListener(event, stop);
			if (this.stopScrollTracking === stop) this.stopScrollTracking = null;
		};
		const timer = window.setTimeout(stop, durationMs);
		for (const event of events) container.addEventListener(event, stop, { passive: true });
		this.stopScrollTracking = stop;
		this.memoRenderOwner.register(stop);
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

		// 渲染前记录是否接近底部(用于紧凑视图决定滚动行为)
		const container = this.memoStreamContainerEl;
		const wasNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 100;

		const generation = ++this.renderGeneration;
		const memos = await this.readSnapshot();
		if (generation !== this.renderGeneration || this.isClosed) return;
		if (!followNewMemo && this.snapshotMatches(memos)) return;
		this.applySnapshot(memos);
		if (followNewMemo) this.scrollToNewMemo(wasNearBottom);
	}

	private snapshotMatches(memos: MemoEntry[]): boolean {
		return memos.length === this.memos.length && memos.every((memo, i) => memo === this.memos[i]);
	}

	private applySnapshot(memos: MemoEntry[]): void {
		this.suggestionTags = null;
		this.memos = memos;
		this.refreshSidebarStatusCounts();
		this.refreshSidebarTagTree();
		this.refreshSidebarHeatmap();
		this.renderFilteredMemoStream();
	}

	/** 保存 memo 后滚动到新内容;主视图无操作,紧凑视图重写为滚到底部 */
	protected scrollToNewMemo(wasNearBottom: boolean): void {
		// 主视图:保持当前滚动位置,不自动跳转
	}

	private refreshSidebarHeatmap(): void {
		const sectionEl = this.sidebarEl?.querySelector(".memos-heatmap-section");
		if (!(sectionEl instanceof HTMLElement)) {
			return;
		}
		const viewModel = buildMemoHeatmap(this.memos);
		sectionEl.empty();
		this.populateHeatmapSection(sectionEl, viewModel.heatmap, viewModel.heatmapMonths);
	}

	private populateHeatmapSection(
		heatmapSectionEl: HTMLElement,
		heatmap: HeatmapWeek[],
		heatmapMonths: HeatmapMonthLabel[],
	): void {
		if (this.heatmapOwner) this.shellRenderOwner.removeChild(this.heatmapOwner);
		const owner = new Component();
		this.heatmapOwner = owner;
		this.shellRenderOwner.addChild(owner);
		const heatmapPreviewEl = document.body.createDiv({ cls: "memos-heatmap-preview" });
		let heatmapPreviewTimer: ReturnType<typeof setTimeout> | null = null;
		let previewGeneration = 0;
		let previewOwner: Component | null = null;
		const clearPreview = (): void => {
			previewGeneration++;
			if (previewOwner) owner.removeChild(previewOwner);
			previewOwner = null;
			heatmapPreviewEl.removeClass("is-visible");
			heatmapPreviewEl.empty();
		};
		owner.register(() => {
			if (heatmapPreviewTimer !== null) clearTimeout(heatmapPreviewTimer);
			clearPreview();
			heatmapPreviewEl.remove();
		});

		const scheduleHideHeatmapPreview = (): void => {
			if (heatmapPreviewTimer !== null) clearTimeout(heatmapPreviewTimer);
			heatmapPreviewTimer = setTimeout(() => {
				heatmapPreviewTimer = null;
				clearPreview();
			}, 150);
		};

		const cancelHideHeatmapPreview = (): void => {
			if (heatmapPreviewTimer !== null) {
				clearTimeout(heatmapPreviewTimer);
				heatmapPreviewTimer = null;
			}
		};

		heatmapPreviewEl.addEventListener("mouseenter", () => {
			cancelHideHeatmapPreview();
		});
		heatmapPreviewEl.addEventListener("mouseleave", () => {
			clearPreview();
		});

		const heatmapGridEl = heatmapSectionEl.createDiv({ cls: "memos-heatmap-grid" });
		heatmapGridEl.style.setProperty("--memos-heatmap-columns", String(heatmap.length));
		heatmap.forEach((week) => {
			const weekEl = heatmapGridEl.createDiv({ cls: "memos-heatmap-week" });
			week.cells.forEach((cell) => {
				const cellEl = weekEl.createEl("button", {
					cls: `memos-heatmap-cell memos-heatmap-level-${cell.level}${cell.isToday ? " is-today" : ""}${this.activeDayKey === cell.dayKey ? " is-active" : ""}`,
					attr: {
						type: "button",
						"aria-label": cell.dayKey,
						"aria-pressed": String(this.activeDayKey === cell.dayKey),
						"data-day-key": cell.dayKey,
					},
				});
				const showCellPreview = async (): Promise<void> => {
					cancelHideHeatmapPreview();
					if (cell.count === 0) {
						return;
					}
					clearPreview();
					const currentGeneration = previewGeneration;
					const renderOwner = new Component();
					previewOwner = renderOwner;
					owner.addChild(renderOwner);
					heatmapPreviewEl.createDiv({ cls: "memos-heatmap-preview-date", text: `${cell.dayKey} · ${cell.count}` });
					for (const preview of cell.previews) {
						const itemEl = heatmapPreviewEl.createDiv({ cls: "memos-heatmap-preview-item" });
						const previewTimeLabel = preview.isJournal
							? t("view.journalBadge")
							: preview.time === "--:--"
								? t("view.timeUnknown")
								: preview.time;
						itemEl.createDiv({
							cls: `memos-heatmap-preview-time${preview.isJournal ? " is-journal" : ""}`,
							text: previewTimeLabel,
						});
						const contentEl = itemEl.createDiv({ cls: "memos-heatmap-preview-content" });
						await MarkdownRenderer.render(this.app, preview.content, contentEl, "", renderOwner);
						if (currentGeneration !== previewGeneration || !heatmapPreviewEl.isConnected) return;
					}
					const cellRect = cellEl.getBoundingClientRect();
					const previewWidth = 280;
					let left = cellRect.right + 8;
					if (left + previewWidth > window.innerWidth) {
						left = cellRect.left - previewWidth - 8;
					}
					if (left < 0) {
						left = 4;
					}
					let top = cellRect.top;
					if (top + 300 > window.innerHeight) {
						top = window.innerHeight - 300;
					}
					heatmapPreviewEl.style.left = `${left}px`;
					heatmapPreviewEl.style.top = `${top}px`;
					heatmapPreviewEl.addClass("is-visible");
				};
				cellEl.addEventListener("mouseenter", () => void showCellPreview());
				cellEl.addEventListener("mouseleave", () => {
					scheduleHideHeatmapPreview();
				});
				cellEl.addEventListener("click", () => {
					cancelHideHeatmapPreview();
					clearPreview();
					this.activeDayKey = this.activeDayKey === cell.dayKey ? null : cell.dayKey;
					this.viewFilter = "none";
					this.activeTag = null;
					this.resetVisibleMemoCount();
					this.updateHeatmapCellStates();
					this.updateViewFilterButtonStates();
					this.updateTagFilterButtonStates();
					this.updateTitleDateState();
					this.closeSidebar();
					this.renderFilteredMemoStream();
				});
			});
		});

		const heatmapMonthsEl = heatmapSectionEl.createDiv({ cls: "memos-heatmap-months" });
		heatmapMonthsEl.style.setProperty("--memos-heatmap-columns", String(heatmap.length));
		heatmapMonths.forEach((month) => {
			const monthEl = heatmapMonthsEl.createDiv({ cls: "memos-heatmap-month" });
			monthEl.setText(month.label);
			monthEl.style.setProperty("grid-column", String(month.column));
		});
	}

	private refreshSidebarStatusCounts(): void {
		if (!this.sidebarEl?.querySelector(".memos-stats")) return;
		const statusCounts = this.getStatusCounts();
		this.sidebarEl?.querySelectorAll(".memos-status-filter-button").forEach((buttonEl) => {
			if (!(buttonEl instanceof HTMLElement)) {
				return;
			}
			const filter = buttonEl.dataset.statusFilter as MemosStatusFilter | undefined;
			if (!filter) {
				return;
			}
			const count = statusCounts[filter] ?? 0;
			const countEl = buttonEl.querySelector(".memos-status-filter-count");
			if (countEl) {
				countEl.textContent = String(count);
			}
			const labelEl = buttonEl.querySelector(".memos-status-filter-label span:last-child");
			const labelText = labelEl?.textContent ?? "";
			buttonEl.setAttribute("aria-label", `${labelText} memos (${count})`);
		});

		const scopedMemos = this.memos.filter((memo) => !memo.archivedAt && !memo.deletedAt);
		const tagCounts = new Map<string, number>();
		const dayCounts = new Map<string, number>();
		for (const memo of scopedMemos) {
			dayCounts.set(memo.dayKey, (dayCounts.get(memo.dayKey) ?? 0) + 1);
			for (const tag of memo.tags) {
				tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
			}
		}

		const statsEl = this.sidebarEl?.querySelector(".memos-stats");
		if (statsEl) {
			const values = [String(scopedMemos.length), String(tagCounts.size), String(dayCounts.size)];
			statsEl.querySelectorAll(".memos-stat strong").forEach((el, index) => {
				if (values[index] !== undefined) {
					el.textContent = values[index];
				}
			});
		}
		this.refreshViewFilterCounts();
	}

	private refreshSidebarTagTree(): void {
		const treeEl = this.sidebarEl?.querySelector(".memos-filter-tree");
		if (!treeEl) {
			return;
		}
		const tagCounts = new Map<string, number>();
		for (const memo of this.getScopedMemos()) {
			for (const tag of memo.tags) {
				tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
			}
		}
		const tagStats = [...tagCounts.entries()]
			.map(([tag, count]) => ({ tag, count }))
			.sort((left, right) => compareTagNames(left.tag, right.tag));
		treeEl.empty();
		this.renderTagTree(treeEl as HTMLElement, buildTagTree(tagStats), 0);
	}

	private getScopedMemos(): MemoEntry[] {
		switch (this.statusFilter) {
			case "archived":
				return this.memos.filter((memo) => Boolean(memo.archivedAt));
			case "deleted":
				return this.memos.filter((memo) => Boolean(memo.deletedAt));
			case "all":
			case "active":
			default:
				return this.memos.filter((memo) => !memo.archivedAt && !memo.deletedAt);
		}
	}

	private handleInlineEditorEscape(event: KeyboardEvent): boolean {
		if (!isEscapeKey(event) || !this.inlineEditingMemoId) {
			return false;
		}

		const activeElement = document.activeElement;
		const eventTarget = event.target instanceof Node ? event.target : null;
		const isInThisView =
			(activeElement instanceof Node && this.containerEl.contains(activeElement)) ||
			(eventTarget !== null && this.containerEl.contains(eventTarget));
		if (!isInThisView) {
			return false;
		}

		event.preventDefault();
		event.stopPropagation();
		event.stopImmediatePropagation();
		this.cancelInlineEditing();
		return true;
	}

	protected createBackToTopButton(parentEl: HTMLElement, bodyEl: HTMLElement): HTMLButtonElement {
		const buttonEl = parentEl.createEl("button", {
			cls: "memos-back-to-top",
			attr: {
				type: "button",
				"aria-label": t("view.backToTop"),
			},
		});
		setIcon(buttonEl, "arrow-up");
		buttonEl.addEventListener("click", () => {
			bodyEl.scrollTo({ top: 0, behavior: "smooth" });
		});
		return buttonEl;
	}

	/** 判断滚动按钮是否可见;主视图:滚动超过 240px 时显示回到顶部 */
	protected isScrollButtonVisible(bodyEl: HTMLElement): boolean {
		return bodyEl.scrollTop > 240;
	}

	private openSortMenu(event: MouseEvent): void {
		const menu = new Menu();
		getSortMenuItems().forEach((item) => {
			menu.addItem((menuItem) => {
				menuItem.setTitle(item.title).onClick(() => {
					if (this.sortOrder === item.value) {
						return;
					}

					this.sortOrder = item.value;
					this.resetVisibleMemoCount();
					this.renderFilteredMemoStream();
				});

				menuItem.setIcon(this.sortOrder === item.value ? "check" : item.icon);
			});
		});
		menu.showAtMouseEvent(event);
	}

	private renderStat(parentEl: HTMLElement, value: string, label: string): void {
		const statEl = parentEl.createDiv({ cls: "memos-stat" });
		statEl.createEl("strong", { text: value });
		statEl.createEl("span", { text: label });
	}

	private createToolButton(
		parentEl: HTMLElement,
		icon: string,
		label: string,
		onClick: () => void,
	): void {
		const buttonEl = parentEl.createEl("button", {
			cls: "memos-tool-button",
			attr: { "aria-label": label, type: "button" },
		});
		setIcon(buttonEl, icon);
		buttonEl.addEventListener("click", onClick);
	}

	private createToolDivider(parentEl: HTMLElement): void {
		parentEl.createDiv({ cls: "memos-tool-divider" });
	}

	private autosizeTextarea(textareaEl: HTMLTextAreaElement): void {
		const prevScrollTop = textareaEl.scrollTop;
		textareaEl.setCssStyles({ height: "auto" });
		textareaEl.setCssStyles({ height: `${textareaEl.scrollHeight}px` });
		if (textareaEl.scrollTop !== prevScrollTop) {
			textareaEl.scrollTop = prevScrollTop;
		}
	}

	private createSelectionToolbar(
		toolbarEl: HTMLElement,
		textareaEl: HTMLTextAreaElement,
		onChange: (value: string) => void,
	): void {
		const actions: Array<{ icon: string; label: string; prefix: string; suffix: string }> = [
			{ icon: "bold", label: t("view.boldSelection"), prefix: "**", suffix: "**" },
			{ icon: "italic", label: t("view.italicSelection"), prefix: "*", suffix: "*" },
			{ icon: "strikethrough", label: t("view.strikeSelection"), prefix: "~~", suffix: "~~" },
			{ icon: "highlighter", label: t("view.highlightSelection"), prefix: "==", suffix: "==" },
			{ icon: "code", label: t("view.codeSelection"), prefix: "`", suffix: "`" },
			{ icon: "sigma", label: t("view.mathSelection"), prefix: "$", suffix: "$" },
			{ icon: "percent", label: t("view.commentSelection"), prefix: "%%", suffix: "%%" },
		];
		for (const { icon, label, prefix, suffix } of actions) {
			const btn = toolbarEl.createEl("button", {
				cls: "memos-selection-toolbar-button",
				attr: { type: "button", "aria-label": label },
			});
			setIcon(btn, icon);
			btn.dataset.prefix = prefix;
			btn.dataset.suffix = suffix;
			btn.addEventListener("mousedown", (event) => {
				event.preventDefault();
				this.toggleWrapSelection(textareaEl, prefix, suffix, onChange);
				this.updateSelectionToolbar(toolbarEl, textareaEl);
			});
		}
		toolbarEl.createDiv({ cls: "memos-selection-toolbar-divider" });
		const clearBtn = toolbarEl.createEl("button", {
			cls: "memos-selection-toolbar-button memos-selection-toolbar-clear",
			attr: { type: "button", "aria-label": t("view.clearFormat") },
		});
		setIcon(clearBtn, "eraser");
		clearBtn.addEventListener("mousedown", (event) => {
			event.preventDefault();
			this.clearFormatting(textareaEl, onChange);
			this.updateSelectionToolbar(toolbarEl, textareaEl);
		});
		const onSelectionChange = (): void => {
			this.updateSelectionToolbar(toolbarEl, textareaEl);
		};
		textareaEl.addEventListener("select", onSelectionChange);
		textareaEl.addEventListener("click", onSelectionChange);
		textareaEl.addEventListener("keyup", onSelectionChange);
		textareaEl.addEventListener("blur", () => {
			toolbarEl.removeClass("is-visible");
		});
	}

	private updateSelectionToolbar(toolbarEl: HTMLElement, textareaEl: HTMLTextAreaElement): void {
		const start = textareaEl.selectionStart;
		const end = textareaEl.selectionEnd;
		if (start === end || document.activeElement !== textareaEl) {
			toolbarEl.removeClass("is-visible");
			return;
		}
		const caretOffset = measureTextareaCaretOffset(textareaEl);
		const toolbarHeight = 36;
		const gap = 6;
		const top = caretOffset.top - toolbarHeight - gap;
		const maxLeft = Math.max(0, textareaEl.clientWidth - toolbarEl.offsetWidth || textareaEl.clientWidth - 280);
		const left = Math.min(Math.max(0, caretOffset.left), maxLeft);
		toolbarEl.style.top = `${top}px`;
		toolbarEl.style.left = `${left}px`;
		toolbarEl.addClass("is-visible");

		const value = textareaEl.value;
		const beforeSel = value.slice(0, start);
		const afterSel = value.slice(end);
		const selectedText = value.slice(start, end);
		const buttons = toolbarEl.querySelectorAll<HTMLButtonElement>(".memos-selection-toolbar-button:not(.memos-selection-toolbar-clear)");
		for (let i = 0; i < buttons.length; i++) {
			const btn = buttons.item(i);
			if (!btn) continue;
			const prefix = btn.dataset.prefix ?? "";
			const suffix = btn.dataset.suffix ?? "";
			let wrappedBefore = beforeSel.endsWith(prefix);
			let wrappedAfter = afterSel.startsWith(suffix);
			// 选区内部已包含包裹符号(如选中 **文本** 整体)
			let wrappedInside = selectedText.length >= prefix.length + suffix.length
				&& selectedText.startsWith(prefix)
				&& selectedText.endsWith(suffix);
			// 排除 ** 误匹配 * (加粗不应同时标记为斜体)
			if (prefix === "*") {
				if (wrappedBefore) {
					const extra = beforeSel.slice(0, -prefix.length);
					if (extra.endsWith("*")) wrappedBefore = false;
				}
				if (wrappedInside && selectedText.slice(prefix.length).startsWith("*")) {
					wrappedInside = false;
				}
			}
			// 排除 $$ 误匹配 $
			if (prefix === "$") {
				if (wrappedBefore) {
					const extra = beforeSel.slice(0, -prefix.length);
					if (extra.endsWith("$")) wrappedBefore = false;
				}
				if (wrappedInside && selectedText.slice(prefix.length).startsWith("$")) {
					wrappedInside = false;
				}
			}
			if (suffix === "*" && wrappedAfter) {
				if (afterSel.length > suffix.length && afterSel.charAt(suffix.length) === "*") wrappedAfter = false;
			}
			if (suffix === "$" && wrappedAfter) {
				if (afterSel.length > suffix.length && afterSel.charAt(suffix.length) === "$") wrappedAfter = false;
			}
			if ((wrappedBefore && wrappedAfter) || wrappedInside) {
				btn.addClass("is-active");
			} else {
				btn.removeClass("is-active");
			}
		}
	}

	private createFormattingTools(
		parentEl: HTMLElement,
		textareaEl: HTMLTextAreaElement,
		onChange: (value: string) => void,
		sourcePath?: string,
	): void {
		this.createToolButton(parentEl, "square-check", t("view.insertTaskList"), () => {
			this.toggleLinePrefix(textareaEl, "- [ ] ", onChange);
		});
		this.createToolButton(parentEl, "list", t("view.insertBulletList"), () => {
			this.toggleLinePrefix(textareaEl, "- ", onChange);
		});
		this.createToolButton(parentEl, "list-ordered", t("view.insertNumberedList"), () => {
			this.toggleOrderedList(textareaEl, onChange);
		});
		this.createToolDivider(parentEl);
		this.createToolButton(parentEl, "image", t("view.insertImage"), () => {
			const resolvedSourcePath = sourcePath ?? this.plugin.getTodayDailyNotePath();
			new AttachmentPickerModal(this.app, resolvedSourcePath, this.plugin.settings.imageEmbedStyle, (markdownLink) => {
				this.insertIntoTextarea(textareaEl, markdownLink, onChange);
			}).open();
		});
		this.createVoiceToolButton(parentEl, textareaEl, onChange, sourcePath);
	}

	private createVoiceToolButton(
		parentEl: HTMLElement,
		textareaEl: HTMLTextAreaElement,
		onChange: (value: string) => void,
		sourcePath?: string,
	): void {
		const buttonEl = parentEl.createEl("button", {
			cls: "memos-tool-button",
			attr: { "aria-label": t("view.recordVoice"), type: "button" },
		});
		setIcon(buttonEl, "mic");
		let busy = false;

		const resetButton = (): void => {
			setIcon(buttonEl, "mic");
			buttonEl.removeClass("is-recording");
			buttonEl.setAttribute("aria-label", t("view.recordVoice"));
		};

		const tick = (): void => {
			if (!this.voiceRecorder.isRecording) {
				return;
			}
			const seconds = Math.floor(this.voiceRecorder.elapsedMs / 1000);
			buttonEl.setAttribute(
				"aria-label",
				`${t("view.stopRecording")} ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`,
			);
			this.scheduleTimeout(tick, 500);
		};

		const handleVoiceClick = async (): Promise<void> => {
			if (busy) {
				return;
			}
			busy = true;
			try {
				if (this.voiceRecorder.isRecording) {
					await this.saveVoiceRecording(textareaEl, onChange, sourcePath);
					resetButton();
				} else {
					await this.voiceRecorder.start();
					setIcon(buttonEl, "square");
					buttonEl.addClass("is-recording");
					buttonEl.setAttribute("aria-label", t("view.stopRecording"));
					tick();
				}
			} catch (error) {
				if (error instanceof DOMException && error.name === "NotAllowedError") {
					new Notice(t("notices.voiceMicDenied"));
				} else {
					new Notice(t("notices.voiceUnsupported"));
				}
				resetButton();
			} finally {
				busy = false;
			}
		};
		buttonEl.addEventListener("click", () => void handleVoiceClick());
	}

	private async saveVoiceRecording(
		textareaEl: HTMLTextAreaElement,
		onChange: (value: string) => void,
		sourcePath?: string,
	): Promise<void> {
		const recording = await this.voiceRecorder.stop();
		if (!recording) {
			return;
		}
		try {
			const filename = `Voice recording ${createLocalTimestampForFileName(new Date())}.${recording.ext}`;
			const resolvedSourcePath = sourcePath ?? this.plugin.getTodayDailyNotePath();
			const attachmentPath = await this.app.fileManager.getAvailablePathForAttachment(filename, resolvedSourcePath);
			const file = await this.app.vault.createBinary(attachmentPath, recording.buffer);
			const markdownLink = this.createAttachmentEmbedMarkdown(file, resolvedSourcePath);
			this.insertIntoTextarea(textareaEl, markdownLink, onChange);
			new Notice(t("notices.voiceSaved"));
		} catch (error) {
			console.error("Failed to save voice recording", error);
			new Notice(t("notices.voiceSaveFailed"));
		}
	}

	private insertIntoTextarea(
		textareaEl: HTMLTextAreaElement,
		text: string,
		onChange?: (value: string) => void,
	): void {
		textareaEl.focus();
		textareaEl.setSelectionRange(
			textareaEl.selectionStart ?? textareaEl.value.length,
			textareaEl.selectionEnd ?? textareaEl.value.length,
		);
		insertTextAtCaret(textareaEl, text);
		if (onChange) {
			onChange(textareaEl.value);
		} else {
			this.composerValue = textareaEl.value;
		}
	}

	private async handleTextareaPaste(
		event: ClipboardEvent,
		textareaEl: HTMLTextAreaElement,
		sourcePath: string,
		onChange?: (value: string) => void,
	): Promise<void> {
		const imageFile = this.getPastedImageFile(event);
		if (!imageFile) {
			return;
		}

		event.preventDefault();
		const selectionStart = textareaEl.selectionStart ?? textareaEl.value.length;
		const selectionEnd = textareaEl.selectionEnd ?? textareaEl.value.length;
		const currentValue = textareaEl.value;
		try {
			const attachmentFile = await this.savePastedImage(imageFile, sourcePath);
			const markdownLink = this.createAttachmentEmbedMarkdown(attachmentFile, sourcePath);
			const nextValue = `${currentValue.slice(0, selectionStart)}${markdownLink}${currentValue.slice(selectionEnd)}`;
			textareaEl.value = nextValue;
			onChange?.(nextValue);
			textareaEl.focus();
			const nextCursor = selectionStart + markdownLink.length;
			textareaEl.setSelectionRange(nextCursor, nextCursor);
			textareaEl.dispatchEvent(new Event("input", { bubbles: true }));
			new Notice(t("notices.imageSaved"));
		} catch (error) {
			console.error("Failed to save pasted image", error);
			new Notice(t("notices.imageSaveFailed"));
		}
	}

	private getPastedImageFile(event: ClipboardEvent): File | null {
		const items = event.clipboardData?.items;
		if (!items?.length) {
			return null;
		}

		for (let index = 0; index < items.length; index += 1) {
			const item = items[index];
			if (!item) {
				continue;
			}

			if (!item.type.startsWith("image/")) {
				continue;
			}

			const file = item.getAsFile();
			if (file) {
				return file;
			}
		}

		return null;
	}

	private async savePastedImage(file: File, sourcePath: string): Promise<TFile> {
		const extension = this.getImageExtension(file);
		const filename = `Pasted image ${createLocalTimestampForFileName(new Date())}.${extension}`;
		const attachmentPath = await this.app.fileManager.getAvailablePathForAttachment(filename, sourcePath);
		const fileBuffer = await file.arrayBuffer();
		return this.app.vault.createBinary(attachmentPath, fileBuffer);
	}

	private createAttachmentEmbedMarkdown(file: TFile, sourcePath: string): string {
		return buildAttachmentEmbedLink(file, sourcePath, this.plugin.settings.imageEmbedStyle);
	}

	private getImageExtension(file: File): string {
		const mimeToExtension: Record<string, string> = {
			"image/png": "png",
			"image/jpeg": "jpg",
			"image/webp": "webp",
			"image/gif": "gif",
			"image/svg+xml": "svg",
			"image/bmp": "bmp",
		};
		return mimeToExtension[file.type] ?? "png";
	}

	private toggleWrapSelection(
		textareaEl: HTMLTextAreaElement,
		prefix: string,
		suffix: string,
		onChange?: (value: string) => void,
	): void {
		const start = textareaEl.selectionStart ?? 0;
		const end = textareaEl.selectionEnd ?? 0;
		const currentValue = textareaEl.value;
		const selectedText = currentValue.slice(start, end);
		const before = currentValue.slice(Math.max(0, start - prefix.length), start);
		const after = currentValue.slice(end, end + suffix.length);
		let replacement = "";
		let nextSelectionStart = start;
		let nextSelectionEnd = end;
		let insertStart = start;
		let insertEnd = end;

		if (selectedText && before === prefix && after === suffix) {
			insertStart = start - prefix.length;
			insertEnd = end + suffix.length;
			replacement = selectedText;
			nextSelectionStart = start - prefix.length;
			nextSelectionEnd = nextSelectionStart + selectedText.length;
		} else if (selectedText.startsWith(prefix) && selectedText.endsWith(suffix)) {
			const unwrapped = selectedText.slice(prefix.length, selectedText.length - suffix.length);
			replacement = unwrapped;
			nextSelectionStart = start;
			nextSelectionEnd = start + unwrapped.length;
		} else {
			const targetText = selectedText || "text";
			replacement = `${prefix}${targetText}${suffix}`;
			nextSelectionStart = start + prefix.length;
			nextSelectionEnd = nextSelectionStart + targetText.length;
		}

		textareaEl.focus();
		textareaEl.setSelectionRange(insertStart, insertEnd);
		insertTextAtCaret(textareaEl, replacement);

		if (onChange) {
			onChange(textareaEl.value);
		}

		textareaEl.setSelectionRange(nextSelectionStart, nextSelectionEnd);
	}

	private clearFormatting(
		textareaEl: HTMLTextAreaElement,
		onChange?: (value: string) => void,
	): void {
		const start = textareaEl.selectionStart ?? 0;
		const end = textareaEl.selectionEnd ?? 0;
		if (start === end) return;
		const selectedText = textareaEl.value.slice(start, end);
		const markers: Array<string> = ["**", "*", "~~", "==", "`", "$$", "$", "%%"];
		let cleaned = selectedText;
		for (const mark of markers) {
			const escaped = mark.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			cleaned = cleaned.replace(new RegExp(`^${escaped}([\\s\\S]*?)${escaped}$`), "$1");
		}
		if (cleaned === selectedText) return;

		textareaEl.focus();
		textareaEl.setSelectionRange(start, end);
		insertTextAtCaret(textareaEl, cleaned);

		onChange?.(textareaEl.value);
		textareaEl.setSelectionRange(start, start + cleaned.length);
	}

	private toggleLinePrefix(
		textareaEl: HTMLTextAreaElement,
		prefix: string,
		onChange?: (value: string) => void,
	): void {
		const start = textareaEl.selectionStart ?? 0;
		const end = textareaEl.selectionEnd ?? 0;
		const currentValue = textareaEl.value;
		const lineStart = currentValue.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
		const lineEndIndex = currentValue.indexOf("\n", end);
		const lineEnd = lineEndIndex === -1 ? currentValue.length : lineEndIndex;
		const selectedBlock = currentValue.slice(lineStart, lineEnd);
		const lines = selectedBlock.split("\n");
		const shouldRemove = lines.every((line) => line.startsWith(prefix));
		const formattedBlock = lines
			.map((line) => (shouldRemove ? line.slice(prefix.length) : `${prefix}${line}`))
			.join("\n");

		textareaEl.focus();
		textareaEl.setSelectionRange(lineStart, lineEnd);
		insertTextAtCaret(textareaEl, formattedBlock);

		onChange?.(textareaEl.value);
		textareaEl.setSelectionRange(lineStart, lineStart + formattedBlock.length);
	}

	private toggleOrderedList(
		textareaEl: HTMLTextAreaElement,
		onChange?: (value: string) => void,
	): void {
		const start = textareaEl.selectionStart ?? 0;
		const end = textareaEl.selectionEnd ?? 0;
		const currentValue = textareaEl.value;
		const lineStart = currentValue.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
		const lineEndIndex = currentValue.indexOf("\n", end);
		const lineEnd = lineEndIndex === -1 ? currentValue.length : lineEndIndex;
		const selectedBlock = currentValue.slice(lineStart, lineEnd);
		const lines = selectedBlock.split("\n");
		const orderedPattern = /^\d+\.\s+/;
		const shouldRemove = lines.every((line) => orderedPattern.test(line));
		const formattedBlock = lines
			.map((line, index) => (shouldRemove ? line.replace(orderedPattern, "") : `${index + 1}. ${line}`))
			.join("\n");

		textareaEl.focus();
		textareaEl.setSelectionRange(lineStart, lineEnd);
		insertTextAtCaret(textareaEl, formattedBlock);

		onChange?.(textareaEl.value);
		textareaEl.setSelectionRange(lineStart, lineStart + formattedBlock.length);
	}

	private bindMainInteractions(
		shellEl: HTMLElement,
		composerEl: HTMLElement,
		bodyEl: HTMLElement,
		backToTopButtonEl: HTMLElement,
	): void {
		this.updateBackToTopButtonState(backToTopButtonEl, this.isScrollButtonVisible(bodyEl));

		bodyEl.addEventListener("scroll", () => {
			this.hasScrolledMemoStream = true;
			if (this.scrollFramePending) return;
			this.scrollFramePending = true;
			this.scheduleFrame(() => {
				this.scrollFramePending = false;
				if (!bodyEl.isConnected) return;
				this.updateBackToTopButtonState(backToTopButtonEl, this.isScrollButtonVisible(bodyEl));
				this.updateStickyDayHead();
			});
		}, { passive: true });
	}

	private updateBackToTopButtonState(buttonEl: HTMLElement, visible: boolean): void {
		buttonEl.toggleClass("is-visible", visible);
	}

	private updateStickyDayHead(): void {
		if (!this.stickyDayHeadEl || !this.memoStreamContainerEl) {
			return;
		}
		const containerTop = this.memoStreamContainerEl.getBoundingClientRect().top;
		let low = 0;
		let high = this.dayHeads.length;
		while (low < high) {
			const mid = Math.floor((low + high) / 2);
			if (this.dayHeads[mid]!.getBoundingClientRect().top <= containerTop + 4) low = mid + 1;
			else high = mid;
		}
		const currentLabel = this.dayHeads[low - 1]?.textContent ?? "";
		const labelEl = this.stickyDayHeadEl.querySelector(".memos-sticky-day-head-label");
		if (labelEl && labelEl.textContent !== currentLabel) {
			labelEl.textContent = currentLabel;
		}
		this.stickyDayHeadEl.toggleClass("is-visible", Boolean(currentLabel) && this.memoStreamContainerEl.scrollTop > 4);
	}

	private renderTagTree(parentEl: HTMLElement, nodes: TagTreeNode[], depth: number): void {
		nodes.forEach((node) => {
			const hasChildren = node.children.length > 0;
			const isCollapsed = this.collapsedTagPaths.has(node.path);

			const button = parentEl.createEl("button", {
				cls: `memos-filter-item${this.activeTag === node.path ? " is-active" : ""}${node.count === 0 ? " is-branch" : ""}`,
				attr: {
					"data-tag-path": node.path,
				},
			});
			button.style.setProperty("--memos-tag-depth", String(depth));

			const labelEl = button.createSpan({ cls: "memos-filter-label" });
			const iconEl = labelEl.createSpan({ cls: "memos-filter-icon" });
			let childrenEl: HTMLElement | null = null;
			const expand = (): void => {
				childrenEl = parentEl.createDiv({ cls: "memos-filter-tree-children" });
				button.after(childrenEl);
				this.renderTagTree(childrenEl, node.children, depth + 1);
			};
			if (hasChildren) {
				iconEl.addClass("has-toggle", isCollapsed ? "is-collapsed" : "is-expanded");
				iconEl.addEventListener("click", (event) => {
					event.preventDefault();
					event.stopPropagation();
					if (childrenEl) {
						childrenEl.remove();
						childrenEl = null;
						this.collapsedTagPaths.add(node.path);
					} else {
						this.collapsedTagPaths.delete(node.path);
						expand();
					}
					iconEl.toggleClass("is-collapsed", !childrenEl);
					iconEl.toggleClass("is-expanded", !!childrenEl);
				});
			} else {
				setIcon(iconEl, "tag");
			}
			labelEl.createSpan({ text: node.name });
			button.createSpan({ cls: "memos-filter-count", text: String(node.count) });
			button.addEventListener("click", () => {
				if (node.count === 0) {
					return;
				}

				this.activeTag = this.activeTag === node.path ? null : node.path;
				this.expandTagAncestors(node.path);
				this.resetVisibleMemoCount();
				this.updateTagFilterButtonStates();
				this.updateTitleDateState();
				this.closeSidebar();
				this.renderFilteredMemoStream();
			});

			if (node.count === 0) {
				button.disabled = true;
			}

			if (hasChildren && !isCollapsed) expand();
		});
	}

	private expandTagAncestors(tagPath: string): void {
		getAncestorTagPaths(tagPath).forEach((path) => {
			this.collapsedTagPaths.delete(path);
		});
	}

	private resetVisibleMemoCount(): void {
		this.visibleMemoCount = MEMOS_PAGE_SIZE;
		if (this.memoStreamContainerEl) {
			this.memoStreamContainerEl.scrollTop = 0;
		}
	}

	private getFilteredMemos(): MemoEntry[] {
		return filterMemos(
			this.memos,
			this.searchTerm,
			this.activeTag,
			this.activeDayKey,
			this.sortOrder,
			this.statusFilter,
			this.viewFilter,
		);
	}

	async startRandomWalk(): Promise<void> {
		const randomWalkMemos = this.getFilteredMemos().filter((memo) => !memo.archivedAt && !memo.deletedAt);
		if (!randomWalkMemos.length) {
			new Notice(t("notices.noActiveMemosForRandomWalk"));
			return;
		}

		new MemosRandomWalkModal(this, randomWalkMemos).open();
	}

	async openMemoSourceAtLine(memo: MemoEntry): Promise<void> {
		await this.plugin.openSourceFileAtLine(memo.sourcePath, memo.sourceLine);
	}

	private getStatusCounts(): Record<MemosStatusFilter, number> {
		let active = 0;
		let archived = 0;
		let deleted = 0;
		for (const memo of this.memos) {
			const isArchived = Boolean(memo.archivedAt);
			const isDeleted = Boolean(memo.deletedAt);
			if (!isArchived && !isDeleted) {
				active++;
			}
			if (isArchived) {
				archived++;
			}
			if (isDeleted) {
				deleted++;
			}
		}
		return { all: active, active, archived, deleted };
	}

	private purgeDeletedMemos(): void {
		const deletedMemos = this.memos.filter((memo) => Boolean(memo.deletedAt));
		if (!deletedMemos.length) {
			new Notice(t("notices.noDeletedMemos"));
			return;
		}

		const remainingMemos = this.memos.filter((memo) => !memo.deletedAt);
		const attachments = collectDeletableAttachments(this.app, deletedMemos, remainingMemos);
		if (attachments.length) {
			new PermanentDeleteModal(this.app, deletedMemos, remainingMemos, (selectedAttachments) =>
				this.plugin
					.permanentlyDeleteMarkedMemos(deletedMemos, selectedAttachments)
					.then(saved => { if (saved) return this.finalizePermanentDeletion(deletedMemos.length, false); }),
			).open();
			return;
		}

		new ConfirmModal(
			this.app,
			t("notices.permanentlyDeleteAllConfirm", deletedMemos.length),
			async () => {
				if (await this.plugin.permanentlyDeleteMarkedMemos(deletedMemos)) await this.finalizePermanentDeletion(deletedMemos.length, false);
			},
		).open();
	}

	private permanentlyDeleteMemo(memo: MemoEntry): void {
		if (!memo.deletedAt) {
			return;
		}

		const remainingMemos = this.memos.filter((item) => item.id !== memo.id);
		const attachments = collectDeletableAttachments(this.app, [memo], remainingMemos);
		if (attachments.length) {
			new PermanentDeleteModal(this.app, [memo], remainingMemos, (selectedAttachments) =>
				this.plugin
					.permanentlyDeleteMarkedMemos([memo], selectedAttachments)
					.then(saved => { if (saved) return this.finalizePermanentDeletion(1, true); }),
			).open();
			return;
		}

		new ConfirmModal(
			this.app,
			t("notices.permanentlyDeleteConfirm"),
			async () => {
				if (await this.plugin.permanentlyDeleteMarkedMemos([memo])) await this.finalizePermanentDeletion(1, true);
			},
		).open();
	}

	private async finalizePermanentDeletion(count: number, single: boolean): Promise<void> {
		this.inlineEditingMemoId = null;
		this.inlineEditingTarget = null;
		this.inlineEditorValue = "";
		if (!single && this.statusFilter === "deleted") {
			this.statusFilter = "all";
		}
		new Notice(single ? t("notices.memoPermanentlyDeleted") : t("notices.permanentlyDeleted", count));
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

	private async renderMemoCard(parentEl: HTMLElement, memo: MemoEntry, previous?: HTMLElement, outsideFilter = false): Promise<void> {
		const isJournal = memo.kind === "journal";
		const cardEl = parentEl.createDiv({ cls: isJournal ? "memos-card is-journal" : "memos-card" });
		if (previous) previous.replaceWith(cardEl);
		const renderOwner = this.memoRenderOwner.addChild(new Component());
		if (!outsideFilter) this.renderedCards.set(memo, { card: cardEl, owner: renderOwner });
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
			if (this.getActiveSourceMode() === "journal") {
				const dateButton = metaInfoEl.createEl("button", {
					cls: "memos-timestamp-button memos-journal-card-date",
					attr: { type: "button", "aria-label": `${t("view.openSourceFile")}: ${memo.sourcePath}` },
				});
				dateButton.createSpan({ cls: "memos-day-head-label", text: formatReadableDay(memo.dayKey) });
				dateButton.addEventListener("click", () => {
					void this.plugin.openSourceFileAtLine(memo.sourcePath, memo.sourceLine);
				});
				if (!outsideFilter) {
					const oldDateEl = previous?.querySelector<HTMLElement>(".memos-journal-card-date");
					const oldIndex = oldDateEl ? this.dayHeads.indexOf(oldDateEl) : -1;
					if (oldIndex >= 0) this.dayHeads[oldIndex] = dateButton;
					else this.dayHeads.push(dateButton);
				}
			} else {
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
		if (this.inlineEditingMemoId !== null && this.inlineEditingMemoId === disclosureKey()) {
			cardEl.addClass("is-editing");
			this.renderInlineMemoEditor(cardEl, memo, renderOwner);
			return;
		}

		const contentEl = cardEl.createDiv({ cls: "memos-card-content markdown-rendered" });
		const body = contentEl.createDiv({ cls: "memos-markdown-body" });
		await MarkdownRenderer.render(this.app, memo.content, body, memo.sourcePath, renderOwner);
		if (!cardEl.isConnected || this.isClosed) return;
		attachMemoDisclosure(this.memoRenderOwner, renderOwner, cardEl, contentEl, body,
			() => this.expandedMemoIds.size > 0 && this.expandedMemoIds.has(disclosureKey()),
			(expanded) => {
				if (expanded) this.expandedMemoIds.add(disclosureKey());
				else this.expandedMemoIds.delete(disclosureKey());
			});
		this.bindRenderedInternalLinks(contentEl, memo.sourcePath);
		this.bindCardTagClick(contentEl);
		this.highlightSearchMatches(contentEl);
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
			this.activeTag = tag;
			this.expandTagAncestors(tag);
			this.resetVisibleMemoCount();
			this.updateTagFilterButtonStates();
			this.updateTitleDateState();
			this.closeSidebar();
			this.renderFilteredMemoStream();
		});
	}

	bindRenderedInternalLinks(contentEl: HTMLElement, sourcePath: string): void {
		contentEl.addEventListener("mouseover", (event) => {
			const target = event.target as HTMLElement | null;
			const linkEl = target?.closest("a.internal-link");
			if (!(linkEl instanceof HTMLAnchorElement) || !contentEl.contains(linkEl)) {
				return;
			}

			const relatedTarget = event.relatedTarget as Node | null;
			if (relatedTarget && linkEl.contains(relatedTarget)) {
				return;
			}

			const linktext = linkEl.getAttribute("data-href") ?? linkEl.getAttribute("href") ?? "";
			if (!linktext) {
				return;
			}

			this.app.workspace.trigger("hover-link", {
				event,
				source: VIEW_TYPE_MEMOS,
				hoverParent: this.leaf,
				targetEl: linkEl,
				linktext,
				sourcePath,
			});
		});
		contentEl.addEventListener("click", (event) => {
			const target = event.target as HTMLElement | null;
			const linkEl = target?.closest("a.internal-link");
			if (!(linkEl instanceof HTMLAnchorElement) || !contentEl.contains(linkEl)) {
				return;
			}

			event.preventDefault();
			event.stopPropagation();
			void this.app.workspace.openLinkText(
				linkEl.getAttribute("data-href") ?? linkEl.getAttribute("href") ?? "",
				sourcePath,
				false,
			);
		});
	}

	private highlightSearchMatches(rootEl: HTMLElement): void {
		const keyword = this.searchTerm.trim();
		if (!keyword) {
			return;
		}

		const pattern = new RegExp(`(${escapeRegExp(keyword)})`, "gi");
		const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
			acceptNode: (node) => {
				const parentElement = node.parentElement;
				if (!parentElement) {
					return NodeFilter.FILTER_REJECT;
				}

				if (parentElement.closest("mark, code, pre, textarea, input")) {
					return NodeFilter.FILTER_REJECT;
				}

				if (!node.textContent?.trim()) {
					return NodeFilter.FILTER_REJECT;
				}

				pattern.lastIndex = 0;
				return pattern.test(node.textContent) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
			},
		});
		const textNodes: Text[] = [];
		let currentNode = walker.nextNode();
		while (currentNode) {
			if (currentNode instanceof Text) {
				textNodes.push(currentNode);
			}
			currentNode = walker.nextNode();
		}

		textNodes.forEach((textNode) => {
			const text = textNode.textContent;
			if (!text) {
				return;
			}

			pattern.lastIndex = 0;
			if (!pattern.test(text)) {
				return;
			}

			pattern.lastIndex = 0;
			const fragment = document.createDocumentFragment();
			let lastIndex = 0;
			let match;

			while ((match = pattern.exec(text)) !== null) {
				const matchText = match[0];
				const startIndex = match.index;
				if (startIndex > lastIndex) {
					fragment.append(text.slice(lastIndex, startIndex));
				}

				const markEl = document.createElement("mark");
				markEl.addClass("memos-search-highlight");
				markEl.textContent = matchText;
				fragment.append(markEl);
				lastIndex = startIndex + matchText.length;
			}

			if (lastIndex < text.length) {
				fragment.append(text.slice(lastIndex));
			}

			textNode.replaceWith(fragment);
		});
	}

	private rememberInlineFocus(parent: HTMLElement): void {
		const input = parent.ownerDocument?.activeElement;
		if (input?.tagName !== "TEXTAREA" || !input.classList.contains("memos-inline-editor-input") || !parent.contains(input)) return;
		const textarea = input as HTMLTextAreaElement;
		this.inlineFocus = { start: textarea.selectionStart, end: textarea.selectionEnd, scrollTop: textarea.scrollTop };
	}

	private renderInlineMemoEditor(parentEl: HTMLElement, memo: MemoEntry, owner: Component): void {
		const isJournal = memo.kind === "journal";
		const editorEl = parentEl.createDiv({ cls: "memos-inline-editor" });
		const editorWrapEl = editorEl.createDiv({ cls: "memos-inline-editor-body" });
		const textareaEl = editorWrapEl.createEl("textarea", {
			cls: "memos-inline-editor-input",
			placeholder: isJournal ? t("view.journalComposerPlaceholder") : t("view.composerPlaceholder"),
		});
		const previewEl = editorWrapEl.createDiv({ cls: "memos-inline-editor-preview markdown-rendered" });
		const wikilinkSuggestEl = editorWrapEl.createDiv({ cls: "memos-wikilink-suggest", attr: { hidden: "hidden" } });
		const tagSuggestEl = editorWrapEl.createDiv({ cls: "memos-wikilink-suggest memos-tag-suggest", attr: { hidden: "hidden" } });
		const selectionToolbar = editorWrapEl.createDiv({ cls: "memos-selection-toolbar" });
		this.createSelectionToolbar(selectionToolbar, textareaEl, (value) => {
			this.inlineEditorValue = value;
		});
		textareaEl.value = this.inlineEditorValue;
		textareaEl.addEventListener("input", () => {
			this.inlineEditorValue = textareaEl.value;
			this.autosizeTextarea(textareaEl);
		});
		textareaEl.addEventListener("paste", (event) => {
			void this.handleTextareaPaste(event, textareaEl, memo.sourcePath, (value) => {
				this.inlineEditorValue = value;
				this.autosizeTextarea(textareaEl);
			});
		});
		this.autosizeTextarea(textareaEl);

		const renderPreviewState = async (): Promise<void> => {
			if (this.isInlineEditorPreview) {
				textareaEl.addClass("is-hidden");
				selectionToolbar.addClass("is-hidden");
				previewEl.addClass("is-visible");
				await this.renderInlineEditorPreview(previewEl, memo, owner);
			} else {
				textareaEl.removeClass("is-hidden");
				selectionToolbar.removeClass("is-hidden");
				previewEl.removeClass("is-visible");
				this.clearMarkdownPreview(previewEl);
			}
		};

		previewEl.addEventListener("dblclick", () => {
			if (!this.isInlineEditorPreview) {
				return;
			}
			this.isInlineEditorPreview = false;
			const previewBtn = editorEl.querySelector(".memos-inline-preview-toggle");
			if (previewBtn instanceof HTMLElement) {
				setIcon(previewBtn, "eye");
				previewBtn.removeClass("is-active");
			}
			void renderPreviewState();
			textareaEl.focus();
		});

		const footerEl = editorEl.createDiv({ cls: "memos-inline-editor-footer" });
		const toolsEl = footerEl.createDiv({ cls: "memos-inline-editor-tools" });
		this.createFormattingTools(toolsEl, textareaEl, (value) => {
			this.inlineEditorValue = value;
		}, memo.sourcePath);
		this.createToolDivider(toolsEl);
		this.createToolButton(toolsEl, "eye", t("view.togglePreview"), () => {
			this.isInlineEditorPreview = !this.isInlineEditorPreview;
			const previewBtn = editorEl.querySelector(".memos-inline-preview-toggle");
			if (previewBtn instanceof HTMLElement) {
				setIcon(previewBtn, this.isInlineEditorPreview ? "pencil" : "eye");
				previewBtn.toggleClass("is-active", this.isInlineEditorPreview);
			}
			void renderPreviewState();
		});
		const inlinePreviewToggle = toolsEl.querySelector(".memos-tool-button:last-child");
		if (inlinePreviewToggle instanceof HTMLElement) {
			inlinePreviewToggle.addClass("memos-inline-preview-toggle");
		}
		// 移动端:全屏编辑,与 composer 的展开按钮行为一致
		if (Platform.isPhone) {
			this.createToolDivider(toolsEl);
			this.createToolButton(toolsEl, "maximize", t("view.expandEditor"), () => {
				new MemosFullscreenEditorModal(
					this.app,
					this.inlineEditorValue,
					(value) => {
						this.inlineEditorValue = value;
						textareaEl.value = value;
						this.autosizeTextarea(textareaEl);
						counterEl.setText(String(value.length));
						if (this.isInlineEditorPreview) {
							void this.renderInlineEditorPreview(previewEl, memo, owner);
						}
					},
				).open();
			});
		}
		this.bindEditorCompletion(textareaEl, wikilinkSuggestEl, tagSuggestEl, memo.sourcePath,
			value => { this.inlineEditorValue = value; }, owner);

		const actionsEl = footerEl.createDiv({ cls: "memos-inline-editor-actions" });
		const counterEl = actionsEl.createDiv({
			cls: "memos-inline-editor-count",
			text: String(this.inlineEditorValue.length),
		});
		textareaEl.addEventListener("input", () => {
			counterEl.setText(String(this.inlineEditorValue.length));
		});

		const cancelButton = actionsEl.createEl("button", {
			cls: "memos-inline-editor-cancel",
			text: t("view.cancel"),
			attr: { type: "button" },
		});
		cancelButton.addEventListener("click", () => {
			this.cancelInlineEditing();
		});

		const submitLabel = isJournal ? t("view.save") : t("view.saveMemo");
		const submitButton = actionsEl.createEl("button", {
			cls: "memos-inline-editor-submit",
			text: submitLabel,
			attr: { "aria-label": submitLabel, type: "button" },
		});
		submitButton.addEventListener("click", () => {
			void this.saveInlineEditedMemo(memo);
		});

		if (this.isInlineEditorPreview) void renderPreviewState();
		const focus = this.inlineFocus;
		this.inlineFocus = null;
		if (focus && !this.isInlineEditorPreview) this.scheduleTimeout(() => {
			if (!textareaEl.isConnected) return;
			const doc = textareaEl.ownerDocument;
			if (focus !== "end" && doc.activeElement !== doc.body && doc.activeElement !== textareaEl) return;
			textareaEl.focus({ preventScroll: true });
			if (focus === "end") textareaEl.setSelectionRange(textareaEl.value.length, textareaEl.value.length);
			else {
				textareaEl.setSelectionRange(focus.start, focus.end);
				textareaEl.scrollTop = focus.scrollTop;
			}
		}, 0);
	}

	private async renderInlineEditorPreview(previewEl: HTMLElement, memo: MemoEntry, owner: Component): Promise<void> {
		this.clearMarkdownPreview(previewEl);
		if (!this.inlineEditorValue.trim()) {
			previewEl.createDiv({
				cls: "memos-composer-preview-empty",
				text: memo.kind === "journal" ? t("view.journalComposerPlaceholder") : t("view.composerPlaceholder"),
			});
			return;
		}
		await this.renderOwnedPreview(previewEl, this.inlineEditorValue, memo.sourcePath, owner);
	}

	private bindEditorCompletion(
		input: HTMLTextAreaElement, wikiPanel: HTMLElement, tagPanel: HTMLElement,
		sourcePath: string, onChange: (value: string) => void, owner = this.shellRenderOwner,
	): void {
		const controller = new CompletionPanel(input, [
			wikilinkSource(this.app, input, wikiPanel, sourcePath, onChange, item => this.ensureParagraphBlockId(item)),
			tagSource(input, tagPanel, () => this.getSuggestionTags(), onChange),
		]);
		this.completionPanels.push(controller);
		owner.register(() => {
			controller.destroy();
			const index = this.completionPanels.indexOf(controller);
			if (index >= 0) this.completionPanels.splice(index, 1);
		});
	}

	private getSuggestionTags(): string[] {
		if (this.suggestionTags) return this.suggestionTags;
		const tags = new Set<string>();
		for (const memo of this.memos) for (const tag of memo.tags) tags.add(tag);
		return this.suggestionTags = [...tags].sort();
	}

	private async ensureParagraphBlockId(
		item: Extract<WikilinkSuggestion, { type: "paragraph" }>,
	): Promise<string | null> {
		const file = this.app.vault.getAbstractFileByPath(item.path);
		if (!(file instanceof TFile)) {
			new Notice(t("notices.sourceFileNoLongerExists"));
			return null;
		}

		const rawContent = (await this.app.vault.cachedRead(file)).replace(/\r\n/g, "\n");
		if (item.appendOffset < 0 || item.appendOffset > rawContent.length) {
			new Notice(t("notices.couldNotLocateParagraph"));
			return null;
		}

		const existingIds = Object.keys(this.app.metadataCache.getFileCache(file)?.blocks ?? {});
		const blockId = createBlockId(existingIds);
		const nextContent = `${rawContent.slice(0, item.appendOffset)} ^${blockId}${rawContent.slice(item.appendOffset)}`;
		this.plugin.invalidateMemoFile(file.path);
		await this.app.vault.modify(file, nextContent);
		return blockId;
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

	private async beginEditingMemo(memo: MemoEntry): Promise<void> {
		if (memo.kind === "journal") return;
		this.editingMemo = memo;
		this.composerValue = memo.content;
		this.isComposerExpanded = true;
		await this.render();

		const textarea = this.contentEl.find(".memos-composer-input");
		if (textarea instanceof HTMLTextAreaElement) {
			textarea.focus();
			textarea.setSelectionRange(textarea.value.length, textarea.value.length);
		}
	}

	private async beginInlineEditingMemo(memo: MemoEntry): Promise<void> {
		if (this.inlineEditingTarget === memo) return;
		const previous = this.inlineEditingTarget;
		this.inlineEditingMemoId = memoDisclosureKey(memo);
		this.inlineEditingTarget = memo;
		this.inlineEditorValue = memo.content;
		this.inlineFocus = "end";
		this.isInlineEditorPreview = false;
		if ((previous && !this.replaceVisibleCard(previous)) || !this.replaceVisibleCard(memo)) this.renderFilteredMemoStream();
	}

	private async saveActiveTextareaMemo(textareaEl: HTMLTextAreaElement): Promise<void> {
		if (textareaEl.matches(".memos-composer-input")) {
			await this.saveComposerMemo();
			return;
		}

		if (!textareaEl.matches(".memos-inline-editor-input")) {
			return;
		}

		const memo = this.inlineEditingTarget;
		if (!memo) {
			return;
		}

		await this.saveInlineEditedMemo(memo);
	}

	private lockEditor(selector: string): () => void {
		const controls = [...this.contentEl.querySelectorAll<HTMLButtonElement | HTMLTextAreaElement>(`${selector} button, ${selector} textarea`)];
		const previous = controls.map(control => control.disabled);
		controls.forEach(control => { control.disabled = true; });
		return () => controls.forEach((control, index) => { control.disabled = previous[index]!; });
	}

	private async saveComposerMemo(): Promise<void> {
		if (!this.composerValue.trim()) {
			new Notice(t("notices.writeSomethingFirst"));
			return;
		}

		if (this.isSavingComposer) return;
		this.isSavingComposer = true;
		const unlock = this.lockEditor(".memos-composer");
		const memoBeingEdited = this.editingMemo;
		const isJournalMode = this.getActiveSourceMode() === "journal" && !memoBeingEdited;
		const content = this.composerValue;
		try {
			const saved = memoBeingEdited
				? await this.plugin.updateMemoEntry(memoBeingEdited, content, { refresh: false })
				: isJournalMode
					? await this.plugin.appendJournalEntry(this.getActiveJournalConcept(), content, { refresh: false })
					: await this.plugin.appendMemoToToday(content, { refresh: false });
			if (!saved) return;
			if (this.composerValue === content && this.editingMemo === memoBeingEdited) {
				this.composerValue = "";
				this.editingMemo = null;
				this.clearComposerInput();
				if (Platform?.isPhone) {
					this.setComposerCollapsed(true);
				}
			} else if (memoBeingEdited && this.editingMemo === memoBeingEdited) {
				this.editingMemo = {...memoBeingEdited, content};
			}
			new Notice(t(memoBeingEdited ? "notices.memoUpdated" : isJournalMode ? "notices.journalSaved" : "notices.savedToToday"));
			await this.refreshAfterMutation();
		} finally {
			this.isSavingComposer = false;
			unlock();
		}
	}

	private setComposerCollapsed(collapsed: boolean): void {
		this.isComposerExpanded = !collapsed;
		const composerEl = this.contentEl?.querySelector<HTMLElement>(".memos-composer");
		if (composerEl) {
			composerEl.toggleClass("is-collapsed", collapsed);
			composerEl.querySelector(".memos-composer-collapsed-bar")?.setAttribute("aria-expanded", String(!collapsed));
			this.syncComposerDraftUI(composerEl);
		}
	}

	private clearComposerInput(): void {
		const textareaEl = this.contentEl?.querySelector<HTMLTextAreaElement>(".memos-composer-input");
		if (textareaEl) {
			textareaEl.value = "";
			this.autosizeTextarea(textareaEl);
		}
		this.syncComposerDraftUI();
	}

	private clearComposerDraft(focusInput = true): void {
		this.composerValue = "";
		this.editingMemo = null;
		this.clearComposerInput();
		const previewEl = this.contentEl?.querySelector<HTMLElement>(".memos-composer-preview");
		if (this.isComposerPreview && previewEl) {
			void this.renderComposerPreview(previewEl);
		}
		if (focusInput) {
			const textareaEl = this.contentEl?.querySelector<HTMLTextAreaElement>(".memos-composer-input");
			textareaEl?.focus();
		}
	}

	private syncComposerDraftUI(composerEl?: HTMLElement | null): void {
		const root = composerEl ?? this.contentEl?.querySelector<HTMLElement>(".memos-composer");
		if (!root) return;
		const trimmed = this.composerValue.trim();
		const hasDraft = Boolean(trimmed);
		root.toggleClass("has-draft", hasDraft);

		const clearFooterBtn = root.querySelector<HTMLButtonElement>(".memos-composer-clear");
		if (clearFooterBtn) {
			clearFooterBtn.hidden = !hasDraft;
		}
		const clearCollapsedBtn = root.querySelector<HTMLButtonElement>(".memos-composer-collapsed-clear");
		if (clearCollapsedBtn) {
			clearCollapsedBtn.hidden = !hasDraft;
		}

		const collapsedBarEl = root.querySelector<HTMLElement>(".memos-composer-collapsed-bar");
		const collapsedTextEl = root.querySelector<HTMLElement>(".memos-composer-collapsed-text");
		const collapsedIconEl = root.querySelector<HTMLElement>(".memos-composer-collapsed-icon");
		if (collapsedTextEl) {
			if (hasDraft) {
				const snippet = trimmed
					.split("\n")
					.map((line) => line.replace(/^>\s*(?:\[![^\]]+\]\s*)?/, "").trim())
					.find((line) => Boolean(line) && !/^<!--.*-->$/.test(line)) ?? trimmed.slice(0, 40);
				collapsedTextEl.textContent = t("view.draftPrefix", snippet);
			} else {
				const placeholder = collapsedBarEl?.dataset.placeholder ?? t("view.composerPlaceholder");
				collapsedTextEl.textContent = placeholder;
			}
		}
		if (collapsedIconEl) {
			const isJournalMode = this.getActiveSourceMode() === "journal";
			setIcon(collapsedIconEl, hasDraft ? "file-text" : (isJournalMode ? "book-open" : "plus"));
		}
	}

	private async saveInlineEditedMemo(memo: MemoEntry): Promise<void> {
		if (!this.inlineEditorValue.trim()) {
			new Notice(t("notices.writeSomethingFirst"));
			return;
		}

		if (this.isSavingInline) return;
		this.isSavingInline = true;
		const unlock = this.lockEditor(".memos-inline-editor");
		const target = this.inlineEditingTarget ?? memo;
		const isJournal = target.kind === "journal";
		const content = this.inlineEditorValue;
		try {
			const saved = isJournal
				? await this.plugin.updateJournalEntry(target, content, { refresh: false })
				: await this.plugin.updateMemoEntry(target, content, { refresh: false });
			if (!saved) return;
			const oldKey = memoDisclosureKey(target);
			const nextNormalized = content.replace(/\r\n/g, "\n").replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, "");
			if (nextNormalized && this.expandedMemoIds?.delete(oldKey)) {
				this.expandedMemoIds.add(memoDisclosureKey({ ...target, content: nextNormalized }));
			}
			if (this.inlineEditorValue === content && this.inlineEditingTarget === target) {
				this.inlineEditingMemoId = null;
				this.inlineEditingTarget = null;
				this.inlineEditorValue = "";
			} else if (this.inlineEditingTarget === target) {
				this.inlineEditingTarget = { ...target, content: nextNormalized || content };
				this.inlineEditingMemoId = memoDisclosureKey(this.inlineEditingTarget);
			}
			new Notice(t(isJournal ? "notices.journalUpdated" : "notices.memoUpdated"));
			await this.refreshAfterMutation();
		} finally {
			this.isSavingInline = false;
			unlock();
		}
	}

	private cancelInlineEditing(): void {
		if (!this.inlineEditingMemoId) {
			return;
		}
		const target = this.inlineEditingTarget;
		this.inlineEditingMemoId = null;
		this.inlineEditingTarget = null;
		this.inlineEditorValue = "";
		this.isInlineEditorPreview = false;
		if (!target || !this.replaceVisibleCard(target)) this.renderFilteredMemoStream();
	}

	private replaceVisibleCard(memo: MemoEntry): boolean {
		const item = this.renderedCards.get(memo);
		if (!item?.card.isConnected || !item.card.parentElement) return false;
		this.memoRenderOwner.removeChild(item.owner);
		void this.renderMemoCard(item.card.parentElement, memo, item.card);
		return true;
	}

	private renderStatusBadge(parentEl: HTMLElement, label: string, icon: string): void {
		const badgeEl = parentEl.createSpan({ cls: "memos-status-badge" });
		const iconEl = badgeEl.createSpan({ cls: "memos-status-badge-icon" });
		setIcon(iconEl, icon);
		badgeEl.createSpan({ text: label });
	}

	private async toggleArchiveMemo(memo: MemoEntry): Promise<void> {
		if (!await this.plugin.archiveMemoEntry(memo, { refresh: false })) return;
		if (this.inlineEditingMemoId === memoDisclosureKey(memo)) {
			this.inlineEditingMemoId = null;
			this.inlineEditingTarget = null;
			this.inlineEditorValue = "";
		}
		new Notice(memo.archivedAt ? t("notices.memoUnarchived") : t("notices.memoArchived"));
		await this.refreshAfterMutation();
	}

	private async togglePinMemo(memo: MemoEntry): Promise<void> {
		if (!await this.plugin.pinMemoEntry(memo, { refresh: false })) return;
		new Notice(memo.pinnedAt ? t("notices.memoUnpinned") : t("notices.memoPinned"));
		await this.refreshAfterMutation();
	}

	private quoteMemo(memo: MemoEntry): void {
		const lines = memo.content.trim().split("\n");
		const quoted = lines.map((line) => `> ${line}`).join("\n");
		const label = memo.kind === "journal" ? t("view.journalBadge") : memo.createdLabel;
		const block = `> [!quote] ${memo.dayKey} ${label}\n> \n${quoted}`;
		this.composerValue = this.composerValue ? `${this.composerValue}\n\n${block}\n` : `${block}\n`;
		this.setComposerCollapsed(false);
		const textareaEl = this.contentEl.querySelector<HTMLTextAreaElement>(".memos-composer-input");
		if (textareaEl) {
			textareaEl.value = this.composerValue;
			this.autosizeTextarea(textareaEl);
			this.syncComposerDraftUI();
			textareaEl.focus();
			textareaEl.setSelectionRange(this.composerValue.length, this.composerValue.length);
		}
	}

	private async deleteMemo(memo: MemoEntry): Promise<void> {
		if (!await this.plugin.deleteMemoEntry(memo, { refresh: false })) return;
		if (this.inlineEditingMemoId === memoDisclosureKey(memo)) {
			this.inlineEditingMemoId = null;
			this.inlineEditingTarget = null;
			this.inlineEditorValue = "";
		}
		new Notice(memo.deletedAt ? t("notices.memoRestored") : t("notices.memoDeleted"));
		await this.refreshAfterMutation();
	}
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function createLocalTimestampForFileName(date: Date): string {
	const year = String(date.getFullYear()).padStart(4, "0");
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	const hours = String(date.getHours()).padStart(2, "0");
	const minutes = String(date.getMinutes()).padStart(2, "0");
	const seconds = String(date.getSeconds()).padStart(2, "0");
	return `${year}${month}${day}${hours}${minutes}${seconds}`;
}

const WEEKDAY_NAMES_EN = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const WEEKDAY_NAMES_ZH = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

function formatReadableDay(dayKey: string): string {
	const today = new Date();
	const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
	const yesterday = new Date(today);
	yesterday.setDate(yesterday.getDate() - 1);
	const yesterdayKey = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, "0")}-${String(yesterday.getDate()).padStart(2, "0")}`;

	if (dayKey === todayKey) {
		return t("view.dayToday");
	}
	if (dayKey === yesterdayKey) {
		return t("view.dayYesterday");
	}

	const date = new Date(`${dayKey}T00:00:00`);
	const weekdays = isZhLocale() ? WEEKDAY_NAMES_ZH : WEEKDAY_NAMES_EN;
	const weekday = weekdays[date.getDay()] ?? "";
	return t("view.dayLabel", dayKey, weekday);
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

function buildTagTree(tagStats: Array<{ tag: string; count: number }>): TagTreeNode[] {
	const root = new Map<string, MutableTagTreeNode>();

	tagStats.forEach(({ tag, count }) => {
		const normalizedTag = tag.startsWith("#") ? tag.slice(1) : tag;
		const parts = normalizedTag.split("/").filter(Boolean);
		let currentLevel = root;
		let currentPath = "#";

		parts.forEach((part, index) => {
			currentPath = index === 0 ? `#${part}` : `${currentPath}/${part}`;
			let node = currentLevel.get(currentPath);
			if (!node) {
				node = {
					name: part,
					path: currentPath,
					count: 0,
					children: [],
					childMap: new Map<string, MutableTagTreeNode>(),
				};
				currentLevel.set(currentPath, node);
			}

			if (index === parts.length - 1) {
				node.count = count;
			}

			currentLevel = node.childMap;
		});
	});

	return mapToNodes(root);
}
function getAncestorTagPaths(tagPath: string): string[] {
	const normalizedTag = tagPath.startsWith("#") ? tagPath.slice(1) : tagPath;
	const parts = normalizedTag.split("/").filter(Boolean);
	const ancestors: string[] = [];

	for (let index = 0; index < parts.length - 1; index += 1) {
		ancestors.push(`#${parts.slice(0, index + 1).join("/")}`);
	}

	return ancestors;
}

function mapToNodes(nodes: Map<string, MutableTagTreeNode>): TagTreeNode[] {
	const result = [...nodes.values()].map((node) => {
		return {
			name: node.name,
			path: node.path,
			count: node.count,
			children: mapToNodes(node.childMap),
		};
	});

	return result.sort((left, right) => compareTagNames(left.name, right.name));
}
