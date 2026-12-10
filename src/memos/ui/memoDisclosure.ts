import type { MemoEntry } from "../../types";
import { Component } from "obsidian";
import { t } from "../../i18n";

let nextContentId = 0;
const PREVIEW_HEIGHT = 320;

/** View-only disclosure: the Markdown body and stored memo remain intact. */
export function attachMemoDisclosure(
	owner: Component,
	card: HTMLElement,
	content: HTMLElement,
	isExpanded: () => boolean,
	setExpanded: (expanded: boolean) => void,
): void {
	const win = content.ownerDocument.defaultView ?? window;
	const button = card.createEl("button", { cls: "memos-disclosure", attr: { type: "button" } });
	content.id = `memos-disclosure-${++nextContentId}`;
	button.setAttribute("aria-controls", content.id);
	let frame = 0;
	let disposed = false;
	const update = (): void => {
		frame = 0;
		if (disposed || !content.isConnected) return;
		const long = content.scrollHeight > PREVIEW_HEIGHT + 2;
		const expanded = isExpanded();
		content.toggleClass("is-preview", long && !expanded);
		button.hidden = !long;
		button.textContent = t(expanded ? "view.collapseMemo" : "view.expandMemo");
		button.setAttribute("aria-expanded", String(expanded));
	};
	const schedule = (): void => {
		if (!frame && !disposed) frame = win.requestAnimationFrame(update);
	};
	owner.registerDomEvent(button, "click", (event: MouseEvent) => {
		event.stopPropagation();
		const collapsing = isExpanded();
		const scroller = card.closest<HTMLElement>(".memos-main-body");
		const aboveViewport = scroller && card.getBoundingClientRect().top < scroller.getBoundingClientRect().top;
		setExpanded(!collapsing);
		update();
		if (collapsing && aboveViewport && scroller) {
			scroller.scrollTop += card.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 40;
		}
	});
	// Keyboard navigation to a clipped link reveals it before it receives input.
	owner.registerDomEvent(content, "focusin", () => {
		if (!isExpanded()) { setExpanded(true); update(); }
	});
	owner.registerDomEvent(content, "load", schedule, { capture: true });
	const resize = new ResizeObserver(schedule);
	resize.observe(content);
	const mutation = new MutationObserver(schedule);
	mutation.observe(content, { childList: true, subtree: true, characterData: true });
	owner.register(() => {
		disposed = true;
		resize.disconnect();
		mutation.disconnect();
		if (frame) win.cancelAnimationFrame(frame);
	});
	update();
}

/** Keep expansion attached to the memo when another entry is inserted before it. */
export function memoDisclosureKey(memo: MemoEntry): string {
	let hash = 0;
	for (let i = 0; i < memo.content.length; i++) hash = (hash * 31 + memo.content.charCodeAt(i)) | 0;
	return `${memo.sourcePath}:${memo.createdAt}:${memo.content.length}:${hash}`;
}
