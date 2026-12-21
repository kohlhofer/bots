// The core's helpers a plugin may import, beside the types in src/plugin-api.ts: the one other file of src/ a plugin of this repo imports
// (test/plugin-imports.test.ts holds them to it). Each name here is API: it changes only with PLUGIN_API, and the version only ever adds
// (14 made this file). These are runtime imports, so a plugin outside this repo, which imports nothing at runtime, uses its env instead
// (env.ulid, env.text, env.writeFile) or carries its own.

// An atomic write: a temp file beside it, fsynced, renamed over it, the folder fsynced.
export { writeAtomic } from "./fsx.ts";
// A ULID at a given time (env.ulid is one at the house's clock), and the house's id shapes: a persona's id, a message's or a task's id, an MCP agent's name.
export { AGENT_NAME, PERSONA, TOKEN, ulid } from "./house.ts";
// The local date, YYYY-MM-DD, that names a runs/ folder.
export { localDate } from "./records.ts";
// Text checks a persona's words go through: hidden characters, control characters made visible, a quote block, a byte or character limit.
export { chars, escapeControls, HIDDEN, hasHidden, quote, truncateBytes } from "./text.ts";
// A key file in ~/.config/bots/: whether a name may be one, the rule a refused name is told, its key read with the owner-only checks, and a line logged once.
export { isKeyFileName, KEY_FILE_RULE, readKeyFile, sayOnce } from "./secret-file.ts";
// A model on an OpenAI-compatible server: whether a key would go over plain http to another computer, and one GET /models that lists it.
// src/model.ts is imported when probeModel is called, not before: src/providers.ts imports the model provider plugins, which import this file.
export { keyOverPlainHttp } from "./plain-http.ts";
export const probeModel: typeof import("./model.ts").probeModel = async (...a) => (await import("./model.ts")).probeModel(...a);
// The computer bots runs on, as the core reads it (env.host in a call).
export { host } from "./platform.ts";
// API 18: check both spellings of an owner-selected path and walk it one pinned directory at a time.
export { checkPath, expandHome } from "./shell-box.ts";
export { withPinnedPath } from "./house.ts";
