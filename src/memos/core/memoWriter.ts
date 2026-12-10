import { App, Notice, TFile } from "obsidian";
import {
	createMemoStatusTimestamp,
	findSelectedSections,
	getNormalizedMemoBlockRanges,
	normalizeMemoBody,
	getMemoBlockRanges,
	parseMemoBlock,
	type MemoStatusKey,
	type MemoStatusState,
	setMemoStatusValue,
	splitFrontmatter,
} from "./parser";
import type { MemoEntry } from "../../types";
import { t } from "../../i18n";

/**
 * 备忘录文件写入服务:封装 frontmatter 拆分/重组、memo 块定位与替换的重复逻辑。
 * 所有操作均为纯函数(传入 rawContent,返回新内容),不直接触碰 vault。
 */

/** 重组文件内容:frontmatter + body,处理空 body 情况 */
export function composeFileContent(frontmatter: string, body: string): string {
	if (!frontmatter) {
		return body;
	}
	return body ? `${frontmatter}\n\n${body}` : frontmatter;
}

/** 定位并读取单个 memo 块;失败时返回 null 并弹出对应 Notice */
export function locateMemoBlock(
	rawContent: string,
	sourceIndex: number,
	timestampFormat: string,
) {
	const ranges = getMemoBlockRanges(rawContent);
	if (sourceIndex < 0 || sourceIndex >= ranges.length) {
		new Notice(t("notices.couldNotLocateBlock"));
		return null;
	}

	const targetRange = ranges[sourceIndex];
	if (!targetRange) {
		new Notice(t("notices.couldNotLocateBlock"));
		return null;
	}

	const parsedBlock = parseMemoBlock(targetRange.raw, timestampFormat);
	if (!parsedBlock) {
		new Notice(t("notices.couldNotParseBlock"));
		return null;
	}

	return { ranges, targetRange, parsedBlock };
}

/** 用新块文本替换 body 中指定范围的旧块 */
export function replaceBlockInRange(
	normalizedBody: string,
	start: number,
	end: number,
	nextBlock: string,
): string {
	return normalizeMemoBody(`${normalizedBody.slice(0, start)}${nextBlock}${normalizedBody.slice(end)}`);
}

/** 从 body 中删除指定范围的块,并清理多余空行 */
export function removeBlockFromRange(
	normalizedBody: string,
	start: number,
	end: number,
): string {
	return `${normalizedBody.slice(0, start)}${normalizedBody.slice(end)}`
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** 读取文件原始内容并拆分为 frontmatter + 规范化 body;文件不存在返回 null */
export async function readFileForRewrite(
	app: App,
	path: string,
): Promise<{ file: TFile; rawContent: string; frontmatter: string; normalizedBody: string } | null> {
	const file = app.vault.getAbstractFileByPath(path);
	if (!(file instanceof TFile)) {
		new Notice(t("notices.sourceFileNoLongerExists"));
		return null;
	}

	const rawContent = await app.vault.cachedRead(file);
	const { frontmatter, body } = splitFrontmatter(rawContent);
	const normalizedBody = normalizeMemoBody(body);
	return { file, rawContent, frontmatter, normalizedBody };
}

/**
 * 重写单个 memo 块:定位 → 用 transform 计算新块 → 拼回文件内容。
 * 返回目标文件与组装好的完整文件内容,或 null(定位失败/文件不存在)。
 */
export async function rewriteMemoBlock(
	app: App,
	memo: MemoEntry,
	timestampFormat: string,
	transform: (parsedBlock: NonNullable<ReturnType<typeof parseMemoBlock>>, range: { start: number; end: number }) => string,
): Promise<{ file: TFile; content: string } | null> {
	const ctx = await readFileForRewrite(app, memo.sourcePath);
	if (!ctx) {
		return null;
	}

	const next = transformMemoContent(ctx.rawContent, memo, timestampFormat, transform);
	return next === null ? null : {file: ctx.file, content: next};
}

type MemoTransform = (parsed: NonNullable<ReturnType<typeof parseMemoBlock>>, range: {start: number; end: number}) => string | null;

type Sections = ReturnType<typeof findSelectedSections>;

function inSourceSection(memo: MemoEntry, sections: Sections, offset: number): boolean {
	if (!memo.sourceSection) return true;
	const name = memo.sourceSection.startsWith("#") ? memo.sourceSection : "## " + memo.sourceSection;
	const scopes = sections.get(name);
	if (!scopes?.length) return false;
	const inside = (scope: {headingEnd: number; end: number}) => offset >= scope.headingEnd && offset < scope.end;
	return /(?:^|\/)\d{4}\.md$/.test(memo.sourcePath) ? scopes.some(inside) : inside(scopes[0]!);
}

/** Resolve a cached card by content + time, never by its old position alone. */
export function findCurrentMemoRange(raw: string, memo: MemoEntry, timestampFormat: string) {
	return findRangeInBody(normalizeMemoBody(splitFrontmatter(raw).body), memo, timestampFormat);
}

function findRangeInBody(body: string, memo: MemoEntry, timestampFormat: string) {
	const key = memo.sourceSection;
	const sections = findSelectedSections(body, new Set(key ? [key.startsWith("#") ? key : "## " + key] : []));
	const matches = getNormalizedMemoBlockRanges(body).flatMap(range => {
		if (!inSourceSection(memo, sections, range.start)) return [];
		const parsed = parseMemoBlock(range.raw, timestampFormat);
		return parsed && parsed.content === memo.content && parsed.timestampLabel === memo.createdLabel ? [{range, parsed}] : [];
	});
	return matches.length === 1 ? matches[0]! : null;
}

function transformMemoContent(raw: string, memo: MemoEntry, timestampFormat: string, transform: MemoTransform): string | null {
	const {body} = splitFrontmatter(raw);
	const current = findRangeInBody(body, memo, timestampFormat);
	if (!current) { new Notice(t("notices.couldNotLocateBlock")); return null; }
	const nextBlock = transform(current.parsed, current.range);
	if (nextBlock === null) { new Notice(t("notices.couldNotLocateBlock")); return null; }
	const bodyStart = raw.length - body.length;
	const eol = current.range.raw.includes("\r\n") || raw.slice(bodyStart + current.range.end).startsWith("\r\n") ? "\r\n" : "\n";
	return raw.slice(0, bodyStart + current.range.start) + nextBlock.replace(/\r?\n/g, eol) + raw.slice(bodyStart + current.range.end);
}

/** Validate the complete selection before removing any block from this file. */
export function removeMarkedMemoContent(raw: string, memos: MemoEntry[], timestampFormat: string): string | null {
	const { body } = splitFrontmatter(raw);
	const keys = memos.map(memo => memo.sourceSection
		? (memo.sourceSection.startsWith("#") ? memo.sourceSection : "## " + memo.sourceSection) : "");
	const sections = findSelectedSections(body, new Set(keys.filter(Boolean)));
	// Keep candidates only for selected bodies. Exact time, section and deletion marker are checked below.
	type Candidate = { start: number; end: number; timestamp: string; deletedAt: string | null };
	const candidates = new Map<string, Candidate[]>(memos.map(memo => [memo.content, []]));
	for (const range of getNormalizedMemoBlockRanges(body)) {
		const parsed = parseMemoBlock(range.raw, timestampFormat);
		if (!parsed) continue;
		candidates.get(parsed.content)?.push({ start: range.start, end: range.end, timestamp: parsed.timestampLabel, deletedAt: parsed.deletedAt });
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

/** Vault.process serializes the read/transform/write with other capture writers. */
export async function applyMemoRewrite(app: App, memo: MemoEntry, timestampFormat: string, transform: MemoTransform): Promise<boolean> {
	const file = app.vault.getAbstractFileByPath(memo.sourcePath);
	if (!(file instanceof TFile)) {
		new Notice(t("notices.sourceFileNoLongerExists"));
		return false;
	}
	let saved = false;
	await app.vault.process(file, raw => {
		const next = transformMemoContent(raw, memo, timestampFormat, transform);
		saved = next !== null;
		return next ?? raw;
	});
	return saved;
}

/** 构造下一个 memo 状态(用于 delete/archive/pin 切换) */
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
