// How the owner types a bots command here: `bots` for an installed copy (the installer puts it on the PATH), `node src/cli.ts` in a git clone.
import fs from "node:fs";
import path from "node:path";

export const CMD: string = fs.existsSync(path.join(import.meta.dirname, "..", ".bots-release")) ? "bots" : "node src/cli.ts";
