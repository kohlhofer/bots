#!/bin/sh
# The login agent's program for an installed copy (install/install.sh copies it to <root>/bin/launch). It runs the version <root>/current names
# with the Node its .node-version asks for. After an update, <root>/update-pending counts the starts of the new version: a start that lasts a
# minute removes the file (settleUpdate in src/release.ts), and the fourth start without that switches current back to the version before and
# leaves update-rolled-back for the page to report. This file is plain sh on purpose: it must work when the new version does not.
set -u
ROOT=$(cd "$(dirname "$0")/.." && pwd -P)
pending="$ROOT/update-pending"
if [ -f "$pending" ]; then
	from=$(sed -n 's/^from=//p' "$pending")
	to=$(sed -n 's/^to=//p' "$pending")
	attempts=$(sed -n 's/^attempts=//p' "$pending")
	case "$attempts" in '' | *[!0-9]*) attempts=0 ;; esac
	attempts=$((attempts + 1))
	if [ "$attempts" -gt 3 ] && [ -n "$from" ] && [ -f "$ROOT/versions/$from/.bots-release" ]; then
		echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) WARN bots $to did not stay up for three starts; going back to $from" >&2
		ln -sfn "versions/$from" "$ROOT/current"
		printf 'failed=%s\nback_to=%s\n' "$to" "$from" >"$ROOT/update-rolled-back"
		rm -f "$pending"
	else
		printf 'from=%s\nto=%s\nattempts=%s\n' "$from" "$to" "$attempts" >"$pending"
	fi
fi
cur="$ROOT/current"
ver=$(cat "$cur/.node-version" 2>/dev/null | tr -d ' \nv')
node="$ROOT/node/$ver/bin/node"
if [ ! -x "$node" ]; then
	echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) ERROR bots needs Node $ver at $node, which is missing. Run the installer again." >&2
	exit 1
fi
exec "$node" "$cur/src/cli.ts" "$@"
