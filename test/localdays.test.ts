// Calendar days, not 24 hours: across a clock change a local day is 23 or 25 hours long. The zone is set before any
// date is built; node --test runs each file in its own process.
process.env.TZ = "America/New_York";

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { castWeek } from "../src/cast.ts";
import { addLocalDays, localDate, readAround } from "../src/records.ts";

test("the zone for this file is New York", () => {
	assert.equal(new Date(Date.parse("2026-01-01T12:00:00Z")).getTimezoneOffset(), 300);
});

test("castWeek is the same Monday all through the week the clocks go back", () => {
	// 2026-11-01 is a Sunday and the day the clocks go back: that day has 25 hours.
	const late = new Date(2026, 10, 1, 23, 30).getTime();
	const early = new Date(2026, 10, 1, 22, 30).getTime();
	assert.equal(castWeek(late), "2026-10-26");
	assert.equal(castWeek(early), "2026-10-26");
	assert.equal(new Date(2026, 9, 26).getDay(), 1, "a Monday");
	assert.equal(castWeek(new Date(2026, 10, 2, 0, 5).getTime()), "2026-11-02", "the next Monday starts its own week");
});

test("readAround at 00:30 after the clocks go forward still includes the day before", () => {
	const runs = fs.mkdtempSync(path.join(os.tmpdir(), "pibots-days-"));
	for (const d of ["2026-03-08", "2026-03-09", "2026-03-10"]) {
		fs.mkdirSync(path.join(runs, d), { recursive: true });
		fs.writeFileSync(path.join(runs, d, "r.json"), JSON.stringify({ id: `r${d}`, persona: "ops", started: `${d}T09:00:00` }));
	}
	// Monday 2026-03-09 00:30 is 23 hours after Sunday 2026-03-08 01:30 only by the clock: minus 24 h lands on 03-07.
	const at = new Date(2026, 2, 9, 0, 30).getTime();
	assert.equal(localDate(at - 86_400_000), "2026-03-07", "24 hours back skips the day before");
	assert.deepEqual(readAround(runs, at).map((r) => r.id), ["r2026-03-08", "r2026-03-09", "r2026-03-10"]);
	assert.equal(localDate(addLocalDays(at, -1)), "2026-03-08");
});
