// Files that travel with messages. A message's `attachments` frontmatter is a list of work/ paths; the owner's uploads land in
// work/uploads/<ulid>/<name>, typed by extension and checked against their first bytes. Everything is confined to work/.
import fs from "node:fs";
import path from "node:path";
import { confine, removeConfined, statConfined, ulid, writeConfined, type House } from "./house.ts";

export const MAX_ATTACHMENTS = 8;
export const MAX_UPLOAD = 20 * 1024 * 1024;

/** Every type an upload may have, by extension, with what it is served as. */
export const TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".heic": "image/heic",
	".pdf": "application/pdf",
	".txt": "text/plain; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
	".csv": "text/csv; charset=utf-8",
	".json": "application/json",
	".mp4": "video/mp4",
	".mov": "video/quicktime",
};
/** Images the model is given with the message (HEIC turned into JPEG first). */
export const VIEWABLE = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".heic"];
const TEXT = [".txt", ".md", ".csv", ".json"];

const ascii = (b: Buffer, from: number, to: number) => b.subarray(from, to).toString("latin1");

/** Whether the bytes are what the extension says: magic numbers for binaries, strict UTF-8 without NUL for text. */
export function sniff(ext: string, b: Buffer): boolean {
	switch (ext) {
		case ".png":
			return b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
		case ".jpg":
		case ".jpeg":
			return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
		case ".gif":
			return ascii(b, 0, 6) === "GIF87a" || ascii(b, 0, 6) === "GIF89a";
		case ".webp":
			return ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP";
		case ".heic":
			return ascii(b, 4, 8) === "ftyp" && ["heic", "heix", "hevc", "heim", "heis", "mif1", "msf1"].includes(ascii(b, 8, 12));
		case ".pdf":
			return ascii(b, 0, 5) === "%PDF-";
		case ".mp4":
			return ascii(b, 4, 8) === "ftyp";
		case ".mov":
			return ["ftyp", "moov", "wide", "free", "mdat", "skip"].includes(ascii(b, 4, 8));
		default:
			if (!TEXT.includes(ext) || b.includes(0)) return false;
			try {
				new TextDecoder("utf-8", { fatal: true }).decode(b);
				return true;
			} catch {
				return false;
			}
	}
}

/** An ASCII-safe file name: accents dropped, anything else outside [A-Za-z0-9._-] made `-`, at most 80 characters. */
export function safeName(given: string): string {
	const base = path.basename(String(given ?? "").replace(/\\/g, "/"));
	const ext = path.extname(base).toLowerCase();
	const stem = base
		.slice(0, base.length - path.extname(base).length)
		.normalize("NFKD")
		.replace(/[̀-ͯ]/g, "")
		.replace(/[^A-Za-z0-9._-]+/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^[.-]+|[.-]+$/g, "")
		.slice(0, 80 - ext.length);
	return `${stem || "file"}${ext}`;
}

/** Stores an upload in work/uploads/<ulid>/<name>; returns its work/ path or throws why it was refused. */
export function storeUpload(house: House, name: string, bytes: Buffer, now = Date.now()): string {
	const safe = safeName(name);
	const ext = path.extname(safe);
	if (!TYPES[ext]) throw new Error(`${ext || "a file without an extension"} is not taken; send ${Object.keys(TYPES).join(" ")}`);
	if (!bytes.length) throw new Error("the file is empty");
	if (bytes.length > MAX_UPLOAD) throw new Error(`the file is over ${MAX_UPLOAD / 1024 / 1024} MB`);
	if (!sniff(ext, bytes)) throw new Error(`the file is not a ${ext.slice(1)} file`);
	const rel = `uploads/${ulid(now)}/${safe}`;
	writeConfined(house, rel, bytes, { exclusive: true });
	return `work/${rel}`;
}

/**
 * A work/ path as `work/<inside>`, confined, of an existing regular file; throws why not. A check only: `abs` is for its
 * name and type, and the file is read with openConfined/readConfined (src/house.ts), never by `abs`.
 */
export function workFile(house: House, given: string): { shown: string; abs: string } {
	const abs = confine(house, given);
	const st = statConfined(house, given);
	if (!st) throw new Error(`${given} does not exist`);
	if (!st.isFile()) throw new Error(`${given} is not a file`);
	const work = fs.realpathSync(path.join(house.root, "work"));
	return { shown: `work/${path.relative(work, abs).split(path.sep).join("/")}`, abs };
}

/** A message's attachments, checked: a list of at most 8 existing files in work/, as `work/...` paths without repeats. */
export function checkAttachments(house: House, list: unknown): string[] {
	if (list === undefined || list === null) return [];
	if (!Array.isArray(list) || list.some((p) => typeof p !== "string")) throw new Error("attachments must be a list of work/ paths");
	if (list.length > MAX_ATTACHMENTS) throw new Error(`at most ${MAX_ATTACHMENTS} attachments`);
	return [...new Set(list.map((p) => workFile(house, p).shown))];
}

/** How the prompt names an attachment: its path and what the persona can do with it. */
export function describeAttachment(shown: string, imageNo?: number): string {
	const ext = path.extname(shown).toLowerCase();
	if (imageNo !== undefined) return `${shown} (image ${imageNo} of those given to you with this prompt)`;
	if (VIEWABLE.includes(ext)) return `${shown} (image)`;
	if (TEXT.includes(ext)) return `${shown} (text: read it with read_file)`;
	if (ext === ".pdf") return `${shown} (PDF)`;
	if (ext === ".mp4" || ext === ".mov") return `${shown} (video)`;
	return shown;
}

/** Images given to the model with one run's prompt, at most. */
export const MAX_INPUT_IMAGES = 8;

/** An upload nobody sent is left this long before the sweep may remove it. */
export const UPLOAD_KEEP_MS = 30 * 24 * 3600 * 1000;
const SWEEP_MAX_CANDIDATES = 1000;
const SWEEP_MAX_TEXTS = 50_000;
const SWEEP_MAX_TEXT = 8 * 1024 * 1024;
const SWEEP_TEXT = [".md", ".txt", ".csv", ".json", ".jsonl", ".yaml", ".yml", ".py", ".js", ".ts", ".sh", ".html", ".xml", ".toml"];

/**
 * Removes uploads (work/uploads/<ulid>/<file>) older than UPLOAD_KEEP_MS that nothing names: the folder's id appears in no
 * message (inbox/ or inbox/done/ of any persona or alex, attachments or body), in no persona's memory.md, memory.prev.md or memory.archive.md
 * and in no text file elsewhere in work/. It fails closed: anything it cannot read, or too much to read, ends the sweep
 * with nothing removed. Never follows a link; only a regular file directly inside a ulid folder is removed (then the
 * folder, if empty). Returns how many files it removed.
 */
export function sweepUploads(house: House, now = Date.now(), log: (line: string) => void = () => {}): number {
	const uploads = path.join(house.root, "work", "uploads");
	const cand = new Map<string, string[]>(); // lowercase ulid -> files
	try {
		for (const d of fs.readdirSync(uploads, { withFileTypes: true })) {
			if (!d.isDirectory() || !/^[0-9A-Z]{26}$/.test(d.name)) continue;
			const dir = path.join(uploads, d.name);
			const files: string[] = [];
			for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
				if (!f.isFile()) continue;
				const p = path.join(dir, f.name);
				if (now - fs.lstatSync(p).mtimeMs >= UPLOAD_KEEP_MS && now - fs.lstatSync(dir).mtimeMs >= UPLOAD_KEEP_MS) files.push(p);
			}
			if (files.length) cand.set(d.name.toLowerCase(), files);
			if (cand.size >= SWEEP_MAX_CANDIDATES) break;
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") log(`SWEEP uploads not read: ${(err as Error).message}`);
		return 0;
	}
	if (!cand.size) return 0;

	let texts = 0;
	const seen = (p: string): void => {
		const st = fs.lstatSync(p);
		if (!st.isFile()) return;
		if (st.size > SWEEP_MAX_TEXT || ++texts > SWEEP_MAX_TEXTS) throw new Error("too much to check");
		const text = fs.readFileSync(p, "utf8").toLowerCase();
		for (const id of [...cand.keys()]) if (text.includes(id)) cand.delete(id);
	};
	const names = (dir: string): string[] => {
		try {
			return fs.readdirSync(dir);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw err;
		}
	};
	const walk = (dir: string, top: boolean): void => {
		for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
			if (top && e.name === "uploads") continue;
			if (e.isDirectory()) walk(path.join(dir, e.name), false);
			else if (e.isFile() && SWEEP_TEXT.includes(path.extname(e.name).toLowerCase())) seen(path.join(dir, e.name));
		}
	};
	try {
		const owners = [house.owner.id, ...names(path.join(house.root, "personas"))];
		for (const who of owners) {
			const inbox = house.inbox(who);
			for (const dir of [inbox, path.join(inbox, "done")]) for (const n of names(dir)) if (n.endsWith(".md")) seen(path.join(dir, n));
			if (who !== house.owner.id) for (const m of ["memory.md", "memory.prev.md", "memory.archive.md"]) if (names(house.personaDir(who)).includes(m)) seen(path.join(house.personaDir(who), m));
		}
		walk(path.join(house.root, "work"), true);
	} catch (err) {
		log(`SWEEP uploads kept, references not checked: ${(err as Error).message}`);
		return 0;
	}

	let removed = 0;
	for (const files of cand.values()) {
		for (const p of files) {
			try {
				removeConfined(house, path.relative(path.join(house.root, "work"), p));
				removed++;
				log(`SWEEP upload removed: ${path.relative(house.root, p)}`);
			} catch (err) {
				log(`SWEEP upload ${p} not removed: ${(err as Error).message}`);
			}
		}
		try {
			removeConfined(house, path.relative(path.join(house.root, "work"), path.dirname(files[0]!)), true);
		} catch {}
	}
	return removed;
}
