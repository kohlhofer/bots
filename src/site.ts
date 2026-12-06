// Site naming: which site a host belongs to, and whether a text names it. Pure, and no public-suffix list ships here: a short list of
// country second levels and shared platforms stands in for one (siteOf).
import { domainToASCII, domainToUnicode } from "node:url";

/** A text with its accents folded (NFKD, the marks stripped) and lower case: "Pastéis de Belém" is `pasteis de belem`. */
const fold = (s: string): string => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
/** A text as the site's name is looked for in it: accents folded, lower case, split on anything that is not a letter or a digit ("Tasca do Chiado" is `tasca`, `do`, `chiado`). */
export const tokens = (s: string): string[] => fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

const SECOND_LEVEL = new Set(["co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "com.pt", "org.pt", "com.br", "org.br", "gov.br", "com.au", "net.au", "org.au", "edu.au", "co.jp", "or.jp", "ne.jp", "co.nz", "co.za", "co.id", "com.mx", "com.ar", "com.tr", "com.cn", "com.pl", "co.in", "co.kr", "com.sg", "com.hk", "co.il", "com.es", "com.fr",
	// Shared platforms, whose tenants are different sites: a short label, or one commonly multi-tenant.
	"web.app", "run.app", "fly.dev", "now.sh", "uk.com", "us.com", "eu.com", "de.com", "gb.net", "uk.net", "co.com", "github.io", "gitlab.io", "pages.dev", "workers.dev", "netlify.app", "vercel.app", "herokuapp.com", "firebaseapp.com", "appspot.com", "azurewebsites.net", "cloudfront.net", "blogspot.com", "onrender.com", "glitch.me", "repl.co", "ngrok.io", "ngrok.app", "surge.sh", "ltd.uk", "sch.uk", "gv.at", "id.au"]);
/** A generic label under a two-letter country code is a second level too (`com.co`, `gov.it`). */
const GENERIC = new Set(["com", "net", "org", "gov", "edu", "co", "ac", "or", "ne", "go", "gob", "mil"]);
/** A host as the checker's keys and records hold it: lower case, no port, no brackets, no trailing dot (`tasca.pt.` is `tasca.pt`). */
export const normHost = (host: string): string => {
	let h = host.toLowerCase();
	// A port is stripped after a bracketed address, or from a name with one colon; an unbracketed IPv6 address has no port to strip.
	if (h.startsWith("[")) h = h.replace(/\]:\d+$/, "]");
	else if (h.indexOf(":") === h.lastIndexOf(":")) h = h.replace(/:\d+$/, "");
	return h.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
};
/** A site is a host's last two labels, or its last three when the last two are a short list of country second levels and shared platforms; an address with no letters (an IP literal) is its own, and so is a single label. A host with an empty label (`a..com`, `.com`) is no site: it is its own, starts with `?` and is never the same site as anything, so a form to it is a cross-site refusal. No public-suffix list ships here: a shared host the list does not know counts its tenants as one site. */
export function siteOf(host: string): string {
	const h = normHost(host);
	const l = h.split(".");
	if (h === "" || l.some((x) => x === "")) return `?${h}`;
	if (/^[\d.]+$/.test(h) || h.includes(":")) return h;
	if (l.length <= 2) return h;
	const last = l.slice(-2);
	return SECOND_LEVEL.has(last.join(".")) || (GENERIC.has(last[0]) && /^[a-z]{2}$/.test(last[1])) ? l.slice(-3).join(".") : last.join(".");
}
export const sameSite = (a: string, b: string): boolean => {
	const x = siteOf(a);
	return !x.startsWith("?") && x === siteOf(b);
};

const isName = (site: string): boolean => !site.startsWith("?") && !/^[\d.]+$/.test(site) && !site.includes(":") && site.includes(".");
/** The site of an address's host, as `siteOf` has it, or "" when it cannot be read. */
export function siteOfUrl(url: string): string {
	try {
		return siteOf(normHost(new URL(url).host));
	} catch {
		return "";
	}
}

/** The registrable domain of a host as written, IDN decoded and lower case (`le-bistro.fr`); empty for an address that is no name. */
export function siteDomain(host: string): string {
	const site = siteOf(host);
	return isName(site) ? domainToUnicode(site).toLowerCase() : "";
}
/** The registrable label of a host: `tasca` for www.tasca.pt and `lebistro` for www.le-bistro.fr (IDN decoded, only letters and digits), and none (empty) for an address that is no name. */
export function siteLabel(host: string): string {
	const d = siteDomain(host);
	return d === "" ? "" : tokens(d.split(".")[0]).join("");
}

/** Whether a text names the site: the domain is written out in it as a host (a run of letters, digits, hyphens and dots that equals the domain or ends in a dot and the domain, also inside an address: "www.cp.pt", "https://www.cp.pt/x"), or, unless `label` is false, some run of consecutive whole tokens, joined, is the label (4 characters at least). Accents are folded only in the label rule: the domain is matched as written, in its Unicode or its punycode form, so "tasca.pt" does not name `tásca.pt`. */
export function names(text: string, host: string, label = true): boolean {
	const name = siteLabel(host);
	const unicode = siteDomain(host);
	if (name === "" || unicode === "") return false;
	const forms = [...new Set([unicode, domainToASCII(unicode)])].filter(Boolean);
	for (const raw of text.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}\-.]+/gu) ?? []) {
		const h = raw.replace(/^\.+|\.+$/g, "");
		if (forms.some((d) => h === d || h.endsWith(`.${d}`))) return true;
	}
	if (!label || name.length < 4) return false;
	const tk = tokens(text);
	for (let i = 0; i < tk.length; i++) for (let j = i, joined = ""; j < tk.length && joined.length < name.length; j++) {
		joined += tk[j];
		if (joined === name) return true;
	}
	return false;
}
