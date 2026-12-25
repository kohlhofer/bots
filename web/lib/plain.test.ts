// A notice as the owner reads it: no ids of runs or cards, a call in words, and paths and links left as they are.
import { expect, test } from "vitest";
import { plainNotice } from "./plain.ts";

const ID = "01J8ZK8Q2M0000000000000000";
test("the ids in brackets, a card's id and a call's raw name are left out of a notice", () => {
	expect(plainNotice(`ops's run failed (turn_limit). (run ${ID})`)).toBe("ops's run failed (turn_limit).");
	expect(plainNotice(`Card mcp_${ID}; the owner refused it.`)).toBe("The owner refused it.");
	expect(plainNotice(`Task ${ID} "Order the seeds" is blocked.`)).toBe('Task "Order the seeds" is blocked.');
	expect(plainNotice("Read it with bots_persona_read before you go on.")).toBe("Read it before you go on.");
	expect(plainNotice(`Ran gmail/label_mail for proposal prop_${ID} now.`)).toBe("Ran “label mail” in gmail for proposal now.");
});
test("a path, a link and ordinary words stay", () => {
	for (const t of ["See work/my_notes.md and and/or.", `[log](#/r/2026-11-21/${ID})`, "scripts/back_up"]) expect(plainNotice(t)).toBe(t);
});
