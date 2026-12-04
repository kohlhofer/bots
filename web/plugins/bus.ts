// The plugins' own events (`<plugin>.<type>`, HouseEnv.emit) for the pages written with the SDK (web/plugins/sdk.tsx): the host (host.ts)
// hands each event here, and a page's useEvent() listens. Plain module, no React, so the host stays free of it.
type Listener = (ev: { type: string; data: unknown }) => void;
const listeners = new Map<string, Set<Listener>>();

/** Listens to one plugin's events; the returned function stops it. */
export function listen(plugin: string, fn: Listener): () => void {
	let set = listeners.get(plugin);
	if (!set) listeners.set(plugin, (set = new Set()));
	set.add(fn);
	return () => { set!.delete(fn); };
}

/** One plugin's event, the type after the plugin's name, to each page listening. A page's own trouble stays its own. */
export function emit(plugin: string, ev: { type: string; data: unknown }) {
	for (const fn of listeners.get(plugin) ?? []) {
		try { fn(ev); } catch { /* a page's own trouble */ }
	}
}

export function resetForTest() { listeners.clear(); }
