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
	// A plugin's page imports the SDK by its URL; in the tests that URL is the static file itself (web/public/sdk-v1.js).
	// The time limit is there to catch a hang: a test that takes 0.5 s here takes 4 s and more on GitHub's macOS runners.
	test: { environment: "jsdom", testTimeout: 30_000, hookTimeout: 30_000, include: ["**/*.test.tsx", "**/*.test.ts"], root: here("."), restoreMocks: true, alias: { "/ui/app/sdk-v1.js": here("public/sdk-v1.js") } },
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
