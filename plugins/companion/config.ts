// The `companion:` block of bots.yaml: turns companions on and says the port they reach bots on. `companion: {}` is enough; the port defaults to 7767.
export type CompanionSettings = { port: number };

export const DEFAULT_PORT = 7767;
const KEYS = new Set(["port"]);

export function parseCompanionBlock(raw: unknown, file: string): CompanionSettings {
	if (raw === null || raw === undefined) return { port: DEFAULT_PORT };
	if (typeof raw !== "object" || Array.isArray(raw)) throw new Error(`parsing ${file}: companion must be a mapping`);
	const o = raw as Record<string, unknown>;
	for (const k of Object.keys(o)) if (!KEYS.has(k)) throw new Error(`parsing ${file}: unknown field \`companion.${k}\``);
	const port = o.port ?? DEFAULT_PORT;
	if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`parsing ${file}: companion.port must be a whole number from 1024 to 65535`);
	return { port };
}
