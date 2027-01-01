import type { MemoEntry, StreamSourceMode } from "../../types";
import {
	buildMemoHeatmap,
	compareMemos,
	compareTagNames,
	computeViewFilterCounts,
	filterMemos,
	formatLocalDayKey,
	type HeatmapMonthLabel,
	type HeatmapWeek,
	type MemosSortOrder,
	type MemosStatusFilter,
	type MemosViewFilter,
	type TagStat,
	type ViewFilterCounts,
} from "./viewModel";

export interface TagTreeNode {
	name: string;
	path: string;
	count: number;
	children: TagTreeNode[];
}

interface MutableTagTreeNode extends TagTreeNode {
	childMap: Map<string, MutableTagTreeNode>;
}

export type ActiveFilterChip =
	| { kind: "status"; value: "archived" | "deleted" }
	| { kind: "view"; value: Exclude<MemosViewFilter, "none"> }
	| { kind: "day"; value: string }
	| { kind: "tag"; value: string }
	| { kind: "search"; value: string };

export interface StreamTransitionResult {
	changed: boolean;
	tagTreeChanged: boolean;
	resetScroll: boolean;
}

export interface StreamSummaryStats {
	totalMemos: number;
	totalTags: number;
	totalDays: number;
}

export interface StreamHeatmapProjection {
	heatmap: HeatmapWeek[];
	heatmapMonths: HeatmapMonthLabel[];
	totalDays: number;
}

export function buildTagTree(tagStats: TagStat[]): TagTreeNode[] {
	const root = new Map<string, MutableTagTreeNode>();

	for (const { tag, count } of tagStats) {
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
	}

	return mapToNodes(root);
}

export function getAncestorTagPaths(tagPath: string): string[] {
	const normalizedTag = tagPath.startsWith("#") ? tagPath.slice(1) : tagPath;
	const parts = normalizedTag.split("/").filter(Boolean);
	const ancestors: string[] = [];

	for (let index = 0; index < parts.length - 1; index += 1) {
		ancestors.push(`#${parts.slice(0, index + 1).join("/")}`);
	}

	return ancestors;
}

function mapToNodes(nodes: Map<string, MutableTagTreeNode>): TagTreeNode[] {
	const result = [...nodes.values()].map((node) => ({
		name: node.name,
		path: node.path,
		count: node.count,
		children: mapToNodes(node.childMap),
	}));
	return result.sort((left, right) => compareTagNames(left.name, right.name));
}

function entriesEqual(left: MemoEntry, right: MemoEntry): boolean {
	return left === right || (
		left.id === right.id &&
		left.kind === right.kind &&
		left.sourcePath === right.sourcePath &&
		left.sourceSection === right.sourceSection &&
		left.sourceBasename === right.sourceBasename &&
		left.dayKey === right.dayKey &&
		left.createdLabel === right.createdLabel &&
		left.content === right.content &&
		left.createdAt === right.createdAt &&
		left.updatedAt === right.updatedAt &&
		left.sourceLine === right.sourceLine &&
		left.deletedAt === right.deletedAt &&
		left.archivedAt === right.archivedAt &&
		left.pinnedAt === right.pinnedAt &&
		left.tags.length === right.tags.length &&
		left.tags.every((tag, idx) => tag === right.tags[idx])
	);
}

/**
 * Deep in-process state module owning stream query/filter state, cross-field invariants,
 * snapshot diffing, pagination cursor, and cached derived projections.
 */
export class StreamState {
	entries: MemoEntry[] = [];
	searchTerm = "";
	activeTag: string | null = null;
	activeDayKey: string | null = null;
	sortOrder: MemosSortOrder = "created-desc";
	statusFilter: MemosStatusFilter = "all";
	viewFilter: MemosViewFilter = "none";
	visibleCount: number;
	readonly collapsedTagPaths = new Set<string>();

	private cachedSorted: { sortOrder: MemosSortOrder; entries: MemoEntry[] } | null = null;
	private cachedFiltered: MemoEntry[] | null = null;
	private cachedFilteredDayKey: string | null = null;
	private cachedStatusCounts: Record<MemosStatusFilter, number> | null = null;
	private cachedSummary: StreamSummaryStats | null = null;
	private cachedViewFilterCounts: { dayKey: string; value: ViewFilterCounts } | null = null;
	private cachedTagTree: { status: MemosStatusFilter; nodes: TagTreeNode[] } | null = null;
	private cachedSuggestionTags: string[] | null = null;
	private cachedHeatmap: { dayKey: string; value: StreamHeatmapProjection } | null = null;

	constructor(public readonly pageSize = 50) {
		this.visibleCount = pageSize;
	}

	private invalidateQueryCache(): void {
		this.cachedFiltered = null;
		this.cachedFilteredDayKey = null;
	}

	private invalidateSnapshotCaches(): void {
		this.cachedSorted = null;
		this.cachedFiltered = null;
		this.cachedFilteredDayKey = null;
		this.cachedStatusCounts = null;
		this.cachedSummary = null;
		this.cachedViewFilterCounts = null;
		this.cachedTagTree = null;
		this.cachedSuggestionTags = null;
		this.cachedHeatmap = null;
	}

	matchesSnapshot(next: MemoEntry[]): boolean {
		return next.length === this.entries.length && next.every((entry, idx) => entriesEqual(entry, this.entries[idx]!));
	}

	setEntries(next: MemoEntry[]): void {
		if (this.matchesSnapshot(next)) return;
		this.entries = next;
		this.invalidateSnapshotCaches();
	}

	clearEntries(): void {
		this.entries = [];
		this.invalidateSnapshotCaches();
	}

	resetPagination(): void {
		this.visibleCount = this.pageSize;
	}

	loadMore(step = this.pageSize): void {
		this.visibleCount += step;
	}

	applySourceMode(mode: StreamSourceMode): StreamTransitionResult {
		const prevStatus = this.statusFilter;
		if (mode === "journal" && (this.statusFilter === "archived" || this.statusFilter === "deleted")) {
			this.statusFilter = "all";
		}
		this.visibleCount = this.pageSize;
		this.invalidateQueryCache();
		return {
			changed: true,
			tagTreeChanged: this.statusFilter !== prevStatus,
			resetScroll: true,
		};
	}

	selectStatus(filter: MemosStatusFilter): StreamTransitionResult {
		const prevStatus = this.statusFilter;
		this.statusFilter = filter;
		this.viewFilter = "none";
		this.activeTag = null;
		this.activeDayKey = null;
		this.visibleCount = this.pageSize;
		this.invalidateQueryCache();
		return {
			changed: true,
			tagTreeChanged: prevStatus !== filter,
			resetScroll: true,
		};
	}

	selectViewFilter(filter: MemosViewFilter): StreamTransitionResult {
		const prevStatus = this.statusFilter;
		if (filter === "none") {
			this.viewFilter = "none";
		} else {
			this.viewFilter = this.viewFilter === filter ? "none" : filter;
			if (this.viewFilter !== "none") {
				this.statusFilter = "all";
			}
		}
		this.activeTag = null;
		this.activeDayKey = null;
		this.visibleCount = this.pageSize;
		this.invalidateQueryCache();
		return {
			changed: true,
			tagTreeChanged: prevStatus !== this.statusFilter,
			resetScroll: true,
		};
	}

	toggleDay(dayKey: string): StreamTransitionResult {
		const prevStatus = this.statusFilter;
		this.activeDayKey = this.activeDayKey === dayKey ? null : dayKey;
		if (this.activeDayKey && this.statusFilter !== "all") {
			this.statusFilter = "all";
		}
		this.viewFilter = "none";
		this.activeTag = null;
		this.visibleCount = this.pageSize;
		this.invalidateQueryCache();
		return {
			changed: true,
			tagTreeChanged: prevStatus !== this.statusFilter,
			resetScroll: true,
		};
	}

	toggleTag(tagPath: string): StreamTransitionResult {
		this.activeTag = this.activeTag === tagPath ? null : tagPath;
		const expanded = this.expandTagAncestors(tagPath);
		this.visibleCount = this.pageSize;
		this.invalidateQueryCache();
		return { changed: true, tagTreeChanged: expanded, resetScroll: true };
	}

	selectTag(tagPath: string): StreamTransitionResult {
		this.activeTag = tagPath;
		const expanded = this.expandTagAncestors(tagPath);
		this.visibleCount = this.pageSize;
		this.invalidateQueryCache();
		return { changed: true, tagTreeChanged: expanded, resetScroll: true };
	}

	setSearch(term: string): StreamTransitionResult {
		if (this.searchTerm === term) {
			return { changed: false, tagTreeChanged: false, resetScroll: false };
		}
		this.searchTerm = term;
		this.visibleCount = this.pageSize;
		this.invalidateQueryCache();
		return { changed: true, tagTreeChanged: false, resetScroll: true };
	}

	setSortOrder(order: MemosSortOrder): StreamTransitionResult {
		if (this.sortOrder === order) {
			return { changed: false, tagTreeChanged: false, resetScroll: false };
		}
		this.sortOrder = order;
		this.visibleCount = this.pageSize;
		this.invalidateQueryCache();
		return { changed: true, tagTreeChanged: false, resetScroll: true };
	}

	clearFilter(kind: ActiveFilterChip["kind"]): StreamTransitionResult {
		const prevStatus = this.statusFilter;
		switch (kind) {
			case "status":
				this.statusFilter = "all";
				break;
			case "view":
				this.viewFilter = "none";
				break;
			case "day":
				this.activeDayKey = null;
				break;
			case "tag":
				this.activeTag = null;
				break;
			case "search":
				this.searchTerm = "";
				break;
		}
		this.visibleCount = this.pageSize;
		this.invalidateQueryCache();
		return {
			changed: true,
			tagTreeChanged: prevStatus !== this.statusFilter,
			resetScroll: true,
		};
	}

	clearAllFilters(): StreamTransitionResult {
		const prevStatus = this.statusFilter;
		this.searchTerm = "";
		this.activeTag = null;
		this.activeDayKey = null;
		this.viewFilter = "none";
		this.statusFilter = "all";
		this.visibleCount = this.pageSize;
		this.invalidateQueryCache();
		return {
			changed: true,
			tagTreeChanged: prevStatus !== this.statusFilter,
			resetScroll: true,
		};
	}

	isPlainAll(): boolean {
		return (
			this.statusFilter === "all" &&
			this.viewFilter === "none" &&
			!this.activeTag &&
			!this.activeDayKey
		);
	}

	expandTagAncestors(tagPath: string): boolean {
		let expanded = false;
		for (const path of getAncestorTagPaths(tagPath)) {
			if (this.collapsedTagPaths.delete(path)) {
				expanded = true;
			}
		}
		return expanded;
	}

	private getSortedEntries(): MemoEntry[] {
		if (!this.cachedSorted || this.cachedSorted.sortOrder !== this.sortOrder) {
			const order = this.sortOrder;
			const sorted = this.entries.slice().sort((left, right) => compareMemos(left, right, order));
			this.cachedSorted = { sortOrder: order, entries: sorted };
		}
		return this.cachedSorted.entries;
	}

	getFilteredEntries(): MemoEntry[] {
		const needsDayKey = this.viewFilter === "today" || this.viewFilter === "week";
		const todayKey = needsDayKey ? formatLocalDayKey(new Date()) : null;
		if (!this.cachedFiltered || (needsDayKey && this.cachedFilteredDayKey !== todayKey)) {
			this.cachedFiltered = filterMemos(
				this.getSortedEntries(),
				this.searchTerm,
				this.activeTag,
				this.activeDayKey,
				this.sortOrder,
				this.statusFilter,
				this.viewFilter,
				true,
			);
			this.cachedFilteredDayKey = todayKey;
		}
		return this.cachedFiltered;
	}

	getStatusCounts(): Record<MemosStatusFilter, number> {
		if (!this.cachedStatusCounts) {
			let active = 0;
			let archived = 0;
			let deleted = 0;
			for (const memo of this.entries) {
				const isArchived = Boolean(memo.archivedAt);
				const isDeleted = Boolean(memo.deletedAt);
				if (!isArchived && !isDeleted) active++;
				if (isArchived) archived++;
				if (isDeleted) deleted++;
			}
			this.cachedStatusCounts = { all: active, active, archived, deleted };
		}
		return this.cachedStatusCounts;
	}

	getSummaryStats(): StreamSummaryStats {
		if (!this.cachedSummary) {
			let totalMemos = 0;
			const tags = new Set<string>();
			const days = new Set<string>();
			for (const memo of this.entries) {
				if (memo.archivedAt || memo.deletedAt) continue;
				totalMemos++;
				days.add(memo.dayKey);
				for (const tag of memo.tags) tags.add(tag);
			}
			this.cachedSummary = {
				totalMemos,
				totalTags: tags.size,
				totalDays: days.size,
			};
		}
		return this.cachedSummary;
	}

	getViewFilterCounts(now?: Date): ViewFilterCounts {
		const dayKey = formatLocalDayKey(now ?? new Date());
		if (!this.cachedViewFilterCounts || this.cachedViewFilterCounts.dayKey !== dayKey) {
			this.cachedViewFilterCounts = { dayKey, value: computeViewFilterCounts(this.entries, now) };
		}
		return this.cachedViewFilterCounts.value;
	}

	getScopedEntries(): MemoEntry[] {
		switch (this.statusFilter) {
			case "archived":
				return this.entries.filter((memo) => Boolean(memo.archivedAt));
			case "deleted":
				return this.entries.filter((memo) => Boolean(memo.deletedAt));
			case "all":
			case "active":
			default:
				return this.entries.filter((memo) => !memo.archivedAt && !memo.deletedAt);
		}
	}

	getScopedTagTree(): TagTreeNode[] {
		if (this.cachedTagTree && this.cachedTagTree.status === this.statusFilter) {
			return this.cachedTagTree.nodes;
		}
		const tagCounts = new Map<string, number>();
		const status = this.statusFilter;
		for (let i = 0; i < this.entries.length; i++) {
			const memo = this.entries[i]!;
			const match = status === "archived"
				? Boolean(memo.archivedAt)
				: status === "deleted"
					? Boolean(memo.deletedAt)
					: !memo.archivedAt && !memo.deletedAt;
			if (!match) continue;
			for (const tag of memo.tags) {
				tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
			}
		}
		const tagStats: TagStat[] = [];
		for (const [tag, count] of tagCounts.entries()) {
			tagStats.push({ tag, count });
		}
		const nodes = buildTagTree(tagStats);
		this.cachedTagTree = { status: this.statusFilter, nodes };
		return nodes;
	}

	getSuggestionTags(): string[] {
		if (!this.cachedSuggestionTags) {
			const tags = new Set<string>();
			for (const memo of this.entries) {
				for (const tag of memo.tags) tags.add(tag);
			}
			this.cachedSuggestionTags = [...tags].sort();
		}
		return this.cachedSuggestionTags;
	}

	getHeatmap(): StreamHeatmapProjection {
		const dayKey = formatLocalDayKey(new Date());
		if (!this.cachedHeatmap || this.cachedHeatmap.dayKey !== dayKey) {
			this.cachedHeatmap = { dayKey, value: buildMemoHeatmap(this.entries) };
		}
		return this.cachedHeatmap.value;
	}

	getActiveFilterChips(): ActiveFilterChip[] {
		const chips: ActiveFilterChip[] = [];
		if (this.statusFilter === "archived" || this.statusFilter === "deleted") {
			chips.push({ kind: "status", value: this.statusFilter });
		}
		if (this.viewFilter !== "none") {
			chips.push({ kind: "view", value: this.viewFilter });
		}
		if (this.activeDayKey) {
			chips.push({ kind: "day", value: this.activeDayKey });
		}
		if (this.activeTag) {
			chips.push({ kind: "tag", value: this.activeTag });
		}
		const trimmedSearch = this.searchTerm.trim();
		if (trimmedSearch) {
			chips.push({ kind: "search", value: trimmedSearch });
		}
		return chips;
	}

	hasActiveFilters(): boolean {
		return this.statusFilter === "archived" || this.statusFilter === "deleted"
			|| this.viewFilter !== "none" || Boolean(this.activeDayKey || this.activeTag || this.searchTerm.trim());
	}
}
