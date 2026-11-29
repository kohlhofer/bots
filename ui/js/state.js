// The page's shared state: what the server last said, what is typed and not yet sent, which disclosures are open.

// The first state of the page; resetForTest puts S back to a copy of it.
const fresh = () => ({
  status: null, model: null, personas: [], errors: {}, owner: { id: "", name: null }, messages: [], approvals: [], scriptSeen: {}, note: "",
  grants: [],        // the standing grants ("Always allow"), for the Approvals page
  always: {},        // card id -> {on, free: [argument names left free]}, what is ticked and not yet sent
  runs: [],          // today's runs: what the personas' state and the home page read
  dayRuns: null,     // the runs page's day, when it is not today
  runsDate: "", tx: null, flash: "", feed: null, feedError: "",
  live: {},          // persona -> {run, text, tools}, from run.live
  ptx: {},           // persona -> the transcript of its running run, for the steps in its chat
  sessions: {},      // persona -> its sessions and their compactions, for the dividers in its chat
  skills: {},        // persona -> its skills (name, summary, updated), for its setup page
  setup: {},         // persona -> its instructions, memory, access and skills, for its setup page
  connections: [],   // the apps and whether each is ready (never a value), for the apps and setup pages
  connInfo: null,    // what the listing said besides the connections: invalid, local, port, machine, file, version, writable
  connectionsError: "",
  setupError: "",
  settings: null,    // the house as it runs: model, plugins and this computer, for the Settings page
  settingsError: "",
  about: null,       // the profile as loaded, {text, hash, max}; edits live in draft.about until saved
  aboutError: "",
  feedback: {},      // persona -> Alex's Good and Not right on its replies
  review: null,      // the weekly scorecards, newest week first, for the Review page
  reviewError: "",
  cast: null,        // the cast report: one row per persona but the admin, for the Review page
  castError: "",
  outcomes: {},      // persona -> its scorecard lines, for the weekly-review line in its chat
  pages: [],         // the plugins' pages the sidebar shows: {plugin, id, label, module, styles} (ui/js/plugins.js)
  surfaces: [],      // the questions and forms still waiting for him, from the files, for the home page
  build: "",         // the page's build as the first /api/status gave it (noteBuild in data.js)
  stale: false,      // bots has restarted on other page code since: this page's modules are old
});
export const S = fresh();

export const draft = {};
export const opened = new Set();    // <details> left open, by key, kept across renders
export const expanded = new Set();  // clamped texts shown in full, by message id

// For tests: S, the drafts and the open disclosures as a page that has just started has them.
export function resetForTest() {
  for (const k of Object.keys(S)) delete S[k];
  Object.assign(S, fresh());
  for (const k of Object.keys(draft)) delete draft[k];
  opened.clear();
  expanded.clear();
}
