// The bots' figures: one blob per persona, and the swarm that is the house's mark. A persona's colour, shape, hair and lean follow
// from its id, so it always looks the same. Its face, its arms and its motion say its state: arms come out only when it has
// something to do or show (working, news, waiting on the owner). Body and hair are one solid colour. The swarm has three moods:
// needs you (the blob waves), busy (the swarm swirls) and quiet (it sleeps). Motion runs only where the state is live (`live`) and
// never when the reader asks for reduced motion (base.css, The figures).
import { useId, type CSSProperties } from "react";
import { hue, type BotState } from "../lib/index.ts";

type Shape = "round" | "squat" | "tall" | "box" | "pent" | "cloud" | "pear";
type Hair = "curl" | "spikes" | "sprout" | "swoop" | "bun" | "tips";
type Traits = { shape: Shape; lean: number; delay: number; hair: Hair };

/** A persona's look, from its id: the same id always draws the same figure. */
export function traits(id: string): Traits {
	let x = 2166136261 >>> 0;
	for (const c of id) { x ^= c.codePointAt(0)!; x = Math.imul(x, 16777619) >>> 0; }
	const pick = (n: number) => { const v = x % n; x = Math.imul(x ^ (x >>> 13), 0x5bd1e995) >>> 0; return v; };
	const shape = (["round", "squat", "tall", "box", "pent", "cloud", "pear"] as const)[pick(7)];
	const lean = [-7, 0, 0, 6][pick(4)];
	const delay = pick(40) / 10;
	return { shape, lean, delay, hair: (["curl", "spikes", "sprout", "swoop", "bun"] as const)[pick(5)] };
}

const BODY: Record<Shape, string> = {
	round: "M49 27 C71 26 86 42 86 64 C86 86 70 96 50 96 C28 96 14 86 14 66 C15 43 28 28 49 27 Z",
	squat: "M50 38 C76 37 92 52 92 70 C92 89 74 96 50 96 C25 96 8 89 9 71 C10 52 25 39 50 38 Z",
	tall: "M50 20 C68 19 81 38 81 62 C81 87 67 96 50 96 C32 96 19 87 19 63 C19 38 32 21 50 20 Z",
	box: "M30 30 H70 Q84 30 84 44 V82 Q84 96 70 96 H30 Q16 96 16 82 V44 Q16 30 30 30 Z",
	pent: "M44 27 Q50 22 56 27 L81 46 Q87 51 85 58 L77 89 Q75 96 68 96 L32 96 Q25 96 23 89 L15 58 Q13 51 19 46 Z",
	cloud: "M24 96 C12 96 8 84 12 76 C6 68 10 54 22 54 C22 40 36 32 46 38 C52 28 70 28 74 42 C86 42 94 54 88 66 C96 74 92 96 76 96 Z",
	pear: "M50 24 C60 24 64 34 64 44 C64 52 70 56 76 62 C86 72 86 96 50 96 C14 96 14 72 24 62 C30 56 36 52 36 44 C36 34 40 24 50 24 Z",
};
// A tuft of hair grows out of the top of the body, in the body's own colour, so it reads as part of the shape. Drawn from (0, 0)
// at the top of the head, sunk a little into the body.
const HAIR: Record<Hair, string> = {
	curl: "M-6 4 C-7 -5 -3 -13 5 -16 C10 -17.5 13.5 -13 10 -10.5 C6 -8 3.5 -4 5 4 Z",
	spikes: "M-10 5 C-9.5 -1 -8.5 -5 -8 -9 C-6 -6 -4.5 -4 -3 -2 C-2 -7 -1 -11 0 -15 C1.5 -11 2.5 -7 3 -2 C4.5 -4 6 -6 8 -9 C8.5 -5 9.5 -1 10 5 Z",
	sprout: "M-3 4 C-3 0 -2 -4 -1.2 -7 C-5 -7 -11 -9.5 -12.5 -15 C-6.5 -16 -2 -12.5 -0.4 -8.6 C1 -13.5 6 -17.5 12.5 -16 C11 -10.5 5 -7.5 1 -7.4 C2 -4 3 0 3 4 Z",
	swoop: "M-9 4 C-10.5 -5 -4 -13 7 -14.5 C11.5 -15 14.5 -13 13.5 -10.5 C6.5 -10.5 2.5 -6.5 2.5 4 Z",
	// The house's mark wears a low tuft of three tips, tilted.
	tips: "M-7 3 C-6.6 -1 -6.2 -3 -5.6 -5.6 C-4.5 -3.6 -3.5 -2.6 -2.5 -1.6 C-2 -4.6 -1.2 -7 -0.2 -9 C0.8 -6.6 1.4 -4.1 1.6 -1.6 C2.8 -2.9 4 -4.1 5.6 -5.3 C6 -2.1 6.5 0 7 3 Z",
	bun: "M-4.2 4 C-4.2 0 -6.6 -2.2 -6.6 -6.4 A6.6 6.6 0 1 1 6.6 -6.4 C6.6 -2.2 4.2 0 4.2 4 Z",
};
const TOP: Record<Shape, number> = { round: 28, squat: 39, tall: 21, box: 30, pent: 24, cloud: 34, pear: 24 };
const FACE: Record<Shape, number> = { round: 0, squat: 5, tall: -3, box: 0, pent: 2, cloud: 6, pear: 7 };
// Where the arms join the body: the left shoulder's x and y (the right one mirrors it).
const SHOULDER: Record<Shape, [number, number]> = { round: [17, 72], squat: [12, 76], tall: [21, 70], box: [16, 72], pent: [17, 70], cloud: [11, 76], pear: [18, 76] };

type Pose = "rest" | "up" | "raise" | "work" | "limp";
// A right arm as offsets from its shoulder: the curve's control point, then the hand. A left arm mirrors it.
const POSE: Record<Pose, [number, number, number, number]> = {
	rest: [5, 6, 3, 14],
	up: [10, -2, 12, -15],
	raise: [10, -8, 6, -26],
	work: [9, 4, 13, -3],
	limp: [3, 10, 0, 17],
};
// Arms only when there is something to do or show; a resting, paused or broken bot keeps them in.
const ARMS: Partial<Record<BotState, [Pose, Pose]>> = { working: ["work", "work"], unread: ["up", "up"], waiting: ["rest", "raise"] };
function arm(side: "l" | "r", pose: Pose, shape: Shape) {
	const [lx, y] = SHOULDER[shape];
	const sx = side === "l" ? lx : 100 - lx;
	const m = side === "l" ? -1 : 1;
	const [cx, cy, ex, ey] = POSE[pose];
	return { d: `M${sx} ${y} Q${sx + m * cx} ${y + cy} ${sx + m * ex} ${y + ey}`, hand: [sx + m * ex, y + ey] as const };
}

function Eyes({ state }: { state: BotState }) {
	switch (state) {
		case "unread":
			return <g className="eyes arcs"><path d="M34 63 Q39 55 44 63" /><path d="M56 63 Q61 55 66 63" /></g>;
		case "idle":
			return <g className="eyes arcs soft"><path d="M35 62 Q39 65 43 62" /><path d="M57 62 Q61 65 65 62" /></g>;
		case "asleep":
			return <g className="eyes arcs"><path d="M34 61 Q39 66 44 61" /><path d="M56 61 Q61 66 66 61" /></g>;
		case "failed":
			return <g className="eyes arcs"><path d="M35 56 L43 64 M43 56 L35 64" /><path d="M57 56 L65 64 M65 56 L57 64" /></g>;
		case "waiting":
			return <g className="eyes"><circle cx="39" cy="60" r="6.2" /><circle cx="61" cy="60" r="6.2" /><circle className="pupil" cx="39.5" cy="58.5" r="2.8" /><circle className="pupil" cx="61.5" cy="58.5" r="2.8" /></g>;
		case "working":
			// Focused: eyes lowered to the work, lids half down.
			return <g className="eyes focus"><path d="M35 63 Q39 60 43 63 Q39 67 35 63 Z" /><path d="M57 63 Q61 60 65 63 Q61 67 57 63 Z" /></g>;
		default:
			return <g className="eyes"><g className="look"><ellipse cx="39" cy="60" rx="3.6" ry="5" /><ellipse cx="61" cy="60" rx="3.6" ry="5" /></g></g>;
	}
}

function Mouth({ state }: { state: BotState }) {
	if (state === "unread") return <path className="mouth fill" d="M43 72 Q50 85 57 72 Z" />;
	if (state === "waiting") return <ellipse className="mouth fill" cx="50" cy="76" rx="2.6" ry="3.2" />;
	if (state === "failed") return <path className="mouth line" d="M44 77 Q50 74 56 77" />;
	if (state === "asleep") return null;
	// Concentrating: a small set mouth with the tip of the tongue out at one corner.
	if (state === "working") return <g className="mouth"><ellipse className="tongue" cx="55" cy="76.6" rx="2.4" ry="2" /><path className="mouth line" d="M46 75.5 Q50 74.5 55 75.5" /></g>;
	return <path className="mouth line" d="M46 73 Q50 76 54 73" />;
}

/** One persona's figure. `live` lets it move (where its state is current); `size` matches the avatar sizes; `label` names it for a screen reader where it stands alone. */
export function Bot({ id, state = "idle", live, size, label }: { id: string; state?: BotState; live?: boolean; size?: "sm" | "lg"; label?: string }) {
	const t = traits(id);
	const g = useId();
	const top = TOP[t.shape];
	const poses = ARMS[state];
	const al = poses ? arm("l", poses[0], t.shape) : null;
	const ar = poses ? arm("r", poses[1], t.shape) : null;
	const working = state === "working";
	const cls = ["bot", "s-" + state, live ? "live" : "", size || ""].filter(Boolean).join(" ");
	const style = { "--h": String(hue(id)), "--lean": t.lean + "deg", "--d": "-" + t.delay + "s" } as CSSProperties;
	const fig = (
		<g className="fig">
			<g transform={`translate(50 ${top + 2})`}><g className="hair"><path d={HAIR[t.hair]} className="skin" /></g></g>
			{poses && al && ar ? (
				<g className="arms" key={state}>
					<path className={"arm l p-" + poses[0]} d={al.d} />
					<g className={"arm-r p-" + poses[1]}>
						<path className="arm r" d={ar.d} />
						{poses[1] === "raise" ? <circle className="hand" cx={ar.hand[0]} cy={ar.hand[1]} r="4.6" /> : null}
						{working ? (
							// One tool per side of the project: a hammer, a screwdriver, a wrench. Only the one for the current side shows.
							<g transform={`translate(${ar.hand[0]} ${ar.hand[1]}) scale(1.5)`}>
								<g className="tool hammer"><g className="act"><path className="handle" d="M0 0 L0 -12" /><rect className="metal" x="-5" y="-16" width="10" height="5" rx="1.4" /></g></g>
								<g className="tool driver"><g className="act"><rect className="grip" x="-2.6" y="-2" width="5.2" height="7" rx="1.6" /><path className="shaft" d="M0 5 L0 14" /></g></g>
								<g className="tool wrench"><g className="act"><path className="shaft" d="M0 0 L11 -1" /><path className="jaw" d="M11.5 -5 a4 4 0 1 1 0 7" /></g></g>
							</g>
						) : null}
					</g>
				</g>
			) : null}
			<path className="body skin" d={BODY[t.shape]} />
			<g className="face" transform={`translate(0 ${FACE[t.shape]})`}>
				<Eyes state={state} />
				{state === "failed" ? null : <g className="cheeks"><ellipse cx="31" cy="70" rx="4.4" ry="2.4" /><ellipse cx="69" cy="70" rx="4.4" ry="2.4" /></g>}
				<Mouth state={state} />
			</g>
		</g>
	);
	return (
		<span className={cls} style={style} role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : "true"}>
			<svg viewBox="-4 -12 108 112" focusable="false">
				<defs>
					{working ? <radialGradient id={g + "w"} cx="0.38" cy="0.32" r="0.75"><stop offset="0" className="work-hi" /><stop offset="1" className="work-lo" /></radialGradient> : null}
				</defs>
				{working ? (
					// Working: the bot, smaller, zips around the work (a glowing, pulsing blob) and works it from each side in turn. The work
					// reacts: it squishes when hammered, throws out spikes when screwed and twists when wrenched.
					<>
						<g className="project">
							<circle className="halo" cx="50" cy="83" r="13" />
							<g className="orb"><path d="M50 70 C58 70 63.5 75.5 63.5 83 C63.5 90.5 58 96 50 96 C42 96 36.5 90.5 36.5 83 C36.5 75.5 42 70 50 70 Z" fill={`url(#${g}w)`} /><ellipse className="shine" cx="45" cy="77.5" rx="3.6" ry="2.2" /></g>
							<g className="spikes"><g className="pop"><path d="M50 66 L50 61 M43 67.5 L40.5 63.5 M57 67.5 L59.5 63.5 M38 72 L34 69.5 M62 72 L66 69.5" /></g></g>
						</g>
						<g className="worker"><g transform="translate(-50 -96)">{fig}</g></g>
					</>
				) : (
					<>
						<ellipse className="shadow" cx="50" cy="97" rx="30" ry="3" />
						{fig}
					</>
				)}
				{state === "asleep" ? <text className="zz" x="80" y={top - 4}>z</text> : null}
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
