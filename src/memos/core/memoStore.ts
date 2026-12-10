import { App, TFile, Vault } from "obsidian";
import { parseDailyNoteToMemos, parseYearlyNoteToMemos } from "./parser";
import type { MemoEntry } from "../../types";

interface CachedFile {
	file: TFile;
	mtime: number;
	size: number;
	format: string;
	heading: string;
	value: Promise<MemoEntry[]> | MemoEntry[];
	bytes: number;
}

/** Shared by views, bounded in memory, never persisted to the vault. */
export class MemoStoreCache {
	private entries = new Map<string, CachedFile>();
	private bytes = 0;
	constructor(private maxBytes = 16 * 1024 * 1024, private maxFiles = 2048) {}

	clear(): void { this.entries.clear(); this.bytes = 0; }
	invalidate(path: string, descendants = false): void {
		const exact = this.entries.get(path);
		if (exact) {
			this.entries.delete(path);
			this.bytes -= exact.bytes;
		}
		if (!descendants) return;
		for (const [key, entry] of this.entries) {
			if (key.startsWith(`${path}/`)) {
				this.entries.delete(key);
				this.bytes -= entry.bytes;
			}
		}
	}
	prune(paths: Set<string>): void {
		for (const path of this.entries.keys()) if (!paths.has(path)) this.invalidate(path);
	}

	read(app: App, file: TFile, format: string, heading: string): Promise<MemoEntry[]> | MemoEntry[] {
		const existing = this.entries.get(file.path);
		if (existing && existing.file === file && existing.mtime === file.stat.mtime && existing.size === file.stat.size && existing.format === format && existing.heading === heading) {
			return existing.value;
		}
		this.invalidate(file.path);
		const path = file.path;
		const pending = app.vault.cachedRead(file).then(content => {
			const memos = isYearlyFile(file) ? parseYearlyNoteToMemos(file, content, format) : parseDailyNoteToMemos(file, content, format, heading);
			if (this.entries.get(path) === entry) {
				const bytes = 128 + memos.reduce((sum, memo) => sum + memo.content.length * 2 + 256, 0);
				if (this.bytes + bytes - entry.bytes > this.maxBytes) this.invalidate(path);
				else {
					this.bytes += bytes - entry.bytes;
					entry.bytes = bytes;
					entry.value = memos;
				}
			}
			return memos;
		}).catch((error: unknown) => {
			if (this.entries.get(path) === entry) this.invalidate(path);
			throw error;
		});
		const entry: CachedFile = { file, mtime: file.stat.mtime, size: file.stat.size, format, heading, bytes: 128, value: pending };
		// Stable admission avoids evicting every warm entry on an over-budget scan.
		if (this.entries.size < this.maxFiles && this.bytes + entry.bytes <= this.maxBytes) {
			this.entries.set(path, entry);
			this.bytes += entry.bytes;
		}
		return pending;
	}
}

export async function loadMemosFromDailyNotes(
	app: App,
	dailyNotesFolder: string,
	timestampFormat: string,
	memoReadMode: "all" | "daily" | "yearly",
	memoReadHeading: string,
	excludedFilePath?: string,
	cache?: MemoStoreCache,
): Promise<MemoEntry[]> {
	const folder = normalizeFolder(dailyNotesFolder);
	const files: TFile[] = [];
	const include = (file: TFile): void => {
		if (file.path !== excludedFilePath && matchesReadMode(file.path, memoReadMode)) files.push(file);
	};
	if (folder) {
		const root = app.vault.getFolderByPath(folder);
		if (root) Vault.recurseChildren(root, child => {
			if (child instanceof TFile && child.path.endsWith(".md")) include(child);
		});
	} else {
		for (const file of app.vault.getMarkdownFiles()) include(file);
	}

	cache?.prune(new Set(files.map(file => file.path)));
	const results: MemoEntry[][] = new Array<MemoEntry[]>(files.length);
	let next = 0;
	// Bound simultaneous reads; a large vault must not queue thousands of tasks.
	await Promise.all(Array.from({ length: Math.min(4, files.length) }, async () => {
		while (next < files.length) {
			const index = next++;
			const file = files[index]!;
			try {
				if (cache) {
					const value = cache.read(app, file, timestampFormat, memoReadHeading);
					results[index] = Array.isArray(value) ? value : await value;
				}
				else {
					const content = await app.vault.cachedRead(file);
					results[index] = isYearlyFile(file) ? parseYearlyNoteToMemos(file, content, timestampFormat) : parseDailyNoteToMemos(file, content, timestampFormat, memoReadHeading);
				}
			} catch { results[index] = []; }
		}
	}));
	return results.flat();
}

export function isMemoStorePath(path: string, folder: string, readMode: "all" | "daily" | "yearly"): boolean {
	if (!path.endsWith(".md")) return false;
	const normalized = normalizeFolder(folder);
	if (normalized && !path.startsWith(`${normalized}/`)) return false;
	return matchesReadMode(path, readMode);
}

function matchesReadMode(path: string, readMode: "all" | "daily" | "yearly"): boolean {
	const yearly = /(?:^|\/)\d{4}\.md$/.test(path);
	return readMode === "all" || (readMode === "yearly" ? yearly : !yearly);
}

function isYearlyFile(file: TFile): boolean {
	return /^\d{4}$/.test(file.basename);
}

function normalizeFolder(folder: string): string {
	return folder.trim().replace(/^\/+|\/+$/g, "");
}
