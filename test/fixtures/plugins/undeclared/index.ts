// Declares nothing: the core treats it as acting outside the house and bringing in outside text.
import { definePlugin } from "../../../../src/plugin-api.ts";
import { echo } from "../tool.ts";

export default definePlugin({ name: "undeclared", tools: () => [echo("undeclared_tool")] });
