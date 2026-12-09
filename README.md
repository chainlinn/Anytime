# Anytime

A custom **Herdr** (`0.1.21+`) workspace layout, sidebar mod, and theme designed for fast window-level navigation and multi-agent dispatch.

## Highlights

- **Ideal Spaces Focus-Context Tree (`mods/anytime/`)**
  - Compressed 3-layer tree (`Machine → Space → Tab / Split-Group`) with interactive clickable vertical guide rails and 4-tier focus trail illumination.
  - Whole-row click expand/collapse across L0/L1/L2 with unified right-side `count ⌄ / ▸` and hover `+` triggers.
  - Flat L2 peer split-group layout with a `2px` vertical split bracket and optional named-tab eyebrow.
  - **Playing-Card L3 Sub Deck**: default-folded background & derived sub-terminals that fan out into `34×28` quick-access tiles (`↗`), hover `×` kill (preserving terminal buffer for parent `hc read`), right-click context menu, and `+` button spawning background shells (`hc run --bg --no-notify --parent <id>`).
  - **Tab-Level Locate**: O(1) crosshair button to expand `Machine → Space → Settled / Sub`, scroll into view, and pulse the active Tab or split-group.
  - **Machine RPC Latency**: lightweight `hc file read` probing every 30s with `-15ms` macro calibration and `>20ms` deviation instant re-probe.
- **Central Dispatch (`全部` / `待处理` / `执行中`)**
  - Action-oriented 3-pill filter bar focused on `blocked` / `done` (`待处理`) and `working` (`执行中`) panes at flat 1-level granularity.
  - **Headless Status Summarizer (`summarize.py`)**: executes strictly outside `herdr-core` (zero `hc ls` pollution), reads `~/.pi/agent/models.json`, defaults to `cpa/deepseek-flash` with automatic fallback to `cpa/gpt-6.2-sol`, ANSI cleaning + content-hash caching, and a top Spaces Settings menu (`sliders`) for switching summary models on the fly.
- **Custom Light Theme (`themes/coastal-linen.json`)**
  - Warm linen light palette tuned for long terminal & coding sessions.

## Repository Structure

```text
Anytime/
├── layouts/
│   └── anytime.json            # Herdr layout definition (references mod "anytime")
├── mods/
│   └── anytime/                # Unified sidebar mod (spaces, dispatch, menus, summarizer)
│       ├── mod.json
│       ├── jsconfig.json
│       ├── main.js
│       ├── spaces.js
│       ├── agents.js
│       ├── menus.js
│       ├── sidebar.js
│       ├── summarize.py        # Headless Python summarizer (outside hc)
│       └── icons/              # Custom SVG icons
├── themes/
│   └── coastal-linen.json      # Custom light theme
├── settings.example.json       # Recommended Herdr layout & terminal options
└── install.sh                  # Install to / collect from ~/.config/herdr-app
```

> Runtime state (`shared.json`, `view.json`, `window.json`, `installed.json`, `telemetry/`, and Herdr's auto-generated `gpui-kit.d.ts`) is intentionally excluded.

## Quick Start

### Prerequisites

- **Herdr** `0.1.21` or newer (`herdr-app` & `hc`)
- **Python 3** (standard library only, for `summarize.py`)
- Optional: `~/.pi/agent/models.json` configured with an Anthropic Messages or OpenAI-compatible provider for live card summaries

### Install

```bash
./install.sh
```

This backs up any existing `anytime` assets in `~/.config/herdr-app/backups/`, copies the layout, mod, and theme into `~/.config/herdr-app/`, and validates the mod via `herdr-app check`.

Then switch to the **`anytime`** layout inside Herdr (via Command Palette or Settings → Layout), and optionally merge `layouts.anytime` options from `settings.example.json` into `~/.config/herdr-app/settings.json`.

### Sync Live Edits Back to Repo

After tweaking files directly in `~/.config/herdr-app/`:

```bash
./install.sh --collect
git status && git diff
```
