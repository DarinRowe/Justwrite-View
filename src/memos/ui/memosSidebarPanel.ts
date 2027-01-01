import { App, Component, MarkdownRenderer, Menu, setIcon } from "obsidian";
import type { StreamSourceMode } from "../../types";
import { t } from "../../i18n";
import type {
	HeatmapMonthLabel,
	HeatmapWeek,
	MemosStatusFilter,
	MemosViewFilter,
	ViewFilterCounts,
} from "../core/viewModel";
import type { StreamState, StreamTransitionResult, TagTreeNode } from "../core/streamState";

interface ViewFilterDescriptor {
	id: Exclude<MemosViewFilter, "none">;
	labelKey:
		| "viewFilters.today"
		| "viewFilters.week"
		| "viewFilters.todo"
		| "viewFilters.tagged"
		| "viewFilters.hasLink"
		| "viewFilters.hasAttachment"
		| "viewFilters.attachmentImage"
		| "viewFilters.attachmentAudio"
		| "viewFilters.attachmentVideo"
		| "viewFilters.attachmentFile";
	icon: string;
	attachmentSubtype?: boolean;
}

const PRIMARY_VIEW_FILTERS: ReadonlyArray<ViewFilterDescriptor> = [
	{ id: "today", labelKey: "viewFilters.today", icon: "sun" },
	{ id: "week", labelKey: "viewFilters.week", icon: "calendar-range" },
	{ id: "todo", labelKey: "viewFilters.todo", icon: "check-square" },
	{ id: "tagged", labelKey: "viewFilters.tagged", icon: "tag" },
	{ id: "has-link", labelKey: "viewFilters.hasLink", icon: "link" },
];

const ATTACHMENT_VIEW_FILTERS: ReadonlyArray<ViewFilterDescriptor> = [
	{ id: "has-attachment", labelKey: "viewFilters.hasAttachment", icon: "paperclip", attachmentSubtype: true },
	{ id: "has-image", labelKey: "viewFilters.attachmentImage", icon: "image", attachmentSubtype: true },
	{ id: "has-audio", labelKey: "viewFilters.attachmentAudio", icon: "audio-file", attachmentSubtype: true },
	{ id: "has-video", labelKey: "viewFilters.attachmentVideo", icon: "film", attachmentSubtype: true },
	{ id: "has-file", labelKey: "viewFilters.attachmentFile", icon: "file-text", attachmentSubtype: true },
];

const VIEW_FILTER_BY_ID: Readonly<Record<Exclude<MemosViewFilter, "none">, ViewFilterDescriptor>> = Object.fromEntries(
	[...PRIMARY_VIEW_FILTERS, ...ATTACHMENT_VIEW_FILTERS].map((item) => [item.id, item]),
) as Record<Exclude<MemosViewFilter, "none">, ViewFilterDescriptor>;

export function isAttachmentViewFilter(filter: MemosViewFilter): filter is "has-attachment" | "has-image" | "has-audio" | "has-video" | "has-file" {
	return filter !== "none" && Boolean(VIEW_FILTER_BY_ID[filter]?.attachmentSubtype);
}

export function getViewFilterLabel(filter: MemosViewFilter): string {
	if (filter === "none") return "";
	const descriptor = VIEW_FILTER_BY_ID[filter];
	return descriptor ? t(descriptor.labelKey) : "";
}

export interface MemosSidebarPanelHost {
	getApp: () => App;
	getStreamState: () => StreamState;
	getSourceMode: () => StreamSourceMode;
	getShellOwner: () => Component;
	renderSourceModeSwitcher: (parentEl: HTMLElement, mobile: boolean) => void;
	onTransition: (result: StreamTransitionResult, options?: { closeSidebar?: boolean }) => void;
	onOpenDeletedMenu: (event: MouseEvent) => void;
}

/**
 * Deep sidebar panel module owning the Source Mode switcher, summary stats, 12-week heatmap
 * and document.body hover popover, status & lazy View Filter tree, recursive tag tree,
 * and mobile drawer open/close state behind a single StreamState reconciliation seam.
 */
export class MemosSidebarPanel {
	sidebarEl: HTMLElement | null = null;
	overlayEl: HTMLElement | null = null;
	isOpen = false;
	isAllViewsExpanded = false;
	private viewFiltersTreeEl: HTMLElement | null = null;
	private heatmapOwner: Component | null = null;
	private clearHeatmapPreview: (() => void) | null = null;
	private heatmapCellsByDayKey: Map<string, HeatmapWeek["cells"][number]> | null = null;
	private heatmapCellElsByDayKey: Map<string, HTMLElement> | null = null;
	private heatmapSignature = "";
	private lastActiveDayKey: string | null = null;
	private tagButtonsByPath: Map<string, HTMLElement> | null = null;
	private lastActiveTag: string | null = null;
	private lastTagTreeSignature = "";

	constructor(private readonly host: MemosSidebarPanelHost) {}

	mount(sidebarEl: HTMLElement, overlayEl: HTMLElement, isCompact: boolean): void {
		this.sidebarEl = sidebarEl;
		this.overlayEl = overlayEl;
		this.heatmapOwner = null;
		this.clearHeatmapPreview = null;
		this.heatmapCellsByDayKey = null;
		this.heatmapCellElsByDayKey = null;
		this.heatmapSignature = "";
		this.lastActiveDayKey = null;
		this.tagButtonsByPath = null;
		this.lastActiveTag = null;
		this.lastTagTreeSignature = "";
		this.viewFiltersTreeEl = null;

		overlayEl.addEventListener("click", () => {
			this.close();
		});

		if (!isCompact) {
			this.populate(sidebarEl);
		}
		if (this.isOpen) {
			this.open();
		}
	}

	open(): void {
		this.isOpen = true;
		this.sidebarEl?.addClass("is-open");
		this.overlayEl?.addClass("is-visible");
	}

	close(): void {
		this.isOpen = false;
		this.clearHeatmapPreview?.();
		this.sidebarEl?.removeClass("is-open");
		this.overlayEl?.removeClass("is-visible");
	}

	toggle(): void {
		if (this.isOpen) {
			this.close();
		} else {
			this.open();
		}
	}

	dispose(): void {
		this.sidebarEl = null;
		this.overlayEl = null;
		this.viewFiltersTreeEl = null;
		this.heatmapOwner = null;
		this.clearHeatmapPreview = null;
		this.heatmapCellsByDayKey = null;
		this.heatmapCellElsByDayKey = null;
		this.heatmapSignature = "";
		this.tagButtonsByPath = null;
		this.lastTagTreeSignature = "";
	}

	/** Single reconciliation seam invoked by MemosView after any StreamState transition. */
	syncTransition(result: StreamTransitionResult, closeOnSelect = false): void {
		this.updateStatusFilterButtonStates();
		this.updateViewFilterButtonStates();
		this.updateTagFilterButtonStates();
		this.updateHeatmapCellStates();
		if (result.tagTreeChanged) {
			this.refreshTagTree();
		}
		if (closeOnSelect) {
			this.close();
		}
	}

	/** Single reconciliation seam invoked by MemosView after any EntryStore Snapshot update. */
	syncSnapshot(): void {
		this.refreshStatusAndSummaryCounts();
		this.refreshTagTree();
		this.refreshHeatmap();
	}

	populate(sidebarEl: HTMLElement): void {
		this.sidebarEl = sidebarEl;
		const streamState = this.host.getStreamState();
		const summary = streamState.getSummaryStats();
		const { heatmap, heatmapMonths } = streamState.getHeatmap();
		const tagTree = streamState.getScopedTagTree();
		const statusCounts = streamState.getStatusCounts();

		sidebarEl.empty();
		sidebarEl.style.setProperty("--memos-heatmap-columns", String(heatmap.length));
		this.host.renderSourceModeSwitcher(sidebarEl, false);

		const statsEl = sidebarEl.createDiv({ cls: "memos-stats" });
		this.renderStat(statsEl, String(summary.totalMemos), t("view.notes"));
		this.renderStat(statsEl, String(summary.totalTags), t("view.tags"));
		this.renderStat(statsEl, String(summary.totalDays), t("view.days"));

		const heatmapSectionEl = sidebarEl.createDiv({ cls: "memos-heatmap-section" });
		this.populateHeatmapSection(heatmapSectionEl, heatmap, heatmapMonths);

		const filtersEl = sidebarEl.createDiv({ cls: "memos-filters" });
		this.renderStatusFilters(filtersEl, statusCounts);
		filtersEl.createEl("div", { cls: "memos-filters-heading", text: t("view.allTags") });
		const treeEl = filtersEl.createDiv({ cls: "memos-filter-tree" });
		this.tagButtonsByPath = new Map();
		this.lastActiveTag = streamState.activeTag;
		this.lastTagTreeSignature = computeTagTreeSignature(tagTree, streamState.collapsedTagPaths);
		this.renderTagTree(treeEl, tagTree, 0);
	}

	renderStatusFilters(parentEl: HTMLElement, statusCounts: Record<MemosStatusFilter, number>): void {
		const wrapEl = parentEl.createDiv({ cls: "memos-status-filters" });
		this.createAllStatusFilterGroup(wrapEl, statusCounts.all);
		if (this.host.getSourceMode() !== "journal") {
			this.createStatusFilterButton(wrapEl, "archived", t("view.archived"), "archive", statusCounts.archived);
			this.createStatusFilterButton(wrapEl, "deleted", t("view.deleted"), "trash-2", statusCounts.deleted);
		}
	}

	toggleAllViewsExpanded(force?: boolean): void {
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

	refreshTagTree(): void {
		const treeEl = this.sidebarEl?.querySelector(".memos-filter-tree");
		if (!treeEl) return;
		const streamState = this.host.getStreamState();
		const nodes = streamState.getScopedTagTree();
		const nextSignature = computeTagTreeSignature(nodes, streamState.collapsedTagPaths);
		if (nextSignature === this.lastTagTreeSignature && this.tagButtonsByPath !== null) {
			this.updateTagFilterButtonStates();
			return;
		}
		this.lastTagTreeSignature = nextSignature;
		this.tagButtonsByPath = new Map();
		this.lastActiveTag = streamState.activeTag;
		treeEl.empty();
		this.renderTagTree(treeEl as HTMLElement, nodes, 0);
	}

	populateHeatmapSection(
		heatmapSectionEl: HTMLElement,
		heatmap: HeatmapWeek[],
		heatmapMonths: HeatmapMonthLabel[],
	): void {
		const shellOwner = this.host.getShellOwner();
		if (this.heatmapOwner) shellOwner.removeChild(this.heatmapOwner);
		const owner = new Component();
		this.heatmapOwner = owner;
		shellOwner.addChild(owner);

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
		this.clearHeatmapPreview = () => {
			cancelHideHeatmapPreview();
			clearPreview();
		};

		const streamState = this.host.getStreamState();
		const activeDayKey = streamState.activeDayKey;
		const heatmapGridEl = heatmapSectionEl.createDiv({ cls: "memos-heatmap-grid" });
		heatmapGridEl.style.setProperty("--memos-heatmap-columns", String(heatmap.length));
		const cellsByDayKey = new Map<string, HeatmapWeek["cells"][number]>();
		const cellElsByDayKey = new Map<string, HTMLElement>();
		this.heatmapCellsByDayKey = cellsByDayKey;
		this.heatmapCellElsByDayKey = cellElsByDayKey;
		this.lastActiveDayKey = activeDayKey;
		this.heatmapSignature = computeHeatmapLayoutSignature(heatmap, heatmapMonths);
		let activePreviewDayKey: string | null = null;

		const resolveCellElement = (target: EventTarget | null): HTMLElement | null => {
			let node = target as HTMLElement | null;
			while (node && node !== heatmapGridEl) {
				if (node.getAttribute?.("data-day-key")) return node;
				node = node.parentElement;
			}
			return null;
		};

		const showCellPreview = async (cellEl: HTMLElement, cell: HeatmapWeek["cells"][number]): Promise<void> => {
			cancelHideHeatmapPreview();
			if (cell.count === 0) {
				activePreviewDayKey = null;
				clearPreview();
				return;
			}
			if (activePreviewDayKey === cell.dayKey && heatmapPreviewEl.hasClass("is-visible")) {
				return;
			}
			activePreviewDayKey = cell.dayKey;
			// Measure cell geometry before mutating preview DOM to avoid forced write-then-read reflow.
			const cellRect = cellEl.getBoundingClientRect();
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
				await MarkdownRenderer.render(this.host.getApp(), preview.content, contentEl, "", renderOwner);
				if (currentGeneration !== previewGeneration || !heatmapPreviewEl.isConnected) return;
			}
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
				top = Math.max(4, window.innerHeight - 300);
			}
			heatmapPreviewEl.style.left = `${left}px`;
			heatmapPreviewEl.style.top = `${top}px`;
			heatmapPreviewEl.addClass("is-visible");
		};

		heatmap.forEach((week) => {
			const weekEl = heatmapGridEl.createDiv({ cls: "memos-heatmap-week" });
			week.cells.forEach((cell) => {
				cellsByDayKey.set(cell.dayKey, cell);
				const cellBtn = weekEl.createEl("button", {
					cls: `memos-heatmap-cell memos-heatmap-level-${cell.level}${cell.isToday ? " is-today" : ""}${activeDayKey === cell.dayKey ? " is-active" : ""}`,
					attr: {
						type: "button",
						"aria-label": cell.dayKey,
						"aria-pressed": String(activeDayKey === cell.dayKey),
						"data-day-key": cell.dayKey,
					},
				});
				cellElsByDayKey.set(cell.dayKey, cellBtn);
			});
		});

		heatmapGridEl.addEventListener("pointerover", (event) => {
			if (event.pointerType === "touch") return;
			const cellEl = resolveCellElement(event.target);
			const dayKey = cellEl?.getAttribute("data-day-key");
			if (!cellEl || !dayKey) return;
			const cell = cellsByDayKey.get(dayKey);
			if (cell) void showCellPreview(cellEl, cell);
		});
		heatmapGridEl.addEventListener("pointerout", (event) => {
			if (event.pointerType === "touch") return;
			const cellEl = resolveCellElement(event.target);
			if (!cellEl) return;
			const nextCell = resolveCellElement(event.relatedTarget);
			if (nextCell === cellEl) return;
			activePreviewDayKey = null;
			scheduleHideHeatmapPreview();
		});
		heatmapGridEl.addEventListener("click", (event) => {
			const cellEl = resolveCellElement(event.target);
			const dayKey = cellEl?.getAttribute("data-day-key");
			if (!dayKey) return;
			activePreviewDayKey = null;
			cancelHideHeatmapPreview();
			clearPreview();
			this.host.onTransition(this.host.getStreamState().toggleDay(dayKey), { closeSidebar: true });
		});

		const sidebarEl = this.sidebarEl;
		if (sidebarEl && typeof sidebarEl.addEventListener === "function") {
			const dismissOnScroll = (): void => {
				if (activePreviewDayKey !== null || heatmapPreviewEl.hasClass("is-visible")) {
					activePreviewDayKey = null;
					cancelHideHeatmapPreview();
					clearPreview();
				}
			};
			sidebarEl.addEventListener("scroll", dismissOnScroll, { passive: true });
			owner.register(() => {
				sidebarEl.removeEventListener?.("scroll", dismissOnScroll);
			});
		}

		const heatmapMonthsEl = heatmapSectionEl.createDiv({ cls: "memos-heatmap-months" });
		heatmapMonthsEl.style.setProperty("--memos-heatmap-columns", String(heatmap.length));
		heatmapMonths.forEach((month) => {
			const monthEl = heatmapMonthsEl.createDiv({ cls: "memos-heatmap-month" });
			monthEl.setText(month.label);
			monthEl.style.setProperty("grid-column", String(month.column));
		});
	}

	private createAllStatusFilterGroup(parentEl: HTMLElement, count: number): void {
		const streamState = this.host.getStreamState();
		const groupEl = parentEl.createDiv({ cls: "memos-status-all-group" });
		const isAllActive = streamState.statusFilter === "all";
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
			const state = this.host.getStreamState();
			if (state.isPlainAll()) {
				this.toggleAllViewsExpanded();
				return;
			}
			this.host.onTransition(state.selectStatus("all"), { closeSidebar: true });
		});
	}

	private populateViewFilters(wrapEl: HTMLElement): void {
		wrapEl.empty();
		const streamState = this.host.getStreamState();
		const counts = streamState.getViewFilterCounts();
		const activeFilter = streamState.viewFilter;

		for (const { id, labelKey, icon } of PRIMARY_VIEW_FILTERS) {
			const isActive = activeFilter === id;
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
			mainEl.createSpan({ cls: "memos-view-filter-label", text: t(labelKey) });
			buttonEl.createSpan({ cls: "memos-view-filter-count", text: String(counts[id]) });
			buttonEl.addEventListener("click", () => {
				this.host.onTransition(this.host.getStreamState().selectViewFilter(id), { closeSidebar: true });
			});
		}

		const attachmentActive = isAttachmentViewFilter(activeFilter);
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
		attachmentMainEl.createSpan({
			cls: "memos-view-filter-label",
			text: this.getActiveAttachmentLabel(activeFilter),
		});
		attachmentButtonEl.createSpan({
			cls: "memos-view-filter-count",
			text: String(this.getActiveAttachmentCount(counts, activeFilter)),
		});
		attachmentButtonEl.addEventListener("click", (event) => {
			this.openAttachmentFilterMenu(event);
		});
	}

	private getActiveAttachmentLabel(filter: MemosViewFilter): string {
		return isAttachmentViewFilter(filter) ? getViewFilterLabel(filter) : t("viewFilters.hasAttachment");
	}

	private getActiveAttachmentCount(counts: ViewFilterCounts, filter: MemosViewFilter): number {
		return isAttachmentViewFilter(filter) ? counts[filter] : counts["has-attachment"];
	}

	private openAttachmentFilterMenu(event: MouseEvent): void {
		const menu = new Menu();
		const activeFilter = this.host.getStreamState().viewFilter;
		for (const { id, labelKey, icon } of ATTACHMENT_VIEW_FILTERS) {
			menu.addItem((item) => {
				item.setTitle(t(labelKey)).setIcon(icon);
				if (activeFilter === id) {
					item.setChecked(true);
				}
				item.onClick(() => {
					this.host.onTransition(this.host.getStreamState().selectViewFilter(id), { closeSidebar: true });
				});
			});
		}
		menu.showAtMouseEvent(event);
	}

	private createStatusFilterButton(
		parentEl: HTMLElement,
		filter: Exclude<MemosStatusFilter, "active">,
		label: string,
		icon: string,
		count: number,
	): void {
		const isCurrent = this.host.getStreamState().statusFilter === filter;
		const buttonEl = parentEl.createEl("button", {
			cls: `memos-status-filter-button${isCurrent ? " is-active" : ""}`,
			attr: {
				type: "button",
				"aria-pressed": String(isCurrent),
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
			const state = this.host.getStreamState();
			const nextStatus: MemosStatusFilter = filter === "all"
				? "all"
				: (state.statusFilter === filter ? "all" : filter);
			this.host.onTransition(state.selectStatus(nextStatus), { closeSidebar: true });
		});
		if (filter === "deleted") {
			buttonEl.addEventListener("contextmenu", (event) => {
				event.preventDefault();
				this.host.onOpenDeletedMenu(event);
			});
		}
	}

	private updateStatusFilterButtonStates(): void {
		if (!this.sidebarEl) return;
		const statusFilter = this.host.getStreamState().statusFilter;
		this.sidebarEl.querySelectorAll<HTMLElement>(".memos-status-all-row").forEach((rowEl) => {
			rowEl.toggleClass("is-active", statusFilter === "all");
		});
		this.sidebarEl.querySelectorAll<HTMLElement>(".memos-status-filter-button").forEach((buttonEl) => {
			const filter = buttonEl.dataset.statusFilter;
			const isActive = filter === statusFilter;
			buttonEl.toggleClass("is-active", isActive);
			buttonEl.setAttribute("aria-pressed", String(isActive));
		});
	}

	private updateViewFilterButtonStates(): void {
		if (!this.sidebarEl) return;
		const streamState = this.host.getStreamState();
		const activeFilter = streamState.viewFilter;
		const counts = this.isAllViewsExpanded ? streamState.getViewFilterCounts() : null;
		this.sidebarEl.querySelectorAll(".memos-view-filter-button").forEach((buttonEl) => {
			if (!(buttonEl instanceof HTMLElement)) return;
			const id = buttonEl.dataset.viewFilter as MemosViewFilter | undefined;
			const isActive = id === "has-attachment" ? isAttachmentViewFilter(activeFilter) : id === activeFilter;
			buttonEl.toggleClass("is-active", isActive);
			buttonEl.setAttribute("aria-pressed", String(isActive));
			if (id === "has-attachment") {
				const labelEl = buttonEl.querySelector(".memos-view-filter-label");
				if (labelEl) {
					labelEl.textContent = this.getActiveAttachmentLabel(activeFilter);
				}
				const countEl = buttonEl.querySelector(".memos-view-filter-count");
				if (countEl && counts) {
					countEl.textContent = String(this.getActiveAttachmentCount(counts, activeFilter));
				}
			}
		});
	}

	private updateTagFilterButtonStates(): void {
		if (!this.sidebarEl) return;
		const activeTag = this.host.getStreamState().activeTag;
		if (this.tagButtonsByPath) {
			if (this.lastActiveTag === activeTag) return;
			if (this.lastActiveTag) {
				this.tagButtonsByPath.get(this.lastActiveTag)?.toggleClass("is-active", false);
			}
			if (activeTag) {
				this.tagButtonsByPath.get(activeTag)?.toggleClass("is-active", true);
			}
			this.lastActiveTag = activeTag;
			return;
		}
		this.sidebarEl.querySelectorAll(".memos-filter-item").forEach((buttonEl) => {
			if (!(buttonEl instanceof HTMLElement)) return;
			buttonEl.toggleClass("is-active", buttonEl.dataset.tagPath === activeTag);
		});
	}

	private updateHeatmapCellStates(): void {
		if (!this.sidebarEl) return;
		const activeDayKey = this.host.getStreamState().activeDayKey;
		if (this.heatmapCellElsByDayKey) {
			if (this.lastActiveDayKey === activeDayKey) return;
			if (this.lastActiveDayKey) {
				const prevEl = this.heatmapCellElsByDayKey.get(this.lastActiveDayKey);
				if (prevEl) {
					prevEl.toggleClass("is-active", false);
					prevEl.setAttribute("aria-pressed", "false");
				}
			}
			if (activeDayKey) {
				const nextEl = this.heatmapCellElsByDayKey.get(activeDayKey);
				if (nextEl) {
					nextEl.toggleClass("is-active", true);
					nextEl.setAttribute("aria-pressed", "true");
				}
			}
			this.lastActiveDayKey = activeDayKey;
			return;
		}
		this.sidebarEl.querySelectorAll<HTMLElement>(".memos-heatmap-cell").forEach((cellEl) => {
			const isActive = cellEl.dataset.dayKey === activeDayKey;
			cellEl.toggleClass("is-active", isActive);
			cellEl.setAttribute("aria-pressed", String(isActive));
		});
	}

	private refreshStatusAndSummaryCounts(): void {
		if (!this.sidebarEl?.querySelector(".memos-stats")) return;
		const streamState = this.host.getStreamState();
		const statusCounts = streamState.getStatusCounts();
		this.sidebarEl.querySelectorAll(".memos-status-filter-button").forEach((buttonEl) => {
			if (!(buttonEl instanceof HTMLElement)) return;
			const filter = buttonEl.dataset.statusFilter as MemosStatusFilter | undefined;
			if (!filter) return;
			const count = statusCounts[filter] ?? 0;
			const countEl = buttonEl.querySelector(".memos-status-filter-count");
			if (countEl) {
				countEl.textContent = String(count);
			}
			const labelEl = buttonEl.querySelector(".memos-status-filter-label span:last-child");
			const labelText = labelEl?.textContent ?? "";
			buttonEl.setAttribute("aria-label", `${labelText} memos (${count})`);
		});

		const summary = streamState.getSummaryStats();
		const statsEl = this.sidebarEl.querySelector(".memos-stats");
		if (statsEl) {
			const values = [String(summary.totalMemos), String(summary.totalTags), String(summary.totalDays)];
			statsEl.querySelectorAll(".memos-stat strong").forEach((el, index) => {
				if (values[index] !== undefined) {
					el.textContent = values[index];
				}
			});
		}

		if (this.isAllViewsExpanded && this.viewFiltersTreeEl && !this.viewFiltersTreeEl.hidden) {
			const counts = streamState.getViewFilterCounts();
			const activeFilter = streamState.viewFilter;
			this.viewFiltersTreeEl.querySelectorAll<HTMLElement>(".memos-view-filter-button").forEach((buttonEl) => {
				const id = buttonEl.dataset.viewFilter as MemosViewFilter | undefined;
				const countEl = buttonEl.querySelector(".memos-view-filter-count");
				if (!id || !countEl) return;
				if (id === "has-attachment") {
					countEl.textContent = String(this.getActiveAttachmentCount(counts, activeFilter));
				} else if (id in counts) {
					countEl.textContent = String(counts[id as keyof ViewFilterCounts]);
				}
			});
		}
	}

	private refreshHeatmap(): void {
		const sectionEl = this.sidebarEl?.querySelector(".memos-heatmap-section");
		if (!(sectionEl instanceof HTMLElement)) return;
		const streamState = this.host.getStreamState();
		const { heatmap, heatmapMonths } = streamState.getHeatmap();
		const nextSignature = computeHeatmapLayoutSignature(heatmap, heatmapMonths);
		if (
			this.heatmapCellsByDayKey
			&& this.heatmapCellElsByDayKey
			&& nextSignature === this.heatmapSignature
			&& sectionEl.childElementCount > 0
		) {
			// Patch existing 84 cell elements in place instead of tearing down DOM + preview portal.
			const activeDayKey = streamState.activeDayKey;
			for (const week of heatmap) {
				for (const cell of week.cells) {
					const prev = this.heatmapCellsByDayKey.get(cell.dayKey);
					this.heatmapCellsByDayKey.set(cell.dayKey, cell);
					const cellEl = this.heatmapCellElsByDayKey.get(cell.dayKey);
					if (!cellEl) continue;
					const isActive = activeDayKey === cell.dayKey;
					if (!prev || prev.level !== cell.level || prev.isToday !== cell.isToday || (this.lastActiveDayKey === cell.dayKey) !== isActive) {
						cellEl.className = `memos-heatmap-cell memos-heatmap-level-${cell.level}${cell.isToday ? " is-today" : ""}${isActive ? " is-active" : ""}`;
						cellEl.setAttribute("aria-pressed", String(isActive));
					}
				}
			}
			this.lastActiveDayKey = activeDayKey;
			return;
		}
		sectionEl.empty();
		this.populateHeatmapSection(sectionEl, heatmap, heatmapMonths);
	}

	private renderStat(parentEl: HTMLElement, value: string, label: string): void {
		const statEl = parentEl.createDiv({ cls: "memos-stat" });
		statEl.createEl("strong", { text: value });
		statEl.createEl("span", { text: label });
	}

	private renderTagTree(parentEl: HTMLElement, nodes: TagTreeNode[], depth: number): void {
		const streamState = this.host.getStreamState();
		const collapsedTagPaths = streamState.collapsedTagPaths;
		const activeTag = streamState.activeTag;

		nodes.forEach((node) => {
			const hasChildren = node.children.length > 0;
			const isCollapsed = collapsedTagPaths.has(node.path);

			const button = parentEl.createEl("button", {
				cls: `memos-filter-item${activeTag === node.path ? " is-active" : ""}${node.count === 0 ? " is-branch" : ""}`,
				attr: {
					"data-tag-path": node.path,
				},
			});
			this.tagButtonsByPath?.set(node.path, button);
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
						collapsedTagPaths.add(node.path);
					} else {
						collapsedTagPaths.delete(node.path);
						expand();
					}
					this.lastTagTreeSignature = "";
					iconEl.toggleClass("is-collapsed", !childrenEl);
					iconEl.toggleClass("is-expanded", !!childrenEl);
				});
			} else {
				setIcon(iconEl, "tag");
			}
			labelEl.createSpan({ text: node.name });
			button.createSpan({ cls: "memos-filter-count", text: String(node.count) });
			button.addEventListener("click", () => {
				if (node.count === 0) return;
				this.host.onTransition(this.host.getStreamState().toggleTag(node.path), { closeSidebar: true });
			});

			if (node.count === 0) {
				if (hasChildren) {
					button.setAttribute("aria-disabled", "true");
				} else {
					button.disabled = true;
				}
			}

			if (hasChildren && !isCollapsed) expand();
		});
	}
}

function computeTagTreeSignature(nodes: TagTreeNode[], collapsed: ReadonlySet<string>): string {
	const parts: string[] = [];
	const walk = (list: TagTreeNode[]): void => {
		for (let i = 0; i < list.length; i++) {
			const node = list[i]!;
			const isCollapsed = collapsed.has(node.path);
			parts.push(`${node.path}:${node.count}:${isCollapsed ? 1 : 0}`);
			if (node.children.length > 0 && !isCollapsed) {
				walk(node.children);
			}
		}
	};
	walk(nodes);
	return parts.join("|");
}

function computeHeatmapLayoutSignature(heatmap: HeatmapWeek[], months: HeatmapMonthLabel[]): string {
	const weeks = heatmap.map((week) => week.cells.map((cell) => cell.dayKey).join(",")).join(";");
	const monthSig = months.map((month) => `${month.column}:${month.label}`).join(",");
	return `${weeks}#${monthSig}`;
}
