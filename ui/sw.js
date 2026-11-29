// The page's service worker: it only shows the pushes bots sends (src/push.ts) and opens the page where one points. It caches nothing,
// so the page always comes from bots itself. Served at /sw.js, so its scope is the whole page.
self.addEventListener("push", (event) => {
  let note = {};
  try { note = event.data ? event.data.json() : {}; } catch (_) {}
  event.waitUntil(self.registration.showNotification(note.title || "Bots", { body: note.body || "", tag: "bots-approvals", icon: "/icon-192.png", data: { url: note.url || "/#/approvals" } }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((wins) => {
    for (const w of wins) if ("focus" in w) return w.navigate(url).then((x) => (x || w).focus());
    return self.clients.openWindow(url);
  }));
});
