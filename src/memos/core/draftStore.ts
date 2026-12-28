import type { App } from "obsidian";
import type { MemoEntry } from "../../types";
import { readDeviceStorage, writeDeviceStorage } from "../../utils/deviceStorage";

export const COMPOSER_DRAFT_KEY_PREFIX = "justwrite-view:draft:composer:";
export const INLINE_EDIT_DRAFT_KEY_PREFIX = "justwrite-view:draft:inline:";
export const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const STORAGE_OPTS = { scopeFallbackByAppId: true } as const;

export type DraftScope = "main" | "sidebar";

export interface ComposerDraft {
	value: string;
	journalDay?: string;
	updatedAt: number;
}

export interface InlineEditDraft {
	editingId: string;
	sourcePath: string;
	kind: MemoEntry["kind"];
	value: string;
	originalContent: string;
	updatedAt: number;
}

function readRawStorage(key: string, app?: App): unknown {
	return readDeviceStorage(key, app, STORAGE_OPTS);
}

function writeRawStorage(key: string, serialized: string | null, app?: App): void {
	writeDeviceStorage(key, serialized, app, STORAGE_OPTS);
}

function parseStoredObject(raw: unknown): Record<string, unknown> | null {
	if (typeof raw === "string") {
		if (!raw.trim()) return null;
		try {
			const parsed: unknown = JSON.parse(raw);
			return parsed && typeof parsed === "object" && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: null;
		} catch {
			return null;
		}
	}
	if (raw && typeof raw === "object" && !Array.isArray(raw)) {
		return raw as Record<string, unknown>;
	}
	return null;
}

function isExpired(updatedAt: number, now: number): boolean {
	return !Number.isFinite(updatedAt) || now - updatedAt > DRAFT_TTL_MS;
}

export function loadComposerDraft(app: App | undefined, scope: DraftScope, now = Date.now()): ComposerDraft | null {
	const key = `${COMPOSER_DRAFT_KEY_PREFIX}${scope}`;
	const data = parseStoredObject(readRawStorage(key, app));
	if (!data) return null;
	const value = typeof data.value === "string" ? data.value : "";
	const updatedAt = typeof data.updatedAt === "number" ? data.updatedAt : now;
	if (!value.trim() || isExpired(updatedAt, now)) {
		writeRawStorage(key, null, app);
		return null;
	}
	const journalDay = typeof data.journalDay === "string" && ISO_DAY_RE.test(data.journalDay)
		? data.journalDay
		: undefined;
	return { value, journalDay, updatedAt };
}

export function saveComposerDraft(
	app: App | undefined,
	scope: DraftScope,
	draft: { value: string; journalDay?: string } | null,
	now = Date.now(),
): void {
	const key = `${COMPOSER_DRAFT_KEY_PREFIX}${scope}`;
	if (!draft || !draft.value.trim()) {
		writeRawStorage(key, null, app);
		return;
	}
	const payload: ComposerDraft = {
		value: draft.value,
		...(draft.journalDay && ISO_DAY_RE.test(draft.journalDay) ? { journalDay: draft.journalDay } : {}),
		updatedAt: now,
	};
	writeRawStorage(key, JSON.stringify(payload), app);
}

export function loadInlineEditDraft(app: App | undefined, scope: DraftScope, now = Date.now()): InlineEditDraft | null {
	const key = `${INLINE_EDIT_DRAFT_KEY_PREFIX}${scope}`;
	const data = parseStoredObject(readRawStorage(key, app));
	if (!data) return null;
	const editingId = typeof data.editingId === "string" ? data.editingId : "";
	const sourcePath = typeof data.sourcePath === "string" ? data.sourcePath : "";
	const kind = data.kind === "journal" ? "journal" : data.kind === "memo" ? "memo" : null;
	const value = typeof data.value === "string" ? data.value : "";
	const originalContent = typeof data.originalContent === "string" ? data.originalContent : "";
	const updatedAt = typeof data.updatedAt === "number" ? data.updatedAt : now;
	if (!editingId || !kind || !value.trim() || value === originalContent || isExpired(updatedAt, now)) {
		writeRawStorage(key, null, app);
		return null;
	}
	return { editingId, sourcePath, kind, value, originalContent, updatedAt };
}

export function saveInlineEditDraft(
	app: App | undefined,
	scope: DraftScope,
	draft: Omit<InlineEditDraft, "updatedAt"> | null,
	now = Date.now(),
): void {
	const key = `${INLINE_EDIT_DRAFT_KEY_PREFIX}${scope}`;
	if (!draft || !draft.editingId || !draft.value.trim() || draft.value === draft.originalContent) {
		writeRawStorage(key, null, app);
		return;
	}
	const payload: InlineEditDraft = {
		editingId: draft.editingId,
		sourcePath: draft.sourcePath,
		kind: draft.kind,
		value: draft.value,
		originalContent: draft.originalContent,
		updatedAt: now,
	};
	writeRawStorage(key, JSON.stringify(payload), app);
}
