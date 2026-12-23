import { Component, Notice } from "obsidian";
import type { MemoEntry, StreamSourceMode } from "../../types";
import { t } from "../../i18n";
import { normalizeMemoBody } from "../core/parser";
import {
	lockEditorControls,
	mountMemoEditor,
	type MountedMemoEditor,
	type RichEditorHost,
} from "../../editor/memoEditor";
import { memoDisclosureKey } from "./memoStream";

export interface InlineEditHost {
	getRootContainer: () => HTMLElement | null;
	createEditorHost: (owner: Component) => RichEditorHost;
	saveMemo: (entry: MemoEntry, content: string) => Promise<boolean>;
	saveJournal: (entry: MemoEntry, content: string) => Promise<boolean>;
	migrateExpandedDisclosureKey: (oldKey: string, nextKey: string) => void;
	replaceVisibleCard: (entry: MemoEntry) => boolean;
	rerenderStream: () => void;
	afterSave: () => Promise<void>;
	scheduleTimeout: (callback: () => void, delay: number) => void;
}

/**
 * Deep inline-editing session module owning the single-source-of-truth state machine
 * (target, Disclosure Key, draft text, preview flag, focus capture/restore, save lock,
 * Escape/outside-click handling, and atomic state reset on every exit path).
 */
export class InlineEditSession {
	editingId: string | null = null;
	target: MemoEntry | null = null;
	value = "";
	isPreview = false;
	isSaving = false;
	private pendingFocus: "end" | { start: number; end: number; scrollTop: number } | null = null;
	private mountedEditor: MountedMemoEditor | null = null;

	constructor(private readonly host: InlineEditHost) {}

	isActive(): boolean {
		return this.editingId !== null;
	}

	isEditingKey(disclosureKey: string): boolean {
		return this.editingId !== null && this.editingId === disclosureKey;
	}

	getStreamTarget(): { memo: MemoEntry; id: string } | null {
		return this.target && this.editingId ? { memo: this.target, id: this.editingId } : null;
	}

	/** Atomically resets every inline-edit field so no exit path can leak preview or draft state. */
	clear(): void {
		this.editingId = null;
		this.target = null;
		this.value = "";
		this.isPreview = false;
		this.pendingFocus = null;
		this.mountedEditor = null;
	}

	clearIfMatching(memo: MemoEntry): boolean {
		if (this.editingId === memoDisclosureKey(memo)) {
			this.clear();
			return true;
		}
		return false;
	}

	private canLeave(): boolean {
		if (!this.isSaving && (!this.target || this.value === this.target.content)) return true;
		new Notice(t("notices.finishInlineEdit"));
		return false;
	}

	handleSourceModeChange(nextMode: StreamSourceMode): boolean {
		if (!this.target || nextMode === "all" || (nextMode === "journal") === (this.target.kind === "journal")) return true;
		if (!this.canLeave()) return false;
		this.clear();
		return true;
	}

	dismissCompletion(target: Element | null): boolean {
		return this.mountedEditor?.dismissCompletion(target) ?? false;
	}

	begin(memo: MemoEntry): void {
		if (this.target === memo || this.isEditingKey(memoDisclosureKey(memo)) || !this.canLeave()) return;
		const previous = this.target;
		this.editingId = memoDisclosureKey(memo);
		this.target = memo;
		this.value = memo.content;
		this.pendingFocus = "end";
		this.isPreview = false;
		if ((previous && !this.host.replaceVisibleCard(previous)) || !this.host.replaceVisibleCard(memo)) {
			this.host.rerenderStream();
		}
	}

	cancel(): void {
		if (!this.editingId || this.isSaving) {
			return;
		}
		const target = this.target;
		this.clear();
		if (!target || !this.host.replaceVisibleCard(target)) {
			this.host.rerenderStream();
		}
	}

	async save(fallbackMemo?: MemoEntry): Promise<void> {
		if (!this.value.trim()) {
			new Notice(t("notices.writeSomethingFirst"));
			return;
		}
		if (this.isSaving) return;

		const target = this.target ?? fallbackMemo;
		if (!target) return;

		const isJournal = target.kind === "journal";
		const content = this.value;
		const nextNormalized = normalizeMemoBody(content);
		const targetNormalized = normalizeMemoBody(target.content);
		if (nextNormalized === targetNormalized) {
			this.cancel();
			return;
		}

		this.isSaving = true;
		const unlock = lockEditorControls(this.host.getRootContainer(), ".memos-inline-editor");
		try {
			const saved = isJournal
				? await this.host.saveJournal(target, content)
				: await this.host.saveMemo(target, content);
			if (!saved) return;

			const oldKey = memoDisclosureKey(target);
			if (nextNormalized) {
				this.host.migrateExpandedDisclosureKey(oldKey, memoDisclosureKey({ ...target, content: nextNormalized }));
			}

			if (this.value === content && this.target === target) {
				this.clear();
			} else if (this.target === target) {
				this.target = { ...target, content: nextNormalized || content };
				this.editingId = memoDisclosureKey(this.target);
			}

			new Notice(t(isJournal ? "notices.journalUpdated" : "notices.memoUpdated"));
			await this.host.afterSave();
		} finally {
			this.isSaving = false;
			unlock();
		}
	}

	rememberFocus(parent: HTMLElement | null | undefined): void {
		const input = parent?.ownerDocument?.activeElement;
		if (
			!parent
			|| !input
			|| input.tagName !== "TEXTAREA"
			|| !input.classList.contains("memos-inline-editor-input")
			|| !parent.contains(input)
		) {
			return;
		}
		const textarea = input as HTMLTextAreaElement;
		this.pendingFocus = {
			start: textarea.selectionStart,
			end: textarea.selectionEnd,
			scrollTop: textarea.scrollTop,
		};
	}

	handleOutsideClick(event: MouseEvent): void {
		if (!this.editingId || this.isSaving) {
			return;
		}
		const target = event.target as HTMLElement | null;
		if (target?.closest(".memos-inline-editor") || target?.closest(".memos-card")) {
			return;
		}
		// Never silently discard unsaved inline edits on a stray click outside the card.
		if (this.target && this.value !== this.target.content) {
			return;
		}
		this.cancel();
	}

	handleWindowEscape(event: KeyboardEvent, viewContainerEl: HTMLElement): boolean {
		if (!this.editingId || this.isSaving) {
			return false;
		}
		if (document.body.querySelector(".menu")) {
			return false;
		}
		const activeEl = document.activeElement;
		const eventTarget = event.target instanceof Node ? event.target : null;
		if (eventTarget instanceof HTMLInputElement && eventTarget.classList.contains("memos-search")) {
			return false;
		}
		const isInsideView =
			(activeEl instanceof Node && viewContainerEl.contains(activeEl)) ||
			(eventTarget !== null && viewContainerEl.contains(eventTarget));
		if (!isInsideView) {
			return false;
		}
		event.preventDefault();
		event.stopPropagation();
		event.stopImmediatePropagation();
		this.cancel();
		return true;
	}

	render(parentEl: HTMLElement, memo: MemoEntry, owner: Component): void {
		const isJournal = memo.kind === "journal";
		const placeholder = isJournal ? t("view.journalComposerPlaceholder") : t("view.composerPlaceholder");
		const editorEl = parentEl.createDiv({ cls: "memos-inline-editor" });
		const editorWrapEl = editorEl.createDiv({ cls: "memos-inline-editor-body" });
		const footerEl = editorEl.createDiv({ cls: "memos-inline-editor-footer" });
		const toolsEl = footerEl.createDiv({ cls: "memos-inline-editor-tools" });
		const actionsEl = footerEl.createDiv({ cls: "memos-inline-editor-actions" });
		const counterEl = actionsEl.createDiv({
			cls: "memos-inline-editor-count",
			text: String(this.value.length),
		});

		const mounted = mountMemoEditor({
			host: this.host.createEditorHost(owner),
			editorWrapEl,
			toolsEl,
			textareaClass: "memos-inline-editor-input",
			previewClass: "memos-inline-editor-preview",
			previewToggleClass: "memos-inline-preview-toggle",
			placeholder,
			emptyPreviewText: placeholder,
			sourcePath: memo.sourcePath,
			getValue: () => this.value,
			setValue: (value) => {
				this.value = value;
				counterEl.setText(String(value.length));
			},
			getPreview: () => this.isPreview,
			setPreview: (preview) => {
				this.isPreview = preview;
			},
			onAfterFullscreenSave: (value) => {
				const liveCounter = this.host.getRootContainer()?.querySelector<HTMLElement>(".memos-inline-editor-count");
				liveCounter?.setText(String(value.length));
			},
			resolveLiveTextarea: () => this.host.getRootContainer()?.querySelector<HTMLTextAreaElement>(".memos-inline-editor-input") ?? null,
			resolveLivePreview: () => this.host.getRootContainer()?.querySelector<HTMLElement>(".memos-inline-editor-preview") ?? null,
		});
		this.mountedEditor = mounted;
		const { textareaEl } = mounted;

		const cancelButton = actionsEl.createEl("button", {
			cls: "memos-inline-editor-cancel",
			text: t("view.cancel"),
			attr: { type: "button" },
		});
		cancelButton.addEventListener("click", () => {
			this.cancel();
		});

		const submitLabel = isJournal ? t("view.save") : t("view.saveMemo");
		const submitButton = actionsEl.createEl("button", {
			cls: "memos-inline-editor-submit",
			text: submitLabel,
			attr: { "aria-label": submitLabel, type: "button" },
		});
		submitButton.addEventListener("click", () => {
			void this.save(memo);
		});

		void mounted.renderPreviewState();
		const focus = this.pendingFocus;
		this.pendingFocus = null;
		if (focus && !this.isPreview) {
			this.host.scheduleTimeout(() => {
				if (!textareaEl.isConnected) return;
				const doc = textareaEl.ownerDocument;
				if (focus !== "end" && doc.activeElement !== doc.body && doc.activeElement !== textareaEl) return;
				textareaEl.focus({ preventScroll: true });
				if (focus === "end") {
					textareaEl.setSelectionRange(textareaEl.value.length, textareaEl.value.length);
				} else {
					textareaEl.setSelectionRange(focus.start, focus.end);
					textareaEl.scrollTop = focus.scrollTop;
				}
			}, 0);
		}
	}
}
