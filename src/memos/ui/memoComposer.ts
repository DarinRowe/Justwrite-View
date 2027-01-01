import { Component, Menu, Notice, Platform, setIcon } from "obsidian";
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
	type RichEditorHost,
} from "../../editor/memoEditor";
import { EditorSession } from "../../editor/editorSession";
import { isEinkModeActive } from "../../ui/einkMode";
import type { ComposerDraft } from "../core/draftStore";

function isEinkActive(doc: Document | null | undefined): boolean {
	return typeof isEinkModeActive === "function"
		? isEinkModeActive(doc)
		: Boolean(doc?.body?.classList?.contains?.("justwrite-eink-mode"));
}

export interface MemoComposerHost {
	getSourceMode: () => StreamSourceMode;
	getSourcePath: () => string;
	getRootContainer: () => HTMLElement | null;
	getScrollContainer: () => HTMLElement | null;
	getSavedJournalConcept: () => string | undefined;
	onJournalConceptChange: (concept: JournalConcept) => void;
	createEditorHost: (owner: Component) => RichEditorHost;
	saveMemo: (content: string) => Promise<boolean>;
	saveJournal: (concept: JournalConcept, content: string, day?: string) => Promise<boolean>;
	openJournal: (day?: string) => Promise<void>;
	getJournalToday: () => Date;
	isVoiceBusy?: () => boolean;
	onCollapseChange?: (collapsed: boolean) => void;
	loadDraft?: () => ComposerDraft | null;
	saveDraft?: (draft: { value: string; journalDay?: string } | null) => void;
	confirmClearDraft?: (onConfirm: () => void) => void;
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
	isExpanded = true;
	journalDay?: string;
	journalSections: JournalSectionOption[] = DEFAULT_JOURNAL_HEADINGS
		? DEFAULT_JOURNAL_HEADINGS.map((item) => ({ ...item }))
		: [];
	private readonly session: EditorSession;
	private rootEl: HTMLElement | null = null;
	private lastSyncedHasDraft: boolean | null = null;

	constructor(private readonly host: MemoComposerHost) {
		this.session = new EditorSession({
			textareaClass: "memos-composer-input",
			getValue: () => this.value,
			setValue: (value) => {
				this.value = value;
				this.syncDraftUI();
			},
			canPersist: (effectiveValue) => Boolean(effectiveValue.trim()),
			getPersistKey: (effectiveValue) => `${this.journalDay ?? ""}\u0000${effectiveValue}`,
			saveDraft: host.saveDraft
				? (effectiveValue) => host.saveDraft?.(effectiveValue === null ? null : { value: effectiveValue, journalDay: this.journalDay })
				: undefined,
			scheduleTimeout: (callback, delay) => host.scheduleTimeout(callback, delay),
		});
		const restored = host.loadDraft?.() ?? null;
		if (restored?.value.trim()) {
			this.value = restored.value;
			this.journalDay = restored.journalDay;
			this.isExpanded = true;
			this.session.markRestoredDraft();
		} else {
			this.isExpanded = !this.shouldCollapseByDefault();
		}
	}

	persistDraftNow(): void {
		this.session.persistNow();
	}

	flushLiveInput(silent = false): void {
		this.session.flushLiveInput(silent);
	}

	flushAndPersist(silent = false): void {
		this.session.flushAndPersist(silent);
	}

	rememberFocus(parent: HTMLElement | null | undefined): void {
		this.session.rememberFocus(parent);
	}

	dispose(silent = true): void {
		this.session.dispose(silent);
		this.rootEl = null;
	}

	private shouldCollapseByDefault(): boolean {
		const doc = this.rootEl?.ownerDocument
			?? this.host.getRootContainer()?.ownerDocument
			?? (typeof document !== "undefined" ? document : undefined);
		return Boolean(Platform?.isMobile || Platform?.isPhone) || isEinkActive(doc);
	}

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
		this.flushLiveInput();
		if (this.shouldCollapseByDefault() && !this.value.trim()) {
			this.isExpanded = false;
		}
	}

	dismissCompletion(target: Element | null): boolean {
		return this.session.dismissCompletion(target);
	}

	render(parentEl: HTMLElement, owner: Component): HTMLElement {
		const sourceMode = this.host.getSourceMode();
		const isJournalMode = sourceMode === "journal";
		const composerEl = parentEl.createDiv({
			cls: `memos-composer${isJournalMode ? " is-journal-composer" : ""}`,
		});
		this.rootEl = composerEl;
		this.lastSyncedHasDraft = null;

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
			this.requestClearDraft(false);
		});

		if (isJournalMode) {
			this.renderJournalHeader(composerEl);
		}

		const editorWrapEl = composerEl.createDiv({ cls: "memos-composer-editor" });
		const footerEl = composerEl.createDiv({ cls: "memos-composer-footer" });
		const toolsEl = footerEl.createDiv({ cls: "memos-composer-tools" });

		const { host } = this;
		const mounted = this.session.mount({
			host: this.host.createEditorHost(owner),
			editorWrapEl,
			toolsEl,
			previewClass: "memos-composer-preview",
			previewToggleClass: "memos-preview-toggle",
			placeholder: composerPlaceholder,
			emptyPreviewText: t("view.composerPlaceholder"),
			get sourcePath() { return host.getSourcePath(); },
			getPreview: () => this.isPreview,
			setPreview: (preview) => {
				this.isPreview = preview;
			},
			onBeforeInsert: () => {
				this.setCollapsed(false);
			},
			onAfterFullscreenSave: () => {
				this.setCollapsed(false);
			},
			resolveLiveTextarea: () => this.resolveLiveTextarea(),
			resolveLivePreview: () => this.resolveLivePreview(),
		});
		const { textareaEl } = mounted;

		if (!this.isExpanded) {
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
			if (!this.isExpanded || composerEl.hasClass("is-collapsed")) {
				this.setCollapsed(false);
			}
		});
		composerEl.addEventListener("focusout", (event) => {
			this.flushAndPersist();
			if (!this.shouldCollapseByDefault()) {
				return;
			}
			const nextTarget = event.relatedTarget as Node | null;
			if (nextTarget && composerEl.contains(nextTarget)) {
				return;
			}
			this.host.scheduleTimeout(() => {
				this.flushLiveInput();
				if (this.value.trim() || this.isPreview || this.host.isVoiceBusy?.()) {
					return;
				}
				const ownerDoc = composerEl.ownerDocument ?? document;
				if (composerEl.contains(ownerDoc.activeElement)) {
					return;
				}
				if (ownerDoc.body?.querySelector?.(".menu, .modal-container")) {
					return;
				}
				this.setCollapsed(true);
			}, 120);
		});

		if (this.isExpanded || this.isPreview) {
			void mounted.renderPreviewState();
		}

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
			this.requestClearDraft(true);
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
		this.session.restorePendingFocus(this.isExpanded && !this.isPreview);
		return composerEl;
	}

	async save(): Promise<void> {
		this.flushLiveInput();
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
		const day = isJournalMode ? this.journalDay : undefined;
		try {
			const saved = isJournalMode
				? await this.host.saveJournal(this.getActiveJournalConcept(), content, day)
				: await this.host.saveMemo(content);
			if (!saved) return;
			if (this.value === content) {
				this.clearDraft(false);
				if (this.shouldCollapseByDefault()) {
					this.setCollapsed(true);
				}
			}
			new Notice(day ? t("notices.journalSavedForDate", day) : t(isJournalMode ? "notices.journalSaved" : "notices.savedToToday"));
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
		const composerEl = this.resolveLiveComposer();
		const currentlyCollapsed = composerEl
			? (typeof composerEl.hasClass === "function"
				? composerEl.hasClass("is-collapsed")
				: Boolean(composerEl.classList?.contains("is-collapsed")))
			: !this.isExpanded;
		if (this.isExpanded === !collapsed && currentlyCollapsed === collapsed) {
			return;
		}
		this.isExpanded = !collapsed;
		if (composerEl) {
			composerEl.toggleClass("is-collapsed", collapsed);
			composerEl.querySelector(".memos-composer-collapsed-bar")?.setAttribute("aria-expanded", String(!collapsed));
			this.syncDraftUI(composerEl);
			if (!collapsed && !this.isPreview) {
				this.session.autosize();
			}
		}
		this.host.onCollapseChange?.(collapsed);
	}

	exitPreview(): void {
		this.session.exitPreview();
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

	requestClearDraft(focusInput = true): void {
		this.flushLiveInput();
		if (!this.value.trim() || !this.host.confirmClearDraft) {
			this.clearDraft(focusInput);
			return;
		}
		this.host.confirmClearDraft(() => {
			this.clearDraft(focusInput);
		});
	}

	clearDraft(focusInput = true): void {
		this.value = "";
		this.journalDay = undefined;
		this.persistDraftNow();
		this.syncJournalDate();
		this.clearInput();
		if (focusInput) {
			this.resolveLiveTextarea()?.focus();
		}
	}

	syncDraftUI(composerEl?: HTMLElement | null): void {
		const root = composerEl ?? (this.rootEl?.isConnected ? this.rootEl : this.resolveLiveComposer());
		if (!root) return;
		const hasDraft = /\S/.test(this.value);
		const draftChanged = hasDraft !== this.lastSyncedHasDraft;
		if (!draftChanged && this.isExpanded) return;
		if (draftChanged) {
			this.lastSyncedHasDraft = hasDraft;
			root.toggleClass("has-draft", hasDraft);

			const clearFooterBtn = root.querySelector<HTMLButtonElement>(".memos-composer-clear");
			if (clearFooterBtn) {
				clearFooterBtn.hidden = !hasDraft;
			}
			const clearCollapsedBtn = root.querySelector<HTMLButtonElement>(".memos-composer-collapsed-clear");
			if (clearCollapsedBtn) {
				clearCollapsedBtn.hidden = !hasDraft;
			}
			const collapsedIconEl = root.querySelector<HTMLElement>(".memos-composer-collapsed-icon");
			if (collapsedIconEl) {
				setIcon(collapsedIconEl, hasDraft ? "file-text" : "plus");
			}
		}

		// Update collapsed snippet when draft state flips or when the collapsed bar is visible.
		if (draftChanged || !this.isExpanded) {
			const collapsedBarEl = root.querySelector<HTMLElement>(".memos-composer-collapsed-bar");
			const collapsedTextEl = root.querySelector<HTMLElement>(".memos-composer-collapsed-text");
			if (collapsedTextEl) {
				if (hasDraft) {
					const snippet = extractDraftSnippet(this.value);
					collapsedTextEl.textContent = t("view.draftPrefix", snippet);
				} else {
					const placeholder = collapsedBarEl?.dataset.placeholder ?? t("view.composerPlaceholder");
					collapsedTextEl.textContent = placeholder;
				}
			}
		}
	}

	quote(memo: MemoEntry): void {
		const lines = memo.content.trim().split("\n");
		const quoted = lines.map((line) => `> ${line}`).join("\n");
		const label = memo.kind === "journal" ? t("view.journalBadge") : memo.createdLabel;
		const block = `> [!quote] ${memo.dayKey} ${label}\n> \n${quoted}`;
		this.value = this.value ? `${this.value}\n\n${block}\n` : `${block}\n`;
		this.persistDraftNow();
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

		const picker = headerRowEl.createDiv({ cls: "memos-journal-picker" });
		const trigger = picker.createEl("button", {
			cls: "memos-journal-day",
			attr: { type: "button", "aria-haspopup": "menu" },
		});
		setIcon(trigger.createSpan(), "calendar-days");
		trigger.createSpan({ cls: "memos-journal-day-label" });
		setIcon(trigger.createSpan(), "chevron-down");
		const date = picker.createEl("input", {
			cls: "memos-journal-date",
			attr: { type: "date", "aria-label": t("view.journalDate"), tabindex: "-1" },
		});
		const selectDay = (day?: string) => {
			this.journalDay = day === this.host.getJournalToday().toISOString().slice(0, 10) ? undefined : day;
			this.syncJournalDate(composerEl);
			this.persistDraftNow();
		};
		trigger.addEventListener("click", () => {
			this.syncJournalDate(composerEl);
			const menu = new Menu().setUseNativeMenu(false);
			for (const { day, label } of this.recentDays()) {
				menu.addItem(item => item.setTitle(label).setChecked(date.value === day)
					.onClick(() => selectDay(day)));
			}
			menu.addItem(item => item.setTitle(t("view.chooseDate")).setIcon("calendar-days").onClick(() => {
				try {
					date.showPicker();
				} catch {
					// WebViews without a native picker still allow direct date entry.
					picker.addClass("is-editing");
					date.focus();
					date.click();
				}
			}));
			const rect = trigger.getBoundingClientRect();
			menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 }, trigger.ownerDocument);
		});
		date.addEventListener("blur", () => picker.removeClass("is-editing"));
		date.addEventListener("change", () => selectDay(date.value || undefined));
		this.syncJournalDate(composerEl);

		const openBtn = headerRowEl.createEl("button", {
			cls: "memos-journal-open-ghost",
			attr: { type: "button", "aria-label": t("view.openJournal") },
		});
		const btnIcon = openBtn.createSpan({ cls: "memos-journal-open-icon" });
		setIcon(btnIcon, "file-pen-line");
		openBtn.addEventListener("click", () => {
			void this.host.openJournal(this.journalDay);
		});
	}

	private recentDays(): { day: string; label: string }[] {
		const date = this.host.getJournalToday();
		return ["dayToday", "dayYesterday", "dayTwoDaysAgo", "dayThreeDaysAgo"].map(key => {
			const day = date.toISOString().slice(0, 10);
			date.setUTCDate(date.getUTCDate() - 1);
			return { day, label: t(`view.${key}`) };
		});
	}

	private syncJournalDate(root = this.resolveLiveComposer()): void {
		const date = root?.querySelector<HTMLInputElement>(".memos-journal-date");
		const trigger = root?.querySelector<HTMLButtonElement>(".memos-journal-day");
		const label = trigger?.querySelector(".memos-journal-day-label");
		if (!date || !trigger || !label) return;
		const days = this.recentDays();
		date.value = this.journalDay ?? days[0]!.day;
		label.textContent = days.find(item => item.day === date.value)?.label ?? date.value;
		trigger.toggleClass("is-selected", Boolean(this.journalDay));
		trigger.setAttribute("aria-label", `${t("view.journalDate")} · ${date.value}`);
	}

	private resolveLiveComposer(): HTMLElement | null {
		return (this.rootEl?.isConnected ? this.rootEl : null)
			?? this.host.getRootContainer()?.querySelector<HTMLElement>(".memos-composer")
			?? null;
	}

	private resolveLiveTextarea(): HTMLTextAreaElement | null {
		return (this.session.mounted?.textareaEl.isConnected ? this.session.mounted.textareaEl : null)
			?? this.host.getRootContainer()?.querySelector<HTMLTextAreaElement>(".memos-composer-input")
			?? null;
	}

	private resolveLivePreview(): HTMLElement | null {
		return (this.session.mounted?.previewEl.isConnected ? this.session.mounted.previewEl : null)
			?? this.host.getRootContainer()?.querySelector<HTMLElement>(".memos-composer-preview")
			?? null;
	}
}

function extractDraftSnippet(value: string): string {
	const len = value.length;
	let pos = 0;
	let firstNonEmpty = "";
	while (pos < len) {
		const nl = value.indexOf("\n", pos);
		const end = nl < 0 ? len : nl;
		const rawLine = value.slice(pos, end).trim();
		if (rawLine) {
			if (!firstNonEmpty) firstNonEmpty = rawLine;
			const cleaned = rawLine.replace(/^>\s*(?:\[![^\]]+\]\s*)?/, "").trim();
			if (cleaned && !(cleaned.startsWith("<!--") && cleaned.endsWith("-->"))) {
				return cleaned;
			}
		}
		if (nl < 0) break;
		pos = nl + 1;
	}
	return firstNonEmpty.slice(0, 40);
}
