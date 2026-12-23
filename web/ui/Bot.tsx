// The bots' figures: one blob per persona, and the swarm that is the house's mark. A persona's colour and its tone, shape, hair, eyes
// and lean follow from its id, so it always looks the same. They are drawn to be told apart at 28 to 48 px: the body fills its box,
// the eyes are large, and nothing is thinner than about two pixels at the smallest size. Its face, its arms and its motion say its state: arms
// come out only when it has something to do or show (working, news, waiting on the owner). Body and hair are one solid colour. The
// swarm has three moods: needs you (the blob waves), busy (the swarm swirls) and quiet (it sleeps). Motion runs only where the state
// is live (`live`) and never when the reader asks for reduced motion (base.css, The figures).
import { type CSSProperties } from "react";
import { hue, type BotState } from "../lib/index.ts";

const SHAPES = ["round", "squat", "tall", "box", "pent", "cloud", "pear", "ghost", "peak"] as const;
const HAIRS = ["curl", "spikes", "sprout", "swoop", "bun", "ears", "feelers"] as const;
// Most have a pair of eyes; some wear glasses and some have one big eye.
const EYES = ["pair", "pair", "pair", "glasses", "one"] as const;
const TONES = ["deep", "mid", "light"] as const;
type Shape = (typeof SHAPES)[number];
type Hair = (typeof HAIRS)[number];
type Traits = { shape: Shape; hair: Hair; eyes: (typeof EYES)[number]; tone: (typeof TONES)[number]; lean: number; delay: number };

/** A persona's look, from its id: the same id always draws the same figure. */
export function traits(id: string): Traits {
	let x = 2166136261 >>> 0;
	for (const c of id) { x ^= c.codePointAt(0)!; x = Math.imul(x, 16777619) >>> 0; }
	// Mixed before every pick, so ids a letter apart, and one trait and the next, do not go together.
	const pick = (n: number) => { x = (x + 0x9e3779b9) >>> 0; let v = x; v = Math.imul(v ^ (v >>> 16), 0x85ebca6b) >>> 0; v = Math.imul(v ^ (v >>> 13), 0xc2b2ae35) >>> 0; return ((v ^ (v >>> 16)) >>> 0) % n; };
	return { shape: SHAPES[pick(SHAPES.length)], hair: HAIRS[pick(HAIRS.length)], eyes: EYES[pick(EYES.length)], tone: TONES[pick(TONES.length)], lean: [-5, 0, 0, 5][pick(4)], delay: pick(40) / 10 };
}

// Each body stands on y 97 in a box of 100 and fills it, with room above for the hair.
const BODY: Record<Shape, string> = {
	round: "M50 19 C73 19 89 35 89 58 C89 82 73 97 50 97 C27 97 11 82 11 58 C11 35 27 19 50 19 Z",
	squat: "M50 34 C78 34 97 47 97 68 C97 88 80 97 50 97 C20 97 3 88 3 68 C3 47 22 34 50 34 Z",
	tall: "M50 14 C70 14 81 29 81 54 C81 83 70 97 50 97 C30 97 19 83 19 54 C19 29 30 14 50 14 Z",
	box: "M28 22 H72 Q88 22 88 38 V81 Q88 97 72 97 H28 Q12 97 12 81 V38 Q12 22 28 22 Z",
	pent: "M42 18 Q50 11 58 18 L87 41 Q94 47 91 56 L82 88 Q79 97 70 97 H30 Q21 97 18 88 L9 56 Q6 47 13 41 Z",
	cloud: "M24 97 C8 97 2 82 8 71 C0 58 8 42 22 42 C23 25 42 17 54 25 C66 16 82 24 82 40 C97 43 102 60 93 71 C100 84 92 97 76 97 Z",
	pear: "M50 14 C66 14 72 25 73 38 C74 48 92 56 92 76 C92 92 78 97 50 97 C22 97 8 92 8 76 C8 56 26 48 27 38 C28 25 34 14 50 14 Z",
	ghost: "M50 14 C74 14 87 32 87 55 V90 Q87 98 79 95 Q71 91 64 95 Q57 99.5 50 95 Q43 99.5 36 95 Q29 91 21 95 Q13 98 13 90 V55 C13 32 26 14 50 14 Z",
	peak: "M41 19 Q50 6 59 19 L94 82 Q99 97 84 97 H16 Q1 97 6 82 Z",
};
// The hair grows out of the top of the body, in the body's own colour, so it reads as part of the shape. Drawn from (0, 0) at the
// top of the head, sunk a little into the body. Ears and feelers come in pairs and are placed by EAR instead.
const HAIR: Record<Exclude<Hair, "ears" | "feelers"> | "tips", string> = {
	curl: "M-6 4 C-7 -5 -3 -13 5 -16 C10 -17.5 13.5 -13 10 -10.5 C6 -8 3.5 -4 5 4 Z",
	spikes: "M-13 5 C-12.5 -1 -12 -6 -11.5 -10 C-8.5 -7 -6.5 -5 -4.5 -3 C-3 -8 -1.5 -12 0 -16 C1.5 -12 3 -8 4.5 -3 C6.5 -5 8.5 -7 11.5 -10 C12 -6 12.5 -1 13 5 Z",
	sprout: "M-3 4 C-3 0 -2 -4 -1.2 -7 C-5 -7 -11 -9.5 -12.5 -15 C-6.5 -16 -2 -12.5 -0.4 -8.6 C1 -13.5 6 -17.5 12.5 -16 C11 -10.5 5 -7.5 1 -7.4 C2 -4 3 0 3 4 Z",
	swoop: "M-9 4 C-10.5 -5 -4 -13 7 -14.5 C11.5 -15 14.5 -13 13.5 -10.5 C6.5 -10.5 2.5 -6.5 2.5 4 Z",
	bun: "M-4.2 4 C-4.2 0 -7.6 -2.2 -7.6 -7 A7.6 7.6 0 1 1 7.6 -7 C7.6 -2.2 4.2 0 4.2 4 Z",
	// The house's mark wears a low tuft of three tips, tilted.
	tips: "M-7 3 C-6.6 -1 -6.2 -3 -5.6 -5.6 C-4.5 -3.6 -3.5 -2.6 -2.5 -1.6 C-2 -4.6 -1.2 -7 -0.2 -9 C0.8 -6.6 1.4 -4.1 1.6 -1.6 C2.8 -2.9 4 -4.1 5.6 -5.3 C6 -2.1 6.5 0 7 3 Z",
};
const TOP: Record<Shape, number> = { round: 19, squat: 34, tall: 14, box: 22, pent: 15, cloud: 23, pear: 14, ghost: 14, peak: 13 };
// Where an ear or a feeler stands: out from the middle, and its foot's y.
const EAR: Record<Shape, [number, number]> = { round: [23, 29], squat: [27, 41], tall: [18, 25], box: [25, 26], pent: [20, 31], cloud: [25, 32], pear: [14, 23], ghost: [21, 25], peak: [11, 27] };
// The eyes' height; the mouth hangs under them.
const FACE: Record<Shape, number> = { round: 54, squat: 61, tall: 49, box: 53, pent: 53, cloud: 57, pear: 61, ghost: 47, peak: 62 };
// Where the arms join the body: the left shoulder's x and y (the right one mirrors it).
const SHOULDER: Record<Shape, [number, number]> = { round: [14, 70], squat: [6, 74], tall: [21, 68], box: [14, 70], pent: [14, 68], cloud: [8, 74], pear: [12, 74], ghost: [15, 68], peak: [14, 74] };

type Pose = "rest" | "up" | "raise" | "work";
// A right arm as offsets from its shoulder: the curve's control point, then the hand. A left arm mirrors it.
const POSE: Record<Pose, [number, number, number, number]> = {
	rest: [7, 4, 5, 14],
	up: [11, -4, 12, -22],
	raise: [13, -14, 6, -44],
	work: [9, 2, 8, -10],
};
// Arms only when there is something to do or show; a resting, paused or broken bot keeps them in.
const ARMS: Partial<Record<BotState, [Pose, Pose]>> = { working: ["rest", "work"], unread: ["up", "up"], waiting: ["rest", "raise"] };
function arm(side: "l" | "r", pose: Pose, shape: Shape) {
	const [lx, y] = SHOULDER[shape];
	const sx = side === "l" ? lx : 100 - lx;
	const m = side === "l" ? -1 : 1;
	const [cx, cy, ex, ey] = POSE[pose];
	return { d: `M${sx} ${y} Q${sx + m * cx} ${y + cy} ${sx + m * ex} ${y + ey}`, hand: [sx + m * ex, y + ey] as const };
}

/** One eye at (x, y), `r` its radius: white with a dark pupil when open, dark strokes when shut, so it shows on a light body and a deep one. */
function Eye({ x, y, r, state }: { x: number; y: number; r: number; state: BotState }) {
	const line = (d: string) => <path className="line" d={d} />;
	const w = r * 0.86;
	switch (state) {
		case "unread": return line(`M${x - w} ${y + r * .4} Q${x} ${y - r * 1.2} ${x + w} ${y + r * .4}`);
		case "asleep": return line(`M${x - w} ${y} Q${x} ${y + r * 1.1} ${x + w} ${y}`);
		case "failed": return line(`M${x - r * .65} ${y - r * .65} L${x + r * .65} ${y + r * .65} M${x + r * .65} ${y - r * .65} L${x - r * .65} ${y + r * .65}`);
		case "waiting": return <><circle className="white" cx={x} cy={y} r={r * 1.18} /><circle className="pupil" cx={x} cy={y - r * .3} r={r * .56} /></>;
		case "idle":
		case "working": {
			// A lid in the body's darker tone: a little down at rest, lower and looking at the work while it works.
			const down = r * (state === "working" ? .12 : .58);
			const half = Math.sqrt(r * r - down * down);
			const [px, py] = state === "working" ? [r * .34, r * .36] : [0, r * .06];
			return <><circle className="white" cx={x} cy={y} r={r} /><circle className="pupil" cx={x + px} cy={y + py} r={r * .54} /><path className="lid" d={`M${x - half - .6} ${y - down} A${r + .6} ${r + .6} 0 0 1 ${x + half + .6} ${y - down} Z`} /></>;
		}
		default: return <><circle className="white" cx={x} cy={y} r={r} /><circle className="pupil" cx={x} cy={y + r * .05} r={r * .56} /><circle className="white" cx={x + r * .2} cy={y - r * .2} r={r * .18} /></>;
	}
}

function Face({ t, state }: { t: Traits; state: BotState }) {
	const one = t.eyes === "one";
	const y = FACE[t.shape] - (one ? 3 : 0);
	const dx = t.shape === "tall" ? 14 : 16.5;
	const at = one ? [{ x: 50, r: 16 }] : [{ x: 50 - dx, r: 11.5 }, { x: 50 + dx, r: 11.5 }];
	const m = y + (one ? 22 : 18);
	return (
		<g className="face">
			{t.eyes === "glasses" ? <g className="glasses">{at.map((e) => <circle key={e.x} cx={e.x} cy={y} r={dx - 2} />)}<path d={`M48 ${y - 1} H52`} /></g> : null}
			<g className="eyes">{at.map((e) => <Eye key={e.x} x={e.x} y={y} r={e.r} state={state} />)}</g>
			{state === "unread" ? <path className="mouth fill" d={`M38 ${m - 3} Q50 ${m + 18} 62 ${m - 3} Z`} />
				: state === "waiting" ? <ellipse className="mouth fill" cx="50" cy={m + 3} rx="5" ry="6" />
				: state === "failed" ? <path className="mouth line" d={`M41 ${m + 5} Q50 ${m - 3} 59 ${m + 5}`} />
				: state === "asleep" ? <ellipse className="mouth fill" cx="50" cy={m + 1} rx="3" ry="2.6" />
				: state === "working" ? <path className="mouth line" d={`M44 ${m + 1} H56`} />
				: <path className="mouth line" d={`M42 ${m - 1} Q50 ${m + 7} 58 ${m - 1}`} />}
		</g>
	);
}

function Top({ t }: { t: Traits }) {
	const [dx, y] = EAR[t.shape];
	if (t.hair === "ears") return <>{[-1, 1].map((s) => <path key={s} className="skin" d="M-11 8 L-3.5 -15 Q0 -21 3.5 -15 L11 8 Z" transform={`translate(${50 + s * dx} ${y}) rotate(${s * 16})`} />)}</>;
	if (t.hair === "feelers") return <>{[-1, 1].map((s) => <g key={s} transform={`translate(${50 + s * dx * .6} ${y - 4}) rotate(${s * 18})`}><path className="stalk" d="M0 6 V-14" /><circle className="skin" cx="0" cy="-17" r="6" /></g>)}</>;
	return <g transform={`translate(50 ${TOP[t.shape] + 3}) scale(1.45)`}><path d={HAIR[t.hair]} className="skin" /></g>;
}

/** One persona's figure. `live` lets it move (where its state is current); `size` matches the avatar sizes; `label` names it for a screen reader where it stands alone. */
export function Bot({ id, state = "idle", live, size, label }: { id: string; state?: BotState; live?: boolean; size?: "sm" | "lg"; label?: string }) {
	const t = traits(id);
	const poses = ARMS[state];
	const al = poses ? arm("l", poses[0], t.shape) : null;
	const ar = poses ? arm("r", poses[1], t.shape) : null;
	const working = state === "working";
	const cls = ["bot", "s-" + state, "t-" + t.tone, live ? "live" : "", size || ""].filter(Boolean).join(" ");
	const style = { "--h": String(hue(id)), "--lean": t.lean + "deg", "--d": "-" + t.delay + "s" } as CSSProperties;
	const fig = (
		<g className="fig">
			<g className="hair"><Top t={t} /></g>
			{al && ar && poses ? (
				<g className="arms" key={state}>
					<path className={"arm l p-" + poses[0]} d={al.d} />
					{working ? null : <g className={"arm-r p-" + poses[1]}><path className="arm r" d={ar.d} />{poses[1] === "raise" ? <circle className="hand" cx={ar.hand[0]} cy={ar.hand[1]} r="8" /> : null}</g>}
				</g>
			) : null}
			<path className="body skin" d={BODY[t.shape]} />
			<Face t={t} state={state} />
		</g>
	);
	return (
		<span className={cls} style={style} role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : "true"}>
			<svg viewBox="0 0 100 100" focusable="false">
				{working ? (
					// Working: the bot stays its own size and hammers a glowing blob of work in front of it, which squishes under each blow.
					<>
						<path className="arm" d="M68 70 Q88 72 98 60" />
						<g transform="translate(-4 13) scale(.86)">{fig}</g>
						<g className="orb"><path d="M78 68 C87 68 94 75 94 83 C94 92 87 98 78 98 C69 98 62 92 62 83 C62 75 69 68 78 68 Z" /><ellipse className="shine" cx="72" cy="76" rx="4" ry="2.6" /></g>
						<g className="hammer"><path className="handle" d="M100 60 L82 39" /><rect className="metal" x="-7" y="-12" width="14" height="24" rx="3" transform="translate(81 38) rotate(-41)" /><circle className="hand" cx="99" cy="59" r="6.5" /></g>
					</>
				) : fig}
				{state === "asleep" ? <text className="zz" x="80" y="24">z</text> : null}
				{state === "waiting" ? <g className="call"><circle cx="13" cy="17" r="14" /><path d="M13 9 V18 M13 24.6 V24.7" /></g> : null}
			</svg>
		</span>
	);
}

/** The house's mark. Needs you: some bot waits on you or has news, and the blob waves. Busy: some bot is working, and the swarm
 * swirls. Quiet: nothing runs, and it sleeps. Needs you wins over busy; the swarm keeps swirling while the blob waves. */
export function Swarm({ mood = "busy", busy, live, label = "Bots", className }: { mood?: "needs" | "busy" | "quiet"; busy?: boolean; live?: boolean; label?: string; className?: string }) {
	const quiet = mood === "quiet";
	return (
		<span className={"swarm m-" + mood + (mood === "needs" && busy ? " m-busy" : "") + (live ? " live" : "") + (className ? " " + className : "")} role={label ? "img" : undefined} aria-label={label || undefined} aria-hidden={label ? undefined : "true"}>
			<svg viewBox="13 13 76 76" focusable="false">
				<g className="main">
					{mood === "needs" ? <g className="wave"><path className="arm" d="M71 60 Q79 55 77 44" /><circle className="hand" cx="77" cy="43.4" r="2.6" /></g> : null}
					<g transform="translate(50.5 35) rotate(18) scale(.62)"><g className="hair"><path d={HAIR.tips} className="skin" /></g></g>
					<path className="body skin" d="M49.5 33 C64 32.6 73 42.5 73 56.5 C73 70 63 75.6 51 75.6 C37 75.6 28.6 70 28.8 57.2 C29 42.8 37 33.4 49.5 33 Z" />
					{quiet
						? <g className="eyes arcs"><path d="M41.8 54.6 Q44.8 57.6 47.8 54.6" /><path d="M55 54.2 Q58 57.2 61 54.2" /></g>
						: mood === "needs"
							? <g className="eyes"><circle cx="44.8" cy="54" r="3" /><circle cx="58" cy="53.6" r="3" /><circle className="pupil" cx="45" cy="53.4" r="1.4" /><circle className="pupil" cx="58.2" cy="53" r="1.4" /></g>
							: <g className="eyes arcs"><path d="M41.8 56 Q44.8 51 47.8 56" /><path d="M55 55.6 Q58 50.6 61 55.6" /></g>}
					{quiet ? <path className="mouth line" d="M49 63 Q51.4 64.6 53.8 63" /> : <path className="mouth fill" d="M46.6 61.6 Q51.4 70 56.2 61.6 Z" />}
				</g>
				<g className="orbit o1"><g className="buddy"><circle className="warm" cx="75.8" cy="31.8" r="5.4" /><circle className="eye" cx="74.3" cy="31.2" r=".8" /><circle className="eye" cx="77.3" cy="31.2" r=".8" /></g></g>
				<g className="orbit o2"><g className="buddy"><circle className="ink" cx="26.6" cy="36" r="4.2" /><circle className="eye" cx="25.5" cy="35.6" r=".7" /><circle className="eye" cx="27.7" cy="35.6" r=".7" /></g></g>
				<g className="orbit o3"><g className="buddy"><circle className="warm" cx="29" cy="77" r="3.2" /><circle className="eye" cx="28.1" cy="76.6" r=".6" /><circle className="eye" cx="29.9" cy="76.6" r=".6" /></g></g>
				<g className="orbit o4"><g className="buddy"><circle className="ink" cx="77.6" cy="73.6" r="2.6" /><circle className="eye" cx="76.9" cy="73.3" r=".5" /><circle className="eye" cx="78.3" cy="73.3" r=".5" /></g></g>
				<g className="orbit o5"><circle className="warm" cx="42" cy="23.6" r="1.6" /><circle className="grey" cx="56.6" cy="83.2" r="1.6" /></g>
				<g className="orbit o6"><circle className="ink" cx="63" cy="22.2" r="2.2" /><circle className="ink" cx="84.2" cy="56.6" r="2" /></g>
				<g className="orbit o7"><circle className="grey" cx="19.6" cy="61" r="2.6" /><circle className="warm" cx="20.4" cy="46.6" r="1.3" /></g>
				{quiet ? <text className="zz" x="70" y="36">z</text> : null}
			</svg>
		</span>
	);
}
