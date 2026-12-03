// Times in words: "4 min ago", "in 20 min", "yesterday 14:05", a run's length, a day's date, the day a ULID was made.
export const clock = (d: Date) => d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();
const dayShift = (d: Date, n: number) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
export function fullDate(iso: string | null | undefined): string | undefined {
	if (!iso) return undefined;
	const d = new Date(iso);
	return isNaN(+d) ? undefined : d.toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
export function ago(iso: string | null | undefined): string {
	if (!iso) return "";
	const d = new Date(iso), now = new Date();
	if (isNaN(+d)) return "";
	const s = (+now - +d) / 1000;
	if (s < 0) return soonAt(iso);
	if (s < 45) return "just now";
	if (s < 3600) return Math.max(1, Math.round(s / 60)) + " min ago";
	if (sameDay(d, now) && s < 6 * 3600) return Math.round(s / 3600) + " h ago";
	if (sameDay(d, now)) return clock(d);
	if (sameDay(d, dayShift(now, -1))) return "yesterday " + clock(d);
	if (s < 6 * 86400) return d.toLocaleDateString([], { weekday: "short" }) + " " + clock(d);
	return d.toLocaleDateString([], { month: "short", day: "numeric" });
}
export function soonAt(iso: string | null | undefined): string {
	if (!iso) return "";
	const d = new Date(iso), now = new Date();
	if (isNaN(+d)) return "";
	const s = (+d - +now) / 1000;
	if (s < 0) return ago(iso);
	if (s < 3600) return "in " + Math.max(1, Math.round(s / 60)) + " min";
	if (sameDay(d, now)) return clock(d);
	if (sameDay(d, dayShift(now, 1))) return "tomorrow " + clock(d);
	if (s < 6 * 86400) return d.toLocaleDateString([], { weekday: "short" }) + " " + clock(d);
	return d.toLocaleDateString([], { month: "short", day: "numeric" });
}
export function dur(ms: number | null | undefined): string {
	if (ms == null) return "";
	const s = Math.round(ms / 1000);
	return s < 60 ? s + " s" : Math.floor(s / 60) + " min " + (s % 60 ? (s % 60) + " s" : "");
}
export function today(at?: string | number | Date): string {
	const d = at ? new Date(at) : new Date();
	return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** The local day a ULID was made on, or null for anything that is not one. */
export function ulidDay(id: string): string | null {
	if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id || "")) return null;
	let ms = 0;
	for (const c of id.slice(0, 10)) ms = ms * 32 + CROCKFORD.indexOf(c);
	return today(new Date(ms));
}
export function dayLabel(d: Date): string {
	const now = new Date();
	if (sameDay(d, now)) return "Today";
	if (sameDay(d, dayShift(now, -1))) return "Yesterday";
	return d.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });
}
export const shortDay = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
