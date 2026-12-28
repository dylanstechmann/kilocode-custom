#!/usr/bin/env bash
set -euo pipefail
umask 077

root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
raw_workspace="${KILO_WORKSPACE:-/workspace}"

resolve_abs_path() {
  local target="$1"
  if command -v realpath >/dev/null 2>&1; then
    realpath -m -- "$target"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$target"
  else
    printf '%s\n' "$target"
  fi
}

resolve_lexical_path() {
  local target="$1"
  if command -v realpath >/dev/null 2>&1; then
    realpath -ms -- "$target"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import os, sys; print(os.path.abspath(sys.argv[1]))' "$target"
  else
    printf '%s\n' "$target"
  fi
}

strip_trailing_slashes() {
  local p="$1"
  while [[ "$p" != "/" && "$p" == */ ]]; do
    p="${p%/}"
  done
  printf '%s\n' "$p"
}

raw_home_stripped="$(strip_trailing_slashes "$HOME")"
raw_workspace_stripped="$(strip_trailing_slashes "$raw_workspace")"
home_dir="$(resolve_abs_path "$raw_home_stripped")"
workspace_lexical="$(resolve_lexical_path "$raw_workspace_stripped")"
workspace="$(resolve_abs_path "$raw_workspace_stripped")"

if [[ -z "$home_dir" || "$home_dir" == "/" || "$home_dir" != /* ]]; then
  printf 'Refusing to restore: invalid HOME path (%s)\n' "$HOME" >&2
  exit 1
fi
if [[ -L "$raw_home_stripped" ]]; then
  printf 'Refusing to restore: HOME (%s) is a symlink.\n' "$HOME" >&2
  exit 1
fi
if [[ -z "$workspace" || "$workspace" == "/" || "$workspace" != /* ]]; then
  printf 'Refusing to restore: invalid KILO_WORKSPACE path (%s)\n' "$raw_workspace" >&2
  exit 1
fi
if [[ -L "$raw_workspace_stripped" || "$workspace_lexical" != "$workspace" ]]; then
  printf 'Refusing to restore: KILO_WORKSPACE (%s) traverses a symlink.\n' "$raw_workspace" >&2
  exit 1
fi

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
archive="${home_dir}/.local/share/kilocode-custom-settings-restore/${stamp}"

assert_not_symlink_chain() {
  local dest="$1"
  local base="$2"
  local rel="${dest#"$base"/}"
  if [[ "$rel" == "$dest" ]]; then
    printf 'Refusing to write outside %s: %s\n' "$base" "$dest" >&2
    exit 1
  fi
  local cur="$base"
  local part
  IFS='/' read -r -a parts <<< "$rel"
  for part in "${parts[@]}"; do
    [[ -z "$part" ]] && continue
    cur="${cur}/${part}"
    if [[ -L "$cur" ]]; then
      printf 'Refusing to overwrite symlink path: %s\n' "$cur" >&2
      exit 1
    fi
  done
}

save() {
  local dest="$1"
  if [[ -e "$dest" ]]; then
    assert_not_symlink_chain "$archive" "$home_dir"
    mkdir -p "$archive"
    chmod 700 "$archive"
    mkdir -p "${archive}$(dirname "$dest")"
    cp -a "$dest" "${archive}${dest}"
  fi
}

put() {
  local src="$1"
  local dest="$2"
  local base="$3"
  assert_not_symlink_chain "$dest" "$base"
  save "$dest"
  mkdir -p "$(dirname "$dest")"
  install -m 600 "$src" "$dest"
}

put "$root/settings/kilo/kilo.jsonc" "$home_dir/.config/kilo/kilo.jsonc" "$home_dir"
put "$root/settings/kilo/opencode.json" "$home_dir/.config/kilo/opencode.json" "$home_dir"
put "$root/settings/kilo/tui.json" "$home_dir/.config/kilo/tui.json" "$home_dir"
put "$root/settings/kilo/colab-mcp.md" "$home_dir/.config/kilo/colab-mcp.md" "$home_dir"
put "$root/settings/vscode/settings.json" "$workspace/.vscode/settings.json" "$workspace"
put "$root/settings/vscode/mcp.json" "$workspace/.vscode/mcp.json" "$workspace"
put "$root/workspace/kilo.jsonc" "$workspace/.kilo/kilo.jsonc" "$workspace"

for skill in "$root"/settings/skills/*; do
  [[ -e "$skill" ]] || continue
  name="$(basename "$skill")"
  if [[ "$name" == "." || "$name" == ".." || "$name" == */* ]]; then
    continue
  fi
  target_skill="$home_dir/.kilo/skills/$name"
  assert_not_symlink_chain "$target_skill" "$home_dir"
  save "$target_skill"
  mkdir -p "$home_dir/.kilo/skills"
  rm -rf -- "$target_skill"
  cp -a "$skill" "$target_skill"
done

printf 'Previous files, if any, were saved under:\n%s\n' "$archive"
printf 'Settings restored. Fill REPLACE_WITH_... placeholders ONLY in %s/.config/kilo/kilo.jsonc (never in backup/), review local paths and permissions, and restart Kilo/VS Code.\n' "$home_dir"
