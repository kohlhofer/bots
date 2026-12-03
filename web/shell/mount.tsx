// Mounts the shell on #root, inside the query cache's provider (web/data), before the controller starts, and gives the controller the plugins' host
// (setPluginHost); sends a held press of a question when the tab goes away. Tests unmount `root`.
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { setPluginHost } from "../lib/late.ts";
import { pluginHost } from "../plugins/host.ts";
import { flush } from "../surface/model.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "../data/cache.ts";
import { Shell } from "./Shell.tsx";

export const root = createRoot(document.getElementById("root")!);
flushSync(() => root.render(<QueryClientProvider client={queryClient}><Shell /></QueryClientProvider>));
setPluginHost(pluginHost);
// A question's press held for its Undo goes at once when the tab closes or goes to the background (docs/surfaces.md): a phone's background
// tab stops its timers and fires visibilitychange, not always pagehide, and a desktop tab switched away from fires it too.
window.addEventListener("pagehide", flush);
document.addEventListener("visibilitychange", () => { if (document.hidden) flush(); });
