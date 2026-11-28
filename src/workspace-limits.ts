// What a workspace (src/workspace.ts) may use, apart from the module that runs one, so the prompt can say it without loading the container code.

/** Commands one workspace runs at once; its guest (src/ws-guest.js) has as many slots. */
export const SLOTS = 8;
/** What a workspace may use, until the Setup page lets the owner set them per persona. */
export const WORKSPACE_DEFAULTS = { cpus: 4, memoryMb: 8192, diskGb: 20, idleMs: 4 * 60 * 60_000 } as const;
/** Background commands one workspace runs at once (src/ws-jobs.ts); each holds a slot, so commands can still run beside them. */
export const MAX_BACKGROUND = 4;
