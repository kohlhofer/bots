// Which computer this is, and what bots does not run on it. Only macOS has the limits bots states for a shell command and a build
// (Seatbelt through srt, and the exec hook); on Linux the sandbox's own mode does not give the same ones (docs/linux.md), so the two are
// reported unavailable there, with a named reason, rather than run weaker. The host is a value: code takes it as a parameter and tests
// hand it a Linux one; nothing but `host()`'s defaults reads process.platform.
export type Os = "darwin" | "linux" | "other";
export type Host = { os: Os; arch: string };

/** This computer, or the one given (a test). Everything that is neither macOS nor Linux is "other". */
export function host(platform: string = process.platform, arch: string = process.arch): Host {
	return { os: platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : "other", arch };
}

/** Why a shell on this computer and a build do not run off a Mac. The wording is the owner's; a persona is told it with `Do not retry` and who to tell, where each sentence is used. */
export const NOT_HERE: Record<"linux" | "other", { shell: string; build: string }> = {
	linux: {
		shell: "Shell commands need macOS for now, because on Linux the sandbox would not hold the limits bots states, and a shell in a container is not available on Linux either.",
		build: "Code changes need macOS for now, because on Linux the build sandbox would read more than bots states.",
	},
	other: {
		shell: "Shell commands on this computer need macOS. A shell in a container is not available here either.",
		build: "Code changes need macOS.",
	},
};

/** Why `shell` or `build` cannot run on this computer, or undefined: always undefined on a Mac, so nothing about a Mac changes. */
export function hostUnavailable(what: "shell" | "build", h: Host): string | undefined {
	return h.os === "darwin" ? undefined : NOT_HERE[h.os][what];
}

/** The same, for the owner's own pages (Setup, a refused change): on Linux it says where the reason is written. A persona is told the plain sentence. */
export function ownerUnavailable(what: "shell" | "build", h: Host): string | undefined {
	const why = hostUnavailable(what, h);
	return why && h.os === "linux" ? `${why} docs/linux.md says why.` : why;
}
