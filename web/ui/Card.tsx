// The pieces a page of cards is made of : a titled card, a row of a label and its value, a row of
// tabs that are links, and the bar over a page.
import type { ReactNode } from "react";
import { Pill } from "./Pill.tsx";

/** A card: a titled panel, with a word or an action at the right of its title. */
export function Card({ title, aside, children }: { title: string; aside?: ReactNode; children?: ReactNode }) {
	return (
		<section className="set-card" aria-label={title}>
			<div className="set-card-h"><h2>{title}</h2>{typeof aside === "string" ? (aside ? <span className="sub">{aside}</span> : null) : aside ?? null}</div>
			{children}
		</section>
	);
}

/** A row: what it is on the left, its value on the right. */
export const Row = ({ k, children }: { k: ReactNode; children?: ReactNode }) => (
	<div className="set-row"><div className="k">{k}</div><div className="v">{children}</div></div>
);

/** A row of tabs, each a link: [id, label, href, mark]. */
export function TabsNav({ label, tabs, on }: { label: string; tabs: [string, string, string, ReactNode?][]; on: string }) {
	return (
		<nav className="set-tabs" aria-label={label}>
			<Pill />
			{tabs.map(([id, text, href, mark]) => (
				<a key={id} href={href} className={"set-tab" + (on === id ? " on" : "")} aria-current={on === id ? "page" : undefined}>{text}{mark || null}</a>
			))}
		</nav>
	);
}

/** The bar over a page: who or what it is about, its title, a line under it, and its actions at the right. */
export function Bar({ lead, title, line, acts, live }: { lead?: ReactNode; title: ReactNode; line?: ReactNode; acts?: ReactNode; live?: boolean }) {
	return (
		<div className={"bar" + (live ? " live" : "") + (line || acts ? "" : " plain")}>
			<div className="row">
				{lead ? <span className="bar-who">{lead}</span> : null}
				<div className="t"><h1>{title}</h1>{line ? <div className="line">{line}</div> : null}</div>
				{acts ? <div className="acts">{acts}</div> : null}
			</div>
		</div>
	);
}

/** A muted line under a row's value. */
export const Sub = ({ children, nest, ...rest }: { children: ReactNode; nest?: boolean; id?: string; role?: string; style?: React.CSSProperties }) => (
	<span className={"sub" + (nest ? " nest" : "")} {...rest}>{children}</span>
);
