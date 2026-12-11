import { Component, Notice, Platform, setIcon } from "obsidian";
import type { MemoEntry, StreamSourceMode } from "../../types";
import { t } from "../../i18n";
import {
	DEFAULT_JOURNAL_HEADINGS,
	type JournalConcept,
	type JournalSectionOption,
} from "../core/journalCapture";
import {
	autosizeTextarea,
	lockEditorControls,
	mountMemoEditor,
	type MountedMemoEditor,
	type RichEditorHost,
} from "../../editor/memoEditor";

export interface MemoComposerHost {
	getSourceMode: () => StreamSourceMode;
	getSourcePath: () => string;
	getRootContainer: () => HTMLElement | null;
	getScrollContainer: () => HTMLElement | null;
	getSavedJournalConcept: () => string | undefined;
	onJournalConceptChange: (concept: JournalConcept) => void;
	createEditorHost: (owner: Component) => RichEditorHost;
	saveMemo: (content: string) => Promise<boolean>;
	saveJournal: (concept: JournalConcept, content: string) => Promise<boolean>;
	openTodayJournal: () => Promise<void>;
	afterSave: () => Promise<void>;
	scheduleTimeout: (callback: () => void, delay: number) => void;
}

/**
 * Deep composer module owning draft text, Journal concept routing, mobile collapse/expand
 * behavior, quote insertion, save locking, and MemoEditor wiring behind one interface.
 */
export class MemoComposer {
	value = "";
	isPreview = false;
	isSaving = false;
	isExpanded = !Platform?.isPhone;
	journalSections: JournalSectionOption[] = DEFAULT_JOURNAL_HEADINGS
		? DEFAULT_JOURNAL_HEADINGS.map((item) => ({ ...item }))
		: [];
	private mountedEditor: MountedMemoEditor | null = null;
	private rootEl: HTMLElement | null = null;

	constructor(private readonly host: MemoComposerHost) {}

	updateJournalSections(sections: JournalSectionOption[]): void {
		if (sections.length) {
			this.journalSections = sections;
		}
	}

	getActiveJournalConcept(): JournalConcept {
		const saved = this.host.getSavedJournalConcept();
		if (saved && this.journalSections.some((item) => item.concept === saved)) {
			return saved as JournalConcept;
		}
		if (this.journalSections.some((item) => item.concept === "Summary")) {
			return "Summary";
		}
		return this.journalSections[0]?.concept ?? "Summary";
	}

	getJournalPlaceholder(concept: JournalConcept): string {
		switch (concept) {
			case "Done":
				return t("view.journalPlaceholderDone");
			case "Todo":
				return t("view.journalPlaceholderTodo");
			case "Highlights":
			case "Grateful":
				return t("view.journalPlaceholderBullet");
			case "Weather":
				return t("view.journalComposerPlaceholder");
			default:
				return t("view.journalPlaceholderProse");
		}
	}

	getCollapsedLabel(): string {
		switch (this.host.getSourceMode()) {
			case "journal":
				return t("view.quickCaptureJournal");
			case "all":
				return t("view.quickCaptureAll");
			case "memos":
			default:
				return t("view.quickCaptureMemo");
		}
	}

	setJournalConcept(concept: JournalConcept): void {
		if (this.host.getSavedJournalConcept() === concept) return;
		this.host.onJournalConceptChange(concept);
		const placeholder = this.getJournalPlaceholder(concept);
		const textareaEl = this.resolveLiveTextarea();
		if (textareaEl) {
			textareaEl.placeholder = placeholder;
		}
	}

	onSourceModeChange(): void {
		if (Platform?.isPhone && !this.value.trim()) {
			this.isExpanded = false;
		}
	}

	dismissCompletion(target: Element | null): boolean {
		return this.mountedEditor?.dismissCompletion(target) ?? false;
	}

	render(parentEl: HTMLElement, owner: Component): HTMLElement {
		const sourceMode = this.host.getSourceMode();
		const isJournalMode = sourceMode === "journal";
		const composerEl = parentEl.createDiv({
			cls: `memos-composer${isJournalMode ? " is-journal-composer" : ""}`,
		});
		this.rootEl = composerEl;

		const composerPlaceholder = isJournalMode
			? this.getJournalPlaceholder(this.getActiveJournalConcept())
			: sourceMode === "all"
				? t("view.composerPlaceholderAll")
				: t("view.composerPlaceholder");
		const collapsedPlaceholder = this.getCollapsedLabel();

		// 收缩条:空闲时显示占位文案,有未发草稿/引用时明确提示并支持一键清空
		const collapsedRowEl = composerEl.createDiv({ cls: "memos-composer-collapsed-row" });
		const collapsedBarEl = collapsedRowEl.createEl("button", {
			cls: "memos-composer-collapsed-bar",
			attr: { type: "button", "aria-expanded": "false" },
		});
		collapsedBarEl.dataset.placeholder = collapsedPlaceholder;
		const collapsedIconEl = collapsedBarEl.createSpan({ cls: "memos-composer-collapsed-icon" });
		setIcon(collapsedIconEl, "plus");
		collapsedBarEl.createSpan({ cls: "memos-composer-collapsed-text", text: collapsedPlaceholder });

		const collapsedClearBtn = collapsedRowEl.createEl("button", {
			cls: "memos-composer-collapsed-clear",
			attr: {
				type: "button",
				"aria-label": t("view.clearDraft"),
				title: t("view.clearDraft"),
			},
		});
		setIcon(collapsedClearBtn, "x");
		collapsedClearBtn.hidden = true;
		collapsedClearBtn.addEventListener("click", (event) => {
			event.preventDefault();
			event.stopPropagation();
			this.clearDraft(false);
		});

		if (isJournalMode) {
			this.renderJournalHeader(composerEl);
		}

		const editorWrapEl = composerEl.createDiv({ cls: "memos-composer-editor" });
		const footerEl = composerEl.createDiv({ cls: "memos-composer-footer" });
		const toolsEl = footerEl.createDiv({ cls: "memos-composer-tools" });

		const mounted = mountMemoEditor({
			host: this.host.createEditorHost(owner),
			editorWrapEl,
			toolsEl,
			textareaClass: "memos-composer-input",
			previewClass: "memos-composer-preview",
			previewToggleClass: "memos-preview-toggle",
			placeholder: composerPlaceholder,
			emptyPreviewText: t("view.composerPlaceholder"),
			sourcePath: this.host.getSourcePath(),
			getValue: () => this.value,
			setValue: (value) => {
				this.value = value;
				this.syncDraftUI(composerEl);
			},
			getPreview: () => this.isPreview,
			setPreview: (preview) => {
				this.isPreview = preview;
			},
			onAfterFullscreenSave: () => {
				this.setCollapsed(false);
			},
			resolveLiveTextarea: () => this.resolveLiveTextarea(),
			resolveLivePreview: () => this.resolveLivePreview(),
		});
		this.mountedEditor = mounted;
		const { textareaEl } = mounted;

		if (!this.isExpanded && !this.value) {
			composerEl.addClass("is-collapsed");
		}

		const expandAndFocusComposer = (): void => {
			if (!composerEl.hasClass("is-collapsed")) {
				textareaEl.focus();
				return;
			}
			this.isExpanded = true;
			this.setCollapsed(false);
			textareaEl.focus();
		};
		// Expand synchronously on pointerdown so tapping '+' while search is focused never
		// blurs search first and shifts the Clear Draft '×' button under the user's finger.
		collapsedBarEl.addEventListener("pointerdown", (event) => {
			if (event.button !== 0 && event.pointerType === "mouse") return;
			event.preventDefault();
			expandAndFocusComposer();
		});
		collapsedBarEl.addEventListener("click", () => {
			expandAndFocusComposer();
		});
		textareaEl.addEventListener("focus", () => {
			this.isExpanded = true;
			this.setCollapsed(false);
		});
		composerEl.addEventListener("focusout", (event) => {
			if (!Platform?.isPhone) {
				return;
			}
			const nextTarget = event.relatedTarget as Node | null;
			if (nextTarget && composerEl.contains(nextTarget)) {
				return;
			}
			this.host.scheduleTimeout(() => {
				if (this.value.trim() || this.isPreview) {
					return;
				}
				if (composerEl.contains(document.activeElement)) {
					return;
				}
				this.setCollapsed(true);
			}, 120);
		});

		void mounted.renderPreviewState();

		const footerActionsEl = footerEl.createDiv({ cls: "memos-composer-footer-actions" });
		const clearDraftButton = footerActionsEl.createEl("button", {
			cls: "memos-tool-button memos-composer-clear",
			attr: {
				type: "button",
				"aria-label": t("view.clearDraft"),
				title: t("view.clearDraft"),
			},
		});
		setIcon(clearDraftButton, "eraser");
		clearDraftButton.hidden = true;
		clearDraftButton.addEventListener("click", () => {
			this.clearDraft(true);
		});

		const collapseButton = footerActionsEl.createEl("button", {
			cls: "memos-tool-button memos-composer-collapse",
			attr: {
				type: "button",
				"aria-label": t("view.collapseComposer"),
				title: t("view.collapseComposer"),
			},
		});
		setIcon(collapseButton, "chevron-up");
		collapseButton.addEventListener("click", () => {
			this.setCollapsed(true);
			collapsedBarEl.focus();
		});

		const submitLabel = isJournalMode ? t("view.saveJournal") : t("view.saveMemo");
		const submitButton = footerActionsEl.createEl("button", {
			cls: "memos-submit",
			text: submitLabel,
		});
		submitButton.setAttribute("aria-label", submitLabel);
		submitButton.addEventListener("click", () => {
			void this.save();
		});

		this.syncDraftUI(composerEl);
		return composerEl;
	}

	async save(): Promise<void> {
		if (!this.value.trim()) {
			new Notice(t("notices.writeSomethingFirst"));
			return;
		}
		if (this.isSaving) return;

		this.isSaving = true;
		const composerInputBeforeSave = this.resolveLiveTextarea();
		const wasComposerFocused = Boolean(
			composerInputBeforeSave
			&& typeof document !== "undefined"
			&& document.activeElement === composerInputBeforeSave,
		);
		const unlock = lockEditorControls(this.host.getRootContainer(), ".memos-composer");
		const isJournalMode = this.host.getSourceMode() === "journal";
		const content = this.value;
		try {
			const saved = isJournalMode
				? await this.host.saveJournal(this.getActiveJournalConcept(), content)
				: await this.host.saveMemo(content);
			if (!saved) return;
			if (this.value === content) {
				this.value = "";
				this.clearInput();
				if (Platform?.isPhone) {
					this.setCollapsed(true);
				}
			}
			new Notice(t(isJournalMode ? "notices.journalSaved" : "notices.savedToToday"));
			await this.host.afterSave();
		} finally {
			this.isSaving = false;
			unlock();
			if (wasComposerFocused && this.isExpanded && !this.isPreview) {
				const liveInput = this.resolveLiveTextarea();
				if (liveInput && !liveInput.disabled) liveInput.focus();
			}
		}
	}

	setCollapsed(collapsed: boolean): void {
		this.isExpanded = !collapsed;
		const composerEl = this.resolveLiveComposer();
		if (composerEl) {
			composerEl.toggleClass("is-collapsed", collapsed);
			composerEl.querySelector(".memos-composer-collapsed-bar")?.setAttribute("aria-expanded", String(!collapsed));
			this.syncDraftUI(composerEl);
		}
	}

	exitPreview(): void {
		this.mountedEditor?.exitPreview();
	}

	clearInput(): void {
		this.exitPreview();
		const textareaEl = this.resolveLiveTextarea();
		if (textareaEl) {
			textareaEl.value = "";
			autosizeTextarea(textareaEl, this.host.getScrollContainer());
		}
		this.syncDraftUI();
	}

	clearDraft(focusInput = true): void {
		this.value = "";
		this.clearInput();
		if (focusInput) {
			this.resolveLiveTextarea()?.focus();
		}
	}

	syncDraftUI(composerEl?: HTMLElement | null): void {
		const root = composerEl ?? this.resolveLiveComposer();
		if (!root) return;
		const trimmed = this.value.trim();
		const hasDraft = Boolean(trimmed);
		root.toggleClass("has-draft", hasDraft);

		const clearFooterBtn = root.querySelector<HTMLButtonElement>(".memos-composer-clear");
		if (clearFooterBtn) {
			clearFooterBtn.hidden = !hasDraft;
		}
		const clearCollapsedBtn = root.querySelector<HTMLButtonElement>(".memos-composer-collapsed-clear");
		if (clearCollapsedBtn) {
			clearCollapsedBtn.hidden = !hasDraft;
		}

		const collapsedBarEl = root.querySelector<HTMLElement>(".memos-composer-collapsed-bar");
		const collapsedTextEl = root.querySelector<HTMLElement>(".memos-composer-collapsed-text");
		const collapsedIconEl = root.querySelector<HTMLElement>(".memos-composer-collapsed-icon");
		if (collapsedTextEl) {
			if (hasDraft) {
				const snippet = trimmed
					.split("\n")
					.map((line) => line.replace(/^>\s*(?:\[![^\]]+\]\s*)?/, "").trim())
					.find((line) => Boolean(line) && !/^<!--.*-->$/.test(line)) ?? trimmed.slice(0, 40);
				collapsedTextEl.textContent = t("view.draftPrefix", snippet);
			} else {
				const placeholder = collapsedBarEl?.dataset.placeholder ?? t("view.composerPlaceholder");
				collapsedTextEl.textContent = placeholder;
			}
		}
		if (collapsedIconEl) {
			setIcon(collapsedIconEl, hasDraft ? "file-text" : "plus");
		}
	}

	quote(memo: MemoEntry): void {
		const lines = memo.content.trim().split("\n");
		const quoted = lines.map((line) => `> ${line}`).join("\n");
		const label = memo.kind === "journal" ? t("view.journalBadge") : memo.createdLabel;
		const block = `> [!quote] ${memo.dayKey} ${label}\n> \n${quoted}`;
		this.value = this.value ? `${this.value}\n\n${block}\n` : `${block}\n`;
		this.exitPreview();
		this.setCollapsed(false);
		const textareaEl = this.resolveLiveTextarea();
		if (textareaEl) {
			textareaEl.value = this.value;
			autosizeTextarea(textareaEl, this.host.getScrollContainer());
			this.syncDraftUI();
			textareaEl.focus();
			textareaEl.setSelectionRange(this.value.length, this.value.length);
		}
	}

	private renderJournalHeader(composerEl: HTMLElement): void {
		const headerRowEl = composerEl.createDiv({ cls: "memos-composer-journal-header" });
		const selectorWrapEl = headerRowEl.createDiv({ cls: "memos-journal-section-wrap" });
		const iconEl = selectorWrapEl.createSpan({ cls: "memos-journal-bar-icon" });
		setIcon(iconEl, "book-open");
		const selectEl = selectorWrapEl.createEl("select", {
			cls: "memos-journal-section-select",
			attr: { "aria-label": t("view.journalSectionLabel") },
		});
		const activeConcept = this.getActiveJournalConcept();
		for (const section of this.journalSections) {
			const optionLabel = section.heading.replace(/^#+\s+/, "");
			const opt = selectEl.createEl("option", {
				text: optionLabel,
				attr: { value: section.concept },
			});
			if (section.concept === activeConcept) {
				opt.selected = true;
			}
		}
		selectEl.value = activeConcept;
		selectEl.addEventListener("change", () => {
			this.setJournalConcept(selectEl.value as JournalConcept);
		});

		const openTodayBtn = headerRowEl.createEl("button", {
			cls: "memos-journal-open-today-ghost",
			attr: { type: "button", "aria-label": t("view.openTodayJournal") },
		});
		const btnIcon = openTodayBtn.createSpan({ cls: "memos-journal-open-today-icon" });
		setIcon(btnIcon, "file-pen-line");
		openTodayBtn.createSpan({ text: t("view.openTodayJournal") });
		openTodayBtn.addEventListener("click", () => {
			void this.host.openTodayJournal();
		});
	}

	private resolveLiveComposer(): HTMLElement | null {
		return this.host.getRootContainer()?.querySelector<HTMLElement>(".memos-composer")
			?? (this.rootEl?.isConnected ? this.rootEl : null);
	}

	private resolveLiveTextarea(): HTMLTextAreaElement | null {
		return this.host.getRootContainer()?.querySelector<HTMLTextAreaElement>(".memos-composer-input")
			?? (this.mountedEditor?.textareaEl.isConnected ? this.mountedEditor.textareaEl : null);
	}

	private resolveLivePreview(): HTMLElement | null {
		return this.host.getRootContainer()?.querySelector<HTMLElement>(".memos-composer-preview")
			?? (this.mountedEditor?.previewEl.isConnected ? this.mountedEditor.previewEl : null);
	}
}
