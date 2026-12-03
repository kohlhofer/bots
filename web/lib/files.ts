// A message's attachments: what kind each is, and a file in work/ saved through the token.
import { fileUrl } from "./net.ts";

export const extOf = (path: string) => (/\.([a-z0-9]+)$/i.exec(path) || ["", ""])[1].toLowerCase();
export const IMAGE_EXT = ["png", "jpg", "jpeg", "gif", "webp"];
export const VIDEO_EXT = ["mp4", "mov"];
export const baseName = (path: string) => path.split("/").pop() || path;

/** Saves a file in work/ to the computer: fetched with the token, handed to the browser as a download. */
export async function download(path: string, e?: { preventDefault(): void }) {
	if (e) e.preventDefault();
	try {
		const a = document.createElement("a");
		a.href = await fileUrl(path);
		a.download = baseName(path);
		document.body.append(a);
		a.click();
		a.remove();
	} catch (err) {
		alert("Could not get " + baseName(path) + ": " + (err as Error).message);
	}
}
