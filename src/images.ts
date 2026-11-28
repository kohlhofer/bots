// The one place that shows a file to the model: an image under the limits the model takes, decoded and re-encoded by Photon.
// Core, not a tool: the runtime (message attachments), the browser tool and the plugins (through env.image) all use it.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { readConfined, type House } from "./house.ts";
import { host, type Os } from "./platform.ts";

/** HEIC is turned into JPEG with sips; the one program this file runs. */
const sips = (abs: string, out: string): Promise<boolean> =>
	new Promise((resolve) => {
		execFile("/usr/bin/sips", ["-s", "format", "jpeg", abs, "--out", out], { maxBuffer: 4 * 1024 * 1024, timeout: 60_000 }, (err) => resolve(!err));
	});

/** Image types the model takes inline, by extension. */
export const IMAGE_MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
/** What the model is shown of an image: at most 1536 px a side and 3 MB of base64 (about 2 MP). */
const VIEW = { maxWidth: 1536, maxHeight: 1536, maxBytes: 3 * 1024 * 1024 };
/** Files read for viewing: anything larger is refused before it is decoded. */
const MAX_VIEW_FILE = 40 * 1024 * 1024;

let images: Promise<ImageProcessor> | undefined;

/**
 * An image file as image content the model can take, scaled and re-encoded by Photon to fit VIEW; HEIC is turned into
 * JPEG with sips first (on a Mac only). Undefined when it is not an image or cannot be decoded. For a file outside the
 * house (a temp file a tool made); a file in work/ goes through workImage, which opens it confined.
 */
export async function imageContent(abs: string, on: Os = host().os): Promise<ImageContent | undefined> {
	if (!IMAGE_MIME[path.extname(abs).toLowerCase()] && path.extname(abs).toLowerCase() !== ".heic") return undefined;
	let bytes: Buffer;
	try {
		// O_NONBLOCK: a FIFO would otherwise block this open, and the runtime's only thread with it.
		const fd = fs.openSync(abs, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
		try {
			const st = fs.fstatSync(fd);
			if (!st.isFile() || st.size > MAX_VIEW_FILE) return undefined;
			bytes = fs.readFileSync(fd);
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return undefined;
	}
	return imageBytes(bytes, path.extname(abs), on);
}

/** A file in work/ as image content (see imageContent), read through readConfined: no symlink on the way, and no swap between a check and the read. */
export async function workImage(house: House, rel: string, on: Os = host().os): Promise<ImageContent | undefined> {
	const ext = path.extname(rel).toLowerCase();
	if (!IMAGE_MIME[ext] && ext !== ".heic") return undefined;
	let bytes: Buffer;
	try {
		bytes = readConfined(house, rel, MAX_VIEW_FILE);
	} catch {
		return undefined;
	}
	return imageBytes(bytes, ext, on);
}

/** An image's bytes, typed by `ext`, as image content. A HEIC is copied to a private temp folder for sips, never converted where it was found. */
export async function imageBytes(held: Uint8Array, ext: string, on: Os = host().os): Promise<ImageContent | undefined> {
	ext = ext.toLowerCase();
	let mime = IMAGE_MIME[ext];
	let bytes: Uint8Array;
	try {
		// sips is a Mac's: elsewhere a HEIC is not shown (no conversion is tried), and the default is the real computer.
		if (!mime && ext === ".heic") {
			if (on !== "darwin") return undefined;
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bots-view-"));
			try {
				const src = path.join(dir, "in.heic");
				const out = path.join(dir, "out.jpg");
				fs.writeFileSync(src, held, { mode: 0o600 });
				if (!(await sips(src, out))) return undefined;
				bytes = fs.readFileSync(out);
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
			mime = "image/jpeg";
		} else if (mime) bytes = held;
		else return undefined;
	} catch {
		return undefined;
	}
	images ??= createNodePhotonImages();
	// A copy: Photon's worker takes the bytes' buffer, and a small Buffer shares Node's pool, which cannot be moved.
	const prepared = await (await images).prepare(new Uint8Array(bytes), mime, VIEW);
	return prepared ? { type: "image", data: prepared.data, mimeType: prepared.mimeType } : undefined;
}
