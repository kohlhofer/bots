#!/bin/sh
# Stop hook: when this branch changes code (src/, plugins/, ui/) and no file in docs/, ask the agent once to update the docs or say
# why none is needed (AGENTS.md, Docs). Once per set of changed files, so a turn that answers it is not asked again.
input=$(cat)
case "$input" in *'"stop_hook_active":true'*|*'"stop_hook_active": true'*) exit 0 ;; esac
cd "${CLAUDE_PROJECT_DIR:-.}" 2>/dev/null || exit 0
base=$(git merge-base HEAD origin/main 2>/dev/null || git merge-base HEAD main 2>/dev/null) || exit 0
changed=$( { git diff --name-only "$base"; git ls-files --others --exclude-standard; } 2>/dev/null | sort -u)
code=$(printf '%s\n' "$changed" | grep -E '^(src|plugins|ui)/' | grep -vE '\.test\.' )
[ -n "$code" ] || exit 0
printf '%s\n' "$changed" | grep -q '^docs/' && exit 0
mark="$(git rev-parse --git-path docs-reminder 2>/dev/null)" || exit 0
sum=$(printf '%s\n' "$code" | git hash-object --stdin)
[ "$(cat "$mark" 2>/dev/null)" = "$sum" ] && exit 0
printf '%s\n' "$sum" > "$mark"
files=$(printf '%s' "$code" | tr '\n' ' ')
printf '{"decision":"block","reason":"This branch changes %s but no file in docs/. Personas read docs/ through bots_docs, so a change in behaviour, a new tool, key or page updates its area file (docs/README.md lists them) in the same commit. Update it, or say in one line why none is needed (pure refactor, test only)."}\n' "$files"
