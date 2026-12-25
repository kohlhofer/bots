// `bots uninstall`: takes away what install/install.sh and `bots service install` put on this computer, after listing it and asking: the login
// agent, the `bots` command, the line in the shell's profile, the app folder (every release and Node) and the log. The house stays, unless
// --delete-house names it too, and so do ~/.config/bots (the token, keys and sign-ins, which every house of this user shares) and the
// connections' secrets: the last lines say where they are. Only an installed copy has all that; a git clone is told what to do instead.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { agentFile, DEFAULT_LABEL, serviceCommand, type ServiceEnv } from "./service.ts";

/** What the installer ends its line in a profile with. */
const PATH_MARK = "# added by the bots installer";
const PROFILES = [".zprofile", ".bash_profile", ".profile"];

export type UninstallIo = {
	/** Asks a question in the terminal; undefined when nobody is there to answer. */
	ask?: (question: string) => Promise<string>;
};

const askReal = (): UninstallIo["ask"] =>
	process.stdin.isTTY
		? async (q) => {
				const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
				try {
					return await rl.question(q);
				} finally {
					rl.close();
				}
			}
		: undefined;

const read = (p: string): string | undefined => {
	try {
		return fs.readFileSync(p, "utf8");
	} catch {
		return undefined;
	}
};

/** Why `house` is not a folder this command deletes, or undefined when it is a house of its own. */
export function houseProblem(house: string, home: string): string | undefined {
	let real: string;
	try {
		if (fs.lstatSync(house).isSymbolicLink()) return `${house} is a link to another folder. Delete that folder yourself.`;
		real = fs.realpathSync(house);
	} catch {
		return `There is no house at ${house}.`;
	}
	const inside = (outer: string, inner: string) => inner === outer || inner.startsWith(outer.endsWith(path.sep) ? outer : outer + path.sep);
	if (inside(real, fs.realpathSync(home))) return `${house} holds your home folder, so it is not deleted.`;
	if (!fs.existsSync(path.join(real, "bots.yaml"))) return `${house} has no bots.yaml, so it does not look like a house and is not deleted.`;
	return undefined;
}

/** A profile without the installer's line (and the empty line it wrote before it), or undefined when the line is not there. */
export function withoutPathLine(text: string): string | undefined {
	const lines = text.split("\n");
	const at = lines.findIndex((l) => l.trimEnd().endsWith(PATH_MARK));
	if (at < 0) return undefined;
	lines.splice(at, 1);
	if (at > 0 && lines[at - 1] === "") lines.splice(at - 1, 1);
	return lines.join("\n");
}

export async function uninstallCommand(args: string[], e: ServiceEnv, io: UninstallIo = { ask: askReal() }): Promise<number> {
	const bad = args.filter((a) => a !== "--yes" && a !== "--delete-house");
	if (bad.length) return e.err("usage: bots uninstall [--yes] [--delete-house]"), 64;
	const yes = args.includes("--yes");
	const deleteHouse = args.includes("--delete-house");
	if (e.copy.kind !== "installed") return e.err(`This copy of bots (${e.copy.dir}) was not made by the installer. bots service uninstall removes its login agent; then delete the folder yourself.`), 1;
	const root = e.copy.root;
	// The one folder deleted whole: it must be what the installer makes, whatever BOTS_APP_ROOT once said.
	if (!fs.existsSync(path.join(root, "versions")) || !fs.existsSync(path.join(root, "bin", "launch"))) return e.err(`${root} does not look like the folder the installer makes, so nothing was removed.`), 1;
	const house = e.env.BOTS_HOUSE ?? path.join(e.home, "Bots");
	if (deleteHouse) {
		const why = houseProblem(house, e.home);
		if (why) return e.err(`${why} Nothing was removed.`), 1;
	}

	const agent = agentFile(e.home, e.platform, e.env.BOTS_SERVICE_LABEL || DEFAULT_LABEL);
	const command = path.join(e.home, ".local", "bin", "bots");
	const ours = read(command)?.includes(`"${root}/bin/bots"`) ?? false;
	const profiles = PROFILES.map((f) => path.join(e.home, f)).filter((f) => withoutPathLine(read(f) ?? "") !== undefined);
	const logs = e.platform === "darwin" ? ["bots.log", "bots.log.1"].map((f) => path.join(e.home, "Library", "Logs", f)).filter((f) => fs.existsSync(f)) : [];
	e.out("This removes bots from this computer:");
	if (fs.existsSync(agent)) e.out(`  the login agent       ${agent} (bots stops)`);
	if (ours) e.out(`  the bots command      ${command}`);
	for (const f of profiles) e.out(`  its line in           ${f}`);
	e.out(`  the app folder        ${root} (every version, and the Node it brought)`);
	for (const f of logs) e.out(`  the log               ${f}`);
	if (deleteHouse) e.out(`  YOUR HOUSE            ${house} (your personas, their memory and every conversation; there is no way back)`);
	e.out("It leaves:");
	if (!deleteHouse) e.out(`  your house            ${house}`);
	e.out(`  keys and sign-ins     ${path.join(e.home, ".config", "bots")} (and your connections' secrets${e.platform === "darwin" ? ", in the Keychain" : ""})`);

	if (!yes) {
		if (!io.ask) return e.err("Nothing was removed: nobody is at this terminal to answer. Run it in a terminal, or add --yes."), 1;
		const word = deleteHouse ? "delete my house" : "yes";
		if ((await io.ask(`Type ${word} to go on: `)).trim() !== word) {
			e.out("Nothing was removed.");
			return 1;
		}
	}

	if (fs.existsSync(agent)) {
		const code = await serviceCommand(["uninstall"], e);
		if (code !== 0) return code;
	}
	// Runs are saved as bots stops; its files go only once it is gone.
	for (let i = 0; i < 40 && (await e.listening(e.port)); i++) await e.sleep(250);
	if (await e.listening(e.port)) return e.err(`Something still answers on port ${e.port}, most likely bots started in a terminal. Stop it there (Ctrl-C), then run bots uninstall again. Its files are still here.`), 1;
	if (ours) fs.rmSync(command, { force: true });
	for (const f of profiles) {
		const text = withoutPathLine(read(f) ?? "");
		if (text === undefined) continue;
		// Written in place: a profile may be a link into a folder of dotfiles.
		if (text.trim()) fs.writeFileSync(f, text);
		else fs.rmSync(f, { force: true });
	}
	for (const f of logs) fs.rmSync(f, { force: true });
	if (deleteHouse) fs.rmSync(house, { recursive: true, force: true });
	fs.rmSync(root, { recursive: true, force: true });
	e.out(`Removed bots.${deleteHouse ? "" : ` Your house is still in ${house}; installing bots again picks it up.`}`);
	if (e.platform === "darwin") e.out("If you use Bots.app, drag it from Applications to the Trash.");
	return 0;
}
