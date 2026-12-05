// A companion plugged into this computer: its USB serial port, where the firmware takes one JSON command per line and answers with a line that
// starts with @ (bots-companion, firmware/companion/companion.ino). Setting one up goes this way, so the Wi-Fi password and the device's token
// never cross the network. One command at a time: the port is opened, written, read and closed for each.
import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";

const run = promisify(execFile);

export type Usb = {
	/** The serial ports a companion may be on. */
	ports(): string[];
	/** Sends one command and waits for its answer, or undefined when none came. */
	command(port: string, cmd: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown> | undefined>;
};

/** Espressif's own USB serial on macOS and Linux. */
export function serialPorts(os: "darwin" | "linux" | "other", dev = "/dev"): string[] {
	let names: string[];
	try {
		names = fs.readdirSync(dev);
	} catch {
		return [];
	}
	const re = os === "darwin" ? /^cu\.usbmodem[0-9A-Za-z]+$/ : os === "linux" ? /^ttyACM\d+$/ : null;
	return re ? names.filter((n) => re.test(n)).sort().map((n) => `${dev}/${n}`) : [];
}

/** Reads `@{...}` answers out of the port's output; log lines between them are skipped. */
export function answers(text: string): Record<string, unknown>[] {
	const out: Record<string, unknown>[] = [];
	for (const line of text.split(/\r?\n/)) {
		if (!line.startsWith("@{")) continue;
		try {
			const o = JSON.parse(line.slice(1)) as unknown;
			if (o && typeof o === "object" && !Array.isArray(o)) out.push(o as Record<string, unknown>);
		} catch {}
	}
	return out;
}

let queue: Promise<unknown> = Promise.resolve();

export function systemUsb(os: "darwin" | "linux" | "other"): Usb {
	return {
		ports: () => serialPorts(os),
		command: (port, cmd, timeoutMs = 8000) => {
			const next = queue.then(() => exchange(os, port, cmd, timeoutMs));
			queue = next.catch(() => undefined);
			return next;
		},
	};
}

async function exchange(os: "darwin" | "linux" | "other", port: string, cmd: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown> | undefined> {
	if (!serialPorts(os).includes(port)) return undefined;
	// Raw, no echo, and no hang-up on close: closing must not reset the device.
	await run("stty", [os === "darwin" ? "-f" : "-F", port, "115200", "raw", "-echo", "-hupcl", "clocal"], { timeout: 5000 });
	const fd = fs.openSync(port, fs.constants.O_RDWR | fs.constants.O_NOCTTY | fs.constants.O_NONBLOCK);
	try {
		fs.writeSync(fd, `${JSON.stringify(cmd)}\n`);
		const chunk = Buffer.alloc(16384);
		let text = "";
		const end = Date.now() + timeoutMs;
		while (Date.now() < end) {
			let n = 0;
			try {
				n = fs.readSync(fd, chunk, 0, chunk.length, null);
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code !== "EAGAIN") throw e;
			}
			if (n > 0) {
				text += chunk.subarray(0, n).toString("utf8");
				const got = answers(text).find((a) => a.cmd === cmd.cmd);
				if (got) return got;
				if (text.length > 1_000_000) text = text.slice(-100_000);
			} else await new Promise((r) => setTimeout(r, 15));
		}
		return undefined;
	} finally {
		fs.closeSync(fd);
	}
}
