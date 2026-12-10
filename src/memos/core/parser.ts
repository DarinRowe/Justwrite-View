import { TFile } from "obsidian";
import type { MemoEntry } from "../../types";

const DATE_IN_FILE_NAME = /(\d{4})-(\d{2})-(\d{2})/;
const TAG_PATTERN = /(^|\s)#([\p{L}\p{N}_/-]+)/gu;
const TOP_LEVEL_LIST_ITEM_PATTERN = /^[-*+]\s+/m;
const STATUS_MARKER_PATTERN = /\[(deleted|archived|pinned)::(\d{14})\]/gi;

export function normalizeMemoBody(value: string): string {
	return trimEmptyLines(value.replace(/\r\n/g, "\n").split("\n")).join("\n");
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
	const section = readHeading?.trim() ? findHeadingSection(normalizedBody, readHeading.trim()) : null;
	if (readHeading?.trim() && !section) return [];

	const fileDayTimestamp = getFileDayTimestamp(file);
	const dayKey = formatDayKey(fileDayTimestamp);
	const bodyLineOffset = getBodyLineOffset(content);
	const blocks = getMemoBlockRanges(content)
		.map((block, sourceIndex) => {
			if (section && (block.start < section.headingEnd || block.start >= section.end)) return null;
			const parsedBlock = parseMemoBlock(block.raw, timestampFormat);
			if (!parsedBlock) {
				return null;
			}

			const createdAt = createMemoTimestamp(fileDayTimestamp, parsedBlock.timestampLabel);
			return {
				sourceIndex,
				sourceLine: bodyLineOffset + block.line,
				content: parsedBlock.content,
				timestampLabel: parsedBlock.timestampLabel,
				createdAt,
				deletedAt: parsedBlock.deletedAt,
				archivedAt: parsedBlock.archivedAt,
				pinnedAt: parsedBlock.pinnedAt,
			};
		})
		.filter(
			(
				block,
			): block is {
				sourceIndex: number;
				sourceLine: number;
				content: string;
				timestampLabel: string;
				createdAt: number;
				deletedAt: string | null;
				archivedAt: string | null;
				pinnedAt: string | null;
			} => Boolean(block),
		);

	return blocks.map((block, index) => ({
		id: `${file.path}::${index}`,
		content: block.content,
		sourcePath: file.path,
		sourceSection: readHeading?.trim() ? (readHeading.trim().startsWith("#") ? readHeading.trim() : `## ${readHeading.trim()}`) : undefined,
		sourceBasename: file.basename,
		sourceIndex: block.sourceIndex,
		sourceLine: block.sourceLine,
		tags: extractTags(block.content),
		createdAt: block.createdAt,
		createdLabel: block.timestampLabel,
		updatedAt: file.stat.mtime,
		dayKey,
		deletedAt: block.deletedAt,
		archivedAt: block.archivedAt,
		pinnedAt: block.pinnedAt,
	}));
}

const YEARLY_DAY_HEADING = /^## (\d{4})-(\d{2})-(\d{2})/;

export function parseYearlyNoteToMemos(file: TFile, content: string, timestampFormat: string): MemoEntry[] {
	const { body } = splitFrontmatter(content);
	const normalizedBody = normalizeMemoBody(body);
	if (!normalizedBody) {
		return [];
	}

	const sections: Array<{ dayKey: string; dayTimestamp: number; text: string; startLine: number; heading: string }> = [];
	const lines = normalizedBody.split("\n");
	let currentDayKey = "";
	let currentHeading = "";
	let currentDayTimestamp = 0;
	let currentStartLine = 0;
	let currentLines: string[] = [];

	const flushSection = (endLine: number): void => {
		if (currentDayKey && currentLines.length) {
			sections.push({
				dayKey: currentDayKey,
				heading: currentHeading,
				dayTimestamp: currentDayTimestamp,
				text: currentLines.join("\n"),
				startLine: currentStartLine,
			});
		}
		currentStartLine = endLine + 1;
		currentLines = [];
	};

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? "";
		const headingMatch = line.match(YEARLY_DAY_HEADING);
		if (headingMatch) {
			flushSection(i);
			const [, year, month, day] = headingMatch;
			currentDayKey = `${year}-${month}-${day}`;
			currentHeading = line.trimEnd();
			currentDayTimestamp = new Date(`${year}-${month}-${day}T00:00:00`).getTime();
		} else {
			currentLines.push(line);
		}
	}
	flushSection(lines.length);

	const bodyLineOffset = getBodyLineOffset(content);
	let globalSourceIndex = 0;
	const allMemos: MemoEntry[] = [];

	for (const section of sections) {
		const leadingBlanks = countLeadingBlankLines(section.text);
		const ranges = getMemoBlockRanges(section.text);
		for (const block of ranges) {
			const parsedBlock = parseMemoBlock(block.raw, timestampFormat);
			if (!parsedBlock) {
				continue;
			}
			const createdAt = createMemoTimestamp(section.dayTimestamp, parsedBlock.timestampLabel);
			allMemos.push({
				id: `${file.path}::${globalSourceIndex}`,
				content: parsedBlock.content,
				sourcePath: file.path,
				sourceSection: section.heading,
				sourceBasename: file.basename,
				sourceIndex: globalSourceIndex,
				sourceLine: bodyLineOffset + section.startLine + leadingBlanks + block.line,
				tags: extractTags(parsedBlock.content),
				createdAt,
				createdLabel: parsedBlock.timestampLabel,
				updatedAt: file.stat.mtime,
				dayKey: section.dayKey,
				deletedAt: parsedBlock.deletedAt,
				archivedAt: parsedBlock.archivedAt,
				pinnedAt: parsedBlock.pinnedAt,
			});
			globalSourceIndex++;
		}
	}

	return allMemos;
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
function* scanNoteLines(body: string): Generator<{ line: string; offset: number; root: boolean; literal: boolean }> {
	let offset = 0;
	let inList = false;
	let fence: { char: string; length: number } | null = null;
	for (const line of body.split("\n")) {
		const continuation = inList && (!line.trim() || /^\s/.test(line));
		if (!continuation) inList = false;
		const marker = !continuation ? line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/) : null;
		let literal = !!fence;
		if (fence) {
			if (marker && marker[1]![0] === fence.char && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = null;
		} else if (marker) {
			fence = { char: marker[1]![0]!, length: marker[1]!.length };
			literal = true;
		} else if (!continuation && TOP_LEVEL_LIST_ITEM_PATTERN.test(line)) inList = true;
		yield { line, offset, root: !continuation && !literal, literal };
		offset += line.length + 1;
	}
}

export function getMemoBlockRanges(content: string): MemoBlockRange[] {
	const normalizedBody = normalizeMemoBody(splitFrontmatter(content).body);
	if (!normalizedBody) {
		return [];
	}

	const ranges: MemoBlockRange[] = [];
	let offset = 0;
	let lineNumber = 0;
	let currentStart = -1;
	let currentLine = 0;
	let currentLines: string[] = [];

	const flush = (): void => {
		if (currentStart === -1 || !currentLines.length) {
			currentStart = -1;
			currentLines = [];
			return;
		}

		while (currentLines.length) {
			const lastLine = currentLines.at(-1);
			if (lastLine === undefined || lastLine.trim()) {
				break;
			}

			currentLines.pop();
		}

		if (!currentLines.length) {
			currentStart = -1;
			currentLines = [];
			return;
		}

		const raw = currentLines.join("\n");
		ranges.push({
			raw,
			start: currentStart,
			end: currentStart + raw.length,
			line: currentLine,
		});
		currentStart = -1;
		currentLines = [];
	};

	for (const { line, root, literal } of scanNoteLines(normalizedBody)) {
		const isTopLevelListItem = root && TOP_LEVEL_LIST_ITEM_PATTERN.test(line);
		const isContinuationLine = !literal && currentStart !== -1 && (!line.trim() || /^\s+/.test(line));

		if (isTopLevelListItem) {
			flush();
			currentStart = offset;
			currentLine = lineNumber;
			currentLines = [line];
		} else if (isContinuationLine) {
			currentLines.push(line);
		} else {
			flush();
		}

		offset += line.length + 1;
		lineNumber += 1;
	}

	flush();
	return ranges;
}

export function parseMemoBlock(
	block: string,
	timestampFormat = "HH:mm",
): { timestampLabel: string; content: string } & MemoStatusState | null {
	const trimmed = trimEmptyLines(block.replace(/\r\n/g, "\n").split("\n")).join("\n");
	if (!trimmed) {
		return null;
	}

	const [firstLine = "", ...restLines] = trimmed.split("\n");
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
	const contentLines = [
		firstLineContent,
		...restLines.map((line) => {
			if (!line.trim()) {
				return "";
			}

			return line.replace(/^(?: {2}|\t)/, "");
		}),
	];
	const cleaned = trimEmptyLines(contentLines).join("\n");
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
	const indentedContent = normalizedContent
		.split("\n")
		.map((line) => `  ${line}`)
		.join("\n");

	return `- ${timestampLabel}\n${indentedContent}`;
}

export function buildMemoContentWithStatus(
	content: string,
	status: Partial<MemoStatusState> = {},
): string {
	const normalizedContent = trimEmptyLines(content.replace(/\r\n/g, "\n").split("\n")).join("\n");
	const markers = buildStatusMarkers(status);
	return [normalizedContent, ...markers].filter(Boolean).join("\n");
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

function extractTags(content: string): string[] {
	const tags = new Set<string>();
	for (const match of content.matchAll(TAG_PATTERN)) {
		const tag = match[2];
		if (tag) {
			tags.add(`#${tag}`);
		}
	}

	return [...tags];
}

function stripMemoStatusMarkers(content: string): { content: string } & MemoStatusState {
	const status: MemoStatusState = {
		deletedAt: null,
		archivedAt: null,
		pinnedAt: null,
	};
	let fence: string | null = null;
	const contentWithoutMarkers = content.split("\n").map(line => {
		const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
		if (fence) {
			if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = null;
			return line;
		}
		if (marker) { fence = marker[1]!; return line; }
		return line.split(/(`+[^`]*`+)/).map((part, index) => index % 2 ? part : part.replace(STATUS_MARKER_PATTERN, (_, rawKey: string, rawValue: string) => {
			status[`${rawKey.toLowerCase()}At` as keyof MemoStatusState] = rawValue;
			return "";
		})).join("");
	}).join("\n");

	// 归档与删除状态互斥:旧数据两者同时存在时保留删除状态
	if (status.deletedAt && status.archivedAt) {
		status.archivedAt = null;
	}

	return {
		content: trimEmptyLines(contentWithoutMarkers.split("\n")).join("\n"),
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

function getBodyLineOffset(content: string): number {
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

function createTimestampPattern(timestampFormat: string): RegExp {
	const normalizedFormat = timestampFormat || "HH:mm";
	const escaped = normalizedFormat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const pattern = escaped
		.replace(/HH/g, "(?<HH>\\d{1,2})")
		.replace(/mm/g, "(?<mm>\\d{2})")
		.replace(/ss/g, "(?<ss>\\d{2})");
	return new RegExp(`^${pattern}(?:\\s+(?<content>.*))?$`);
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

	return lines.slice(start, end);
}

function countNewlines(value: string): number {
	if (!value) {
		return 0;
	}

	return value.split("\n").length - 1;
}

function countLeadingBlankLines(text: string): number {
	const lines = text.split("\n");
	let count = 0;
	for (const line of lines) {
		if (line.trim() === "") {
			count++;
		} else {
			break;
		}
	}
	return count;
}

/** Exact, top-level section bounds in normalized body coordinates. */
export function findHeadingSection(body: string, heading: string): { headingEnd: number; end: number } | null {
	const headingLine = heading.startsWith("#") ? heading : `## ${heading}`;
	const level = headingLine.match(/^(#{1,6})\s/)?.[1]?.length ?? 2;
	let headingEnd: number | null = null;
	for (const {line, offset, root} of scanNoteLines(body)) {
		if (!root) continue;
		if (headingEnd === null) {
			if (line.trimEnd() === headingLine) headingEnd = offset + line.length;
		} else {
			const next = line.match(/^(#{1,6})\s/);
			if (next && next[1]!.length <= level) return { headingEnd, end: offset };
		}
	}
	return headingEnd === null ? null : { headingEnd, end: body.length };
}
