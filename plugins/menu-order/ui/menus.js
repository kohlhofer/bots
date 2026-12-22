// The house shares both orders across devices. The pane and the phone's Bots page share one, the rail has its own.
import { h, Fragment, useEffect, useRef, useState, Avatar, Icon, Time, signal, useApi, useCall } from "/ui/app/sdk-v1.js";
export const sdk = 1;
function legacy(menu) {
	try {
		const ids = JSON.parse(localStorage.getItem("bots.order." + menu) || "[]");
		if (Array.isArray(ids) && ids.every((id) => typeof id === "string")) return [...new Set(ids)];
	} catch {
		/* storage unavailable or malformed */
	}
	return [];
}
const changed = signal();
const pending = new Map();
const failed = new Set();
const sorts = new Map();
export function resetForTest() {
	pending.clear();
	failed.clear();
	sorts.clear();
	importing.clear();
}
// The automatic view is local. Switching modes never writes over another device’s manual order.
function readSort(menu) {
	try {
		const mode = localStorage.getItem("bots.sort." + menu);
		if (mode === "balanced" || mode === "recent" || mode === "volume") return mode;
	} catch {
		/* storage unavailable */
	}
	return "manual";
}
function saveSort(menu, mode) {
	sorts.set(menu, mode);
	try {
		if (mode === "manual") localStorage.removeItem("bots.sort." + menu);
		else localStorage.setItem("bots.sort." + menu, mode);
	} catch {
		/* keep this choice until reload */
	}
	changed.bump();
}
// Show each move immediately. While one save is in flight, keep only the latest position for that menu.
async function save(call, menu, ids) {
	const busy = pending.has(menu);
	pending.set(menu, ids);
	failed.delete(menu);
	changed.bump();
	if (busy) return;
	while (pending.has(menu)) {
		const next = pending.get(menu);
		try {
			await call("order", { body: { menu, ids: next } });
		} catch {
			if (pending.get(menu) === next) failed.add(menu);
		}
		if (pending.get(menu) === next) pending.delete(menu);
	}
	changed.bump();
}
function useMenuOrder() {
	const order = useApi("order");
	const call = useCall();
	useEffect(() => {
		if (!order.ready) return;
		for (const menu of ["bots", "places"]) {
			const ids = legacy(menu);
			if (!ids.length) continue;
			const clear = () => {
				try {
					localStorage.removeItem("bots.order." + menu);
				} catch {}
			};
			if (order.data[menu]) clear();
			else if (!importing.has(menu)) {
				importing.add(menu);
				void call("order", { body: { menu, ids, initial: true } })
					.then(clear, () => {})
					.finally(() => importing.delete(menu));
			}
		}
	}, [order.data, call]);
	return order;
}
const importing = new Set();
export function MenuOrderError() {
	changed.use();
	const { error } = useMenuOrder();
	if (!failed.size && !error) return null;
	return h(
		"div",
		{ className: "health order-error", role: "alert" },
		failed.size ? "Could not save the menu order. Try again." : "Could not load the shared menu order.",
	);
}
function activity(collect) {
	const byId = new Map();
	const now = Date.now();
	collect((id, at) => {
		if (!Number.isFinite(at)) return;
		const a = byId.get(id) ?? { volume: 0, recent: 0, balanced: 0 };
		a.volume++;
		a.recent = Math.max(a.recent, at);
		// Each event loses half its weight per day. Between events all weights fall at the same rate.
		a.balanced += 2 ** (Math.min(0, at - now) / 86_400_000);
		byId.set(id, a);
	});
	return byId;
}
function useMenu(menu, items, collect) {
	changed.use();
	const order = useMenuOrder();
	const call = useCall();
	const saved = pending.get(menu) ?? order.data?.[menu] ?? [];
	if (!sorts.has(menu)) sorts.set(menu, readSort(menu));
	const sort = sorts.get(menu);
	const stats = sort === "manual" ? null : activity(collect);
	const score = (id) => (sort === "manual" ? 0 : (stats?.get(id)?.[sort] ?? 0));
	// The manual order breaks ties. New entries follow saved ones in their usual order.
	const rank = new Map(saved.map((id, i) => [id, i]));
	const rows =
		stats || saved.length
			? [...items].sort((a, b) => score(b.id) - score(a.id) || (rank.get(a.id) ?? saved.length) - (rank.get(b.id) ?? saved.length))
			: items;
	const drag = useRef(null);
	const [target, setTarget] = useState(null);
	function move(from, to) {
		const ids = rows.map((row) => row.id);
		const i = ids.indexOf(from),
			j = ids.indexOf(to);
		if (i < 0 || j < 0 || i === j) return;
		ids.splice(i, 1);
		ids.splice(j, 0, from);
		save(call, menu, ids);
	}
	function end() {
		drag.current = null;
		setTarget(null);
	}
	function draggable(id) {
		if (stats) return { draggable: false };
		return {
			draggable: true,
			"data-drop": target === id ? "" : undefined,
			onDragStart(e) {
				drag.current = id;
				e.dataTransfer.effectAllowed = "move";
				e.dataTransfer.setData("text/plain", id);
			},
			onDragOver(e) {
				if (!drag.current || drag.current === id) return;
				e.preventDefault();
				setTarget(id);
			},
			onDragLeave() {
				setTarget((old) => (old === id ? null : old));
			},
			onDragEnd: end,
			onDrop(e) {
				e.preventDefault();
				if (drag.current) move(drag.current, id);
				end();
			},
		};
	}
	return {
		menu,
		rows,
		move,
		draggable,
		stats,
		sort,
		custom: saved.length > 0 || !!stats,
		error: failed.has(menu) ? "Could not save the order. Try again." : order.error ? "Could not load the shared order." : "",
		setSort: (mode) => saveSort(menu, mode),
		reset: () => (stats ? saveSort(menu, "manual") : save(call, menu, [])),
	};
}
export default function Navigation({ menu, items, messages, runs, render }) {
	if (menu === "banner") return h(MenuOrderError, null);
	if (menu === "places") return h(Places, { items: items, render: render });
	return h(Bots, { items: items, render: render, messages: messages, runs: runs });
}
function Places({ items, render }) {
	const view = usePlaceMenu(items);
	return render(view.rows, view.draggable, h(Reorder, { ...view }));
}
function Bots({ items, render, messages, runs }) {
	const view = useMenu("bots", items, (add) => {
		for (const m of messages) {
			const at = Date.parse(m.created);
			const from = m.from === "bots" && m.about ? m.about : m.from;
			add(from, at);
			if (m.to !== from) add(m.to, at);
		}
		for (const run of runs) add(run.persona, Date.parse(run.started));
	});
	return render(view.rows, view.draggable, h(Reorder, { ...view }));
}
const visitsKey = "bots.visits";
const visitLimit = 100;
function readVisits() {
	try {
		const visits = JSON.parse(localStorage.getItem(visitsKey) || "[]");
		const now = Date.now();
		if (Array.isArray(visits))
			return visits.slice(-visitLimit).filter((v) => typeof v?.id === "string" && Number.isSafeInteger(v.at) && v.at > 0 && v.at <= now);
	} catch {
		/* no history */
	}
	return [];
}
// Count entries into a place, including via Back or a deep link. A redraw or a move within a place is not another visit.
export function usePlaceMenu(items) {
	const [visits, setVisits] = useState(readVisits);
	const places = useMenu("places", items, (add) => {
		for (const v of visits) add(v.id, v.at);
	});
	const active = places.stats && items.find((item) => item.on)?.id;
	const savedVisits = useRef(visits);
	useEffect(() => {
		if (!active) return;
		const visit = { id: active, at: Date.now() };
		setVisits((old) => [...old.slice(1 - visitLimit), visit]);
	}, [active]);
	useEffect(() => {
		try {
			if (visits === savedVisits.current) return;
			savedVisits.current = visits;
			if (visits.length) localStorage.setItem(visitsKey, JSON.stringify(visits));
			else localStorage.removeItem(visitsKey);
		} catch {
			/* keep visits for this session */
		}
	}, [visits]);
	return {
		...places,
		reset() {
			if (places.stats) setVisits([]);
			places.reset();
		},
	};
}
/** The same moves without dragging, for touch and the keyboard. */
export function Reorder({ menu, rows, move, custom, draggable, stats, sort, setSort, reset, error }) {
	const dialog = useRef(null);
	const [open, setOpen] = useState(false);
	useEffect(() => {
		if (open) dialog.current?.showModal();
	}, [open]);
	const [message, announce] = useState("");
	const title = menu === "bots" ? "Reorder bots" : "Reorder sidebar";
	if (!open && rows.length < 2 && !custom) return null;
	return h(
		Fragment,
		null,
		h(
			"button",
			{
				className: "iconbtn reorder",
				title: title,
				"aria-label": title,
				onClick: () => {
					announce("");
					setOpen(true);
				},
			},
			h(Icon, { name: "reorder", size: 18 }),
		),
		open &&
			h(
				"dialog",
				{
					onClose: () => setOpen(false),
					className: "dlg menu-order",
					ref: dialog,
					"aria-label": title,
					onKeyDown: (e) => {
						if (e.key === "Escape") e.stopPropagation();
					},
				},
				h("h2", null, title),
				h(
					"label",
					{ className: "menu-sort" },
					"Sort by",
					h(
						"select",
						{
							value: sort,
							onChange: (e) => {
								setSort(e.target.value);
								announce("");
							},
						},
						h("option", { value: "manual" }, "Manual order"),
						h("option", { value: "balanced" }, "Volume and recency"),
						h("option", { value: "recent" }, "Most recent"),
						h("option", { value: "volume" }, "Most active"),
					),
				),
				h(
					"p",
					{ className: "muted" },
					!stats
						? "Drag a row or use the arrows. Manual changes sync across devices."
						: menu === "bots"
							? "Sorts on this device by recent messages and today’s runs."
							: `Counts up to ${visitLimit} visits in this browser while automatic sorting is on.`,
					sort === "balanced" && " Activity counts half as much after each day.",
					menu === "places" && h("span", { className: "search-note" }, " Search stays at the top on phones."),
				),
				error && h("p", { role: "alert", className: "error-line" }, error),
				h(
					"ol",
					null,
					rows.map(({ id, name, ic }, i) =>
						h(
							"li",
							{ key: id, ...draggable(id) },
							ic ? h(Icon, { name: ic }) : h(Avatar, { id: id, size: "sm" }),
							h("span", null, name),
							stats
								? h(ActivitySummary, { value: stats.get(id) })
								: [-1, 1].map((step) => {
										const next = rows[i + step];
										return h(
											"button",
											{
												key: step,
												className: "iconbtn",
												"aria-label": "Move " + name + (step < 0 ? " up" : " down"),
												"aria-disabled": !next,
												onClick: (e) => {
													if (!next) return;
													move(id, next.id);
													e.currentTarget.focus();
													announce(name + ", position " + (i + step + 1) + " of " + rows.length);
												},
											},
											h(Icon, { name: "up", size: 17 }),
										);
									}),
						),
					),
				),
				h("span", { className: "sr-only", role: "status" }, message),
				h(
					"div",
					{ className: "actions" },
					h(
						"button",
						{
							className: "btn",
							disabled: !custom,
							onClick: () => {
								reset();
								announce(stats ? "Shared order restored" : "Default order restored");
							},
						},
						stats ? "Reset sorting" : "Reset order",
					),
					h("button", { className: "btn primary", onClick: () => dialog.current.close() }, "Done"),
				),
			),
	);
}
function ActivitySummary({ value }) {
	return h(
		"small",
		{ className: "muted" },
		value ? h(Fragment, null, value.volume, " \u00B7 ", h(Time, { at: new Date(value.recent).toISOString() })) : "No activity",
	);
}
