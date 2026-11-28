// A typo in a declaration (effects for effect). An untyped object, so the type checker does not stop it first.
import { echo } from "../tool.ts";

const tool = { ...echo("badkey_tool"), effects: "read" };
export default { name: "badkey", tools: () => [tool] };
