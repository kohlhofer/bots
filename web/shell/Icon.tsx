// The page's icons (the paths in icons.ts), drawn as React elements.
import { ICONS } from "../lib/index.ts";

export function Icon({ name, size = 20 }: { name: string; size?: number }) {
	return (
		<svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={name === "up" ? 2.4 : 2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
			<path d={ICONS[name]} />
		</svg>
	);
}
