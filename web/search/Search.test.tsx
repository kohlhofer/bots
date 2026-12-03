// The search page (ported from test/ui-home.test.ts).
import { expect, test } from "vitest";
import { shellPage } from "../test/page.ts";

test("the search page has its own field, and an empty search asks nothing", async () => {
	const s = await shellPage();
	s.calls.length = 0;
	await s.go("#/search");
	const input = s.root.querySelector('.col main input[name="q"]');
	expect(input, "the field").not.toBeNull();
	expect(s.calls.filter((c) => c.path.startsWith("/api/search")).length).toBe(0);
});
