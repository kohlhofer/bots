// Who "Anyone" on Home is (pick.ts): by name, by what a bot is for, and never the admin unless it is about a bot or there is nobody else.
import { expect, test } from "vitest";
import { pickBot } from "./pick.ts";

const bots = [
	{ id: "admin", name: "Admin", description: "Creates and changes the house's personas. The owner approves every change." },
	{ id: "gardener", name: "Gardener", description: "Looks after the plants: when to water, sow and prune." },
	{ id: "dinner-planner", name: "Dinner planner", description: "Plans dinners for the week and writes the shopping list." },
	{ id: "news", name: "News desk", description: "Reads the news every morning and sums it up." },
];

test("a text goes to the bot whose name and description it shares the most with", () => {
	expect(pickBot("When should I water the tomatoes?", bots, "news")).toBe("gardener");
	expect(pickBot("What do I put on the shopping list?", bots, "news")).toBe("dinner-planner");
	expect(pickBot("Anything in the morning news?", bots, "gardener")).toBe("news");
});

test("a bot that is named gets it, whatever else the text says", () => {
	expect(pickBot("Ask the gardener what to buy for dinner", bots, "news")).toBe("gardener");
});

test("with nothing in common it goes to the bot written to last, else to the first that is not the admin", () => {
	expect(pickBot("Hello there", bots, "news")).toBe("news");
	expect(pickBot("Hello there", bots, "admin"), "the admin is never the fallback").toBe("gardener");
	expect(pickBot("Hello there", bots, "gone")).toBe("gardener");
	expect(pickBot("", bots)).toBe("gardener");
});

test("the admin gets what is about making or changing a bot, and everything in a house with nobody else", () => {
	expect(pickBot("Make me a bot that waters the plants", bots, "news")).toBe("admin");
	expect(pickBot("I want a new assistant for my taxes", bots, "news")).toBe("admin");
	expect(pickBot("I want someone to plan dinners for the week and keep the shopping list.", [bots[0], { id: "example", name: "Example" }]), "the README's first message").toBe("admin");
	expect(pickBot("Did someone water the plants?", bots, "news")).toBe("gardener");
	expect(pickBot("Approve every change to the house", bots, "news"), "its description alone does not win").toBe("news");
	expect(pickBot("What is for dinner?", [bots[0]])).toBe("admin");
	expect(pickBot("What is for dinner?", [])).toBe("");
});
