import { TFile } from "obsidian";
import type { MemoEntry } from "../../types";

const DATE_IN_FILE_NAME = /(\d{4})-(\d{2})-(\d{2})/;
const TAG_PATTERN = /(^|\s)#([\p{L}\p{N}_/-]+)/gu;
const TOP_LEVEL_LIST_ITEM_PATTERN = /^[-*+]\s+/m;
const STATUS_MARKER_PATTERN = /\[(deleted|archived|pinned)::(\d{14})\]/gi;

export function normalizeMemoBody(value: string): string {
	const body = value.replace(/\r\n/g, "\n");
	let start = 0;
	let end = body.length;
	while (start < end) {
		const newline = body.indexOf("\n", start);
		const lineEnd = newline < 0 ? end : newline;
		if (body.slice(start, lineEnd).trim()) break;
		start = lineEnd + 1;
	}
	while (end > start) {
		const lineStart = body.lastIndexOf("\n", end - 1) + 1;
		if (body.slice(lineStart, end).trim()) break;
		end = lineStart - 1;
	}
	return body.slice(start, end);
}

export type MemoStatusKey = "deleted" | "archived" | "pinned";

export interface MemoStatusState {
	deletedAt: string | null;
	archivedAt: string | null;
	pinnedAt: string | null;
}

export interface MemoBlockRange {
	raw: string;
	start: number;
	end: number;
	line: number;
}

export function parseDailyNoteToMemos(file: TFile, content: string, timestampFormat: string, readHeading?: string): MemoEntry[] {
	const { body } = splitFrontmatter(content);
	const normalizedBody = normalizeMemoBody(body);
	if (!normalizedBody) return [];
	const heading = readHeading?.trim();
	const sourceSection = heading ? (heading.startsWith("#") ? heading : "## " + heading) : undefined;
	const section = sourceSection ? findHeadingSection(normalizedBody, sourceSection) : null;
	if (sourceSection && !section) return [];
	const fileDayTimestamp = getFileDayTimestamp(file);
	const dayKey = formatDayKey(fileDayTimestamp);
	const bodyLineOffset = getBodyLineOffset(content);
	const memos: MemoEntry[] = [];
	for (const [sourceIndex, range] of getNormalizedMemoBlockRanges(section ? normalizedBody.slice(0, section.end) : normalizedBody).entries()) {
		if (section && range.start < section.headingEnd) continue;
		const block = parseMemoBlock(range.raw, timestampFormat);
		if (!block) continue;
		memos.push({
			id: file.path + "::" + memos.length,
			sourcePath: file.path, sourceSection, sourceBasename: file.basename, sourceIndex,
			sourceLine: bodyLineOffset + range.line,
			content: block.content, tags: extractTags(block.content),
			createdAt: createMemoTimestamp(fileDayTimestamp, block.timestampLabel), createdLabel: block.timestampLabel,
			updatedAt: file.stat.mtime, dayKey,
			deletedAt: block.deletedAt, archivedAt: block.archivedAt, pinnedAt: block.pinnedAt,
		});
	}
	return memos;
}

export function yearlyHeadingDay(heading: string): string | undefined {
	return /^## (\d{4}-\d{2}-\d{2})(?=\s|$)/.exec(heading)?.[1];
}

export function parseYearlyNoteToMemos(file: TFile, content: string, timestampFormat: string): MemoEntry[] {
	const body = normalizeMemoBody(splitFrontmatter(content).body);
	const lineOffset = getBodyLineOffset(content);
	const entries: MemoEntry[] = [];
	let day: { key: string; stamp: number; heading: string; start: number; firstLine: number } | undefined;
	const finish = (end: number) => {
		if (!day) return;
		for (const range of getNormalizedMemoBlockRanges(body.slice(day.start, end))) {
			const parsed = parseMemoBlock(range.raw, timestampFormat);
			if (!parsed) continue;
			const index = entries.length;
			entries.push({
				id: file.path + "::" + index, sourceIndex: index, sourcePath: file.path, sourceBasename: file.basename,
				sourceLine: lineOffset + day.firstLine + range.line, sourceSection: day.heading,
				content: parsed.content, tags: extractTags(parsed.content), dayKey: day.key,
				createdAt: createMemoTimestamp(day.stamp, parsed.timestampLabel), createdLabel: parsed.timestampLabel,
				updatedAt: file.stat.mtime, deletedAt: parsed.deletedAt, archivedAt: parsed.archivedAt, pinnedAt: parsed.pinnedAt,
			});
		}
	};
	for (const h of documentHeadings(body)) {
		if (h.level > 2) continue;
		finish(h.offset);
		const key = yearlyHeadingDay(h.name);
		day = key ? { key, stamp: new Date(key + "T00:00:00").getTime(), heading: h.name, start: h.after, firstLine: h.line + 1 } : undefined;
	}
	finish(body.length);
	return entries;
}

/** Offsets refer to the supplied body, including its original line endings. */
export function* documentHeadings(body: string, configured?: ReadonlySet<string>) {
	let index = -1;
	for (const { line, root, offset, after } of scanNoteLines(body)) {
		index++;
		if (!root || !line.startsWith("#")) continue;
		const level = /^(#{1,6})\s/.exec(line)?.[1]?.length;
		const name = line.trimEnd();
		if (!level && !configured?.has(name)) continue;
		yield {name, level: level ?? 0, offset, after, headingEnd: offset + line.length, line: index};
	}
}

/** Canonical Obsidian block-ID syntax shared across WikilinkCompletion and EntryStore. */
export const BLOCK_ID_TRAILING_RE = /\s\^([A-Za-z0-9_-]+)\s*$/;
export const BLOCK_ID_INLINE_RE = /\s\^([A-Za-z0-9_-]+)[ \t]*(?=\r?\n|$)/g;

export function getFrontmatterBodyOffset(content: string): number {
	if (!content.startsWith("---")) {
		return 0;
	}
	const frontmatterEnd = content.indexOf("\n---", 3);
	if (frontmatterEnd === -1) {
		return 0;
	}
	let bodyStart = frontmatterEnd + 4;
	while (bodyStart < content.length && (content[bodyStart] === " " || content[bodyStart] === "\t" || content[bodyStart] === "\r" || content[bodyStart] === "\n")) {
		bodyStart += 1;
	}
	return bodyStart;
}

export function splitFrontmatter(content: string): { frontmatter: string; body: string } {
	if (!content.startsWith("---")) {
		return { frontmatter: "", body: content };
	}

	const frontmatterEnd = content.indexOf("\n---", 3);
	if (frontmatterEnd === -1) {
		return { frontmatter: "", body: content };
	}

	const bodyStart = frontmatterEnd + 4;
	return {
		frontmatter: content.slice(0, bodyStart).trimEnd(),
		body: content.slice(bodyStart).replace(/^(?:[ \t]*\r?\n)+/, ""),
	};
}

/** Track root fences separately from code nested in a list item. */
function* scanNoteLines(body: string): Generator<{ line: string; offset: number; after: number; root: boolean; literal: boolean }> {
	let offset = 0;
	let inList = false;
	let fence: { char: string; length: number } | null = null;
	while (offset <= body.length) {
		const newline = body.indexOf("\n", offset);
		const end = newline < 0 ? body.length : newline;
		const line = body.slice(offset, newline >= 0 && body.charCodeAt(end - 1) === 13 ? end - 1 : end);
		const continuation = inList && (!line.trim() || /^\s/.test(line));
		if (!continuation) inList = false;
		const marker = !continuation ? line.match(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)\r?$/) : null;
		let literal = !!fence;
		if (fence) {
			if (marker && marker[1]![0] === fence.char && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = null;
		} else if (marker) {
			fence = { char: marker[1]![0]!, length: marker[1]!.length };
			literal = true;
		} else if (!continuation && TOP_LEVEL_LIST_ITEM_PATTERN.test(line)) inList = true;
		yield { line, offset, after: newline < 0 ? end : newline + 1, root: !continuation && !literal, literal };
		offset = end + 1;
	}
}

export function getMemoBlockRanges(content: string): MemoBlockRange[] {
	return getNormalizedMemoBlockRanges(normalizeMemoBody(splitFrontmatter(content).body));
}

export function getNormalizedMemoBlockRanges(normalizedBody: string): MemoBlockRange[] {
	if (!normalizedBody) {
		return [];
	}

	const ranges: MemoBlockRange[] = [];
	let lineNumber = 0;
	let start = -1;
	let end = 0;
	let firstLine = 0;
	const flush = (): void => {
		if (start < 0) return;
		ranges.push({ raw: normalizedBody.slice(start, end), start, end, line: firstLine });
		start = -1;
	};
	for (const { line, offset, root, literal } of scanNoteLines(normalizedBody)) {
		if (root && TOP_LEVEL_LIST_ITEM_PATTERN.test(line)) {
			flush();
			start = offset;
			end = offset + line.length;
			firstLine = lineNumber;
		} else if (start >= 0 && !literal && (!line || /^\s/.test(line))) {
			if (line.trim()) end = offset + line.length;
		} else {
			flush();
		}
		lineNumber++;
	}
	flush();
	return ranges;
}

export function parseMemoBlock(
	block: string,
	timestampFormat = "HH:mm",
): { timestampLabel: string; content: string } & MemoStatusState | null {
	const lines = trimEmptyLines(block.replace(/\r\n/g, "\n").split("\n"));
	const firstLine = lines[0] ?? "";
	const markerMatch = firstLine.match(/^[-*+]\s+(.*)$/);
	if (!markerMatch) {
		return null;
	}

	const markerContent = markerMatch[1];
	if (!markerContent) {
		return null;
	}

	const unknownTime = markerContent.trimStart().match(/^--:--(?:[ \t]+(?<content>.*))?$/);
	const timestampMatch = unknownTime ?? markerContent.trimStart().match(createTimestampPattern(timestampFormat));
	if (!timestampMatch) {
		return null;
	}

	const timestampLabel = unknownTime ? "--:--" : extractTimestampLabel(timestampMatch.groups, timestampFormat);
	if (!timestampLabel) {
		return null;
	}
	const firstLineContent = timestampMatch.groups?.content ?? "";
	lines[0] = firstLineContent;
	for (let index = 1; index < lines.length; index++) {
		const line = lines[index]!;
		lines[index] = line.trim() ? line.replace(/^(?: {2}|\t)/, "") : "";
	}
	const cleaned = trimEmptyLines(lines).join("\n");
	const parsedContent = stripMemoStatusMarkers(cleaned);
	if (!parsedContent.content) {
		return null;
	}

	return {
		timestampLabel,
		content: parsedContent.content,
		deletedAt: parsedContent.deletedAt,
		archivedAt: parsedContent.archivedAt,
		pinnedAt: parsedContent.pinnedAt,
	};
}

export function serializeMemoBlock(
	content: string,
	timestampLabel: string,
	status: Partial<MemoStatusState> = {},
): string {
	const normalizedContent = buildMemoContentWithStatus(content, status);
	return `- ${timestampLabel}\n  ${normalizedContent.replace(/\n/g, "\n  ")}`;
}

export function buildMemoContentWithStatus(
	content: string,
	status: Partial<MemoStatusState> = {},
): string {
	const normalizedContent = normalizeMemoBody(content);
	const markers = buildStatusMarkers(status);
	if (!markers.length) return normalizedContent;
	return normalizedContent ? normalizedContent + "\n" + markers.join("\n") : markers.join("\n");
}

export function setMemoStatusValue(
	status: MemoStatusState,
	key: MemoStatusKey,
	value: string | null,
): MemoStatusState {
	// 归档与删除状态互斥:开启其中一个时清除另一个
	if (key === "deleted") {
		return {
			deletedAt: value,
			archivedAt: value ? null : status.archivedAt,
			pinnedAt: status.pinnedAt,
		};
	}

	if (key === "archived") {
		return {
			deletedAt: value ? null : status.deletedAt,
			archivedAt: value,
			pinnedAt: status.pinnedAt,
		};
	}

	return {
		deletedAt: status.deletedAt,
		archivedAt: status.archivedAt,
		pinnedAt: value,
	};
}

export function createMemoStatusTimestamp(date: Date = new Date()): string {
	const year = String(date.getFullYear()).padStart(4, "0");
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	const hours = String(date.getHours()).padStart(2, "0");
	const minutes = String(date.getMinutes()).padStart(2, "0");
	const seconds = String(date.getSeconds()).padStart(2, "0");
	return `${year}${month}${day}${hours}${minutes}${seconds}`;
}

export function extractTags(content: string): string[] {
	if (!content.includes("#")) return [];
	const tags = new Set<string>();
	const scan = (text: string): void => {
		for (const match of text.matchAll(TAG_PATTERN)) {
			const tag = match[2];
			if (tag && !/^\d+$/.test(tag)) {
				tags.add(`#${tag}`);
			}
		}
	};
	// Fast path: no code fence markers anywhere in content.
	if (!content.includes("```") && !content.includes("~~~")) {
		scan(content);
		return [...tags];
	}
	let fence: { char: string; length: number } | null = null;
	for (const line of content.split("\n")) {
		const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
		if (fence) {
			if (marker && marker[1]![0] === fence.char && marker[1]!.length >= fence.length && !marker[2]!.trim()) {
				fence = null;
			}
			continue;
		}
		if (marker) {
			fence = { char: marker[1]![0]!, length: marker[1]!.length };
			continue;
		}
		if (line.includes("#")) scan(line);
	}

	return [...tags];
}

function stripMemoStatusMarkers(content: string): { content: string } & MemoStatusState {
	const status: MemoStatusState = {
		deletedAt: null,
		archivedAt: null,
		pinnedAt: null,
	};
	// The caller already trimmed outer blank lines. Most entries have no status metadata.
	if (!STATUS_MARKER_PATTERN.test(content)) return { content, ...status };
	STATUS_MARKER_PATTERN.lastIndex = 0;
	let fence: string | null = null;
	let changed = false;
	const strip = (part: string): string => part.replace(STATUS_MARKER_PATTERN, (_, key: string, value: string) => {
		changed = true;
		status[`${key.toLowerCase()}At` as keyof MemoStatusState] = value;
		return "";
	});
	const lines = content.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
		if (fence) {
			if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = null;
			continue;
		}
		if (marker) { fence = marker[1]!; continue; }
		if (!line.includes("::")) continue;
		lines[i] = line.includes("`") ? line.split(/(`+[^`]*`+)/).map((part, n) => n % 2 ? part : strip(part)).join("") : strip(line);
	}

	// 归档与删除状态互斥:旧数据两者同时存在时保留删除状态
	if (status.deletedAt && status.archivedAt) {
		status.archivedAt = null;
	}

	return {
		content: changed ? trimEmptyLines(lines).join("\n") : content,
		deletedAt: status.deletedAt,
		archivedAt: status.archivedAt,
		pinnedAt: status.pinnedAt,
	};
}

function buildStatusMarkers(status: Partial<MemoStatusState>): string[] {
	const markers: string[] = [];
	if (status.pinnedAt) {
		markers.push(`[pinned::${status.pinnedAt}]`);
	}
	// 归档与删除状态互斥:两者同时存在时只保留删除标记
	if (status.deletedAt) {
		markers.push(`[deleted::${status.deletedAt}]`);
	} else if (status.archivedAt) {
		markers.push(`[archived::${status.archivedAt}]`);
	}
	return markers;
}

function getFileDayTimestamp(file: TFile): number {
	const dateMatch = file.basename.match(DATE_IN_FILE_NAME);
	if (dateMatch) {
		const [, year, month, day] = dateMatch;
		return new Date(`${year}-${month}-${day}T00:00:00`).getTime();
	}

	return file.stat.mtime;
}

function createMemoTimestamp(dayTimestamp: number, timestampLabel: string): number {
	const timeParts = timestampLabel.match(/(\d{1,2})/g)?.map((value) => Number(value)) ?? [];
	const hours = timeParts[0];
	const minutes = timeParts[1] ?? 0;
	const seconds = timeParts[2] ?? 0;
	if (hours === undefined) {
		return dayTimestamp;
	}

	const memoDate = new Date(dayTimestamp);
	memoDate.setHours(hours, minutes, seconds, 0);
	return memoDate.getTime();
}

function formatDayKey(timestamp: number): string {
	const date = new Date(timestamp);
	const year = date.getFullYear();
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

export function getBodyLineOffset(content: string): number {
	const normalizedContent = content.replace(/\r\n/g, "\n");
	let bodyStart = 0;

	if (normalizedContent.startsWith("---")) {
		const frontmatterEnd = normalizedContent.indexOf("\n---", 3);
		if (frontmatterEnd !== -1) {
			bodyStart = frontmatterEnd + 4;
		}
	}

	const bodyWithLeadingWhitespace = normalizedContent.slice(bodyStart);
	const trimmedBody = bodyWithLeadingWhitespace.trimStart();
	const removedPrefixLength = bodyWithLeadingWhitespace.length - trimmedBody.length;
	return countNewlines(normalizedContent.slice(0, bodyStart + removedPrefixLength));
}

// A vault typically uses one format. Bound reuse to the most recently requested pattern.
let lastTimeFormat: string | undefined;
let lastTimePattern: RegExp;

function createTimestampPattern(timestampFormat: string): RegExp {
	const normalizedFormat = timestampFormat || "HH:mm";
	if (lastTimeFormat === normalizedFormat) return lastTimePattern;
	const escaped = normalizedFormat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const pattern = escaped
		.replace(/HH/g, "(?<HH>\\d{1,2})")
		.replace(/mm/g, "(?<mm>\\d{2})")
		.replace(/ss/g, "(?<ss>\\d{2})");
	lastTimePattern = new RegExp(`^${pattern}(?:\\s+(?<content>.*))?$`);
	lastTimeFormat = normalizedFormat;
	return lastTimePattern;
}

function extractTimestampLabel(
	groups: Record<string, string> | undefined,
	timestampFormat: string,
): string | null {
	if (!groups) {
		return null;
	}

	const hours = groups.HH;
	const minutes = groups.mm;
	const seconds = groups.ss;
	if (!hours || !minutes) {
		return null;
	}

	return timestampFormat
		.replace(/HH/g, hours.padStart(2, "0"))
		.replace(/mm/g, minutes.padStart(2, "0"))
		.replace(/ss/g, (seconds ?? "00").padStart(2, "0"));
}

function trimEmptyLines(lines: string[]): string[] {
	let start = 0;
	let end = lines.length;

	while (start < end) {
		const currentLine = lines[start];
		if (currentLine === undefined || currentLine.trim()) {
			break;
		}

		start += 1;
	}

	while (end > start) {
		const currentLine = lines[end - 1];
		if (currentLine === undefined || currentLine.trim()) {
			break;
		}

		end -= 1;
	}

	return start === 0 && end === lines.length ? lines : lines.slice(start, end);
}

function countNewlines(value: string): number {
	if (!value) {
		return 0;
	}

	return value.split("\n").length - 1;
}

type Section = { headingEnd: number; end: number };

export function findHeadingSection(body: string, heading: string): Section | null {
	const key = heading.startsWith("#") ? heading : "## " + heading;
	let section: Section | null = null;
	let level = 0;
	for (const h of documentHeadings(body, new Set([key]))) {
		if (section && h.level && h.level <= level) {
			section.end = h.offset;
			break;
		}
		if (!section && h.name === key) {
			section = { headingEnd: h.headingEnd, end: body.length };
			level = h.level || 2;
		}
	}
	return section;
}

/** Keep every matching section in document order. Yearly files may repeat a date heading. */
export function findSelectedSections(body: string, headings: Set<string>): Map<string, Section[]> {
	const matches = new Map<string, Section[]>();
	const open: Array<{level: number; section: Section}> = [];
	if (!headings.size) return matches;
	for (const h of documentHeadings(body, headings)) {
		if (h.level) {
			for (let i = open.length - 1; i >= 0; i--) {
				if (open[i]!.level < h.level) continue;
				open[i]!.section.end = h.offset;
				open.splice(i, 1);
			}
		}
		if (!headings.has(h.name)) continue;
		const section = {headingEnd: h.headingEnd, end: body.length};
		const sections = matches.get(h.name);
		if (sections) sections.push(section);
		else matches.set(h.name, [section]);
		open.push({level: h.level || 2, section});
	}
	return matches;
}
