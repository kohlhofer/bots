// A placed SDK component. Keep the standard UI while its module loads or if the plugin fails.
import { useQuery } from "@tanstack/react-query";
import { queryClient } from "../data/cache.ts";
import { type ComponentType, type ReactNode } from "react";
import { usePersonas } from "../data/queries.ts";
import { loadPage, pageInfo, sdkModuleFor } from "./host.ts";
import { PageBoundary, PageContext } from "./sdk.tsx";

export function Slot({ place, persona, fallback, ...props }: { place: string; persona?: string; fallback?: ReactNode; [key: string]: unknown }) {
	const page = usePersonas().pages.find((p) => p.place === place);
	// Several components may need the same module before the first import finishes.
	useQuery({
		queryKey: ["slot", page?.plugin, page?.id], enabled: !!page, staleTime: Infinity,
		queryFn: async () => { if (page) await loadPage(page); return true; },
		notifyOnChangeProps: "all",
	}, queryClient);
	const View = page && sdkModuleFor(page)?.default as ComponentType<Record<string, unknown>> | undefined;
	if (!page || !View) return fallback ?? null;
	return <PageContext.Provider value={pageInfo(page, persona)}>
		<PageBoundary key={page.plugin + "/" + page.id} label={page.label} fallback={fallback ?? <></>}>
			<View {...props} persona={persona} />
		</PageBoundary>
	</PageContext.Provider>;
}
