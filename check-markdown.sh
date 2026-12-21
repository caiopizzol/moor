#!/bin/sh
list=markdown-limits.txt
[ -f "$list" ] || { echo "$list is missing. List each Markdown file as '<line limit> <path>'." >&2; exit 1; }

staged=
[ "$1" = "--staged" ] && staged=1

if [ -n "$staged" ]; then
  files=$(git -c core.quotePath=false ls-files --cached -- '*.md' '*.mdx')
else
  files=$(git -c core.quotePath=false ls-files --cached --others --exclude-standard -- '*.md' '*.mdx')
fi || { echo "check-markdown: git ls-files failed." >&2; exit 2; }

generated=
if [ -f release-please-config.json ]; then
  generated=$(bun -e '
    const c = JSON.parse(await Bun.file("release-please-config.json").text());
    for (const [dir, pkg] of Object.entries(c.packages ?? {})) {
      const name = pkg["changelog-path"] ?? c["changelog-path"] ?? "CHANGELOG.md";
      console.log(dir === "." ? name : `${dir}/${name}`);
    }
  ') || exit 1
fi

problems() {
  printf '%s\n' "$files" | while IFS= read -r file; do
    [ -n "$file" ] || continue
    [ -f "$file" ] || continue
    printf '%s\n' "$generated" | grep -Fxq -- "$file" && continue
    limit=$(awk -v f="$file" '{ entry = $0; sub(/^[ \t]*[^ \t]+[ \t]+/, "", entry); sub(/[ \t]+$/, "", entry); if (entry == f) print $1 }' "$list")
    if [ -n "$staged" ]; then
      lines=$(git show ":$file" | awk 'END { print NR }')
    else
      lines=$(awk 'END { print NR }' < "$file")
    fi
    if [ -z "$limit" ]; then
      echo "$file is not in $list."
    elif [ "$(printf '%s\n' "$limit" | wc -l)" -gt 1 ]; then
      echo "$file is in $list more than once."
    elif [ "$lines" -gt "$limit" ]; then
      echo "$file has $lines lines; the limit is $limit."
    fi
  done
  while read -r limit file; do
    case $limit in
      '' | *[!0-9]*) echo "$list: '$limit $file' must start with a line count." ;;
      *) [ -f "$file" ] || echo "$file is in $list but doesn't exist. Remove it from the list." ;;
    esac
  done < "$list"
}

found=$(problems)
[ -z "$found" ] && exit 0
printf '%s\n' "$found" >&2
echo "Markdown is guarded. Put rules in types, lint rules or tests, and keep docs to what a reader needs. Add a file or raise a limit in $list only when a person asked for that text. Changelogs that release-please writes are exempt." >&2
exit 1
