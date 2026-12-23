import type { App, Plugin } from "obsidian";
import type { MemosPluginSettings, StreamSourceMode } from "../types";
import { normalizeBoundPath, normalizeFolderPath } from "../utils/path";
import { DEFAULT_WECHAT_SETTINGS } from "../wechat/types";
import { loadCompatibleSettings } from "./legacyMigration";

export const DEFAULT_SETTINGS: MemosPluginSettings = {
	mobileShowButton: true,
	mobileOpenOnStartup: false,
	boundFilePath: "",
	displayName: "",
	timestampFormat: "HH:mm",
	captureTimezone: "",
	memoFolder: "",
	memoStoreMode: "daily",
	memoStoreHeading: "",
	memoReadMode: "all",
	memoReadHeading: "",
	defaultSourceMode: "memos",
	shareTitle: "",
	imageEmbedStyle: "wikilink",
	wechat: { ...DEFAULT_WECHAT_SETTINGS },
};

/**
 * Validates and normalizes a vault-relative memo folder.
 * Returns null if the folder contains traversal or hidden/illegal segments.
 */
export function validateMemoFolder(value: string): string | null {
	const folder = normalizeFolderPath(value);
	if (!folder) return "";
	if (
		folder.split("/").some((part) => part === ".." || part === "." || part.startsWith("."))
		|| /[\\\r\n\0]/.test(folder)
	) {
		return null;
	}
	return folder;
}

/**
 * Validates an IANA timezone string (empty means system local timezone).
 * Returns null when the timezone identifier is invalid.
 */
export function validateCaptureTimezone(value: string): string | null {
	const zone = value.trim();
	if (!zone) return "";
	try {
		new Intl.DateTimeFormat("en", { timeZone: zone }).format(new Date());
		return zone;
	} catch {
		return null;
	}
}

export function normalizeTimestampFormat(format: string | undefined): string {
	const trimmed = (format ?? "").trim();
	if (!trimmed) return "HH:mm";
	const hh = trimmed.match(/HH/g)?.length ?? 0;
	const mm = trimmed.match(/mm/g)?.length ?? 0;
	const ss = trimmed.match(/ss/g)?.length ?? 0;
	if (hh !== 1 || mm !== 1 || ss > 1) return "HH:mm";
	return trimmed;
}

/**
 * Normalizes and validates raw persisted settings so disk loads and settings-tab edits
 * enforce the exact same invariants.
 */
export function normalizeLoadedSettings(raw: Record<string, unknown> | null | undefined): MemosPluginSettings {
	const rawData = (raw ?? {}) as Partial<MemosPluginSettings> & {
		boundFilePaths?: string[];
		maxMemos?: number;
	};
	const { boundFilePaths, wechat: rawWechat, ...restData } = rawData;
	delete restData.maxMemos;

	const migratedBoundFilePath =
		restData.boundFilePath
		?? (Array.isArray(boundFilePaths) && boundFilePaths.length ? boundFilePaths[0] : "");
	const merged = Object.assign({}, DEFAULT_SETTINGS, restData, {
		boundFilePath: migratedBoundFilePath,
	});

	const defaultSourceMode: StreamSourceMode =
		merged.defaultSourceMode === "journal" || merged.defaultSourceMode === "all"
			? merged.defaultSourceMode
			: "memos";
	const validatedFolder = validateMemoFolder(typeof merged.memoFolder === "string" ? merged.memoFolder : "");
	const validatedTimezone = validateCaptureTimezone(typeof merged.captureTimezone === "string" ? merged.captureTimezone : "");

	return {
		...merged,
		mobileShowButton: merged.mobileShowButton !== false,
		mobileOpenOnStartup: merged.mobileOpenOnStartup === true,
		defaultSourceMode,
		memoFolder: validatedFolder ?? "",
		captureTimezone: validatedTimezone ?? "",
		timestampFormat: normalizeTimestampFormat(typeof merged.timestampFormat === "string" ? merged.timestampFormat : ""),
		boundFilePath: normalizeBoundPath(typeof merged.boundFilePath === "string" ? merged.boundFilePath : ""),
		imageEmbedStyle: merged.imageEmbedStyle === "markdown" ? "markdown" : "wikilink",
		wechat: { ...DEFAULT_WECHAT_SETTINGS, ...(rawWechat ?? {}) },
	};
}

/** Deep settings loader: migrates legacy storage once, applies defaults, and enforces all invariants. */
export async function loadValidatedSettings(app: App, plugin: Plugin): Promise<MemosPluginSettings> {
	const rawData = await loadCompatibleSettings(app, plugin);
	return normalizeLoadedSettings(rawData);
}
