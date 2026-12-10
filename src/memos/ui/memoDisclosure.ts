import type { MemoEntry } from "../../types";
import { Component } from "obsidian";
import { t } from "../../i18n";

let nextContentId = 0;
const PREVIEW_HEIGHT = 320;

// Observe natural content height even while its parent is clipped.
const streamObservers = new WeakMap<Component, { observer: ResizeObserver; updates: WeakMap<Element, () => void> }>();

function observeContent(stream: Component, owner: Component, body: HTMLElement, update: () => void): void {
	let shared = streamObservers.get(stream);
	if (!shared) {
		const updates = new WeakMap<Element, () => void>();
		const observer = new ResizeObserver(entries => {
			for (const entry of entries) updates.get(entry.target)?.();
		});
		shared = { observer, updates };
		streamObservers.set(stream, shared);
		stream.register(() => { observer.disconnect(); streamObservers.delete(stream); });
	}
	const { observer, updates } = shared;
	updates.set(body, update);
	observer.observe(body);
	owner.register(() => { updates.delete(body); observer.unobserve(body); });
}

/** View-only disclosure: the Markdown body and stored memo remain intact. */
export function attachMemoDisclosure(
	stream: Component,
	owner: Component,
	card: HTMLElement,
	content: HTMLElement,
	body: HTMLElement,
	isExpanded: () => boolean,
	setExpanded: (expanded: boolean) => void,
): void {
	const button = card.createEl("button", { cls: "memos-disclosure", attr: { type: "button" } });
	content.id = `memos-disclosure-${++nextContentId}`;
	button.setAttribute("aria-controls", content.id);
	const update = (): void => {
		if (!content.isConnected) return;
		const long = content.scrollHeight > PREVIEW_HEIGHT + 2;
		const expanded = isExpanded();
		content.toggleClass("is-preview", long && !expanded);
		button.hidden = !long;
		button.textContent = t(expanded ? "view.collapseMemo" : "view.expandMemo");
		button.setAttribute("aria-expanded", String(expanded));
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
	observeContent(stream, owner, body, update);
	update();
}

/** Keep expansion attached to the memo when another entry is inserted before it. */
export function memoDisclosureKey(memo: MemoEntry): string {
	let hash = 0;
	for (let i = 0; i < memo.content.length; i++) hash = (hash * 31 + memo.content.charCodeAt(i)) | 0;
	return `${memo.sourcePath}:${memo.createdAt}:${memo.content.length}:${hash}`;
}
