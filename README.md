# Anytime

A custom **Herdr** (`0.1.21+`) workspace layout, sidebar mod, and default paired themes for fast multi-machine navigation and central AI agent dispatch.

![Anytime](preview.png)

## Quick Start

### Option 1: One-Prompt Agent Install (Herdr Standard)

Point any coding agent in Herdr at this repository:

```text
Read ~/.config/herdr-app/AGENTS.md, then add this layout from https://github.com/chainlinn/Anytime
```

The repository ships a complete Herdr 6-section [`RECIPE.md`](RECIPE.md) and [`preview.png`](preview.png) so an agent can audit permissions, install `layouts/anytime.json` + `mods/anytime/` + `themes/*.json`, verify with `herdr-app check`, or adapt the build to your setup automatically.

### Option 2: Install Script

```bash
./install.sh
```

`install.sh` backs up any existing `anytime` assets to `~/.config/herdr-app/backups/`, installs `layouts/anytime.json`, `mods/anytime/`, and `themes/*.json`, safely merges `keys.json` (`layout:anytime`, never overwriting existing custom keys), and runs `herdr-app check`. Then switch to **`Anytime`** in Herdr (`⇧⌘L` / Command Palette / Settings → Layout).

To sync live edits made in `~/.config/herdr-app/` back into this repo:

```bash
./install.sh --collect
git status && git diff
```

## Highlights

- **Ideal Spaces Focus-Context Tree (`mods/anytime/`)**
  - Compressed 3-layer tree (`Machine → Space → Tab / Split-Group`) with interactive clickable vertical guide rails and 4-tier focus trail illumination.
  - **Zero-Shift Spatial Stability & Android-Style Back Stack (`←` / `ctrl--` / swipe left)**: explicit file-tree expand/collapse (clicking a lower Space never auto-collapses open Spaces above; top `layers` button offers 1-click "Keep current only / Expand all"), constant-height box models (`0px` shift on click), mouse-click auto-scroll suppression, stable `近期` order, plus a Pane-level deduplicated LIFO Back Stack (`REORDER_TO_FRONT` + `finish()` pruning + right-click `CLEAR_TOP` jump menu, accessible via top-left `←`, mouse thumb `back`, two-finger left swipe over sidebar/Chat, Command Palette, or `"layout:anytime": { "ctrl--": "anytime.back" }` in `keys.json`).
  - **Built-In In-App Notification Takeover (`"toast": "anytime"`)**: intercepts Herdr's duplicate Agent `done`/`blocked` popups right at the layout level (configurable in Settings → Look → **In-app toasts**: `Errors only` default / `Off` / `All`) so Central Dispatch & Chat remain your single calm notification surface.
  - Flat L2 peer split-group layout with a `2px` vertical split bracket and optional named-tab eyebrow.
  - **Playing-Card L3 Sub Deck**: default-folded background & derived sub-terminals fanning out into `34×28` quick-access tiles (`↗`), hover `×` kill (preserving terminal buffer for parent `hc read`), right-click context menu, and L2 `+` spawning background shells (`hc run --bg --no-notify --parent <id>`).
  - **Tab-Level Locate**: O(1) crosshair button to expand `Machine → Space → Settled / Sub`, scroll into view, and pulse the active Tab or split-group.
  - **Restrained Host Hierarchy, Pure Monospace SSH Latency & Footer Shelf**: full-width hairline-separated host groups (automatically hiding lines adjacent to selected/hovered rows, with zero nested outer cards — only a collapsed active host lifts into a single focus card), bare monochrome device icons, authoritative L0 > L1 > L2 typographic weight, quiet `6px` space dots, and a never-truncated pure monospace **1-click re-ping SSH latency readout** (`· 19ms`, calm secondary gray under `200ms`, alert red at `>=200ms`, 30s `hc file read` probe, `-15ms` macro calibration, `>20ms` deviation retry, non-22 SSH port safe), paired with a dedicated `archive` button beside footer Settings that pops open `MachineShelfMenu` — automatically tucking offline VPSes (`6s` debounce) and letting you drag-down or right-click archive unwanted remote machines with zero impact on the Spaces layout.
- **Central Dispatch (`全部` / `待处理` / `执行中` / `近期`)**
  - Action-oriented 4-pill filter bar: `待处理` (`blocked` / unread `done`), `执行中` (`working`), and **`近期`** (two-section memory buffer: **`已钉选`** for pinned top-level agent or shell panes via native `herdr.pinned=1`, plus **`近期完成`** keeping the last `5` completed agents so clicked `done` items never evaporate) — designed in a unified Linear/Raycast borderless-at-rest list style where only the focused item lifts into an elevated Hero card, paired with monospace durations & location breadcrumbs, Inbox Zero stay-in-queue focus, and hover Pin & Locate actions.
  - **Headless Status Summarizer (`summarize.py`)**: executes strictly outside `herdr-core` (zero `hc ls` pollution), reads `~/.pi/agent/models.json`, defaults to `cpa/deepseek-flash` with automatic fallback to `cpa/gpt-6.2-sol`, ANSI cleaning + content-hash caching, and a top Spaces Settings menu (`sliders`) for switching models on the fly.
- **Central Dispatch Group Chat (`Chat` drawer beside `Files` & `Changes`)**
  - Traditional group-chat workspace panel (`368px` default, stays open globally across Space switches) paired with `Chat | Files | Changes` in the top-right tab bar.
  - **Summary-first notifications & conservative `action` / `fyi` classification:** `done` / `blocked` agents hold quietly in `"正在整理汇报…"` until `hc read` + headless `summarize.py` finishes (even in the background while closed), conservatively classifying clean wrap-ups without follow-up as silent `通知` (`fyi`, no badge noise) while defaulting everything blocked, uncertain, or questioning to highlighted `待处理` (`action`).
  - **Clean browsing vs. resolution state machine:** Opening `原屏` or jumping via `窗口 ↗` never falsely clears a pending item; `@Agent` replies resolve immediately (0ms optimistic update with failure rollback, showing `⟳ 执行中` while running) and sync `done` resolutions back to the left sidebar (`chat.ack`); every Agent bubble also has a direct reversible `✓` checkmark pill (plus 1-click `通知 → 待处理` promotion).
  - **Polished group-chat UX:** 5-minute time dividers, 3-minute consecutive message grouping, circular avatars with live status pips & Space color marks, zero-layout-shift Slack-style floating hover toolbar (`回复` / `原屏` / `窗口 ↗`), quoted-reply context, `待回复 N` quick-jump & `↓ N 条新汇报` scroll pill, high-contrast `t.solid` user bubbles, native GPUI `Textarea` with atomic `@Agent` `InlineToken` chips & `@` trigger button, multi-`@` parallel `hc send` dispatch with delivery receipts, and 1-click `前往审批 ↗` on permission prompts.
- **Default Paired Themes (`themes/obsidian.json` & `themes/coastal-linen.json`)**
  - Out-of-the-box `"theme": { "light": "coastal-linen", "dark": "obsidian" }` in `layouts/anytime.json` (still overridable via Settings → Theme): **`obsidian`** delivers a restrained matte-obsidian dark surface ladder (`#090a0d` chrome / `#111317` sheet / `#151820` velvet focus card) with glare-free `#dce0e6` text and equal-luminance mineral status hues; **`coastal-linen`** pairs a warm paper light palette for daytime sessions.

## Repository Structure

```text
Anytime/
├── RECIPE.md                   # Official 6-section Herdr blueprint & security disclosure
├── preview.png                 # Real window screenshot (sanitized)
├── layouts/
│   └── anytime.json            # Herdr layout definition (title: "Anytime", out-of-the-box defaults)
├── mods/
│   └── anytime/                # Unified sidebar, tab bar & dispatch chat mod
│       ├── mod.json
│       ├── jsconfig.json
│       ├── preview.svg         # Settings card vector thumbnail (144×92)
│       ├── main.js
│       ├── spaces.js
│       ├── tabs.js             # Tab bar with Chat / Files / Changes peer toggles
│       ├── chat.js             # Central Dispatch group chat drawer
│       ├── agents.js
│       ├── menus.js
│       ├── sidebar.js
│       ├── summarize.py        # Headless Python 3 summarizer (card & chat modes, outside hc)
│       └── icons/              # Custom SVG icons
├── themes/
│   ├── obsidian.json           # Default dark theme (restrained matte obsidian)
│   └── coastal-linen.json      # Default light theme (warm linen paper)
├── keys.json                   # Layout-scoped keybindings ("layout:anytime": { "ctrl--": "anytime.back" })
├── settings.example.json       # Optional terminal & layout option reference
└── install.sh                  # Install to / collect from ~/.config/herdr-app
```

> Runtime state (`shared.json`, `view.json`, `window.json`, `installed.json`, `telemetry/`, and Herdr's auto-generated `gpui-kit.d.ts`) is excluded.

## Prerequisites

- **Herdr** `0.1.21` or newer (`herdr-app` & `hc`)
- **Optional (for live 1-line Dispatch card summaries):** `python3` (stdlib only) + `~/.pi/agent/models.json` configured with an Anthropic Messages or OpenAI-compatible provider. Without it, all other features work cleanly with 2-line cards.
