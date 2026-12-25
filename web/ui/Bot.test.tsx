// The figures: a persona's look follows from its id, its face from its state in the order that matters most, and the avatar
// draws a figure for a persona, a letter for the owner and a worker, and the swarm for bots itself.
import { render } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import { persona, shellPage } from "../test/page.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

describe("the figures", () => {
	test("the same id always draws the same figure, and different ids draw different ones", async () => {
		await shellPage();
		const { traits } = await import("./Bot.tsx");
		expect(traits("ops")).toEqual(traits("ops"));
		const looks = new Set(["chief", "ops", "scout", "digest", "kb", "builder", "admin", "moon"].map((id) => JSON.stringify(traits(id))));
		expect(looks.size, "eight bots do not all look alike").toBeGreaterThan(4);
		const shapes = new Set(Array.from({ length: 200 }, (_, i) => traits("bot" + i).shape));
		expect([...shapes].sort(), "every body shape turns up").toEqual(["box", "cloud", "ghost", "peak", "pear", "pent", "round", "squat", "tall"]);
	});

	test("the face says the most pressing state: broken, then waiting on the owner, working, news, paused, idle", async () => {
		const s = await shellPage();
		const { faceOf } = await import("../lib/index.ts");
		const p: Any = persona({ id: "ops", running: true, unread: 2, paused: "2026-12-05T08:00:00Z" });
		expect(faceOf(p)).toBe("working");
		expect(faceOf({ ...p, running: false })).toBe("unread");
		expect(faceOf({ ...p, running: false, unread: 0 })).toBe("asleep");
		expect(faceOf({ ...p, running: false, unread: 0, paused: null })).toBe("idle");
		expect(faceOf({ ...p, running: false, unread: 0, paused: null, owner_paused: "2026-12-04T09:00:00Z" }), "paused by the owner, it sleeps too").toBe("asleep");
		s.S.housePaused = "2026-12-04T09:00:00Z";
		expect(faceOf({ ...p, running: false, unread: 0, paused: null }), "and while the whole house is paused").toBe("asleep");
		s.S.housePaused = null;
		s.S.approvals = [{ id: "a1", kind: "script", persona: "ops", name: "job.sh", new: true, content: "echo hi\n", jobs_using: [], mentioned_by: [], origin: { from: "bots", hop: 0, quote: "q" }, asked_at: "2026-12-04T10:00:00Z" }];
		expect(faceOf(p), "a card waiting on the owner beats working").toBe("waiting");
		s.S.approvals = [{ id: "a2", kind: "browser", persona: "ops", state: "sent", asked_at: "2026-12-04T10:00:00Z" }];
		expect(faceOf(p), "a browser card already sent waits on the persona, not the owner").toBe("working");
		s.S.errors = { ops: "bad key" };
		expect(faceOf({ ...p, bots: undefined }), "a persona.md that did not load beats everything").toBe("failed");
	});

	test("the swarm's mood: a card or news beats a run, a run beats quiet, and busy is kept while the blob waves", async () => {
		const s = await shellPage();
		const { houseMood } = await import("../lib/index.ts");
		s.S.personas = [persona({ id: "ops" }), persona({ id: "chief" })];
		s.S.approvals = [];
		expect(houseMood()).toEqual({ mood: "quiet", busy: false });
		s.S.personas = [persona({ id: "ops", running: true }), persona({ id: "chief" })];
		expect(houseMood()).toEqual({ mood: "busy", busy: true });
		s.S.personas = [persona({ id: "ops", running: true }), persona({ id: "chief", unread: 1 })];
		expect(houseMood(), "news beats a run, and the swarm keeps swirling").toEqual({ mood: "needs", busy: true });
		s.S.personas = [persona({ id: "ops" })];
		s.S.approvals = [{ id: "a1", kind: "script", persona: "ops", name: "job.sh", new: true, content: "echo hi\n", jobs_using: [], mentioned_by: [], origin: { from: "bots", hop: 0, quote: "q" }, asked_at: "2026-12-04T10:00:00Z" }];
		expect(houseMood()).toEqual({ mood: "needs", busy: false });
	});

	test("every state is drawn its own way, for a pair of eyes, glasses and one big eye", async () => {
		await shellPage();
		const { Bot, traits } = await import("./Bot.tsx");
		const states = ["awake", "idle", "unread", "waiting", "working", "asleep", "failed"] as const;
		for (const eyes of ["pair", "glasses", "one"]) {
			const id = Array.from({ length: 200 }, (_, i) => "bot" + i).find((x) => traits(x).eyes === eyes)!;
			const drawn = states.map((state) => render(<Bot id={id} state={state} />).container.querySelector("svg")!);
			expect(new Set(drawn.map((x) => x.querySelector(".eyes")!.innerHTML)).size, eyes + ": the eyes alone tell the states apart").toBe(states.length);
			expect(states.filter((_, i) => drawn[i].querySelector(".call")), "only a bot waiting on the owner calls").toEqual(["waiting"]);
			expect(states.filter((_, i) => drawn[i].querySelector(".hammer")), "only a working bot has its hammer").toEqual(["working"]);
			expect(drawn.some((x) => /NaN|undefined/.test(x.innerHTML))).toBe(false);
		}
	});

	test("the avatar: a persona's figure moves only when live; the owner is a letter and bots is the swarm", async () => {
		const s = await shellPage();
		s.S.personas = [persona()];
		const { Avatar } = await import("../shell/Avatar.tsx");
		const { container } = render(<div><Avatar id="ops" /><Avatar id="ops" state="unread" live /><Avatar id={s.S.owner.id} /><Avatar id="bots" /></div>);
		const [still, live] = [...container.querySelectorAll(".bot")];
		expect(still.className, "beside something it said, a bot is awake, not resting").toContain("s-awake");
		expect(still.querySelectorAll(".eyes .pupil").length, "with its eyes open").toBeGreaterThan(0);
		expect(still.className, "a figure in a list of old items stays still").not.toContain("live");
		expect(live.className).toContain("s-unread");
		expect(live.className).toContain("live");
		expect(container.querySelector(".av.plain")!.textContent).toBe(s.S.owner.id.slice(0, 1));
		expect(container.querySelector(".av.house .swarm")).not.toBeNull();
	});
});
