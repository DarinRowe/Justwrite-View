import { t } from "../i18n";
import { insertTextAtCaret } from "../utils/text";
import type { CompletionSource, CompletionOption } from "./completionPanel";

const TAG_CHAR_RE = /[\p{L}\p{N}_/-]/u;

export function tagSource(
	input: HTMLTextAreaElement, panel: HTMLElement,
	getTags: () => string[], onChange: (value: string) => void,
): CompletionSource {
	return {
		panel, width: 260, emptyLabel: () => t("view.noTags"),
		query(value, cursor) {
			if (cursor <= 0) return null;
			// Walk backwards only through the current token so earlier `#tag`s never copy/scan the full document.
			let hash = -1;
			for (let i = cursor - 1; i >= 0; i--) {
				const ch = value[i]!;
				if (ch === "#") {
					hash = i;
					break;
				}
				if (ch === " " || ch === "\n" || ch === "\r" || ch === "\t" || !TAG_CHAR_RE.test(ch)) {
					return null;
				}
			}
			if (hash < 0 || (hash > 0 && !/\s/.test(value[hash - 1]!))) return null;
			const query = value.slice(hash + 1, cursor);
			const normalizedQuery = query.toLowerCase();
			const options: CompletionOption[] = [];
			for (const tag of getTags()) {
				if (normalizedQuery && !tag.toLowerCase().includes(normalizedQuery)) continue;
				options.push({
					rowKey: tag,
					render(parent) {
						const row = parent.createEl("button", { cls: "memos-tag-suggest-item", attr: { type: "button" } });
						row.createSpan({ cls: "memos-tag-suggest-hash", text: "#" });
						row.createSpan({ cls: "memos-tag-suggest-name", text: tag.slice(1) });
						return row;
					},
					accept() {
						input.focus();
						input.setSelectionRange(hash, cursor);
						insertTextAtCaret(input, tag + " ");
						onChange(input.value);
					},
				});
				if (options.length === 8) break;
			}
			return options;
		},
	};
}
