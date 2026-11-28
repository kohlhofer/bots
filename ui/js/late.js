// Late binding of the two calls that point up the page, and the page-wide id to focus after the next render (a page asks, render takes). Everything that draws calls render() and the token calls forget(); main.js passes the real ones to wire() before anything runs, so no module imports the one above it.

let paint;
let drop;
export function rerender(...a) { return paint(...a); }
export function dropToken() { return drop(); }
export function wire(r, f) { paint = r; drop = f; }

let focusNext = null; // the id of the element to focus after the next render
export function takeFocusNext() { const id = focusNext; focusNext = null; return id; }
export function focusOnRender(id) { focusNext = id; }
