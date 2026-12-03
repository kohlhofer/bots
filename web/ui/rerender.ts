// redraw() (web/app/controller.ts, through web/lib/late.ts), as `render`: what a component calls after changing the page's own state outside React (web/state/ui.ts, a module's lines), so the components that read it (useUi) draw it. A write to the cache needs none.
import { rerender } from "../lib/late.ts";

export const useRerender = () => rerender as () => void;
export const render = (stick?: unknown, msg?: string | null) => rerender(stick, msg);
