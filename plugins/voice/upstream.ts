// The realtime session with the voice server as the bridge opens it: Node's own WebSocket to <base_url>/realtime?model=<id>, the key as the second subprotocol
// the way the server takes it (`openai-insecure-api-key.<key>`). The key never leaves this file: the bridge sees events and closes, nothing of the connection.
import { keyOverPlainHttp } from "../../src/plugin-util.ts";
import type { Upstream, UpstreamEvents } from "./bridge.ts";
import { voiceKey, type VoiceSettings } from "./config.ts";
import { VoiceError, SPEECH_SAID } from "./speech.ts";

/** A connector for the bridge: each call opens one session. Throws when the key's file is missing or its use would send it over plain http to another computer. */
export function realtimeConnector(s: Pick<VoiceSettings, "id" | "baseUrl" | "keyFile">, env: NodeJS.ProcessEnv = process.env): (events: UpstreamEvents) => Upstream {
	return (events) => {
		if (keyOverPlainHttp(s)) throw new VoiceError("plain-http", SPEECH_SAID["plain-http"]);
		const key = voiceKey(s, env);
		if (s.keyFile && !key) throw new VoiceError("no-key", SPEECH_SAID["no-key"]);
		const ws = new WebSocket(`${s.baseUrl.replace(/^http/, "ws")}/realtime?model=${encodeURIComponent(s.id)}`, key ? ["realtime", `openai-insecure-api-key.${key}`] : ["realtime"]);
		ws.onopen = () => events.open();
		ws.onmessage = (e) => {
			if (typeof e.data === "string") events.message(e.data);
		};
		// An error is always followed by a close, which carries the code.
		ws.onerror = () => {};
		ws.onclose = (e) => events.close(e.code, e.reason);
		return {
			send: (data) => {
				if (ws.readyState === WebSocket.OPEN) ws.send(data);
			},
			close: () => {
				try {
					ws.close();
				} catch {}
			},
		};
	};
}
