import {
	createMemoStatusTimestamp,
	findSelectedSections,
	getNormalizedMemoBlockRanges,
	normalizeMemoBody,
	parseMemoBlock,
	type MemoStatusKey,
	type MemoStatusState,
	setMemoStatusValue,
	splitFrontmatter,
} from "./parser";
import type { MemoEntry } from "../../types";

export type MemoTransform = (
	parsed: NonNullable<ReturnType<typeof parseMemoBlock>>,
	range: { start: number; end: number },
) => string | null;

type Sections = ReturnType<typeof findSelectedSections>;

function inSourceSection(memo: MemoEntry, sections: Sections, offset: number): boolean {
	if (!memo.sourceSection) return true;
	const name = memo.sourceSection.startsWith("#") ? memo.sourceSection : `## ${memo.sourceSection}`;
	const scopes = sections.get(name);
	if (!scopes?.length) return false;
	const inside = (scope: { headingEnd: number; end: number }) => offset >= scope.headingEnd && offset < scope.end;
	return /(?:^|\/)\d{4}\.md$/.test(memo.sourcePath) ? scopes.some(inside) : inside(scopes[0]!);
}

/** Resolve a cached card by content + time, never by its old position alone. */
export function findCurrentMemoRange(raw: string, memo: MemoEntry, timestampFormat: string) {
	return findRangeInBody(normalizeMemoBody(splitFrontmatter(raw).body), memo, timestampFormat);
}

function findRangeInBody(body: string, memo: MemoEntry, timestampFormat: string) {
	const key = memo.sourceSection;
	const sections = findSelectedSections(body, new Set(key ? [key.startsWith("#") ? key : `## ${key}`] : []));
	const matches = getNormalizedMemoBlockRanges(body).flatMap((range) => {
		if (!inSourceSection(memo, sections, range.start)) return [];
		const parsed = parseMemoBlock(range.raw, timestampFormat);
		return parsed && parsed.content === memo.content && parsed.timestampLabel === memo.createdLabel
			? [{ range, parsed }]
			: [];
	});
	return matches.length === 1 ? matches[0]! : null;
}

/** Pure block rewrite preserving surrounding bytes and EOL style; returns null on conflict/missing block. */
export function transformMemoContent(
	raw: string,
	memo: MemoEntry,
	timestampFormat: string,
	transform: MemoTransform,
): string | null {
	const { body } = splitFrontmatter(raw);
	const current = findRangeInBody(body, memo, timestampFormat);
	if (!current) return null;
	const nextBlock = transform(current.parsed, current.range);
	if (nextBlock === null) return null;
	const bodyStart = raw.length - body.length;
	const eol = current.range.raw.includes("\r\n") || raw.slice(bodyStart + current.range.end).startsWith("\r\n")
		? "\r\n"
		: "\n";
	return raw.slice(0, bodyStart + current.range.start)
		+ nextBlock.replace(/\r?\n/g, eol)
		+ raw.slice(bodyStart + current.range.end);
}

/** Validate the complete selection before removing any block from this file. */
export function removeMarkedMemoContent(raw: string, memos: MemoEntry[], timestampFormat: string): string | null {
	const { body } = splitFrontmatter(raw);
	const keys = memos.map((memo) => (memo.sourceSection
		? (memo.sourceSection.startsWith("#") ? memo.sourceSection : `## ${memo.sourceSection}`)
		: ""));
	const sections = findSelectedSections(body, new Set(keys.filter(Boolean)));
	// Keep candidates only for selected bodies. Exact time, section and deletion marker are checked below.
	type Candidate = { start: number; end: number; timestamp: string; deletedAt: string | null };
	const candidates = new Map<string, Candidate[]>(memos.map((memo) => [memo.content, []]));
	for (const range of getNormalizedMemoBlockRanges(body)) {
		const parsed = parseMemoBlock(range.raw, timestampFormat);
		if (!parsed) continue;
		candidates.get(parsed.content)?.push({
			start: range.start,
			end: range.end,
			timestamp: parsed.timestampLabel,
			deletedAt: parsed.deletedAt,
		});
	}
	const selected = new Map<number, Candidate>();
	for (const memo of memos) {
		let found: Candidate | undefined;
		for (const candidate of candidates.get(memo.content)!) {
			if (candidate.timestamp !== memo.createdLabel) continue;
			if (!inSourceSection(memo, sections, candidate.start)) continue;
			if (found) return null;
			found = candidate;
		}
		if (!found?.deletedAt || found.deletedAt !== memo.deletedAt) return null;
		selected.set(found.start, found);
	}
	const chunks = [raw.slice(0, raw.length - body.length)];
	let cursor = 0;
	for (const range of [...selected.values()].sort((a, b) => a.start - b.start)) {
		chunks.push(body.slice(cursor, range.start));
		cursor = range.end;
	}
	chunks.push(body.slice(cursor));
	return chunks.join("");
}

/** Construct the next memo status state (used by delete/archive/pin toggles). */
export function buildNextMemoStatus(
	parsedBlock: NonNullable<ReturnType<typeof parseMemoBlock>>,
	key: MemoStatusKey,
	enabled: boolean,
): MemoStatusState {
	return setMemoStatusValue(
		{
			deletedAt: parsedBlock.deletedAt,
			archivedAt: parsedBlock.archivedAt,
			pinnedAt: parsedBlock.pinnedAt,
		},
		key,
		enabled ? createMemoStatusTimestamp() : null,
	);
}
