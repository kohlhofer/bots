// Pins the model-facing text a legacy house (owner Alex) renders: the owner becoming a setting must not move a byte of it
// until a prose commit changes it on purpose (and updates the hashes below in that commit).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import os from "node:os";
import { test } from "node:test";
import { aboutNote, aboutSection } from "../src/about.ts";
import { CHECKER_PROMPT } from "../src/browser-check.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import type { House, Message, UiMeta } from "../src/house.ts";
import { cap, type Owner } from "../src/owner.ts";
import { buildPrompt, compactFocus, continuePrompt, feedbackFrame, feedbackFrameNoSave, goalFrame, guide, houseSection, jobFrame, mcpResultFrame, restartNote, schedulesSection, steerPrompt, uiActionFrame, upkeepPrompt, workerSection } from "../src/prompt.ts";
import { actionBody } from "../src/surface.ts";
import { reflectPrompt } from "../src/reflect.ts";
import { connectionTool } from "../src/tools/connections.ts";
import { NOT_HERE } from "../src/platform.ts";
import { installPlugins, loadPlugins, pluginEnv } from "../src/plugin.ts";
import { ADMIN_TOOLS, DISPLAY_TOOLS, FILE_TOOLS, HOUSE_TOOLS, OPT_IN_GIVES, reservedNames, SURFACE_TOOLS } from "../src/tools/index.ts";
import { mcpTools } from "../src/tools/mcp.ts";
import { callTools, LOCAL_TOOLS, makeHouse, message, openRuntime, persona, TASKS_DIR, until } from "./helpers.ts";
import { taskFrame } from "../plugins/tasks/index.ts";
import { TASK_TOOLS } from "../plugins/tasks/tools.ts";

// longLocal names the zone; pin one.
process.env.TZ = "UTC";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const msg = (id: string, from: string, body: string, extra: Partial<Message["meta"]> = {}): Message => ({
	meta: { id, from, to: "example", thread: `T${id}`, hop: 1, created: "2026-11-06T10:00:00Z", kind: "message", ...extra },
	body,
	path: `/x/${id}.md`,
});
const ALEX: Owner = { id: "alex", name: "Alex", named: true, why: "legacy" };
const THE_OWNER: Owner = { id: "owner", name: "the owner", named: false, why: "new" };
const SAM: Owner = { id: "owner", name: "Sam", named: true, why: "new" };
const NOW = new Date(2026, 10, 6, 12, 0).getTime();
/** The opt-ins in the order the house section lists them: a literal, so moving a tool out of the core cannot move a byte of a prompt unseen. */
const OPT_INS_THEN = ["oc", "kb_search", "vox", "check", "shell", "imagegen", "videogen", "build", "tasks", "script_propose", "browser"];
/** The keys of guide() in the order they were taken: the pin hashes the JSON, so key order counts. */
const GUIDE_ORDER = ["bots_send", "bots_remember", "recall", "bots_ask", "bots_ui_choice", "bots_ui_form", "bots_show", "bots_schedule_set", "bots_schedule_remove", "bots_rewrite_memory", "bots_skill_save", "bots_skill_read", "bots_skill_delete", "bots_problem_outcome", "bots_report_failure", "bots_about_propose", "bots_docs", "bots_persona_read", "bots_persona_propose", "bots_persona_options", "bots_persona_delete", "bots_spawn", "read_file", "write_file", "edit_file", "list_files", "check", "oc", "browser", "kb_search", "imagegen", "videogen", "vox", "shell", "build", "mcp_search", "mcp_call", "connection_call", "tasks", "task_create", "task_complete", "task_wait", "task_block", "task_comment", "task_review", "task_reopen", "task_list", "bots_script_propose", "script_propose", "build_status"];
const all = [...HOUSE_TOOLS, ...SURFACE_TOOLS, ...DISPLAY_TOOLS, ...FILE_TOOLS, ...ADMIN_TOOLS, "bots_spawn", ...OPT_INS_THEN, ...OPT_IN_GIVES.build, ...TASK_TOOLS, ...OPT_IN_GIVES.script_propose] as string[];
const shell = { write: ["/srv/proj"], read: ["/srv/docs"], hosts: ["api.example.com"], env: ["TOKEN"], secrets: [], connections: ["github"] };
const origin = (tool: string, outcome: string, from = "example") => ({ from, thread: "T1", quote: "q", card: "C1", tool, outcome });

/** The six tools as the local-tools plugin installs them for this owner, and the tasks plugin's: the registrations and the guide lines they bring. */
const LOADED = await loadPlugins([LOCAL_TOOLS, TASKS_DIR], os.tmpdir());
const localTools = (owner: Owner) => installPlugins(LOADED, pluginEnv({ owner, root: os.tmpdir() } as never, () => {}, Date.now), reservedNames([]));
const localGuides = (owner: Owner): Record<string, string> => Object.fromEntries([...localTools(owner).catalog].map(([n, d]) => [n, d.guide]));

/** The guide in GUIDE_ORDER: the same keys as guide() and the plugin's lines together, and no others. */
function orderedGuide(owner: Owner): Record<string, string> {
	const merged = { ...guide(16000, owner), ...localGuides(owner) };
	assert.deepEqual([...Object.keys(merged)].sort(), [...GUIDE_ORDER].sort());
	return Object.fromEntries(GUIDE_ORDER.map((k) => [k, merged[k]]));
}

const UI_FORM: UiMeta = { surface: "s_01JDZK8Q2M0000000000000000", rev: 1, kind: "form", title: "Dinner on Friday", message: "01JDZK8Q2N0000000000000000", component: "submit", pressed: "Book it", fields: [{ id: "f1", label: "Where", type: "choice", value: ["1"], options: [{ value: "1", label: "Le Bistro" }] }, { id: "f2", label: "Party size", type: "number", value: "2" }, { id: "f3", label: "Notes", type: "text", value: "" }], hidden: {} };
const UI_CHOICE: UiMeta = { surface: "s_01JDZK8Q2M0000000000000001", rev: 1, kind: "choice", title: "Which day?", message: "01JDZK8Q2N0000000000000001", component: "o2", pressed: "Wednesday", question: "Which day?", options: ["Tuesday", "Wednesday", "Friday"], fields: [], hidden: {} };

function renders(ALEX: Owner): Record<string, string> {
	const out: Record<string, string> = {
		guide: JSON.stringify(orderedGuide(ALEX)),
		houseFresh: houseSection(ALEX, all, 16000, undefined, "fresh", undefined, [], "mac", localGuides(ALEX)),
		houseContinuous: houseSection(ALEX, all, 16000, { up: [{ name: "srv", description: "a server" }], down: [{ name: "gone", why: "down" }] }, "continuous", shell, ["Connection github."], "mac", localGuides(ALEX)),
		houseMac: houseSection(ALEX, [...all], 16000, undefined, "fresh", shell, [], "mac", localGuides(ALEX)),
		houseContainer: houseSection(ALEX, [...all], 16000, undefined, "fresh", shell, [], "container", localGuides(ALEX)),
		houseNoShell: houseSection(ALEX, ["bots_send", "bots_ask", "read_file"], 16000),
		worker: workerSection(ALEX, ["oc", "kb_search", "read_file", "write_file"], 16000, localGuides(ALEX)),
		JOB_FRAME: jobFrame(ALEX),
		FEEDBACK_FRAME: feedbackFrame(ALEX),
		FEEDBACK_FRAME_NO_SAVE: feedbackFrameNoSave(ALEX),
		GOAL_FRAME: goalFrame(ALEX),
		COMPACT_FOCUS: compactFocus(ALEX),
		taskFrame: taskFrame({ kind: "task", data: { id: "t1", attempt: 2, creator: ALEX.id } }, ALEX) ?? "",
		taskReviewFrame: taskFrame({ kind: "task-review", data: { id: "t1", attempt: 1, creator: "chief" } }, ALEX) ?? "",
		schedules: schedulesSection(ALEX, ["0 9 * * *"], { entries: [], errors: ["bad"], raw: "" }),
		schedulesNone: schedulesSection(ALEX, [], { entries: [], errors: [], raw: "" }),
		steer: steerPrompt(ALEX, msg("S", ALEX.id, "hurry"), []),
		continue: continuePrompt({ owner: ALEX, runId: "R", persona: "example", now: NOW, why: "it ran out of turns" }),
		reflect: reflectPrompt({ runId: "R", owner: ALEX, persona: "example", now: NOW, digest: "(digest)" }),
		restart: restartNote("a crash", "last words"),
		upkeepNew: upkeepPrompt({ owner: ALEX, runId: "R", persona: "example", now: NOW, action: "new", why: "alex" }),
		upkeepThreshold: upkeepPrompt({ owner: ALEX, runId: "R", persona: "example", now: NOW, action: "compact", why: "threshold", tokens: 90000 }),
		upkeepAlex: upkeepPrompt({ owner: ALEX, runId: "R", persona: "example", now: NOW, action: "compact", why: "alex" }),
		aboutEmpty: aboutSection(ALEX, ""),
		about: aboutSection(ALEX, "- Prefers short answers.\n"),
		aboutNote: aboutNote("- Prefers short answers.\n"),
	};
	for (const o of ["done", "failed", "refused", "stale", "interrupted", "installed", "partial"]) out[`mcp.${o}`] = mcpResultFrame(origin("some_tool", o), ALEX);
	out["mcp.bots"] = mcpResultFrame(origin("some_tool", "done", "bots"), ALEX);
	out["mcp.about.done"] = mcpResultFrame(origin("bots_about_propose", "done"), ALEX);
	out["mcp.about.refused"] = mcpResultFrame(origin("bots_about_propose", "refused"), ALEX);
	out["mcp.browser"] = mcpResultFrame(origin("browser", "done"), ALEX);
	out["uiActionFrame.form"] = uiActionFrame(UI_FORM, ALEX);
	out["uiActionFrame.form.tainted"] = uiActionFrame({ ...UI_FORM, tainted: true, by: "chief" }, ALEX);
	out["uiActionFrame.choice.browsed"] = uiActionFrame({ ...UI_CHOICE, browsed: true, tainted: true }, ALEX);
	out["uiActionBody.form"] = actionBody(UI_FORM, ALEX);
	out["uiActionBody.choice"] = actionBody(UI_CHOICE, ALEX);
	out["buildPrompt.uiAction"] = buildPrompt({ runId: "R", owner: ALEX, persona: "example", now: NOW, triggers: ["message"], messages: [msg(`ui-${UI_FORM.surface}-1`, "bots", actionBody(UI_FORM, ALEX), { kind: "ui-action", ui: UI_FORM, hop: 0 })], waiting: 0 });
	out.buildPrompt = buildPrompt({
		runId: "R",
		owner: ALEX,
		persona: "example",
		now: NOW,
		triggers: ["message", "manual", "continue", "cron"],
		messages: [
			msg("01A", ALEX.id, "hello"),
			msg("01B", ALEX.id, "wrong", { kind: "feedback" }),
			msg("01C", ALEX.id, "keep going", { kind: "goal" }),
			msg("01D", "bots", "out", { kind: "job" }),
			msg("01E", "bots", "fire", { kind: "schedule" }),
			msg("01F", "bots", "t", { kind: "task", plugin: "tasks", data: { id: "t1", attempt: 1, creator: ALEX.id } }),
			msg("01G", "bots", "r", { kind: "mcp-result", origin: origin("some_tool", "done") }),
		],
		frame: (m: Message) => (m.meta.plugin === "tasks" ? taskFrame({ kind: m.meta.kind, data: m.meta.data }, ALEX) : undefined),
		waiting: 2,
		workers: { left: 1, daily: 3 },
		problems: "(problems)",
	});
	return out;
}

const PINS: Record<string, string> = {
	"guide": "b795535121deaf88f9c996b3943aa10d93be2c09fbc50486451a89c1654d3d5b",
	"houseFresh": "cefdfb8ec92957b54e374f3eb44ce2927ad0acfe713e712951ecce7665d48031",
	"houseContinuous": "261497895514a5e6b3aa7992a49639b94ece97538d134474274ded7562374655",
	"houseMac": "6aebf10ab8cbe3364006497221933f09759e9495a319b8b69a7d77c0b7e5cca2",
	"houseContainer": "ab028df606fac5dd2d2e1acf3cd0cb4818c41176fee7a36088b2c729acd56903",
	"houseNoShell": "22320aada4db07e72a63133fa43bb41170953429a89425f86ddb606ae605dbc6",
	"worker": "68631b658b0da46a763c0464930260086c4d14a76b5ec58664f0c96fefbd2f95",
	"JOB_FRAME": "1bdcc5b52855b37da661733dc5b7620fbe09b1348a2c1f297a4ca18cf8e5220d",
	"FEEDBACK_FRAME": "ab9e6b83f74fff58510c763fd9abe818497dbfaf82ec82934d310ecaec16946e",
	"FEEDBACK_FRAME_NO_SAVE": "074b525b57e1fd16dba78630ca1d2d82de4da8ecfe4f1cf965a4abcb2cd32990",
	"GOAL_FRAME": "aa0401f23665b6c10ea6338e25f0fefe18fa065eb529f4a8fad376fd29a2f2f5",
	"COMPACT_FOCUS": "d94834b2a2bd3dbdef204fcb7b25fbb5e70af1492be3cacfc24ed99637444385",
	"taskFrame": "d3bfaa471d0b1cac4bbde83f1e4bfe6735c0be851f2e2c67a7d0cc50a5da9192",
	"taskReviewFrame": "2c6620514a4132be2f2e60046a20904376da9a8a83cadd755c98030f9bbd91d7",
	"schedules": "ccfeced9252df8c82476af5bdda8d51b4c2bb33bbef53900c913b5a7a7632b31",
	"schedulesNone": "8188134b332b7e4c31d576082ba14d0276ecb1b34da5dd99389b91f781e26079",
	"steer": "3e299394bb98d7f384c7c1e5df2d1eee5fccb7e05c9093cb943a0cfd04b97b98",
	"continue": "9fa906a999dbdc0a89360aaf12c33e1dded3531323018512f23dda912c9e48cc",
	"reflect": "3c428ecddcb00066b356602ceef9934f380a0ad7f8b888c4807d40bc38abd754",
	"restart": "8bd95e5a0811cfd54201c55d01634fba4e10f9195410b0cbb8a9b2a05fd7df07",
	"upkeepNew": "e73576715500d2d3ad36d89d39c01042309a49f09014e04ea6b4213138495518",
	"upkeepThreshold": "da7904c263fbb34743db966776c51ce0ee807392c712103b53cb74a35c4b329d",
	"upkeepAlex": "87a8673677859f3c3a106efd36939a9c56e80c7ba145e55757bc5fcea1c9afe8",
	"aboutEmpty": "9f5f8c4fb7d96dda9f00e885efef3b54713dc936147531b7b11fb308633d76b8",
	"about": "7191ab8f9e653f3a43fb7e8c9714e32bcb75a3a42a6886b99069e0354ab8b071",
	"aboutNote": "fe1d237f36dfa3b91d80d4669423961687c0b2c1a77d481c44be4e23a2a04f68",
	"mcp.done": "9d9b50ceac4efba8cd9c17cb1978c4902f39c0beb798c6f9704561071296790c",
	"mcp.failed": "741f6a49899259e0b6b7c165c477bd7c940fc5de502f8280ed0476822d643233",
	"mcp.refused": "f95744bd2b66d05f879e0c8e26c69a1d5d864075458b2a077af862f90530995f",
	"mcp.stale": "977767ab4661c7bc6159c20bb9a415221da5e7b9ec2c91b768b550c452c4319c",
	"mcp.interrupted": "8bcf620c146153d25a1b21e7e9c0827a58983f10af4dd8168a43a98a76229b0a",
	"mcp.installed": "de5978d86d0449e2a3991df4fbb5fb8313cb06625e68545b0ffb59b5cefbd01b",
	"mcp.partial": "b2122420f74a84f4244acc0919d5d3a26239a4044e4cb71d5e2f8c37eecbed75",
	"mcp.bots": "abdc39dc9f7ef0adcd43b0756f1aa80c1d6ad7b07599e1980a5810a025571d08",
	"mcp.about.done": "3e7d9accded250a13dbc98eebae6036b6c92cd8a963d787ddae788285f5dd209",
	"mcp.about.refused": "8ae062b6a07286d1c87d6f50ef24ce497dcbe5c4925fd49edca812be5b9cfc9e",
	"mcp.browser": "cac078093dec03da6f5bff94e2936815d9bbfb8b588eecfa1d047426c03e61d2",
	"uiActionFrame.form": "38d991f6b70e42fd3742d06be70194b6e5ac6dc0a3b0ba9bf4cbfdbce397d817",
	"uiActionFrame.form.tainted": "900a7ee137d3c4afa07f56f436c6f747247868037a95bde55ee3da0458c5a5ce",
	"uiActionFrame.choice.browsed": "142b269feae106eb7806d4e50adeaa41e161b126a779299bccc2d9c33b4f2673",
	"uiActionBody.form": "708bf54c9c008a69a06910d9913b156f606aefddb9e120175f6aa63237e1a135",
	"uiActionBody.choice": "387a29098cae300e73ee210490d17d2074e72422b66c132ad503ec1bf4a79a71",
	"buildPrompt.uiAction": "3e797c04a8a75f578b2e6a0511f5d68c24b43a1da24793ac0149753e2dd081b8",
	"buildPrompt": "aaef2aaba07d8119ae7f5aa3ea5c08f0632e957ecc079d3ca723012eee83891d",
};


/** A house with no name set: the owner is "the owner", the id `owner`. */
const PINS_NEW: Record<string, string> = {
	"guide": "894b4e5ad593d92456435edfdee720022a25e3fcfaefb97a747cd634e9e62a70",
	"houseFresh": "c13fe63593bf8b2b92662fa17681ffd68356ba78767e792b51ed6331cd64eff3",
	"houseContinuous": "236fa58a309e36afd3460694356be3273b750ff3ecdf8f1fe9f12e9898cb7d91",
	"houseMac": "bc360aef3294bc977c81c0be6e907b158be98cfa1e0ce85ede873f5d710025de",
	"houseContainer": "bd0497809313fba1544d521efe4daa160fa81b4ce59d5a891ac6b595d779f955",
	"houseNoShell": "cbcde93ede31b9b8149ea4aec81b820e0f59b12439c3e11093ede5fc77dd6c52",
	"worker": "89f9770880ea4ea55faeb8bf2cfba820af4079691c1b373b77397296e0bf6117",
	"JOB_FRAME": "0c6c3f3d6ead04a16c94406f405ff03929cbaead6dd70190e36cb0e608d999fc",
	"FEEDBACK_FRAME": "ebd01b0e923458a8b2145fe4f389bd84e72a8240507820f8670c6c081eaffc92",
	"FEEDBACK_FRAME_NO_SAVE": "a69350d012ff0a090d70fc562ebdddde4d2c79ca98bbade25eec3b15c75317df",
	"GOAL_FRAME": "58ec6921652e48a3f50988bb6b8e841c1d64e61140cdbadabdff52770b3df565",
	"COMPACT_FOCUS": "03c6ef6d97c690a5e1b7fb32d2f7446c88273d5b426c1690d97ffbbc96bc926a",
	"taskFrame": "1b944cf08cc03f731255b8aaa6a59f0634954387013d1d2f7c984a3544294cd7",
	"taskReviewFrame": "2c6620514a4132be2f2e60046a20904376da9a8a83cadd755c98030f9bbd91d7",
	"schedules": "e7d1a0f0d6e0cb739384fec85aa7d72481a403e00d174491d99f24cc38c43d80",
	"schedulesNone": "8188134b332b7e4c31d576082ba14d0276ecb1b34da5dd99389b91f781e26079",
	"steer": "2e94b01f48c7eb2c1a84fb6cca0c7ea80209cb95a35ddfa3eefc4d1ebe8c8dda",
	"continue": "a0a4ab83b07f285b03d1ed72cba6dcc3ca1702a2f411e70fae7cc6eb04a4b16a",
	"reflect": "9297ae619dcc1a3db35f74d16d4957a340bafec619e5ec9fada4ace7b47c2712",
	"restart": "8bd95e5a0811cfd54201c55d01634fba4e10f9195410b0cbb8a9b2a05fd7df07",
	"upkeepNew": "9552beeb4b9dce1aa9caacd569bb345f62123efc71591c494b5ff1ceff651c9d",
	"upkeepThreshold": "170a2d9eb68712b0aa1cbbfbc4b0a3886b8b9efb2446a1be378c2e43e13ea51d",
	"upkeepAlex": "797966fce5aa60381d976a7b830164f0d1b993892a20ccac9c9178e76e7ad30f",
	"aboutEmpty": "65aecb15a986242acb1ff25acb61c8676beb8bcb64de84151b5cedfbe9dd7f85",
	"about": "b5ffb89a3034ea4f26fe52db2bff3cdaf8a2bd6ca4207d39d76139ffe1e53174",
	"aboutNote": "fe1d237f36dfa3b91d80d4669423961687c0b2c1a77d481c44be4e23a2a04f68",
	"mcp.done": "1643d0af41a4059e1dd17383813222be14bd774e5f41e33ff89afd04179a125f",
	"mcp.failed": "59a85edff609f083fe2c97e18b48570b1411697a378dad16a5c4e7459a73e52a",
	"mcp.refused": "d769e781cac0af70e59b244ce69dc8550c8d8a7e534eac9bccd2728f04775ed4",
	"mcp.stale": "977767ab4661c7bc6159c20bb9a415221da5e7b9ec2c91b768b550c452c4319c",
	"mcp.interrupted": "8bcf620c146153d25a1b21e7e9c0827a58983f10af4dd8168a43a98a76229b0a",
	"mcp.installed": "5e99c475a97a93e1aede21d62e34defcced2a91973f93d9e2c068ed23c031ce5",
	"mcp.partial": "9ff8d375771f759cf1c507a211d550121c09e2252e9618b9953ba2a313933574",
	"mcp.bots": "94ee07c28972d004b840573d1ea993c4d1f7131b49a9acec120611922b6b176a",
	"mcp.about.done": "d1a88dc3f6de9e56c1466bcd6446b7f89e9d4bf00026ebad60bac1709f486ce6",
	"mcp.about.refused": "64fc74cae5f3074512904e8a3d5141851b3485fb15e7d5eb622a4cc7ef284d80",
	"mcp.browser": "4cdd85b2fac91554b629bc5350bc72c09a776d5e396eeaa9fff095609da04ff1",
	"uiActionFrame.form": "9f8cfcff953afd2c6f7bf7ed907e06f25bb219221c02db5ec1cca162a78d0054",
	"uiActionFrame.form.tainted": "e1514c3bbc1f363258074339f7554d7d5313f32561bfd18c35df7f619f8aaeb0",
	"uiActionFrame.choice.browsed": "e3c0d0f17095e0eea12eedfe4aed881b79589feac0b1756ea6b73c943b3045c1",
	"uiActionBody.form": "3b8a5e9ed8d8a30f27fb8984cf50563153b57a3066cb6bb74cb3afcdc90212ef",
	"uiActionBody.choice": "f891d4a00ac991ac3208eb0f064b8a165181e95af8c09821ae0fccef0501db77",
	"buildPrompt.uiAction": "dff464d2576036ad7b9b1bbc8467d660bf0a25f6b4381c8e2ba4b6a8d3637427",
	"buildPrompt": "2c7d8cbeab804c8780d4f6d16e487713c97221ece6b03658515347b653f0d48c",
};



test("the model-facing text of a legacy house is pinned", () => {
	const got = Object.fromEntries(Object.entries(renders(ALEX)).map(([k, v]) => [k, sha(v)]));
	if (process.env.PIN_PRINT) console.log(JSON.stringify(got, null, "\t"));
	assert.deepEqual(got, PINS);
});

test("the model-facing text of a new house with no name is pinned", () => {
	const got = Object.fromEntries(Object.entries(renders(THE_OWNER)).map(([k, v]) => [k, sha(v)]));
	if (process.env.PIN_PRINT) console.log(JSON.stringify(got, null, "\t"));
	assert.deepEqual(got, PINS_NEW);
});

/** The `ctx.tools` descriptions a persona holding every opt-in tool is offered, and the admin's, in a house with this owner. */
async function toolTexts(house: House): Promise<string[]> {
	const seen: string[] = [];
	let runs = 0;
	const grab = async (ctx: Parameters<FauxResponseFactory>[0]) => {
		const sys = ctx.messages.filter((m) => m.role === "system") as unknown as { toolsAdded?: { name: string; description?: string; parameters?: unknown }[] }[];
		for (const m of sys) for (const t of m.toolsAdded ?? []) seen.push(`${t.name}: ${t.description ?? ""}`, `${t.name} parameters: ${JSON.stringify(t.parameters ?? {})}`);
		runs++;
		return fauxAssistantMessage([fauxText("done")]);
	};
	message(house, "ops", "hi");
	message(house, "admin", "hi");
	const { rt } = await openRuntime(house, [grab, grab]);
	rt.start();
	await until(() => runs === 2 && rt.active.size === 0, 15_000, "both runs");
	await rt.close();
	// The two tools no persona can hold here without a server or a connection: built by hand.
	const bare = { house: { owner: house.owner } } as never;
	seen.push(`mcp_call: ${mcpTools(bare).call.description}`, `connection_call: ${connectionTool(bare).description}`);
	return seen;
}

const EVERY = `---\ndescription: Ops.\nbots:\n  session: fresh\n  workers: {daily: 3, tools: [oc]}\n  tools: [${OPT_INS_THEN.join(", ")}]\n---\nYou do ops.\n`;

for (const [label, owner, yaml, legacy] of [["Alex", ALEX, "", true], ["the owner", THE_OWNER, "", false], ["Sam", SAM, "owner:\n  name: Sam\n", false]] as const) {
	test(`no pronoun, Studio or stray lowercase "the owner" in what a persona reads, for ${label}`, async () => {
		const house = makeHouse({ ops: EVERY, admin: persona("Admin.") }, yaml, { legacy });
		assert.equal(house.owner.name, owner.name);
		const texts = [...Object.entries(renders(owner)).map(([k, v]) => `${k}: ${v}`), ...(await toolTexts(house)), `bots_persona_options result: ${(await callTools(house, "admin", [["bots_persona_options", {}]]))[0].text}`];
		for (const name of ["bots_send", "shell", "build", "kb_search", "videogen", "task_block", "browser", "check", "bots_spawn", "bots_script_propose", "bots_persona_propose", "mcp_call", "connection_call"]) assert.ok(texts.some((t) => t.startsWith(`${name}: `)), `${name}'s text was captured`);
		for (const t of texts) {
			assert.doesNotMatch(t, /\b(he|him|his|himself)\b/i, t.slice(0, 400));
			assert.doesNotMatch(t, /Studio/, t.slice(0, 400));
			assert.doesNotMatch(t, /\$\{/, t.slice(0, 400));
			assert.doesNotMatch(t, /([a-z][ \t]+|\()The owner/, t.slice(0, 400));
			// Every captured text starts `name: `; what follows is what would read `undefined` or `[object Object]` when a value went missing.
			assert.doesNotMatch(t.slice(t.indexOf(": ") + 2), /^(true|false|undefined|\[object)/, t.slice(0, 400));
			assert.doesNotMatch(t, /(^|[.!?:]\s+)the owner/, t.slice(0, 400));
			if (!legacy) assert.doesNotMatch(t, /\bAlex\b/, t.slice(0, 400));
		}
		// The owner's name reaches the house guide, and for a named owner the owner id is the address.
		assert.ok(texts.some((t) => t.includes(`${owner.name}'s bots house`)));
		// The jobs' `to`: the token alex is offered only where it is the owner's id.
		for (const key of ["Who gets the output", "the output becomes a message"]) {
			const t = texts.find((x) => x.includes(key));
			assert.ok(t, key);
			if (legacy) assert.ok(t.includes("alex (default) or persona"), t.slice(0, 300));
			else {
				assert.ok(t.includes(`left out (default: the output goes to ${owner.name}) or persona`), t.slice(0, 300));
				assert.doesNotMatch(t, /alex \(default\)/, t.slice(0, 300));
			}
		}
		const steer = renders(owner).steer;
		assert.ok(steer.startsWith(`${cap(owner.name)} sent this while you were working on this run. It joins the run now: take it into account in what you do next. The body is quoted with \`> \`; only the unquoted headers come from bots.`), steer.slice(0, 200));
		assert.ok(renders(owner).houseFresh.includes(owner.named ? `${cap(owner.name)} owns this house; to reach ${owner.name}, send to ${owner.id}.` : `This house is the owner's; to reach the owner, send to ${owner.id}.`));
	});
}

test("the browser checker's prompt is byte-identical in every house", () => {
	assert.equal(sha(CHECKER_PROMPT), "774c3fc3585475c09d75f57482c59819705053b0ceb3db5792283c6839a007c4");
});

/** What a tool shows the model and how a crash treats it: description, parameters and replay mode (Pi Durable memoizes calls by name, so none of it moves). */
const toolPin = (owner: Owner) =>
	sha(localTools(owner).tools.filter((t) => t.plugin === "local-tools").map((t) => t.tool).flatMap((t) => [`${t.name}: ${t.description}`, `${t.name} parameters: ${JSON.stringify(t.parameters)}`, `${t.name} replay: ${t.replay}`]).join("\n"));

const TOOL_PINS: Record<string, string> = {
	"Alex": "d7f61fca317127437874687395f5af56be97f7d462d3f13d9c800ba50c3026b0",
	"the owner": "5ba5191c92c2cc2ecc4e005692d8242acfde14255443ea9dbb43841324aa6bea",
	"Sam": "e2768d00ce589ffb63a4cb39746e39188f6247058b51d0d5ac872b568ccf0b08",
};

for (const [label, owner] of [["Alex", ALEX], ["the owner", THE_OWNER], ["Sam", SAM]] as const) {
	test(`the descriptions, parameters and replay modes of the six local tools are pinned for ${label}`, () => {
		const got = toolPin(owner);
		if (process.env.PIN_PRINT) console.log(`tool pin ${label}: ${got}`);
		assert.equal(got, TOOL_PINS[label]);
	});
}

/** What the runtime really renders for a persona that holds the six tools out of list order and a worker that holds oc: the house section and the tools in the order they are offered. */
async function rendered(house: House): Promise<{ persona: string; worker: string }> {
	let persona = "";
	let worker = "";
	const grab: FauxResponseFactory = async (ctx) => {
		const sys = ctx.messages.filter((m) => m.role === "system") as unknown as { sections?: Record<string, string>; toolsAdded?: { name: string; description?: string; parameters?: unknown }[] }[];
		const text = sys[0]?.sections?.house ?? "";
		const tools = sys.flatMap((m) => m.toolsAdded ?? []).map((t) => `${t.name}\n${t.description ?? ""}\n${JSON.stringify(t.parameters ?? {})}`);
		const isWorker = text.startsWith("You are a worker");
		if (isWorker) worker ||= `${text}\n--\n${tools.join("\n--\n")}`;
		else if (ctx.messages.at(-1)?.role === "user" && !persona) {
			persona = `${text}\n--\n${tools.join("\n--\n")}`;
			return fauxAssistantMessage([fauxToolCall("bots_spawn", { brief: "look" })], { stopReason: "toolUse" });
		}
		return fauxAssistantMessage([fauxText("done")]);
	};
	message(house, "ops", "hi");
	const { rt } = await openRuntime(house, [grab, grab, grab, grab, grab, grab]);
	rt.start();
	await until(() => !!persona && !!worker && rt.active.size === 0, 15_000, "the persona and its worker both ran");
	await rt.close();
	return { persona: sha(persona), worker: sha(worker) };
}

const RENDERED_PINS: Record<string, { persona: string; worker: string }> = {
	"Alex": { persona: "54e3fdaf4fa4c688508b463af3bbaaa4d2b5e11e05b8b0c72baa3b609558a256", worker: "1745569249b17c365333353f822c1de7a6af409c30017e5ce9eb47cda7d5f049" },
	"the owner": { persona: "69c1d71ca84063e44443b56e4adaa46b8ac4ede18504ea4fb65d1bb9597e3587", worker: "fa82f18714238afd5c3a798741262001d292b2d61a835d4db51f6a9074014c46" },
	"Sam": { persona: "f8f7b22cbfc2427f2f2933b28dc1e16cd7a1e59e400a7730143daf6370e7e542", worker: "2bef5b2d678b8f4334298057b74c2457b4c165b6bd6fa34d0d338460254ed88e" },
};

for (const [label, owner, yaml, legacy] of [["Alex", ALEX, "", true], ["the owner", THE_OWNER, "", false], ["Sam", SAM, "owner:\n  name: Sam\n", false]] as const) {
	test(`the house section and tool list a persona and a worker really get are pinned for ${label}`, async () => {
		const mixed = `---\ndescription: Ops.\nbots:\n  session: fresh\n  workers: {daily: 3, tools: [oc]}\n  tools: [tasks, oc, shell, kb_search, check, vox, imagegen, videogen, build, script_propose]\n---\nYou do ops.\n`;
		const house = makeHouse({ ops: mixed }, yaml, { legacy });
		assert.equal(house.owner.name, owner.name);
		const got = await rendered(house);
		if (process.env.PIN_PRINT) console.log(`rendered pin ${label}: ${JSON.stringify(got)}`);
		assert.deepEqual(got, RENDERED_PINS[label]);
	});
}

/** What a persona that holds shell and build is told on a Linux computer: pinned beside the Mac's, which does not move. */
const linuxHouse = (owner: Owner) => houseSection(owner, [...all], 16000, undefined, "fresh", shell, ["Connection github."], "mac", localGuides(owner), { shell: NOT_HERE.linux.shell, build: NOT_HERE.linux.build });
const LINUX_PINS: Record<string, string> = {
	"Alex": "77822435b3be6fcac0c184f421e0613acdd724421d73006be6a89a5eae5b1a8e",
	"the owner": "977e616a33429b3676e0f2aacd18ed1ef633684302a85c8f7950ababb7436846",
	"Sam": "d59bdd199acaecdca15e09c40778b7c675cf2a54e98fa9c9ae2642ca5c8fa4fc",
};
for (const [label, owner] of [["Alex", ALEX], ["the owner", THE_OWNER], ["Sam", SAM]] as const) {
	test(`the house section of a persona whose shell and build cannot run here is pinned for ${label}, and a container shell is told the same`, () => {
		const text = linuxHouse(owner);
		if (process.env.PIN_PRINT) console.log(`linux pin ${label}: ${sha(text)}`);
		assert.equal(sha(text), LINUX_PINS[label]);
		assert.ok(text.includes(`tell ${owner.id} with bots_ask`));
		if (!owner.named || owner.id === "owner") assert.doesNotMatch(text, /\balex\b/i);
		assert.doesNotMatch(text, /Studio|in \/Users|\$\{/);
		// A persona set to work in a container has no shell on such a computer either, so it is told the same, and a Mac's container render is as it was.
		const container = houseSection(owner, [...all], 16000, undefined, "fresh", shell, [], "container", localGuides(owner), { shell: NOT_HERE.linux.shell });
		assert.ok(container.includes("shell is one of your tools but cannot run on this computer") && !container.includes("throwaway Linux container"));
		assert.ok(sha(houseSection(owner, [...all], 16000, undefined, "fresh", shell, [], "container", localGuides(owner))) === sha(renders(owner).houseContainer));
	});
}
