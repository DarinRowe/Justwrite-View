import type { App, Plugin } from "obsidian";
import { normalizePath } from "obsidian";

export const PLUGIN_ID = "justwrite-view";
export const LEGACY_PLUGIN_ID = "memos-view";

/** Import once without rewriting either an existing new configuration or the old one. */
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

function settingsObject(value: unknown, path: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`Invalid settings object in ${path}; the file has been preserved.`);
	}
	return value as Record<string, unknown>;
}
