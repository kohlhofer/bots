// The frame the controller (web/app/controller.ts paintFrame()) hands the shell when the address, the drawer or the sign-in changes, and the
// version the shell subscribes to. A paint is synchronous (flushSync): the code after it reads the DOM (the focus, a scroll to a message).
import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import type { Route } from "../lib/types.ts";
import type { Page } from "../pages.tsx";

export type Pane = "bots" | "feed" | "settings" | null;
export type Frame =
	| { signedIn: false; msg: string | null; signIn(token: string): Promise<void> }
	| {
			signedIn: true;
			r: Route;
			pane: Pane;
			page: Page;
			menuOpen: boolean;
			setMenu(open: boolean): void;
	  };

let frame: Frame | null = null;
let version = 0;
const subs = new Set<() => void>();

export function paint(next: Frame): void {
	frame = next;
	flushSync(() => {
		version++;
		for (const s of subs) s();
	});
}

const subscribe = (f: () => void) => {
	subs.add(f);
	return () => subs.delete(f);
};

/** The latest frame: the shell draws again when the controller paints a new one; the pages under it subscribe to their own data. */
export function useFrame(): Frame | null {
	useSyncExternalStore(subscribe, () => version);
	return frame;
}

export function resetForTest(): void {
	frame = null;
	version = 0;
}
