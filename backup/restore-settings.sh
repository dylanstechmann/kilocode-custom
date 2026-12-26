#!/usr/bin/env bash
set -euo pipefail
umask 077

root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
workspace="${KILO_WORKSPACE:-/workspace}"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
archive="${HOME}/.local/share/kilocode-custom-settings-restore/${stamp}"

save() {
  local dest="$1"
  if [[ -e "$dest" ]]; then
    mkdir -p "$archive"
    chmod 700 "$archive"
    mkdir -p "${archive}$(dirname "$dest")"
    cp -a "$dest" "${archive}${dest}"
  fi
}

put() {
  local src="$1"
  local dest="$2"
  save "$dest"
  mkdir -p "$(dirname "$dest")"
  install -m 600 "$src" "$dest"
}

put "$root/settings/kilo/kilo.jsonc" "$HOME/.config/kilo/kilo.jsonc"
put "$root/settings/kilo/opencode.json" "$HOME/.config/kilo/opencode.json"
put "$root/settings/kilo/tui.json" "$HOME/.config/kilo/tui.json"
put "$root/settings/kilo/colab-mcp.md" "$HOME/.config/kilo/colab-mcp.md"
put "$root/settings/vscode/settings.json" "$workspace/.vscode/settings.json"
put "$root/settings/vscode/mcp.json" "$workspace/.vscode/mcp.json"
put "$root/workspace/kilo.jsonc" "$workspace/.kilo/kilo.jsonc"

for skill in "$root"/settings/skills/*; do
  name="$(basename "$skill")"
  save "$HOME/.kilo/skills/$name"
  mkdir -p "$HOME/.kilo/skills"
  rm -rf "$HOME/.kilo/skills/$name"
  cp -a "$skill" "$HOME/.kilo/skills/$name"
done

printf 'Previous files, if any, were saved under:\n%s\n' "$archive"
printf 'Settings restored. Fill REPLACE_WITH_... placeholders ONLY in %s/.config/kilo/kilo.jsonc (never in backup/), review local paths, and restart Kilo/VS Code.\n' "$HOME"
