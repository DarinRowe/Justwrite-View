import { App, TFile, TFolder, Vault, normalizePath } from "obsidian";
import type { DailyNotesConfig, MemoEntry, MemosPluginSettings, StreamSourceMode } from "../../types";
import { normalizeFolderPath } from "../../utils/path";
import { readDailyNoteTemplate, renderDailyNoteTemplate } from "../../dailyNotes/template";
import { collectAttachmentEmbedTargets } from "./viewModel";
import { captureDate } from "./captureClock";
import {
	formatJournalEntryLines,
	insertJournalEntry,
	parseJustwriteConfig,
	resolveJournalHeading,
	type JournalConcept,
	type JustwriteJournalConfig,
} from "./journalCapture";
import {
	extractJournalDayKeyFromPath,
	isJournalStorePath,
	parseDailyNoteToJournal,
	replaceJournalBody,
} from "./journalParser";
import {
	insertCapturedMemo,
	removeCapturedMemo,
	type CaptureSection,
	type CapturedMemo,
} from "./memoCapture";
import {
	buildNextMemoStatus,
	removeMarkedMemoContent,
	transformMemoContent,
} from "./memoWriter";
import {
	BLOCK_ID_INLINE_RE,
	BLOCK_ID_TRAILING_RE,
	normalizeMemoBody,
	parseDailyNoteToMemos,
	parseYearlyNoteToMemos,
	serializeMemoBlock,
	type MemoStatusKey,
} from "./parser";

export type MutationStatus = "ok" | "empty" | "not_found" | "conflict";

export interface DeletableAttachment {
	file: TFile;
	/** 是否仍被其他(未删除)备忘录引用 */
	referencedElsewhere: boolean;
}

interface CachedEntry<T> {
	file: TFile;
	mtime: number;
	size: number;
	key: string;
	value: Promise<T> | T;
	bytes: number;
}

class BoundedFileCache<T> {
	private entries = new Map<string, CachedEntry<T>>();
	private bytes = 0;

	constructor(
		private readonly maxBytes: number,
		private readonly maxFiles = 2048,
	) {}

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
		key: string,
		parse: (content: string) => T,
		estimateBytes: (value: T) => number,
	): Promise<T> | T {
		const existing = this.entries.get(file.path);
		if (
			existing &&
			existing.file === file &&
			existing.mtime === file.stat.mtime &&
			existing.size === file.stat.size &&
			existing.key === key
		) {
			return existing.value;
		}
		this.invalidate(file.path);
		const path = file.path;
		const pending = app.vault.cachedRead(file).then((content) => {
			const parsed = parse(content);
			if (this.entries.get(path) === entry) {
				const bytes = estimateBytes(parsed);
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
		const entry: CachedEntry<T> = {
			file,
			mtime: file.stat.mtime,
			size: file.stat.size,
			key,
			bytes: 128,
			value: pending,
		};
		// Stable admission avoids evicting warm entries on an over-budget scan.
		if (this.entries.size < this.maxFiles && this.bytes + entry.bytes <= this.maxBytes) {
			this.entries.set(path, entry);
			this.bytes += entry.bytes;
		}
		return pending;
	}
}

// Single shared creation mutex per vault so concurrent memo/journal writes and opens serialize cleanly.
const creatingNotes = new WeakMap<Vault, Map<string, Promise<TFile>>>();

async function createOrProcessNote(
	vault: Vault,
	path: string,
	transform: ((raw: string) => string) | null,
	template: () => Promise<string>,
): Promise<TFile> {
	const existing = vault.getAbstractFileByPath(path);
	if (existing instanceof TFile) {
		if (transform) await vault.process(existing, transform);
		return existing;
	}

	let pending = creatingNotes.get(vault);
	if (!pending) creatingNotes.set(vault, pending = new Map<string, Promise<TFile>>());
	const inFlight = pending.get(path);
	if (inFlight) {
		const created = await inFlight;
		if (transform) await vault.process(created, transform);
		return created;
	}

	const create = async (): Promise<TFile> => {
		const parent = path.slice(0, Math.max(0, path.lastIndexOf("/")));
		if (parent && !vault.getAbstractFileByPath(parent)) {
			try {
				await vault.createFolder(parent);
			} catch (error) {
				if (!vault.getAbstractFileByPath(parent)) throw error;
			}
		}
		const base = await template();
		const initial = transform ? transform(base) : base;
		try {
			return await vault.create(path, initial);
		} catch (error) {
			const winner = vault.getAbstractFileByPath(path);
			if (!(winner instanceof TFile)) throw error;
			if (transform) await vault.process(winner, transform);
			return winner;
		}
	};

	const task = create();
	pending.set(path, task);
	try {
		return await task;
	} finally {
		pending.delete(path);
	}
}

const normalizeFolder = normalizeFolderPath;

function matchesReadMode(path: string, readMode: "all" | "daily" | "yearly"): boolean {
	const yearly = /(?:^|\/)\d{4}\.md$/.test(path);
	return readMode === "all" || (readMode === "yearly" ? yearly : !yearly);
}

function isYearlyFile(file: TFile): boolean {
	return /^\d{4}$/.test(file.basename);
}

export function isMemoStorePath(path: string, folder: string, readMode: "all" | "daily" | "yearly"): boolean {
	if (!path.endsWith(".md")) return false;
	const normalized = normalizeFolder(folder);
	if (normalized && !path.startsWith(`${normalized}/`)) return false;
	return matchesReadMode(path, readMode);
}

function collectMarkdownFiles(app: App, folder: string, accept: (file: TFile) => void): void {
	if (folder) {
		const root = app.vault.getFolderByPath(folder);
		if (root) {
			Vault.recurseChildren(root, (child) => {
				if (child instanceof TFile && child.path.endsWith(".md")) accept(child);
			});
		}
		return;
	}
	for (const file of app.vault.getMarkdownFiles()) accept(file);
}

async function runBoundedWorkers<TItem, TResult>(
	items: TItem[],
	worker: (item: TItem) => Promise<TResult> | TResult,
	fallback: TResult,
	concurrency = 4,
): Promise<TResult[]> {
	const results = new Array<TResult>(items.length);
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(concurrency, items.length) }, async () => {
			while (next < items.length) {
				const index = next++;
				try {
					const value = worker(items[index]!);
					results[index] = value instanceof Promise ? await value : value;
				} catch {
					results[index] = fallback;
				}
			}
		}),
	);
	return results;
}

function formatDateByPattern(date: Date, pattern: string): string {
	const year = String(date.getUTCFullYear());
	const month = String(date.getUTCMonth() + 1).padStart(2, "0");
	const day = String(date.getUTCDate()).padStart(2, "0");
	return pattern
		.replace(/YYYY/g, year)
		.replace(/MM/g, month)
		.replace(/DD/g, day);
}

function formatTimeByPattern(date: Date, pattern: string): string {
	const hours = String(date.getUTCHours()).padStart(2, "0");
	const minutes = String(date.getUTCMinutes()).padStart(2, "0");
	const seconds = String(date.getUTCSeconds()).padStart(2, "0");
	return (pattern || "HH:mm")
		.replace(/HH/g, hours)
		.replace(/mm/g, minutes)
		.replace(/ss/g, seconds);
}

function getYearlyDayHeading(date: Date): string {
	const year = date.getUTCFullYear();
	const month = String(date.getUTCMonth() + 1).padStart(2, "0");
	const day = String(date.getUTCDate()).padStart(2, "0");
	const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
	return `## ${year}-${month}-${day} ${weekdays[date.getUTCDay()]}`;
}

export interface EntryStoreOptions {
	memoCacheBytes?: number;
	memoCacheFiles?: number;
	journalCacheBytes?: number;
	journalCacheFiles?: number;
}

/**
 * Deep persistence module owning Memo + Journal vault reading, bounded caching,
 * daily-notes / _justwrite_config.md resolution, vault-change invalidation,
 * and atomic note mutations. Produces typed outcomes with no UI side effects.
 */
export class EntryStore {
	dailyNotesConfig: DailyNotesConfig | null = null;
	private readonly memoCache: BoundedFileCache<MemoEntry[]>;
	private journalCache: BoundedFileCache<MemoEntry | null> | null = null;
	private justwriteConfigCache: { path: string; mtime: number; size: number; value: JustwriteJournalConfig } | null = null;
	private readonly journalCacheBytes: number;
	private readonly journalCacheFiles: number;

	constructor(
		private readonly app: App,
		private readonly getSettings: () => MemosPluginSettings,
		options: EntryStoreOptions = {},
	) {
		this.memoCache = new BoundedFileCache<MemoEntry[]>(
			options.memoCacheBytes ?? 16 * 1024 * 1024,
			options.memoCacheFiles ?? 2048,
		);
		this.journalCacheBytes = options.journalCacheBytes ?? 8 * 1024 * 1024;
		this.journalCacheFiles = options.journalCacheFiles ?? 2048;
	}

	private getJournalCache(): BoundedFileCache<MemoEntry | null> {
		if (!this.journalCache) {
			this.journalCache = new BoundedFileCache<MemoEntry | null>(
				this.journalCacheBytes,
				this.journalCacheFiles,
			);
		}
		return this.journalCache;
	}

	clearMemoCache(): void {
		this.memoCache.clear();
	}

	clearJournalCache(): void {
		this.journalCache?.clear();
		this.journalCache = null;
		this.justwriteConfigCache = null;
	}

	clearAllCaches(): void {
		this.clearMemoCache();
		this.clearJournalCache();
	}

	invalidateFile(path: string, descendants = false): void {
		this.memoCache.invalidate(path, descendants);
		this.journalCache?.invalidate(path, descendants);
	}

	async loadDailyNotesConfig(): Promise<void> {
		const configPath = normalizePath(`${this.app.vault.configDir}/daily-notes.json`);
		try {
			const raw = await this.app.vault.adapter.read(configPath);
			const parsed = JSON.parse(raw) as Partial<DailyNotesConfig>;
			this.dailyNotesConfig = {
				folder: (parsed.folder ?? "").trim(),
				format: (parsed.format ?? "YYYY-MM-DD").trim(),
				template: parsed.template,
			};
		} catch (error) {
			this.dailyNotesConfig = null;
			console.error("Failed to read daily-notes config", error);
		}
	}

	getDailyNotesFolder(): string {
		return this.dailyNotesConfig?.folder ?? "";
	}

	getDailyNotesFormat(): string {
		return this.dailyNotesConfig?.format?.trim() || "YYYY-MM-DD";
	}

	getMemoFolder(): string {
		return this.getSettings().memoFolder?.trim() || this.getDailyNotesFolder();
	}

	/** Exclude memoReadHeading from journal cards only when Memos and Journal share the same folder. */
	getJournalExcludedHeading(): string {
		const memoFolder = normalizeFolder(this.getMemoFolder());
		const journalFolder = normalizeFolder(this.getDailyNotesFolder());
		return memoFolder === journalFolder ? (this.getSettings().memoReadHeading ?? "").trim() : "";
	}

	private getMemoDateFormat(): string {
		return this.getSettings().memoFolder?.trim() ? "YYYY-MM-DD" : this.dailyNotesConfig?.format ?? "YYYY-MM-DD";
	}

	private getYearlyNotePath(date: Date): string {
		const folder = this.getMemoFolder();
		const year = String(date.getUTCFullYear());
		return normalizePath(folder ? `${folder}/${year}.md` : `${year}.md`);
	}

	getTodayDailyNotePath(timestamp = new Date()): string {
		const settings = this.getSettings();
		const now = captureDate(timestamp, settings.captureTimezone);
		if (settings.memoStoreMode === "yearly") {
			return this.getYearlyNotePath(now);
		}
		const folder = this.getMemoFolder();
		const fileName = formatDateByPattern(now, this.getMemoDateFormat());
		return normalizePath(folder ? `${folder}/${fileName}.md` : `${fileName}.md`);
	}

	getJournalDate(day?: string, timestamp = new Date(), timezone = this.justwriteConfigCache?.value.timezone): Date {
		const wall = captureDate(timestamp, this.getSettings().captureTimezone || timezone);
		if (!day) return wall;

		// The calendar day is already in the capture timezone. Only borrow the clock.
		const selected = new Date(day + "T00:00:00Z");
		if (selected.toISOString().slice(0, 10) !== day) throw new Error("Invalid journal date");
		selected.setUTCHours(wall.getUTCHours(), wall.getUTCMinutes(), wall.getUTCSeconds());
		return selected;
	}

	getJournalNotePath(date: Date): string {
		const folder = normalizeFolder(this.getDailyNotesFolder());
		const fileName = formatDateByPattern(date, this.getDailyNotesFormat());
		return normalizePath(folder ? `${folder}/${fileName}.md` : `${fileName}.md`);
	}

	async loadJustwriteConfig(): Promise<JustwriteJournalConfig> {
		const folder = normalizeFolder(this.getDailyNotesFolder());
		const candidates = folder && folder !== "Journal"
			? [normalizePath(`${folder}/_justwrite_config.md`), "Journal/_justwrite_config.md"]
			: ["Journal/_justwrite_config.md"];
		let file: TFile | null = null;
		for (const candidate of candidates) {
			const found = this.app.vault.getAbstractFileByPath(candidate);
			if (found instanceof TFile) {
				file = found;
				break;
			}
		}
		if (!file) {
			this.justwriteConfigCache = null;
			return parseJustwriteConfig("");
		}
		const cached = this.justwriteConfigCache;
		if (cached && cached.path === file.path && cached.mtime === file.stat.mtime && cached.size === file.stat.size) {
			return cached.value;
		}
		try {
			const raw = await this.app.vault.cachedRead(file);
			const value = parseJustwriteConfig(raw);
			this.justwriteConfigCache = { path: file.path, mtime: file.stat.mtime, size: file.stat.size, value };
			return value;
		} catch {
			return parseJustwriteConfig("");
		}
	}

	async readMemos(): Promise<MemoEntry[]> {
		const rawFolder = this.getMemoFolder().trim();
		if (!rawFolder) return [];
		const settings = this.getSettings();
		const folder = normalizeFolder(rawFolder);
		const readMode = settings.memoReadMode ?? "all";
		const heading = settings.memoReadHeading ?? "";
		const timestampFormat = settings.timestampFormat ?? "HH:mm";
		const excludedFilePath = settings.boundFilePath || undefined;
		const files: TFile[] = [];

		collectMarkdownFiles(this.app, folder, (file) => {
			if (file.path !== excludedFilePath && matchesReadMode(file.path, readMode)) {
				files.push(file);
			}
		});

		this.memoCache.prune(new Set(files.map((file) => file.path)));
		if (!files.length) return [];

		const cacheKey = `${timestampFormat}\u0000${heading}`;
		const results = await runBoundedWorkers<TFile, MemoEntry[]>(
			files,
			(file) => {
				const value = this.memoCache.read(
					this.app,
					file,
					cacheKey,
					(content) => (isYearlyFile(file)
						? parseYearlyNoteToMemos(file, content, timestampFormat)
						: parseDailyNoteToMemos(file, content, timestampFormat, heading)),
					(memos) => 128 + memos.reduce((sum, memo) => sum + memo.content.length * 2 + 256, 0),
				);
				return value;
			},
			[],
		);
		return results.flat();
	}

	async readJournalEntries(): Promise<MemoEntry[]> {
		const settings = this.getSettings();
		const folder = normalizeFolder(this.getDailyNotesFolder());
		const dateFormat = this.getDailyNotesFormat();
		const excludedHeading = this.getJournalExcludedHeading().trim();
		const excludedFilePath = settings.boundFilePath || undefined;
		const targets: Array<{ file: TFile; dayKey: string }> = [];

		collectMarkdownFiles(this.app, folder, (file) => {
			if (file.path === excludedFilePath) return;
			const dayKey = extractJournalDayKeyFromPath(file.path, folder, dateFormat);
			if (dayKey) targets.push({ file, dayKey });
		});

		const cache = this.getJournalCache();
		cache.prune(new Set(targets.map((item) => item.file.path)));
		if (!targets.length) return [];

		const results = await runBoundedWorkers<{ file: TFile; dayKey: string }, MemoEntry | null>(
			targets,
			(target) => {
				const key = `${target.dayKey}\u0000${excludedHeading}`;
				const value = cache.read(
					this.app,
					target.file,
					key,
					(content) => parseDailyNoteToJournal(target.file, content, target.dayKey, excludedHeading),
					(parsed) => (parsed ? 256 + parsed.content.length * 2 : 128),
				);
				return value;
			},
			null,
		);

		const entries: MemoEntry[] = [];
		for (const entry of results) {
			if (entry) entries.push(entry);
		}
		return entries;
	}

	async readEntries(mode: StreamSourceMode): Promise<MemoEntry[]> {
		if (mode === "memos") return this.readMemos();
		if (mode === "journal") return this.readJournalEntries();
		const [memos, journals] = await Promise.all([this.readMemos(), this.readJournalEntries()]);
		return [...memos, ...journals];
	}

	/**
	 * Invalidate affected caches for a vault create/modify/delete/rename event and
	 * report whether any open view should refresh.
	 */
	handleVaultChange(
		file: unknown,
		oldPath: string | undefined,
		options: { hasOpenJournalView: boolean },
	): boolean {
		if (!(file instanceof TFile || file instanceof TFolder)) {
			return false;
		}
		const isFolder = file instanceof TFolder;
		let justwriteConfigChanged = false;
		if (this.justwriteConfigCache && (
			file.path === this.justwriteConfigCache.path ||
			oldPath === this.justwriteConfigCache.path ||
			(isFolder && this.justwriteConfigCache.path.startsWith(`${file.path}/`))
		)) {
			this.justwriteConfigCache = null;
			justwriteConfigChanged = true;
		}
		this.invalidateFile(file.path, isFolder);
		if (oldPath) {
			this.invalidateFile(oldPath, isFolder);
		}

		const settings = this.getSettings();
		const memoFolder = normalizeFolder(this.getMemoFolder());
		const memoRelevant = (path: string): boolean => isFolder
			? !memoFolder || path === memoFolder || path.startsWith(`${memoFolder}/`) || memoFolder.startsWith(`${path}/`)
			: isMemoStorePath(path, memoFolder, settings.memoReadMode) && path !== settings.boundFilePath;
		const matchesMemo = memoRelevant(file.path) || (Boolean(oldPath) && memoRelevant(oldPath!));

		let matchesJournal = false;
		if (!matchesMemo && options.hasOpenJournalView) {
			const journalFolder = normalizeFolder(this.getDailyNotesFolder());
			const journalFormat = this.getDailyNotesFormat();
			const journalRelevant = (path: string): boolean => isFolder
				? !journalFolder || path === journalFolder || path.startsWith(`${journalFolder}/`) || journalFolder.startsWith(`${path}/`)
				: isJournalStorePath(path, journalFolder, journalFormat) && path !== settings.boundFilePath;
			matchesJournal = justwriteConfigChanged || journalRelevant(file.path) || (Boolean(oldPath) && journalRelevant(oldPath!));
		}

		return matchesMemo || matchesJournal;
	}

	async captureMemo(content: string, timestamp = new Date()): Promise<CapturedMemo | null> {
		const normalized = normalizeMemoBody(content);
		if (!normalized) return null;

		const settings = this.getSettings();
		const now = captureDate(timestamp, settings.captureTimezone);
		const timestampLabel = formatTimeByPattern(now, settings.timestampFormat);
		const payload = serializeMemoBlock(normalized, timestampLabel);

		let filePath: string;
		let section: CaptureSection;
		let template = (): Promise<string> => Promise.resolve("");
		if (settings.memoStoreMode === "yearly") {
			filePath = this.getYearlyNotePath(now);
			section = {
				mode: "yearly",
				year: String(now.getUTCFullYear()),
				heading: getYearlyDayHeading(now),
			};
		} else {
			const useTemplate = !settings.memoFolder?.trim();
			if (useTemplate) await this.loadDailyNotesConfig();
			const folder = this.getMemoFolder();
			const fileName = formatDateByPattern(now, this.getMemoDateFormat());
			filePath = normalizePath(folder ? `${folder}/${fileName}.md` : `${fileName}.md`);
			section = { mode: "daily", heading: (settings.memoStoreHeading ?? "").trim() };
			if (useTemplate) {
				const templatePath = this.dailyNotesConfig?.template;
				template = async () => renderDailyNoteTemplate(await readDailyNoteTemplate(this.app, templatePath), now, fileName, true);
			}
		}

		this.invalidateFile(filePath);
		await createOrProcessNote(
			this.app.vault,
			filePath,
			(raw) => insertCapturedMemo(raw, payload, section),
			template,
		);
		return { filePath, payload, section };
	}

	async undoCapturedMemo(capture: CapturedMemo): Promise<"ok" | "not_found" | "conflict"> {
		const file = this.app.vault.getAbstractFileByPath(capture.filePath);
		if (!(file instanceof TFile)) return "not_found";

		let removed = false;
		await this.app.vault.process(file, (raw) => {
			const next = removeCapturedMemo(raw, capture);
			removed = next !== null;
			return next ?? raw;
		});
		if (!removed) return "conflict";
		this.invalidateFile(file.path);
		return "ok";
	}

	async captureJournal(
		concept: JournalConcept,
		content: string,
		timestamp = new Date(),
		day?: string,
	): Promise<string | null> {
		const normalized = normalizeMemoBody(content);
		if (!normalized) return null;

		const config = await this.loadJustwriteConfig();
		const now = this.getJournalDate(day, timestamp, config.timezone);
		const timeLabel = formatTimeByPattern(now, "HH:mm");
		const { items, separator } = formatJournalEntryLines(concept, normalized, timeLabel);
		if (!items.length) return null;

		const heading = resolveJournalHeading(concept, config);
		const file = await this.writeJournalNote(now, (raw) => insertJournalEntry(raw, heading, items, separator));
		return file.path;
	}

	async ensureJournalNote(day?: string, timestamp = new Date()): Promise<TFile> {
		await this.loadDailyNotesConfig();
		const config = await this.loadJustwriteConfig();
		return this.writeJournalNote(this.getJournalDate(day, timestamp, config.timezone), null);
	}

	private async writeJournalNote(now: Date, transform: ((raw: string) => string) | null): Promise<TFile> {
		const filePath = this.getJournalNotePath(now);
		if (transform) this.invalidateFile(filePath);
		const fileName = formatDateByPattern(now, this.getDailyNotesFormat());
		const templatePath = this.dailyNotesConfig?.template;
		const template = async (): Promise<string> => (
			templatePath
				? renderDailyNoteTemplate(await readDailyNoteTemplate(this.app, templatePath), now, fileName, true)
				: ""
		);
		return createOrProcessNote(this.app.vault, filePath, transform, template);
	}

	async updateMemo(memo: MemoEntry, nextContent: string): Promise<MutationStatus> {
		const normalized = normalizeMemoBody(nextContent);
		if (!normalized) return "empty";

		const file = this.app.vault.getAbstractFileByPath(memo.sourcePath);
		if (!(file instanceof TFile)) return "not_found";

		const timestampFormat = this.getSettings().timestampFormat;
		let saved = false;
		await this.app.vault.process(file, (raw) => {
			const next = transformMemoContent(
				raw,
				memo,
				timestampFormat,
				(parsedBlock) => serializeMemoBlock(normalized, parsedBlock.timestampLabel, {
					deletedAt: parsedBlock.deletedAt,
					archivedAt: parsedBlock.archivedAt,
					pinnedAt: parsedBlock.pinnedAt,
				}),
			);
			saved = next !== null;
			return next ?? raw;
		});
		if (!saved) return "conflict";
		this.invalidateFile(memo.sourcePath);
		return "ok";
	}

	async updateMemoStatus(memo: MemoEntry, key: MemoStatusKey, enabled: boolean): Promise<"ok" | "not_found" | "conflict"> {
		const file = this.app.vault.getAbstractFileByPath(memo.sourcePath);
		if (!(file instanceof TFile)) return "not_found";

		const timestampFormat = this.getSettings().timestampFormat;
		let saved = false;
		await this.app.vault.process(file, (raw) => {
			const next = transformMemoContent(raw, memo, timestampFormat, (parsedBlock) => {
				if (
					parsedBlock.deletedAt !== memo.deletedAt ||
					parsedBlock.archivedAt !== memo.archivedAt ||
					parsedBlock.pinnedAt !== memo.pinnedAt
				) {
					return null;
				}
				const nextStatus = buildNextMemoStatus(parsedBlock, key, enabled);
				return serializeMemoBlock(parsedBlock.content, parsedBlock.timestampLabel, nextStatus);
			});
			saved = next !== null;
			return next ?? raw;
		});
		if (!saved) return "conflict";
		this.invalidateFile(memo.sourcePath);
		return "ok";
	}

	async updateJournal(entry: MemoEntry, nextContent: string): Promise<MutationStatus> {
		if (entry.kind !== "journal") return "conflict";
		const normalized = normalizeMemoBody(nextContent);
		if (!normalized) return "empty";

		const file = this.app.vault.getAbstractFileByPath(entry.sourcePath);
		if (!(file instanceof TFile)) return "not_found";

		const excludedHeading = this.getJournalExcludedHeading();
		let saved = false;
		await this.app.vault.process(file, (raw) => {
			const next = replaceJournalBody(raw, entry.content, normalized, excludedHeading);
			saved = next !== null;
			return next ?? raw;
		});
		if (!saved) return "conflict";
		this.invalidateFile(entry.sourcePath);
		return "ok";
	}

	async permanentlyDeleteMemos(memos: MemoEntry[]): Promise<"ok" | "conflict"> {
		const memoGroups = new Map<string, MemoEntry[]>();
		for (const memo of memos) {
			const currentGroup = memoGroups.get(memo.sourcePath) ?? [];
			currentGroup.push(memo);
			memoGroups.set(memo.sourcePath, currentGroup);
		}
		const timestampFormat = this.getSettings().timestampFormat;

		for (const [sourcePath, groupMemos] of memoGroups.entries()) {
			const file = this.app.vault.getAbstractFileByPath(sourcePath);
			if (!(file instanceof TFile)) continue;
			let ok = false;
			await this.app.vault.process(file, (raw) => {
				const next = removeMarkedMemoContent(raw, groupMemos, timestampFormat);
				if (next === null) return raw;
				ok = true;
				return next;
			});
			if (!ok) return "conflict";
			this.invalidateFile(sourcePath);
		}
		return "ok";
	}

	/**
	 * Atomically ensure the paragraph ending at `normalizedOffset` (LF-normalized offset)
	 * carries an Obsidian block ID (`^id`), preserving original CRLF/LF bytes and invalidating caches.
	 */
	async ensureParagraphBlockId(
		path: string,
		normalizedOffset: number,
		createId: (usedIds: string[]) => string,
	): Promise<{ status: "ok"; blockId: string } | { status: "not_found" } | { status: "out_of_range" }> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) {
			return { status: "not_found" };
		}
		if (normalizedOffset < 0) {
			return { status: "out_of_range" };
		}

		let resolvedId: string | null = null;
		let mutated = false;
		await this.app.vault.process(file, (raw) => {
			let rawOffset = 0;
			let normPos = 0;
			while (normPos < normalizedOffset && rawOffset < raw.length) {
				if (raw[rawOffset] === "\r" && raw[rawOffset + 1] === "\n") {
					rawOffset += 2;
				} else {
					rawOffset += 1;
				}
				normPos += 1;
			}
			if (normPos !== normalizedOffset) {
				return raw;
			}

			const lineStart = raw.lastIndexOf("\n", Math.max(0, rawOffset - 1)) + 1;
			const existingOnLine = raw.slice(lineStart, rawOffset).match(BLOCK_ID_TRAILING_RE);
			if (existingOnLine?.[1]) {
				resolvedId = existingOnLine[1];
				return raw;
			}

			const usedIds = new Set<string>(Object.keys(this.app.metadataCache?.getFileCache(file)?.blocks ?? {}));
			for (const match of raw.matchAll(BLOCK_ID_INLINE_RE)) {
				if (match[1]) usedIds.add(match[1]);
			}
			const generated = createId([...usedIds]);
			resolvedId = generated;
			mutated = true;
			return `${raw.slice(0, rawOffset)} ^${generated}${raw.slice(rawOffset)}`;
		});

		if (!resolvedId) {
			return { status: "out_of_range" };
		}
		if (mutated) {
			this.invalidateFile(file.path);
		}
		return { status: "ok", blockId: resolvedId };
	}

	/** Resolve attachment files referenced by `memos` and flag any still referenced by `remainingMemos`. */
	collectDeletableAttachments(memos: MemoEntry[], remainingMemos: MemoEntry[]): DeletableAttachment[] {
		const resolveFile = (target: string, sourcePath: string): TFile | null => {
			const cleanTarget = target.split("#")[0]?.trim();
			if (!cleanTarget) return null;
			const direct = this.app.vault.getAbstractFileByPath(cleanTarget);
			if (direct instanceof TFile) return direct;
			return this.app.metadataCache.getFirstLinkpathDest(cleanTarget, sourcePath);
		};

		const remainingPaths = new Set<string>();
		for (const memo of remainingMemos) {
			for (const target of collectAttachmentEmbedTargets(memo.content)) {
				const file = resolveFile(target, memo.sourcePath);
				if (file) remainingPaths.add(file.path);
			}
		}

		const byPath = new Map<string, DeletableAttachment>();
		for (const memo of memos) {
			for (const target of collectAttachmentEmbedTargets(memo.content)) {
				const file = resolveFile(target, memo.sourcePath);
				if (!file || byPath.has(file.path)) continue;
				byPath.set(file.path, { file, referencedElsewhere: remainingPaths.has(file.path) });
			}
		}
		return [...byPath.values()];
	}
}
