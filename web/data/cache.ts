// The server's data, in TanStack Query's cache: one query per resource (QK), and S, the typed view the pages read. S reads each server field
// from the cache and writes a change there (an optimistic Dismiss, a message just sent), so the cache is the one copy; the page's own state
// (drafts, ticks, lines) is web/state/ui.ts, which S also shows for the pages that read it there. What fills the cache is web/data/server.ts.
import { notifyManager, QueryClient, type QueryKey } from "@tanstack/react-query";
import { live, ui, type Always } from "../state/ui.ts";
import { today } from "../lib/time.ts";
import type { Approval, FeedItem, Message, PersonaFull, PluginPage, Reflect, RunFull, Session, Spend, Status, SurfaceRow } from "../lib/types.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

// A change to the cache reaches the components that read it at once, not on a later timer: an optimistic Dismiss is drawn in the same task as
// the press, and the page never shows a moment of the old data after a write.
notifyManager.setScheduler((cb) => cb());

/** The cache. Data stays until an event or a page marks it stale; nothing refetches on its own (focus, reconnect, a timer). */
export const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false, refetchOnMount: false, structuralSharing: false } } });

/** The query of each resource. A persona's own resources take its id, a day's runs the date, a transcript its run and day. */
export const QK = {
	status: ["status"], model: ["model"], personas: ["personas"], messages: ["messages"], approvals: ["approvals"], grants: ["grants"], surfaces: ["surfaces"], feed: ["feed"],
	runs: (date: string) => ["runs", date], tx: (run: string, date: string) => ["tx", run, date], decisions: (run: string, date: string) => ["decisions", run, date], ptx: (persona: string) => ["ptx", persona],
	sessions: (id: string) => ["sessions", id], feedback: (id: string) => ["feedback", id], outcomes: (id: string) => ["outcomes", id], setup: (id: string) => ["setup", id], skills: (id: string) => ["skills", id],
	settings: ["settings"], connections: ["connections"], about: ["about"], review: ["review"], cast: ["cast"], search: (q: string) => ["search", q],
} as const;

export const get = <T>(key: QueryKey): T | undefined => queryClient.getQueryData<T>(key);
export const put = (key: QueryKey, v: unknown) => { queryClient.setQueryData(key, v); };

// ---- S: the cache as the pages read it ----

type Personas = { personas: Any[]; errors: Record<string, unknown>; owner: { id: string; name: string | null }; pages: Any[]; housePaused?: string | null; spend?: Spend | null };
type Conns = { connections: Any[]; info: Any };
const PERSONAS0: Personas = { personas: [], errors: {}, owner: { id: "", name: null }, pages: [] };
const personas = (): Personas => get<Personas>(QK.personas) ?? PERSONAS0;
const setPersonas = (part: Partial<Personas>) => put(QK.personas, { ...personas(), ...part });
const conns = (): Conns => get<Conns>(QK.connections) ?? { connections: [], info: null };

/** A persona's resource as a map by id, as the pages index it (S.sessions[id]); a write goes to that persona's query. */
function byPersona(of: (id: string) => QueryKey): Record<string, Any> {
	const prefix = of("").slice(0, 1);
	return new Proxy({} as Record<string, Any>, {
		get: (_t, id) => (typeof id === "string" ? get(of(id)) : undefined),
		set: (_t, id, v) => { put(of(String(id)), v); return true; },
		deleteProperty: (_t, id) => { queryClient.removeQueries({ queryKey: of(String(id)), exact: true }); return true; },
		has: (_t, id) => typeof id === "string" && get(of(id)) !== undefined,
		ownKeys: () => queryClient.getQueryCache().findAll({ queryKey: prefix }).filter((q) => q.state.data !== undefined).map((q) => String(q.queryKey[1])),
		getOwnPropertyDescriptor: (_t, id) => (typeof id === "string" && get(of(id)) !== undefined ? { enumerable: true, configurable: true, value: get(of(id)) } : undefined),
	});
}

const maps = { sessions: byPersona(QK.sessions), feedback: byPersona(QK.feedback), outcomes: byPersona(QK.outcomes), setup: byPersona(QK.setup), skills: byPersona(QK.skills) };
/** A whole map put at once (a test's, a reset): every persona's query of that resource replaced by the map's entries. */
function replace(of: (id: string) => QueryKey, v: Record<string, Any>) {
	// The map itself put back (S.feedback = S.feedback ?? {}) changes nothing; anything else is read before the old entries go.
	if (Object.values(maps).includes(v)) return;
	const entries = Object.entries(v || {});
	queryClient.removeQueries({ queryKey: of("").slice(0, 1) });
	for (const [id, x] of entries) put(of(id), x);
}

export const S = {
	get status(): Status | null { return get<Status>(QK.status) ?? null; }, set status(v: Status | null) { put(QK.status, v); },
	get model() { return get<Any>(QK.model) ?? null; }, set model(v: Any) { put(QK.model, v); },
	get personas(): PersonaFull[] { return personas().personas; }, set personas(v: PersonaFull[]) { setPersonas({ personas: v }); },
	get errors() { return personas().errors; }, set errors(v: Record<string, unknown>) { setPersonas({ errors: v }); },
	get owner() { return personas().owner; }, set owner(v: { id: string; name: string | null }) { setPersonas({ owner: v }); },
	get pages(): PluginPage[] { return personas().pages; }, set pages(v: PluginPage[]) { setPersonas({ pages: v }); },
	/** Since when the owner paused every persona (Pause all), or null. */
	get housePaused(): string | null { return personas().housePaused ?? null; }, set housePaused(v: string | null) { setPersonas({ housePaused: v }); },
	/** The house's model use today and this month against its caps; null before the first load. */
	get spend(): Spend | null { return personas().spend ?? null; }, set spend(v: Spend | null) { setPersonas({ spend: v }); },
	get messages(): Message[] { return get<Message[]>(QK.messages) ?? []; }, set messages(v: Message[]) { put(QK.messages, v); },
	get approvals(): Approval[] { return get<Approval[]>(QK.approvals) ?? []; }, set approvals(v: Approval[]) { put(QK.approvals, v); },
	get grants() { return get<Any[]>(QK.grants) ?? []; }, set grants(v: Any[]) { put(QK.grants, v); },
	get surfaces(): SurfaceRow[] { return get<SurfaceRow[]>(QK.surfaces) ?? []; }, set surfaces(v: SurfaceRow[]) { put(QK.surfaces, v); },
	get feed(): FeedItem[] | null { return get<FeedItem[]>(QK.feed) ?? null; }, set feed(v: FeedItem[] | null) { if (v === null) queryClient.removeQueries({ queryKey: QK.feed }); else put(QK.feed, v); },
	get runs(): RunFull[] { return get<RunFull[]>(QK.runs(today())) ?? []; }, set runs(v: RunFull[]) { put(QK.runs(today()), v); },
	/** The runs of the day the Runs page shows when it is not today ("other" until a day is picked). */
	get dayRuns(): RunFull[] | null { return get<RunFull[]>(QK.runs(ui.runsDate && ui.runsDate !== today() ? ui.runsDate : "other")) ?? null; },
	set dayRuns(v: RunFull[] | null | undefined) { const key = QK.runs(ui.runsDate && ui.runsDate !== today() ? ui.runsDate : "other"); if (v === null || v === undefined) queryClient.removeQueries({ queryKey: key, exact: true }); else put(key, v); },
	/** For tests: a run's transcript, as its page reads it on today's date. */
	set tx(v: Any) { if (v && v.run) put(QK.tx(v.run.id, today()), v); },
	get settings() { return get<Any>(QK.settings) ?? null; }, set settings(v: Any) { put(QK.settings, v); },
	get connections() { return conns().connections; }, set connections(v: Any[]) { put(QK.connections, { ...conns(), connections: v }); },
	get connInfo() { return conns().info; }, set connInfo(v: Any) { put(QK.connections, { ...conns(), info: v }); },
	get about() { return get<Any>(QK.about) ?? null; }, set about(v: Any) { put(QK.about, v); },
	get review() { return get<Any>(QK.review) ?? null; }, set review(v: Any) { put(QK.review, v); },
	get cast() { return get<Any>(QK.cast) ?? null; }, set cast(v: Any) { put(QK.cast, v); },
	get sessions(): Record<string, Session[]> { return maps.sessions; }, set sessions(v: Record<string, Any>) { replace(QK.sessions, v); },
	get feedback(): Record<string, { message: string; verdict: string }[]> { return maps.feedback; }, set feedback(v: Record<string, Any>) { replace(QK.feedback, v); },
	get outcomes(): Record<string, { id: string; verdict?: string; review?: { run: string; date: string; status: string; reflect?: Reflect } }[]> { return maps.outcomes; }, set outcomes(v: Record<string, Any>) { replace(QK.outcomes, v); },
	get setup() { return maps.setup; }, set setup(v: Record<string, Any>) { replace(QK.setup, v); },
	get skills() { return maps.skills; }, set skills(v: Record<string, Any>) { replace(QK.skills, v); },
	live,
	// The page's own state, shown here for the pages that read it on S (web/state/ui.ts).
	get flash() { return ui.flash; }, set flash(v: string) { ui.flash = v; },
	get note() { return ui.note; }, set note(v: string) { ui.note = v; },
	get always(): Record<string, Always> { return ui.always; }, set always(v: Record<string, Always>) { ui.always = v; },
	get scriptSeen(): Record<string, string> { return ui.scriptSeen; }, set scriptSeen(v: Record<string, string>) { ui.scriptSeen = v; },
	get runsDate() { return ui.runsDate; }, set runsDate(v: string) { ui.runsDate = v; },
	get build() { return ui.build; }, set build(v: string) { ui.build = v; },
	get stale() { return ui.stale; }, set stale(v: boolean) { ui.stale = v; },
	get feedError() { return ui.feedError; }, set feedError(v: string) { ui.feedError = v; },
	get setupError() { return ui.setupError; }, set setupError(v: string) { ui.setupError = v; },
	get aboutError() { return ui.aboutError; }, set aboutError(v: string) { ui.aboutError = v; },
	get castError() { return ui.castError; }, set castError(v: string) { ui.castError = v; },
};


/** For tests: an empty cache. */
export function resetCache() {
	queryClient.clear();
}
