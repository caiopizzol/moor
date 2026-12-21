#!/bin/sh
pattern='(eslint|oxlint)-(disable|enable)|biome-ignore|deno-lint-ignore|@ts-(ignore|expect-error|nocheck)'
scope=--untracked
[ "$1" = "--staged" ] && scope=--cached
found=$(git grep "$scope" -nE "$pattern" -- '*.ts' '*.tsx' '*.mts' '*.cts' '*.js' '*.jsx' '*.mjs' '*.cjs')
status=$?
[ "$status" -eq 1 ] && exit 0
[ "$status" -ne 0 ] && { echo "check-suppressions: git grep failed with exit $status." >&2; exit 2; }
printf '%s\n' "$found" >&2
echo "Suppression comments hide problems from lint and the type checker. Fix the code. If a rule must not apply to a file, turn it off for that file in the linter config." >&2
exit 1
