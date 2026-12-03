// The page's build: web/ to ui/app/ as one app.js and one app.css with fixed names, so the server lists them by name (docs/ui.md).
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
	root: here("."),
	base: "/ui/app/",
	plugins: [react()],
	logLevel: "warn",
	// The page's tests: the real controller and the React page on jsdom, with a fake fetch (test/page.ts).
	test: { environment: "jsdom", include: ["**/*.test.tsx", "**/*.test.ts"], root: here("."), restoreMocks: true },
	build: {
		outDir: here("../ui/app"),
		emptyOutDir: true,
		modulePreload: { polyfill: false },
		sourcemap: false,
		// One bundle on purpose (the server lists ui/app by name): its size is not a chunking problem.
		chunkSizeWarningLimit: 2000,
		target: "es2022",
		rollupOptions: {
			input: here("main.tsx"),
			output: { entryFileNames: "app.js", assetFileNames: "app.[ext]", codeSplitting: false },
		},
	},
});
