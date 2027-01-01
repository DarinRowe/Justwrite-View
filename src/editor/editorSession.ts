import { mountMemoEditor, type MemoEditorOptions, type MountedMemoEditor } from "./memoEditor";

const DRAFT_SAVE_DEBOUNCE_MS = 200;

export type PendingEditorFocus = "end" | { start: number; end: number; scrollTop: number };

export interface EditorSessionConfig {
	textareaClass: string;
	getValue: () => string;
	setValue: (value: string) => void;
	/** Return false when the effective text should clear (rather than persist) the stored draft. */
	canPersist: (effectiveValue: string) => boolean;
	/** Optional key representing the persisted payload so unchanged values skip redundant writes. */
	getPersistKey?: (effectiveValue: string) => string;
	/** Persist `effectiveValue` or clear storage when passed `null`. */
	saveDraft?: (effectiveValue: string | null) => void;
	/** Called when the user edits text (live typing or fullscreen modal) to clear auto-restored markers. */
	onUserEdit?: () => void;
	scheduleTimeout: (callback: () => void, delay: number) => void;
}

export type EditorSessionMountOptions = Omit<
	MemoEditorOptions,
	| "textareaClass"
	| "getValue"
	| "setValue"
	| "onFlushDraft"
	| "onFullscreenOpen"
	| "onFullscreenDraftChange"
	| "onFullscreenDraftFlush"
	| "onFullscreenCancel"
> & {
	onAfterChange?: (value: string) => void;
};

/**
 * Deep editor-session module shared by MemoComposer and InlineEditSession behind MemoEditor's seam.
 * Owns mounted editor lifecycle, debounced draft persistence with ownership guards, IME/background
 * flushing, fullscreen modal draft mirroring, and focus/caret capture & restore.
 */
export class EditorSession {
	private mountedEditor: MountedMemoEditor | null = null;
	private pendingFocus: PendingEditorFocus | null = null;
	private draftSaveTimer: number | null = null;
	private ownsPersistedDraft = false;
	private lastPersistedKey: string | null = null;
	private isFullscreenOpen = false;
	private fullscreenDraft: string | null = null;

	constructor(private readonly config: EditorSessionConfig) {}

	get mounted(): MountedMemoEditor | null {
		return this.mountedEditor;
	}

	markRestoredDraft(): void {
		this.ownsPersistedDraft = true;
	}

	requestFocusEnd(): void {
		this.pendingFocus = "end";
	}

	clearPendingFocus(): void {
		this.pendingFocus = null;
	}

	private clearDraftSaveTimer(): void {
		if (this.draftSaveTimer !== null && typeof window !== "undefined") {
			window.clearTimeout(this.draftSaveTimer);
		}
		this.draftSaveTimer = null;
	}

	schedulePersist(): void {
		if (!this.config.saveDraft) return;
		this.clearDraftSaveTimer();
		if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
			this.draftSaveTimer = window.setTimeout(() => {
				this.draftSaveTimer = null;
				this.persistNow();
			}, DRAFT_SAVE_DEBOUNCE_MS);
		} else {
			this.persistNow();
		}
	}

	persistNow(): void {
		this.clearDraftSaveTimer();
		if (!this.config.saveDraft) return;
		const effectiveValue = this.isFullscreenOpen && this.fullscreenDraft !== null
			? this.fullscreenDraft
			: this.config.getValue();
		if (!this.config.canPersist(effectiveValue)) {
			if (this.ownsPersistedDraft) {
				this.ownsPersistedDraft = false;
				this.lastPersistedKey = null;
				this.config.saveDraft(null);
			}
			return;
		}
		const persistKey = this.config.getPersistKey ? this.config.getPersistKey(effectiveValue) : effectiveValue;
		if (this.ownsPersistedDraft && this.lastPersistedKey === persistKey) {
			return;
		}
		this.ownsPersistedDraft = true;
		this.lastPersistedKey = persistKey;
		this.config.saveDraft(effectiveValue);
	}

	flushLiveInput(silent = false): void {
		if (this.isFullscreenOpen) return;
		this.mountedEditor?.flushValue(silent);
	}

	flushAndPersist(silent = false): void {
		this.flushLiveInput(silent);
		this.persistNow();
	}

	/** Clear owned persisted draft and reset transient fullscreen/focus/mounted state. */
	clear(): void {
		this.clearDraftSaveTimer();
		this.pendingFocus = null;
		this.mountedEditor = null;
		this.isFullscreenOpen = false;
		this.fullscreenDraft = null;
		this.lastPersistedKey = null;
		if (this.ownsPersistedDraft) {
			this.ownsPersistedDraft = false;
			this.config.saveDraft?.(null);
		}
	}

	/** Release session state without touching persisted storage (e.g. mode mismatch before user edits). */
	releaseWithoutClearing(): void {
		this.clearDraftSaveTimer();
		this.pendingFocus = null;
		this.mountedEditor = null;
		this.isFullscreenOpen = false;
		this.fullscreenDraft = null;
		this.lastPersistedKey = null;
		this.ownsPersistedDraft = false;
	}

	rememberFocus(parent: HTMLElement | null | undefined): void {
		this.flushLiveInput();
		const input = parent?.ownerDocument?.activeElement;
		if (
			!parent
			|| !input
			|| input.tagName !== "TEXTAREA"
			|| !input.classList.contains(this.config.textareaClass)
			|| !parent.contains(input)
		) {
			return;
		}
		const textarea = input as HTMLTextAreaElement;
		this.pendingFocus = {
			start: textarea.selectionStart ?? textarea.value.length,
			end: textarea.selectionEnd ?? textarea.value.length,
			scrollTop: textarea.scrollTop,
		};
	}

	mount(options: EditorSessionMountOptions): MountedMemoEditor {
		const { onAfterChange, onAfterFullscreenSave, ...editorOpts } = options;
		const mounted = mountMemoEditor({
			...editorOpts,
			textareaClass: this.config.textareaClass,
			getValue: () => this.config.getValue(),
			setValue: (value) => {
				this.config.setValue(value);
				this.config.onUserEdit?.();
				onAfterChange?.(value);
				this.schedulePersist();
			},
			onAfterFullscreenSave: (value) => {
				this.isFullscreenOpen = false;
				this.fullscreenDraft = null;
				onAfterFullscreenSave?.(value);
			},
			onFlushDraft: () => {
				this.persistNow();
			},
			onFullscreenOpen: () => {
				this.isFullscreenOpen = true;
				this.fullscreenDraft = this.config.getValue();
			},
			onFullscreenDraftChange: (value) => {
				this.isFullscreenOpen = true;
				this.fullscreenDraft = value;
				this.config.onUserEdit?.();
				this.schedulePersist();
			},
			onFullscreenDraftFlush: (value) => {
				this.isFullscreenOpen = true;
				this.fullscreenDraft = value;
				this.persistNow();
			},
			onFullscreenCancel: () => {
				this.isFullscreenOpen = false;
				this.fullscreenDraft = null;
				this.persistNow();
			},
		});
		this.mountedEditor = mounted;
		return mounted;
	}

	/** Restore captured caret/focus after render if the editor is visible and not in preview. */
	restorePendingFocus(shouldRestore = true): void {
		const focus = this.pendingFocus;
		this.pendingFocus = null;
		const textareaEl = this.mountedEditor?.textareaEl;
		if (!focus || !shouldRestore || !textareaEl) return;
		this.config.scheduleTimeout(() => {
			if (!textareaEl.isConnected) return;
			const doc = textareaEl.ownerDocument;
			if (focus !== "end" && doc.activeElement && doc.activeElement !== doc.body && doc.activeElement !== textareaEl) {
				return;
			}
			textareaEl.focus({ preventScroll: true });
			if (focus === "end") {
				textareaEl.setSelectionRange(textareaEl.value.length, textareaEl.value.length);
			} else {
				textareaEl.setSelectionRange(focus.start, focus.end);
				textareaEl.scrollTop = focus.scrollTop;
			}
		}, 0);
	}

	autosize(): void {
		this.mountedEditor?.autosize();
	}

	exitPreview(): void {
		this.mountedEditor?.exitPreview();
	}

	dismissCompletion(target: Element | null): boolean {
		return this.mountedEditor?.dismissCompletion(target) ?? false;
	}

	dispose(silent = true): void {
		this.flushAndPersist(silent);
		this.mountedEditor = null;
	}
}
