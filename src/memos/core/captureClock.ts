/** Convert an instant to wall-clock fields for file names and visible timestamps. */
export function captureDate(instant: Date, timezone = ""): Date {
	timezone ||= Intl.DateTimeFormat().resolvedOptions().timeZone;
	const parts = new Intl.DateTimeFormat("en-GB", {
		timeZone: timezone, calendar: "gregory", numberingSystem: "latn", hourCycle: "h23",
		year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
	}).formatToParts(instant);
	const wall = Object.fromEntries(parts.map(part => [part.type, part.value]));
	return new Date(Date.UTC(Number(wall.year), Number(wall.month) - 1, Number(wall.day),
		Number(wall.hour), Number(wall.minute), Number(wall.second)));
}
