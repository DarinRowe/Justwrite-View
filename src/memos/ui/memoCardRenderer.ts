import { App, Component, HoverParent, MarkdownRenderer, Menu, setIcon } from "obsidian";
import type { MemoEntry, StreamSourceMode } from "../../types";
import type { StreamState, StreamTransitionResult } from "../core/streamState";
import { t } from "../../i18n";
import { toggleTaskCheckboxAtIndex } from "../../editor/markdownFormat";
import { normalizeMemoBody } from "../core/parser";
import { getViewFilterLabel } from "./memosSidebarPanel";
import { bindRenderedInternalLinks } from "./renderedLinks";

export interface MemoCardActions {
	app: App;
	hoverParent: HoverParent;
	getSourceMode: () => StreamSourceMode;
	getSearchTerm: () => string;
	isClosed: () => boolean;
	isEditingMemo: (resolveKey: () => string) => boolean;
	renderInlineEditor: (cardEl: HTMLElement, memo: MemoEntry, owner: Component) => void;
	beginInlineEdit: (memo: MemoEntry) => void;
	openSourceAtLine: (path: string, line: number) => Promise<void>;
	quoteMemo: (memo: MemoEntry) => void;
	shareMemo: (memo: MemoEntry) => void;
	togglePin: (memo: MemoEntry) => Promise<void>;
	toggleArchive: (memo: MemoEntry) => Promise<void>;
	toggleDelete: (memo: MemoEntry) => Promise<void>;
	permanentlyDelete: (memo: MemoEntry) => void;
	saveTaskToggle: (memo: MemoEntry, nextContent: string) => Promise<boolean>;
	afterTaskToggle: () => Promise<void>;
	onTransition: (result: StreamTransitionResult, options?: { closeSidebar?: boolean; syncSearchInput?: boolean }) => void;
	onSwitchToAll: () => void;
	attachDisclosure: (
		owner: Component,
		card: HTMLElement,
		content: HTMLElement,
		body: HTMLElement,
		resolveKey: () => string,
	) => void;
	migrateDisclosureKey: (oldKey: string, nextKey: string) => void;
	resolveDisclosureKey: (memo: MemoEntry) => string;
	highlightSearch: (rootEl: HTMLElement, keyword: string) => void;
}

export function renderActiveFilterBar(
	parentEl: HTMLElement,
	streamState: StreamState,
	matchedCount: number,
	onTransition: MemoCardActions["onTransition"],
): void {
	const chips = streamState.getActiveFilterChips();
	if (!chips.length) return;

	const barEl = parentEl.createDiv({ cls: "memos-active-filter-bar" });
	barEl.createSpan({
		cls: "memos-active-filter-count",
		text: t("view.activeFilterCount", matchedCount),
	});

	for (const chip of chips) {
		const label = chip.kind === "status"
			? (chip.value === "archived" ? t("view.archived") : t("view.deleted"))
			: chip.kind === "view"
				? getViewFilterLabel(chip.value)
				: chip.kind === "search"
					? `"${chip.value}"`
					: chip.value;
		const chipEl = barEl.createEl("button", {
			cls: "memos-filter-chip",
			attr: { type: "button", "aria-label": `${t("view.clearFilters")}: ${label}` },
		});
		chipEl.createSpan({ cls: "memos-filter-chip-label", text: label });
		const closeEl = chipEl.createSpan({ cls: "memos-filter-chip-close" });
		setIcon(closeEl, "x");
		chipEl.addEventListener("click", () => {
			onTransition(streamState.clearFilter(chip.kind), {
				syncSearchInput: chip.kind === "search",
			});
		});
	}

	const clearBtn = barEl.createEl("button", {
		cls: "memos-active-filter-clear",
		text: t("view.clearFilters"),
		attr: { type: "button" },
	});
	clearBtn.addEventListener("click", () => {
		onTransition(streamState.clearAllFilters(), { syncSearchInput: true });
	});
}

export function renderEmptyStreamState(
	listEl: HTMLElement,
	streamState: StreamState,
	mode: StreamSourceMode,
	compact: boolean,
	onSwitchToAll: () => void,
): void {
	const emptyEl = listEl.createDiv({ cls: "memos-empty" });
	emptyEl.createEl("h3", {
		text: mode === "journal"
			? t("view.noMatchingJournal")
			: mode === "all"
				? t("view.noMatchingAll")
				: t("view.noMatchingMemos"),
	});
	emptyEl.createEl("p", {
		text: mode === "journal"
			? t("view.noMatchingJournalDesc")
			: mode === "all"
				? t("view.noMatchingAllDesc")
				: t("view.noMatchingMemosDesc"),
	});
	if (!compact && mode !== "all" && (streamState.searchTerm.trim() || streamState.activeTag || streamState.activeDayKey)) {
		const switchBtn = emptyEl.createEl("button", {
			cls: "memos-empty-action",
			text: t("view.searchInAll"),
			attr: { type: "button" },
		});
		switchBtn.addEventListener("click", onSwitchToAll);
	}
}

function renderStatusBadge(parentEl: HTMLElement, label: string, icon: string): void {
	const badgeEl = parentEl.createSpan({ cls: "memos-status-badge" });
	const iconEl = badgeEl.createSpan({ cls: "memos-status-badge-icon" });
	setIcon(iconEl, icon);
	badgeEl.createSpan({ text: label });
}

function openJournalMenu(event: MouseEvent, entry: MemoEntry, actions: MemoCardActions): void {
	const menu = new Menu();
	menu.addItem((item) =>
		item
			.setTitle(t("view.edit"))
			.setIcon("pencil")
			.onClick(() => {
				actions.beginInlineEdit(entry);
			}),
	);
	menu.addItem((item) =>
		item
			.setTitle(t("view.openSourceFile"))
			.setIcon("external-link")
			.onClick(() => {
				void actions.openSourceAtLine(entry.sourcePath, entry.sourceLine);
			}),
	);
	menu.addSeparator();
	menu.addItem((item) =>
		item
			.setTitle(t("view.share"))
			.setIcon("share")
			.onClick(() => {
				actions.shareMemo(entry);
			}),
	);
	menu.showAtMouseEvent(event);
}

function openMemoMenu(event: MouseEvent, memo: MemoEntry, actions: MemoCardActions): void {
	const menu = new Menu();
	menu.addItem((item) =>
		item
			.setTitle(memo.pinnedAt ? t("view.unpin") : t("view.pin"))
			.setIcon("pin")
			.onClick(() => {
				void actions.togglePin(memo);
			}),
	);
	menu.addItem((item) =>
		item
			.setTitle(t("view.edit"))
			.setIcon("pencil")
			.onClick(() => {
				actions.beginInlineEdit(memo);
			}),
	);
	menu.addItem((item) =>
		item
			.setTitle(memo.archivedAt ? t("view.unarchive") : t("view.archive"))
			.setIcon("archive")
			.onClick(() => {
				void actions.toggleArchive(memo);
			}),
	);
	menu.addItem((item) =>
		item
			.setTitle(memo.deletedAt ? t("view.restore") : t("view.delete"))
			.setIcon(memo.deletedAt ? "rotate-ccw" : "trash")
			.setWarning(!memo.deletedAt)
			.onClick(() => {
				void actions.toggleDelete(memo);
			}),
	);
	if (memo.deletedAt) {
		menu.addItem((item) =>
			item
				.setTitle(t("notices.permanentlyDelete"))
				.setIcon("trash")
				.setWarning(true)
				.onClick(() => {
					actions.permanentlyDelete(memo);
				}),
		);
	}
	menu.addSeparator();
	menu.addItem((item) =>
		item
			.setTitle(t("view.share"))
			.setIcon("share")
			.onClick(() => {
				actions.shareMemo(memo);
			}),
	);
	menu.showAtMouseEvent(event);
}

function bindCardTagClick(contentEl: HTMLElement, streamState: StreamState, actions: MemoCardActions): void {
	contentEl.addEventListener("click", (event) => {
		const target = event.target as HTMLElement | null;
		const tagEl = target?.closest("a.tag");
		if (!(tagEl instanceof HTMLAnchorElement) || !contentEl.contains(tagEl)) return;
		event.preventDefault();
		event.stopPropagation();
		const tagHref = tagEl.getAttribute("href") ?? tagEl.textContent ?? "";
		const tag = tagHref.startsWith("#") ? tagHref : `#${tagHref}`;
		if (!tag) return;
		actions.onTransition(streamState.selectTag(tag), { closeSidebar: true });
	});
}

function bindCardTaskCheckbox(contentEl: HTMLElement, memo: MemoEntry, actions: MemoCardActions): void {
	contentEl.addEventListener("change", (event) => {
		const target = event.target;
		if (!(target instanceof HTMLInputElement) || !target.classList.contains("task-list-item-checkbox")) {
			return;
		}
		const checkboxes = Array.from(contentEl.querySelectorAll<HTMLInputElement>("input.task-list-item-checkbox"));
		const index = checkboxes.indexOf(target);
		if (index < 0) return;

		const nextChecked = target.checked;
		const nextContent = toggleTaskCheckboxAtIndex(memo.content, index, nextChecked);
		if (!nextContent) {
			target.checked = !nextChecked;
			return;
		}

		const oldDisclosureKey = actions.resolveDisclosureKey(memo);
		const normalizedNext = typeof normalizeMemoBody === "function" ? normalizeMemoBody(nextContent) : nextContent;
		const nextDisclosureKey = actions.resolveDisclosureKey({ ...memo, content: normalizedNext || nextContent });
		const listItem = target.closest("li.task-list-item");
		listItem?.toggleClass("is-checked", nextChecked);
		const previousDisabled = checkboxes.map((box) => box.disabled);
		checkboxes.forEach((box) => {
			box.disabled = true;
		});
		void (async () => {
			const saved = await actions.saveTaskToggle(memo, nextContent);
			if (actions.isClosed()) return;
			if (saved) {
				actions.migrateDisclosureKey(oldDisclosureKey, nextDisclosureKey);
				await actions.afterTaskToggle();
				return;
			}
			if (target.isConnected) {
				target.checked = !nextChecked;
				listItem?.toggleClass("is-checked", !nextChecked);
			}
			checkboxes.forEach((box, i) => {
				if (box.isConnected) box.disabled = previousDisabled[i] ?? false;
			});
		})();
	});
}

export async function populateMemoCardBody(
	cardEl: HTMLElement,
	contentEl: HTMLElement,
	body: HTMLElement,
	memo: MemoEntry,
	renderOwner: Component,
	disclosureKey: () => string,
	streamState: StreamState,
	actions: MemoCardActions,
): Promise<void> {
	await MarkdownRenderer.render(actions.app, memo.content, body, memo.sourcePath, renderOwner);
	if (!cardEl.isConnected || actions.isClosed()) return;
	const searchTerm = actions.getSearchTerm();
	if (searchTerm.trim()) {
		actions.highlightSearch(contentEl, searchTerm);
	}
	actions.attachDisclosure(renderOwner, cardEl, contentEl, body, disclosureKey);
	bindRenderedInternalLinks(actions.app, actions.hoverParent, contentEl, memo.sourcePath);
	bindCardTagClick(contentEl, streamState, actions);
	bindCardTaskCheckbox(contentEl, memo, actions);
}

export function renderMemoCard(
	parentEl: HTMLElement,
	memo: MemoEntry,
	renderOwner: Component,
	streamState: StreamState,
	actions: MemoCardActions,
	populateBody: (
		cardEl: HTMLElement,
		contentEl: HTMLElement,
		body: HTMLElement,
		memo: MemoEntry,
		renderOwner: Component,
		disclosureKey: () => string,
	) => Promise<void>,
	previous?: HTMLElement,
): HTMLElement {
	const isJournal = memo.kind === "journal";
	const cardEl = parentEl.createDiv({ cls: isJournal ? "memos-card is-journal" : "memos-card" });
	if (previous) previous.replaceWith(cardEl);
	cardEl.addEventListener("dblclick", (event) => {
		const target = event.target as HTMLElement | null;
		if (target?.closest("button, a, input, textarea")) return;
		actions.beginInlineEdit(memo);
	});

	const metaEl = cardEl.createDiv({ cls: "memos-card-meta" });
	const metaInfoEl = metaEl.createDiv({ cls: "memos-card-meta-info" });
	if (isJournal) {
		if (actions.getSourceMode() !== "journal") {
			const journalBadgeBtn = metaInfoEl.createEl("button", {
				cls: "memos-journal-badge is-clickable",
				attr: { type: "button", "aria-label": `${t("view.openSourceFile")}: ${memo.sourcePath}` },
			});
			const badgeIconEl = journalBadgeBtn.createSpan({ cls: "memos-status-badge-icon" });
			setIcon(badgeIconEl, "book-open");
			journalBadgeBtn.createSpan({ text: t("view.journalBadge") });
			journalBadgeBtn.addEventListener("click", () => {
				void actions.openSourceAtLine(memo.sourcePath, memo.sourceLine);
			});
		}
		if (memo.sourceBasename && memo.sourceBasename !== memo.dayKey) {
			const fileButton = metaInfoEl.createEl("button", {
				cls: "memos-timestamp-button",
				text: memo.sourceBasename,
				attr: { type: "button", "aria-label": `${t("view.openSourceFile")}: ${memo.sourcePath}` },
			});
			fileButton.addEventListener("click", () => {
				void actions.openSourceAtLine(memo.sourcePath, memo.sourceLine);
			});
		}
	} else {
		const timestampButton = metaInfoEl.createEl("button", {
			cls: "memos-timestamp-button",
			text: memo.createdLabel === "--:--" ? t("view.timeUnknown") : memo.createdLabel,
		});
		timestampButton.addEventListener("click", () => {
			void actions.openSourceAtLine(memo.sourcePath, memo.sourceLine);
		});
		if (memo.archivedAt) renderStatusBadge(metaInfoEl, t("view.archived"), "archive");
		if (memo.deletedAt) renderStatusBadge(metaInfoEl, t("view.deleted"), "trash-2");
		if (memo.pinnedAt) {
			renderStatusBadge(metaInfoEl, t("view.pinned"), "pin");
			cardEl.addClass("is-pinned");
		}
	}
	metaEl.toggleClass("is-meta-empty", metaInfoEl.childElementCount === 0);

	const metaActionsEl = metaEl.createDiv({ cls: "memos-card-actions" });
	if (isJournal) {
		const editJournalButton = metaActionsEl.createEl("button", {
			cls: "memos-menu-button",
			attr: { "aria-label": t("view.edit"), type: "button" },
		});
		setIcon(editJournalButton, "pencil");
		editJournalButton.addEventListener("click", (event) => {
			event.preventDefault();
			event.stopPropagation();
			actions.beginInlineEdit(memo);
		});

		const openSourceButton = metaActionsEl.createEl("button", {
			cls: "memos-menu-button",
			attr: { "aria-label": t("view.openSourceFile"), type: "button" },
		});
		setIcon(openSourceButton, "external-link");
		openSourceButton.addEventListener("click", (event) => {
			event.preventDefault();
			event.stopPropagation();
			void actions.openSourceAtLine(memo.sourcePath, memo.sourceLine);
		});
	}

	if (!isJournal || actions.getSourceMode() === "all") {
		const quoteButton = metaActionsEl.createEl("button", {
			cls: "memos-menu-button",
			attr: { "aria-label": t("view.quote"), type: "button" },
		});
		setIcon(quoteButton, "quote");
		quoteButton.addEventListener("click", (event) => {
			event.preventDefault();
			event.stopPropagation();
			actions.quoteMemo(memo);
		});
	}

	const menuButton = metaActionsEl.createEl("button", {
		cls: "memos-menu-button",
		attr: { "aria-label": t("view.moreActions"), type: "button" },
	});
	setIcon(menuButton, "ellipsis");
	menuButton.addEventListener("click", (event) => {
		event.preventDefault();
		event.stopPropagation();
		if (isJournal) openJournalMenu(event, memo, actions);
		else openMemoMenu(event, memo, actions);
	});

	let key: string | undefined;
	const disclosureKey = (): string => key ??= actions.resolveDisclosureKey(memo);
	if (actions.isEditingMemo(disclosureKey)) {
		cardEl.addClass("is-editing");
		actions.renderInlineEditor(cardEl, memo, renderOwner);
		return cardEl;
	}

	const cardBodyEl = cardEl.createDiv({ cls: "memos-card-body" });
	const contentEl = cardBodyEl.createDiv({ cls: "memos-card-content markdown-rendered" });
	const body = contentEl.createDiv({ cls: "memos-markdown-body" });
	void populateBody(cardEl, contentEl, body, memo, renderOwner, disclosureKey);
	return cardEl;
}
