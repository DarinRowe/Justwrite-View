import { type App, TFile } from "obsidian";
import { BLOCK_ID_TRAILING_RE, getFrontmatterBodyOffset } from "../memos/core/parser";

export type WikilinkSuggestion =
	| {
			type: "file";
			file: TFile;
			displayText: string;
			path: string;
	  }
	| {
			type: "heading";
			file: TFile;
			heading: string;
			displayText: string;
			path: string;
	  }
	| {
			type: "block";
			file: TFile;
			blockId: string;
			displayText: string;
			path: string;
	  }
	| {
			type: "paragraph";
			file: TFile;
			displayText: string;
			path: string;
			paragraphText: string;
			appendOffset: number;
	  };

export interface WikilinkContext {
	matchStart: number;
	matchEnd: number;
	rawQuery: string;
	filePart: string;
	filterPart: string;
	separator: "" | "#" | "^";
}

export function parseWikilinkContext(text: string, cursor: number): WikilinkContext | null {
	if (cursor < 2) return null;
	// Bound scan to the current line so normal prose typing never copies or scans the full document.
	const lineStart = text.lastIndexOf("\n", cursor - 1) + 1;
	const linePrefix = text.slice(lineStart, cursor);
	const afterClose = linePrefix.lastIndexOf("]") + 1;
	const relStart = linePrefix.lastIndexOf("[[");
	if (relStart < afterClose) return null;
	const matchStart = lineStart + relStart;
	const rawQuery = linePrefix.slice(relStart + 2);
	if (rawQuery.includes("|")) return null;
	const hashIndex = rawQuery.indexOf("#");
	const caretIndex = rawQuery.lastIndexOf("^");

	let separator: "" | "#" | "^" = "";
	let separatorIndex = -1;

	if (hashIndex !== -1) {
		separator = "#";
		separatorIndex = hashIndex;
	} else if (caretIndex !== -1) {
		separator = "^";
		separatorIndex = caretIndex;
	}

	let filePart = rawQuery;
	let filterPart = "";

	if (separator) {
		filePart = rawQuery.slice(0, separatorIndex);
		filterPart = rawQuery.slice(separatorIndex + 1);
	}

	return {
		matchStart,
		matchEnd: cursor,
		rawQuery,
		filePart,
		filterPart,
		separator,
	};
}

export function expandEmptyAnchorToCurrentFile(
	app: App,
	context: WikilinkContext,
	sourcePath: string,
): WikilinkContext {
	if (context.separator !== "#" || context.filePart.trim()) {
		return context;
	}

	const currentFile = app.vault.getAbstractFileByPath(sourcePath);
	if (!(currentFile instanceof TFile)) {
		return context;
	}

	return {
		...context,
		rawQuery: `${currentFile.basename}${context.separator}${context.filterPart}`,
		filePart: currentFile.basename,
	};
}

export async function getWikilinkSuggestions(
	app: App,
	context: WikilinkContext,
	sourcePath: string,
	explicitTargetPath?: string | null,
	limit = 10,
): Promise<WikilinkSuggestion[]> {
	// Preserve the slice semantics of the optional limit. Editor calls use a positive top ten.
	limit = Math.trunc(limit);
	if (!limit) return [];
	if (limit < 0) {
		const all = await getWikilinkSuggestions(app, context, sourcePath, explicitTargetPath, Infinity);
		if (context.separator === "#" && !context.filterPart.trim().startsWith("^")) {
			return [...all.filter(item => item.type === "heading").slice(0, limit),
				...all.filter(item => item.type === "block").slice(0, limit)].slice(0, limit);
		}
		return all.slice(0, limit);
	}
	const normalizedFilePart = context.filePart.trim().toLowerCase();
	const normalizedFilterPart = context.filterPart.trim().toLowerCase();

	if (context.separator === "#" || context.separator === "^") {
		const targetFile = resolveTargetFile(app, context.filePart.trim(), sourcePath, explicitTargetPath);
		if (!targetFile) {
			return [];
		}

		const cache = app.metadataCache.getFileCache(targetFile);
		if (!cache) {
			return [];
		}

		if (context.separator === "#" && normalizedFilterPart.startsWith("^")) {
			const blockFilter = normalizedFilterPart.slice(1);
			const result: WikilinkSuggestion[] = [];
			for (const blockId in cache.blocks) {
				if (!Object.prototype.hasOwnProperty.call(cache.blocks, blockId)) continue;
				if (blockFilter && !blockId.toLowerCase().includes(blockFilter)) continue;
				result.push({ type: "block", file: targetFile, blockId, displayText: "^" + blockId, path: targetFile.path });
				if (result.length >= limit) return result;
			}
			const remaining = limit - result.length;
			if (remaining > 0) {
				const paragraphs = await getParagraphSuggestions(app, targetFile, blockFilter, remaining);
				result.push(...paragraphs);
			}
			return result;
		}
		const result: WikilinkSuggestion[] = [];
		if (context.separator === "#") {
			for (const { heading } of cache.headings ?? []) {
				if (result.length >= limit) return result;
				if (!normalizedFilterPart || heading.toLowerCase().includes(normalizedFilterPart)) {
					result.push({ type: "heading", file: targetFile, heading, displayText: heading, path: targetFile.path });
				}
			}
		}
		if (result.length >= limit) return result;
		for (const blockId in cache.blocks) {
			if (!Object.prototype.hasOwnProperty.call(cache.blocks, blockId)) continue;
			if (normalizedFilterPart && !blockId.toLowerCase().includes(normalizedFilterPart)) continue;
			const displayText = context.separator === "#" ? "^" + blockId : blockId;
			result.push({ type: "block", file: targetFile, blockId, displayText, path: targetFile.path });
			if (result.length >= limit) break;
		}
		return result;
	}

	return bestFiles(app, normalizedFilePart, sourcePath, limit).map(file => ({
		type: "file", file, displayText: file.basename, path: file.path,
	}));

}

export function buildWikilinkText(item: WikilinkSuggestion): string {
	const alias = item.file.basename;
	const linkPath = toObsidianLinkPath(item.path);
	if (item.type === "file") {
		return `[[${linkPath}|${alias}]]`;
	}
	if (item.type === "heading") {
		return `[[${linkPath}#${item.heading}|${alias}]]`;
	}
	if (item.type === "paragraph") {
		return `[[${linkPath}|${alias}]]`;
	}
	return `[[${linkPath}#^${item.blockId}|${alias}]]`;
}

export function applyWikilinkSuggestion(
	text: string,
	cursor: number,
	context: WikilinkContext,
	item: WikilinkSuggestion,
): { newText: string; newCursor: number } {
	const before = text.slice(0, context.matchStart);
	const rawAfter = text.slice(cursor);
	const after = rawAfter.startsWith("]]") ? rawAfter.slice(2) : rawAfter;
	const replacement = buildWikilinkText(item);
	const newText = `${before}${replacement}${after}`;
	return {
		newText,
		newCursor: before.length + replacement.length,
	};
}

function resolveTargetFile(
	app: App,
	filePart: string,
	sourcePath: string,
	explicitTargetPath?: string | null,
): TFile | null {
	if (explicitTargetPath) {
		const explicitFile = app.vault.getAbstractFileByPath(explicitTargetPath);
		if (explicitFile instanceof TFile) {
			return explicitFile;
		}
	}

	const trimmed = filePart.trim();
	if (!trimmed) {
		const currentFile = app.vault.getAbstractFileByPath(sourcePath);
		return currentFile instanceof TFile ? currentFile : null;
	}

	const directMatch = app.metadataCache.getFirstLinkpathDest(trimmed, sourcePath);
	if (directMatch) {
		return directMatch;
	}

	return bestFiles(app, trimmed.toLowerCase(), sourcePath, 1)[0] ?? null;
}

const pathCollator = typeof Intl !== "undefined" ? new Intl.Collator() : null;
const fileLowerCache = new WeakMap<TFile, { path: string; lowerBasename: string; lowerPath: string }>();
const paragraphCache = new Map<string, Array<{ paragraphText: string; appendOffset: number; lowerText: string }>>();
const PARAGRAPH_CACHE_MAX = 4;

function getLowerFileMeta(file: TFile): { lowerBasename: string; lowerPath: string } {
	const cached = fileLowerCache.get(file);
	if (cached && cached.path === file.path) return cached;
	const next = {
		path: file.path,
		lowerBasename: file.basename.toLowerCase(),
		lowerPath: file.path.toLowerCase(),
	};
	fileLowerCache.set(file, next);
	return next;
}

function comparePaths(a: string, b: string): number {
	return pathCollator ? pathCollator.compare(a, b) : (a < b ? -1 : a > b ? 1 : 0);
}

function comparePathsFast(aPath: string, aLower: string, bPath: string, bLower: string): number {
	if (aLower !== bLower) {
		// Fast ASCII path comparison avoids tens of thousands of Intl.Collator calls on empty `[[` queries.
		if (aLower < bLower) return -1;
		if (aLower > bLower) return 1;
	}
	return comparePaths(aPath, bPath);
}

function bestFiles(app: App, query: string, sourcePath: string, limit: number): TFile[] {
	const best: { file: TFile; lowerPath: string; score: number }[] = [];
	if (limit <= 0) return [];
	const parentPath = getParentPath(sourcePath);
	for (const file of app.vault.getMarkdownFiles()) {
		const meta = getLowerFileMeta(file);
		const score = scoreFileSuggestion(file, meta, query, sourcePath, parentPath);
		if (score === Number.NEGATIVE_INFINITY) continue;
		if (limit > 64) {
			best.push({ file, lowerPath: meta.lowerPath, score });
			continue;
		}
		const worst = best[limit - 1];
		if (worst && (score < worst.score || (score === worst.score && comparePathsFast(file.path, meta.lowerPath, worst.file.path, worst.lowerPath) >= 0))) continue;
		let index = best.length;
		while (index > 0) {
			const other = best[index - 1]!;
			if (other.score > score || (other.score === score && comparePathsFast(other.file.path, other.lowerPath, file.path, meta.lowerPath) <= 0)) break;
			index--;
		}
		best.splice(index, 0, { file, lowerPath: meta.lowerPath, score });
		if (best.length > limit) best.pop();
	}
	if (limit > 64) {
		best.sort((left, right) => right.score - left.score || comparePaths(left.file.path, right.file.path));
		return best.slice(0, limit).map(entry => entry.file);
	}
	return best.map(entry => entry.file);
}

function scoreFileSuggestion(
	file: TFile,
	meta: { lowerBasename: string; lowerPath: string },
	query: string,
	sourcePath: string,
	parentPath: string,
): number {
	if (!query) {
		return file.path === sourcePath ? 120 : file.parent?.path === parentPath ? 100 : 80;
	}

	const basename = meta.lowerBasename;
	let score = Number.NEGATIVE_INFINITY;

	if (basename === query) {
		score = 400;
	} else if (basename.startsWith(query)) {
		score = 320 - basename.length;
	} else {
		const path = meta.lowerPath;
		if (path.startsWith(query)) {
			score = 260 - path.length;
		} else {
			const basenameIndex = basename.indexOf(query);
			if (basenameIndex >= 0) {
				score = 220 - basenameIndex;
			} else {
				const pathIndex = path.indexOf(query);
				if (pathIndex >= 0) score = 180 - pathIndex;
			}
		}
	}

	if (score === Number.NEGATIVE_INFINITY) {
		return score;
	}

	if (file.path === sourcePath) {
		score += 25;
	}

	if (file.parent?.path === parentPath) {
		score += 10;
	}

	return score;
}

function getParentPath(path: string): string {
	const normalized = path.replace(/\\/g, "/");
	const lastSlash = normalized.lastIndexOf("/");
	return lastSlash === -1 ? "" : normalized.slice(0, lastSlash);
}

async function getParagraphSuggestions(
	app: App,
	file: TFile,
	filter: string,
	limit: number,
): Promise<WikilinkSuggestion[]> {
	try {
		const query = filter.trim().toLowerCase();
		const mtime = file.stat?.mtime;
		const size = file.stat?.size;
		const cacheKey = typeof mtime === "number" && typeof size === "number"
			? `${file.path}\u0000${mtime}\u0000${size}`
			: null;
		let blocks = cacheKey ? paragraphCache.get(cacheKey) : undefined;
		if (!blocks) {
			const content = await app.vault.cachedRead(file);
			if (!cacheKey) {
				// Streaming path when stat is absent (e.g., synthetic mocks): stop early once `limit` matches.
				const result: WikilinkSuggestion[] = [];
				for (const paragraph of paragraphBlocks(content, query)) {
					result.push({ type: "paragraph", file, displayText: paragraph.paragraphText, path: file.path, ...paragraph });
					if (result.length >= limit) break;
				}
				return result;
			}
			blocks = [];
			for (const paragraph of paragraphBlocks(content, "")) {
				blocks.push({ ...paragraph, lowerText: paragraph.paragraphText.toLowerCase() });
			}
			if (paragraphCache.size >= PARAGRAPH_CACHE_MAX) {
				const oldestKey = paragraphCache.keys().next().value;
				if (oldestKey !== undefined) paragraphCache.delete(oldestKey);
			}
			paragraphCache.set(cacheKey, blocks);
		}
		const result: WikilinkSuggestion[] = [];
		for (const block of blocks) {
			if (query && !block.lowerText.includes(query)) continue;
			result.push({
				type: "paragraph",
				file,
				displayText: block.paragraphText,
				path: file.path,
				paragraphText: block.paragraphText,
				appendOffset: block.appendOffset,
			});
			if (result.length >= limit) break;
		}
		return result;
	} catch {
		return [];
	}
}

function* paragraphBlocks(content: string, query: string): Generator<{ paragraphText: string; appendOffset: number }> {
	let offset = getFrontmatterBodyOffset(content);
	// The editor consumes LF-normalized offsets. Count CRs only in the area we visit.
	let removedCarriageReturns = 0;
	const prefix = content.slice(0, offset);
	for (let cr = prefix.indexOf("\r\n"); cr >= 0; cr = prefix.indexOf("\r\n", cr + 2)) removedCarriageReturns++;
	// ASCII tokens cannot span normalized whitespace, and bypass contextual Unicode casing.
	const tokenQuery = /^[!-~]+$/.test(query) ? query : "";
	let lines: string[] = [];
	let appendOffset = offset;
	let fence: { char: string; length: number } | null = null;
	while (offset <= content.length) {
		const newline = content.indexOf("\n", offset);
		const end = newline < 0 ? content.length : newline;
		if (newline > offset && content[newline - 1] === "\r") removedCarriageReturns++;
		const rawLine = content.slice(offset, newline > offset && content[newline - 1] === "\r" ? end - 1 : end);
		const line = rawLine.trim();
		const fenceMatch = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(rawLine);
		if (fence) {
			if (fenceMatch && fenceMatch[1]![0] === fence.char && fenceMatch[1]!.length >= fence.length && !fenceMatch[2]!.trim()) {
				fence = null;
			}
			offset = end + 1;
			continue;
		}
		if (fenceMatch) {
			if (lines.length) {
				if (!/^#{1,6}\s/.test(lines[0]!)
					&& !BLOCK_ID_TRAILING_RE.test(lines[lines.length - 1]!)
					&& (!tokenQuery || lines.some(value => value.toLowerCase().includes(tokenQuery)))) {
					const paragraphText = lines.join(" ").replace(/\s+/g, " ").trim();
					if (!query || tokenQuery || paragraphText.toLowerCase().includes(query)) yield { paragraphText, appendOffset };
				}
				lines = [];
			}
			fence = { char: fenceMatch[1]![0]!, length: fenceMatch[1]!.length };
			offset = end + 1;
			continue;
		}
		if (line) {
			lines.push(line);
			appendOffset = end - removedCarriageReturns;
		}
		if ((!line || newline < 0) && lines.length) {
			if (!/^#{1,6}\s/.test(lines[0]!)
				&& !BLOCK_ID_TRAILING_RE.test(lines[lines.length - 1]!)
				&& (!tokenQuery || lines.some(value => value.toLowerCase().includes(tokenQuery)))) {
				const paragraphText = lines.join(" ").replace(/\s+/g, " ").trim();
				if (!query || tokenQuery || paragraphText.toLowerCase().includes(query)) yield { paragraphText, appendOffset };
			}
			lines = [];
		}
		offset = end + 1;
	}
}

export function createBlockId(existingIds: Iterable<string>): string {
	const existing = new Set(Array.from(existingIds, (id) => id.toLowerCase()));
	for (let attempt = 0; attempt < 20; attempt += 1) {
		const candidate = Math.random().toString(36).slice(2, 8);
		if (!existing.has(candidate.toLowerCase())) {
			return candidate;
		}
	}

	return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 4)}`;
}

function toObsidianLinkPath(path: string): string {
	return path.toLowerCase().endsWith(".md") ? path.slice(0, -3) : path;
}
