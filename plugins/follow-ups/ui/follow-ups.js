// The same preference on Settings and Setup. An override can follow later changes to the house default again.
import { h, usePage, useApi, useCall, useState, useLayoutEffect } from "/ui/app/sdk-v1.js";
export const sdk = 1;
export default function FollowUps(props) {
	const { page } = usePage();
	if (page === "message-status") return h("span", { role: "status" }, props.message.steered ? "Steered" : "Queued", " \u00B7 ");
	if (page === "composer") return h(Actions, { ...props });
	return h(Preferences, { ...props });
}
function Preferences({ persona }) {
	const { data: messageModes, error: loadError } = useApi("defaults");
	const call = useCall();
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState("");
	const fallback = messageModes?.default ?? "steer";
	const value = persona
		? messageModes && Object.hasOwn(messageModes.overrides, persona)
			? messageModes.overrides[persona]
			: ""
		: fallback;
	const steering = (value || fallback) === "steer";
	const save = async (mode) => {
		setSaving(true);
		setError("");
		try {
			await call("defaults", { body: { persona, mode: mode || null } });
		} catch (err) {
			setError(err.message);
		} finally {
			setSaving(false);
		}
	};
	return h(
		"section",
		{ className: "set-card", "aria-label": "Follow-up messages" },
		h(
			"div",
			{ className: "set-card-h" },
			h("h2", null, "Follow-up messages"),
			h("span", { className: "sub" }, saving ? "Saving…" : "Saves immediately"),
		),
		h(
			"div",
			{ className: "set-row" },
			h("div", { className: "k" }, persona ? "When this bot is busy" : "When a bot is busy"),
			h(
				"div",
				{ className: "v" },
				h(
					"select",
					{
						className: "app-in",
						"aria-label": "Follow-up mode",
						value: value,
						disabled: saving || !messageModes,
						onChange: (e) => void save(e.target.value),
					},
					persona ? h("option", { value: "" }, "Use global default (", fallback === "queue" ? "Queue" : "Steer", ")") : null,
					h("option", { value: "steer" }, "Steer"),
					h("option", { value: "queue" }, "Queue"),
				),
				h("div", { className: "sub" }, "Steer adds your message to the current run. Queue waits for the next run."),
				h(
					"div",
					{ className: "sub" },
					"Enter ",
					steering ? "steers" : "queues",
					". \u2318+Enter ",
					steering ? "queues" : "steers",
					" just this message.",
				),
				error || loadError ? h("div", { className: "error-line", role: "alert" }, error || loadError) : null,
			),
		),
	);
}
function Actions({ persona: to, running, disabled, send: go, shortcut, standard }) {
	const { data: messageModes } = useApi("defaults");
	const mode = messageModes && Object.hasOwn(messageModes.overrides, to) ? messageModes.overrides[to] : (messageModes?.default ?? "steer");
	const opposite = mode === "steer" ? "queue" : "steer";
	useLayoutEffect(() => {
		shortcut.current = messageModes ? (event) => (event.metaKey ? opposite : running ? mode : undefined) : null;
		return () => {
			shortcut.current = null;
		};
	}, [messageModes, mode, opposite, running, shortcut]);
	if (!running || !messageModes) return standard;
	const action = (choice) => {
		const primary = choice === mode;
		const label = choice === "queue" ? "Queue" : "Steer";
		return h(
			"button",
			{
				type: "button",
				className: primary ? "btn primary" : "btn soft",
				disabled: disabled,
				"aria-label": label,
				"aria-keyshortcuts": primary ? "Enter" : "Meta+Enter",
				title: choice === "queue" ? "Wait for the next run" : "Add to the current run",
				onClick: () => void go(choice),
			},
			label,
			h("kbd", null, primary ? "Enter" : "⌘+Enter"),
		);
	};
	return h("div", { className: "follow-ups" }, action(opposite), action(mode));
}
