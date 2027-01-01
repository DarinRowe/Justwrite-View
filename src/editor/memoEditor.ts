import { App, Component, MarkdownRenderer, Notice, Platform, TFile, setIcon } from "obsidian";
import type { MemosPluginSettings } from "../types";
import { t } from "../i18n";
import { buildAttachmentEmbedLink } from "../utils/embed";
import { insertTextAtCaret } from "../utils/text";
import { VoiceRecorder } from "../memos/ui/voiceRecorder";
import { AttachmentPickerModal } from "../memos/ui/modals/attachmentPickerModal";
import { MemosFullscreenEditorModal } from "../memos/ui/modals/fullscreenEditorModal";
import { CompletionPanel, measureTextareaCaretOffset, type CompletionPanelPlacement } from "./completionPanel";
import { wikilinkSource, type BlockIdPersistResult } from "./wikilinkSuggest";
import { tagSource } from "./tagSuggest";
import {
	clearWrapFormatting,
	isSelectionFormatted,
	toggleCodeText,
	toggleLinePrefixText,
	toggleOrderedListText,
	toggleWrapText,
	type TextEditResult,
} from "./markdownFormat";

const SELECTION_ACTIONS: ReadonlyArray<{ icon: string; labelKey: string; prefix: string; suffix: string }> = [
	{ icon: "bold", labelKey: "view.boldSelection", prefix: "**", suffix: "**" },
	{ icon: "italic", labelKey: "view.italicSelection", prefix: "*", suffix: "*" },
	{ icon: "strikethrough", labelKey: "view.strikeSelection", prefix: "~~", suffix: "~~" },
	{ icon: "highlighter", labelKey: "view.highlightSelection", prefix: "==", suffix: "==" },
	{ icon: "code", labelKey: "view.codeSelection", prefix: "`", suffix: "`" },
	{ icon: "sigma", labelKey: "view.mathSelection", prefix: "$", suffix: "$" },
	{ icon: "percent", labelKey: "view.commentSelection", prefix: "%%", suffix: "%%" },
];

const MIME_TO_EXTENSION: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif",
	"image/svg+xml": "svg",
	"image/bmp": "bmp",
	"image/avif": "avif",
	"image/heic": "heic",
	"image/heif": "heif",
	"image/tiff": "tiff",
};

function createLocalTimestampForFileName(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function lockEditorControls(rootEl: ParentNode | null | undefined, selector?: string): () => void {
	if (!rootEl) return () => {};
	const query = selector ? `${selector} button, ${selector} textarea, ${selector} input[type=date], ${selector} select` : "button, textarea";
	const controls = [...rootEl.querySelectorAll<HTMLButtonElement | HTMLTextAreaElement | HTMLInputElement | HTMLSelectElement>(query)];
	const previous = controls.map((control) => control.disabled);
	controls.forEach((control) => {
		control.disabled = true;
	});
	return () => controls.forEach((control, index) => {
		control.disabled = previous[index]!;
	});
}

const autosizeState = new WeakMap<HTMLTextAreaElement, { length: number; width: number; minHeight: number; lineCount: number }>();

function countNewlines(value: string): number {
	let count = 0;
	for (let i = 0; i < value.length; i++) {
		if (value.charCodeAt(i) === 10) count++;
	}
	return count;
}

export function autosizeTextarea(textareaEl: HTMLTextAreaElement, scrollContainer?: HTMLElement | null): void {
	if (!textareaEl.isConnected) return;
	// Mobile inline editors are flex height: 100% !important in CSS; inline height changes are overridden.
	if (
		textareaEl.classList?.contains("memos-inline-editor-input")
		&& textareaEl.ownerDocument?.body?.classList?.contains("is-mobile")
	) {
		return;
	}
	const value = textareaEl.value;
	const length = value.length;
	const clientWidth = textareaEl.clientWidth;
	const clientHeight = textareaEl.clientHeight;
	const currentScrollHeight = textareaEl.scrollHeight;
	const prev = autosizeState.get(textareaEl);
	const parsedHeight = Number.parseFloat(textareaEl.style.height);
	const hasExplicitHeight = Number.isFinite(parsedHeight) && parsedHeight > 0;
	const lineCount = countNewlines(value);

	if (clientHeight > 0 && hasExplicitHeight) {
		// Already overflowing a flex or max-height cap (style.height exceeds rendered clientHeight): visible height cannot change.
		if (currentScrollHeight > clientHeight + 1 && parsedHeight > clientHeight + 1) {
			autosizeState.set(textareaEl, { length, width: clientWidth, minHeight: prev?.minHeight ?? 0, lineCount });
			return;
		}
		// Same width and non-shrinking input without wrapping onto a new line: skip redundant height="auto" reflow.
		if (prev && prev.width === clientWidth && length >= prev.length && currentScrollHeight <= clientHeight + 1) {
			autosizeState.set(textareaEl, { length, width: clientWidth, minHeight: prev.minHeight, lineCount });
			return;
		}
		// Shrinking input that cannot reduce visual line count: either already at minHeight, or deleting within a single unwrapped line.
		if (prev && prev.width === clientWidth && length < prev.length && currentScrollHeight <= clientHeight + 1) {
			if (prev.minHeight > 0 && parsedHeight <= prev.minHeight + 1) {
				autosizeState.set(textareaEl, { length, width: clientWidth, minHeight: prev.minHeight, lineCount });
				return;
			}
			const deleted = prev.length - length;
			const cursor = textareaEl.selectionStart;
			if (
				deleted <= 4
				&& lineCount === prev.lineCount
				&& parsedHeight <= clientHeight + 1
				&& typeof cursor === "number"
			) {
				const lineStart = cursor > 0 ? value.lastIndexOf("\n", cursor - 1) + 1 : 0;
				const nextNl = value.indexOf("\n", cursor);
				const lineEnd = nextNl < 0 ? length : nextNl;
				const maxUnwrappedChars = Math.max(0, Math.floor((clientWidth - 24) / 20));
				if (lineEnd - lineStart + deleted <= maxUnwrappedChars) {
					autosizeState.set(textareaEl, { length, width: clientWidth, minHeight: prev.minHeight, lineCount });
					return;
				}
			}
		}
	}

	const prevScrollTop = textareaEl.scrollTop;
	const prevStreamScrollTop = scrollContainer ? scrollContainer.scrollTop : 0;

	// Growing onto a new line without shrinking: extend directly without collapsing to height="auto" first.
	if (currentScrollHeight > clientHeight + 1 && (!hasExplicitHeight || currentScrollHeight > parsedHeight)) {
		const nextHeight = `${currentScrollHeight}px`;
		if (textareaEl.style.height !== nextHeight) {
			textareaEl.setCssStyles({ height: nextHeight });
			if (textareaEl.scrollTop !== prevScrollTop) {
				textareaEl.scrollTop = prevScrollTop;
			}
			if (scrollContainer && scrollContainer.scrollTop !== prevStreamScrollTop) {
				scrollContainer.scrollTop = prevStreamScrollTop;
			}
		}
		autosizeState.set(textareaEl, { length, width: clientWidth, minHeight: prev?.minHeight ?? 0, lineCount });
		return;
	}

	const prevHeight = textareaEl.style.height;
	textareaEl.setCssStyles({ height: "auto" });
	const nextScrollHeight = textareaEl.scrollHeight;
	if (nextScrollHeight === 0) {
		if (prevHeight) textareaEl.setCssStyles({ height: prevHeight });
		return;
	}
	const nextHeight = `${nextScrollHeight}px`;
	const measuredMinHeight = prev && prev.width === clientWidth && prev.minHeight > 0
		? Math.min(prev.minHeight, nextScrollHeight)
		: (length === 0 ? nextScrollHeight : 0);
	textareaEl.setCssStyles({ height: nextHeight });
	autosizeState.set(textareaEl, { length, width: clientWidth, minHeight: measuredMinHeight, lineCount });
	if (nextHeight !== prevHeight) {
		if (textareaEl.scrollTop !== prevScrollTop) {
			textareaEl.scrollTop = prevScrollTop;
		}
		if (scrollContainer && scrollContainer.scrollTop !== prevStreamScrollTop) {
			scrollContainer.scrollTop = prevStreamScrollTop;
		}
	}
}

export interface RichEditorHost {
	app: App;
	owner: Component;
	voiceRecorder: VoiceRecorder;
	getScrollContainer: () => HTMLElement | null;
	getImageEmbedStyle: () => MemosPluginSettings["imageEmbedStyle"];
	getSuggestionTags: () => string[];
	ensureBlockId: (
		path: string,
		normalizedOffset: number,
		createId: (usedIds: string[]) => string,
	) => Promise<BlockIdPersistResult>;
	onBlockError: (reason: "not_found" | "out_of_range") => void;
	placement: CompletionPanelPlacement;
	scheduleTimeout: (callback: () => void, delay: number) => void;
	isClosed?: () => boolean;
}

export interface MemoEditorOptions {
	host: RichEditorHost;
	editorWrapEl: HTMLElement;
	toolsEl: HTMLElement;
	textareaClass: string;
	previewClass: string;
	previewToggleClass: string;
	placeholder: string;
	emptyPreviewText: string;
	sourcePath: string;
	getValue: () => string;
	setValue: (value: string) => void;
	getPreview: () => boolean;
	setPreview: (preview: boolean) => void;
	onBeforeInsert?: () => void;
	onAfterFullscreenSave?: (value: string) => void;
	onFlushDraft?: () => void;
	onFullscreenOpen?: () => void;
	onFullscreenDraftChange?: (value: string) => void;
	onFullscreenDraftFlush?: (value: string) => void;
	onFullscreenCancel?: () => void;
	resolveLiveTextarea?: () => HTMLTextAreaElement | null;
	resolveLivePreview?: () => HTMLElement | null;
}

export interface MountedMemoEditor {
	textareaEl: HTMLTextAreaElement;
	previewEl: HTMLElement;
	selectionToolbarEl: HTMLElement;
	renderPreviewState: () => Promise<void>;
	exitPreview: () => void;
	autosize: () => void;
	flushValue: (silent?: boolean) => void;
	dismissCompletion: (target: Element | null) => boolean;
}

const previewOwners = new WeakMap<HTMLElement, { owner: Component; parent: Component }>();

function clearOwnedMarkdownPreview(element: HTMLElement): void {
	const previous = previewOwners.get(element);
	if (previous) previous.parent.removeChild(previous.owner);
	previewOwners.delete(element);
	element.empty();
}

async function renderOwnedMarkdownPreview(
	host: RichEditorHost,
	element: HTMLElement,
	content: string,
	sourcePath: string,
): Promise<void> {
	if (host.isClosed?.() || !element.isConnected) return;
	clearOwnedMarkdownPreview(element);
	const owner = new Component();
	host.owner.addChild(owner);
	const container = element.createDiv();
	previewOwners.set(element, { owner, parent: host.owner });
	owner.register(() => {
		container.remove();
		previewOwners.delete(element);
	});
	await MarkdownRenderer.render(host.app, content, container, sourcePath, owner);
}

/**
 * Deep unified editor module shared by both the top Composer and Inline Card Editor.
 * Owns textarea autosize, selection toolbar, Markdown formatting, attachment/voice tools,
 * image paste, wikilink/tag completions, preview lifecycle, and mobile fullscreen modal.
 */
export function mountMemoEditor(options: MemoEditorOptions): MountedMemoEditor {
	const { host, editorWrapEl, toolsEl } = options;

	const textareaEl = editorWrapEl.createEl("textarea", {
		cls: options.textareaClass,
		attr: { placeholder: options.placeholder },
	});
	const previewEl = editorWrapEl.createDiv({ cls: `${options.previewClass} markdown-rendered` });
	const wikilinkSuggestEl = editorWrapEl.createDiv({ cls: "memos-wikilink-suggest", attr: { hidden: "hidden" } });
	const tagSuggestEl = editorWrapEl.createDiv({ cls: "memos-wikilink-suggest memos-tag-suggest", attr: { hidden: "hidden" } });
	const selectionToolbarEl = editorWrapEl.createDiv({ cls: "memos-selection-toolbar" });

	const renderPreviewContent = async (targetPreviewEl: HTMLElement): Promise<void> => {
		clearOwnedMarkdownPreview(targetPreviewEl);
		const value = options.getValue();
		if (!value.trim()) {
			targetPreviewEl.createDiv({
				cls: "memos-composer-preview-empty",
				text: options.emptyPreviewText,
			});
			return;
		}
		await renderOwnedMarkdownPreview(host, targetPreviewEl, value, options.sourcePath);
	};

	const notifyValueChange = (nextValue: string): void => {
		// Measure textarea geometry before setValue callbacks mutate sibling DOM (e.g. char counter).
		autosizeTextarea(textareaEl, host.getScrollContainer());
		options.setValue(nextValue);
		if (options.getPreview()) {
			void renderPreviewContent(previewEl);
		}
	};

	const applyEdit = (edit: TextEditResult): void => {
		textareaEl.focus();
		textareaEl.setSelectionRange(edit.insertStart, edit.insertEnd);
		insertTextAtCaret(textareaEl, edit.replacement);
		textareaEl.setSelectionRange(edit.nextStart, edit.nextEnd);
	};

	const insertText = (text: string): void => {
		options.onBeforeInsert?.();
		const liveTextarea = options.resolveLiveTextarea?.() ?? (textareaEl.isConnected ? textareaEl : null);
		if (!liveTextarea) {
			options.setValue(`${options.getValue()}${text}`);
			return;
		}
		liveTextarea.focus();
		liveTextarea.setSelectionRange(
			liveTextarea.selectionStart ?? liveTextarea.value.length,
			liveTextarea.selectionEnd ?? liveTextarea.value.length,
		);
		insertTextAtCaret(liveTextarea, text);
	};

	// Floating selection toolbar
	const selectionToolbarButtons: Array<{ btn: HTMLButtonElement; prefix: string; suffix: string }> = [];
	const toolbarState: SelectionToolbarState = {
		buttons: selectionToolbarButtons,
		visible: false,
		cachedWidth: 0,
		lastValue: "",
		lastStart: -1,
		lastEnd: -1,
		lastBaseTop: 0,
		lastBaseLeft: 0,
		lastLineHeight: 22,
	};
	for (const { icon, labelKey, prefix, suffix } of SELECTION_ACTIONS) {
		const btn = selectionToolbarEl.createEl("button", {
			cls: "memos-selection-toolbar-button",
			attr: { type: "button", "aria-label": t(labelKey) },
		});
		setIcon(btn, icon);
		btn.dataset.prefix = prefix;
		btn.dataset.suffix = suffix;
		selectionToolbarButtons.push({ btn, prefix, suffix });
		btn.addEventListener("mousedown", (event) => {
			event.preventDefault();
			const start = textareaEl.selectionStart ?? 0;
			const end = textareaEl.selectionEnd ?? 0;
			applyEdit(toggleWrapText(textareaEl.value, start, end, prefix, suffix));
			updateSelectionToolbar(selectionToolbarEl, textareaEl, toolbarState);
		});
	}
	selectionToolbarEl.createDiv({ cls: "memos-selection-toolbar-divider" });
	const clearBtn = selectionToolbarEl.createEl("button", {
		cls: "memos-selection-toolbar-button memos-selection-toolbar-clear",
		attr: { type: "button", "aria-label": t("view.clearFormat") },
	});
	setIcon(clearBtn, "eraser");
	clearBtn.addEventListener("mousedown", (event) => {
		event.preventDefault();
		const start = textareaEl.selectionStart ?? 0;
		const end = textareaEl.selectionEnd ?? 0;
		const edit = clearWrapFormatting(textareaEl.value, start, end);
		if (edit) applyEdit(edit);
		updateSelectionToolbar(selectionToolbarEl, textareaEl, toolbarState);
	});

	const syncToolbar = (): void => {
		updateSelectionToolbar(selectionToolbarEl, textareaEl, toolbarState);
	};
	let toolbarScrollFrame: number | null = null;
	const syncToolbarOnScroll = (): void => {
		if (!toolbarState.visible) return;
		if (toolbarScrollFrame !== null) return;
		const win = textareaEl.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : null);
		if (typeof win?.requestAnimationFrame === "function") {
			toolbarScrollFrame = win.requestAnimationFrame(() => {
				toolbarScrollFrame = null;
				updateSelectionToolbar(selectionToolbarEl, textareaEl, toolbarState, true);
			});
		} else {
			updateSelectionToolbar(selectionToolbarEl, textareaEl, toolbarState, true);
		}
	};
	textareaEl.addEventListener("select", syncToolbar);
	textareaEl.addEventListener("mouseup", () => { host.scheduleTimeout(syncToolbar, 10); });
	textareaEl.addEventListener("keyup", syncToolbar);
	textareaEl.addEventListener("scroll", syncToolbarOnScroll, { passive: true });
	textareaEl.addEventListener("blur", () => {
		if (toolbarState.visible) {
			toolbarState.visible = false;
			selectionToolbarEl.removeClass("is-visible");
		}
	});
	host.owner.register(() => {
		if (toolbarScrollFrame !== null) {
			const win = textareaEl.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : null);
			win?.cancelAnimationFrame?.(toolbarScrollFrame);
			toolbarScrollFrame = null;
		}
	});

	textareaEl.value = options.getValue();

	const flushValue = (silent = false): void => {
		if (textareaEl.value === options.getValue()) return;
		if (silent || host.isClosed?.()) {
			options.setValue(textareaEl.value);
			return;
		}
		notifyValueChange(textareaEl.value);
	};

	textareaEl.addEventListener("input", () => {
		notifyValueChange(textareaEl.value);
	});
	// Flush Android/iOS IME commits into live state (debounced persist) and force persist on change/blur.
	textareaEl.addEventListener("compositionend", () => {
		flushValue();
	});
	textareaEl.addEventListener("change", () => {
		flushValue();
		options.onFlushDraft?.();
	});
	textareaEl.addEventListener("blur", () => {
		flushValue();
		options.onFlushDraft?.();
	});
	textareaEl.addEventListener("paste", (event) => {
		void handleImagePaste(host, event, textareaEl, options.sourcePath);
	});

	const renderPreviewState = async (): Promise<void> => {
		if (options.getPreview()) {
			textareaEl.addClass("is-hidden");
			selectionToolbarEl.addClass("is-hidden");
			previewEl.addClass("is-visible");
			await renderPreviewContent(previewEl);
		} else {
			textareaEl.removeClass("is-hidden");
			selectionToolbarEl.removeClass("is-hidden");
			previewEl.removeClass("is-visible");
			clearOwnedMarkdownPreview(previewEl);
			autosizeTextarea(textareaEl, host.getScrollContainer());
		}
	};

	const setPreviewButtonVisual = (active: boolean): void => {
		const btn = toolsEl.querySelector(`.${options.previewToggleClass}`);
		if (btn instanceof HTMLElement) {
			setIcon(btn, active ? "pencil" : "eye");
			btn.toggleClass("is-active", active);
		}
	};

	const exitPreview = (): void => {
		if (!options.getPreview()) return;
		options.setPreview(false);
		setPreviewButtonVisual(false);
		textareaEl.removeClass("is-hidden");
		selectionToolbarEl.removeClass("is-hidden");
		previewEl.removeClass("is-visible");
		clearOwnedMarkdownPreview(previewEl);
	};

	previewEl.addEventListener("dblclick", () => {
		if (!options.getPreview()) return;
		exitPreview();
		autosizeTextarea(textareaEl, host.getScrollContainer());
		textareaEl.focus();
	});

	// Formatting + media + preview + fullscreen tools
	const addTool = (icon: string, label: string, onClick: () => void): HTMLButtonElement => {
		const btn = toolsEl.createEl("button", {
			cls: "memos-tool-button",
			attr: { "aria-label": label, type: "button" },
		});
		setIcon(btn, icon);
		btn.addEventListener("click", onClick);
		return btn;
	};
	const addDivider = (): void => {
		toolsEl.createDiv({ cls: "memos-tool-divider" });
	};

	addTool("square", t("view.insertTaskList"), () => {
		applyEdit(toggleLinePrefixText(textareaEl.value, textareaEl.selectionStart ?? 0, textareaEl.selectionEnd ?? 0, "- [ ] "));
	});
	addTool("square-check", t("view.insertCompletedTask"), () => {
		applyEdit(toggleLinePrefixText(textareaEl.value, textareaEl.selectionStart, textareaEl.selectionEnd, "- [x] "));
	});
	addTool("list", t("view.insertBulletList"), () => {
		applyEdit(toggleLinePrefixText(textareaEl.value, textareaEl.selectionStart ?? 0, textareaEl.selectionEnd ?? 0, "- "));
	});
	addTool("list-ordered", t("view.insertNumberedList"), () => {
		applyEdit(toggleOrderedListText(textareaEl.value, textareaEl.selectionStart ?? 0, textareaEl.selectionEnd ?? 0));
	});
	addTool("code", t("view.insertCode"), () => {
		applyEdit(toggleCodeText(textareaEl.value, textareaEl.selectionStart ?? 0, textareaEl.selectionEnd ?? 0));
	});
	addDivider();
	addTool("image", t("view.insertImage"), () => {
		new AttachmentPickerModal(host.app, options.sourcePath, host.getImageEmbedStyle(), (markdownLink) => {
			insertText(markdownLink);
		}).open();
	});
	mountVoiceToolButton(host, toolsEl, () => options.sourcePath, insertText);

	addDivider();
	const previewBtn = addTool(options.getPreview() ? "pencil" : "eye", t("view.togglePreview"), () => {
		const next = !options.getPreview();
		options.setPreview(next);
		setPreviewButtonVisual(next);
		void renderPreviewState();
	});
	previewBtn.addClass(options.previewToggleClass);
	previewBtn.toggleClass("is-active", options.getPreview());

	if (Platform?.isPhone) {
		addDivider();
		addTool("maximize", t("view.expandEditor"), () => {
			flushValue();
			options.onFullscreenOpen?.();
			new MemosFullscreenEditorModal(
				host.app,
				options.getValue(),
				(value) => {
					options.setValue(value);
					const liveTextarea = options.resolveLiveTextarea?.() ?? (textareaEl.isConnected ? textareaEl : null);
					if (liveTextarea) {
						liveTextarea.value = value;
						autosizeTextarea(liveTextarea, host.getScrollContainer());
					}
					options.onAfterFullscreenSave?.(value);
					options.onFlushDraft?.();
					const livePreview = options.resolveLivePreview?.() ?? (previewEl.isConnected ? previewEl : null);
					if (options.getPreview() && livePreview) {
						void renderPreviewContent(livePreview);
					}
				},
				{
					onDraftChange: options.onFullscreenDraftChange,
					onDraftFlush: options.onFullscreenDraftFlush,
					onCancel: options.onFullscreenCancel,
				},
			).open();
		});
	}

	// CompletionPanel wiring
	const controller = new CompletionPanel(
		textareaEl,
		[
			wikilinkSource({
				app: host.app,
				input: textareaEl,
				panel: wikilinkSuggestEl,
				get sourcePath() { return options.sourcePath; },
				onChange: notifyValueChange,
				ensureBlockId: host.ensureBlockId,
				onBlockError: host.onBlockError,
			}),
			tagSource(textareaEl, tagSuggestEl, host.getSuggestionTags, notifyValueChange),
		],
		host.placement,
	);
	let destroyed = false;
	host.owner.register(() => {
		destroyed = true;
		controller.destroy();
	});

	return {
		textareaEl,
		previewEl,
		selectionToolbarEl,
		renderPreviewState,
		exitPreview,
		autosize: () => autosizeTextarea(textareaEl, host.getScrollContainer()),
		flushValue,
		dismissCompletion: (target: Element | null) => (!destroyed ? controller.dismiss(target) : false),
	};
}

interface SelectionToolbarState {
	buttons: Array<{ btn: HTMLButtonElement; prefix: string; suffix: string }>;
	visible: boolean;
	cachedWidth: number;
	lastValue: string;
	lastStart: number;
	lastEnd: number;
	lastBaseTop: number;
	lastBaseLeft: number;
	lastLineHeight: number;
}

function updateSelectionToolbar(
	toolbarEl: HTMLElement,
	textareaEl: HTMLTextAreaElement,
	state: SelectionToolbarState,
	scrollOnly = false,
): void {
	const start = textareaEl.selectionStart ?? 0;
	const end = textareaEl.selectionEnd ?? 0;
	const ownerDoc = textareaEl.ownerDocument ?? document;
	if (start === end || ownerDoc.activeElement !== textareaEl) {
		if (state.visible) {
			state.visible = false;
			toolbarEl.removeClass("is-visible");
		}
		return;
	}
	const value = textareaEl.value;
	const selectionUnchanged = scrollOnly
		&& state.visible
		&& value === state.lastValue
		&& start === state.lastStart
		&& end === state.lastEnd;

	let caretTop: number;
	let caretLeft: number;
	let lineHeight: number;
	if (selectionUnchanged) {
		caretTop = state.lastBaseTop - textareaEl.scrollTop;
		caretLeft = state.lastBaseLeft - textareaEl.scrollLeft;
		lineHeight = state.lastLineHeight;
	} else {
		const caretOffset = measureTextareaCaretOffset(textareaEl);
		caretTop = caretOffset.top;
		caretLeft = caretOffset.left;
		lineHeight = caretOffset.lineHeight;
		state.lastBaseTop = caretTop + textareaEl.scrollTop;
		state.lastBaseLeft = caretLeft + textareaEl.scrollLeft;
		state.lastLineHeight = lineHeight;
	}

	const toolbarHeight = 36;
	const gap = 6;
	const rawTop = caretTop - toolbarHeight - gap;
	const preferredTop = rawTop < 0 ? caretTop + lineHeight + gap : rawTop;
	const maxTop = Math.max(0, textareaEl.clientHeight - toolbarHeight);
	const top = Math.min(Math.max(0, preferredTop), maxTop);
	if (!state.visible) {
		state.visible = true;
		toolbarEl.addClass("is-visible");
	}
	if (!state.cachedWidth) {
		state.cachedWidth = toolbarEl.offsetWidth || 250;
	}
	const maxLeft = Math.max(0, textareaEl.clientWidth - state.cachedWidth);
	const left = Math.min(Math.max(0, caretLeft), maxLeft);
	toolbarEl.style.top = `${top}px`;
	toolbarEl.style.left = `${left}px`;

	if (!selectionUnchanged) {
		state.lastValue = value;
		state.lastStart = start;
		state.lastEnd = end;
		for (let i = 0; i < state.buttons.length; i++) {
			const { btn, prefix, suffix } = state.buttons[i]!;
			btn.toggleClass("is-active", isSelectionFormatted(value, start, end, prefix, suffix));
		}
	}
}

function mountVoiceToolButton(
	host: RichEditorHost,
	parentEl: HTMLElement,
	getSourcePath: () => string,
	onInsert: (markdownLink: string) => void,
): void {
	const buttonEl = parentEl.createEl("button", {
		cls: "memos-tool-button",
		attr: { "aria-label": t("view.recordVoice"), type: "button" },
	});
	setIcon(buttonEl, "mic");
	let busy = false;
	let ownsRecording = false;
	let disposed = false;
	host.owner.register(() => {
		disposed = true;
		if (ownsRecording) host.voiceRecorder.cancel();
		ownsRecording = false;
	});

	const resetButton = (): void => {
		setIcon(buttonEl, "mic");
		buttonEl.removeClass("is-recording");
		buttonEl.setAttribute("aria-label", t("view.recordVoice"));
	};

	const tick = (): void => {
		if (!ownsRecording || !host.voiceRecorder.isRecording) return;
		const seconds = Math.floor(host.voiceRecorder.elapsedMs / 1000);
		buttonEl.setAttribute(
			"aria-label",
			`${t("view.stopRecording")} ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`,
		);
		host.scheduleTimeout(tick, 500);
	};

	buttonEl.addEventListener("click", () => {
		void (async () => {
			if (busy || disposed || (host.voiceRecorder.busy && !ownsRecording)) return;
			busy = true;
			try {
				if (ownsRecording) {
					const recording = await host.voiceRecorder.stop();
					ownsRecording = false;
					if (recording && !disposed) {
						try {
							const filename = `Voice recording ${createLocalTimestampForFileName(new Date())}.${recording.ext}`;
							const sourcePath = getSourcePath();
							const attachmentPath = await host.app.fileManager.getAvailablePathForAttachment(filename, sourcePath);
							const file = await host.app.vault.createBinary(attachmentPath, recording.buffer);
							if (disposed) return;
							onInsert(buildAttachmentEmbedLink(file, sourcePath, host.getImageEmbedStyle()));
							new Notice(t("notices.voiceSaved"));
						} catch (error) {
							console.error("Failed to save voice recording", error);
							new Notice(t("notices.voiceSaveFailed"));
						}
					}
					resetButton();
				} else {
					ownsRecording = true;
					if (!await host.voiceRecorder.start() || disposed) {
						ownsRecording = false;
						return;
					}
					setIcon(buttonEl, "square");
					buttonEl.addClass("is-recording");
					buttonEl.setAttribute("aria-label", t("view.stopRecording"));
					tick();
				}
			} catch (error) {
				ownsRecording = false;
				if (disposed) return;
				if (error instanceof DOMException && error.name === "NotAllowedError") {
					new Notice(t("notices.voiceMicDenied"));
				} else {
					new Notice(t("notices.voiceUnsupported"));
				}
				resetButton();
			} finally {
				busy = false;
			}
		})();
	});
}

export async function handleImagePaste(
	host: RichEditorHost,
	event: ClipboardEvent,
	textareaEl: HTMLTextAreaElement,
	sourcePath: string,
): Promise<void> {
	const items = event.clipboardData?.items;
	if (!items?.length) return;
	let imageFile: File | null = null;
	for (let i = 0; i < items.length; i++) {
		const item = items[i];
		if (item?.type.startsWith("image/")) {
			const file = item.getAsFile();
			if (file) {
				imageFile = file;
				break;
			}
		}
	}
	if (!imageFile) return;

	event.preventDefault();
	const selectionStart = textareaEl.selectionStart ?? textareaEl.value.length;
	const selectionEnd = textareaEl.selectionEnd ?? textareaEl.value.length;
	const currentValue = textareaEl.value;
	try {
		const ext = MIME_TO_EXTENSION[imageFile.type] ?? "png";
		const filename = `Pasted image ${createLocalTimestampForFileName(new Date())}.${ext}`;
		const attachmentPath = await host.app.fileManager.getAvailablePathForAttachment(filename, sourcePath);
		const attachmentFile: TFile = await host.app.vault.createBinary(attachmentPath, await imageFile.arrayBuffer());
		const markdownLink = buildAttachmentEmbedLink(attachmentFile, sourcePath, host.getImageEmbedStyle());
		if (host.isClosed?.() || !textareaEl.isConnected) return;
		// Never replace text typed or newly selected while the attachment was written.
		if (textareaEl.value === currentValue) {
			textareaEl.setRangeText(markdownLink, selectionStart, selectionEnd, "end");
		} else {
			const pos = textareaEl.selectionStart;
			textareaEl.setRangeText(markdownLink, pos, pos, "end");
		}
		textareaEl.dispatchEvent(new Event("input", { bubbles: true }));
		new Notice(t("notices.imageSaved"));
	} catch (error) {
		console.error("Failed to save pasted image", error);
		new Notice(t("notices.imageSaveFailed"));
	}
}
