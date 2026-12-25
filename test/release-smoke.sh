#!/bin/bash
# The post-release install smoke check: what a user gets from a published release, tried on this computer without touching what runs here.
#
#   bash test/release-smoke.sh [v0.7.26] [--repo owner/name] [--keep]
#   bash test/release-smoke.sh v0.7.26 --assets <folder> [--no-dmg] [--ad-hoc]     the same on files that are not published yet
#
# With no tag it takes the latest published release. It downloads the release's signed list (SHA256SUMS, SHA256SUMS.sig), its tarball and
# Bots.dmg, checks the signature with openssl against the keys the release's own installer carries and this checkout's (RELEASE_KEYS in
# install/install.sh), checks both files against the list, and on macOS checks the DMG's signature and notarization (spctl, stapler) and the
# app inside it (codesign --deep --strict, spctl), mounted read-only in the scratch folder: it is never copied to /Applications (--ad-hoc: a
# DMG that is not notarized, so only codesign). Then it runs that release's own install/install.sh, signature check included, into a
# scratch HOME (no login agent, no browser), starts the installed copy through its bin/launch on a free port with a scratch house,
# checks that GET /api/status answers and that the copy reports the tag (bots version and GET /api/update), stops it and removes
# everything. Every command runs under `env -i`, so no BOTS_ variable of this shell reaches it.
#
# It never uses ~/.local/share/bots, the local.bots login agent, ~/Bots, the Keychain items of the live house or port 7766.
# It needs the network (api.github.com, github.com, nodejs.org, registry.npmjs.org) and node on PATH to read the release JSON.
# Exit 0 when every check passed; 1 on the first one that failed, with what it saw.
set -euo pipefail

REPO="kohlhofer/bots"
TAG=""
KEEP=0
ASSETS=""
DMG=1
ADHOC=0
while [ $# -gt 0 ]; do
	case "$1" in
		--repo) REPO="${2:?--repo needs owner/name}"; shift 2 ;;
		--keep) KEEP=1; shift ;;
		--assets) ASSETS=$(cd "${2:?--assets needs a folder}" && pwd -P); shift 2 ;;
		--no-dmg) DMG=0; shift ;;
		--ad-hoc) ADHOC=1; shift ;;
		-h | --help) sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
		v[0-9]*) TAG="$1"; shift ;;
		*) echo "release-smoke: unknown argument $1 (try --help)" >&2; exit 64 ;;
	esac
done

say() { printf '%s\n' "$*"; }
pass() { printf 'ok   %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }
command -v node >/dev/null || fail "node is not on PATH (it reads the release JSON)"
for t in curl tar shasum openssl; do command -v "$t" >/dev/null || fail "$t is missing"; done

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
if [ -n "$ASSETS" ]; then
	[ -n "$TAG" ] || fail "--assets needs the tag too"
	mkdir -p "$S/releases"
	ln -s "$ASSETS" "$S/releases/$TAG"
	DOWNLOADS="file://$S/releases"
else
	api="https://api.github.com/repos/$REPO/releases/$([ -n "$TAG" ] && echo "tags/$TAG" || echo latest)"
	curl -fsSL -H 'accept: application/vnd.github+json' "$api" -o "$S/release.json" || fail "GitHub did not answer $api"
	read_json() { node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(eval(process.argv[2]) ?? "")' "$S/release.json" "$1"; }
	TAG=$(read_json 'r.tag_name')
	[ -n "$TAG" ] || fail "the release JSON names no tag"
	[ "$(read_json 'String(r.draft || r.prerelease)')" = "false" ] || fail "$TAG is a draft or a pre-release, which the installer cannot see"
	pass "release $TAG of $REPO is published"
	DOWNLOADS="https://github.com/$REPO/releases/download"
fi
case "$TAG" in v[0-9]*.[0-9]*.[0-9]*) ;; *) fail "$TAG is not a release tag" ;; esac
take() { curl -fsSL "$DOWNLOADS/$TAG/$1" -o "$S/dl/$1" || fail "$TAG has no $1"; }
listed() {
	want=$(awk -v f="$1" '$2 == f { print $1 }' "$S/dl/SHA256SUMS")
	got=$(shasum -a 256 "$S/dl/$1" | cut -d' ' -f1)
	[ -n "$want" ] && [ "$want" = "$got" ] || fail "$1's sha256 $got is not the one the signed list gives (${want:-none})"
	pass "$1 is the file that was signed (sha256 $got)"
}

# ---- the signature and the tarball the installer takes ----
take SHA256SUMS
take SHA256SUMS.sig
take "bots-$TAG.tar.gz"
listed "bots-$TAG.tar.gz"
tar -xzf "$S/dl/bots-$TAG.tar.gz" -C "$S/tree" --strip-components=1 || fail "the tarball of $TAG does not unpack"
version=$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' "$S/tree/package.json" | head -1)
[ "v$version" = "$TAG" ] || fail "the tarball's package.json says $version, not ${TAG#v}"
for f in .node-version .node-sha256 install/install.sh; do [ -f "$S/tree/$f" ] || fail "the tarball has no $f"; done
pass "tarball unpacks, package.json says $version"
# The keys of an installer, one file each: a signature must be from one of them.
signed_by() {
	mkdir -p "$S/$2"
	awk -v out="$S/$2/" '/^-----BEGIN PUBLIC KEY-----$/ { n++; on = 1 } on { print > (out n ".pem") } /^-----END PUBLIC KEY-----$/ { on = 0 }' "$1"
	for k in "$S/$2"/*.pem; do
		[ -f "$k" ] && openssl dgst -sha256 -verify "$k" -signature "$S/dl/SHA256SUMS.sig" "$S/dl/SHA256SUMS" >/dev/null 2>&1 && return 0
	done
	return 1
}
signed_by "$S/tree/install/install.sh" keys-release || fail "SHA256SUMS.sig is from no key the release's installer lists"
here="$(cd "$(dirname "$0")/.." && pwd -P)/install/install.sh"
if [ -f "$here" ] && grep -q '^-----BEGIN PUBLIC KEY-----$' "$here"; then signed_by "$here" keys-here || fail "SHA256SUMS.sig is from no key this checkout's installer lists"; fi
pass "SHA256SUMS is signed with a release key"

# ---- Bots.dmg ----
if [ "$DMG" = 1 ]; then
	take Bots.dmg
	listed Bots.dmg
fi

if [ "$DMG" = 0 ]; then
	say "skip Bots.dmg (--no-dmg)"
elif [ "$(uname -s)" = Darwin ]; then
	if [ "$ADHOC" = 0 ]; then
		out=$(spctl -a -t open --context context:primary-signature -vv "$S/dl/Bots.dmg" 2>&1) || fail "spctl refuses Bots.dmg: $out"
		case "$out" in *"source=Notarized Developer ID"*) ;; *) fail "spctl does not call Bots.dmg notarized: $out" ;; esac
		pass "spctl accepts Bots.dmg as Notarized Developer ID"
		out=$(xcrun stapler validate "$S/dl/Bots.dmg" 2>&1) || fail "Bots.dmg has no stapled ticket: $out"
		pass "Bots.dmg has its notarization ticket stapled"
	fi
	mkdir -p "$MNT"
	hdiutil attach -readonly -nobrowse -noautoopen -mountpoint "$MNT" "$S/dl/Bots.dmg" >"$S/attach.log" 2>&1 || fail "Bots.dmg does not mount: $(cat "$S/attach.log")"
	MOUNTED=1
	app="$MNT/Bots.app"
	[ -d "$app" ] || fail "Bots.dmg holds no Bots.app"
	out=$(codesign --verify --deep --strict -vv "$app" 2>&1) || fail "codesign refuses Bots.app: $out"
	pass "codesign --verify --deep --strict accepts Bots.app"
	cmp -s "$app/Contents/Resources/install.sh" "$S/tree/install/install.sh" || fail "Bots.app carries another installer than the release"
	pass "Bots.app carries the release's installer"
	if [ "$ADHOC" = 0 ]; then
		out=$(spctl -a -t exec -vv "$app" 2>&1) || fail "spctl refuses Bots.app: $out"
		pass "spctl accepts Bots.app ($(printf '%s' "$out" | sed -n 's/^source=//p'))"
	fi
	hdiutil detach -quiet "$MNT" || hdiutil detach -force -quiet "$MNT"
	MOUNTED=0
else
	say "skip the DMG's signature checks: they need macOS"
fi

# ---- the installer, into the scratch HOME ----
port=$(node -e 'const s = require("net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); })')
[ "$port" != 7766 ] || fail "the free port came out as 7766"
run_clean BOTS_HOUSE="$HOUSE" BOTS_REPO="$REPO" BOTS_DOWNLOADS="$DOWNLOADS" bash "$S/tree/install/install.sh" --version "$TAG" --no-service --no-open --name Sam >"$S/install.log" 2>&1 || { cat "$S/install.log" >&2; fail "the installer of $TAG failed"; }
[ -f "$HOUSE/bots.yaml" ] || fail "the installer made no house in $HOUSE"
[ "$(readlink "$ROOT/current")" = "versions/$TAG" ] || fail "the installer's current is $(readlink "$ROOT/current"), not versions/$TAG"
out=$(run_clean BOTS_HOUSE="$HOUSE" "$SCRATCH_HOME/.local/bin/bots" version 2>&1) || fail "bots version failed: $out"
case "$out" in *"$TAG"*) ;; *) fail "bots version does not name $TAG: $out" ;; esac
grep -q "The release's signature is good" "$S/install.log" || fail "the installer did not check the signature"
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
