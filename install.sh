#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HERDR_HOME="${HERDR_HOME:-$HOME/.config/herdr-app}"

usage() {
  cat <<'EOF'
Usage: ./install.sh [--collect]

  (default)    Backup existing anytime assets in ~/.config/herdr-app, install
               layouts/anytime.json, mods/anytime/, and themes/*.json,
               safely merge keys.json (layout:anytime, non-destructive),
               then run `herdr-app check` if available.
  --collect    Pull live edits from ~/.config/herdr-app back into this repository
               (including layout:anytime keybindings, excluding generated files).
EOF
}

collect_from_herdr() {
  echo "Collecting anytime assets from $HERDR_HOME -> $REPO_DIR ..."
  mkdir -p "$REPO_DIR/layouts" "$REPO_DIR/mods/anytime" "$REPO_DIR/themes"

  if [[ -f "$HERDR_HOME/layouts/anytime.json" ]]; then
    cp "$HERDR_HOME/layouts/anytime.json" "$REPO_DIR/layouts/anytime.json"
    chmod 644 "$REPO_DIR/layouts/anytime.json"
  else
    echo "Warning: $HERDR_HOME/layouts/anytime.json not found" >&2
  fi

  if [[ -d "$HERDR_HOME/mods/anytime" ]]; then
    rsync -a --delete \
      --exclude='gpui-kit.d.ts' \
      --exclude='*.error' \
      --exclude='__pycache__' \
      --exclude='.DS_Store' \
      "$HERDR_HOME/mods/anytime/" "$REPO_DIR/mods/anytime/"
    find "$REPO_DIR/mods/anytime" -type d -exec chmod 755 {} +
    find "$REPO_DIR/mods/anytime" -type f -exec chmod 644 {} +
    [[ -f "$REPO_DIR/mods/anytime/summarize.py" ]] && chmod 755 "$REPO_DIR/mods/anytime/summarize.py"
    [[ -f "$REPO_DIR/mods/anytime/transcript.py" ]] && chmod 755 "$REPO_DIR/mods/anytime/transcript.py"
    [[ -f "$REPO_DIR/mods/anytime/peer-bridge.py" ]] && chmod 755 "$REPO_DIR/mods/anytime/peer-bridge.py"
    [[ -f "$REPO_DIR/mods/anytime/plane.py" ]] && chmod 755 "$REPO_DIR/mods/anytime/plane.py"
    [[ -f "$REPO_DIR/mods/anytime/screen-bridge.py" ]] && chmod 755 "$REPO_DIR/mods/anytime/screen-bridge.py"
    [[ -f "$REPO_DIR/mods/anytime/relay-ssh.sh" ]] && chmod 755 "$REPO_DIR/mods/anytime/relay-ssh.sh"
  else
    echo "Warning: $HERDR_HOME/mods/anytime not found" >&2
  fi

  for repo_theme in "$REPO_DIR"/themes/*.json; do
    [[ -f "$repo_theme" ]] || continue
    local tname
    tname="$(basename "$repo_theme")"
    if [[ -f "$HERDR_HOME/themes/$tname" ]]; then
      cp "$HERDR_HOME/themes/$tname" "$repo_theme"
      chmod 644 "$repo_theme"
    fi
  done

  if [[ -f "$HERDR_HOME/keys.json" ]] && command -v python3 >/dev/null 2>&1; then
    python3 - "$HERDR_HOME/keys.json" "$REPO_DIR/keys.json" <<'PY'
import json, sys
src_path, dst_path = sys.argv[1], sys.argv[2]
try:
    with open(src_path, "r", encoding="utf-8") as f:
        data = json.load(f)
except Exception as e:
    print(f"Warning: could not parse {src_path}: {e}", file=sys.stderr)
    sys.exit(0)
section = data.get("layout:anytime")
if isinstance(section, dict) and section:
    with open(dst_path, "w", encoding="utf-8") as f:
        json.dump({"layout:anytime": section}, f, indent=2, ensure_ascii=False)
        f.write("\n")
PY
    [[ -f "$REPO_DIR/keys.json" ]] && chmod 644 "$REPO_DIR/keys.json"
  fi

  echo "Done. Review changes with: git status && git diff"
}

install_to_herdr() {
  echo "Installing anytime assets into $HERDR_HOME ..."
  mkdir -p "$HERDR_HOME/layouts" "$HERDR_HOME/mods" "$HERDR_HOME/themes"

  local stamp backup_dir backed_up=0
  stamp="$(date +%Y%m%d-%H%M%S)"
  backup_dir="$HERDR_HOME/backups/anytime-$stamp"

  backup_if_exists() {
    local rel="$1"
    if [[ -e "$HERDR_HOME/$rel" ]]; then
      mkdir -p "$backup_dir/$(dirname "$rel")"
      cp -R "$HERDR_HOME/$rel" "$backup_dir/$rel"
      backed_up=1
    fi
  }

  backup_if_exists "layouts/anytime.json"
  backup_if_exists "mods/anytime"
  for repo_theme in "$REPO_DIR"/themes/*.json; do
    [[ -f "$repo_theme" ]] || continue
    backup_if_exists "themes/$(basename "$repo_theme")"
  done
  if [[ "$backed_up" -eq 1 ]]; then
    echo "Backed up previous anytime assets to: $backup_dir"
  fi

  mkdir -p "$HERDR_HOME/mods/anytime"

  cp "$REPO_DIR/layouts/anytime.json" "$HERDR_HOME/layouts/anytime.json"
  rsync -a --delete \
    --exclude='gpui-kit.d.ts' \
    --exclude='*.error' \
    --exclude='__pycache__' \
    --exclude='.DS_Store' \
    "$REPO_DIR/mods/anytime/" "$HERDR_HOME/mods/anytime/"
  [[ -f "$HERDR_HOME/mods/anytime/summarize.py" ]] && chmod 755 "$HERDR_HOME/mods/anytime/summarize.py"
  [[ -f "$HERDR_HOME/mods/anytime/transcript.py" ]] && chmod 755 "$HERDR_HOME/mods/anytime/transcript.py"
  [[ -f "$HERDR_HOME/mods/anytime/peer-bridge.py" ]] && chmod 755 "$HERDR_HOME/mods/anytime/peer-bridge.py"
  [[ -f "$HERDR_HOME/mods/anytime/plane.py" ]] && chmod 755 "$HERDR_HOME/mods/anytime/plane.py"
  [[ -f "$HERDR_HOME/mods/anytime/screen-bridge.py" ]] && chmod 755 "$HERDR_HOME/mods/anytime/screen-bridge.py"
  if [[ -f "$HERDR_HOME/mods/anytime/relay-ssh.sh" ]]; then
    chmod 755 "$HERDR_HOME/mods/anytime/relay-ssh.sh"
    mkdir -p "$HOME/.local/bin"
    ln -sf "$HERDR_HOME/mods/anytime/relay-ssh.sh" "$HOME/.local/bin/anytime-via"
  fi
  for repo_theme in "$REPO_DIR"/themes/*.json; do
    [[ -f "$repo_theme" ]] || continue
    local tname
    tname="$(basename "$repo_theme")"
    cp "$repo_theme" "$HERDR_HOME/themes/$tname"
    chmod 644 "$HERDR_HOME/themes/$tname"
  done

  if [[ -f "$REPO_DIR/keys.json" ]]; then
    if [[ ! -f "$HERDR_HOME/keys.json" ]]; then
      echo "Note: $HERDR_HOME/keys.json not found yet; launch Herdr once and re-run ./install.sh to merge keys.json (layout:anytime)."
    elif command -v python3 >/dev/null 2>&1; then
      local merge_out
      merge_out="$(python3 - "$REPO_DIR/keys.json" "$HERDR_HOME/keys.json" "$backup_dir/keys.json" <<'PY'
import json, os, shutil, sys
repo_path, user_path, backup_path = sys.argv[1], sys.argv[2], sys.argv[3]
with open(repo_path, "r", encoding="utf-8") as f:
    incoming = json.load(f)
with open(user_path, "r", encoding="utf-8") as f:
    current = json.load(f)
if not isinstance(incoming, dict) or not isinstance(current, dict):
    sys.exit(0)
added = []
skipped = []
for sec, bindings in incoming.items():
    if not isinstance(bindings, dict):
        continue
    cur_sec = current.get(sec)
    if cur_sec is None:
        current[sec] = {}
        cur_sec = current[sec]
    elif not isinstance(cur_sec, dict):
        skipped.append(f"{sec} (non-object section in user keys.json)")
        continue
    for key, val in bindings.items():
        if key not in cur_sec:
            cur_sec[key] = val
            added.append(f"{sec}: {key} -> {val}")
        elif cur_sec[key] != val:
            skipped.append(f"{sec}: {key} (kept existing {cur_sec[key]!r}, repo suggests {val!r})")
if added:
    os.makedirs(os.path.dirname(backup_path), exist_ok=True)
    shutil.copy2(user_path, backup_path)
    tmp_path = user_path + ".anytime.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(current, f, indent=2, ensure_ascii=False)
        f.write("\n")
    os.replace(tmp_path, user_path)
    print("Merged keybindings into " + user_path + ": " + ", ".join(added))
for msg in skipped:
    print("Skipped conflicting keybinding: " + msg)
PY
)"
      [[ -n "$merge_out" ]] && echo "$merge_out"
    else
      echo "Note: 'python3' not found; merge keys.json into $HERDR_HOME/keys.json manually if desired."
    fi
  fi

  if command -v herdr-app >/dev/null 2>&1; then
    echo "Running herdr-app check on $HERDR_HOME/mods/anytime ..."
    herdr-app check "$HERDR_HOME/mods/anytime"
  else
    echo "Note: 'herdr-app' CLI not found on PATH; skipping mod check."
  fi

  echo ""
  echo "Installed successfully!"
  echo "Switch to the 'anytime' layout in Herdr (Settings -> Layout -> anytime, or Command Palette)."
  echo "Optional: merge layout options from settings.example.json into $HERDR_HOME/settings.json."
}

case "${1:-}" in
  "")
    install_to_herdr
    ;;
  --collect)
    collect_from_herdr
    ;;
  -h|--help)
    usage
    ;;
  *)
    usage >&2
    exit 1
    ;;
esac
