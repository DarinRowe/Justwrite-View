import type { MemoEntry } from "../../types";

const tagCollator = new Intl.Collator(undefined, { numeric: true });
export function compareTagNames(left: string, right: string): number {
	return tagCollator.compare(left, right);
}

export interface TagStat {
	tag: string;
	count: number;
}

export interface HeatmapCellPreview {
	time: string;
	content: string;
	isJournal?: boolean;
}

export interface HeatmapCell {
	dayKey: string;
	count: number;
	level: number;
	isToday: boolean;
	previews: HeatmapCellPreview[];
}

export interface HeatmapWeek {
	key: string;
	cells: HeatmapCell[];
}

export interface HeatmapMonthLabel {
	label: string;
	column: number;
}

export type MemosSortOrder =
	| "created-desc"
	| "created-asc"
	| "updated-desc"
	| "updated-asc";

export type MemosStatusFilter = "all" | "active" | "archived" | "deleted";

export type MemosViewFilter =
	| "none"
	| "today"
	| "week"
	| "todo"
	| "tagged"
	| "has-attachment"
	| "has-image"
	| "has-audio"
	| "has-video"
	| "has-file"
	| "has-link";

export interface ViewFilterCounts {
	today: number;
	week: number;
	todo: number;
	tagged: number;
	"has-link": number;
	"has-attachment": number;
	"has-image": number;
	"has-audio": number;
	"has-video": number;
	"has-file": number;
}

/** Single-pass lazy counter for the collapsible All sub-filters; never allocates per-memo copies. */
export function computeViewFilterCounts(memos: MemoEntry[], now = new Date()): ViewFilterCounts {
	const counts: ViewFilterCounts = {
		today: 0,
		week: 0,
		todo: 0,
		tagged: 0,
		"has-link": 0,
		"has-attachment": 0,
		"has-image": 0,
		"has-audio": 0,
		"has-video": 0,
		"has-file": 0,
	};
	const today = formatLocalDayKey(now);
	const weekStart = startOfWeek(now);
	const firstDay = formatLocalDayKey(weekStart);
	const lastDay = formatLocalDayKey(addDays(weekStart, 6));
	for (const memo of memos) {
		if (memo.archivedAt || memo.deletedAt) continue;
		if (memo.dayKey === today) counts.today++;
		if (memo.dayKey >= firstDay && memo.dayKey <= lastDay) counts.week++;
		if (hasTodoEntry(memo)) counts.todo++;
		if (memo.tags.length > 0) counts.tagged++;
		if (hasLinkEntry(memo)) counts["has-link"]++;
		const mask = attachmentMask(memo);
		if (mask !== 0) {
			counts["has-attachment"]++;
			if (mask & Attachment.image) counts["has-image"]++;
			if (mask & Attachment.audio) counts["has-audio"]++;
			if (mask & Attachment.video) counts["has-video"]++;
			if (mask & Attachment.file) counts["has-file"]++;
		}
	}
	return counts;
}

export interface MemosViewModel {
	filteredMemos: MemoEntry[];
	tagStats: TagStat[];
	heatmap: HeatmapWeek[];
	heatmapMonths: HeatmapMonthLabel[];
	totalMemos: number;
	totalTags: number;
	totalDays: number;
}

/** Match common short ASCII queries without copying each mixed-language memo to lowercase. */
function keywordMatcher(query: string): (value: string) => boolean {
	if (query.length > 128 || /[\u0080-\uffff]/.test(query)) {
		return value => value.toLowerCase().includes(query);
	}
	const literal = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const pattern = new RegExp(literal, "i");
	// The non-Unicode regexp folds ASCII letters. Only these two non-ASCII code
	// points can lowercase to a string containing an ASCII letter.
	const specialCase = /[ik]/.test(query) ? /[\u0130\u212a]/ : null;
	return value => pattern.test(value) || (specialCase?.test(value) === true && value.toLowerCase().includes(query));
}

export function filterMemos(
 memos: MemoEntry[], searchTerm: string, activeTag: string | null,
 activeDayKey: string | null, sortOrder: MemosSortOrder,
 statusFilter: MemosStatusFilter, viewFilter: MemosViewFilter = "none",
): MemoEntry[] {
	const normalizedSearch = searchTerm.trim().toLowerCase();
	const matchesKeyword = normalizedSearch ? keywordMatcher(normalizedSearch) : null;
	const tagPrefix = activeTag ? activeTag + "/" : "";
	const today = viewFilter === "today" ? formatLocalDayKey(new Date()) : "";
	const weekStart = viewFilter === "week" ? startOfWeek(new Date()) : null;
	const firstDay = weekStart ? formatLocalDayKey(weekStart) : "";
	const lastDay = weekStart ? formatLocalDayKey(addDays(weekStart, 6)) : "";
	return memos.filter(memo => {
		if (!matchesStatusFilter(memo, statusFilter) || (activeDayKey && memo.dayKey !== activeDayKey)) return false;
		if (activeTag && !memo.tags.some(tag => tag === activeTag || tag.startsWith(tagPrefix))) return false;
		if (today && memo.dayKey !== today) return false;
		if (weekStart && (memo.dayKey < firstDay || memo.dayKey > lastDay)) return false;
		if (!matchesViewFilter(memo, viewFilter)) return false;
		return !matchesKeyword || matchesKeyword(memo.content) || matchesKeyword(memo.sourceBasename)
			|| memo.tags.some(matchesKeyword);
	}).sort((left, right) => compareMemos(left, right, sortOrder));
}

export function buildViewModel(
	memos: MemoEntry[],
	searchTerm: string,
	activeTag: string | null,
	activeDayKey: string | null,
	sortOrder: MemosSortOrder,
	statusFilter: MemosStatusFilter,
	viewFilter: MemosViewFilter = "none",
): MemosViewModel {
	const filteredMemos = filterMemos(memos, searchTerm, activeTag, activeDayKey, sortOrder, statusFilter, viewFilter);

	const { heatmap, heatmapMonths, totalDays } = buildMemoHeatmap(memos);
	let totalMemos = 0;
	const tagCounts = new Map<string, number>();
	for (const memo of memos) {
		if (memo.archivedAt || memo.deletedAt) continue;
		totalMemos++;
		for (const tag of memo.tags) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
	}

	const tagStats = [...tagCounts.entries()]
		.map(([tag, count]) => ({ tag, count }))
		.sort((left, right) => compareTagNames(left.tag, right.tag));

	return {
		filteredMemos,
		tagStats,
		heatmap,
		heatmapMonths,
		totalMemos,
		totalTags: tagCounts.size,
		totalDays,
	};
}

function matchesStatusFilter(memo: MemoEntry, statusFilter: MemosStatusFilter): boolean {
	switch (statusFilter) {
		case "all":
			return !memo.archivedAt && !memo.deletedAt;
		case "archived":
			return Boolean(memo.archivedAt);
		case "deleted":
			return Boolean(memo.deletedAt);
		case "active":
		default:
			return !memo.archivedAt && !memo.deletedAt;
	}
}

function matchesViewFilter(memo: MemoEntry, viewFilter: MemosViewFilter): boolean {
	switch (viewFilter) {
		case "todo":
			return hasTodoEntry(memo);
		case "tagged":
			return memo.tags.length > 0;
		case "has-attachment":
			return attachmentMask(memo) !== 0;
		case "has-image":
			return (attachmentMask(memo) & Attachment.image) !== 0;
		case "has-audio":
			return (attachmentMask(memo) & Attachment.audio) !== 0;
		case "has-video":
			return (attachmentMask(memo) & Attachment.video) !== 0;
		case "has-file":
			return (attachmentMask(memo) & Attachment.file) !== 0;
		case "has-link":
			return hasLinkEntry(memo);
		case "none":
		default:
			return true;
	}
}

// Entries are immutable snapshots; weak keys release derived flags with their source.
const todoFlags = new WeakMap<MemoEntry, boolean>();
const linkFlags = new WeakMap<MemoEntry, boolean>();
function hasTodoEntry(memo: MemoEntry): boolean {
	let value = todoFlags.get(memo);
	if (value === undefined) { value = hasTodo(memo.content); todoFlags.set(memo, value); }
	return value;
}
function hasLinkEntry(memo: MemoEntry): boolean {
	let value = linkFlags.get(memo);
	if (value === undefined) { value = hasLink(memo.content); linkFlags.set(memo, value); }
	return value;
}

function hasTodo(content: string): boolean {
	return content.includes("[") && /^[-*+]\s+\[[ xX]\]/m.test(content);
}

function hasLink(content: string): boolean {
	return (content.includes("](") && /\[.*?\]\(.*?\)/.test(content))
		|| (content.includes("[[") && /\[\[.*?\]\]/.test(content))
		|| (content.includes("://") && /https?:\/\/\S+/i.test(content));
}

export const IMAGE_ATTACHMENT_EXTENSIONS: ReadonlySet<string> = new Set([
	"png", "jpg", "jpeg", "gif", "svg", "webp", "bmp", "ico", "avif",
]);
export const AUDIO_ATTACHMENT_EXTENSIONS: ReadonlySet<string> = new Set([
	"mp3", "wav", "ogg", "m4a", "flac", "aac", "opus",
]);
export const VIDEO_ATTACHMENT_EXTENSIONS: ReadonlySet<string> = new Set([
	"mp4", "webm", "mov", "mkv", "avi", "m4v",
]);

export type AttachmentMediaKind = "image" | "audio" | "video" | "file";

export function classifyAttachmentExtension(ext: string): AttachmentMediaKind {
	const lower = ext.toLowerCase();
	if (IMAGE_ATTACHMENT_EXTENSIONS.has(lower)) return "image";
	if (AUDIO_ATTACHMENT_EXTENSIONS.has(lower)) return "audio";
	if (VIDEO_ATTACHMENT_EXTENSIONS.has(lower)) return "video";
	return "file";
}

function extractTargetExtension(target: string): string {
	const clean = target.split(/[?#]/, 1)[0] ?? "";
	const dot = clean.lastIndexOf(".");
	return dot >= 0 ? clean.slice(dot + 1) : "";
}

function* attachmentTargets(content: string): Generator<string> {
	if (!content.includes("![")) return;
	const embeds = /!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]|!\[[^\]]*\]\((?:<([^>]+)>|([^)\s]+))(?:\s[^)]*)?\)/g;
	let match: RegExpExecArray | null;
	while ((match = embeds.exec(content)) !== null) {
		const target = (match[1] ?? match[2] ?? match[3] ?? "").trim();
		if (target) yield target;
	}
}

export function collectAttachmentEmbedTargets(content: string): string[] {
	return [...new Set(attachmentTargets(content))];
}

const enum Attachment { image = 1, audio = 2, video = 4, file = 8 }
const attachmentMasks = new WeakMap<MemoEntry, number>();

function attachmentMask(memo: MemoEntry): number {
	const cached = attachmentMasks.get(memo);
	if (cached !== undefined) return cached;
	let mask = 0;
	for (const target of attachmentTargets(memo.content)) {
		const kind = classifyAttachmentExtension(extractTargetExtension(target));
		if (kind === "image") mask |= Attachment.image;
		else if (kind === "audio") mask |= Attachment.audio;
		else if (kind === "video") mask |= Attachment.video;
		else mask |= Attachment.file;
	}
	attachmentMasks.set(memo, mask);
	return mask;
}

function compareMemos(left: MemoEntry, right: MemoEntry, sortOrder: MemosSortOrder): number {
	const pinnedCompare = Number(Boolean(right.pinnedAt)) - Number(Boolean(left.pinnedAt));
	if (pinnedCompare !== 0) {
		return pinnedCompare;
	}

	const sameDayKindCompare = left.dayKey && left.dayKey === right.dayKey && left.kind !== right.kind
		? (left.kind === "journal" ? -1 : right.kind === "journal" ? 1 : 0) : 0;

	switch (sortOrder) {
		case "created-asc":
			return sameDayKindCompare || left.createdAt - right.createdAt;
		case "updated-desc":
			return right.updatedAt - left.updatedAt || sameDayKindCompare || right.createdAt - left.createdAt;
		case "updated-asc":
			return left.updatedAt - right.updatedAt || sameDayKindCompare || left.createdAt - right.createdAt;
		case "created-desc":
		default:
			return sameDayKindCompare || right.createdAt - left.createdAt;
	}
}

export function buildMemoHeatmap(memos: MemoEntry[]) {
	const today = startOfDay(new Date());
	const weekCount = 12;
	const startDate = addDays(startOfWeek(today), -(weekCount - 1) * 7);
	const firstDay = formatLocalDayKey(startDate);
	const lastDay = formatLocalDayKey(addDays(startDate, weekCount * 7 - 1));
	const dayCounts = new Map<string, number>();
	const dayPreviews = new Map<string, HeatmapCellPreview[]>();
	let heatmapMax = 1;
	for (const memo of memos) {
		if (memo.archivedAt || memo.deletedAt) continue;
		const count = (dayCounts.get(memo.dayKey) ?? 0) + 1;
		dayCounts.set(memo.dayKey, count);
		heatmapMax = Math.max(heatmapMax, count);
		if (count > 5 || memo.dayKey < firstDay || memo.dayKey > lastDay) continue;
		let previews = dayPreviews.get(memo.dayKey);
		if (!previews) dayPreviews.set(memo.dayKey, previews = []);
		const rawText = memo.content.trim();
		const previewContent = memo.kind === "journal" && rawText.length > 280
			? `${rawText.slice(0, 280).trimEnd()}…`
			: rawText;
		previews.push({
			time: memo.createdLabel,
			content: previewContent,
			...(memo.kind === "journal" ? { isJournal: true } : {}),
		});
	}
	const heatmap: HeatmapWeek[] = [];
	const heatmapMonths: HeatmapMonthLabel[] = [];
	const seenMonths = new Set<string>();

	for (let weekIndex = 0; weekIndex < weekCount; weekIndex += 1) {
		const weekStart = addDays(startDate, weekIndex * 7);
		const cells: HeatmapCell[] = [];

		for (let dayIndex = 0; dayIndex < 7; dayIndex += 1) {
			const currentDate = addDays(weekStart, dayIndex);
			const dayKey = formatLocalDayKey(currentDate);
			const count = dayCounts.get(dayKey) ?? 0;

			cells.push({
				dayKey,
				count,
				level: count > 0 ? Math.max(1, Math.ceil((count / heatmapMax) * 4)) : 0,
				isToday: currentDate.getTime() === today.getTime(),
				previews: dayPreviews.get(dayKey) ?? [],
			});

			if (currentDate.getDate() === 1 || (weekIndex === 0 && dayIndex === 0)) {
				const monthKey = `${currentDate.getFullYear()}-${currentDate.getMonth()}`;
				if (!seenMonths.has(monthKey)) {
					seenMonths.add(monthKey);
					heatmapMonths.push({
						label: formatMonthLabel(currentDate),
						column: weekIndex + 1,
					});
				}
			}
		}

		heatmap.push({
			key: formatLocalDayKey(weekStart),
			cells,
		});
	}

	return { heatmap, heatmapMonths, totalDays: dayCounts.size };
}

function startOfDay(date: Date): Date {
	return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function startOfWeek(date: Date): Date {
	const day = date.getDay();
	const mondayOffset = day === 0 ? -6 : 1 - day;
	return addDays(startOfDay(date), mondayOffset);
}

function addDays(date: Date, days: number): Date {
	const nextDate = new Date(date);
	nextDate.setDate(nextDate.getDate() + days);
	return startOfDay(nextDate);
}

function formatLocalDayKey(date: Date): string {
	const year = date.getFullYear();
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

function formatMonthLabel(date: Date): string {
	return ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][date.getMonth()] ?? "";
}
