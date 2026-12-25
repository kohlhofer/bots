// A run's steps: what each tool call did, in words, the last few in view and the earlier ones folded (in the chat's working line and a run's transcript).
import type { ReactNode } from "react";
import { who } from "../lib/index.ts";
import { Disclose } from "../ui/Disclose.tsx";

export function stepText(name: string, input: unknown, done: boolean): string {
	const a = (input && typeof input === "object" ? input : {}) as Record<string, string | undefined>;
	const w = (p?: string) => "work/" + String(p || "").replace(/^\/+/, "");
	const q = (s: string) => "“" + String(s).slice(0, 80) + "”";
	const both = (past: string, now: string) => (done ? past : now);
	switch (name) {
		case "check": return both("checked ", "checking ") + (a.what ? a.what + (a.arg ? " " + a.arg : "") : "the computer bots runs on");
		case "read_file": return both("read ", "reading ") + (a.path ? w(a.path) : "a file");
		case "write_file": return both("wrote ", "writing ") + (a.path ? w(a.path) : "a file");
		case "edit_file": return both("edited ", "editing ") + (a.path ? w(a.path) : "a file");
		case "list_files": return both("looked in ", "looking in ") + (a.path ? w(a.path) : "work/");
		case "bots_send": return a.to ? both("wrote to ", "writing to ") + who(String(a.to)) : both("sent a message", "writing a message");
		case "bots_ask": return both("asked you a question", "asking you a question");
		case "bots_ui_choice": return both("asked you a question with buttons", "asking you a question with buttons");
		case "bots_ui_form": return both("showed you a form", "showing you a form");
		case "bots_show": return both("showed you a block", "showing you a block");
		case "bots_remember": return both("saved a note", "saving a note");
		case "bots_rewrite_memory": return both("tidied its memory", "tidying its memory");
		case "bots_schedule_set": return both("set schedule ", "setting schedule ") + (a.id || "");
		case "bots_schedule_remove": return both("removed schedule ", "removing schedule ") + (a.id || "");
		case "bots_spawn": return both("started a worker", "starting a worker");
		case "bots_persona_read": return both("read ", "reading ") + (a.persona ? who(String(a.persona)) + "’s setup" : "the bots");
		case "bots_persona_propose": return both("proposed a change to ", "proposing a change to ") + (a.persona ? who(String(a.persona)) : "a bot");
		case "bots_persona_delete": return both("proposed deleting ", "proposing to delete ") + (a.persona ? who(String(a.persona)) : "a bot");
		case "oc": return both("browsed", "browsing") + (a.command ? ": " + a.command : " the web");
		case "kb_search": return a.path ? both("read ", "reading ") + a.path.split("/").pop() : both("searched the notes", "searching the notes") + (a.query ? " for " + q(a.query) : "");
		case "vox": return both("spoke", "speaking") + (a.line ? ": " + q(a.line) : "");
		default: return both("used ", "using ") + name.replace(/_/g, " ");
	}
}

export type ToolPart = { name?: string; id?: string; state?: { status?: string; input?: Record<string, unknown>; output?: unknown; error?: unknown } };

function StepRow({ c, k }: { c: ToolPart; k: string }) {
	const st = c.state || {};
	const out = st.output != null ? (typeof st.output === "string" ? st.output : JSON.stringify(st.output, null, 2)) : st.error ? String(st.error) : "";
	const input = st.input && Object.keys(st.input).length ? JSON.stringify(st.input, null, 2) : "";
	return (
		<Disclose k={k} className="step" summary={<><span className="what">{stepText(c.name ?? "", st.input, st.status !== "running")}</span>{st.status === "error" ? <span className="st">failed</span> : st.status === "running" ? <span className="st">…</span> : null}</>}>
			{input ? <><div className="lbl">{c.name}</div><pre>{input}</pre></> : null}
			{out ? <><div className="lbl">{st.status === "error" ? "error" : "result"}</div><pre>{out}</pre></> : null}
		</Disclose>
	);
}

/** The tools a live run is calling now, in words. */
export const LiveTools = ({ tools }: { tools: { name: string; status: string }[] }) => (
	<div className="steps" id="live-tools">
		{tools.filter((t) => t.status !== "done" && t.status !== "completed").map((t, i) => <div key={i} className="step plain"><span className="what">{stepText(t.name, null, false)}</span><span className="st">…</span></div>)}
	</div>
);

export function Steps({ parts, keyBase }: { parts: ToolPart[]; keyBase: string }) {
	const all: ReactNode[] = parts.map((c, i) => <StepRow key={c.id || i} c={c} k={keyBase + ":" + (c.id || i)} />);
	if (!all.length) return null;
	const keep = 4;
	if (all.length <= keep + 1) return <div className="steps">{all}</div>;
	const early = all.slice(0, all.length - keep);
	return (
		<div className="steps">
			<Disclose k={keyBase + ":earlier"} className="earlier" summary={early.length + " earlier steps"}>{early}</Disclose>
			{all.slice(-keep)}
		</div>
	);
}
