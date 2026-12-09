#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HERDR_HOME="${HERDR_HOME:-$HOME/.config/herdr-app}"

usage() {
  cat <<'EOF'
Usage: ./install.sh [--collect]

  (default)    Backup existing anytime assets in ~/.config/herdr-app, install
               layouts/anytime.json, mods/anytime/, and themes/coastal-linen.json,
               then run `herdr-app check` if available.
  --collect    Pull live edits from ~/.config/herdr-app back into this repository
               (excluding generated gpui-kit.d.ts and runtime files).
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
    [[ -f "$REPO_DIR/mods/anytime/relay-ssh.sh" ]] && chmod 755 "$REPO_DIR/mods/anytime/relay-ssh.sh"
  else
    echo "Warning: $HERDR_HOME/mods/anytime not found" >&2
  fi

  if [[ -f "$HERDR_HOME/themes/coastal-linen.json" ]]; then
    cp "$HERDR_HOME/themes/coastal-linen.json" "$REPO_DIR/themes/coastal-linen.json"
    chmod 644 "$REPO_DIR/themes/coastal-linen.json"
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
  backup_if_exists "themes/coastal-linen.json"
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
  [[ -f "$HERDR_HOME/mods/anytime/relay-ssh.sh" ]] && chmod 755 "$HERDR_HOME/mods/anytime/relay-ssh.sh"
  cp "$REPO_DIR/themes/coastal-linen.json" "$HERDR_HOME/themes/coastal-linen.json"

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
