#!/bin/bash
# Installs bots for the user who runs it, with nothing else needed: no admin password, no Homebrew, no git, no Node of your own.
#
#   curl -fsSL https://raw.githubusercontent.com/kohlhofer/bots/main/install/install.sh | bash
#
# What it does, each step skipped when it is already done, so running it again repairs or updates an install:
#   1. downloads the latest release (or --version vX.Y.Z) into ~/.local/share/bots/versions/<tag>
#   2. downloads the Node that release names in .node-version from nodejs.org, checked against its SHASUMS256.txt
#   3. installs the release's packages with that Node (npm ci --omit=dev)
#   4. points ~/.local/share/bots/current at it, and puts the `bots` command in ~/.local/bin
#   5. makes your house, ~/Bots, when there is none (an existing house is never touched)
#   6. installs the login agent that keeps bots running (bots service install), then opens bots in your browser (bots open)
#
# Options: --version <tag>  a release other than the latest (an older one goes back to it)
#          --name <name>    how the personas address you in a new house (default: the first name of your account)
#          --no-service     do not install the login agent
#          --no-open        do not open the browser
#          --from-dir <dir> install the bots tree in <dir> instead of a download (for testing the installer)
# Environment: BOTS_APP_ROOT (default ~/.local/share/bots), BOTS_HOUSE (default ~/Bots), BOTS_REPO (default kohlhofer/bots).
# Uninstall: bots service uninstall, then delete ~/.local/share/bots and ~/.local/bin/bots. Your house (~/Bots) and ~/.config/bots stay.
set -euo pipefail

REPO="${BOTS_REPO:-kohlhofer/bots}"
ROOT="${BOTS_APP_ROOT:-$HOME/.local/share/bots}"
HOUSE="${BOTS_HOUSE:-$HOME/Bots}"
BIN="$HOME/.local/bin"
TAG=""
NAME=""
FROM=""
SERVICE=1
OPEN=1

say() { printf '\033[1m%s\033[0m\n' "$*"; }
fail() { printf 'bots install: %s\n' "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
	case "$1" in
		--version) TAG="${2:-}"; shift 2 ;;
		--name) NAME="${2:-}"; shift 2 ;;
		--from-dir) FROM="${2:-}"; shift 2 ;;
		--no-service) SERVICE=0; shift ;;
		--no-open) OPEN=0; shift ;;
		-h | --help) sed -n '2,21p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//'; exit 0 ;;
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
for tool in curl tar; do command -v "$tool" >/dev/null || fail "$tool is missing."; done
if command -v shasum >/dev/null; then SHA="shasum -a 256"; elif command -v sha256sum >/dev/null; then SHA="sha256sum"; else fail "shasum or sha256sum is missing."; fi

mkdir -p "$ROOT/versions" "$ROOT/node" "$ROOT/bin" "$BIN"
WORK=$(mktemp -d "$ROOT/.install-XXXXXX")
trap 'rm -rf "$WORK"' EXIT

# ---- 1. the release ----
if [ -n "$FROM" ]; then
	[ -f "$FROM/src/cli.ts" ] || fail "$FROM does not hold bots (no src/cli.ts)."
	version=$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' "$FROM/package.json" | head -1)
	[ -n "$TAG" ] || TAG="v$version"
elif [ -z "$TAG" ]; then
	say "Asking GitHub for the latest release of $REPO"
	TAG=$(curl -fsSL -H 'accept: application/vnd.github+json' "https://api.github.com/repos/$REPO/releases/latest" | sed -n 's/^[[:space:]]*"tag_name":[[:space:]]*"\([^"]*\)".*/\1/p' | head -1) || true
	[ -n "$TAG" ] || fail "GitHub named no latest release for $REPO."
fi
case "$TAG" in v[0-9]*.[0-9]*.[0-9]*) ;; *) fail "$TAG is not a release tag (v1.2.3)." ;; esac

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
		say "Downloading bots $TAG"
		curl -fsSL "https://codeload.github.com/$REPO/tar.gz/refs/tags/$TAG" | tar -xzf - -C "$TREE" --strip-components=1 || fail "could not download $TAG of $REPO."
	fi
	[ -f "$TREE/src/cli.ts" ] && [ -f "$TREE/.node-version" ] || fail "$TAG has no src/cli.ts or .node-version."
fi

# ---- 2. Node ----
NODE_VERSION=$(tr -d ' \nv' <"${TREE:-$DEST}/.node-version")
NODE_DIR="$ROOT/node/$NODE_VERSION"
if [ ! -x "$NODE_DIR/bin/node" ]; then
	name="node-v$NODE_VERSION-$OS-$ARCH"
	say "Downloading Node $NODE_VERSION"
	base="https://nodejs.org/dist/v$NODE_VERSION"
	curl -fsSL "$base/SHASUMS256.txt" -o "$WORK/SHASUMS256.txt" || fail "could not reach nodejs.org."
	want=$(grep "  $name.tar.gz\$" "$WORK/SHASUMS256.txt" | cut -d' ' -f1)
	[ -n "$want" ] || fail "nodejs.org lists no $name.tar.gz."
	curl -fsSL "$base/$name.tar.gz" -o "$WORK/node.tar.gz" || fail "could not download Node."
	got=$($SHA "$WORK/node.tar.gz" | cut -d' ' -f1)
	[ "$got" = "$want" ] || fail "the Node download does not match nodejs.org's checksum."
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
		echo "bots is installed, but the login agent did not start (above). $CALL service status and the log say more."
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
  $CALL help             everything else
EOF
[ "$CODE" = 3 ] || exit "$CODE"
