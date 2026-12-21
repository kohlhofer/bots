// The composer: text, files picked, dropped or pasted, and the send. The draft and the files live
// by key in the page's own state (draft, picked: web/state/ui.ts), so a reload check and the other pages see them, and survive the page being drawn again.
import { useEffect, useLayoutEffect, useReducer, useRef } from "react";
import { Slot } from "../plugins/Slot.tsx";
import { usePersonas } from "../data/queries.ts";
import { draft, extOf, picked, sending, upload } from "../lib/index.ts";
import { Icon } from "../shell/Icon.tsx";

const ACCEPT = ".png,.jpg,.jpeg,.gif,.webp,.heic,.pdf,.txt,.md,.csv,.json,.mp4,.mov";
const MAX_FILE = 20 * 1024 * 1024;

export function Composer({ id, to = id, placeholder, onSend, big, picker }: { id: string; to?: string; placeholder: string; onSend(text: string, paths: string[], mode?: string): Promise<void>; big?: boolean; picker?: React.ReactNode }) {
	const { personas } = usePersonas();
	const running = personas.some((p) => p.id === to && p.running);
	const shortcut = useRef<((event: React.KeyboardEvent) => string | undefined) | null>(null);
	const [, bump] = useReducer((n: number) => n + 1, 0);
	const ta = useRef<HTMLTextAreaElement>(null);
	const input = useRef<HTMLInputElement>(null);
	const files = (picked[id] ||= []);
	const busy = sending.has(id);
	const text = draft[id] || "";
	const grow = () => {
		const el = ta.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = Math.min(el.scrollHeight, 240) + "px";
	};
	useLayoutEffect(grow, [text]);
	// The draft can change under the composer (a send from elsewhere, a test): the field shows the draft.
	useEffect(() => { if (ta.current && ta.current.value !== text) ta.current.value = text; });

	const add = (list: File[]) => {
		for (const file of list) {
			if (files.length >= 8) { alert("At most 8 files a message."); break; }
			if (file.size > MAX_FILE) { alert(file.name + " is over 20 MB."); continue; }
			const ext = extOf(file.name || "");
			if (file.name && !ACCEPT.split(",").includes("." + ext)) { alert(file.name + ": " + (ext ? "." + ext : "a file without an extension") + " cannot be sent."); continue; }
			const named = file.name ? file : new File([file], "pasted." + (file.type.split("/")[1] || "png").replace("jpeg", "jpg"), { type: file.type });
			files.push({ file: named, thumb: file.type.startsWith("image/") ? URL.createObjectURL(file) : "" });
		}
		bump();
	};
	const go = async (choice?: string) => {
		const value = (ta.current?.value ?? "").trim();
		if ((!value && !files.length) || sending.has(id)) return;
		sending.add(id);
		bump();
		try {
			const paths: string[] = [];
			for (const f of files) paths.push(await upload(f.file));
			await onSend(value || "Sent " + files.map((f) => f.file.name).join(", ") + ".", paths, choice);
			for (const f of files) if (f.thumb) URL.revokeObjectURL(f.thumb);
			files.length = 0;
			draft[id] = "";
			if (ta.current) ta.current.value = "";
		} catch (e) {
			alert((e as Error).message);
		}
		sending.delete(id);
		bump();
		requestAnimationFrame(() => { grow(); ta.current?.focus(); });
	};
	const empty = !text.trim() && !files.length;
	const chips = (
		<div className="chips" hidden={!files.length}>
			{files.map((f, i) => (
				<span className="chip" key={f.file.name + i}>
					{f.thumb ? <img src={f.thumb} alt="" /> : null}
					<span className="n" title={f.file.name}>{f.file.name || "pasted image"}</span>
					<button type="button" aria-label={"Remove " + f.file.name} title="Remove" onClick={() => { const [x] = files.splice(i, 1); if (x.thumb) URL.revokeObjectURL(x.thumb); bump(); }}>
						<Icon name="x" size={13} />
					</button>
				</span>
			))}
		</div>
	);
	const attach = <button className="attach" type="button" title="Attach files" aria-label="Attach files" disabled={busy} onClick={() => input.current?.click()}><Icon name="clip" size={19} /></button>;
	const field = (
		<textarea
			ref={ta}
			rows={1}
			placeholder={placeholder}
			aria-label={placeholder}
			enterKeyHint="send"
			defaultValue={text}
			disabled={busy}
			onChange={(e) => { draft[id] = e.target.value; bump(); }}
			onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void go(shortcut.current?.(e)); } }}
			onPaste={(e) => { const list = [...(e.clipboardData?.files ?? [])]; if (list.length) { e.preventDefault(); add(list); } }}
		/>
	);
	const send = <button className="send" type="button" title="Send" aria-label="Send" disabled={busy || empty} onClick={() => void go()}><Icon name="up" size={18} /></button>;
	const actions = <Slot place="composer" persona={to} running={running} send={go} disabled={busy || empty} shortcut={shortcut} standard={send} fallback={send} />;
	const file = <input ref={input} type="file" multiple accept={ACCEPT} hidden onChange={(e) => { add([...(e.target.files ?? [])]); e.target.value = ""; }} />;
	const drop = {
		onDragOver: (e: React.DragEvent<HTMLDivElement>) => { if ([...e.dataTransfer.types].includes("Files")) { e.preventDefault(); e.currentTarget.classList.add("drop"); } },
		onDragLeave: (e: React.DragEvent<HTMLDivElement>) => e.currentTarget.classList.remove("drop"),
		onDrop: (e: React.DragEvent<HTMLDivElement>) => { e.preventDefault(); e.currentTarget.classList.remove("drop"); add([...e.dataTransfer.files]); },
	};
	// The big one (Home): the chips over the field, and a row under it with the attach, the picker and the send.
	if (big) return <div className="composer big" {...drop}>{chips}{field}<div className="row"><div className="left">{attach}{picker}</div>{actions}</div>{file}</div>;
	return <div>{chips}<div className="composer" {...drop}>{attach}{field}{actions}{file}</div></div>;
}
