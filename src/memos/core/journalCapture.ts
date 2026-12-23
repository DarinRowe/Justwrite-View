import { documentHeadings } from "./parser";

export type JournalConcept =
	| "Summary"
	| "Done"
	| "Todo"
	| "Insight"
	| "Feelings"
	| "Highlights"
	| "Grateful"
	| "Experience"
	| "BrainDump"
	| "Affirmation"
	| "Weather";

export interface JournalSectionOption {
	concept: JournalConcept;
	heading: string;
}

export interface JustwriteJournalConfig {
	sections: JournalSectionOption[];
	timezone: string;
}

export const DEFAULT_JOURNAL_HEADINGS: ReadonlyArray<JournalSectionOption> = [
	{ concept: "Summary", heading: "## 📝 What happened today?" },
	{ concept: "Done", heading: "## ✅ What did you accomplish?" },
	{ concept: "Todo", heading: "## 🎯 What would make today great?" },
	{ concept: "Insight", heading: "## 💡 What did you learn?" },
	{ concept: "Feelings", heading: "## 💭 How are you feeling?" },
	{ concept: "Highlights", heading: "## ✨ What amazing things happened today?" },
	{ concept: "Grateful", heading: "## 🙏 What are you grateful for?" },
	{ concept: "Experience", heading: "## 🔍 What was interesting today?" },
	{ concept: "BrainDump", heading: "## 🧠 What's on your mind?" },
	{ concept: "Affirmation", heading: "## 💛 What do you love about yourself?" },
	{ concept: "Weather", heading: "## 🌤️ What's the weather like?" },
];

const LIST_MARKERS: Partial<Record<JournalConcept, string>> = {
	Done: "- [x] ",
	Todo: "- [ ] ",
	Highlights: "- ",
	Grateful: "- ",
};

const PROSE_CONCEPTS = new Set<JournalConcept>([
	"Summary",
	"Feelings",
	"Affirmation",
	"Experience",
	"Insight",
	"BrainDump",
]);

const DEFAULT_HEADING_MAP = new Map<JournalConcept, string>(
	DEFAULT_JOURNAL_HEADINGS.map((item) => [item.concept, item.heading]),
);

const ALLOWED_CONCEPTS = new Set<string>(DEFAULT_JOURNAL_HEADINGS.map((item) => item.concept));

/**
 * Parse `Journal/_justwrite_config.md` (compatible with the justwrite Skill).
 * Preserves the Heading Map order when present, and falls back to built-in defaults.
 */
export function parseJustwriteConfig(raw: string): JustwriteJournalConfig {
	const text = raw.replace(/^\uFEFF/, "");
	let timezone = "";
	const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
	if (fm) {
		const rawZone = fm[1]?.match(/^timezone:[ \t]*(.*)$/m)?.[1]?.trim() ?? "";
		if (rawZone && !rawZone.startsWith("#")) {
			const scalar = rawZone.match(/^(?:"([^"\\]*)"|'([^']*)'|([^\s"'#]+))?(?:[ \t]+#.*)?[ \t]*$/);
			const candidate = (scalar?.[1] ?? scalar?.[2] ?? scalar?.[3])?.trim() ?? "";
			if (candidate && !/^(?:null|~)$/i.test(candidate)) {
				try {
					new Intl.DateTimeFormat("en", { timeZone: candidate }).format(new Date());
					timezone = candidate;
				} catch {
					// Ignore invalid IANA timezone identifiers in user config.
				}
			}
		}
	}

	const configured = new Map<JournalConcept, string>();
	const headingSection = text.match(/^## Heading Map\r?\n([\s\S]*?)(?=^## |$(?![\s\S]))/m)?.[1] ?? "";
	for (const line of headingSection.split(/\r?\n/)) {
		const match = line.match(/^(\w+):[ \t]*"(.+)"[ \t]*$/);
		if (!match) continue;
		const concept = match[1]!;
		if (!ALLOWED_CONCEPTS.has(concept)) continue;
		let heading = match[2]!;
		try {
			heading = JSON.parse(`"${match[2]!}"`) as string;
		} catch {
			// Keep literal heading text if not JSON-escaped.
		}
		if (/^##[ \t]+\S/.test(heading) && !/[\r\n\0]/.test(heading)) {
			configured.set(concept as JournalConcept, heading);
		}
	}

	if (!configured.size) {
		return {
			sections: DEFAULT_JOURNAL_HEADINGS.map((item) => ({ ...item })),
			timezone,
		};
	}

	// Present common concepts first in the user's configured order, then any defaults omitted from the file.
	const sections: JournalSectionOption[] = [];
	for (const [concept, heading] of configured) {
		sections.push({ concept, heading });
	}
	for (const fallback of DEFAULT_JOURNAL_HEADINGS) {
		if (!configured.has(fallback.concept)) {
			sections.push({ ...fallback });
		}
	}
	return { sections, timezone };
}

export function resolveJournalHeading(
	concept: JournalConcept,
	config?: JustwriteJournalConfig | null,
): string {
	return config?.sections.find((item) => item.concept === concept)?.heading
		?? DEFAULT_HEADING_MAP.get(concept)
		?? "## 📝 What happened today?";
}

/**
 * Format user-entered text into lines matching `justwrite` Skill (`journal_request.js` + `journal_entry.js`).
 */
export function formatJournalEntryLines(
	concept: JournalConcept,
	content: string,
	timeLabel: string,
): { items: string[]; separator: boolean } {
	const normalized = content.replace(/\r\n/g, "\n").replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, "");
	if (!normalized) return { items: [], separator: false };
	const rawLines = normalized.split("\n");
	const marker = LIST_MARKERS[concept];
	if (marker) {
		const items: string[] = [];
		for (const line of rawLines) {
			if (!line.trim()) continue;
			// Explicit task states take precedence over the section default.
			if (/^[ \t]+/.test(line) || /^[-*+][ \t]+\[[ xX]\](?:[ \t]|$)/.test(line)) {
				items.push(line);
			} else {
				items.push(marker + line.replace(/^[-*][ \t]+(?:\[[ xX]\][ \t]*)?/, ""));
			}
		}
		return { items, separator: false };
	}
	if (PROSE_CONCEPTS.has(concept)) {
		return {
			items: [`**${timeLabel}**`, ...rawLines],
			separator: true,
		};
	}
	return { items: rawLines, separator: false };
}

/**
 * Pure insert matching `justwrite/scripts/journal_entry.js`:
 * - Locates the target H2 heading while ignoring fenced code blocks and nested list code.
 * - Appends prose blocks with a blank-line separator, list items directly after the last item.
 * - Creates the H2 section at the end of the file when absent, preserving existing EOL style.
 */
export function insertJournalEntry(
	raw: string,
	heading: string,
	items: string[],
	separator: boolean,
): string {
	if (!items.length) return raw;
	const eol = raw.includes("\r\n") ? "\r\n" : "\n";
	const normalized = raw.replace(/\r\n/g, "\n");
	const lines = normalized ? normalized.split("\n") : [];

	const sectionBounds: Array<{ name: string; level: number; line: number }> = [];
	for (const h of documentHeadings(normalized)) {
		if (h.level > 0 && h.level <= 2) sectionBounds.push({ name: h.name, level: h.level, line: h.line });
	}
	const targetHeading = heading.trimEnd();
	const foundIndex = sectionBounds.findIndex((h) => h.level === 2 && h.name === targetHeading);

	if (foundIndex === -1) {
		if (lines.some((line) => line.trim() !== "")) {
			while (lines.length && lines[lines.length - 1]!.trim() === "") lines.pop();
			lines.push("");
		} else {
			lines.length = 0;
		}
		lines.push(targetHeading, ...items);
	} else {
		const idx = sectionBounds[foundIndex]!.line;
		let end = sectionBounds[foundIndex + 1]?.line ?? lines.length;
		while (end > idx + 1 && lines[end - 1]!.trim() === "") end--;
		if (separator) {
			const hasBody = end > idx + 1;
			lines.splice(end, 0, ...(hasBody ? ["", "", ...items] : items));
		} else {
			lines.splice(end, 0, ...items);
		}
	}

	while (lines.length && lines[0]!.trim() === "") lines.shift();
	return lines.join(eol);
}
