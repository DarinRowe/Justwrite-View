import { TFile } from "obsidian";
import type { MemoEntry } from "../../types";
import { normalizeFolderPath } from "../../utils/path";
import {
	documentHeadings,
	extractTags,
	getBodyLineOffset,
	normalizeMemoBody,
	splitFrontmatter,
} from "./parser";

const DEFAULT_DATE_FORMAT = "YYYY-MM-DD";
const ISO_DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

// Bound compiled date-format regex reuse to the most recently requested format.
let lastDateFormat: string | undefined;
let lastDatePattern: RegExp | null = null;
let lastDateFormatHasSlash = false;

export function isJournalEntry(entry: Pick<MemoEntry, "kind">): boolean {
	return entry.kind === "journal";
}

const normalizeFolder = normalizeFolderPath;

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
	if (month < 1 || month > 12 || day < 1) return false;
	const maxDay = month === 2 && ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0)
		? 29
		: DAYS_IN_MONTH[month]!;
	return day <= maxDay;
}

function compileDateFormatPattern(format: string): { pattern: RegExp | null; hasSlash: boolean } {
	const normalized = (format || DEFAULT_DATE_FORMAT).trim() || DEFAULT_DATE_FORMAT;
	if (lastDateFormat === normalized) {
		return { pattern: lastDatePattern, hasSlash: lastDateFormatHasSlash };
	}

	const hasSlash = normalized.includes("/");
	let seenYear = false;
	let seenYYYY = false;
	let seenMonth = false;
	let seenMM = false;
	let seenDay = false;
	let seenDD = false;
	// Replace Moment date tokens in a single pass; literal text is escaped.
	const tokenPattern = /\[([^\]]*)\]|YYYY|YY|MM|M|DD|D|dddd|ddd|dd/g;
	let regexText = "^";
	let cursor = 0;
	let match: RegExpExecArray | null;
	while ((match = tokenPattern.exec(normalized)) !== null) {
		if (match.index > cursor) {
			regexText += escapeRegExp(normalized.slice(cursor, match.index));
		}
		const token = match[0];
		if (match[1] !== undefined) {
			regexText += escapeRegExp(match[1]);
		} else if (token === "YYYY") {
			regexText += seenYYYY ? "\\k<YYYY>" : seenYear ? "\\d{4}" : "(?<YYYY>\\d{4})";
			if (!seenYear) seenYYYY = true;
			seenYear = true;
		} else if (token === "YY") {
			regexText += seenYear ? "\\d{2}" : "(?<YY>\\d{2})";
			seenYear = true;
		} else if (token === "MM") {
			regexText += seenMM ? "\\k<MM>" : seenMonth ? "\\d{2}" : "(?<MM>\\d{2})";
			if (!seenMonth) seenMM = true;
			seenMonth = true;
		} else if (token === "M") {
			regexText += seenMonth ? "\\d{1,2}" : "(?<MM>\\d{1,2})";
			seenMonth = true;
		} else if (token === "DD") {
			regexText += seenDD ? "\\k<DD>" : seenDay ? "\\d{2}" : "(?<DD>\\d{2})";
			if (!seenDay) seenDD = true;
			seenDay = true;
		} else if (token === "D") {
			regexText += seenDay ? "\\d{1,2}" : "(?<DD>\\d{1,2})";
			seenDay = true;
		} else {
			// Weekday tokens (ddd / dddd / dd)
			regexText += "[^/]+";
		}
		cursor = match.index + token.length;
	}
	if (cursor < normalized.length) {
		regexText += escapeRegExp(normalized.slice(cursor));
	}
	regexText += "$";

	lastDateFormat = normalized;
	lastDateFormatHasSlash = hasSlash;
	lastDatePattern = seenYear && seenMonth && seenDay ? new RegExp(regexText) : null;
	return { pattern: lastDatePattern, hasSlash };
}

/**
 * Extract canonical YYYY-MM-DD from a vault file path under dailyNotesFolder.
 * Rejects non-date files such as _justwrite_config.md, templates, or yearly 2026.md files.
 */
export function extractJournalDayKeyFromPath(
	path: string,
	dailyNotesFolder: string,
	dateFormat = DEFAULT_DATE_FORMAT,
): string | null {
	if (!path.endsWith(".md")) return null;
	const folder = normalizeFolder(dailyNotesFolder);
	let relative: string;
	if (folder) {
		const prefix = `${folder}/`;
		if (!path.startsWith(prefix)) return null;
		relative = path.slice(prefix.length, -3);
	} else {
		relative = path.slice(0, -3);
	}

	const normalizedFormat = (dateFormat || DEFAULT_DATE_FORMAT).trim() || DEFAULT_DATE_FORMAT;
	// Fast path for the default YYYY-MM-DD format (no subfolder tokens).
	if (normalizedFormat === DEFAULT_DATE_FORMAT) {
		const slash = relative.lastIndexOf("/");
		const basename = slash >= 0 ? relative.slice(slash + 1) : relative;
		const fast = ISO_DATE_ONLY.exec(basename);
		if (!fast) return null;
		const year = Number(fast[1]);
		const month = Number(fast[2]);
		const day = Number(fast[3]);
		return isValidCalendarDate(year, month, day) ? basename : null;
	}

	const { pattern, hasSlash } = compileDateFormatPattern(normalizedFormat);
	if (!pattern) return null;
	const target = hasSlash ? relative : relative.slice(relative.lastIndexOf("/") + 1);
	const matched = pattern.exec(target);
	const groups = matched?.groups;
	if (!groups) return null;

	const rawYear = groups.YYYY ?? (groups.YY ? `20${groups.YY}` : undefined);
	const rawMonth = groups.MM;
	const rawDay = groups.DD;
	if (!rawYear || !rawMonth || !rawDay) return null;

	const year = Number(rawYear);
	const month = Number(rawMonth);
	const day = Number(rawDay);
	if (!isValidCalendarDate(year, month, day)) return null;

	return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function isJournalStorePath(
	path: string,
	dailyNotesFolder: string,
	dateFormat = DEFAULT_DATE_FORMAT,
): boolean {
	return extractJournalDayKeyFromPath(path, dailyNotesFolder, dateFormat) !== null;
}

function findExcludedHeadingRanges(
	body: string,
	excludedHeading?: string,
): Array<{ start: number; end: number; level: number }> {
	const rawHeading = excludedHeading?.trim();
	if (!rawHeading || !body) return [];
	const key = rawHeading.startsWith("#") ? rawHeading : `## ${rawHeading}`;
	if (!body.includes(key)) return [];
	const removals: Array<{ start: number; end: number; level: number }> = [];
	let active: { start: number; level: number } | null = null;

	for (const h of documentHeadings(body, new Set([key]))) {
		if (active && h.level && h.level <= active.level) {
			removals.push({ start: active.start, end: h.offset, level: active.level });
			active = null;
		}
		if (!active && h.name === key) {
			active = { start: h.offset, level: h.level || 2 };
		}
	}
	if (active) {
		removals.push({ start: active.start, end: body.length, level: active.level });
	}
	return removals;
}

function getUnclosedFenceClosing(body: string): string | null {
	let fence: { char: string; length: number } | null = null;
	for (const line of body.split("\n")) {
		const marker = line.match(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/);
		if (fence) {
			if (marker && marker[1]![0] === fence.char && marker[1]!.length >= fence.length && !marker[2]!.trim()) {
				fence = null;
			}
		} else if (marker) {
			fence = { char: marker[1]![0]!, length: marker[1]!.length };
		}
	}
	return fence ? fence.char.repeat(fence.length) : null;
}

function stripRanges(body: string, removals: ReadonlyArray<{ start: number; end: number }>): string {
	if (!removals.length) return body;
	const parts: string[] = [];
	let cursor = 0;
	for (const range of removals) {
		if (range.start > cursor) {
			parts.push(body.slice(cursor, range.start).trimEnd());
		}
		cursor = range.end;
	}
	if (cursor < body.length) {
		parts.push(body.slice(cursor).trimStart());
	}
	return normalizeMemoBody(parts.filter(Boolean).join("\n\n"));
}

/**
 * Remove every heading section matching excludedHeading (e.g. "## Memos") when Memos and Journal
 * share the same folder. Respects fenced code blocks via documentHeadings.
 */
export function stripExcludedHeadingSection(body: string, excludedHeading?: string): string {
	const removals = findExcludedHeadingRanges(body, excludedHeading);
	return stripRanges(body, removals);
}

/**
 * Losslessly replace the journal body in a daily note while preserving YAML frontmatter,
 * original EOL/trailing-newline style, and any excluded heading sections (e.g. "## Memos").
 * Returns null if the live journal body no longer matches expectedBody (optimistic conflict guard)
 * or if nextBody normalizes to empty.
 */
export function replaceJournalBody(
	raw: string,
	expectedBody: string,
	nextBody: string,
	excludedHeading?: string,
): string | null {
	const normalizedNext = normalizeMemoBody(nextBody);
	if (!normalizedNext) return null;

	const { body } = splitFrontmatter(raw);
	const prefix = raw.slice(0, raw.length - body.length);
	const normalizedBody = normalizeMemoBody(body);
	const excludedRanges = findExcludedHeadingRanges(normalizedBody, excludedHeading);
	const currentJournalBody = excludedRanges.length
		? stripRanges(normalizedBody, excludedRanges)
		: normalizedBody;

	if (currentJournalBody !== normalizeMemoBody(expectedBody)) {
		return null;
	}
	if (normalizedNext === currentJournalBody) {
		return raw;
	}

	let combinedBody = normalizedNext;
	if (excludedRanges.length) {
		const excludedBlocks = excludedRanges
			.map((range) => normalizedBody.slice(range.start, range.end).trimEnd())
			.filter(Boolean);
		if (excludedBlocks.length) {
			const firstExcluded = excludedRanges[0]!;
			const excludedAtTop = normalizedBody.slice(0, firstExcluded.start).trim() === "";
			const nextLeadingLevel = /^(#{1,6})\s/.exec(normalizedNext)?.[1]?.length ?? 0;
			const safeAtTop = excludedAtTop && nextLeadingLevel > 0 && nextLeadingLevel <= firstExcluded.level;
			if (safeAtTop) {
				combinedBody = `${excludedBlocks.join("\n\n")}\n\n${normalizedNext}`;
			} else {
				const closingFence = getUnclosedFenceClosing(normalizedNext);
				const safeNext = closingFence ? `${normalizedNext}\n${closingFence}` : normalizedNext;
				combinedBody = `${safeNext}\n\n${excludedBlocks.join("\n\n")}`;
			}
		}
	}

	const eol = raw.includes("\r\n") ? "\r\n" : "\n";
	const hasTrailingNewline = /\r?\n$/.test(raw);
	return prefix + combinedBody.replace(/\r?\n/g, eol) + (hasTrailingNewline ? eol : "");
}

/** Parse one daily journal Markdown file into a single day card. */
export function parseDailyNoteToJournal(
	file: TFile,
	content: string,
	dayKey: string,
	excludedHeading?: string,
): MemoEntry | null {
	const { body } = splitFrontmatter(content);
	let normalizedBody = normalizeMemoBody(body);
	if (!normalizedBody) return null;
	if (excludedHeading?.trim()) {
		normalizedBody = stripExcludedHeadingSection(normalizedBody, excludedHeading);
		if (!normalizedBody) return null;
	}

	const createdAt = new Date(`${dayKey}T00:00:00`).getTime();
	return {
		kind: "journal",
		id: `journal::${file.path}`,
		content: normalizedBody,
		sourcePath: file.path,
		sourceBasename: file.basename,
		sourceIndex: 0,
		sourceLine: getBodyLineOffset(content),
		tags: extractTags(normalizedBody),
		createdAt: Number.isNaN(createdAt) ? file.stat.mtime : createdAt,
		createdLabel: "",
		updatedAt: file.stat.mtime,
		dayKey,
		deletedAt: null,
		archivedAt: null,
		pinnedAt: null,
	};
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
