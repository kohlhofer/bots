// A navigation plugin can arrange existing links, attach handlers and offer a control.
import type { AnchorHTMLAttributes, ReactNode } from "react";
import { useHouse, type House } from "../data/queries.ts";
import { Slot } from "../plugins/Slot.tsx";

type Link = { id: string; name: string };
type Draw<T> = (items: T[], attrs: (id: string) => AnchorHTMLAttributes<HTMLAnchorElement>, control: ReactNode) => ReactNode;
export function Navigation<T extends Link>({ menu, items, children }: { menu: string; items: T[]; children: Draw<T> }) {
	const { messages, runs } = useHouse();
	return <Slot place="navigation" menu={menu} items={items} messages={messages} runs={runs}
		render={children} fallback={children(items, () => ({}), null)} />;
}

type Bot = Link & { persona: House["personas"][number] | null };
export function BotLinks({ house, children }: { house: House; children: Draw<Bot> }) {
	const items: Bot[] = house.personas.map((p) => ({ id: p.id, name: p.name || p.id, persona: p }));
	for (const id of Object.keys(house.errors)) if (!items.some((p) => p.id === id)) items.push({ id, name: id, persona: null });
	return <Navigation menu="bots" items={items}>{children}</Navigation>;
}
