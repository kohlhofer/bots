// Notifications on this device (Web Push, src/push.ts). The service worker is /sw.js; a subscription is sent to bots, which pushes when the
// number of waiting approvals rises.
import { useEffect } from "react";
import { api } from "../lib/index.ts";
import { Head, post, useStore } from "./parts.tsx";

type PushState = "" | "insecure" | "unsupported" | "denied" | "on" | "off";
async function pushState(): Promise<PushState> {
	if (typeof window === "undefined" || !window.isSecureContext) return "insecure";
	if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) return "unsupported";
	if (Notification.permission === "denied") return "denied";
	const reg = await navigator.serviceWorker.getRegistration("/");
	const sub = reg && (await reg.pushManager.getSubscription());
	return sub ? "on" : "off";
}
const bytesOf = (b64u: string) => Uint8Array.from(atob(b64u.replace(/-/g, "+").replace(/_/g, "/") + "==".slice(0, (4 - (b64u.length % 4)) % 4)), (c) => c.charCodeAt(0));
const deviceLabel = () => { const u = navigator.userAgent || ""; return /iPhone/.test(u) ? "iPhone" : /iPad/.test(u) ? "iPad" : /Android/.test(u) ? "Android" : /Mac OS X/.test(u) ? "Mac" : /Windows/.test(u) ? "Windows" : "a browser"; };
const PUSH_WORDS: Record<string, string> = {
	insecure: "This browser opened bots over plain http from another computer, so it cannot get notifications. Open bots through Tailscale Serve (an https address), or on the computer bots runs on.",
	unsupported: "This browser cannot get notifications from a page. On an iPhone or iPad, add this page to the Home Screen first (Share, Add to Home Screen), open it from there, and come back here.",
	denied: "Notifications for this page are blocked in the browser's settings. Allow them there, then reload.",
	off: "Get a notification on this device when an approval is waiting, even with the page closed. It says how many wait, never what a card holds.",
	on: "This device gets a notification when an approval is waiting.",
};

export function PushSection() {
	const [push, setPush, pushRef] = useStore<{ state: PushState; busy: boolean; msg: string }>(() => ({ state: "", busy: false, msg: "" }));
	useEffect(() => {
		if (pushRef.current.state) return;
		pushState().then((st) => setPush({ state: st }), () => setPush({ state: "unsupported" }));
	}, [pushRef, setPush]);
	const run = async (f: () => Promise<void>) => {
		setPush({ busy: true, msg: "" });
		try { await f(); } catch (e) { setPush({ msg: (e as Error).message }); } finally { setPush({ busy: false }); }
	};
	const on = () => run(async () => {
		if ((await Notification.requestPermission()) !== "granted") { setPush({ state: "denied" }); return; }
		const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
		await navigator.serviceWorker.ready;
		const { key } = (await api("/api/push")) as { key: string };
		const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytesOf(key) });
		await post("/api/push/subscribe", { subscription: sub.toJSON(), label: deviceLabel() });
		setPush({ state: "on" });
	});
	const off = () => run(async () => {
		const reg = await navigator.serviceWorker.getRegistration("/");
		const sub = reg && (await reg.pushManager.getSubscription());
		if (sub) { await post("/api/push/unsubscribe", { endpoint: sub.endpoint }); await sub.unsubscribe(); }
		setPush({ state: "off" });
	});
	const test = () => run(async () => {
		const r = await post("/api/push/test", {});
		setPush({ msg: r.ok ? "Sent. It arrives in a few seconds." : "bots sent it, but the push service did not take it. Turn notifications off and on again." });
	});
	if (!push.state) return <><Head title="Notifications" /><p className="muted">Checking this browser…</p></>;
	return (
		<>
			<Head title="Notifications" />
			<p className={push.state === "on" ? "" : "muted"}>{PUSH_WORDS[push.state] || PUSH_WORDS.unsupported}</p>
			{push.state === "off" ? <div className="actions"><button className="btn primary" disabled={push.busy} onClick={() => void on()}>Turn on notifications</button></div> : null}
			{push.state === "on" ? <div className="actions"><button className="btn" disabled={push.busy} onClick={() => void test()}>Send a test</button><button className="link" disabled={push.busy} onClick={() => void off()}>Turn off on this device</button></div> : null}
			{push.msg ? <p className="muted" role="status">{push.msg}</p> : null}
		</>
	);
}
