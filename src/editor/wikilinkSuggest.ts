import { App, TFile } from "obsidian";
import {
	type WikilinkContext,
	type WikilinkSuggestion,
	applyWikilinkSuggestion,
	createBlockId,
	expandEmptyAnchorToCurrentFile,
	getWikilinkSuggestions,
	parseWikilinkContext,
} from "./wikilink";
import type { CompletionOption, CompletionSource } from "./completionPanel";
import { t } from "../i18n";

export type BlockIdPersistResult =
	| { status: "ok"; blockId: string }
	| { status: "not_found" }
	| { status: "out_of_range" };

export interface WikilinkCompletionOptions {
	app: App;
	input: HTMLTextAreaElement;
	panel: HTMLElement;
	sourcePath: string;
	onChange: (value: string) => void;
	ensureBlockId: (
		path: string,
		normalizedOffset: number,
		createId: (usedIds: string[]) => string,
	) => Promise<BlockIdPersistResult>;
	onBlockError?: (reason: "not_found" | "out_of_range") => void;
}

/** Normalize the two Chinese IME shortcuts after composition commits. */
export function normalizeWikilinkInput(
	textareaEl: HTMLTextAreaElement,
	onChange: (value: string) => void,
): boolean {
	const cursor = textareaEl.selectionStart ?? textareaEl.value.length;
	let value = textareaEl.value;
	let nextCursor = cursor;
	let changed = false;

	if (cursor >= 2 && value.slice(cursor - 2, cursor) === "【【") {
		value = `${value.slice(0, cursor - 2)}[[${value.slice(cursor)}`;
		changed = true;
	}

	if (cursor >= 3 && value.slice(cursor - 3, cursor) === "#……") {
		value = `${value.slice(0, cursor - 3)}#^${value.slice(cursor)}`;
		nextCursor -= 1;
		changed = true;
	}

	if (!changed) {
		return false;
	}

	textareaEl.value = value;
	onChange(value);
	textareaEl.setSelectionRange(nextCursor, nextCursor);
	return true;
}

const kindLabels = {
	file: "view.wikilinkFile",
	heading: "view.wikilinkHeading",
	block: "view.wikilinkBlock",
	paragraph: "view.wikilinkParagraph",
};

/** Cohesive wikilink completion adapter behind CompletionPanel's CompletionSource seam. */
export function wikilinkSource(options: WikilinkCompletionOptions): CompletionSource {
	const { app, input, panel, onChange, ensureBlockId, onBlockError } = options;
	let lockedPath: string | null = null;
	const replace = (value: string, cursor: number): void => {
		input.value = value;
		onChange(value);
		input.focus();
		input.setSelectionRange(cursor, cursor);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	};
	const makeOption = (item: WikilinkSuggestion, context: WikilinkContext): CompletionOption => ({
		rowKey: `${item.type}\0${item.path}\0${item.displayText}`,
		render(parent) {
			const row = parent.createEl("button", {
				cls: "memos-wikilink-suggest-item",
				attr: { type: "button", "aria-label": item.path },
			});
			row.createSpan({ cls: "memos-wikilink-suggest-type", text: t(kindLabels[item.type]) });
			const content = row.createSpan({ cls: "memos-wikilink-suggest-content" });
			content.createSpan({ cls: "memos-wikilink-suggest-title", text: item.displayText });
			content.createSpan({ cls: "memos-wikilink-suggest-path", text: item.path });
			return row;
		},
		async accept(stillCurrent) {
			let selected = item;
			if (item.type === "paragraph") {
				const res = await ensureBlockId(item.path, item.appendOffset, createBlockId);
				if (res.status !== "ok") {
					onBlockError?.(res.status);
					return;
				}
				if (!stillCurrent()) return;
				selected = { type: "block", file: item.file, blockId: res.blockId, displayText: `^${res.blockId}`, path: item.path };
			}
			const result = applyWikilinkSuggestion(input.value, context.matchEnd, context, selected);
			replace(result.newText, result.newCursor);
		},
		anchor: context.separator ? undefined : () => {
			lockedPath = item.file.path;
			const replacement = `[[${item.file.basename}#`;
			replace(
				input.value.slice(0, context.matchStart) + replacement + input.value.slice(context.matchEnd),
				context.matchStart + replacement.length,
			);
		},
	});
	return {
		panel,
		width: 420,
		inset: 12,
		normalize: () => { normalizeWikilinkInput(input, onChange); },
		reset: () => { lockedPath = null; },
		query(value, cursor) {
			const context = parseWikilinkContext(value, cursor);
			if (!context) return null;
			if (!context.separator) lockedPath = null;
			else if (lockedPath) {
				const file = app.vault.getAbstractFileByPath(lockedPath);
				const query = context.filePart.trim();
				if (!(file instanceof TFile) || (query && query !== file.basename && query !== file.path)) lockedPath = null;
			}
			const { sourcePath } = options;
			const normalized = expandEmptyAnchorToCurrentFile(app, context, sourcePath);
			return getWikilinkSuggestions(app, normalized, sourcePath, lockedPath).then((items) =>
				items.map((item) => makeOption(item, context)),
			);
		},
	};
}
