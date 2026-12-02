// imagegen and videogen: the owner's CLIs for the image and video server of the computer bots runs on (~/.local/bin, documented in
// ~/.pi/agent/skills/{imagegen,videogen}/SKILL.md), run with a fixed binary and validated arguments. The output is
// always forced into the persona's own folder, work/<persona>/images/ or work/<persona>/video/, never ~/Pictures. The
// output path is memoized before the CLI runs; a rerun after a crash that finds the file returns it instead of making
// another.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ImageContent } from "@earendil-works/pi-ai";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { arr, bool, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { PluginEnv } from "../../src/plugin-api.ts";
import { host } from "../../src/platform.ts";
import { escapeControls, HIDDEN } from "../../src/text.ts";
import { exec, HOME, runOf } from "./exec.ts";

export const bins = {
	imagegen: () => process.env.BOTS_IMAGEGEN_BIN ?? path.join(HOME, ".local", "bin", "imagegen"),
	videogen: () => process.env.BOTS_VIDEOGEN_BIN ?? path.join(HOME, ".local", "bin", "videogen"),
	// Homebrew's on a Mac; elsewhere the first of the usual places that exists (a path that does not is "no ffmpeg", which the contact sheet reads as none).
	ffmpeg: () => process.env.BOTS_FFMPEG_BIN ?? (host().os === "darwin" ? "/opt/homebrew/bin/ffmpeg" : ["/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg"].find((p) => fs.existsSync(p)) ?? "/usr/bin/ffmpeg"),
};

/** What the CLIs get: HOME, TMPDIR and a PATH with ~/.local/bin (videogen shot runs imagegen) and Homebrew (ffmpeg). */
export function childEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { HOME, PATH: `${path.join(HOME, ".local", "bin")}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`, LANG: "en_US.UTF-8" };
	if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
	return env;
}

/** A short ASCII name from a prompt: lowercase words joined by -, at most 40 characters. */
export function slug(prompt: string): string {
	const s = prompt
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+/, "")
		.slice(0, 40)
		.replace(/-+$/, "");
	return s || "untitled";
}

/** The last non-empty line of the CLI's output: its one-line failure, or the path it printed. */
const lastLine = (s: string) =>
	s
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean)
		.at(-1) ?? "";

/** Input images are read up to this size. */
const MAX_INPUT = 64 * 1024 * 1024;

/**
 * A private folder (mode 700, outside the house) for what the CLIs read and write. A CLI opens what it is given by path,
 * and a persona's shell can swap a folder in work/ for a symlink at any time, so no CLI is ever handed a work/ path:
 * inputs are copied here through env.readFile and the output goes into work/ through env.writeFile.
 */
async function withScratch<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bots-media-"));
	try {
		return await fn(dir);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

/** An input image the model named: confined to work/, an existing file of an image type, copied into `dir`. Returns the copy's path. */
export function inputImage(env: PluginEnv, rel: string, types: string[], dir: string): string {
	env.confine(rel);
	const st = env.stat(rel);
	if (!st) throw new Error(`${rel} does not exist`);
	if (!st.isFile()) throw new Error(`${rel} is not a file`);
	const ext = path.extname(rel).toLowerCase();
	if (!types.includes(ext)) throw new Error(`${rel} is not ${types.join(", ")}`);
	const copy = path.join(dir, `in-${env.ulid()}${ext}`);
	fs.writeFileSync(copy, env.readFile(rel, MAX_INPUT), { mode: 0o600, flag: "wx" });
	return copy;
}

type Out = { rel: string; abs: string; part: string; existed: boolean };

/**
 * The output file of this call: `work/<persona>/<kind>/<ulid>-<slug>.<ext>`, memoized before anything runs, so a rerun
 * after a crash finds the same path; `existed` when an earlier attempt already made it.
 */
async function output(env: PluginEnv, api: ToolExecutionApi, context: Context, me: string, kind: "images" | "video", prompt: string, ext: string, dir: string): Promise<Out> {
	if (me.toLowerCase() === "workers") throw new Error("work/workers/ belongs to the workers");
	const rel = await api.memo<string>("output", `${me}/${kind}/${env.ulid()}-${slug(prompt)}.${ext}`, context);
	const abs = env.confine(rel);
	const st = env.stat(rel);
	const existed = !!st && st.isFile() && st.size > 0;
	// The CLI writes into the private folder; only a whole result is written into work/, by env.writeFile.
	const part = path.join(dir, `out.part.${ext}`);
	return { rel, abs, part, existed };
}

/**
 * Runs the CLI, which writes `out.part`, and moves the result into place. Its output on success, else the one line
 * that says why not.
 */
async function make(env: PluginEnv, bin: string, argv: string[], out: Out, timeoutMs: number, signal: AbortSignal | undefined): Promise<{ error: string } | { output: string }> {
	fs.rmSync(out.part, { force: true });
	const r = await exec(bin, argv, { timeout: timeoutMs, signal, env: childEnv() });
	const ok = !r.error && fs.existsSync(out.part) && fs.statSync(out.part).size > 0;
	if (!ok) {
		fs.rmSync(out.part, { force: true });
		const why =
			r.error?.name === "AbortError"
				? "aborted"
				: r.error && (r.error as { killed?: boolean }).killed
					? `timed out after ${Math.round(timeoutMs / 60_000)} min`
					: lastLine(`${r.stdout}\n${r.stderr}`) || r.error?.message || "nothing was written";
		return { error: escapeControls(why) };
	}
	env.writeFile(out.rel, fs.readFileSync(out.part));
	// Test hook for the rerun test: hold after the file is in place, before the result is committed.
	if (process.env.BOTS_TEST_MEDIA_PAUSE)
		await new Promise<void>((resolve) => {
			const t = setTimeout(resolve, Number(process.env.BOTS_TEST_MEDIA_PAUSE) * 1000);
			signal?.addEventListener("abort", () => (clearTimeout(t), resolve()));
		});
	if (signal?.aborted) throw new Error("aborted");
	return { output: `${r.stdout}\n${r.stderr}` };
}

/** A prompt as the CLI gets it: one paragraph of plain text, no controls. */
function cleanPrompt(raw: unknown, what = "prompt"): string {
	const p = String(raw ?? "")
		.replace(/\s+/g, " ")
		.trim();
	if (!p) throw new Error(`the ${what} is empty`);
	if (p.length > 4000) throw new Error(`keep the ${what} under 4000 characters`);
	if (HIDDEN.test(p)) throw new Error(`the ${what} has control or bidi characters`);
	return p;
}

export function mediaTools(env: PluginEnv) {
	const { text } = env;
	const refused = (why: string) => ({ ...text(`Not made: ${why}.`), isError: true });
	const imagegen = defineTool({
		name: "imagegen",
		description:
			"Make or edit an image on the computer bots runs on (Qwen-Image-2.1). action gen: prompt describes subject, setting, light and style in plain sentences (say what you want; no negative prompt; short text renders well); model turbo (default, about 15 s) or premium (photoreal, about 80 s, up to 2 min more when cold); aspect square (default), landscape or portrait; seed reproduces a result. action edit: images are work/ paths (the first is edited, the rest are references the prompt can name) and prompt is an instruction, e.g. 'make the bike blue, keep everything else'. The PNG is saved in work/<you>/images/ and shown to you: look at it and describe what you made. To show it to someone, pass its path in bots_send attachments. A failure is one line: report it, do not retry in a loop.",
		parameters: obj({
			action: oneOf(["gen", "edit"] as const),
			prompt: str({ description: "gen: the image to make. edit: the change to make." }),
			model: opt(oneOf(["turbo", "premium"] as const, { description: "gen only. Default turbo." })),
			aspect: opt(oneOf(["square", "landscape", "portrait"] as const, { description: "gen only. Default square." })),
			images: opt(arr(str(), { description: "edit only: 1 to 4 image paths in work/, png, jpg or webp." })),
			seed: opt(num({ description: "A seed, to reproduce or vary a result." })),
		}),
		replay: "safe",
		execute: async (args, api, context) => withScratch(async (dir) => {
			const caller = await env.caller(api, context);
			const me = caller.kind === "persona" ? caller.persona : undefined;
			if (!me) return refused("workers do not make images");
			const bin = bins.imagegen();
			if (!fs.existsSync(bin)) return refused("imagegen is not installed on this machine");
			let prompt: string;
			const inputs: string[] = [];
			try {
				prompt = cleanPrompt(args.prompt);
				if (args.action === "edit") {
					const list = args.images ?? [];
					if (!list.length) throw new Error("edit needs images: the work/ path of the image to edit");
					if (list.length > 4) throw new Error("at most 4 images");
					for (const p of list) inputs.push(inputImage(env, String(p), [".png", ".jpg", ".jpeg", ".webp"], dir));
				} else if (args.images?.length) throw new Error("images are for edit; gen makes a new image from the prompt");
			} catch (err) {
				return refused((err as Error).message);
			}
			const seed = args.seed === undefined ? undefined : Math.trunc(args.seed);
			if (seed !== undefined && !(seed >= 0 && seed < 2 ** 32)) return refused("seed must be a whole number from 0");
			let out: Out;
			try {
				out = await output(env, api, context, me, "images", prompt, "png", dir);
			} catch (err) {
				return refused((err as Error).message);
			}
			let note = "";
			if (out.existed) env.log(`EVENT imagegen-skip ${out.rel} (made by an earlier attempt)`);
			else {
				const argv =
					args.action === "edit"
						? ["edit", "-o", out.part, ...(seed !== undefined ? ["--seed", String(seed)] : []), "--", inputs[0], prompt, ...inputs.slice(1)]
						: [
								"gen",
								"--model",
								args.model ?? "turbo",
								"--aspect",
								args.aspect ?? "square",
								"-o",
								out.part,
								...(seed !== undefined ? ["--seed", String(seed)] : []),
								"--",
								prompt,
							];
				env.log(`EVENT imagegen ${args.action} ${out.rel}`);
				const r = await make(env, bin, argv, out, 5 * 60_000, context.abortSignal);
				if ("error" in r) return { ...text(`imagegen failed: ${r.error}\nDo not retry in a loop; say what failed.`), isError: true };
				const s = /seed[ :=]+(\d+)/i.exec(r.output)?.[1];
				if (s) note = ` (seed ${s})`;
			}
			const shown = `work/${out.rel}`;
			const image = await env.image(out.abs);
			const lines = [`Made ${shown}${note}.`];
			lines.push(image ? "It is below: look at it and describe what you made." : "It could not be shown to you here.");
			lines.push(`To show it to someone, send it with bots_send attachments: ["${shown}"].`);
			return { output: [{ type: "text" as const, text: lines.join(" ") }, ...(image ? [image] : [])] };
		}),
	});

	const videogen = defineTool({
		name: "videogen",
		description:
			"Make a short video clip with sound on the computer bots runs on (LTX-2.5), 24 fps HEVC MP4. action shot (best for anything that should look real): imagegen makes a still from still (or from prompt), then prompt animates it; premium makes the still photoreal. action gen: from prompt alone, or from image (a work/ path, the first frame) and optionally last (the last frame). Write the prompt as the motion and the camera, then the sound ('gulls cry, rain on the deck'). seconds 1 to 8 (default 4); quality draft (default, a 4 s clip in about a minute warm) or final (about 3 min); aspect landscape (default), portrait or square; mute drops the sound. The MP4 is saved in work/<you>/video/ and a contact sheet of frames is shown to you: describe what you made, and attach the path when you send it. A cold start adds minutes; a failure is one line (503 Not enough free memory means the memory of the computer bots runs on is taken): report it, do not retry in a loop.",
		parameters: obj({
			action: oneOf(["shot", "gen"] as const),
			prompt: str({ description: "The motion, the camera and the sound." }),
			still: opt(str({ description: "shot only: a separate prompt for the still." })),
			premium: opt(bool({ description: "shot only: the photoreal still, slower." })),
			image: opt(str({ description: "gen only: the first frame, a work/ path." })),
			last: opt(str({ description: "gen only, with image: the last frame, a work/ path." })),
			aspect: opt(oneOf(["landscape", "portrait", "square"] as const)),
			seconds: opt(num({ description: "1 to 8, default 4." })),
			quality: opt(oneOf(["draft", "final"] as const)),
			mute: opt(bool()),
			seed: opt(num()),
		}),
		replay: "safe",
		execute: async (args, api, context) => withScratch(async (dir) => {
			const c = await env.caller(api, context);
			const me = c.kind === "persona" ? c.persona : undefined;
			if (!me) return refused("workers do not make video");
			const bin = bins.videogen();
			if (!fs.existsSync(bin)) return refused("videogen is not installed on this machine");
			const run = runOf(c);
			const left = run ? run.deadline - env.now() : VIDEO_TIMEOUT;
			const argv: string[] = [args.action];
			let prompt: string;
			try {
				prompt = cleanPrompt(args.prompt);
				if (args.action === "shot") {
					if (args.image || args.last) throw new Error("image and last are for gen; shot makes its own still");
					if (args.still !== undefined) argv.push("--still", cleanPrompt(args.still, "still prompt"));
					if (args.premium) argv.push("--premium");
				} else {
					if (args.still !== undefined || args.premium) throw new Error("still and premium are for shot");
					if (args.last && !args.image) throw new Error("last needs image, the first frame");
					const types = [".png", ".jpg", ".jpeg", ".webp"];
					if (args.image) argv.push("--image", inputImage(env, String(args.image), types, dir));
					if (args.last) argv.push("--last", inputImage(env, String(args.last), types, dir));
				}
			} catch (err) {
				return refused((err as Error).message);
			}
			const seconds = args.seconds ?? 4;
			if (!(seconds >= 1 && seconds <= MAX_SECONDS)) return refused(`seconds must be 1 to ${MAX_SECONDS}`);
			const seed = args.seed === undefined ? undefined : Math.trunc(args.seed);
			if (seed !== undefined && !(seed >= 0 && seed < 2 ** 32)) return refused("seed must be a whole number from 0");
			argv.push("--aspect", args.aspect ?? "landscape", "--seconds", String(seconds), "--quality", args.quality ?? "draft");
			if (args.mute) argv.push("--mute");
			if (seed !== undefined) argv.push("--seed", String(seed));
			let out: Out;
			try {
				out = await output(env, api, context, me, "video", prompt, "mp4", dir);
			} catch (err) {
				return refused((err as Error).message);
			}
			// The clip must finish inside the run: refuse rather than start one the run's deadline would cut off. A clip an
			// earlier attempt already made needs no time, so it wins over this check.
			if (!out.existed && left < VIDEO_MIN_LEFT)
				return refused(
					`this run has ${Math.max(0, Math.floor(left / 60_000))} min left and a clip can take up to ${VIDEO_TIMEOUT / 60_000}; ask ${env.owner.id} to raise bots.timeout in your persona.md (15m or more), or make it at the start of a run`,
				);
			argv.push("-o", out.part, "--", prompt);
			if (out.existed) env.log(`EVENT videogen-skip ${out.rel} (made by an earlier attempt)`);
			else {
				env.log(`EVENT videogen ${args.action} ${out.rel}`);
				const r = await make(env, bin, argv, out, Math.min(VIDEO_TIMEOUT, left), context.abortSignal);
				if ("error" in r) return { ...text(`videogen failed: ${r.error}\nDo not retry in a loop; say what failed.`), isError: true };
			}
			const shown = `work/${out.rel}`;
			const sheet = await contactSheet(env, out, dir, seconds, context.abortSignal);
			const lines = [`Made ${shown} (${seconds} s, ${args.quality ?? "draft"}).`];
			lines.push(sheet ? "A contact sheet of its frames, left to right, is below: look at it and describe what you made." : "No contact sheet could be made, so you cannot see it; say so.");
			lines.push(`To show it to someone, send it with bots_send attachments: ["${shown}"].`);
			return { output: [{ type: "text" as const, text: lines.join(" ") }, ...(sheet ? [sheet] : [])] };
		}),
	});

	return { imagegen, videogen };
}

/** A clip may take this long; it is also the most a run must have left for one to start, less VIDEO_MIN_LEFT's margin. */
export const VIDEO_TIMEOUT = 10 * 60_000;
/** A run with less than this left is refused a clip: a warm 4 s draft takes about a minute, a cold or final one more. */
export const VIDEO_MIN_LEFT = 4 * 60_000;
export const MAX_SECONDS = 8;

/** Four frames across the clip, side by side, as image content (the skill's ffmpeg tile); undefined without ffmpeg. */
async function contactSheet(env: PluginEnv, out: Out, dir: string, seconds: number, signal: AbortSignal | undefined): Promise<ImageContent | undefined> {
	const ffmpeg = bins.ffmpeg();
	if (!fs.existsSync(ffmpeg)) return undefined;
	const step = Math.max(1, Math.round((24 * seconds) / 4));
	const tmp = path.join(dir, `sheet-${env.ulid()}.png`);
	try {
		// ffmpeg reads the private copy: the CLI's own output, or for a clip an earlier attempt made, a copy read confined.
		let clip = out.part;
		if (!fs.existsSync(clip)) {
			clip = path.join(dir, `clip-${env.ulid()}${path.extname(out.rel)}`);
			fs.writeFileSync(clip, env.readFile(out.rel), { mode: 0o600, flag: "wx" });
		}
		const r = await exec(ffmpeg, ["-v", "error", "-y", "-i", clip, "-vf", `select='not(mod(n\\,${step}))',scale=384:-1,tile=4x1`, "-frames:v", "1", tmp], {
			timeout: 60_000,
			signal,
			env: childEnv(),
		});
		if (r.error || !fs.existsSync(tmp)) return undefined;
		return await env.image(tmp);
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}
