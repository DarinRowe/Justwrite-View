import { t } from "../i18n";
import { insertTextAtCaret } from "../utils/text";
import type { CompletionSource, CompletionOption } from "./completionPanel";

export function tagSource(
	input: HTMLTextAreaElement, panel: HTMLElement,
	getTags: () => string[], onChange: (value: string) => void,
): CompletionSource {
	return {
		panel, width: 260, emptyLabel: () => t("view.noTags"),
		query(value, cursor) {
			const hash = cursor > 0 ? value.lastIndexOf("#", cursor - 1) : -1;
			if (hash < 0 || (hash > 0 && !/\s/.test(value[hash - 1]!))) return null;
			const query = value.slice(hash + 1, cursor);
			if (!/^[\p{L}\p{N}_/-]*$/u.test(query)) return null;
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
