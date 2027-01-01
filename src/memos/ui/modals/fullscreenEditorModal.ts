import { Modal, type App } from "obsidian";
import { t } from "../../../i18n";
import { ConfirmModal } from "./confirmModal";

export interface FullscreenEditorModalOptions {
	onDraftChange?: (value: string) => void;
	onDraftFlush?: (value: string) => void;
	onCancel?: () => void;
}

/**
 * 全屏编辑模态:移动端在小输入框中编辑长文本体验差,
 * 由 composer 的展开图标唤起,确认后把文本回写到原输入框。
 */
export class MemosFullscreenEditorModal extends Modal {
	private readonly initialValue: string;
	private readonly onSubmit: (value: string) => void;
	private readonly options: FullscreenEditorModalOptions;
	private cleanupListeners: (() => void) | null = null;
	private focusTimer: number | null = null;
	private textareaEl: HTMLTextAreaElement | null = null;
	private submitted = false;
	private cancelled = false;

	constructor(
		app: App,
		initialValue: string,
		onSubmit: (value: string) => void,
		options: FullscreenEditorModalOptions = {},
	) {
		super(app);
		this.initialValue = initialValue;
		this.onSubmit = onSubmit;
		this.options = options;
	}

	onOpen(): void {
		this.submitted = false;
		this.cancelled = false;
		this.modalEl.addClass("memos-fs-editor");
		this.contentEl.empty();

		const textareaEl = this.contentEl.createEl("textarea", {
			cls: "memos-fs-editor-input",
			placeholder: t("view.composerPlaceholder"),
		});
		textareaEl.value = this.initialValue;
		this.textareaEl = textareaEl;

		const emitDraft = (): void => {
			if (!this.submitted && !this.cancelled) {
				this.options.onDraftChange?.(textareaEl.value);
			}
		};
		const flushDraft = (): void => {
			if (!this.submitted && !this.cancelled) {
				(this.options.onDraftFlush ?? this.options.onDraftChange)?.(textareaEl.value);
			}
		};
		const onVisibilityChange = (): void => {
			const doc = textareaEl.ownerDocument ?? document;
			if (doc.visibilityState === "hidden") flushDraft();
		};
		const ownerDoc = textareaEl.ownerDocument ?? (typeof document !== "undefined" ? document : null);
		const ownerWin = ownerDoc?.defaultView ?? (typeof window !== "undefined" ? window : null);
		textareaEl.addEventListener("input", emitDraft);
		textareaEl.addEventListener("compositionend", emitDraft);
		textareaEl.addEventListener("change", emitDraft);
		textareaEl.addEventListener("blur", flushDraft);
		ownerDoc?.addEventListener("visibilitychange", onVisibilityChange);
		ownerDoc?.addEventListener("freeze", flushDraft);
		ownerWin?.addEventListener("pagehide", flushDraft);
		ownerWin?.addEventListener("beforeunload", flushDraft);
		ownerWin?.addEventListener("blur", flushDraft);
		this.cleanupListeners = () => {
			ownerDoc?.removeEventListener("visibilitychange", onVisibilityChange);
			ownerDoc?.removeEventListener("freeze", flushDraft);
			ownerWin?.removeEventListener("pagehide", flushDraft);
			ownerWin?.removeEventListener("beforeunload", flushDraft);
			ownerWin?.removeEventListener("blur", flushDraft);
		};

		const discardAndClose = (): void => {
			this.cancelled = true;
			this.options.onCancel?.();
			this.close();
		};

		const footerEl = this.contentEl.createDiv({ cls: "memos-fs-editor-footer" });
		const cancelButton = footerEl.createEl("button", {
			cls: "memos-fs-editor-button is-cancel",
			text: t("view.cancel"),
			attr: { type: "button" },
		});
		cancelButton.addEventListener("click", () => {
			if (textareaEl.value === this.initialValue) {
				discardAndClose();
				return;
			}
			new ConfirmModal(
				this.app,
				t("notices.discardUnsavedChangesConfirm"),
				discardAndClose,
				t("notices.discardChanges"),
			).open();
		});

		const submitButton = footerEl.createEl("button", {
			cls: "memos-fs-editor-button is-submit",
			text: t("view.done"),
			attr: { type: "button" },
		});
		submitButton.addEventListener("click", () => {
			this.submitted = true;
			this.onSubmit(textareaEl.value);
			this.close();
		});

		// 等模态动画完成后再聚焦,避免移动端键盘闪烁
		this.focusTimer = window.setTimeout(() => {
			this.focusTimer = null;
			textareaEl.focus();
		}, 100);
	}

	onClose(): void {
		if (this.focusTimer !== null) {
			window.clearTimeout?.(this.focusTimer);
			this.focusTimer = null;
		}
		// Passive dismiss (Escape, backdrop tap, close icon, Android Back, or teardown)
		// preserves live text back to the parent editor instead of discarding it.
		if (!this.submitted && !this.cancelled) {
			this.submitted = true;
			this.onSubmit(this.textareaEl?.value ?? this.initialValue);
		}
		this.cleanupListeners?.();
		this.cleanupListeners = null;
		this.textareaEl = null;
		this.contentEl.empty();
		this.modalEl.removeClass("memos-fs-editor");
	}
}
