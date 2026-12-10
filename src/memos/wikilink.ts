import { type App, TFile } from "obsidian";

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
	const textBeforeCursor = text.slice(0, cursor);
	const afterClose = textBeforeCursor.lastIndexOf("]") + 1;
	const matchStart = textBeforeCursor.indexOf("[[", afterClose);
	if (matchStart < 0) return null;
	const rawQuery = textBeforeCursor.slice(matchStart + 2);
	const hashIndex = rawQuery.lastIndexOf("#");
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
			return getParagraphSuggestions(app, targetFile, normalizedFilterPart.slice(1), limit);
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
	const after = text.slice(cursor);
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

function bestFiles(app: App, query: string, sourcePath: string, limit: number): TFile[] {
	const best: { file: TFile; score: number }[] = [];
	if (limit <= 0) return [];
	const parentPath = getParentPath(sourcePath);
	for (const file of app.vault.getMarkdownFiles()) {
		const score = scoreFileSuggestion(file, query, sourcePath, parentPath);
		if (score === Number.NEGATIVE_INFINITY) continue;
		if (limit > 64) {
			best.push({ file, score });
			continue;
		}
		const worst = best[limit - 1];
		if (worst && (score < worst.score || (score === worst.score && file.path.localeCompare(worst.file.path) >= 0))) continue;
		let index = best.length;
		while (index > 0) {
			const other = best[index - 1]!;
			if (other.score > score || (other.score === score && other.file.path.localeCompare(file.path) <= 0)) break;
			index--;
		}
		best.splice(index, 0, { file, score });
		if (best.length > limit) best.pop();
	}
	if (limit > 64) {
		best.sort((left, right) => right.score - left.score || left.file.path.localeCompare(right.file.path));
		return best.slice(0, limit).map(entry => entry.file);
	}
	return best.map(entry => entry.file);
}

function scoreFileSuggestion(file: TFile, query: string, sourcePath: string, parentPath: string): number {
	if (!query) {
		return file.path === sourcePath ? 120 : file.parent?.path === parentPath ? 100 : 80;
	}

	const basename = file.basename.toLowerCase();
	let score = Number.NEGATIVE_INFINITY;

	if (basename === query) {
		score = 400;
	} else if (basename.startsWith(query)) {
		score = 320 - basename.length;
	} else {
		const path = file.path.toLowerCase();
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
		const content = await app.vault.cachedRead(file);
		const result: WikilinkSuggestion[] = [];
		const query = filter.trim().toLowerCase();
		for (const paragraph of paragraphBlocks(content, query)) {
			result.push({ type: "paragraph", file, displayText: paragraph.paragraphText, path: file.path, ...paragraph });
			if (result.length >= limit) break;
		}
		return result;
	} catch {
		return [];
	}
}

function* paragraphBlocks(content: string, query: string): Generator<{ paragraphText: string; appendOffset: number }> {
	let offset = getBodyStartOffset(content);
	// The editor consumes LF-normalized offsets. Count CRs only in the area we visit.
	let removedCarriageReturns = 0;
	const prefix = content.slice(0, offset);
	for (let cr = prefix.indexOf("\r\n"); cr >= 0; cr = prefix.indexOf("\r\n", cr + 2)) removedCarriageReturns++;
	// ASCII tokens cannot span normalized whitespace, and bypass contextual Unicode casing.
	const tokenQuery = /^[!-~]+$/.test(query) ? query : "";
	let lines: string[] = [];
	let appendOffset = offset;
	while (offset <= content.length) {
		const newline = content.indexOf("\n", offset);
		const end = newline < 0 ? content.length : newline;
		if (newline > offset && content[newline - 1] === "\r") removedCarriageReturns++;
		const line = content.slice(offset, end).trim();
		if (line) {
			lines.push(line);
			appendOffset = end - removedCarriageReturns;
		}
		if ((!line || newline < 0) && lines.length) {
			if (!/^#{1,6}\s/.test(lines[0]!)
				&& !/\s\^[A-Za-z0-9_-]+\s*$/.test(lines[lines.length - 1]!)
				&& (!tokenQuery || lines.some(value => value.toLowerCase().includes(tokenQuery)))) {
				const paragraphText = lines.join(" ").replace(/\s+/g, " ").trim();
				if (!query || tokenQuery || paragraphText.toLowerCase().includes(query)) yield { paragraphText, appendOffset };
			}
			lines = [];
		}
		offset = end + 1;
	}
}

function getBodyStartOffset(content: string): number {
	if (!content.startsWith("---")) {
		return 0;
	}

	const frontmatterEnd = content.indexOf("\n---", 3);
	if (frontmatterEnd === -1) {
		return 0;
	}

	let bodyStart = frontmatterEnd + 4;
	while (bodyStart < content.length && /\s/.test(content[bodyStart] ?? "")) {
		bodyStart += 1;
	}

	return bodyStart;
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
