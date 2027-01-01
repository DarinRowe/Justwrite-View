const NAVIGATION_KEYS = new Set(["ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);

const caretMirrors = new WeakMap<Document, {
	mirrorEl: HTMLDivElement;
	beforeEl: HTMLSpanElement;
	caretEl: HTMLSpanElement;
	afterEl: HTMLSpanElement;
	lastTarget: HTMLTextAreaElement | null;
	lastWidth: number;
	lastLineHeight: number;
}>();

function getCaretMirror(document: Document) {
	const existing = caretMirrors.get(document);
	if (existing) return existing;

	const mirrorEl = document.createElement("div");
	mirrorEl.setCssStyles({
		position: "absolute",
		visibility: "hidden",
		pointerEvents: "none",
		whiteSpace: "pre-wrap",
		wordBreak: "break-word",
		overflowWrap: "anywhere",
		boxSizing: "border-box",
		left: "-9999px",
		top: "0",
	});

	const beforeEl = document.createElement("span");
	const caretEl = document.createElement("span");
	const afterEl = document.createElement("span");
	caretEl.textContent = "\u200b";
	mirrorEl.appendChild(beforeEl);
	mirrorEl.appendChild(caretEl);
	mirrorEl.appendChild(afterEl);
	const mirror = {
		mirrorEl,
		beforeEl,
		caretEl,
		afterEl,
		lastTarget: null as HTMLTextAreaElement | null,
		lastWidth: -1,
		lastLineHeight: 22,
	};
	caretMirrors.set(document, mirror);
	return mirror;
}

export function measureTextareaCaretOffset(
	textareaEl: HTMLTextAreaElement,
	textareaRect?: DOMRect | { width: number; top: number },
): { left: number; top: number; lineHeight: number } {
	const document = textareaEl.ownerDocument;
	const mirror = getCaretMirror(document);
	const { mirrorEl, beforeEl, caretEl, afterEl } = mirror;
	const rect = textareaRect ?? textareaEl.getBoundingClientRect();
	const cursor = textareaEl.selectionStart ?? textareaEl.value.length;
	const value = textareaEl.value;
	beforeEl.textContent = value.slice(0, cursor);
	// Copy at most the trailing word fragment (up to 64 chars) needed for accurate line wrapping at the caret.
	let afterEnd = cursor;
	const afterLimit = Math.min(value.length, cursor + 64);
	while (afterEnd < afterLimit) {
		const code = value.charCodeAt(afterEnd);
		if (code === 32 || code === 10 || code === 13 || code === 9) break;
		afterEnd++;
	}
	afterEl.textContent = afterEnd > cursor ? value.slice(cursor, afterEnd) : ".";

	const mirrorWidth = textareaEl.clientWidth > 0 ? textareaEl.clientWidth : rect.width;
	let lineHeight = mirror.lastLineHeight;
	if (mirror.lastTarget !== textareaEl || mirror.lastWidth !== mirrorWidth) {
		const style = (document.defaultView ?? window).getComputedStyle(textareaEl);
		mirrorEl.style.width = `${mirrorWidth}px`;
		mirrorEl.style.font = style.font;
		mirrorEl.style.fontFamily = style.fontFamily;
		mirrorEl.style.fontFeatureSettings = style.fontFeatureSettings;
		mirrorEl.style.fontKerning = style.fontKerning;
		mirrorEl.style.fontSize = style.fontSize;
		mirrorEl.style.fontStretch = style.fontStretch;
		mirrorEl.style.fontStyle = style.fontStyle;
		mirrorEl.style.fontVariant = style.fontVariant;
		mirrorEl.style.fontWeight = style.fontWeight;
		mirrorEl.style.letterSpacing = style.letterSpacing;
		mirrorEl.style.lineHeight = style.lineHeight;
		mirrorEl.style.padding = style.padding;
		mirrorEl.style.border = style.border;
		lineHeight = Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.6 || 22;
		mirror.lastTarget = textareaEl;
		mirror.lastWidth = mirrorWidth;
		mirror.lastLineHeight = lineHeight;
	}

	document.body.appendChild(mirrorEl);
	try {
		return { left: caretEl.offsetLeft - textareaEl.scrollLeft, top: caretEl.offsetTop - textareaEl.scrollTop, lineHeight };
	} finally {
		mirrorEl.remove();
		// A detached mirror must never retain a draft.
		beforeEl.textContent = "";
		afterEl.textContent = "";
	}
}

export interface CompletionPanelPlacement {
	preferAbove?: () => boolean;
	getBounds?: () => { top: number; bottom: number } | null;
}

/** 纯函数:根据光标位置计算建议面板的坐标 */
function positionSuggestPanel(
	textareaEl: HTMLTextAreaElement,
	panelEl: HTMLElement,
	width: number,
	horizontalPadding: number,
	placement?: CompletionPanelPlacement,
): void {
	const textareaRect = textareaEl.getBoundingClientRect?.();
	const caretOffset = measureTextareaCaretOffset(textareaEl, textareaRect);
	const verticalGap = 8;
	const availableWidth = Math.max(0, textareaEl.clientWidth - horizontalPadding * 2);
	const panelWidth = availableWidth > 0 ? Math.min(width, availableWidth) : Math.min(width, textareaEl.clientWidth);
	const maxLeft = Math.max(0, textareaEl.clientWidth - panelWidth);
	const nextLeft = Math.min(Math.max(caretOffset.left, 0), maxLeft);
	const preferAbove = Boolean(placement?.preferAbove?.());
	const boundsRect = placement?.getBounds?.() ?? null;
	const spaceBelow = boundsRect && textareaRect ? boundsRect.bottom - (textareaRect.top + caretOffset.top + caretOffset.lineHeight) : 300;
	const spaceAbove = boundsRect && textareaRect ? (textareaRect.top + caretOffset.top) - boundsRect.top : 0;
	const openAbove = boundsRect && textareaRect
		? (preferAbove ? (spaceAbove >= 160 || spaceAbove > spaceBelow) : (spaceBelow < 200 && spaceAbove > spaceBelow))
		: preferAbove;

	panelEl.style.width = `${panelWidth}px`;
	panelEl.style.left = `${nextLeft}px`;
	if (openAbove) {
		panelEl.style.removeProperty?.("top");
		panelEl.style.bottom = `${Math.max(verticalGap, textareaEl.clientHeight - caretOffset.top + verticalGap)}px`;
	} else {
		const nextTop = Math.min(
			Math.max(caretOffset.top + caretOffset.lineHeight + verticalGap, verticalGap),
			Math.max(verticalGap, textareaEl.clientHeight - 16),
		);
		panelEl.style.removeProperty?.("bottom");
		panelEl.style.top = `${nextTop}px`;
	}
}

export interface CompletionOption {
	/** Identical keys render identically within one source. */
	rowKey: string;
	render(panel: HTMLElement): HTMLButtonElement;
	accept(stillCurrent: () => boolean): void | Promise<void>;
	anchor?(): void;
}

export interface CompletionSource {
	panel: HTMLElement;
	width: number;
	inset?: number;
	emptyLabel?(): string;
	normalize?(): void;
	reset?(): void;
	query(value: string, cursor: number): CompletionOption[] | Promise<CompletionOption[]> | null;
}

/** One event owner arbitrates sources in priority order for each textarea. */
export class CompletionPanel {
	private active: CompletionSource | null = null;
	private options: CompletionOption[] = [];
	private rowKeys: string[] = [];
	private selected = 0;
	private composing = false;
	private compositionEndedAt = 0;
	private compositionCommit: { value: string; cursor: number | null } | null = null;
	private touchInPanel = false;
	private disposed = false;
	private generation = 0;
	private readonly listeners: (() => void)[] = [];

	constructor(
		private readonly input: HTMLTextAreaElement,
		private readonly sources: CompletionSource[],
		private readonly placement?: CompletionPanelPlacement,
	) {
		for (const source of this.sources) {
			const preventBlur = (event: MouseEvent) => {
				event.preventDefault();
			};
			const onTouchStart = () => {
				this.touchInPanel = true;
			};
			const onTouchEnd = () => {
				this.touchInPanel = false;
			};
			source.panel.addEventListener("mousedown", preventBlur);
			source.panel.addEventListener("touchstart", onTouchStart, { passive: true });
			source.panel.addEventListener("touchend", onTouchEnd, { passive: true });
			source.panel.addEventListener("touchcancel", onTouchEnd, { passive: true });
			this.listeners.push(() => {
				source.panel.removeEventListener("mousedown", preventBlur);
				source.panel.removeEventListener("touchstart", onTouchStart);
				source.panel.removeEventListener("touchend", onTouchEnd);
				source.panel.removeEventListener("touchcancel", onTouchEnd);
			});
		}
		this.listen("compositionstart", () => {
			this.compositionCommit = null;
			this.composing = true;
			this.close(false);
		});
		this.listen("compositionend", () => {
			this.composing = false;
			this.compositionEndedAt = Date.now();
			this.refresh(true);
			// Some IMEs emit a matching input immediately after committing.
			this.compositionCommit = { value: input.value, cursor: input.selectionStart };
		});
		this.listen("input", event => {
			if (this.composing || ("isComposing" in event && event.isComposing)) return;
			const commit = this.compositionCommit;
			this.compositionCommit = null;
			if (commit && commit.value === input.value && commit.cursor === input.selectionStart) return;
			this.refresh(true);
		});
		this.listen("click", () => this.refresh());
		this.listen("keyup", event => {
			if (NAVIGATION_KEYS.has(event.key)) this.refresh();
		});
		this.listen("blur", event => {
			const related = event.relatedTarget;
			if (this.touchInPanel) return;
			if (related && this.active?.panel.contains?.(related as Node)) return;
			this.close();
		});
		this.listen("keydown", event => this.onKey(event));
	}

	private listen<K extends keyof HTMLElementEventMap>(type: K, handler: (e: HTMLElementEventMap[K]) => void): void {
		this.input.addEventListener(type, handler);
		this.listeners.push(() => this.input.removeEventListener(type, handler));
	}

	destroy(): void {
		this.disposed = true;
		this.close();
		for (const remove of this.listeners.splice(0)) remove();
	}

	/** Called by the view's capture-phase Escape handler, before it cancels an edit. */
	dismiss(input: Element | null): boolean {
		if (input !== this.input || !this.active) return false;
		this.close();
		return true;
	}

	private close(resetSource = true): void {
		this.generation++;
		this.compositionCommit = null;
		this.touchInPanel = false;
		if (this.active) {
			this.active.panel.empty();
			this.active.panel.setAttr("hidden", "hidden");
			if (resetSource) this.active.reset?.();
		}
		this.active = null;
		this.selected = 0;
		this.options = [];
		this.rowKeys = [];
	}

	private refresh(normalize = false): void {
		if (this.disposed || this.composing) return;
		if (normalize) for (const source of this.sources) source.normalize?.();
		const value = this.input.value;
		const cursor = this.input.selectionStart ?? value.length;
		for (const source of this.sources) {
			const result = source.query(value, cursor);
			if (result === null) continue;
			if (source !== this.active) this.close();
			this.active = source;
			const generation = ++this.generation;
			if (Array.isArray(result)) {
				this.show(source, result);
			} else {
				// Never allow the previous query to insert text while new results are pending.
				this.options = [];
				source.panel.setAttr("hidden", "hidden");
				void result.then(options => {
					if (generation === this.generation) this.show(source, options);
				}, () => { if (generation === this.generation) this.close(); });
			}
			return;
		}
		this.close();
	}

	private show(source: CompletionSource, options: CompletionOption[]): void {
		if (!options.length && !source.emptyLabel) { this.close(); return; }
		this.options = options;
		this.selected = Math.max(0, Math.min(this.selected, options.length - 1));
		const panel = source.panel;
		const sameRows = this.rowKeys.length === options.length
			&& options.every((option, index) => option.rowKey === this.rowKeys[index]);
		panel.removeAttribute("hidden");
		positionSuggestPanel(this.input, panel, source.width, source.inset ?? 0, this.placement);
		if (!sameRows || (!options.length && !panel.children.length)) {
			panel.empty();
			this.rowKeys = options.map(option => option.rowKey);
			for (const [index, option] of options.entries()) {
				const row = option.render(panel);
				row.addEventListener("mousedown", event => {
					event.preventDefault();
					const current = this.options[index];
					if (current && this.active === source && panel.children[index] === row) this.accept(current);
				});
			}
			if (source.emptyLabel && !options.length) panel.createDiv({ cls: "memos-tag-suggest-empty", text: source.emptyLabel() });
		}
		for (let index = 0; index < options.length; index++) {
			const row = panel.children[index];
			if (index === this.selected) row?.classList.add("is-selected");
			else row?.classList.remove("is-selected");
		}
		panel.children[this.selected]?.scrollIntoView({ block: "nearest" });
	}

	private accept(option: CompletionOption): void {
		const value = this.input.value;
		const cursor = this.input.selectionStart;
		this.close();
		const generation = this.generation;
		void option.accept(() => generation === this.generation && this.input.value === value && this.input.selectionStart === cursor);
	}

	private onKey(event: KeyboardEvent): void {
		const isImeKey = this.composing || event.isComposing || event.key === "Process";
		if (!this.active || isImeKey || event.defaultPrevented) return;
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			this.close();
			return;
		}
		const option = this.options[this.selected];
		if (!option) return;
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			const rows = this.active.panel.children;
			rows[this.selected]?.classList.remove("is-selected");
			const delta = event.key === "ArrowDown" ? 1 : -1;
			this.selected = (this.selected + delta + this.options.length) % this.options.length;
			rows[this.selected]?.classList.add("is-selected");
			rows[this.selected]?.scrollIntoView({ block: "nearest" });
		} else if (event.key === "#" && !event.ctrlKey && !event.metaKey && !event.altKey && option.anchor) {
			event.preventDefault();
			option.anchor();
		} else if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
			if (event.key === "Enter" && Date.now() - this.compositionEndedAt < 50) return;
			event.preventDefault();
			this.accept(option);
		}
	}
}
