#!/bin/sh
# The `bots` command of an installed copy (install/install.sh copies it to <root>/bin/bots and links ~/.local/bin/bots to it): the version
# <root>/current names, with its own Node. Unlike bin/launch it counts no starts.
set -u
ROOT=$(cd "$(dirname "$0")/.." && pwd -P)
cur="$ROOT/current"
ver=$(cat "$cur/.node-version" 2>/dev/null | tr -d ' \nv')
node="$ROOT/node/$ver/bin/node"
if [ ! -x "$node" ]; then
	echo "bots needs Node $ver at $node, which is missing. Run the installer again." >&2
	exit 1
fi
exec "$node" "$cur/src/cli.ts" "$@"
