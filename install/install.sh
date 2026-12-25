#!/bin/bash
# Installs bots for the user who runs it, with nothing else needed: no admin password, no Homebrew, no git, no Node of your own.
#
#   curl -fsSL https://raw.githubusercontent.com/kohlhofer/bots/main/install/install.sh | bash
#
# What it does, each step skipped when it is already done, so running it again repairs or updates an install:
#   1. downloads the latest release (or --version vX.Y.Z) into ~/.local/share/bots/versions/<tag>, once its signature checks against
#      the keys below; a release with no signature, or a wrong one, is refused
#   2. downloads the Node that release names in .node-version from nodejs.org, checked against the sha256 the release carries
#   3. installs the release's packages with that Node (npm ci --omit=dev)
#   4. points ~/.local/share/bots/current at it, and puts the `bots` command in ~/.local/bin
#   5. makes your house, ~/Bots, when there is none (an existing house is never touched)
#   6. installs the login agent that keeps bots running (bots service install), then opens bots in your browser (bots open)
#
# Options: --version <tag>  a release other than the latest (one that is still on this computer needs no download)
#          --name <name>    how the personas address you in a new house (default: the first name of your account)
#          --no-service     do not install the login agent
#          --no-open        do not open the browser
#          --from-dir <dir> install the bots tree in <dir> instead of a download, with no signature check (for testing the installer)
# Environment: BOTS_APP_ROOT (default ~/.local/share/bots), BOTS_HOUSE and BOTS_PORT (default: what the login agent that is there has, else
# ~/Bots and the port in its bots.yaml), BOTS_REPO (default kohlhofer/bots), BOTS_DOWNLOADS (where release files are, for a test).
# Uninstall: bots uninstall. Your house (~/Bots) and ~/.config/bots stay.
set -euo pipefail

# The public keys releases are signed with: the one list, which src/release.ts and Bots.app read from this file too. A release is good when any one
# of them signed it, so a key is replaced by adding the new one here, releasing with the old one, and taking the old one out in a later release
# (docs/releasing.md, The release key). PEM, ECDSA P-256: the kind the openssl of every Mac and Linux can check.
RELEASE_KEYS='
-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEp8zMkpzPeuOBPKDqVSFMxl1AuJ76
QjrHXlqwF3kDZ+9KNEy1Pr7fhEeoajCn0dkX5ozqvgZuoyEy0O+/Pxd2gA==
-----END PUBLIC KEY-----
'

REPO="${BOTS_REPO:-kohlhofer/bots}"
ROOT="${BOTS_APP_ROOT:-$HOME/.local/share/bots}"
DOWNLOADS="${BOTS_DOWNLOADS:-https://github.com/$REPO/releases/download}"
BIN="$HOME/.local/bin"
TAG=""
NAME=""
FROM=""
SERVICE=1
OPEN=1

say() { printf '\033[1m%s\033[0m\n' "$*"; }
fail() { printf 'bots install: %s\n' "$*" >&2; exit 1; }

# The value of an option, which must be there and not be the next option.
value() { case "${2:-}" in '' | -*) fail "$1 needs a value: $1 $3" ;; esac; }
while [ $# -gt 0 ]; do
	case "$1" in
		--version) value --version "${2:-}" vX.Y.Z; TAG="$2"; shift 2 ;;
		--name) value --name "${2:-}" "<your first name>"; NAME="$2"; shift 2 ;;
		--from-dir) value --from-dir "${2:-}" "<folder>"; FROM="$2"; shift 2 ;;
		--no-service) SERVICE=0; shift ;;
		--no-open) OPEN=0; shift ;;
		-h | --help) sed -n '2,22p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//'; exit 0 ;;
		*) fail "unknown option $1 (try --help)" ;;
	esac
done

case "$(uname -s)" in
	Darwin) OS=darwin ;;
	Linux) OS=linux ;;
	*) fail "bots installs on macOS and Linux, not $(uname -s)." ;;
esac
case "$(uname -m)" in
	arm64 | aarch64) ARCH=arm64 ;;
	x86_64) ARCH=x64 ;;
	*) fail "bots installs on arm64 or x86_64, not $(uname -m)." ;;
esac
for tool in curl tar awk; do command -v "$tool" >/dev/null || fail "$tool is missing."; done
if command -v shasum >/dev/null; then SHA="shasum -a 256"; elif command -v sha256sum >/dev/null; then SHA="sha256sum"; else fail "shasum or sha256sum is missing."; fi

# ---- what is here already ----
# A login agent that is there says which house and port bots runs with: running the installer again repairs that one, not ~/Bots.
LABEL="${BOTS_SERVICE_LABEL:-local.bots}"
agent_env() {
	if [ "$OS" = darwin ]; then
		# PlistBuddy says "File Doesn't Exist" where the value goes, so it is only asked about a file that is there, and heard only when it found one.
		local plist="$HOME/Library/LaunchAgents/$LABEL.plist" value
		[ -f "$plist" ] || return 0
		if value=$(/usr/libexec/PlistBuddy -c "Print :EnvironmentVariables:$1" "$plist" 2>/dev/null); then printf '%s\n' "$value"; fi
	else
		sed -n "s/^Environment=\"\{0,1\}$1=\(.*\)\$/\1/p" "$HOME/.config/systemd/user/$LABEL.service" 2>/dev/null | head -1 | sed -e 's/"$//' -e 's/\\\(.\)/\1/g' || true
	fi
}
if [ -z "${BOTS_HOUSE:-}" ]; then BOTS_HOUSE=$(agent_env BOTS_HOUSE); fi
if [ -z "${BOTS_PORT:-}" ]; then BOTS_PORT=$(agent_env BOTS_PORT); fi
HOUSE="${BOTS_HOUSE:-$HOME/Bots}"
if [ -n "$BOTS_PORT" ]; then export BOTS_PORT; else unset BOTS_PORT; fi

mkdir -p "$ROOT/versions" "$ROOT/node" "$ROOT/bin" "$BIN"
WORK=$(mktemp -d "$ROOT/.install-XXXXXX")
trap 'rm -rf "$WORK"' EXIT

# get <url> <file>: downloads it. When it cannot, HTTP is the server's answer (000: none) and WHY a sentence.
HTTP=""
WHY=""
get() {
	local rc=0 host
	host=$(printf '%s' "$1" | sed -E 's#^[a-z]+://([^/]*).*#\1#')
	HTTP=$(curl -sSL --retry 2 --connect-timeout 20 -o "$2" -w '%{http_code}' "$1" 2>"$WORK/curl.err") || rc=$?
	case "$rc" in
		0) ;;
		5 | 6 | 7 | 28 | 35) HTTP=000; WHY="this computer could not reach $host. Check that it is online, then run this again."; return 1 ;;
		*) HTTP=000; WHY="$host did not answer as it should ($(tr -d '\r' <"$WORK/curl.err" | tail -1))."; return 1 ;;
	esac
	case "$HTTP" in
		2?? | 000) return 0 ;; # 000 with no error is a file:// address
		403 | 429) WHY="$host takes no more requests from your network for now (it answered $HTTP). Wait an hour, then run this again."; return 1 ;;
		*) WHY="$host answered $HTTP for $1."; return 1 ;;
	esac
}

# ---- 1. the release ----
if [ -n "$FROM" ]; then
	[ -f "$FROM/src/cli.ts" ] || fail "$FROM does not hold bots (no src/cli.ts)."
	version=$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' "$FROM/package.json" | head -1)
	[ -n "$TAG" ] || TAG="v$version"
elif [ -z "$TAG" ]; then
	say "Asking GitHub for the latest release of $REPO"
	get "https://api.github.com/repos/$REPO/releases/latest" "$WORK/latest.json" || { [ "$HTTP" = 404 ] && fail "$REPO has no published release yet."; fail "$WHY"; }
	TAG=$(sed -n 's/^[[:space:]]*"tag_name":[[:space:]]*"\([^"]*\)".*/\1/p' "$WORK/latest.json" | head -1)
	[ -n "$TAG" ] || fail "GitHub named no latest release for $REPO."
fi
printf '%s\n' "$TAG" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$' || fail "$TAG is not a release tag (v1.2.3)."

# Downloads bots-<tag>.tar.gz to $WORK/release.tar.gz and checks it: SHA256SUMS must be signed by one of RELEASE_KEYS, and must name the file
# with its hash. The name carries the tag, so the files of one release do not pass for another's.
fetch_release() {
	local file="bots-$TAG.tar.gz" want got k good=""
	case "$RELEASE_KEYS" in *"BEGIN PUBLIC KEY"*) ;; *) fail "this installer carries no release key, so it cannot check a download. Use the installer of a published release." ;; esac
	command -v openssl >/dev/null || fail "openssl is missing, and it checks that the release is the real one. Install it (for example: sudo apt install openssl), then run this again."
	if ! get "$DOWNLOADS/$TAG/SHA256SUMS" "$WORK/SHA256SUMS" || ! get "$DOWNLOADS/$TAG/SHA256SUMS.sig" "$WORK/SHA256SUMS.sig"; then
		[ "$HTTP" = 404 ] || fail "$WHY"
		fail "there is no signed release $TAG of $REPO, so nothing was installed. Releases before v0.7.26 carry no signature: one of those runs only while its copy is still in $ROOT/versions."
	fi
	printf '%s\n' "$RELEASE_KEYS" | awk -v out="$WORK/key-" '/BEGIN PUBLIC KEY/ { n++ } n && NF { print > (out n ".pem") }'
	for k in "$WORK"/key-*.pem; do
		if openssl dgst -sha256 -verify "$k" -signature "$WORK/SHA256SUMS.sig" "$WORK/SHA256SUMS" >/dev/null 2>&1; then good=1; break; fi
	done
	[ -n "$good" ] || fail "the signature of $TAG is not from a key this installer knows, so nothing was installed. If a new installer is out, use that one; if not, please report it."
	want=$(awk -v f="$file" '$2 == f { print $1 }' "$WORK/SHA256SUMS")
	[ -n "$want" ] || fail "the signed list of $TAG does not name $file, so nothing was installed."
	say "Downloading bots $TAG"
	get "$DOWNLOADS/$TAG/$file" "$WORK/release.tar.gz" || fail "$WHY"
	got=$($SHA "$WORK/release.tar.gz" | cut -d' ' -f1)
	[ "$got" = "$want" ] || fail "the download of $TAG is not the file that was signed, so nothing was installed. Run this again; if it happens twice, please report it."
	say "The release's signature is good"
}

DEST="$ROOT/versions/$TAG"
if [ -f "$DEST/.bots-release" ] && [ -z "$FROM" ]; then
	say "bots $TAG is already downloaded"
else
	TREE="$WORK/tree"
	mkdir -p "$TREE"
	if [ -n "$FROM" ]; then
		say "Copying bots from $FROM"
		if git -C "$FROM" rev-parse --git-dir >/dev/null 2>&1; then
			(cd "$FROM" && git ls-files -z --cached --others --exclude-standard | xargs -0 tar -cf - 2>/dev/null) | tar -xf - -C "$TREE"
		else
			(cd "$FROM" && tar --exclude ./node_modules --exclude ./.git -cf - .) | tar -xf - -C "$TREE"
		fi
	else
		fetch_release
		tar -xzf "$WORK/release.tar.gz" -C "$TREE" --strip-components=1 || fail "$TAG could not be unpacked."
	fi
	[ -f "$TREE/src/cli.ts" ] && [ -f "$TREE/.node-version" ] || fail "$TAG has no src/cli.ts or .node-version."
	[ -n "$FROM" ] || grep -q "^[[:space:]]*\"version\":[[:space:]]*\"${TAG#v}\"" "$TREE/package.json" || fail "the release $TAG says it is another version."
fi

# ---- 2. Node ----
NODE_VERSION=$(tr -d ' \nv' <"${TREE:-$DEST}/.node-version")
NODE_DIR="$ROOT/node/$NODE_VERSION"
if [ ! -x "$NODE_DIR/bin/node" ]; then
	name="node-v$NODE_VERSION-$OS-$ARCH"
	say "Downloading Node $NODE_VERSION"
	base="https://nodejs.org/dist/v$NODE_VERSION"
	# The release names the hash itself (.node-sha256). Only one from before that file is checked against the list nodejs.org serves beside Node.
	sums="${TREE:-$DEST}/.node-sha256"
	if [ ! -f "$sums" ]; then
		sums="$WORK/SHASUMS256.txt"
		get "$base/SHASUMS256.txt" "$sums" || fail "$WHY"
	fi
	want=$(awk -v f="$name.tar.gz" '$2 == f { print $1 }' "$sums")
	[ -n "$want" ] || fail "no checksum is known for $name.tar.gz, so Node was not installed."
	get "$base/$name.tar.gz" "$WORK/node.tar.gz" || fail "$WHY"
	got=$($SHA "$WORK/node.tar.gz" | cut -d' ' -f1)
	[ "$got" = "$want" ] || fail "the Node download does not match its checksum."
	tar -xzf "$WORK/node.tar.gz" -C "$WORK"
	rm -rf "$NODE_DIR"
	mv "$WORK/$name" "$NODE_DIR"
fi

# ---- 3. packages ----
if [ -n "${TREE:-}" ]; then
	say "Installing packages"
	(cd "$TREE" && PATH="$NODE_DIR/bin:$PATH" npm_config_update_notifier=false "$NODE_DIR/bin/npm" ci --omit=dev --no-audit --no-fund --loglevel=error) || fail "npm ci failed."
	printf '{"tag":"%s","repo":"%s","installed_at":"%s"}\n' "$TAG" "$REPO" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$TREE/.bots-release"
	rm -rf "$DEST"
	mv "$TREE" "$DEST"
fi

# ---- 4. current, bin and the bots command ----
# A house a newer bots wrote in a form this release cannot read stays on what it has (src/data-format.ts).
reads=$(sed -n 's/^export const DATA_FORMAT = \([0-9][0-9]*\);$/\1/p' "$DEST/src/data-format.ts" 2>/dev/null || true)
house_format=$(sed -n 's/.*"format":[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$HOUSE/runs/data-format.json" 2>/dev/null || true)
if [ "${house_format:-0}" -gt "${reads:-1}" ]; then
	fail "bots $TAG cannot read your house $HOUSE: a newer bots changed the form of its data (format ${house_format}; $TAG reads up to ${reads:-1}). Nothing was changed. Install a newer version (leave out --version)."
fi
before=""
if [ -L "$ROOT/current" ]; then before=$(basename "$(readlink "$ROOT/current")"); fi
if [ -n "$before" ] && [ "$before" != "$TAG" ] && [ -f "$ROOT/versions/$before/.bots-release" ]; then ln -sfn "versions/$before" "$ROOT/previous"; fi
ln -sfn "versions/$TAG" "$ROOT/current"
rm -f "$ROOT/update-pending" "$ROOT/update-rolled-back"
install -m 0755 "$DEST/install/launch.sh" "$ROOT/bin/launch"
install -m 0755 "$DEST/install/bots.sh" "$ROOT/bin/bots"
printf '#!/bin/sh\nexec "%s/bin/bots" "$@"\n' "$ROOT" >"$BIN/bots"
chmod 0755 "$BIN/bots"
BOTS="$BIN/bots"
# Old release folders and Node versions that neither current nor previous uses.
keep_prev=""
if [ -L "$ROOT/previous" ]; then keep_prev=$(basename "$(readlink "$ROOT/previous")"); fi
for d in "$ROOT"/versions/*; do
	t=$(basename "$d")
	[ "$t" = "$TAG" ] || [ "$t" = "$keep_prev" ] || rm -rf "$d"
done
prev_node=""
if [ -n "$keep_prev" ] && [ -f "$ROOT/versions/$keep_prev/.node-version" ]; then prev_node=$(tr -d ' \nv' <"$ROOT/versions/$keep_prev/.node-version"); fi
for d in "$ROOT"/node/*; do
	t=$(basename "$d")
	[ "$t" = "$NODE_VERSION" ] || [ "$t" = "$prev_node" ] || rm -rf "$d"
done
say "bots $TAG is installed in $ROOT"

case ":$PATH:" in
	*":$BIN:"*) ;;
	*)
		profile="$HOME/.profile"
		case "${SHELL:-}" in */zsh) profile="$HOME/.zprofile" ;; */bash) [ "$OS" = darwin ] && profile="$HOME/.bash_profile" ;; esac
		if ! grep -qs '# added by the bots installer' "$profile"; then
			printf '\nexport PATH="$HOME/.local/bin:$PATH"  # added by the bots installer\n' >>"$profile"
			say "Added ~/.local/bin to your PATH in $profile: open a new Terminal window to type bots."
		fi
		;;
esac

# ---- 5. the house ----
export BOTS_HOUSE="$HOUSE"
NEW_HOUSE=0
if [ -e "$HOUSE" ]; then
	say "Your house $HOUSE is there already; it is left as it is"
else
	if [ -z "$NAME" ] && [ "$OS" = darwin ]; then NAME=$(id -F 2>/dev/null | cut -d' ' -f1 || true); fi
	if [ -z "$NAME" ] && [ "$OS" = linux ]; then NAME=$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f5 | cut -d, -f1 | cut -d' ' -f1 || true); fi
	if [ -n "$NAME" ] && "$BOTS" init "$HOUSE" --name "$NAME" >"$WORK/init.log" 2>&1; then
		say "Made your house in $HOUSE"
		NEW_HOUSE=1
	elif "$BOTS" init "$HOUSE" >"$WORK/init.log" 2>&1; then
		say "Made your house in $HOUSE (set your name in Settings)"
		NEW_HOUSE=1
	else
		cat "$WORK/init.log" >&2
		fail "could not make a house in $HOUSE."
	fi
fi

# ---- 6. the login agent and the browser ----
# The bots command as this shell can run it now: by its path until ~/.local/bin is on the PATH.
CALL=bots
case ":$PATH:" in *":$BIN:"*) ;; *) CALL="~/.local/bin/bots" ;; esac
RUNS=0
CODE=0
if [ "$SERVICE" = 1 ]; then
	"$BOTS" service install || CODE=$?
	if [ "$CODE" = 0 ]; then
		RUNS=1
		if [ "$OPEN" = 1 ]; then "$BOTS" open || true; fi
	fi
fi

echo
if [ "$RUNS" = 0 ]; then
	if [ "$CODE" != 0 ] && [ "$CODE" != 3 ]; then
		echo "bots is installed, but it is not running yet (the lines above say why). $CALL service status asks again; the log says more."
	else
		# 3: nothing on this computer can keep bots running (src/service.ts, NO_SUPERVISOR). The install itself is good.
		echo "Start bots:           $CALL up"
	fi
fi
if [ "$NEW_HOUSE" = 1 ]; then
	echo "Next: choose the model bots thinks with, on the page or with $CALL model set."
	echo "The guide:            https://github.com/$REPO/blob/main/docs/getting-started.md"
	echo "Setting up for a user, as an agent: https://github.com/$REPO/blob/main/docs/agent-setup.md"
	echo
fi
cat <<EOF
  $CALL open             open the page, signed in
  $CALL model            the model bots uses
  $CALL update           take the newest release (Settings, System does the same)
  $CALL service status   is bots running?
  $CALL uninstall        take bots off this computer (your house stays)
  $CALL help             everything else
EOF
[ "$CODE" = 3 ] || exit "$CODE"
