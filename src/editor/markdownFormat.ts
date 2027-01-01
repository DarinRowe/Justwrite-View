export interface TextEditResult {
	insertStart: number;
	insertEnd: number;
	replacement: string;
	nextStart: number;
	nextEnd: number;
}

const CLEARABLE_MARKERS = ["**", "*", "~~", "==", "`", "$$", "$", "%%"] as const;
const ORDERED_LINE_RE = /^\d+\.\s+/;

/**
 * Determine whether the selection `[start, end)` is actively formatted with `(prefix, suffix)`,
 * distinguishing `*` from `**` and `$` from `$$`.
 */
export function isSelectionFormatted(
	value: string,
	start: number,
	end: number,
	prefix: string,
	suffix: string,
): boolean {
	if (start === end) return false;
	const beforeSel = value.slice(0, start);
	const afterSel = value.slice(end);
	const selectedText = value.slice(start, end);

	let wrappedBefore = beforeSel.endsWith(prefix);
	let wrappedAfter = afterSel.startsWith(suffix);
	let wrappedInside =
		selectedText.length >= prefix.length + suffix.length &&
		selectedText.startsWith(prefix) &&
		selectedText.endsWith(suffix);

	if (prefix === "*") {
		if (wrappedBefore && beforeSel.slice(0, -prefix.length).endsWith("*")) wrappedBefore = false;
		if (wrappedInside && selectedText.slice(prefix.length).startsWith("*")) wrappedInside = false;
	}
	if (prefix === "$") {
		if (wrappedBefore && beforeSel.slice(0, -prefix.length).endsWith("$")) wrappedBefore = false;
		if (wrappedInside && selectedText.slice(prefix.length).startsWith("$")) wrappedInside = false;
	}
	if (suffix === "*" && wrappedAfter && afterSel.length > suffix.length && afterSel.charAt(suffix.length) === "*") {
		wrappedAfter = false;
	}
	if (suffix === "$" && wrappedAfter && afterSel.length > suffix.length && afterSel.charAt(suffix.length) === "$") {
		wrappedAfter = false;
	}

	return (wrappedBefore && wrappedAfter) || wrappedInside;
}

/** Pure toggle for inline Markdown wrap markers (`**`, `*`, `~~`, `==`, `` ` ``, `$`, `%%`). */
export function toggleWrapText(
	value: string,
	start: number,
	end: number,
	prefix: string,
	suffix: string,
): TextEditResult {
	const selectedText = value.slice(start, end);
	const beforeSel = value.slice(0, start);
	const afterSel = value.slice(end);
	let wrappedBefore = Boolean(selectedText) && beforeSel.endsWith(prefix);
	let wrappedAfter = Boolean(selectedText) && afterSel.startsWith(suffix);
	let wrappedInside =
		selectedText.length >= prefix.length + suffix.length &&
		selectedText.startsWith(prefix) &&
		selectedText.endsWith(suffix);

	if (prefix === "*") {
		if (wrappedBefore && beforeSel.slice(0, -prefix.length).endsWith("*")) wrappedBefore = false;
		if (wrappedInside && selectedText.slice(prefix.length).startsWith("*")) wrappedInside = false;
	}
	if (prefix === "$") {
		if (wrappedBefore && beforeSel.slice(0, -prefix.length).endsWith("$")) wrappedBefore = false;
		if (wrappedInside && selectedText.slice(prefix.length).startsWith("$")) wrappedInside = false;
	}
	if (suffix === "*" && wrappedAfter && afterSel.length > suffix.length && afterSel.charAt(suffix.length) === "*") {
		wrappedAfter = false;
	}
	if (suffix === "$" && wrappedAfter && afterSel.length > suffix.length && afterSel.charAt(suffix.length) === "$") {
		wrappedAfter = false;
	}

	if (wrappedBefore && wrappedAfter) {
		const nextStart = start - prefix.length;
		return {
			insertStart: nextStart,
			insertEnd: end + suffix.length,
			replacement: selectedText,
			nextStart,
			nextEnd: nextStart + selectedText.length,
		};
	}

	if (wrappedInside) {
		const unwrapped = selectedText.slice(prefix.length, selectedText.length - suffix.length);
		return {
			insertStart: start,
			insertEnd: end,
			replacement: unwrapped,
			nextStart: start,
			nextEnd: start + unwrapped.length,
		};
	}

	const targetText = selectedText || "text";
	const nextStart = start + prefix.length;
	return {
		insertStart: start,
		insertEnd: end,
		replacement: `${prefix}${targetText}${suffix}`,
		nextStart,
		nextEnd: nextStart + targetText.length,
	};
}

/** Strip outer inline Markdown formatting markers from the selected span (inside or flanking), or return null if unchanged. */
export function clearWrapFormatting(value: string, start: number, end: number): TextEditResult | null {
	if (start === end) return null;
	let insertStart = start;
	let insertEnd = end;
	let cleaned = value.slice(start, end);
	let changed = true;
	while (changed) {
		changed = false;
		for (const mark of CLEARABLE_MARKERS) {
			if (
				insertStart >= mark.length &&
				value.slice(insertStart - mark.length, insertStart) === mark &&
				value.slice(insertEnd, insertEnd + mark.length) === mark
			) {
				insertStart -= mark.length;
				insertEnd += mark.length;
				changed = true;
				break;
			}
			if (cleaned.length >= mark.length * 2 && cleaned.startsWith(mark) && cleaned.endsWith(mark)) {
				cleaned = cleaned.slice(mark.length, cleaned.length - mark.length);
				changed = true;
				break;
			}
		}
	}
	if (insertStart === start && insertEnd === end && cleaned === value.slice(start, end)) return null;
	return {
		insertStart,
		insertEnd,
		replacement: cleaned,
		nextStart: insertStart,
		nextEnd: insertStart + cleaned.length,
	};
}

/** Toggle a line prefix (`- `, `- [ ] `) across every line touched by `[start, end]`. */
export function toggleLinePrefixText(
	value: string,
	start: number,
	end: number,
	prefix: string,
): TextEditResult {
	const lineStart = start === 0 ? 0 : value.lastIndexOf("\n", start - 1) + 1;
	const lineEndIndex = value.indexOf("\n", end);
	const lineEnd = lineEndIndex === -1 ? value.length : lineEndIndex;
	const lines = value.slice(lineStart, lineEnd).split("\n");
	const isTask = prefix === "- [ ] " || prefix === "- [x] ";
	const shouldRemove = lines.every(line => isTask
		? line.trimStart().slice(0, prefix.length).toLowerCase() === prefix
		: line.startsWith(prefix));
	const replacement = lines.map(line => {
		if (!isTask) return shouldRemove ? line.slice(prefix.length) : prefix + line;
		// Keep indentation and replace an existing list marker instead of nesting tasks.
		return line.replace(/^(\s*)(?:[-*+][ \t]+(?:\[[ xX]\](?:[ \t]+|$))?)?/, "$1" + (shouldRemove ? "" : prefix));
	}).join("\n");
	const caret = isTask && start === end
		? Math.max(lineStart, start + replacement.length - (lineEnd - lineStart))
		: null;
	return {
		insertStart: lineStart,
		insertEnd: lineEnd,
		replacement,
		nextStart: caret ?? lineStart,
		nextEnd: caret ?? lineStart + replacement.length,
	};
}

/** Toggle ordered list numbering (`1. `, `2. `, ...) across every line touched by `[start, end]`. */
export function toggleOrderedListText(value: string, start: number, end: number): TextEditResult {
	const lineStart = start === 0 ? 0 : value.lastIndexOf("\n", start - 1) + 1;
	const lineEndIndex = value.indexOf("\n", end);
	const lineEnd = lineEndIndex === -1 ? value.length : lineEndIndex;
	const lines = value.slice(lineStart, lineEnd).split("\n");
	const shouldRemove = lines.every((line) => ORDERED_LINE_RE.test(line));
	const replacement = lines
		.map((line, index) => (shouldRemove ? line.replace(ORDERED_LINE_RE, "") : `${index + 1}. ${line}`))
		.join("\n");
	return {
		insertStart: lineStart,
		insertEnd: lineEnd,
		replacement,
		nextStart: lineStart,
		nextEnd: lineStart + replacement.length,
	};
}

function pickCodeFence(body: string): string {
	let longest = 2;
	for (const match of body.matchAll(/`+/g)) {
		if (match[0].length > longest) longest = match[0].length;
	}
	return "`".repeat(longest + 1);
}

/**
 * Toggle inline code (`` `...` ``) or a fenced code block (```` ```\n...\n``` ````).
 * - Multi-line selection: wraps/unwraps a fenced code block (auto-sizing fence if content contains backticks).
 * - Single-line selection: wraps/unwraps inline backticks.
 * - Collapsed cursor on an empty/whitespace line: inserts/removes an empty fenced code block with caret inside.
 * - Collapsed cursor on a non-empty line: inserts/removes an empty inline backtick pair with caret inside.
 */
export function toggleCodeText(value: string, start: number, end: number): TextEditResult {
	const selectedText = value.slice(start, end);

	if (start === end) {
		const lineStart = start === 0 ? 0 : value.lastIndexOf("\n", start - 1) + 1;
		const lineEndIndex = value.indexOf("\n", start);
		const lineEnd = lineEndIndex === -1 ? value.length : lineEndIndex;
		const line = value.slice(lineStart, lineEnd);

		if (!line.trim()) {
			const prevLineEnd = lineStart > 0 ? lineStart - 1 : -1;
			const prevLineStart = prevLineEnd > 0 ? value.lastIndexOf("\n", prevLineEnd - 1) + 1 : 0;
			const prevLine = prevLineEnd >= 0 ? value.slice(prevLineStart, prevLineEnd) : "";
			const nextLineStart = lineEndIndex !== -1 ? lineEndIndex + 1 : -1;
			const nextLineEndIndex = nextLineStart !== -1 ? value.indexOf("\n", nextLineStart) : -1;
			const nextLineEnd = nextLineEndIndex === -1 ? value.length : nextLineEndIndex;
			const nextLine = nextLineStart !== -1 ? value.slice(nextLineStart, nextLineEnd) : "";
			const openMatch = /^(`{3,})[^\n`]*$/.exec(prevLine);
			const closeMatch = /^(`{3,})[ \t]*$/.exec(nextLine);
			if (openMatch && closeMatch && closeMatch[1]!.length >= openMatch[1]!.length) {
				return {
					insertStart: prevLineStart,
					insertEnd: nextLineEnd,
					replacement: "",
					nextStart: prevLineStart,
					nextEnd: prevLineStart,
				};
			}

			const fence = "```";
			const replacement = `${fence}\n\n${fence}`;
			const caret = lineStart + fence.length + 1;
			return {
				insertStart: lineStart,
				insertEnd: lineEnd,
				replacement,
				nextStart: caret,
				nextEnd: caret,
			};
		}

		if (
			start > 0
			&& value[start - 1] === "`"
			&& value[start] === "`"
			&& value[start - 2] !== "`"
			&& value[start + 1] !== "`"
		) {
			return {
				insertStart: start - 1,
				insertEnd: start + 1,
				replacement: "",
				nextStart: start - 1,
				nextEnd: start - 1,
			};
		}
		return {
			insertStart: start,
			insertEnd: end,
			replacement: "``",
			nextStart: start + 1,
			nextEnd: start + 1,
		};
	}

	if (!selectedText.includes("\n")) {
		return toggleWrapText(value, start, end, "`", "`");
	}

	const innerFenceMatch = /^(`{3,})[^\n`]*\n([\s\S]*?)\n(`{3,})[ \t]*$/.exec(selectedText);
	if (innerFenceMatch && innerFenceMatch[3]!.length >= innerFenceMatch[1]!.length) {
		const inner = innerFenceMatch[2]!;
		return {
			insertStart: start,
			insertEnd: end,
			replacement: inner,
			nextStart: start,
			nextEnd: start + inner.length,
		};
	}

	const beforeLineEnd = start > 0 && value[start - 1] === "\n" ? start - 1 : -1;
	const beforeLineStart = beforeLineEnd >= 0 ? (beforeLineEnd === 0 ? 0 : value.lastIndexOf("\n", beforeLineEnd - 1) + 1) : -1;
	const afterLineStart = end < value.length && value[end] === "\n" ? end + 1 : -1;
	const afterLineEndIdx = afterLineStart >= 0 ? value.indexOf("\n", afterLineStart) : -1;
	const afterLineEnd = afterLineEndIdx === -1 ? value.length : afterLineEndIdx;
	if (beforeLineStart >= 0 && afterLineStart >= 0) {
		const openLine = value.slice(beforeLineStart, beforeLineEnd);
		const closeLine = value.slice(afterLineStart, afterLineEnd);
		const openMatch = /^(`{3,})[^\n`]*$/.exec(openLine);
		const closeMatch = /^(`{3,})[ \t]*$/.exec(closeLine);
		if (openMatch && closeMatch && closeMatch[1]!.length >= openMatch[1]!.length) {
			return {
				insertStart: beforeLineStart,
				insertEnd: afterLineEnd,
				replacement: selectedText,
				nextStart: beforeLineStart,
				nextEnd: beforeLineStart + selectedText.length,
			};
		}
	}

	const fence = pickCodeFence(selectedText);
	const leadingNl = start > 0 && value[start - 1] !== "\n" ? "\n" : "";
	const trailingNl = end < value.length && value[end] !== "\n" ? "\n" : "";
	const prefix = `${leadingNl}${fence}\n`;
	const suffix = `\n${fence}${trailingNl}`;
	const nextStart = start + prefix.length;
	return {
		insertStart: start,
		insertEnd: end,
		replacement: `${prefix}${selectedText}${suffix}`,
		nextStart,
		nextEnd: nextStart + selectedText.length,
	};
}

/** Apply a `TextEditResult` purely onto a string (useful in tests and non-DOM contexts). */
export function applyTextEdit(value: string, edit: TextEditResult): { value: string; start: number; end: number } {
	return {
		value: `${value.slice(0, edit.insertStart)}${edit.replacement}${value.slice(edit.insertEnd)}`,
		start: edit.nextStart,
		end: edit.nextEnd,
	};
}

const TASK_CHECKBOX_LINE_RE = /^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\](?:\s|$))/;

/**
 * Toggle the Nth rendered Markdown task checkbox (0-based, skipping fenced code blocks).
 * Returns null if the target index does not exist or already matches `checked`.
 */
export function toggleTaskCheckboxAtIndex(content: string, targetIndex: number, checked: boolean): string | null {
	if (targetIndex < 0) return null;
	const lines = content.split("\n");
	let fence: { char: string; length: number } | null = null;
	let currentIndex = 0;
	for (let i = 0; i < lines.length; i++) {
		const rawLine = lines[i]!;
		const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		const fenceMatch = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(cleanLine);
		if (fence) {
			if (fenceMatch && fenceMatch[1]![0] === fence.char && fenceMatch[1]!.length >= fence.length && !fenceMatch[2]!.trim()) {
				fence = null;
			}
			continue;
		}
		if (fenceMatch) {
			fence = { char: fenceMatch[1]![0]!, length: fenceMatch[1]!.length };
			continue;
		}
		const match = TASK_CHECKBOX_LINE_RE.exec(cleanLine);
		if (!match) continue;
		if (currentIndex === targetIndex) {
			const nextMark = checked ? "x" : " ";
			if ((match[2]!.toLowerCase() === "x") === checked) return null;
			const updated = `${match[1]!}${nextMark}${match[3]!}${cleanLine.slice(match[0].length)}`;
			lines[i] = rawLine.endsWith("\r") ? `${updated}\r` : updated;
			return lines.join("\n");
		}
		currentIndex += 1;
	}
	return null;
}
