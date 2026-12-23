import type { App, Plugin } from "obsidian";

export const EINK_MODE_STORAGE_KEY = "justwrite-view:eink-mode";
export const EINK_MODE_BODY_CLASS = "justwrite-eink-mode";

interface LocalStorageApp {
	loadLocalStorage?: (key: string) => unknown;
	saveLocalStorage?: (key: string, data: unknown) => void;
}

export function loadLocalEinkMode(app?: App): boolean {
	try {
		const raw: unknown = (app as (App & LocalStorageApp) | undefined)?.loadLocalStorage?.(EINK_MODE_STORAGE_KEY);
		if (raw !== undefined && raw !== null) {
			return raw === true || raw === "1" || raw === "true";
		}
	} catch {
		// Fall through to window.localStorage.
	}
	try {
		const raw = window.localStorage?.getItem(EINK_MODE_STORAGE_KEY);
		return raw === "1" || raw === "true";
	} catch {
		return false;
	}
}

export function saveLocalEinkMode(enabled: boolean, app?: App): void {
	const value = enabled ? "1" : "0";
	let saved = false;
	try {
		const localApp = app as (App & LocalStorageApp) | undefined;
		if (typeof localApp?.saveLocalStorage === "function") {
			localApp.saveLocalStorage(EINK_MODE_STORAGE_KEY, value);
			saved = true;
		}
	} catch {
		// Fall through to window.localStorage.
	}
	if (!saved) {
		try {
			window.localStorage?.setItem(EINK_MODE_STORAGE_KEY, value);
		} catch {
			// Ignore storage errors in restricted environments.
		}
	}
}

export function isEinkModeActive(doc: Document | null | undefined = typeof document !== "undefined" ? document : undefined): boolean {
	return Boolean(doc?.body?.classList?.contains?.(EINK_MODE_BODY_CLASS));
}

export class EinkModeController {
	private enabled: boolean;

	constructor(
		private readonly plugin: Plugin,
		private readonly doc: Document | null | undefined = typeof document !== "undefined" ? document : undefined,
		private readonly onChange?: (enabled: boolean) => void,
	) {
		this.enabled = loadLocalEinkMode(plugin.app);
		this.apply();
		plugin.register(() => {
			this.doc?.body?.classList?.remove?.(EINK_MODE_BODY_CLASS);
		});
	}

	isEnabled(): boolean {
		return this.enabled;
	}

	setEnabled(enabled: boolean): void {
		this.enabled = Boolean(enabled);
		saveLocalEinkMode(this.enabled, this.plugin.app);
		this.apply();
		this.onChange?.(this.enabled);
	}

	toggle(): boolean {
		this.setEnabled(!this.enabled);
		return this.enabled;
	}

	private apply(): void {
		this.doc?.body?.classList?.toggle?.(EINK_MODE_BODY_CLASS, this.enabled);
	}
}
