// A plugin's declarative page (docs/plugins.md, Declarative pages; API 9): the core draws a view the plugin's service answered, with the house's
// components (web/blocks), and no code of the plugin's runs in the page. A page in the sidebar, a Settings tab, and sections on Home and in a
// persona's chat. Each view is read when it is shown and again on the plugin's own events (web/plugins/host.ts, pluginEvent).
import type { ReactNode } from "react";
import { CardView } from "../blocks/Block.tsx";
import { Bar } from "../ui/Card.tsx";
import { runAction, usePluginView, usePluginViews } from "../data/queries.ts";
import type { PluginView } from "../../src/block.ts";
import type { PluginPage } from "../lib/types.ts";
import "../blocks/blocks.css";

/** The view drawn: its Card, with Buttons that run the plugin's actions where it is shown. */
function Drawn({ p, view, persona, path }: { p: PluginPage; view: NonNullable<PluginView>; persona: string | null; path: readonly string[] }) {
	return (
		<div className="bk pv">
			<CardView card={view} label={p.label} act={(b, text) => runAction(p.plugin, b, persona, path, text)} />
		</div>
	);
}

/** One view where a page shows it: loading, its error, nothing (`empty`), or the view. */
export function PluginViewBody({ p, persona = null, path = [], empty = null }: { p: PluginPage; persona?: string | null; path?: readonly string[]; empty?: ReactNode }) {
	const q = usePluginView(p, persona, path);
	if (q.error) return <div className="error-line">{q.error}</div>;
	if (!q.ready) return <p className="muted">Loading…</p>;
	if (!q.data) return <>{empty}</>;
	return <Drawn p={p} view={q.data} persona={persona} path={path} />;
}

/** A declarative page in the sidebar: the page's bar with its label, and its view. */
export function pluginViewParts(p: PluginPage, path: readonly string[]): { bar: ReactNode; main: ReactNode } {
	return {
		bar: <Bar title={p.label} />,
		main: (
			<main className="plugin-page">
				<PluginViewBody p={p} path={path} empty={<p className="empty">Nothing here right now.</p>} />
			</main>
		),
	};
}

/**
 * The declarative sections of a place (Home's Needs you, or a persona's chat), each under its page's label and only when its view has something:
 * `n` counts those drawn, so Home can say nothing needs you when none has. An error is drawn, so a broken section is seen.
 */
export function useViewSections(pages: readonly PluginPage[], place: "home" | "chat", persona: string | null = null): { nodes: ReactNode; n: number } {
	const shown = pages.filter((p) => p.place === place && p.query);
	const views = usePluginViews(shown, persona);
	const nodes: ReactNode[] = [];
	shown.forEach((p, i) => {
		const v = views[i];
		if (!v.error && !v.view) return;
		const body = v.error ? <div className="error-line">{v.error}</div> : <Drawn p={p} view={v.view!} persona={persona} path={[]} />;
		nodes.push(
			place === "home" ? (
				<section key={p.plugin + "/" + p.id} className="needs-group plugin-section plugin-home" aria-label={p.label}>
					<div className="group-head"><h3>{p.label}</h3></div>
					{body}
				</section>
			) : (
				<section key={p.plugin + "/" + p.id} className="plugin-section plugin-chat" aria-label={p.label}>
					<h2>{p.label}</h2>
					{body}
				</section>
			),
		);
	});
	return { nodes: <>{nodes}</>, n: nodes.length };
}
