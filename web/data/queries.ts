// The server's data as components read it: one fetcher per resource (FETCH), and one hook per resource over the same query (QK). A component
// names the data it shows with a hook; the hook loads it when the first component that reads it mounts, and redraws every component that reads
// it when it changes, whatever changed it: its load, an event that marked it stale (soon() in server.ts refetches only queries a component on
// screen reads), an optimistic Dismiss, a message just sent. Nothing is loaded for a page by the controller, and nothing redraws the page whole.
import { useQueries, useQuery, type QueryKey } from "@tanstack/react-query";
import type { Button, PluginView, Reply } from "../../src/block.ts";
import { QK, queryClient } from "./cache.ts";
import { api } from "../lib/net.ts";
import { today } from "../lib/time.ts";
import { ui } from "../state/ui.ts";
import type { Approval, Decision, FeedItem, Message, PersonaFull, PluginPage, Reflect, RunFull, SearchHit, Session, Spend, Status, SurfaceRow, TxMessage } from "../lib/types.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

/** `housePaused`: since when the owner paused every persona (Pause all), or null. */
export type Personas = { personas: PersonaFull[]; errors: Record<string, unknown>; owner: { id: string; name: string | null }; pages: PluginPage[]; housePaused?: string | null; spend?: Spend | null };
export type Conns = { connections: Any[]; info: Any };
/** `pruned`: the run's session was deleted past the retention window; `text` is what recall keeps of it (docs/retention.md). */
export type Tx = { run?: RunFull; messages?: TxMessage[]; error?: string; opencode?: boolean; pruned?: { days: number; text?: string } };
export type Ptx = { run: string; messages: { type: string; content?: { type: string }[] }[] };
export type Outcome = { id: string; verdict?: string; review?: { run: string; date: string; status: string; reflect?: Reflect } };

export const PERSONAS0: Personas = { personas: [], errors: {}, owner: { id: "", name: null }, pages: [], housePaused: null };

/** The page's build: the first status names the code this page was loaded from; a later one that names another means bots restarted on new page code. */
export function noteBuild(build: string | undefined) {
	if (!build) return;
	if (!ui.build) ui.build = build;
	else if (build !== ui.build) ui.stale = true;
}

const byStarted = (runs: Any[]) => runs.sort((a, b) => b.started.localeCompare(a.started));
const enc = encodeURIComponent;

/** How each resource is read from the server. A failure throws: the query keeps its last data and holds the error. */
export const FETCH = {
	status: async (): Promise<Status> => { const d = await api("/api/status"); noteBuild(d.build); return d; },
	model: (): Promise<Any> => api("/api/model"),
	personas: async (): Promise<Personas> => {
		const d = await api("/api/personas");
		const was = queryClient.getQueryData<Personas>(QK.personas) ?? PERSONAS0;
		return { personas: d.personas.sort((a: Any, b: Any) => a.id.localeCompare(b.id)), errors: d.errors || {}, owner: d.owner || was.owner, pages: Array.isArray(d.pages) ? d.pages : [], housePaused: typeof d.house_paused === "string" ? d.house_paused : null, spend: d.spend ?? null };
	},
	messages: async (): Promise<Message[]> => (await api("/api/messages?limit=500")).messages,
	approvals: async (): Promise<Approval[]> => (await api("/api/approvals")).approvals,
	grants: async (): Promise<Any[]> => { const d = await api("/api/grants"); return Array.isArray(d.grants) ? d.grants : []; },
	surfaces: async (): Promise<SurfaceRow[]> => { const d = await api("/api/surfaces"); return Array.isArray(d.surfaces) ? d.surfaces : []; },
	feed: async (): Promise<FeedItem[]> => (await api("/api/feed")).messages,
	runs: async (date: string): Promise<RunFull[]> => byStarted((await api("/api/runs?date=" + date)).runs),
	tx: (run: string, date: string): Promise<Tx> => api("/api/runs/" + enc(run) + "/transcript?date=" + date),
	decisions: async (run: string, date: string): Promise<Decision[]> => { const d = await api("/api/runs/" + enc(run) + "/decisions?date=" + date); return Array.isArray(d.decisions) ? d.decisions : []; },
	ptx: async (run: string, date: string): Promise<Ptx> => ({ run, messages: (await api("/api/runs/" + enc(run) + "/transcript?date=" + date)).messages || [] }),
	sessions: async (id: string): Promise<Session[]> => (await api("/api/personas/" + enc(id) + "/sessions")).sessions,
	feedback: async (id: string): Promise<{ message: string; verdict: string }[]> => (await api("/api/feedback?persona=" + enc(id))).feedback,
	outcomes: async (id: string): Promise<Outcome[]> => (await api("/api/outcomes?weeks=8&persona=" + enc(id))).weeks.flatMap((w: Any) => w.lines),
	setup: (id: string): Promise<Any> => api("/api/personas/" + enc(id) + "/setup"),
	skills: async (id: string): Promise<Any[]> => { const r = await api("/api/personas/" + enc(id) + "/skills"); return [...r.skills, ...r.archived]; },
	settings: (): Promise<Any> => api("/api/settings"),
	connections: async (): Promise<Conns> => {
		const d = await api("/api/connections");
		const info = { store: d.store || "", invalid: d.invalid || {}, local: d.local === true, here: d.here === true || d.local === true, port: d.port, machine: d.machine || "", file: d.file || "~/.config/bots/connections.json", error: d.error || "", version: d.version, writable: d.writable === true, read_only: d.read_only || "", reserved: d.reserved || [] };
		return { connections: d.connections, info };
	},
	about: (): Promise<Any> => api("/api/about"),
	review: async (): Promise<Any> => (await api("/api/outcomes?weeks=8")).weeks,
	cast: async (): Promise<Any> => (await api("/api/cast")).personas,
	search: async (q: string): Promise<SearchHit[]> => (await api("/api/search?q=" + enc(q))).hits,
};

/** Reads a resource now into its query (after an action that changed it); two at once share one request. */
export const refresh = <T>(key: QueryKey, fn: () => Promise<T>): Promise<T> => queryClient.fetchQuery({ queryKey: key, queryFn: fn, staleTime: 0 });

type Opts = { enabled?: boolean; fresh?: boolean };
/**
 * A resource's query, as a component reads it: its data (or `empty` before the first answer), the error of its last load, and whether it has
 * answered yet. `fresh` reads it again each time the component mounts (a page that opens shows what is there now); otherwise it is read once
 * and again only after an event made it stale.
 */
function use<T>(key: QueryKey, fn: () => Promise<T>, empty: T, o: Opts = {}) {
	// The one cache, named here rather than through a provider: a part drawn on its own (a test, a plugin's React page) reads the same data.
	const q = useQuery<T>({ queryKey: key, queryFn: fn, enabled: o.enabled !== false, refetchOnMount: o.fresh ? "always" : true }, queryClient);
	return { data: q.data ?? empty, error: q.error ? (q.error as Error).message : "", ready: q.data !== undefined };
}

// The house: what the shell and most pages read, loaded at the start and kept fresh by the event stream.
export const useStatus = () => use<Status | null>(QK.status, FETCH.status, null).data;
export const useModel = () => use<Any | null>(QK.model, FETCH.model, null).data;
export const usePersonas = () => use<Personas>(QK.personas, FETCH.personas, PERSONAS0).data;
export const useMessages = () => use<Message[]>(QK.messages, FETCH.messages, []).data;
export const useApprovals = () => use<Approval[]>(QK.approvals, FETCH.approvals, []).data;
export const useSurfaces = () => use<SurfaceRow[]>(QK.surfaces, FETCH.surfaces, []).data;
export const useRuns = (date = today()) => use<RunFull[]>(QK.runs(date), () => FETCH.runs(date), []);

// A page's own: read when the page opens.
export const useGrants = () => use<Any[]>(QK.grants, FETCH.grants, [], { fresh: true });
/** The feed reads every inbox in the house: only while its page is open, and again each time it opens. */
export const useFeed = (fresh = true) => use<FeedItem[] | null>(QK.feed, FETCH.feed, null, { fresh });
/** A finished run's transcript does not change; a running one's is read again on its events (soon("tx")). */
export const useTranscript = (run: string, date: string) => use<Tx | null>(QK.tx(run, date), () => FETCH.tx(run, date), null, { enabled: !!run });
/** A run's decisions: read each time its page opens, and again when a run or a card changes (an answer comes after the run ended). */
export const useDecisions = (run: string, date: string) => use<Decision[]>(QK.decisions(run, date), () => FETCH.decisions(run, date), [], { enabled: !!run, fresh: true });
export const useSettings = (o: Opts = { fresh: true }) => use<Any | null>(QK.settings, FETCH.settings, null, o);
export const useConnections = (o: Opts = { fresh: true }) => use<Conns>(QK.connections, FETCH.connections, { connections: [], info: null }, o);
export const useAbout = (fresh = true) => use<Any | null>(QK.about, FETCH.about, null, { fresh });
export const useReview = () => use<Any | null>(QK.review, FETCH.review, null, { fresh: true });
export const useCast = () => use<Any | null>(QK.cast, FETCH.cast, null, { fresh: true });
export const useSearch = (q: string) => use<SearchHit[] | null>(QK.search(q), () => FETCH.search(q), null, { enabled: !!q, fresh: true });

// A persona's own, by its id: read when its chat first shows them, and again after an event that changed them.
export const useSessions = (id: string) => use<Session[]>(QK.sessions(id), () => FETCH.sessions(id), []).data;
/** With `ready`: until it has answered, a reply already judged would offer its buttons again. */
export const useFeedback = (id: string) => use<{ message: string; verdict: string }[]>(QK.feedback(id), () => FETCH.feedback(id), []);
export const useOutcomes = (id: string) => use<Outcome[]>(QK.outcomes(id), () => FETCH.outcomes(id), []).data;
export const useSetup = (id: string) => use<Any | null>(QK.setup(id), () => FETCH.setup(id), null, { fresh: true });
export const useSkills = (id: string) => use<Any[] | null>(QK.skills(id), () => FETCH.skills(id), null, { fresh: true });
/** The transcript of the run a persona has going, for the steps in its chat while it works; nothing while it has none. */
export const usePersonaTx = (id: string, run: { id: string; started?: string | null } | null) => {
	const day = /^\d{4}-\d{2}-\d{2}/.exec(run?.started || "");
	const date = day ? day[0] : today();
	return use<Ptx | null>([...QK.ptx(id), run?.id ?? ""], () => FETCH.ptx(run!.id, date), null, { enabled: !!run }).data;
};

/**
 * The house as a page reads it: the personas, the owner, the status, the messages, the cards, the questions and today's runs, each its own
 * query. A page's root component calls it, so the page draws again when any of these changes; the helpers its parts call (who(), stateOf(),
 * workingOn() in web/lib) read the same queries.
 */
export function useHouse() {
	const p = usePersonas();
	return {
		status: useStatus(), model: useModel(), personas: p.personas, errors: p.errors, owner: p.owner, pages: p.pages, housePaused: p.housePaused ?? null, spend: p.spend ?? null,
		messages: useMessages(), approvals: useApprovals(), surfaces: useSurfaces(), runs: useRuns().data,
	};
}
export type House = ReturnType<typeof useHouse>;

// ---- a plugin's declarative pages (docs/plugins.md, Declarative pages): its views, read when shown and again on its own events ----

type ViewAt = { plugin: string; query?: string };
const viewKey = (p: ViewAt, persona: string | null, path: readonly string[]): QueryKey => ["pview", p.plugin, p.query ?? "", persona ?? "", path.join("/")];
const viewFetch = (p: ViewAt, persona: string | null, path: readonly string[]) => async (): Promise<PluginView> => {
	const q = new URLSearchParams();
	if (persona) q.set("persona", persona);
	if (path.length) q.set("path", path.join("/"));
	const s = q.toString();
	return (await api("/api/plugins/" + enc(p.plugin) + "/views/" + enc(p.query ?? "") + (s ? "?" + s : ""))).view ?? null;
};
/** One view: null (nothing to show) or a Card; `ready` once it answered, `error` its last refusal. Read each time the page opens. */
export const usePluginView = (p: ViewAt, persona: string | null = null, path: readonly string[] = []) =>
	use<PluginView>(viewKey(p, persona, path), viewFetch(p, persona, path), null, { fresh: true });
/** Several sections' views at once (Home, a chat), in the order given. */
export function usePluginViews(pages: readonly ViewAt[], persona: string | null = null) {
	const qs = useQueries({ queries: pages.map((p) => ({ queryKey: viewKey(p, persona, []), queryFn: viewFetch(p, persona, []), refetchOnMount: "always" as const })) }, queryClient);
	return qs.map((q) => ({ view: (q.data ?? null) as PluginView, error: q.error ? (q.error as Error).message : "", ready: q.data !== undefined }));
}
/** A view's Button pressed: the plugin's action, then its views read again. Answers the line it gave, or throws its sentence. */
export async function runAction(plugin: string, b: Button | Reply, persona: string | null = null, path: readonly string[] = [], text?: string): Promise<string | void> {
	try {
		const d = await api("/api/plugins/" + enc(plugin) + "/actions/" + enc(b.action), { method: "POST", body: JSON.stringify({ args: b.args ?? {}, persona, path, ...(text === undefined ? {} : { text }) }) });
		if (!d.ok) throw new Error(d.error || "That did not work.");
		return d.notice || undefined;
	} finally {
		await queryClient.invalidateQueries({ queryKey: ["pview", plugin], refetchType: "active" }, { throwOnError: false });
	}
}
