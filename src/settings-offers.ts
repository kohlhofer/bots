// The bundled plugins that have Settings fields (PluginConfig.settings), read from bots' own checkout once: their code is part of bots, and
// nothing is started. The Settings page offers one whose key is absent and that is not off, so its required fields turn it on, and the admin's
// settings tools see the same fields the page does.
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Plugin } from "./plugin-api.ts";
import { BUNDLED } from "./plugin.ts";
import { pluginFields, type PluginField } from "./settings-fields.ts";
import { realOr } from "./shell-box.ts";

export type Offer = { name: string; dir: string; plugin: Plugin & { config: NonNullable<Plugin["config"]> } };

let bundled: Offer[] | undefined;
let reading: Promise<Offer[]> | undefined;

/** Reads the bundled plugins once; later calls get the same list. */
export function bundledOffers(): Promise<Offer[]> {
	reading ??= (async () => {
		const out: Offer[] = [];
		for (const b of BUNDLED) {
			if (b.key === undefined) continue;
			try {
				const p = (await import(pathToFileURL(path.join(b.dir, "index.ts")).href)).default as Plugin | undefined;
				if (p?.config?.settings?.length && p.config.key === b.key) out.push({ name: p.name, dir: b.dir, plugin: p as Offer["plugin"] });
			} catch {}
		}
		bundled = out;
		return out;
	})();
	return reading;
}

type Loaded = { active: readonly { name: string; plugin: { config?: Plugin["config"]; description?: string } }[] };

/** The bundled plugins offered now: read already (bundledOffers), not loaded, and not turned off. */
export function offered(plugins: Loaded, pluginsOff: readonly string[] | undefined): Offer[] {
	const off = new Set((pluginsOff ?? []).map((p) => realOr(p)));
	return (bundled ?? []).filter((o) => !plugins.active.some((a) => a.name === o.name) && !off.has(realOr(o.dir)));
}

/** Every plugin setting the page writes: the loaded plugins', then the offered ones'. */
export function settingFields(plugins: Loaded, pluginsOff: readonly string[] | undefined): PluginField[] {
	return pluginFields([...plugins.active, ...offered(plugins, pluginsOff)]);
}
