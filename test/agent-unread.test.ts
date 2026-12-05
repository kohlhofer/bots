// An agent's thread is not the owner's unread (src/unread.ts): a persona's answers in the thread of a request an agent passed on over MCP are
// marked `agent_thread` and not counted, a hand-off to another persona keeps the thread so the answer that comes of it is the agent's too, and
// once the owner writes in the thread the persona's answers there count again. A notice about the persona still counts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { parse, render } from "../src/house.ts";
import { agentThread, unreadCounts } from "../src/unread.ts";
import { delivered, makeHouse, message, openRuntime, persona, personaOfRequest, until } from "./helpers.ts";

type Ctx = Parameters<FauxResponseFactory>[0];
const lastText = (ctx: Ctx) => {
	const m = ctx.messages.at(-1);
	if (!m || m.role !== "user") return undefined;
	return typeof m.content === "string" ? m.content : m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
};

test("agent_thread is kept on a message, and dropped when it is not an agent's name", () => {
	const meta = { id: "m1", from: "chief", to: "alex", thread: "t1", hop: 1, created: "x", kind: "message", agent_thread: "Claude Code" };
	assert.equal(parse(render(meta, "hi"), "m1", "alex").meta.agent_thread, "Claude Code");
	assert.equal(parse(render({ ...meta, agent_thread: "<b>" }, "hi"), "m1", "alex").meta.agent_thread, undefined);
});

test("a persona's answer in an agent's thread is not unread until the owner writes in it; a hand-off keeps the thread; a notice still counts", async () => {
	const house = makeHouse({ chief: persona("Chief."), helper: persona("Helper.") });
	const owner = house.owner.id;
	const step = (async (ctx: Ctx) => {
		const input = lastText(ctx);
		if (input === undefined) return fauxAssistantMessage([fauxText("ok")]);
		const who = personaOfRequest(ctx);
		if (who === "helper") return fauxAssistantMessage([fauxToolCall("bots_send", { to: "chief", text: "Four." })], { stopReason: "toolUse" });
		if (input.includes("Ask helper")) return fauxAssistantMessage([fauxToolCall("bots_send", { to: "helper", text: "What is two plus two?" })], { stopReason: "toolUse" });
		return fauxAssistantMessage([fauxToolCall("bots_send", { to: owner, text: input.includes("Four.") ? "Helper says four." : "It is four." })], { stopReason: "toolUse" });
	}) as FauxResponseFactory;
	const { rt } = await openRuntime(house, Array.from({ length: 24 }, () => step));
	rt.start();
	const toOwner = () => delivered(house, owner).filter((m) => m.meta.from === "chief");
	try {
		// The agent asks; chief answers it in the request's thread.
		const asked = rt.voiceAsk("chief", "what is two plus two?", { session: "s1", agent: "Claude Code" });
		assert.ok(asked.ok);
		await until(() => toOwner().length === 1, 15_000, "the answer");
		const [answer] = toOwner();
		assert.equal(answer.meta.thread, asked.thread);
		assert.equal(answer.meta.agent_thread, "Claude Code");
		assert.deepEqual(unreadCounts(house, ["chief"]), { chief: 0 }, "the agent's answer is not unread");

		// A follow-up that chief hands to helper: helper's answer comes back in the request's thread, and chief's answer to it is the agent's too.
		const follow = rt.voiceAsk("chief", "Ask helper what two plus two is.", { session: "s1", agent: "Claude Code", thread: asked.thread });
		assert.ok(follow.ok);
		await until(() => toOwner().length === 2, 20_000, "the answer after the hand-off");
		const toHelper = delivered(house, "helper").find((m) => m.meta.from === "chief");
		assert.equal(toHelper?.meta.thread, asked.thread, "the hand-off is asked in the request's thread");
		const after = toOwner().find((m) => m.body.includes("Helper says"));
		assert.equal(after?.meta.thread, asked.thread);
		assert.equal(after?.meta.agent_thread, "Claude Code");
		assert.deepEqual(unreadCounts(house, ["chief"]), { chief: 0 });

		// The owner writes in the thread: from then on chief's answers there are his.
		assert.equal(agentThread(house, "chief", asked.thread), "Claude Code");
		message(house, "chief", "And three plus three?", owner, { thread: asked.thread });
		assert.equal(agentThread(house, "chief", asked.thread), undefined, "he joined the thread");
		await until(() => toOwner().length === 3, 15_000, "the answer to the owner");
		const mine = toOwner().find((m) => m.body.includes("It is four.") && !m.meta.agent_thread);
		assert.ok(mine, "his answer is not marked");
		assert.deepEqual(unreadCounts(house, ["chief"]), { chief: 1 });

		// A notice about the persona, to the owner, counts as ever.
		house.notice(owner, "A run of chief failed.", "run-failed-x", "chief");
		assert.deepEqual(unreadCounts(house, ["chief"]), { chief: 2 });
	} finally {
		await rt.close();
	}
});

test("a persona-to-persona exchange writes nothing to the owner's inbox", async () => {
	const house = makeHouse({ chief: persona("Chief."), helper: persona("Helper.") });
	const step = (async (ctx: Ctx) => {
		const input = lastText(ctx);
		if (input === undefined) return fauxAssistantMessage([fauxText("ok")]);
		if (personaOfRequest(ctx) === "chief" && !input.includes("Noted.")) return fauxAssistantMessage([fauxToolCall("bots_send", { to: "helper", text: "Please note this." })], { stopReason: "toolUse" });
		if (personaOfRequest(ctx) === "helper") return fauxAssistantMessage([fauxToolCall("bots_send", { to: "chief", text: "Noted." })], { stopReason: "toolUse" });
		return fauxAssistantMessage([fauxText("done")]);
	}) as FauxResponseFactory;
	message(house, "chief", "Tell helper something.", "helper");
	const { rt } = await openRuntime(house, Array.from({ length: 12 }, () => step));
	rt.start();
	try {
		await until(() => delivered(house, "chief").some((m) => m.body.includes("Noted.")), 15_000, "helper's answer");
		await until(() => rt.active.size === 0 && house.scan("chief").messages.length === 0, 15_000, "the runs to end");
		assert.deepEqual(delivered(house, house.owner.id), [], "nothing for the owner");
		assert.deepEqual(unreadCounts(house, ["chief", "helper"]), { chief: 0, helper: 0 });
	} finally {
		await rt.close();
	}
});
