import type { App, Plugin } from "obsidian";
import { readDeviceStorage, writeDeviceStorage } from "../utils/deviceStorage";

export const EINK_MODE_STORAGE_KEY = "justwrite-view:eink-mode";
export const EINK_MODE_BODY_CLASS = "justwrite-eink-mode";

export function loadLocalEinkMode(app?: App): boolean {
	const raw = readDeviceStorage(EINK_MODE_STORAGE_KEY, app);
	return raw === true || raw === "1" || raw === "true";
}

export function saveLocalEinkMode(enabled: boolean, app?: App): void {
	writeDeviceStorage(EINK_MODE_STORAGE_KEY, enabled ? "1" : "0", app);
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
