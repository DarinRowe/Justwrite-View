import type { App, Plugin } from "obsidian";
import { normalizePath } from "obsidian";
import type { MemosPluginSettings, StreamSourceMode } from "../types";
import { normalizeBoundPath, normalizeFolderPath } from "../utils/path";
import { DEFAULT_WECHAT_SETTINGS, type WechatSettings } from "../wechat/types";

export const PLUGIN_ID = "justwrite-view";
export const LEGACY_PLUGIN_ID = "memos-view";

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

export interface SettingsChangeEffects {
	changed: boolean;
	invalid?: boolean;
	refreshViews: boolean;
	updateHeaders: boolean;
	redrawTab: boolean;
	refreshMobileEntry: boolean;
}

export interface SettingsStoreHost {
	getApp: () => App;
	loadData: () => Promise<unknown>;
	saveData: (data: MemosPluginSettings) => Promise<void>;
	onEffects?: (effects: SettingsChangeEffects) => void | Promise<void>;
}

const NO_EFFECTS: SettingsChangeEffects = {
	changed: false,
	refreshViews: false,
	updateHeaders: false,
	redrawTab: false,
	refreshMobileEntry: false,
};

function settingsObject(value: unknown, path: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`Invalid settings object in ${path}; the file has been preserved.`);
	}
	return value as Record<string, unknown>;
}

/** Import once from legacy memos-view storage without rewriting either an existing new config or the old one. */
export async function loadCompatibleSettings(
	app: App,
	plugin: Pick<Plugin, "loadData" | "saveData">,
): Promise<Record<string, unknown>> {
	const adapter = app.vault.adapter;
	const directory = normalizePath(`${app.vault.configDir}/plugins`);
	const currentPath = `${directory}/${PLUGIN_ID}/data.json`;
	const legacyPath = `${directory}/${LEGACY_PLUGIN_ID}/data.json`;
	const current: unknown = await plugin.loadData();
	if (current !== null && current !== undefined) return settingsObject(current, currentPath);
	// A corrupt/null new file must never be silently replaced with old settings.
	if (await adapter.exists(currentPath)) throw new Error(`Cannot load settings from ${currentPath}; the file has been preserved.`);
	if (!await adapter.exists(legacyPath)) return {};
	const legacy: unknown = JSON.parse(await adapter.read(legacyPath));
	const settings = settingsObject(legacy, legacyPath);
	// Recheck after the read: another session may have just saved the new settings.
	if (await adapter.exists(currentPath)) {
		const saved: unknown = JSON.parse(await adapter.read(currentPath));
		return settingsObject(saved, currentPath);
	}
	// Preserve the WeChat receive cursor/deduplication state before settings enable it.
	const legacyState = `${directory}/${LEGACY_PLUGIN_ID}/wechat-state.json`;
	const currentState = `${directory}/${PLUGIN_ID}/wechat-state.json`;
	if (await adapter.exists(legacyState) && !await adapter.exists(currentState)) {
		const stateText = await adapter.read(legacyState);
		settingsObject(JSON.parse(stateText) as unknown, legacyState);
		if (!await adapter.exists(currentState)) await adapter.write(currentState, stateText);
	}
	await plugin.saveData(settings);
	return settings;
}

/**
 * Validates and normalizes a vault-relative folder path.
 * Returns null if the folder contains traversal or hidden/illegal segments.
 */
export function validateVaultFolder(value: string): string | null {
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

export const validateMemoFolder = validateVaultFolder;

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

function normalizeDefaultSourceMode(value: unknown): StreamSourceMode {
	return value === "journal" || value === "all" ? value : "memos";
}

function normalizeMemoStoreMode(value: unknown): "daily" | "yearly" {
	return value === "yearly" ? "yearly" : "daily";
}

function normalizeMemoReadMode(value: unknown): "all" | "daily" | "yearly" {
	return value === "daily" || value === "yearly" ? value : "all";
}

function normalizeImageEmbedStyle(value: unknown): "wikilink" | "markdown" {
	return value === "markdown" ? "markdown" : "wikilink";
}

function normalizeWechatSettings(rawWechat: Partial<WechatSettings> | undefined): WechatSettings {
	const merged: WechatSettings = { ...DEFAULT_WECHAT_SETTINGS, ...(rawWechat ?? {}) };
	const attachmentFolder = validateVaultFolder(typeof merged.attachmentFolder === "string" ? merged.attachmentFolder : "");
	const articleFolder = validateVaultFolder(typeof merged.articleFolder === "string" ? merged.articleFolder : "");
	return {
		...merged,
		attachmentFolder: attachmentFolder ?? DEFAULT_WECHAT_SETTINGS.attachmentFolder,
		articleFolder: articleFolder ?? DEFAULT_WECHAT_SETTINGS.articleFolder,
		clipConfirmKeyword: typeof merged.clipConfirmKeyword === "string" ? merged.clipConfirmKeyword.trim() : DEFAULT_WECHAT_SETTINGS.clipConfirmKeyword,
	};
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

	const validatedFolder = validateVaultFolder(typeof merged.memoFolder === "string" ? merged.memoFolder : "");
	const validatedTimezone = validateCaptureTimezone(typeof merged.captureTimezone === "string" ? merged.captureTimezone : "");

	return {
		...merged,
		mobileShowButton: merged.mobileShowButton !== false,
		mobileOpenOnStartup: merged.mobileOpenOnStartup === true,
		displayName: typeof merged.displayName === "string" ? merged.displayName.trim() : "",
		shareTitle: typeof merged.shareTitle === "string" ? merged.shareTitle.trim() : "",
		defaultSourceMode: normalizeDefaultSourceMode(merged.defaultSourceMode),
		memoFolder: validatedFolder ?? "",
		memoStoreMode: normalizeMemoStoreMode(merged.memoStoreMode),
		memoStoreHeading: typeof merged.memoStoreHeading === "string" ? merged.memoStoreHeading.trim() : "",
		memoReadMode: normalizeMemoReadMode(merged.memoReadMode),
		memoReadHeading: typeof merged.memoReadHeading === "string" ? merged.memoReadHeading.trim() : "",
		captureTimezone: validatedTimezone ?? "",
		timestampFormat: normalizeTimestampFormat(typeof merged.timestampFormat === "string" ? merged.timestampFormat : ""),
		boundFilePath: normalizeBoundPath(typeof merged.boundFilePath === "string" ? merged.boundFilePath : ""),
		imageEmbedStyle: normalizeImageEmbedStyle(merged.imageEmbedStyle),
		wechat: normalizeWechatSettings(rawWechat),
	};
}

/** Deep settings loader: migrates legacy storage once, applies defaults, and enforces all invariants. */
export async function loadValidatedSettings(app: App, plugin: Pick<Plugin, "loadData" | "saveData">): Promise<MemosPluginSettings> {
	const rawData = await loadCompatibleSettings(app, plugin);
	return normalizeLoadedSettings(rawData);
}

type TopLevelSettingKey = keyof Omit<MemosPluginSettings, "wechat">;

/**
 * Stateful SettingsStore owning legacy migration, load/edit invariant enforcement,
 * persistence, and change-impact notifications (view refresh, header update, tab redraw).
 */
export class SettingsStore {
	current: MemosPluginSettings = { ...DEFAULT_SETTINGS, wechat: { ...DEFAULT_WECHAT_SETTINGS } };
	private readonly host: SettingsStoreHost;

	constructor(host: SettingsStoreHost) {
		this.host = host;
	}

	async load(): Promise<MemosPluginSettings> {
		this.current = await loadValidatedSettings(this.host.getApp(), {
			loadData: () => this.host.loadData(),
			saveData: (data) => this.host.saveData(data as MemosPluginSettings),
		});
		return this.current;
	}

	async save(): Promise<void> {
		await this.host.saveData(this.current);
	}

	async update<K extends TopLevelSettingKey>(key: K, rawValue: unknown): Promise<SettingsChangeEffects> {
		const validated = this.validateTopLevelField(key, rawValue);
		if (!validated.ok) return { ...NO_EFFECTS, invalid: true };
		if (this.current[key] === validated.value) return { ...NO_EFFECTS };

		this.current[key] = validated.value;
		await this.save();

		const effects: SettingsChangeEffects = {
			changed: true,
			refreshViews:
				key === "displayName"
				|| key === "defaultSourceMode"
				|| key === "memoFolder"
				|| key === "timestampFormat"
				|| key === "boundFilePath"
				|| key === "memoStoreMode"
				|| key === "memoReadMode"
				|| key === "memoReadHeading",
			updateHeaders: key === "displayName",
			redrawTab: key === "memoStoreMode" || key === "memoReadMode",
			refreshMobileEntry: key === "mobileShowButton",
		};
		await this.host.onEffects?.(effects);
		return effects;
	}

	async updateWechat<K extends keyof WechatSettings>(key: K, rawValue: unknown): Promise<SettingsChangeEffects> {
		const validated = this.validateWechatField(key, rawValue);
		if (!validated.ok) return { ...NO_EFFECTS, invalid: true };
		if (this.current.wechat[key] === validated.value) return { ...NO_EFFECTS };

		this.current.wechat[key] = validated.value;
		await this.save();

		const effects: SettingsChangeEffects = { ...NO_EFFECTS, changed: true };
		await this.host.onEffects?.(effects);
		return effects;
	}

	private validateTopLevelField<K extends TopLevelSettingKey>(
		key: K,
		rawValue: unknown,
	): { ok: true; value: MemosPluginSettings[K] } | { ok: false } {
		if (key === "mobileShowButton" || key === "mobileOpenOnStartup") {
			return typeof rawValue === "boolean" ? { ok: true, value: rawValue as MemosPluginSettings[K] } : { ok: false };
		}
		if (typeof rawValue !== "string") return { ok: false };
		switch (key) {
			case "displayName":
			case "shareTitle":
			case "memoStoreHeading":
			case "memoReadHeading":
				return { ok: true, value: rawValue.trim() as MemosPluginSettings[K] };
			case "boundFilePath":
				return { ok: true, value: normalizeBoundPath(rawValue) as MemosPluginSettings[K] };
			case "memoFolder": {
				const folder = validateVaultFolder(rawValue);
				if (folder === null) return { ok: false };
				return { ok: true, value: folder as MemosPluginSettings[K] };
			}
			case "captureTimezone": {
				const zone = validateCaptureTimezone(rawValue);
				if (zone === null) return { ok: false };
				return { ok: true, value: zone as MemosPluginSettings[K] };
			}
			case "timestampFormat":
				return { ok: true, value: normalizeTimestampFormat(rawValue) as MemosPluginSettings[K] };
			case "defaultSourceMode":
				return { ok: true, value: normalizeDefaultSourceMode(rawValue) as MemosPluginSettings[K] };
			case "memoStoreMode":
				return { ok: true, value: normalizeMemoStoreMode(rawValue) as MemosPluginSettings[K] };
			case "memoReadMode":
				return { ok: true, value: normalizeMemoReadMode(rawValue) as MemosPluginSettings[K] };
			case "imageEmbedStyle":
				return { ok: true, value: normalizeImageEmbedStyle(rawValue) as MemosPluginSettings[K] };
			default:
				return { ok: false };
		}
	}

	private validateWechatField<K extends keyof WechatSettings>(
		key: K,
		rawValue: unknown,
	): { ok: true; value: WechatSettings[K] } | { ok: false } {
		if (key === "autoClipPureLink" || key === "localiseArticleImages" || key === "saveVoiceAudio" || key === "useMessageTime") {
			return typeof rawValue === "boolean" ? { ok: true, value: rawValue as WechatSettings[K] } : { ok: false };
		}
		if (typeof rawValue !== "string") return { ok: false };
		switch (key) {
			case "attachmentFolder":
			case "articleFolder": {
				const folder = validateVaultFolder(rawValue);
				if (folder === null) return { ok: false };
				return { ok: true, value: folder as WechatSettings[K] };
			}
			default:
				return { ok: true, value: rawValue.trim() as WechatSettings[K] };
		}
	}
}
