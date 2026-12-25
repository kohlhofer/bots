// The shapes of what the server sends that the pages read, written down where the page meets it (the server's own types are in src/).
export type Route = { view: string; id?: string; tab?: string; plugin?: string; page?: string; q?: string; date?: string; kind?: string };

export type Persona = { id: string; name?: string | null; unread: number; running?: boolean; pending?: boolean; paused?: string | null; owner_paused?: string | null; muted?: { at: string; runs: string[] } | null; next_fire?: string | null; bots?: unknown; spend?: SpendLine };
export type Status = { model: string; model_configured?: boolean; model_error?: string | null; running: unknown[]; pending: unknown[]; /** What needs the owner in all, as Home counts it. */ needs_you?: number; /** A newer release, when the weekly look is on and found one. */ update?: { tag: string; url: string } | null };
export type PluginPage = { plugin: string; id: string; label: string; icon?: string; alias?: string; badge?: number; place?: string; /** A declarative page's view (API 9): the core draws it (web/plugins/View.tsx). */ query?: string };
export type Message = { block?: import("../../src/block.ts").Block; id: string; from: string; to: string; /** The sender's run that was live when it wrote the message. */ run?: string; done?: boolean; /** Written in a run a schedule alone started, asking nothing: Home gathers these per bot as reports. */ routine?: boolean; created: string; body: string; kind?: string; thread?: string | null; about?: string; note?: string; rerouted_from?: string; passed_on?: boolean | string; surface_view?: unknown; attachments?: unknown[]; /** A notice of a persona's own change (src/receipts.ts), and whether Undo is offered. */ receipt?: string; receipt_undo?: string | null; /** A persona's answer in an agent's thread the owner has not joined (src/unread.ts): not unread. */ agent_thread?: string };
export type Run = { id: string; persona: string; status: string; started: string; triggers: string[]; consumed?: string[]; build?: unknown; worker?: unknown; outcome?: string; limit?: { decision?: unknown }; goal?: { round: number; of: number }; upkeep?: { saved?: number; action?: string; error?: unknown }; compactions?: unknown[]; reflect?: Reflect };
export type RunFull = Run & { duration_ms?: number | null; worker?: { id: string; parent: string; parent_run: string; brief: string } | null; error?: string; summary?: string; context_stopped?: boolean; cleared?: { results: number; bytes: number } | null; cut_results?: { tool: string; kept: number; total: number; why: string }[]; tokens?: { input?: number; output?: number } | null; consumed: string[] };
/** One line of the decision log (src/decisions.ts) as a run's page reads it: `text` is the line in plain words. */
export type Decision = { at: string; kind: string; source: string; persona: string; run: string; op: string; reason: string; outcome?: string; card?: string; grant?: string; text: string };
export type TxMessage = { type: string; text?: string; outcome?: string; kind?: string; results?: number; bytes?: number; at?: number; reason?: string; summary?: string; content?: { type: string; text?: string; name?: string; id?: string; state?: { status?: string; input?: Record<string, unknown>; output?: unknown; error?: unknown } }[] };
export type Reflect = { skills_saved?: number; skills_deleted?: number; memory_rewritten?: boolean; notes?: number };
export type Session = { conv: string; started: string; ended?: string | null; reason?: string; compactions?: Compaction[] };
export type Compaction = { entry: string; at: string; reason?: string; summary?: string };
export type Goal = { state: "active" | "paused" | "done" | "exhausted" | "stopped" | "failed" | "stalled"; round: number; max_rounds: number; text: string; reason?: string; failure?: string; stalled?: string | null; waiting?: boolean; phase?: string; ended_at?: string };
/** What the model used today (or this month) against a cap (src/spend.ts): `level` is near from 80% of the cap, reached at it. */
export type SpendLine = { tokens: number; cost: number; cap: number | null; level: "ok" | "near" | "reached" };
export type Spend = { today: SpendLine; month: SpendLine };
export type PersonaFull = Persona & { description?: string; warnings: string[]; /** Fires a sleep or a stop passed over, newest first; `ran`: when a late one made up for them. */ missed_schedules?: { source: string; id: string | null; count: number; last: string; ran: string | null; at: string }[]; schedule_errors?: string[]; runs_last_hour?: number; goal?: Goal | null; session?: { mode?: string; compacting?: boolean; upkeep?: { action?: string } | null; tokens?: number | null; window?: number | null; compact_at?: number | null } | null };
export type Task = { id: string; title: string | null; verb: string; what: string; href?: string; label?: string };

export type Approval = { id: string; kind: string; persona: string; asked_at: string; asked?: string; summary?: string; line?: string; reason?: string; what?: string; name?: string; run?: string; state?: string };
export type SurfaceRow = { id: string; persona: string; kind: string; created: string; title: string; message?: string; origin?: { browsed?: boolean; tainted?: boolean; by?: string } };

type SentIn = { run: string; date: string };
export type FeedItem = Message & { kind?: string; diff?: string; by?: string; action?: string; persona: string; name?: string; sent_in?: SentIn; handled_in?: SentIn; before_chars?: number; after_chars?: number; shrink?: boolean; dropped?: number; dropped_total?: number; kept?: number; archived?: boolean; moved_full?: number; moved_expired?: number; note?: string; line?: string; undo?: string; tool?: string; after?: string[]; label?: string; server?: string; because?: string; args?: string; keys?: string[]; source?: string | null; grant?: string; use?: string };
export type SearchHit = { source: string; label?: string; snippet?: string; link?: { persona?: string; path?: string; run?: string; date?: string } };


export type Ask = { id?: string; title: string; body?: string | unknown[]; confirm?: string; cancel?: string | null; danger?: boolean; run?: () => unknown; link?: { href: string; label: string }; after?: string; onCancel?: () => unknown };
export type PersonaState = { text: string; hot?: boolean; busy?: boolean };
