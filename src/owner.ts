// The owner of a house: the one person the personas answer to. The id is not a setting. It is `alex` in a house that
// already has an `alex/` folder or an `about-alex.md` (every id, folder and record of that house is spelled that way)
// and `owner` in a new one; the id is inside hashed and durable data (cards, tasks, run state), so it never changes.
// The display name is the setting: bots.yaml `owner: {name: Sam}`. A legacy house with no key is called Alex, a new one
// "the owner". Code compares with `house.owner.id` and never with the literal.
//
// The `"alex"` values that remain elsewhere in src/ are state tokens, not the owner's identity: they are persisted or
// API values that old code indexes on (a queue priority, a trigger, why an upkeep ran, an about card's trust, a job's
// `to`, the browser checker's JSON key) and stay spelled so. test/owner-literal.test.ts lists them.
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { hasHidden } from "./text.ts";

/** The house folder itself is wrong (alex/ and owner/ both, or run state with no owner folder): not a fault of bots.yaml, so no revert of it can fix it. */
export class HouseFolderError extends Error {
	override name = "HouseFolderError";
}

export const LEGACY_OWNER_ID = "alex";
export const OWNER_ID = "owner";
export type OwnerId = typeof LEGACY_OWNER_ID | typeof OWNER_ID;
export type Owner = {
	id: OwnerId;
	/** What prompts and the page call the owner: bots.yaml's `owner.name`, "Alex" in a legacy house, else "the owner". */
	name: string;
	/** False for the "the owner" fallback: the page greets without a name. */
	named: boolean;
	why: "legacy" | "new";
};

/** The owner of a house that has an alex/ folder and no setting: what `check` assumes when a caller (a test) gives it no house. */
export const LEGACY_OWNER: Owner = { id: LEGACY_OWNER_ID, name: "Alex", named: true, why: "legacy" };

/** Ids a persona may not take: both owner ids in every house, and the two senders bots writes as. */
export const RESERVED = ["alex", "owner", "bots", "worker"];

const NAME = /^[\p{L}\p{M}][\p{L}\p{M}\p{N} .'’-]*$/u;

/** `alex` when the house has an `alex/` folder or an `about-alex.md` (exact case: APFS folds it, a name that differs does not count), else `owner`. */
export function ownerIdOf(root: string): OwnerId {
	let names: string[];
	try {
		names = fs.readdirSync(root);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return OWNER_ID;
		throw err;
	}
	const legacy = ["alex", "about-alex.md"].filter((n) => names.includes(n)).map((n) => (n === "alex" ? "alex/" : n));
	if (!legacy.length) {
		// Old code made alex/ only at the first message to it, so a house with run state and neither folder cannot be told from a new one by its folders.
		if (!names.includes("owner") && fs.existsSync(path.join(root, "runs", "pi-bots.sqlite"))) throw new HouseFolderError(`house ${root} has run state but no owner folder: if it ran before the owner setting, create ${path.join(root, "alex", "inbox")}; if it is a new house, create ${path.join(root, "owner", "inbox")}`);
		return OWNER_ID;
	}
	if (names.includes("owner")) throw new HouseFolderError(`house ${root} has ${legacy.join(" and ")} and owner/: owner/ is made by a start that found no alex/; to keep this house's id alex, move the messages in owner/inbox into alex/inbox and remove owner/; to keep owner, ${legacy.includes("alex/") ? "move the messages in alex/inbox into owner/inbox, then " : ""}move ${legacy.join(" and ")} out of the house`);
	return LEGACY_OWNER_ID;
}

/** The owner from bots.yaml's `owner` value and the folders of the house at `root`. */
export function parseOwner(raw: unknown, root: string): Owner {
	const id = ownerIdOf(root);
	let name: string | undefined;
	if (raw !== undefined && raw !== null) {
		if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("bots.yaml: owner must be a mapping with a name");
		for (const k of Object.keys(raw)) if (k !== "name") throw new Error(`bots.yaml: owner has an unknown field \`${k}\`; only name is set there`);
		const given = (raw as Record<string, unknown>).name;
		if (given !== undefined && given !== null) {
			if (typeof given !== "string") throw new Error("bots.yaml: owner.name must be text");
			const t = given.trim();
			// It goes into every prompt head: no quotes, braces, backticks, newlines or hidden characters.
			if (!t || [...t].length > 40 || hasHidden(t) || !NAME.test(t)) throw new Error("bots.yaml: owner.name must be 1 to 40 letters, digits, spaces, dots, apostrophes or hyphens, starting with a letter");
			name = t;
		}
	}
	if (name) return { id, name, named: true, why: id === LEGACY_OWNER_ID ? "legacy" : "new" };
	return id === LEGACY_OWNER_ID ? { id, name: "Alex", named: true, why: "legacy" } : { id, name: "the owner", named: false, why: "new" };
}

/** The owner of the house at `root`, reading only bots.yaml's `owner` key (loadConfig validates the rest). */
export function loadOwner(root: string): Owner {
	let text = "";
	try {
		text = fs.readFileSync(path.join(root, "bots.yaml"), "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
	const parsed = text.trim() ? YAML.parse(text) : undefined;
	return parseOwner(parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>).owner : undefined, root);
}

/** The name at the start of a sentence: "The owner", "Sam". */
export const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** The profile file in the house root. */
export const aboutName = (o: Pick<Owner, "id">): string => `about-${o.id}.md`;

/** "with bots_send" for a text that tells a persona to write to the owner: a persona can only type the id, so it is added where the name is not the id ("with bots_send (to: owner)"). */
export const reach = (o: Pick<Owner, "id" | "name">): string => (o.name.toLowerCase() === o.id ? "with bots_send" : `with bots_send (to: ${o.id})`);
