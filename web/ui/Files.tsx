// A message's attachments: a picture shown (a tap opens it large), a video with its controls, any other file a link that saves it. Each is
// fetched with the token and shown from a blob URL; one no longer in work/ says so.
import { useEffect, useState } from "react";
import { baseName, download, extOf, IMAGE_EXT, VIDEO_EXT } from "../lib/files.ts";
import { fileUrl } from "../lib/net.ts";
import { keepBottom, toBottom } from "../lib/router.ts";
import type { Message } from "../lib/types.ts";

function useUrl(path: string) {
	const [url, setUrl] = useState<string | null>(null);
	const [gone, setGone] = useState(false);
	useEffect(() => {
		let live = true;
		fileUrl(path).then((u) => { if (live) setUrl(u); }, (e: Error) => { if (live && e.message === "gone") setGone(true); });
		return () => { live = false; };
	}, [path]);
	return { url, gone };
}

/** A picture or video that loads at the end of the chat keeps the chat at its end. */
const stayAtEnd = () => { const keep = keepBottom(); return () => { if (keep) toBottom(); }; };

function Lightbox({ url, alt, close }: { url: string; alt: string; close(): void }) {
	useEffect(() => {
		const esc = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
		document.addEventListener("keydown", esc);
		return () => document.removeEventListener("keydown", esc);
	}, [close]);
	return <div className="lightbox" role="dialog" aria-label={alt} onClick={close}><img src={url} alt={alt} /></div>;
}

function Picture({ path }: { path: string }) {
	const { url, gone } = useUrl(path);
	const [big, setBig] = useState(false);
	const name = baseName(path);
	if (gone) return <span className="missing">{name + " is no longer there"}</span>;
	return (
		<>
			<img alt={name} title={name} src={url ?? undefined} onLoad={stayAtEnd()} onClick={() => { if (url) setBig(true); }} />
			{big && url ? <Lightbox url={url} alt={name} close={() => setBig(false)} /> : null}
		</>
	);
}

function Video({ path }: { path: string }) {
	const { url, gone } = useUrl(path);
	const name = baseName(path);
	if (gone) return <span className="missing">{name + " is no longer there"}</span>;
	return <video controls playsInline preload="metadata" title={name} src={url ?? undefined} onLoadedMetadata={stayAtEnd()} />;
}

export function Files({ m }: { m: Message }) {
	const list = Array.isArray(m.attachments) ? (m.attachments as string[]) : [];
	if (!list.length) return null;
	return (
		<div className="files">
			{list.map((path) => {
				const ext = extOf(path);
				if (IMAGE_EXT.includes(ext)) return <Picture key={path} path={path} />;
				if (VIDEO_EXT.includes(ext)) return <Video key={path} path={path} />;
				return <a key={path} className="file" href="#" onClick={(e) => void download(path, e)}>{baseName(path)}</a>;
			})}
		</div>
	);
}
