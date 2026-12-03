// The server's JSON for a browser card, for the page's tests (web/approvals/Approvals.test.tsx), which run in Vitest and cannot load the
// server's modules: reads [{over, now}] on stdin, writes the cards as browserCardJson draws them, owner alex, on stdout.
import { browserCardJson, type BrowserCard } from "../../src/browser-card.ts";
import { sha as sha256 } from "../../src/browser-veto.ts";

const cardOf = (over: Partial<BrowserCard> = {}): BrowserCard => ({
	id: "browser_01ARZ3NDEKTSV4RRFFQ69G5FAV", persona: "ops", run: "r1", boot: "b", state: "later", host: "www.tasca.pt", site: "tasca.pt", site_ascii: "tasca.pt", page: "https://www.tasca.pt/", control: { role: "button", label: "Reserve" },
	form: { method: "POST", to: "https://www.tasca.pt/reservar", fields: [{ label: "Name", name: "name", type: "text", value: "Ana Silva", hidden: false, by: "persona" }, { label: "Party", name: "party", type: "select-one", value: "2", shown: "2 guests", hidden: false, by: "chosen" }, { label: "csrf", name: "csrf", type: "hidden", value: "t0k3n", hidden: true, by: "page" }] },
	reason: "words", words: "Book a table for two at Tasca", origin: { from: "alex", hop: 0, quote: "Book a table" }, key: sha256("k"), hash: "h".repeat(64), asked_ms: Date.parse("2026-11-19T14:02:00"), asked_at: "2026-11-19T14:02:00.000+01:00", ...over,
} as BrowserCard);

let input = "";
for await (const chunk of process.stdin) input += chunk;
const specs = JSON.parse(input) as { over?: Partial<BrowserCard>; now?: number }[];
// JSON has no undefined: a null in `over` takes the fixture's field away.
const unset = (over: Record<string, unknown> = {}) => Object.fromEntries(Object.entries(over).map(([k, v]) => [k, v === null ? undefined : v]));
process.stdout.write(JSON.stringify(specs.map(({ over, now }) => { const c = cardOf(unset(over) as Partial<BrowserCard>); return browserCardJson(c, (id) => (id === "alex" ? "you" : id), "alex", now ?? c.asked_ms); })));
