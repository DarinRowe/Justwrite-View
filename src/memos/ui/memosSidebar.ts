import type { WorkspaceLeaf } from "obsidian";
import { VIEW_TYPE_MEMOS_SIDEBAR } from "../../types";
import { t } from "../../i18n";
import type MemosViewPlugin from "../../main";
import { MemosView } from "./memosView";

/**
 * Compact sidebar view: single-column IM timeline (top search -> timeline -> bottom composer).
 * Composes compact MemoStream behavior via MemosView options rather than overriding protected hooks.
 */
export class MemosSidebarView extends MemosView {
	constructor(leaf: WorkspaceLeaf, plugin: MemosViewPlugin) {
		super(leaf, plugin, { compact: true, defaultSortOrder: "created-asc" });
	}

	getViewType(): string {
		return VIEW_TYPE_MEMOS_SIDEBAR;
	}

	getDisplayText(): string {
		return t("view.sidebarDisplayName");
	}

	getIcon(): string {
		return "lightbulb";
	}
}
