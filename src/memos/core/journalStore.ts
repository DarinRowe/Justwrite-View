import { App, TFile, Vault } from "obsidian";
import type { MemoEntry } from "../../types";
import { extractJournalDayKeyFromPath, parseDailyNoteToJournal } from "./journalParser";

interface CachedJournalFile {
	file: TFile;
	mtime: number;
	size: number;
	dayKey: string;
	excludedHeading: string;
	value: Promise<MemoEntry | null> | MemoEntry | null;
	bytes: number;
}

/** Bounded in-memory cache for parsed daily journal cards; lazily populated only when Journal/All is opened. */
export class JournalStoreCache {
	private entries = new Map<string, CachedJournalFile>();
	private bytes = 0;
	constructor(private maxBytes = 8 * 1024 * 1024, private maxFiles = 2048) {}

	clear(): void {
		this.entries.clear();
		this.bytes = 0;
	}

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
		for (const path of this.entries.keys()) {
			if (!paths.has(path)) this.invalidate(path);
		}
	}

	read(
		app: App,
		file: TFile,
		dayKey: string,
		excludedHeading: string,
	): Promise<MemoEntry | null> | MemoEntry | null {
		const existing = this.entries.get(file.path);
		if (
			existing &&
			existing.file === file &&
			existing.mtime === file.stat.mtime &&
			existing.size === file.stat.size &&
			existing.dayKey === dayKey &&
			existing.excludedHeading === excludedHeading
		) {
			return existing.value;
		}
		this.invalidate(file.path);
		const path = file.path;
		const pending = app.vault.cachedRead(file).then((content) => {
			const parsed = parseDailyNoteToJournal(file, content, dayKey, excludedHeading);
			if (this.entries.get(path) === entry) {
				const bytes = parsed ? 256 + parsed.content.length * 2 : 128;
				if (this.bytes + bytes - entry.bytes > this.maxBytes) {
					this.invalidate(path);
				} else {
					this.bytes += bytes - entry.bytes;
					entry.bytes = bytes;
					entry.value = parsed;
				}
			}
			return parsed;
		}).catch((error: unknown) => {
			if (this.entries.get(path) === entry) this.invalidate(path);
			throw error;
		});
		const entry: CachedJournalFile = {
			file,
			mtime: file.stat.mtime,
			size: file.stat.size,
			dayKey,
			excludedHeading,
			bytes: 128,
			value: pending,
		};
		if (this.entries.size < this.maxFiles && this.bytes + entry.bytes <= this.maxBytes) {
			this.entries.set(path, entry);
			this.bytes += entry.bytes;
		}
		return pending;
	}
}

export async function loadJournalEntries(
	app: App,
	dailyNotesFolder: string,
	dateFormat: string,
	excludedHeading = "",
	excludedFilePath?: string,
	cache?: JournalStoreCache,
): Promise<MemoEntry[]> {
	const folder = normalizeFolder(dailyNotesFolder);
	const targets: Array<{ file: TFile; dayKey: string }> = [];
	const include = (file: TFile): void => {
		if (file.path === excludedFilePath) return;
		const dayKey = extractJournalDayKeyFromPath(file.path, folder, dateFormat);
		if (dayKey) targets.push({ file, dayKey });
	};

	if (folder) {
		const root = app.vault.getFolderByPath(folder);
		if (root) {
			Vault.recurseChildren(root, (child) => {
				if (child instanceof TFile && child.path.endsWith(".md")) include(child);
			});
		}
	} else {
		for (const file of app.vault.getMarkdownFiles()) include(file);
	}

	cache?.prune(new Set(targets.map((item) => item.file.path)));
	if (!targets.length) return [];

	const results: Array<MemoEntry | null> = new Array<MemoEntry | null>(targets.length).fill(null);
	const normalizedExcluded = excludedHeading.trim();
	let next = 0;
	// Bound simultaneous reads to avoid saturating I/O on large vaults.
	await Promise.all(Array.from({ length: Math.min(4, targets.length) }, async () => {
		while (next < targets.length) {
			const index = next++;
			const target = targets[index]!;
			try {
				if (cache) {
					const value = cache.read(app, target.file, target.dayKey, normalizedExcluded);
					results[index] = value instanceof Promise ? await value : value;
				} else {
					const content = await app.vault.cachedRead(target.file);
					results[index] = parseDailyNoteToJournal(target.file, content, target.dayKey, normalizedExcluded);
				}
			} catch {
				results[index] = null;
			}
		}
	}));

	const entries: MemoEntry[] = [];
	for (const entry of results) {
		if (entry) entries.push(entry);
	}
	return entries;
}

function normalizeFolder(folder: string): string {
	return folder.trim().replace(/^\/+|\/+$/g, "");
}
