#!/usr/bin/env bash
# Usage: index.sh [active|keyword]

set -euo pipefail

DOCS_DIR="$(git rev-parse --show-toplevel)/docs"
FILTER="${1:-}"

for dir in "$DOCS_DIR"/*/; do
  plan="$dir/plan.md"
  [ -f "$plan" ] || continue

  name=$(basename "$dir")

  # The same checkbox rule as parseChecklistProgress in src/server/orchestrator/markdown.ts.
  open=0
  status="no checklist"
  if [ -f "$dir/checklist.md" ]; then
    read -r open total < <(awk '
      /^[ \t]*[-*+][ \t]+\[[ xX]\]([ \t]|$)/ { total++; if ($0 ~ /^[ \t]*[-*+][ \t]+\[ \]/) open++ }
      END { print open + 0, total + 0 }' "$dir/checklist.md")
    if [ "$open" -gt 0 ]; then status="$open of $total open"; elif [ "$total" -gt 0 ]; then status="done"; fi
  fi

  title=$(awk 'NR==1 && /^---$/{front=1; next} front{if (/^---$/) front=0; next} /^#+ /{sub(/^#+ */, ""); print; exit}' "$plan")
  title="${title:-<no title>}"

  line="$name ($status) — $title"

  if [ -n "$FILTER" ]; then
    if [ "$FILTER" = "active" ]; then
      [ "$open" -gt 0 ] || continue
    else
      echo "$line" | grep -qi "$FILTER" || continue
    fi
  fi

  echo "$line"
done
