// The owner's two navigation lists, shared by all devices. Only IDs are stored, never labels, links or permissions.
import path from "node:path";
import type { HouseEnv, Plugin } from "../../src/plugin-api.ts";
import { PERSONA, quarantine, readJson, writeAtomic, isObj } from "../../src/plugin-util.ts";

export type Menu = "bots" | "places";
export type MenuOrder = Partial<Record<Menu, string[]>>;
const file = (house: HouseEnv) => path.join(house.dataDir, "order.json");
const place = /^(?:home|approvals|bots|feed|search|settings|[a-z][a-z0-9-]{0,31}\/[a-z][a-z0-9-]{0,31})$/;

export function validOrder(menu: Menu, ids: unknown): ids is string[] {
	const pattern = menu === "bots" ? PERSONA : place;
	return Array.isArray(ids) && ids.every((id) => typeof id === "string" && pattern.test(id)) && new Set(ids).size === ids.length;
}

export function menuOrder(house: HouseEnv): MenuOrder {
	const v = readJson(file(house));
	if (isObj(v) && Object.entries(v).every(([key, ids]) => (key === "bots" || key === "places") && validOrder(key, ids))) return v;
	if (v !== undefined) quarantine(file(house), "Invalid menu order");
	return {};
}

/** An older browser may seed a missing list once. An explicit reset ([]) counts as a saved choice. */
export function setMenuOrder(house: HouseEnv, menu: Menu, ids: string[], initial: boolean) {
	const order = menuOrder(house);
	if (initial && order[menu] !== undefined) return { order, changed: false };
	order[menu] = ids;
	writeAtomic(file(house), JSON.stringify(order) + "\n", { mode: 0o600 });
	return { order, changed: true };
}

const houses = new Map<string, HouseEnv>();
export default {
	name: "menu-order", api: 18,
	description: "Reorder bots and sidebar links or sort them by activity.",
	ui: "ui",
	pages: [{ id: "menus", label: "Menu order", module: "menus.js", styles: ["menus.css"], place: "navigation" }],
	house(env) { houses.set(env.work, env); return {}; },
	start(env) {
		const house = houses.get(env.work);
		if (!house) throw new Error("Menu order could not start.");
		return { route(req) {
			if (req.path !== "order") return { status: 404, body: { error: "Unknown route." } };
			if (req.method === "GET") return { body: menuOrder(house) };
			const { menu, ids, initial = false } = isObj(req.body) ? req.body : {};
			if ((menu !== "bots" && menu !== "places") || !validOrder(menu, ids) || typeof initial !== "boolean" || ids.length > 1024)
				return { status: 400, body: { error: "Invalid menu order." } };
			const { order, changed } = setMenuOrder(house, menu, ids, initial);
			if (changed) house.emit("changed");
			return { body: order };
		} };
	},
} satisfies Plugin;
