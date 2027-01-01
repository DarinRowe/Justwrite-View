import { Component, setIcon } from "obsidian";
import type { MemoEntry } from "../../types";
import type { StreamState } from "../core/streamState";
import { t, isZhLocale } from "../../i18n";
import { isEinkModeActive } from "../../ui/einkMode";
import {
	populateMemoCardBody,
	renderActiveFilterBar,
	renderEmptyStreamState,
	renderMemoCard,
	type MemoCardActions,
} from "./memoCardRenderer";

const PREVIEW_HEIGHT = 320;
const WEEKDAY_NAMES_EN = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const WEEKDAY_NAMES_ZH = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

let nextContentId = 0;
const disclosureKeys = new WeakMap<MemoEntry, string>();

/** Keep expansion attached to the memo when another entry is inserted before it. */
export function memoDisclosureKey(memo: MemoEntry): string {
	const cached = disclosureKeys.get(memo);
	if (cached !== undefined) return cached;
	let hash = 0;
	for (let i = 0; i < memo.content.length; i++) hash = (hash * 31 + memo.content.charCodeAt(i)) | 0;
	const key = `${memo.sourcePath}:${memo.createdAt}:${memo.content.length}:${hash}`;
	disclosureKeys.set(memo, key);
	return key;
}

function hasClassState(el: HTMLElement, className: string): boolean | undefined {
	if (typeof el.hasClass === "function") return el.hasClass(className);
	return el.classList?.contains?.(className);
}

function isEinkActive(doc: Document | null | undefined): boolean {
	return typeof isEinkModeActive === "function"
		? isEinkModeActive(doc)
		: Boolean(doc?.body?.classList?.contains?.("justwrite-eink-mode"));
}

function getRelativeDayKeys(): { todayKey: string; yesterdayKey: string } {
	const today = new Date();
	const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
	const yesterday = new Date(today);
	yesterday.setDate(yesterday.getDate() - 1);
	const yesterdayKey = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, "0")}-${String(yesterday.getDate()).padStart(2, "0")}`;
	return { todayKey, yesterdayKey };
}

export function formatReadableDay(dayKey: string, relativeKeys?: { todayKey: string; yesterdayKey: string }): string {
	const { todayKey, yesterdayKey } = relativeKeys ?? getRelativeDayKeys();
	const date = new Date(`${dayKey}T00:00:00`);
	const names = isZhLocale() ? WEEKDAY_NAMES_ZH : WEEKDAY_NAMES_EN;
	const weekday = names[date.getDay()] ?? "";
	const dateWithWeekday = weekday ? t("view.dayLabel", dayKey, weekday) : dayKey;
	if (dayKey === todayKey) return t("view.dayLabel", t("view.dayToday"), dateWithWeekday);
	if (dayKey === yesterdayKey) return t("view.dayLabel", t("view.dayYesterday"), dateWithWeekday);
	return dateWithWeekday;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const EXCLUDED_HIGHLIGHT_TAGS = new Set(["MARK", "CODE", "PRE", "TEXTAREA", "INPUT"]);

/** Highlight search matches across text nodes while skipping code/input/existing marks. */
export function highlightSearchMatches(rootEl: HTMLElement, rawKeyword: string): void {
	const keyword = rawKeyword.trim();
	if (!keyword) return;

	const excluded = "mark, code, pre, textarea, input";
	if (rootEl.closest(excluded)) return;
	const pattern = new RegExp(`(${escapeRegExp(keyword)})`, "gi");
	const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
		acceptNode: (node) => {
			if (node.nodeType === 1) {
				const tagName = (node as Element).tagName;
				const isExcluded = tagName
					? EXCLUDED_HIGHLIGHT_TAGS.has(tagName.toUpperCase())
					: (node as Element).matches(excluded);
				return isExcluded ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
			}
			if (!node.textContent?.trim()) return NodeFilter.FILTER_REJECT;
			pattern.lastIndex = 0;
			return pattern.test(node.textContent) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
		},
	});
	const textNodes: Text[] = [];
	let currentNode = walker.nextNode();
	while (currentNode) {
		if (currentNode instanceof Text) textNodes.push(currentNode);
		currentNode = walker.nextNode();
	}

	for (const textNode of textNodes) {
		const text = textNode.textContent;
		if (!text) continue;

		pattern.lastIndex = 0;
		const fragment = document.createDocumentFragment();
		let lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = pattern.exec(text)) !== null) {
			const matchText = match[0];
			const startIndex = match.index;
			if (startIndex > lastIndex) fragment.append(text.slice(lastIndex, startIndex));
			const markEl = document.createElement("mark");
			markEl.addClass("memos-search-highlight");
			markEl.textContent = matchText;
			fragment.append(markEl);
			lastIndex = startIndex + matchText.length;
		}
		if (lastIndex === 0) continue;
		if (lastIndex < text.length) fragment.append(text.slice(lastIndex));
		textNode.replaceWith(fragment);
	}
}

// Observe natural content height even while its parent is clipped.
const streamObservers = new WeakMap<
	Component,
	{ observer: ResizeObserver; updates: WeakMap<Element, { measure: (entry?: ResizeObserverEntry) => boolean; update: (long: boolean) => void }> }
>();

function observeContent(
	stream: Component,
	owner: Component,
	body: HTMLElement,
	measure: (entry?: ResizeObserverEntry) => boolean,
	update: (long: boolean) => void,
): void {
	let shared = streamObservers.get(stream);
	if (!shared) {
		const updates = new WeakMap<Element, { measure: (entry?: ResizeObserverEntry) => boolean; update: (long: boolean) => void }>();
		const observer = new ResizeObserver((entries) => {
			// Read all geometry from ResizeObserverEntry (zero forced scrollHeight reflow) before writing DOM classes.
			const pending: Array<{ target: { update: (long: boolean) => void }; long: boolean }> = [];
			for (let i = 0; i < entries.length; i++) {
				const entry = entries[i]!;
				const target = updates.get(entry.target);
				if (target) pending.push({ target, long: target.measure(entry) });
			}
			for (let i = 0; i < pending.length; i++) {
				pending[i]!.target.update(pending[i]!.long);
			}
		});
		shared = { observer, updates };
		streamObservers.set(stream, shared);
		stream.register(() => {
			observer.disconnect();
			streamObservers.delete(stream);
		});
	}
	const entry = shared;
	entry.updates.set(body, { measure, update });
	entry.observer.observe(body);
	owner.register(() => {
		entry.updates.delete(body);
		entry.observer.unobserve(body);
	});
}

export interface MemoStreamRenderCallbacks {
	renderActiveFilterBar: (listEl: HTMLElement, matchedCount: number) => void;
	renderEmptyState: (listEl: HTMLElement) => void;
	renderCard: (
		listEl: HTMLElement,
		memo: MemoEntry,
		owner: Component,
		options: { previous?: HTMLElement; outsideFilter?: boolean },
	) => HTMLElement;
	beforeRebuild?: (containerEl: HTMLElement) => void;
	getPendingInlineTarget: () => { memo: MemoEntry; id: string } | null;
	getVisibleCount: () => number;
	onLoadMore: (step: number) => void;
	scheduleTimeout: (callback: () => void, delay: number) => void;
	scheduleFrame: (callback: () => void) => void;
	isClosed: () => boolean;
}

export interface MemoStreamHost {
	streamState: StreamState;
	cardActions: Omit<
		MemoCardActions,
		"attachDisclosure" | "migrateDisclosureKey" | "resolveDisclosureKey" | "highlightSearch"
	>;
	beforeRebuild?: (containerEl: HTMLElement) => void;
	getPendingInlineTarget: () => { memo: MemoEntry; id: string } | null;
	scheduleTimeout: (callback: () => void, delay: number) => void;
	scheduleFrame: (callback: () => void) => void;
	isClosed: () => boolean;
	populateCardBody?: (
		cardEl: HTMLElement,
		contentEl: HTMLElement,
		body: HTMLElement,
		memo: MemoEntry,
		renderOwner: Component,
		disclosureKey: () => string,
		actions: MemoCardActions,
	) => Promise<void>;
}

export interface MemoStreamOptions {
	compact: boolean;
	pageSize?: number;
	batchSize?: number;
	parentComponent: Component;
}

/**
 * Deep stream module owning batched card rendering, Load More pagination,
 * in-place single-card replacement, sticky day-header binary search,
 * ResizeObserver scroll anchoring, scroll-to-top/bottom controls, and long-memo disclosure.
 * Composed by both MemosView and MemosSidebarView.
 */
export class MemoStream {
	readonly compact: boolean;
	readonly pageSize: number;
	readonly batchSize: number;
	readonly expandedIds = new Set<string>();

	containerEl: HTMLElement | null = null;
	stickyDayHeadEl: HTMLElement | null = null;
	private stickyDayLabelEl: HTMLElement | null = null;
	private scrollButtonEl: HTMLButtonElement | null = null;
	private scheduleFrameFn: ((callback: () => void) => void) | null = null;
	dayHeads: HTMLElement[] = [];
	activeDayHeadEl: HTMLElement | null = null;
	memoRenderOwner = new Component();

	private readonly parentComponent: Component;
	private renderedCards = new WeakMap<MemoEntry, { card: HTMLElement; owner: Component; outsideFilter?: boolean }>();
	private stopScrollTracking: (() => void) | null = null;
	private scrollFramePending = false;
	private renderGeneration = 0;
	private lastCallbacks: MemoStreamRenderCallbacks | null = null;

	constructor(options: MemoStreamOptions) {
		this.compact = options.compact;
		this.pageSize = options.pageSize ?? 50;
		this.batchSize = options.batchSize ?? 10;
		this.parentComponent = options.parentComponent;
		this.parentComponent.addChild?.(this.memoRenderOwner);
		this.memoRenderOwner.register(() => this.stopScrollTracking?.());
	}

	/** Mount the scrollable body, sticky day header, top/bottom scroll button, and E-ink pager inside `mainEl`. */
	mount(
		mainEl: HTMLElement,
		scheduleFrame: (callback: () => void) => void,
	): { bodyEl: HTMLElement; stickyDayHeadEl: HTMLElement; scrollButtonEl: HTMLButtonElement } {
		const bodyEl = mainEl.createDiv({ cls: "memos-main-body" });
		const stickyDayHeadEl = bodyEl.createDiv({ cls: "memos-sticky-day-head" });
		const stickyDayLabelEl = stickyDayHeadEl.createSpan({ cls: "memos-sticky-day-head-label" });
		stickyDayHeadEl.addEventListener("click", () => {
			const behavior: ScrollBehavior = isEinkActive(bodyEl.ownerDocument) ? "auto" : "smooth";
			if (this.activeDayHeadEl?.isConnected) {
				this.activeDayHeadEl.scrollIntoView({ behavior, block: "start" });
				return;
			}
			const labelText = stickyDayLabelEl.textContent ?? "";
			if (!labelText) return;
			for (const head of Array.from(bodyEl.querySelectorAll<HTMLElement>(".memos-day-head"))) {
				const text = head.querySelector(".memos-day-head-label")?.textContent ?? head.textContent;
				if (text === labelText) {
					head.scrollIntoView({ behavior, block: "start" });
					break;
				}
			}
		});

		const scrollButtonEl = this.createScrollButton(mainEl, bodyEl);
		this.containerEl = bodyEl;
		this.stickyDayHeadEl = stickyDayHeadEl;
		this.stickyDayLabelEl = stickyDayLabelEl;
		this.scrollButtonEl = scrollButtonEl;
		this.scheduleFrameFn = scheduleFrame;

		scrollButtonEl.toggleClass("is-visible", this.isScrollButtonVisible(bodyEl));
		bodyEl.addEventListener("scroll", () => {
			if (this.scrollFramePending) return;
			this.scrollFramePending = true;
			scheduleFrame(() => {
				this.scrollFramePending = false;
				if (!bodyEl.isConnected) return;
				// Read all scroll/layout geometry before mutating any classes to avoid forced synchronous layout.
				const nextScrollButtonVisible = this.isScrollButtonVisible(bodyEl);
				const stickyUpdate = this.computeStickyDayHead();
				if (hasClassState(scrollButtonEl, "is-visible") !== nextScrollButtonVisible) {
					scrollButtonEl.toggleClass("is-visible", nextScrollButtonVisible);
				}
				this.applyStickyDayHead(stickyUpdate);
			});
		}, { passive: true });

		return { bodyEl, stickyDayHeadEl, scrollButtonEl };
	}

	private createScrollButton(mainEl: HTMLElement, bodyEl: HTMLElement): HTMLButtonElement {
		if (this.compact) {
			const buttonEl = bodyEl.createEl("button", {
				cls: "memos-back-to-top memos-scroll-to-bottom",
				attr: { type: "button", "aria-label": "Scroll to bottom" },
			});
			setIcon(buttonEl, "arrow-down");
			buttonEl.addEventListener("click", () => {
				const behavior: ScrollBehavior = isEinkActive(bodyEl.ownerDocument) ? "auto" : "smooth";
				bodyEl.scrollTo({ top: bodyEl.scrollHeight, behavior });
			});
			return buttonEl;
		}
		const buttonEl = mainEl.createEl("button", {
			cls: "memos-back-to-top",
			attr: { type: "button", "aria-label": t("view.backToTop") },
		});
		setIcon(buttonEl, "arrow-up");
		buttonEl.addEventListener("click", () => {
			const behavior: ScrollBehavior = isEinkActive(bodyEl.ownerDocument) ? "auto" : "smooth";
			bodyEl.scrollTo({ top: 0, behavior });
		});
		return buttonEl;
	}

	/** Flip one viewport page (~88% height overlap) instantly for hardware PageUp/PageDown keys. */
	pageBy(direction: -1 | 1): boolean {
		const bodyEl = this.containerEl;
		if (!bodyEl || !bodyEl.isConnected) return false;
		const clientHeight = bodyEl.clientHeight || 400;
		const step = Math.max(120, Math.floor(clientHeight * 0.88));
		const maxScroll = Math.max(0, bodyEl.scrollHeight - clientHeight);
		const prevTop = bodyEl.scrollTop;

		if (direction > 0) {
			if (prevTop >= maxScroll - 4) {
				const loadMoreBtn = bodyEl.querySelector<HTMLButtonElement>(".memos-load-more-button");
				if (loadMoreBtn) {
					loadMoreBtn.click();
					const advance = (): void => {
						if (!bodyEl.isConnected) return;
						const nextMax = Math.max(0, bodyEl.scrollHeight - (bodyEl.clientHeight || clientHeight));
						bodyEl.scrollTop = Math.min(nextMax, prevTop + step);
						this.syncScrollIndicators();
					};
					if (this.scheduleFrameFn) this.scheduleFrameFn(advance);
					else advance();
					return true;
				}
				return false;
			}
			bodyEl.scrollTop = Math.min(maxScroll, prevTop + step);
		} else {
			if (prevTop <= 0) return false;
			bodyEl.scrollTop = Math.max(0, prevTop - step);
		}

		this.syncScrollIndicators();
		return bodyEl.scrollTop !== prevTop;
	}

	isScrollButtonVisible(bodyEl: HTMLElement): boolean {
		return this.compact
			? bodyEl.scrollHeight - bodyEl.scrollTop - bodyEl.clientHeight > 240
			: bodyEl.scrollTop > 240;
	}

	resetOwner(): void {
		this.parentComponent.removeChild?.(this.memoRenderOwner);
		this.memoRenderOwner = new Component();
		this.parentComponent.addChild?.(this.memoRenderOwner);
		this.memoRenderOwner.register(() => this.stopScrollTracking?.());
	}

	cancelPendingRender(): void {
		this.renderGeneration++;
	}

	dispose(): void {
		this.cancelPendingRender();
		this.stopScrollTracking?.();
		this.stopScrollTracking = null;
		this.memoRenderOwner.unload();
		this.dayHeads = [];
		this.expandedIds.clear();
		this.activeDayHeadEl = null;
		this.renderedCards = new WeakMap();
		this.containerEl = null;
		this.stickyDayHeadEl = null;
		this.stickyDayLabelEl = null;
		this.scrollButtonEl = null;
		this.scheduleFrameFn = null;
		this.lastCallbacks = null;
	}

	resetScrollTop(): void {
		if (this.containerEl) {
			this.containerEl.scrollTop = 0;
		}
	}

	isNearBottom(threshold = 100): boolean {
		const container = this.containerEl;
		if (!container) return false;
		return container.scrollHeight - container.scrollTop - container.clientHeight < threshold;
	}

	/** Follow async layout changes without polling every frame; stops on user navigation. */
	trackLayout(adjust: () => void, durationMs = 1000): void {
		this.stopScrollTracking?.();
		const container = this.containerEl;
		const stream = container?.querySelector(".memos-stream");
		if (!container || !stream) return;
		adjust();
		const observer = new ResizeObserver(adjust);
		observer.observe(stream);
		const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
		const stop = (): void => {
			observer.disconnect();
			window.clearTimeout(timer);
			for (const event of events) container.removeEventListener(event, stop);
			if (this.stopScrollTracking === stop) this.stopScrollTracking = null;
		};
		const timer = window.setTimeout(stop, durationMs);
		for (const event of events) container.addEventListener(event, stop, { passive: true });
		this.stopScrollTracking = stop;
	}

	pinScrollToBottom(): void {
		const container = this.containerEl;
		if (!container) return;
		this.trackLayout(() => {
			const bottom = Math.max(0, container.scrollHeight - container.clientHeight);
			if (Math.abs(container.scrollTop - bottom) > 1) container.scrollTop = bottom;
		});
	}

	scrollToNewMemoIfNeeded(wasNearBottom: boolean): void {
		if (this.compact && wasNearBottom) {
			this.pinScrollToBottom();
		}
	}

	private computeStickyDayHead(): { activeHead: HTMLElement | null; label: string; visible: boolean } | null {
		if (!this.stickyDayHeadEl || !this.containerEl) return null;
		const scrollTop = this.containerEl.scrollTop;
		if (scrollTop <= 4 || this.dayHeads.length === 0) {
			return { activeHead: null, label: "", visible: false };
		}
		const containerTop = this.containerEl.getBoundingClientRect().top;
		let low = 0;
		let high = this.dayHeads.length;
		while (low < high) {
			const mid = Math.floor((low + high) / 2);
			if (this.dayHeads[mid]!.getBoundingClientRect().top <= containerTop + 4) low = mid + 1;
			else high = mid;
		}
		const activeHead = this.dayHeads[low - 1] ?? null;
		const label = activeHead === this.activeDayHeadEl
			? (this.stickyDayLabelEl?.textContent ?? activeHead?.textContent ?? "")
			: (activeHead?.textContent ?? "");
		return { activeHead, label, visible: Boolean(label) && scrollTop > 4 };
	}

	private applyStickyDayHead(next: { activeHead: HTMLElement | null; label: string; visible: boolean } | null): void {
		if (!next || !this.stickyDayHeadEl) return;
		this.activeDayHeadEl = next.activeHead;
		const labelEl = this.stickyDayLabelEl ?? this.stickyDayHeadEl.querySelector<HTMLElement>(".memos-sticky-day-head-label");
		if (labelEl && labelEl.textContent !== next.label) {
			labelEl.textContent = next.label;
		}
		if (hasClassState(this.stickyDayHeadEl, "is-visible") !== next.visible) {
			this.stickyDayHeadEl.toggleClass("is-visible", next.visible);
		}
	}

	updateStickyDayHead(): void {
		this.applyStickyDayHead(this.computeStickyDayHead());
	}

	private syncScrollIndicators(): void {
		const bodyEl = this.containerEl;
		if (!bodyEl || !bodyEl.isConnected) return;
		const nextScrollButtonVisible = this.isScrollButtonVisible(bodyEl);
		const stickyUpdate = this.computeStickyDayHead();
		if (this.scrollButtonEl && hasClassState(this.scrollButtonEl, "is-visible") !== nextScrollButtonVisible) {
			this.scrollButtonEl.toggleClass("is-visible", nextScrollButtonVisible);
		}
		this.applyStickyDayHead(stickyUpdate);
	}

	registerRenderedCard(memo: MemoEntry, card: HTMLElement, owner: Component, outsideFilter = false): void {
		this.renderedCards.set(memo, { card, owner, outsideFilter });
	}

	/** Resolve the stable Disclosure Key for a memo entry. */
	resolveDisclosureKey(memo: MemoEntry): string {
		return memoDisclosureKey(memo);
	}

	/** Keep an expanded long card open when an edit or task toggle changes its Disclosure Key. */
	migrateDisclosureKey(oldKey: string, nextKey: string): boolean {
		if (!this.expandedIds.delete(oldKey)) return false;
		this.expandedIds.add(nextKey);
		return true;
	}

	/** Render the stream, active filter chips, empty state, and cards directly from StreamState. */
	renderStream(parentEl: HTMLElement, memos: MemoEntry[], host: MemoStreamHost): void {
		const actions: MemoCardActions = {
			...host.cardActions,
			attachDisclosure: (owner, card, content, body, resolveKey) => {
				this.attachDisclosure(owner, card, content, body, resolveKey);
			},
			migrateDisclosureKey: (oldKey, nextKey) => {
				this.migrateDisclosureKey(oldKey, nextKey);
			},
			resolveDisclosureKey: (memo) => this.resolveDisclosureKey(memo),
			highlightSearch: highlightSearchMatches,
		};
		const populate = (
			cardEl: HTMLElement,
			contentEl: HTMLElement,
			body: HTMLElement,
			memo: MemoEntry,
			renderOwner: Component,
			disclosureKey: () => string,
		): Promise<void> => (
			host.populateCardBody
				? host.populateCardBody(cardEl, contentEl, body, memo, renderOwner, disclosureKey, actions)
				: populateMemoCardBody(cardEl, contentEl, body, memo, renderOwner, disclosureKey, host.streamState, actions)
		);
		this.render(parentEl, memos, {
			beforeRebuild: host.beforeRebuild,
			renderActiveFilterBar: (listEl, matchedCount) => {
				renderActiveFilterBar(listEl, host.streamState, matchedCount, actions.onTransition);
			},
			renderEmptyState: (listEl) => {
				renderEmptyStreamState(listEl, host.streamState, actions.getSourceMode(), this.compact, actions.onSwitchToAll);
			},
			renderCard: (listEl, memo, owner, options) => (
				renderMemoCard(listEl, memo, owner, host.streamState, actions, populate, options.previous)
			),
			getPendingInlineTarget: host.getPendingInlineTarget,
			getVisibleCount: () => host.streamState.visibleCount,
			onLoadMore: (step) => {
				host.streamState.visibleCount += step;
			},
			scheduleTimeout: host.scheduleTimeout,
			scheduleFrame: host.scheduleFrame,
			isClosed: host.isClosed,
		});
	}

	/** Replace one mounted card in place without tearing down the rest of the stream. */
	replaceVisibleCard(memo: MemoEntry): boolean {
		const entry = this.renderedCards.get(memo);
		const parent = entry?.card.parentElement;
		if (!entry || entry.outsideFilter || !parent || !entry.card.isConnected || !this.lastCallbacks) return false;
		this.memoRenderOwner.removeChild(entry.owner);
		const owner = this.memoRenderOwner.addChild(new Component());
		const card = this.lastCallbacks.renderCard(parent, memo, owner, { previous: entry.card });
		this.renderedCards.set(memo, { card, owner });
		return true;
	}

	/** Attach long-memo collapse/expand disclosure to a rendered card body. */
	attachDisclosure(
		owner: Component,
		card: HTMLElement,
		content: HTMLElement,
		body: HTMLElement,
		resolveKey: () => string,
	): void {
		const hostEl = content.parentElement ?? card;
		const button = hostEl.createEl("button", { cls: "memos-disclosure", attr: { type: "button" } });
		content.id = `memos-disclosure-${++nextContentId}`;
		button.setAttribute("aria-controls", content.id);
		const isExpanded = () => this.expandedIds.size > 0 && this.expandedIds.has(resolveKey());
		const setExpanded = (expanded: boolean) => {
			if (expanded) this.expandedIds.add(resolveKey());
			else this.expandedIds.delete(resolveKey());
		};
		let previousLong: boolean | undefined;
		let previousExpanded: boolean | undefined;
		const measure = (entry?: ResizeObserverEntry): boolean => {
			const observedHeight = entry?.borderBoxSize?.[0]?.blockSize ?? entry?.contentRect?.height;
			const height = typeof observedHeight === "number" && observedHeight > 0
				? observedHeight
				: content.scrollHeight;
			return height > PREVIEW_HEIGHT + 2;
		};
		const update = (long = measure()): void => {
			if (!content.isConnected) return;
			const expanded = isExpanded();
			if (long === previousLong && expanded === previousExpanded) return;
			previousLong = long;
			previousExpanded = expanded;
			content.toggleClass("is-preview", long && !expanded);
			card.toggleClass("is-expanded", long && expanded);
			button.hidden = !long;
			button.textContent = t(expanded ? "view.collapseMemo" : "view.expandMemo");
			button.setAttribute("aria-expanded", String(expanded));
		};
		const applyDisclosureChange = (nextExpanded: boolean, blurPointerButton = false): void => {
			const collapsing = !nextExpanded;
			const scroller = this.containerEl ?? card.closest<HTMLElement>(".memos-main-body");
			const prevScrollTop = scroller?.scrollTop ?? 0;
			const prevScrollerTop = scroller ? scroller.getBoundingClientRect().top : 0;
			const prevRelativeTop = scroller ? card.getBoundingClientRect().top - prevScrollerTop : 0;
			const aboveViewport = Boolean(scroller) && prevRelativeTop < 0;
			setExpanded(nextExpanded);
			update();
			// Release focus after pointer/touch taps so mobile WebView never scroll-locks onto an off-screen button.
			if (blurPointerButton && typeof button.blur === "function") {
				button.blur();
			}
			if (scroller) {
				if (collapsing && aboveViewport) {
					const nextRelativeTop = card.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
					scroller.scrollTop = Math.max(0, scroller.scrollTop + nextRelativeTop - 40);
				} else if (!collapsing) {
					// Keep the card anchored where the user was reading if browser scroll-anchoring shifted it on expand.
					const nextRelativeTop = card.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
					const delta = nextRelativeTop - prevRelativeTop;
					if (Math.abs(delta) > 1) {
						scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
					} else if (Math.abs(scroller.scrollTop - prevScrollTop) > 1) {
						scroller.scrollTop = prevScrollTop;
					}
				}
				if (this.lastCallbacks) {
					this.lastCallbacks.scheduleFrame(() => this.syncScrollIndicators());
				} else {
					this.syncScrollIndicators();
				}
			}
		};
		owner.registerDomEvent(button, "click", (event: MouseEvent) => {
			event.stopPropagation();
			applyDisclosureChange(!isExpanded(), (event.detail ?? 0) > 0);
		});
		owner.registerDomEvent(content, "focusin", () => {
			if (!isExpanded() && content.hasClass("is-preview")) {
				applyDisclosureChange(true, false);
			}
		});
		button.hidden = true;
		// ResizeObserver delivers initial geometry before paint, without a per-card forced layout.
		observeContent(this.memoRenderOwner, owner, body, measure, update);
	}

	render(parentEl: HTMLElement, memos: MemoEntry[], callbacks: MemoStreamRenderCallbacks): void {
		const generation = ++this.renderGeneration;
		this.lastCallbacks = callbacks;
		callbacks.beforeRebuild?.(parentEl);
		this.resetOwner();
		this.dayHeads = [];
		this.activeDayHeadEl = null;
		this.renderedCards = new WeakMap();

		const oldStreams = parentEl.querySelectorAll(".memos-stream");
		const listEl = parentEl.createDiv({ cls: "memos-stream" });
		oldStreams.forEach((el) => el.remove());

		callbacks.renderActiveFilterBar(listEl, memos.length);

		let visibleStart = this.compact ? Math.max(0, memos.length - callbacks.getVisibleCount()) : 0;
		let visibleEnd = this.compact ? memos.length : Math.min(memos.length, callbacks.getVisibleCount());
		const pending = callbacks.getPendingInlineTarget();
		let pinnedPendingId: string | null = null;
		if (pending && !memos.slice(visibleStart, visibleEnd).some((memo) => memoDisclosureKey(memo) === pending.id)) {
			const owner = this.memoRenderOwner.addChild(new Component());
			const card = callbacks.renderCard(listEl, pending.memo, owner, { outsideFilter: true });
			this.renderedCards.set(pending.memo, { card, owner, outsideFilter: true });
			pinnedPendingId = pending.id;
		}

		if (!memos.length && !pending) {
			callbacks.renderEmptyState(listEl);
			return;
		}

		let loadEarlierWrapEl: HTMLElement | null = null;
		const renderCompactLoadEarlier = (): void => {
			loadEarlierWrapEl?.remove();
			loadEarlierWrapEl = null;
			if (!this.compact || visibleStart <= 0) return;
			const remainingCount = visibleStart;
			const insertAnchor = listEl.querySelector(".memos-day-head, .memos-card");
			const wrapEl = listEl.createDiv({ cls: "memos-load-more-wrap" });
			if (insertAnchor && typeof listEl.insertBefore === "function") {
				listEl.insertBefore(wrapEl, insertAnchor);
			}
			const buttonEl = wrapEl.createEl("button", {
				cls: "memos-load-more-button",
				text: t("view.loadMore", remainingCount),
				attr: {
					type: "button",
					"aria-label": `Load ${Math.min(this.pageSize, remainingCount)} earlier memos`,
				},
			});
			loadEarlierWrapEl = wrapEl;
			buttonEl.addEventListener("click", () => {
				if (generation !== this.renderGeneration || callbacks.isClosed() || !listEl.isConnected) return;
				const prevStart = visibleStart;
				callbacks.onLoadMore(this.pageSize);
				const nextStart = Math.max(0, memos.length - callbacks.getVisibleCount());
				if (nextStart >= prevStart) return;
				const scroller = this.containerEl;
				const prevScrollHeight = scroller?.scrollHeight ?? 0;
				const firstExistingHead = this.dayHeads[0] ?? null;
				const firstExistingDayKey = memos[prevStart]?.dayKey ?? "";
				const anchorNode = wrapEl.nextSibling;
				wrapEl.remove();
				loadEarlierWrapEl = null;

				const batchDayHeads: HTMLElement[] = [];
				const batchRelativeKeys = getRelativeDayKeys();
				let prevDay = "";
				const canInsertBefore = typeof listEl.insertBefore === "function";
				const targetHost = canInsertBefore ? listEl.createDiv() : listEl;
				for (let i = nextStart; i < prevStart; i++) {
					const memo = memos[i]!;
					if (pinnedPendingId && memoDisclosureKey(memo) === pinnedPendingId) continue;
					if (memo.dayKey !== prevDay) {
						prevDay = memo.dayKey;
						const dayHeadEl = targetHost.createDiv({ cls: "memos-day-head" });
						batchDayHeads.push(dayHeadEl);
						dayHeadEl.createSpan({ cls: "memos-day-head-label", text: formatReadableDay(memo.dayKey, batchRelativeKeys) });
					}
					const owner = this.memoRenderOwner.addChild(new Component());
					const card = callbacks.renderCard(targetHost, memo, owner, {});
					this.renderedCards.set(memo, { card, owner });
				}
				// Merge duplicate day header across the boundary if earlier batch ends on the same day.
				if (prevDay && prevDay === firstExistingDayKey && firstExistingHead) {
					firstExistingHead.remove();
					this.dayHeads.shift();
				}
				if (canInsertBefore) {
					while (targetHost.firstChild) {
						listEl.insertBefore(targetHost.firstChild, anchorNode);
					}
					targetHost.remove();
				}
				this.dayHeads = [...batchDayHeads, ...this.dayHeads];
				visibleStart = nextStart;
				renderCompactLoadEarlier();
				if (scroller) {
					const delta = scroller.scrollHeight - prevScrollHeight;
					if (delta > 0) scroller.scrollTop += delta;
				}
			});
		};

		let lastDayKey = "";
		let index = visibleStart;
		const relativeKeys = getRelativeDayKeys();

		const renderLoadMore = (): void => {
			if (this.compact) {
				renderCompactLoadEarlier();
				return;
			}
			if (visibleEnd < memos.length) {
				const loadMoreWrapEl = listEl.createDiv({ cls: "memos-load-more-wrap" });
				const remainingCount = memos.length - visibleEnd;
				const loadMoreButtonEl = loadMoreWrapEl.createEl("button", {
					cls: "memos-load-more-button",
					text: t("view.loadMore", remainingCount),
					attr: {
						type: "button",
						"aria-label": `Load ${Math.min(this.pageSize, remainingCount)} more memos`,
					},
				});
				loadMoreButtonEl.addEventListener("click", () => {
					loadMoreWrapEl.remove();
					listEl.querySelector(".memos-new-memo-hint")?.remove();
					callbacks.onLoadMore(this.pageSize);
					visibleEnd = Math.min(memos.length, callbacks.getVisibleCount());
					renderBatch();
				});
			}
		};

		const renderBatch = (): void => {
			if (generation !== this.renderGeneration || callbacks.isClosed() || !listEl.isConnected) return;
			const started = Date.now();
			const end = Math.min(index + this.batchSize, visibleEnd);
			for (; index < end; index++) {
				const memo = memos[index]!;
				if (pinnedPendingId && memoDisclosureKey(memo) === pinnedPendingId) continue;
				if (memo.dayKey !== lastDayKey) {
					lastDayKey = memo.dayKey;
					const dayHeadEl = listEl.createDiv({ cls: "memos-day-head" });
					this.dayHeads.push(dayHeadEl);
					dayHeadEl.createSpan({ cls: "memos-day-head-label", text: formatReadableDay(memo.dayKey, relativeKeys) });
				}
				const owner = this.memoRenderOwner.addChild(new Component());
				const card = callbacks.renderCard(listEl, memo, owner, {});
				this.renderedCards.set(memo, { card, owner });
				// Expensive Markdown must yield before it delays the first viewport.
				if (Date.now() - started >= 6) { index++; break; }
			}
			if (index < visibleEnd) {
				callbacks.scheduleTimeout(renderBatch, 0);
			} else if (this.compact) {
				listEl.querySelector(".memos-new-memo-hint")?.remove();
				const hintEl = listEl.createDiv({ cls: "memos-new-memo-hint" });
				setIcon(hintEl, "plus");
				const scrollBtn = parentEl.querySelector(":scope > .memos-scroll-to-bottom");
				if (scrollBtn) parentEl.appendChild(scrollBtn);
			}
			if (index === visibleEnd) renderLoadMore();
		};
		renderBatch();
	}
}
