import { Keymap, type App, type HoverParent } from "obsidian";
import { VIEW_TYPE_MEMOS } from "../../types";

/**
 * Attaches Obsidian hover-preview and click-to-open handlers for rendered internal links.
 * Shared by MemosView cards and MemosRandomWalkModal without cross-view coupling.
 */
export function bindRenderedInternalLinks(
	app: App,
	hoverParent: HoverParent,
	contentEl: HTMLElement,
	sourcePath: string,
): void {
	contentEl.addEventListener("mouseover", (event) => {
		const target = event.target as HTMLElement | null;
		const linkEl = target?.closest("a.internal-link");
		if (!(linkEl instanceof HTMLAnchorElement) || !contentEl.contains(linkEl)) {
			return;
		}

		const relatedTarget = event.relatedTarget as Node | null;
		if (relatedTarget && linkEl.contains(relatedTarget)) {
			return;
		}

		const linktext = linkEl.getAttribute("data-href") ?? linkEl.getAttribute("href") ?? "";
		if (!linktext) {
			return;
		}

		app.workspace.trigger("hover-link", {
			event,
			source: VIEW_TYPE_MEMOS,
			hoverParent,
			targetEl: linkEl,
			linktext,
			sourcePath,
		});
	});

	contentEl.addEventListener("click", (event) => {
		const target = event.target as HTMLElement | null;
		const linkEl = target?.closest("a.internal-link");
		if (!(linkEl instanceof HTMLAnchorElement) || !contentEl.contains(linkEl)) {
			return;
		}

		event.preventDefault();
		event.stopPropagation();
		const newLeaf = typeof Keymap?.isModEvent === "function" ? Keymap.isModEvent(event) : false;
		void app.workspace.openLinkText(
			linkEl.getAttribute("data-href") ?? linkEl.getAttribute("href") ?? "",
			sourcePath,
			newLeaf,
		);
	});
}
