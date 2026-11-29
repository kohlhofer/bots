// The tasks plugin's sections (docs/plugins.md, Pages and Services): on Home, the tasks waiting on you; in a persona's chat, that persona's open tasks.
// One module for both pages (ctx.page says which), so the two share what was loaded. Each draws nothing when it has nothing to show, and each task
// links to the Board's view of it. Like the Board it imports nothing of the core and reads the plugin's own route.

const data = { tasks: [], loaded: false, error: "" };
const SHOWN = 5;
const WORDS = { todo: "waits on another task", ready: "ready", running: "under way", review: "in review", blocked: "blocked" };

const open = t => t.state !== "done" && t.state !== "cancelled";
const waitsOnYou = (ctx, t) => t.state === "blocked" || (t.state === "review" && (t.reviewer === ctx.owner().id || !t.message));
const href = t => "#/board/" + encodeURIComponent(t.id);

async function reload(ctx) {
  try { data.tasks = (await ctx.api("tasks")).tasks; data.error = ""; data.loaded = true; }
  catch (e) { data.error = e.message; }
}

export async function load(ctx) { await reload(ctx); }
export async function event(ctx, e) { if (e.type === "changed") { await reload(ctx); ctx.rerender(); } }

// One task as a list row: the persona it is with, its title, and where it stands.
function row(ctx, t, line) {
  const { h } = ctx;
  return h("a", { class: "item", href: href(t) },
    ctx.avatar(t.assignee),
    h("div", {}, h("div", { class: "head" }, h("span", { class: "name" }, t.title), h("span", {}, ctx.who(t.assignee))), h("div", { class: "muted" }, line)));
}

function more(ctx, n) {
  return n > SHOWN ? ctx.h("p", { class: "muted" }, ctx.h("a", { href: "#/board" }, "and " + (n - SHOWN) + " more on the Board")) : null;
}

export function view(ctx) {
  const { h } = ctx;
  if (!data.loaded) return data.error ? h("div", { class: "error-line" }, "Tasks could not be read: " + data.error) : null;
  if (ctx.page === "chat") {
    const mine = data.tasks.filter(t => open(t) && (t.assignee === ctx.persona || t.reviewer === ctx.persona));
    if (!mine.length) return null;
    return h("div", {},
      h("ul", { class: "plugin-tasks" }, mine.slice(0, SHOWN).map(t => h("li", {}, h("a", { href: href(t) }, t.title), " ", h("span", { class: "muted" }, (t.reviewer === ctx.persona && t.assignee !== ctx.persona ? "to review, " : "") + WORDS[t.state])))),
      more(ctx, mine.length));
  }
  const waiting = data.tasks.filter(t => waitsOnYou(ctx, t));
  if (!waiting.length) return null;
  return h("div", {},
    h("div", { class: "list" }, waiting.slice(0, SHOWN).map(t => row(ctx, t, t.state === "blocked" ? "Blocked: " + (t.question || "it needs you") : "Its result waits for your review"))),
    more(ctx, waiting.length));
}

// For tests: nothing loaded.
export function resetForTest() { data.tasks = []; data.loaded = false; data.error = ""; }
export function setDataForTest(tasks) { data.tasks = tasks; data.loaded = true; data.error = ""; }
