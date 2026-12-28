import type { App } from "obsidian";

interface LocalStorageApp {
	appId?: string;
	loadLocalStorage?: (key: string) => unknown;
	saveLocalStorage?: (key: string, data: unknown) => void;
}

export interface DeviceStorageOptions {
	/** Append `app.appId` when falling back to `window.localStorage` so multiple vaults never collide. */
	scopeFallbackByAppId?: boolean;
}

function resolveFallbackKey(key: string, app?: App, options?: DeviceStorageOptions): string {
	if (!options?.scopeFallbackByAppId) return key;
	const appId = (app as (App & LocalStorageApp) | undefined)?.appId;
	return appId ? `${key}:${appId}` : key;
}

/**
 * Shared per-device local storage adapter over Obsidian's `loadLocalStorage` / `saveLocalStorage`
 * with safe `window.localStorage` fallback and symmetric cleanup.
 * Used by both local draft persistence and per-device E-ink mode.
 */
export function readDeviceStorage(
	key: string,
	app?: App,
	options?: DeviceStorageOptions,
): unknown {
	try {
		const localApp = app as (App & LocalStorageApp) | undefined;
		if (typeof localApp?.loadLocalStorage === "function") {
			const raw: unknown = localApp.loadLocalStorage(key);
			return raw === undefined || raw === "" ? null : raw;
		}
	} catch {
		// Fall through to window.localStorage.
	}
	try {
		if (typeof window !== "undefined") {
			return window.localStorage?.getItem(resolveFallbackKey(key, app, options)) ?? null;
		}
	} catch {
		// Ignore storage errors in restricted environments.
	}
	return null;
}

export function writeDeviceStorage(
	key: string,
	value: string | null,
	app?: App,
	options?: DeviceStorageOptions,
): void {
	let saved = false;
	try {
		const localApp = app as (App & LocalStorageApp) | undefined;
		if (typeof localApp?.saveLocalStorage === "function") {
			localApp.saveLocalStorage(key, value);
			saved = true;
		}
	} catch {
		// Fall through to window.localStorage.
	}
	if (!saved || value === null) {
		try {
			if (typeof window !== "undefined") {
				const fallbackKey = resolveFallbackKey(key, app, options);
				if (value === null) window.localStorage?.removeItem(fallbackKey);
				else window.localStorage?.setItem(fallbackKey, value);
			}
		} catch {
			// Ignore storage errors in restricted environments.
		}
	}
}
