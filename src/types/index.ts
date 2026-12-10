import type { WechatSettings } from "../wechat/types";

// Stable workspace compatibility keys, independent of the new plugin manifest ID.
export const VIEW_TYPE_MEMOS = "memos-view";
export const VIEW_TYPE_MEMOS_SIDEBAR = "memos-view-sidebar";

export interface MemosPluginSettings {
	boundFilePath: string;
	displayName: string;
	timestampFormat: string;
	captureTimezone: string;
	memoFolder: string;
	memoStoreMode: "daily" | "yearly";
	memoStoreHeading: string;
	memoReadMode: "all" | "daily" | "yearly";
	memoReadHeading: string;
	shareTitle: string;
	imageEmbedStyle: "wikilink" | "markdown";
	wechat: WechatSettings;
}

export interface MemoEntry {
	/** Exact source section captured by the reader; prevents cross-section edits. */
	sourceSection?: string;
	id: string;
	content: string;
	sourcePath: string;
	sourceBasename: string;
	sourceIndex: number;
	sourceLine: number;
	tags: string[];
	createdAt: number;
	createdLabel: string;
	updatedAt: number;
	dayKey: string;
	deletedAt: string | null;
	archivedAt: string | null;
	pinnedAt: string | null;
}

export interface MemosViewState extends Record<string, unknown> {
	boundFilePath?: string;
}

export interface DailyNotesConfig {
	folder: string;
	format: string;
	template?: string;
}
