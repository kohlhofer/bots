// A question with buttons or a form a persona made, drawn in its chat from the A2UI message the server stored (docs/surfaces.md, What the
// owner sees): a panel in the persona's hue, where it came from when that matters, its controls, a status line, and while it is open the footer.
// Every string is the persona's text: it is drawn as text (a little Markdown, never a link when it holds a web address), and no URL, image or
// HTML reaches the page from it. What is typed lives in the draft (model.ts), so the chat drawing again keeps it.
import { useReducer, type CSSProperties, type ReactNode } from "react";
import { hue, who } from "../lib/index.ts";
import { Markdown } from "../ui/Markdown.tsx";
import { Time } from "../ui/Time.tsx";
import { answered, CAPS, draftOf, inputOf, modelOf, press, setValue, statusId, textOf, undo, URLISH, type Component, type Draft, type Model, type SurfaceView } from "./model.ts";

type Ctx = { view: SurfaceView; model: Model; draft: Draft; off: boolean; nodes: number; titleId: string; bump(): void };

const DRAWN = new Set(["Column", "Row", "Text", "Button", "TextField", "DateTimeInput", "ChoicePicker"]);

/** Whether the page can draw this message's surface: a message that cannot is shown as its own text instead. */
export function drawable(view: SurfaceView | null | undefined, persona: string): view is SurfaceView {
	const model = modelOf(view);
	return !!model && view!.persona === persona && DRAWN.has(model.byId.get("root")!.component);
}

function draw(ctx: Ctx, id: string | undefined, depth: number): ReactNode {
	const c = id ? ctx.model.byId.get(id) : undefined;
	if (!c || depth > CAPS.depth || ctx.nodes++ > CAPS.nodes) return null;
	const kids = () => (Array.isArray(c.children) ? c.children : []).map((k) => draw(ctx, k, depth + 1)).filter((x) => x !== null);
	switch (c.component) {
		case "Column": return <div key={c.id} className="sf-col">{kids()}</div>;
		case "Row": return <div key={c.id} className="sf-row">{kids()}</div>;
		case "Text": {
			const text = typeof c.text === "string" ? c.text : "";
			const first = !ctx.titleId;
			if (first) ctx.titleId = "sf-" + ctx.view.id + "-q";
			return (
				<div key={c.id} className={"sf-text" + (c.variant === "caption" ? " sf-caption" : "")} id={first ? ctx.titleId : undefined}>
					{URLISH.test(text) ? <p>{text}</p> : <Markdown text={text} />}
				</div>
			);
		}
		case "Button": return <Button key={c.id} ctx={ctx} c={c} />;
		case "TextField":
		case "DateTimeInput": return <Field key={c.id} ctx={ctx} c={c} />;
		case "ChoicePicker": return <Picker key={c.id} ctx={ctx} c={c} />;
		default: return null;
	}
}

const eventOf = (c: Component) => (c.action && c.action.event && typeof c.action.event.name === "string" ? c.action.event.name : "");

function Button({ ctx, c }: { ctx: Ctx; c: Component }) {
	const { view, draft, off } = ctx;
	const label = textOf(ctx.model, c.child);
	const action = answered(view) ? view.actions![0] : null;
	const picked = !!action && action.component === c.id;
	return (
		<button
			type="button"
			id={"sf-" + view.id + "-" + c.id}
			className={(c.variant === "primary" ? "sf-go" : "btn sf-btn") + (picked ? " sf-picked" : "")}
			disabled={off || draft.busy}
			aria-pressed={action ? (picked ? "true" : "false") : undefined}
			onClick={() => press(view, c.id, eventOf(c), label)}
		>
			{picked ? <span aria-hidden="true">✓ </span> : null}
			{label}
		</button>
	);
}

function Label({ text, required, as: Tag, htmlFor }: { text: string; required: boolean; as: "label" | "legend"; htmlFor?: string }) {
	return <Tag className="sf-label" htmlFor={Tag === "label" ? htmlFor : undefined}>{text}{required ? <span className="sf-req" aria-hidden="true">required</span> : null}</Tag>;
}

function Field({ ctx, c }: { ctx: Ctx; c: Component }) {
	const { view, draft, off } = ctx;
	const i = inputOf(c);
	const iid = "sf-" + view.id + "-" + c.id;
	const action = answered(view) ? view.actions![0] : null;
	const value = action ? (action.values && typeof action.values[c.id] === "string" ? (action.values[c.id] as string) : "") : ((draft.values[c.id] as string | undefined) ?? "");
	const err = draft.errors[c.id];
	return (
		<div className="sf-field">
			<Label text={i.label} required={i.required} as="label" htmlFor={iid} />
			<input
				id={iid}
				className="sf-in"
				type={i.type === "date" ? "date" : "text"}
				inputMode={i.type === "number" ? "decimal" : undefined}
				autoComplete="off"
				data-key={"sf:" + view.id + ":" + c.id}
				value={value}
				disabled={off || draft.busy}
				aria-required={i.required ? "true" : undefined}
				aria-invalid={err ? "true" : undefined}
				aria-describedby={err ? iid + "-err" : undefined}
				onChange={(e) => { setValue(view, c.id, e.target.value); ctx.bump(); }}
				// Enter sends the form as its button does (not a <form>: the CSP refuses form posts); an input method's Enter only commits what is being composed.
				onKeyDown={(e) => {
					if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
					const go = [...ctx.model.byId.values()].find((b) => b.component === "Button" && eventOf(b) === "submit");
					if (!go) return;
					e.preventDefault();
					press(view, go.id, "submit", textOf(ctx.model, go.child));
				}}
			/>
			{err ? <div className="sf-err" id={iid + "-err"}>{err}</div> : null}
		</div>
	);
}

function Picker({ ctx, c }: { ctx: Ctx; c: Component }) {
	const { view, draft, off } = ctx;
	const i = inputOf(c);
	const base = "sf-" + view.id + "-" + c.id;
	const action = answered(view) ? view.actions![0] : null;
	const chosen = action ? (action.values && Array.isArray(action.values[c.id]) ? (action.values[c.id] as string[]) : []) : ((draft.values[c.id] as string[] | undefined) || []);
	const err = draft.errors[c.id];
	return (
		<fieldset className="sf-set" aria-required={i.required ? "true" : undefined} aria-invalid={err ? "true" : undefined} aria-describedby={err ? base + "-err" : undefined}>
			<Label text={i.label} required={i.required} as="legend" />
			<div className="sf-opts">
				{i.options.map((o, n) => (
					<label key={o.value} className="sf-opt">
						<input
							type="radio"
							id={base + "-" + n}
							name={base}
							value={o.value}
							checked={chosen.includes(o.value)}
							disabled={off || draft.busy}
							aria-describedby={err ? base + "-err" : undefined}
							onChange={() => { setValue(view, c.id, [o.value]); ctx.bump(); }}
						/>
						<span>{o.label}</span>
					</label>
				))}
			</div>
			{err ? <div className="sf-err" id={base + "-err"}>{err}</div> : null}
		</fieldset>
	);
}

/** The status line: a held press with its Undo, the answer, what went wrong, or why it no longer takes one. */
function Status({ view, d }: { view: SurfaceView; d: Draft }) {
	let text: ReactNode = "";
	let cls = "";
	if (d.hold) {
		const hold = d.hold;
		text = <>{"Sending " + hold.label + " · "}<button type="button" className="sf-undo" onClick={() => undo(view, hold.component)}>Undo</button></>;
	} else if (view.state === "answered") {
		text = <>You answered · <Time at={view.actions![0].at} />. Reply in your own words to change it.</>;
		cls = "ok";
	} else if (d.note) {
		text = d.note;
		cls = d.busy ? "" : "err";
	} else if (view.state === "expired") text = "This expired on " + new Date(view.expires).toLocaleDateString([], { month: "short", day: "numeric" }) + ". Reply in your own words.";
	else if (view.state === "closed") text = "This is closed: the conversation moved on. Reply in your own words.";
	else if (view.state === "gone") text = who(view.persona) + " is gone.";
	return <div className={"sf-status " + cls} id={statusId(view)} tabIndex={-1}>{text}</div>;
}

/** What the owner should know about where it came from: a warning for a run that read outside text, a neutral note for one that worked on someone else's message. */
function marks(view: SurfaceView): ReactNode[] {
	const o = view.origin || {};
	const out: ReactNode[] = [];
	if (o.browsed) out.push(<div key="w" className="sf-mark">Made in a run that read the web</div>);
	else if (o.tainted) out.push(<div key="w" className="sf-mark">Made after reading text from outside</div>);
	if (o.by) out.push(<div key="by" className="sf-note">Made while working on {o.by === "bots" ? "a message from bots" : who(o.by) + "’s message"}</div>);
	return out;
}

/** The surface of a message. Draw it only when drawable() says so; the caller shows the message's own text otherwise. */
export function Surface({ view, persona, created, children }: { view: SurfaceView; persona: string; created: string; children?: ReactNode }) {
	const [, bump] = useReducer((n: number) => n + 1, 0);
	const model = modelOf(view)!;
	const d = draftOf(view);
	const open = view.state === "open";
	const ctx: Ctx = { view, model, draft: d, off: !open, nodes: 0, titleId: "", bump };
	const tree = draw(ctx, "root", 1);
	const m = marks(view);
	const by = "sf-" + view.id + "-by";
	return (
		<div className={"sf-wrap" + (open ? "" : " done")} style={{ "--h": String(hue(persona)) } as CSSProperties} role="group" aria-labelledby={ctx.titleId || undefined} aria-describedby={m.length ? by : undefined}>
			{/* The chat's own header says who asks, so the attribution line is only there to carry a mark, and the time goes with it. */}
			{m.length ? <div className="sf-who" id={by}><div className="sf-by"><span className="sf-dot" aria-hidden="true" />{who(persona) + " made this · "}<Time at={created} /></div>{m}</div> : null}
			<div className={"sf" + (open ? "" : " done")}>
				{children}
				{tree}
				<Status view={view} d={d} />
			</div>
			{open ? <p className="sf-foot">{"Goes to " + who(persona) + " as a message. It can’t approve anything." + (view.kind === "form" ? " bots never asks for a password or key here." : "")}</p> : null}
		</div>
	);
}
