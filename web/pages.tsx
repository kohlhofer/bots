// The pages, by the kind the controller names in its frame (web/app/controller.ts paintFrame()): each is a bar and a main,
// drawn in the sheet, with the banners between them.
import { createElement, type ReactNode } from "react";
import { ChatBar, ChatMain } from "./chat/Chat.tsx";
import { BotsBar, BotsMain, HomeMain } from "./home/Home.tsx";
import { RunBar, RunMain, RunsBar, RunsMain } from "./runs/Runs.tsx";
import { SearchBar, SearchMain } from "./search/Search.tsx";
import { FeedBar, FeedMain } from "./feed/Feed.tsx";
import { ApprovalsBar, ApprovalsMain } from "./approvals/Approvals.tsx";
import { SetupBar, SetupMain } from "./setup/Setup.tsx";
import { SettingsBar, SettingsMain } from "./settings/Settings.tsx";

export type Page = { kind: "chat"; id: string } | { kind: "home" } | { kind: "bots" } | { kind: "runs" } | { kind: "run"; id: string } | { kind: "search"; q: string } | { kind: "feed" } | { kind: "approvals" } | { kind: "setup"; id: string; tab: string } | { kind: "settings" } | { kind: "plugin" };

/** A page's bar and main; a plugin's page is not here, since its module draws it (the shell hosts it, web/plugins/host.ts). */
export function pageParts(page: Exclude<Page, { kind: "plugin" }>): { bar: ReactNode; main: ReactNode } {
	switch (page.kind) {
		case "chat":
			// Keyed by the persona, so a form or field open in one chat does not carry over to the next.
			return { bar: <ChatBar key={"chat-bar:" + page.id} id={page.id} />, main: <ChatMain key={"chat-main:" + page.id} id={page.id} /> };
		case "home":
			return { bar: null, main: <HomeMain /> };
		case "bots":
			return { bar: <BotsBar />, main: <BotsMain /> };
		case "runs":
			return { bar: <RunsBar />, main: <RunsMain /> };
		case "run":
			return { bar: <RunBar key={"run-bar:" + page.id} id={page.id} />, main: <RunMain key={"run-main:" + page.id} id={page.id} /> };
		case "settings":
			return { bar: createElement(SettingsBar), main: createElement(SettingsMain) };
		case "setup":
			// Keyed by the persona: a form, confirm or dialog open on one bot's Setup does not carry over to the next one's.
			return { bar: <SetupBar key={"setup-bar-" + page.id} id={page.id} />, main: <SetupMain key={"setup-" + page.id} id={page.id} tab={page.tab} /> };
		case "approvals":
			return { bar: <ApprovalsBar />, main: <ApprovalsMain /> };
		case "feed":
			return { bar: <FeedBar />, main: <FeedMain /> };
		case "search":
			return { bar: <SearchBar q={page.q} />, main: <SearchMain q={page.q} /> };
	}
}
