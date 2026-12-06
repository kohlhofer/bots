// The plugins' page SDK, version 1 (docs/plugins.md, Pages written with the SDK). A plugin's page imports it by this URL:
//   import { h, usePage, useApi, Page } from "/ui/app/sdk-v1.js";
// The page's bundle (web/plugins/sdk.tsx) puts the SDK on globalThis before it imports any plugin's module; this file only hands it out,
// so the plugin's page uses the page's own React and data cache. Version 1 only ever adds.
const sdk = globalThis.__bots_sdk_v1;
if (!sdk) throw new Error("the page's SDK is not loaded: this module is for a plugin's page inside bots");
export const { version, h, Fragment, useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback, useContext, createContext, usePage, useApi, useCall, useEvent, useSocket, useHouse, useEscape, confirm, closeConfirm, refreshApps, signal, tools, who, hue, plural, Page, Panel, Bar, Avatar, Icon, Markdown, Time, ViewCard } = sdk;
export default sdk;
