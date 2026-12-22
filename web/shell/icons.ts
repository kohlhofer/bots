// The page's icons, as SVG path data: the rail's places and the small actions. React draws them (Icon.tsx); a plugin's page gets them through its context (web/plugins/dom.ts).
export const ICONS: Record<string, string> = {
  reorder: "M3 7l4-4 4 4M7 3v18m6-4 4 4 4-4M17 21V3",
  up: "M12 19V5M5 12l7-7 7 7",
  menu: "M4 7h16M4 12h16M4 17h16",
  compose: "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z",
  x: "M6 6l12 12M18 6 6 18",
  chev: "M6 9l6 6 6-6",
  clip: "M21.4 11.1l-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5",
  check: "M5 12.5l4.5 4.5L19 7",
  pause: "M9 5.5v13M15 5.5v13",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14ZM20 20l-4-4",
  // The rail's places.
  home: "M4 10.5 12 4l8 6.5V19a1 1 0 0 1-1 1h-4.5v-5.5h-5V20H5a1 1 0 0 1-1-1Z",
  approvals: "M12 3.5 5 6.2v5.3c0 4.2 2.9 7.6 7 9 4.1-1.4 7-4.8 7-9V6.2ZM9 12l2.2 2.2L15.5 10",
  board: "M5 4.5h3.5a.5.5 0 0 1 .5.5v14a.5.5 0 0 1-.5.5H5a.5.5 0 0 1-.5-.5V5a.5.5 0 0 1 .5-.5ZM10.25 4.5h3.5a.5.5 0 0 1 .5.5v9a.5.5 0 0 1-.5.5h-3.5a.5.5 0 0 1-.5-.5V5a.5.5 0 0 1 .5-.5ZM15.5 4.5H19a.5.5 0 0 1 .5.5v5.5a.5.5 0 0 1-.5.5h-3.5a.5.5 0 0 1-.5-.5V5a.5.5 0 0 1 .5-.5Z",
  bots: "M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7ZM3 20c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5M16 4.3a3.5 3.5 0 0 1 0 6.4M18 14.8c1.8.7 3 2.6 3 5.2",
  back: "M15 5l-7 7 7 7",
  activity: "M3.5 12h3.5l2.5-6.5 5 13 2.5-6.5h3.5",
  runs: "M8 5.5v13l10.5-6.5Z",
  page: "M5 4.5h5.5v5.5H5ZM13.5 4.5H19V10h-5.5ZM5 14h5.5v5.5H5ZM13.5 14H19v5.5h-5.5Z",
  settings: "M4 7h9M17 7h3M4 17h3M11 17h9M15 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM9 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z",
};
