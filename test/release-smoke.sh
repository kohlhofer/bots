#!/bin/bash
# The post-release install smoke check: what a user gets from a published release, tried on this computer without touching what runs here.
#
#   bash test/release-smoke.sh [v0.7.6] [--repo owner/name] [--keep]
#
# With no tag it takes the latest published release. It downloads the release's tarball (the one the installer takes) and Bots.dmg,
# checks the DMG against the sha256 GitHub publishes for the asset (and a SHA256SUMS asset when the release has one), and on macOS
# checks the DMG's signature and notarization (spctl, stapler) and the app inside it (codesign --deep --strict, spctl), mounted
# read-only in the scratch folder: it is never copied to /Applications. Then it runs that release's own install/install.sh into a
# scratch HOME (no login agent, no browser), starts the installed copy through its bin/launch on a free port with a scratch house,
# checks that GET /api/status answers and that the copy reports the tag (bots version and GET /api/update), stops it and removes
# everything. Every command runs under `env -i`, so no BOTS_ variable of this shell reaches it.
#
# It never uses ~/.local/share/bots, the local.bots login agent, ~/Bots, the Keychain items of the live house or port 7766.
# It needs the network (api.github.com, codeload.github.com, github.com, nodejs.org) and node on PATH to read the release JSON.
# Exit 0 when every check passed; 1 on the first one that failed, with what it saw.
set -euo pipefail

REPO="kohlhofer/bots"
TAG=""
KEEP=0
while [ $# -gt 0 ]; do
	case "$1" in
		--repo) REPO="${2:?--repo needs owner/name}"; shift 2 ;;
		--keep) KEEP=1; shift ;;
		-h | --help) sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
		v[0-9]*) TAG="$1"; shift ;;
		*) echo "release-smoke: unknown argument $1 (try --help)" >&2; exit 64 ;;
	esac
done

say() { printf '%s\n' "$*"; }
pass() { printf 'ok   %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }
command -v node >/dev/null || fail "node is not on PATH (it reads the release JSON)"
for t in curl tar shasum; do command -v "$t" >/dev/null || fail "$t is missing"; done

S=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/bots-release-smoke-XXXXXX")" && pwd -P)
REAL_HOME=$(cd ~ && pwd -P)
case "$S" in "$REAL_HOME/Bots"* | "$REAL_HOME/.local/share/bots"* | "$REAL_HOME/.config/bots"*) fail "the scratch folder $S is inside a live folder" ;; esac
SCRATCH_HOME="$S/home"
HOUSE="$S/house"
ROOT="$SCRATCH_HOME/.local/share/bots"
MNT="$S/mnt"
mkdir -p "$SCRATCH_HOME" "$S/dl" "$S/tree"
PID=""
MOUNTED=0
cleanup() {
	if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
		kill -TERM "$PID" 2>/dev/null || true
		for _ in $(seq 1 50); do kill -0 "$PID" 2>/dev/null || break; sleep 0.2; done
		kill -KILL "$PID" 2>/dev/null || true
	fi
	# Anything still running from the scratch install (its path is unique to this run) ends too.
	pkill -f "$ROOT/" 2>/dev/null || true
	if [ "$MOUNTED" = 1 ]; then hdiutil detach -quiet "$MNT" 2>/dev/null || hdiutil detach -force -quiet "$MNT" 2>/dev/null || true; fi
	if [ "$KEEP" = 1 ]; then say "kept $S"; else rm -rf "$S"; fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# A clean environment for everything that runs the release: the scratch HOME, and nothing else of this shell's.
run_clean() { env -i HOME="$SCRATCH_HOME" PATH="/usr/bin:/bin:/usr/sbin:/sbin" SHELL=/bin/bash TMPDIR="$S" LANG=en_US.UTF-8 "$@"; }

# ---- the release ----
api="https://api.github.com/repos/$REPO/releases/$([ -n "$TAG" ] && echo "tags/$TAG" || echo latest)"
curl -fsSL -H 'accept: application/vnd.github+json' "$api" -o "$S/release.json" || fail "GitHub did not answer $api"
read_json() { node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(eval(process.argv[2]) ?? "")' "$S/release.json" "$1"; }
TAG=$(read_json 'r.tag_name')
[ -n "$TAG" ] || fail "the release JSON names no tag"
[ "$(read_json 'String(r.draft || r.prerelease)')" = "false" ] || fail "$TAG is a draft or a pre-release, which the installer cannot see"
case "$TAG" in v[0-9]*.[0-9]*.[0-9]*) ;; *) fail "$TAG is not a release tag" ;; esac
pass "release $TAG of $REPO is published"

# ---- the tarball the installer takes ----
curl -fsSL "https://codeload.github.com/$REPO/tar.gz/refs/tags/$TAG" -o "$S/dl/source.tar.gz" || fail "could not download the tarball of $TAG"
tar -xzf "$S/dl/source.tar.gz" -C "$S/tree" --strip-components=1 || fail "the tarball of $TAG does not unpack"
version=$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' "$S/tree/package.json" | head -1)
[ "v$version" = "$TAG" ] || fail "the tarball's package.json says $version, not ${TAG#v}"
[ -f "$S/tree/.node-version" ] && [ -f "$S/tree/install/install.sh" ] || fail "the tarball has no .node-version or install/install.sh"
pass "tarball unpacks, package.json says $version (sha256 $(shasum -a 256 "$S/dl/source.tar.gz" | cut -d' ' -f1); GitHub publishes none for it)"

# ---- Bots.dmg ----
dmg_url=$(read_json 'r.assets.find((a) => a.name === "Bots.dmg")?.browser_download_url')
[ -n "$dmg_url" ] || fail "$TAG has no Bots.dmg asset; the front page links the latest release's"
curl -fsSL "$dmg_url" -o "$S/dl/Bots.dmg" || fail "could not download Bots.dmg"
got=$(shasum -a 256 "$S/dl/Bots.dmg" | cut -d' ' -f1)
digest=$(read_json 'r.assets.find((a) => a.name === "Bots.dmg")?.digest')
if [ -n "$digest" ]; then
	[ "sha256:$got" = "$digest" ] || fail "Bots.dmg's sha256 $got is not GitHub's $digest"
	pass "Bots.dmg matches the asset digest GitHub publishes ($digest)"
else
	say "note Bots.dmg has no published digest; its sha256 is $got"
fi
sums_url=$(read_json 'r.assets.find((a) => /sha256|checksum/i.test(a.name))?.browser_download_url')
if [ -n "$sums_url" ]; then
	curl -fsSL "$sums_url" -o "$S/dl/sums" || fail "could not download $sums_url"
	grep -q "$got" "$S/dl/sums" || fail "Bots.dmg's sha256 is not in $(basename "$sums_url")"
	pass "Bots.dmg is in $(basename "$sums_url")"
fi

if [ "$(uname -s)" = Darwin ]; then
	out=$(spctl -a -t open --context context:primary-signature -vv "$S/dl/Bots.dmg" 2>&1) || fail "spctl refuses Bots.dmg: $out"
	case "$out" in *"source=Notarized Developer ID"*) ;; *) fail "spctl does not call Bots.dmg notarized: $out" ;; esac
	pass "spctl accepts Bots.dmg as Notarized Developer ID"
	out=$(xcrun stapler validate "$S/dl/Bots.dmg" 2>&1) || fail "Bots.dmg has no stapled ticket: $out"
	pass "Bots.dmg has its notarization ticket stapled"
	mkdir -p "$MNT"
	hdiutil attach -readonly -nobrowse -noautoopen -mountpoint "$MNT" "$S/dl/Bots.dmg" >"$S/attach.log" 2>&1 || fail "Bots.dmg does not mount: $(cat "$S/attach.log")"
	MOUNTED=1
	app="$MNT/Bots.app"
	[ -d "$app" ] || fail "Bots.dmg holds no Bots.app"
	out=$(codesign --verify --deep --strict -vv "$app" 2>&1) || fail "codesign refuses Bots.app: $out"
	pass "codesign --verify --deep --strict accepts Bots.app"
	out=$(spctl -a -t exec -vv "$app" 2>&1) || fail "spctl refuses Bots.app: $out"
	pass "spctl accepts Bots.app ($(printf '%s' "$out" | sed -n 's/^source=//p'))"
	hdiutil detach -quiet "$MNT" || hdiutil detach -force -quiet "$MNT"
	MOUNTED=0
else
	say "skip the DMG's signature checks: they need macOS"
fi

# ---- the installer, into the scratch HOME ----
port=$(node -e 'const s = require("net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); })')
[ "$port" != 7766 ] || fail "the free port came out as 7766"
run_clean BOTS_HOUSE="$HOUSE" BOTS_REPO="$REPO" bash "$S/tree/install/install.sh" --version "$TAG" --no-service --no-open --name Sam >"$S/install.log" 2>&1 || { cat "$S/install.log" >&2; fail "the installer of $TAG failed"; }
[ -f "$HOUSE/bots.yaml" ] || fail "the installer made no house in $HOUSE"
[ "$(readlink "$ROOT/current")" = "versions/$TAG" ] || fail "the installer's current is $(readlink "$ROOT/current"), not versions/$TAG"
out=$(run_clean BOTS_HOUSE="$HOUSE" "$SCRATCH_HOME/.local/bin/bots" version 2>&1) || fail "bots version failed: $out"
case "$out" in *"$TAG"*) ;; *) fail "bots version does not name $TAG: $out" ;; esac
pass "the installer put $TAG in a scratch HOME; bots version names it"

# ---- start it ----
# Not through run_clean: a function in the background is a subshell, and $! must be the process that becomes node (env and sh exec it).
env -i HOME="$SCRATCH_HOME" PATH="/usr/bin:/bin:/usr/sbin:/sbin" SHELL=/bin/bash TMPDIR="$S" LANG=en_US.UTF-8 \
	BOTS_HOUSE="$HOUSE" BOTS_PORT="$port" BOTS_KEYCHAIN_SERVICE=bots-release-smoke /bin/sh "$ROOT/bin/launch" up >"$S/up.log" 2>&1 &
PID=$!
ok=0
for _ in $(seq 1 90); do
	if curl -fsS "http://127.0.0.1:$port/api/status" -o "$S/status.json" 2>/dev/null; then ok=1; break; fi
	kill -0 "$PID" 2>/dev/null || break
	sleep 1
done
[ "$ok" = 1 ] || { tail -20 "$S/up.log" >&2; fail "the installed copy did not answer /api/status on port $port"; }
pass "GET /api/status answers on port $port"
token=$(cat "$SCRATCH_HOME/.config/bots/token")
curl -fsS -H "authorization: Bearer $token" "http://127.0.0.1:$port/api/update" -o "$S/update.json" || fail "GET /api/update did not answer"
running=$(node -e 'const u = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(`${u.kind} ${u.tag}`)' "$S/update.json")
[ "$running" = "installed $TAG" ] || fail "the running copy reports $running ($(cat "$S/update.json")), not installed $TAG"
pass "the running copy reports $running"
say "passed: $TAG installs, starts and answers"
