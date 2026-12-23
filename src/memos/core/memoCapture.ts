import { documentHeadings, findHeadingSection, getNormalizedMemoBlockRanges, splitFrontmatter, yearlyHeadingDay } from "./parser";

export type CaptureSection =
	| { mode: "daily"; heading: string }
	| { mode: "yearly"; year: string; heading: string };

export interface CapturedMemo {
	filePath: string;
	payload: string;
	section: CaptureSection;
}

/** Refuse to undo an edited or ambiguous capture. Fenced examples and neighboring sections are excluded. */
export function removeCapturedMemo(raw: string, capture: CapturedMemo): string | null {
	const body = splitFrontmatter(raw).body;
	const { section } = capture;
	let heading = section.heading;
	let end = body.length;
	if (section.mode === "yearly") {
		const day = yearlyHeadingDay(heading);
		let match: string | undefined;
		for (const h of documentHeadings(body)) if (yearlyHeadingDay(h.name) === day) { match = h.name; break; }
		if (!match) return null;
		heading = match;
	} else if (!heading) {
		// Captures without a heading go at the top, before the first section.
		end = documentHeadings(body).next().value?.offset ?? end;
	}
	const scope = heading ? findHeadingSection(body, heading) : { headingEnd: 0, end };
	if (!scope) return null;
	let target: {start: number; end: number} | undefined;
	for (const range of getNormalizedMemoBlockRanges(body)) {
		if (range.start < scope.headingEnd || range.start >= scope.end || range.raw.replace(/\r\n/g, "\n") !== capture.payload) continue;
		if (target) return null;
		target = range;
	}
	if (!target) return null;
	const start = raw.length - body.length;
	return raw.slice(0, start + target.start) + raw.slice(start + target.end);
}

/** Only insert bytes; template text, historical memos and unrelated sections stay intact. */
export function insertCapturedMemo(raw: string, payload: string, section: CaptureSection): string {
	const { body } = splitFrontmatter(raw);
	const prefix = raw.length - body.length;
	const eol = raw.includes("\r\n") ? "\r\n" : "\n";
	let block = payload;
	let at = 0;
	if (section.mode === "daily") {
		if (section.heading) {
			const name = section.heading.startsWith("#") ? section.heading : "## " + section.heading;
			let found = false;
			for (const heading of documentHeadings(body, new Set([name]))) {
				if (heading.name !== name) continue;
				at = heading.after;
				found = true;
				break;
			}
			if (!found) {
				block = name + "\n\n" + payload;
				if (body.trim()) {
					const insertedLevel = /^(#{1,6})\s/.exec(name)?.[1]?.length ?? 2;
					const firstHeading = documentHeadings(body).next().value;
					const safeAtTop =
						firstHeading !== undefined &&
						body.slice(0, firstHeading.offset).trim() === "" &&
						firstHeading.level > 0 &&
						firstHeading.level <= insertedLevel;
					if (!safeAtTop) {
						at = body.length;
					}
				}
			}
		}
	} else {
		const key = yearlyHeadingDay(section.heading);
		const yearHeading = "# " + section.year;
		let yearStart = -1;
		let nextSection = -1;
		let foundDay = false;
		for (const heading of documentHeadings(body)) {
			if (key && yearlyHeadingDay(heading.name) === key) {
				at = heading.after;
				foundDay = true;
				break;
			}
			if (yearStart >= 0 && nextSection < 0 && heading.level <= 2) nextSection = heading.offset;
			if (yearStart < 0 && heading.name === yearHeading) yearStart = heading.after;
		}
		if (!foundDay) {
			block = section.heading + "\n\n" + payload;
			if (yearStart < 0) block = yearHeading + "\n\n" + block;
			else at = nextSection >= 0 ? nextSection : body.length;
		}
	}
	const before = raw.slice(0, prefix + at);
	const after = raw.slice(prefix + at);
	const appendingNewSection = at > 0 && !after && block !== payload;
	const leading = before
		? appendingNewSection
			? (before.endsWith("\n\n") || before.endsWith("\r\n\r\n") ? "" : before.endsWith("\n") ? eol : eol + eol)
			: (!before.endsWith("\n") ? eol : "")
		: "";
	const trailing = after ? (after.startsWith(eol) ? eol : eol + eol) : (section.mode === "yearly" || raw.endsWith("\n") ? eol : "");
	return before + leading + block.replace(/\n/g, eol) + trailing + after;
}
