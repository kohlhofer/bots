// How a program on this computer finds out that what listens on bots' port is bots before it shows it the token: it sends 32 random bytes to
// GET /api/prove?nonce=<64 hex>, and only a process that holds the token can answer with this HMAC of them. The port is in it, so another
// program on the port cannot pass the question on to a bots that listens elsewhere. Bots.app asks this before it signs in
// (mac/Sources/Bots/Client.swift), and the command line before it sends anything with the token (src/cli.ts).
import { createHmac, randomBytes } from "node:crypto";

export const NONCE = /^[0-9a-f]{64}$/;

export const proofOf = (token: string, port: number, nonce: string): string => createHmac("sha256", token).update(`bots-prove-v1:${port}:${nonce}`).digest("hex");

/** Throws unless what answers on `port` of this computer holds `token`. Nothing of the token is sent. */
export async function checkListener(token: string, port: number): Promise<void> {
	const nonce = randomBytes(32).toString("hex");
	const res = await fetch(`http://127.0.0.1:${port}/api/prove?nonce=${nonce}`, { redirect: "error" });
	const proof = ((await res.json().catch(() => null)) as { proof?: unknown } | null)?.proof;
	if (proof !== proofOf(token, port, nonce)) throw new Error(`something answers on port ${port}, but it could not show that it is your bots, so your token was not sent. If you just updated bots, restart it. Otherwise another program has the port, or bots runs with another token.`);
}
