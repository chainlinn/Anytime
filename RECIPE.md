# Anytime

Anytime turns Herdr's Sheet window into a unified multi-machine focus tree and central agent dispatch console. A `268px` left sidebar replaces separate Spaces and Agents panes with a single hierarchical workspace tree (`Machine → Space → Tab / Split-Group → Playing-Card Sub Deck`), paired with a 3-pill Central Dispatch filter bar (`全部` / `待处理` / `执行中`) that surfaces blocked, unread-done, and running agent panes as flat summary cards alongside a clean `8px`-gapped rounded terminal sheet and optional `Files` / `Changes` side drawer.

![Anytime](preview.png)

## What you see

Left to right, the frameless window (`titlebar: "none"`, macOS traffic lights at `[12, 16]`) rests on the `chrome` theme surface and divides into two columns:

- **Left sidebar (`268px` default, `44px` min, `480px` max, non-resizable divider):**
  - **Top bar (`46px`, window-draggable):** On macOS with traffic lights visible, shows the right-aligned sidebar toggle button (`24×24`, `11px` top padding to align with the tab strip); on Linux/Windows or fullscreen macOS, places the `"Search or run"` palette button (`28px` height, `rounded(7)`, `12.5px` text, shortcut hint when width `>= 210px`) beside the toggle. When folded to a rail (`76px` on macOS, `44px` elsewhere), displays only the centered toggle icon.
  - **Unified Spaces & Central Dispatch column (`weight: 1`, `min: 90px`):**
    - On macOS (non-fullscreen, expanded), starts with the `"Search or run"` bar (`28px`).
    - **Section header (`28px`, `11.5px` medium `dim`):** `"Spaces"` on the left; four `24×24` action buttons on the right — Tab-level **Locate** crosshair (`13.5px`), **Focus / Expand all** layers toggle (visible in `全部` mode), **Spaces Settings** sliders (`13.5px`), and **New space** `+`.
    - **Central Dispatch filter bar (`20px` pills, `11px` text):** Three pills — `全部` (full tree), `待处理` (dot in `blocked` when any blocked item exists, else `done`, plus count badge), and `执行中` (`working` dot + count badge).
    - **Adaptive Attention strip (only in `全部` mode when pinned or `blocked` agents exist):** `0–3` compact `25px` rows (`11.5px` space name + `·` title + duration + status mark, `2px` left `blocked` bar on blocked rows) separated by a `1px` `border` hairline below; expands via `"+N more"` / `"Show less"`. In collapsed rail mode, shows up to `6` compact `36×24` agent chips at the top.
    - **Scrollable main list:**
      - In **`全部` mode**:
        - **L0 Machine headers (`44px` expanded, `30px` rail; omitted entirely in single-machine local-only mode):** `28px` circular device icon badge (`local` / `lan` / `vlan` / `vps` SVG tinted by machine accent) with an `8px` bottom-right connection status pip (`ansi2` connected, `blocked` needs login/rebuilt/stops-on-logout, `dim` offline); two-line title (`13px` semibold machine name + optional `9px` kind pill `LAN`/`VLAN`/`VPS`, `11px` subtitle with endpoint/state and `· <N>ms` RPC latency turning `ansi1` at `>= 200ms`); right-aligned space count + chevron (hover swaps count for `+` new space).
        - **L1 Space rows (`28px`, `26px` for nested linked git worktrees, `12.5px` text):** `8.5×8.5` rounded color square (or `15×15` letter tile when `space_marks: "letter"`, emoji if name starts with one, or branch icon for linked worktrees), truncated name, optional git repo/branch (at width `>= 320px`) and `↑N`/`↓N` ahead/behind counters (`ansi2`/`ansi1`), and right-aligned bubbled status mark + window count + chevron (hover swaps count for `+` new window).
        - **L2 Window / Pane rows (`26px` row, `24px` pill, `12px` text):** Indented behind an interactive vertical guide rail (`11px` hit target). Single-pane tabs render as one row; multi-pane split tabs flatten their non-sub panes as sibling L2 rows bound by a `2px` vertical split bracket on the left (with an optional `19px` `10.5px` named-tab eyebrow above when the tab was explicitly named). Each row shows its `13px` program/terminal icon, truncated title, optional agent age (`10.5px`), status mark, and sub-terminal count + chevron (hover reveals an `18×18` `+` button to spawn a background sub-shell). Any settled tabs collapse into a `22px` `"N settled"` toggle row at the bottom of the space.
        - **L3 Playing-Card Sub Deck (`35px` row height):** Default-folded; when fanned open, renders `34×28` `rounded(7)` tiles (`5px` gap, wrapping per row) with center-left `13px` program/terminal icon, top-right `8px` `↗` quick-access arrow, bottom-right `5.5px` status pip, a subtle `10×1.5` bottom mount bar for visible sub-windows (distinguishing them from pure background shells), and a hover-only top-left `14×14` circular `×` kill badge.
        - **Bottom Machine Shelf (`已收纳`, `26px` collapsed toggle; hidden with `0px` footprint when empty):** Automatically collects offline remote machines (`unreachable`/`offline`/`needs_login`/`rebuilt`, unless pinned or currently focused) alongside manually shelved remote machines. Shows a `5.5px` `blocked` indicator dot when any shelved machine needs login, reconnect, or has a blocked agent. Expanding reveals compact `28px` single-line machine rows (`20px` device badge, name, status tag `离线`/`待登录`/`已重建`/`已隐藏`, inline `Connect` for rebuilt machines, and a hover `移回` button on manually shelved machines). In collapsed rail mode, renders a single `32×26` `archive` toggle icon at the bottom.
        - **Machine Drag Dock Bars (`34px`, shown only while dragging a remote machine past `7px`):** Dragging a primary remote machine reveals a bottom dock (`拖到此处收纳「name」` → `松手收纳「name」`) outside the scroll area so it is always reachable; dragging a manually shelved machine reveals a top dock (`松手移回主区「name」`).
      - In **`待处理` / `执行中` mode:** Flat 1-level pane-granularity cards (`46px` compact, `66px` when a 1-line summary is available, `rounded(9)`, `1px` subtle border, `5px` gap, `2.5px` left `blocked` accent bar on blocked cards). Line 1 shows program icon + pane title + hover Locate crosshair (replacing elapsed age/progress `%`) + status mark; optional Line 2 (`11.5px`) displays the live 1-line summary (`muted`, or `blocked` when waiting); Line 3 (`11px`) shows the `6×6` space color mark + `machine · space · named-tab` breadcrumb + optional `blockKind` tag or clickable `↳ sub ↗` quick-peek chip. Empty queues show a centered message (`"全部已处理 ✓"` / `"当前没有执行中的任务"`) with a `"查看全部"` reset button.
  - **Footer (`32px`, `1px` top `border`):** Left machine switcher button (`12.5px`, monitor/server icon + current machine label + chevron) and right `24×24` Settings button (with a `5px` `accent` dot when an app update is ready).
- **Right work column (`flex_1`):**
  - **Tab bar (`46px`, window-draggable):** Shipped `sheet-tabs` strip showing the active space's tabs, new-tab `+` menu, and `Files` / `Changes` panel toggles.
  - **Workspace sheet (`8px` right/bottom outer margin; `8px` left margin only when sidebar is hidden):** Rounded (`11px` corners) `pane_gaps: "8"` split panes (`1px` `border` outline, `1px` `accent` focus ring on split tabs, `0.15` unfocused veil, `32px` `sheet-pane` headers matching program background) plus a toggleable right drawer (`368px` default, `280–900px`, hidden by default) switching between bare `Files` and `Changes` panels.
- **Optional companion light theme (`themes/coastal-linen.json`):** Warm paper palette (`background: #fbf8f2`, `chrome: #efece5`, `surface: #f6f3ed`, `foreground: #3d4652`, `accent: #208096`, `working: #ac8125`, `blocked: #c25547`, `done: #57904d`). The layout leaves root `theme` unset so it follows any light or dark theme automatically.

## How it behaves

- **Agent status rendering (every state):**
  - **`blocked` (highest urgency, rank 4):** Compact `"!"` red pill (`blocked` text on `blocked` 15% fill), `2px` / `2.5px` left vertical bar on Attention rows and Dispatch cards, red-tinted border/pip on L3 sub tiles, surfaces in the top Attention strip (including blocked panless sub-agents) and at the top of `待处理`.
  - **`done` (unread finished, rank 3):** Solid `6.5px` `done` dot; bubbles up to collapsed spaces/machines and populates `待处理` until the user focuses the pane (turning it `idle`).
  - **`working` (rank 2):** Native spinning ring (`mods/workspace-chrome/spinner.svg`, `900ms` rotation in `working` color); populates `执行中` and highlights elapsed duration in `working` color after `15m`.
  - **`idle` (rank 1):** Hollow `6.5px` circle (`1.5px` `idle`/`dim` border) on agent rows and L3 tiles; suppressed on non-agent shell rows and excluded from `待处理` / `执行中`.
- **Clicks, hovers & drag interactions:**
  - **Whole-row folding (L0 / L1 / L2):** Clicking an L0 machine header folds/unfolds it (persisted per machine); clicking an inactive L1 space selects and expands it, while clicking an already-expanded or active space toggles its fold; clicking an L2 row focuses its pane (if it has subs, focusing opens the deck, and clicking the already-focused row toggles the deck).
  - **Interactive vertical guide rails:** Hovering any L2/L3 row softly illuminates its ancestor rail (`hoverPath`); the active focus trail illuminates in `accent`; hovering a guide rail widens it to `2px` in `accent` with `"Fold <name>"` tooltip, and clicking it collapses that ancestor Space or Sub deck immediately.
  - **L3 Sub Deck & background shell spawning:** Hovering an L2 pane reveals `+`, which spawns a background shell (`hc run --bg --json --no-notify --parent <bareId>`) in the pane's `cwd`, fans open the L3 deck, and auto-peeks it if the parent pane is still focused. Clicking an L3 tile runs `pane.focus` (if mounted as a pane) or `terminal.peek` (if background); hovering reveals the top-left `×` kill badge (`hc kill` for background shells, `terminal.kill` for mounted sub-panes).
  - **Context menus (right-click):** L0 machine opens custom appearance/pin/shelf (`Move to shelf` / `Restore to main`)/SSH-copy/settings popup; L1 space opens Rename / Git Worktree / Color swatches / Close popup; L2 single-tab opens shipped `menu` (`tab`), split-pane opens `menu` (`pane`); L3 sub opens Focus/Peek / Open as split/tab / Send to background / Interrupt (`Ctrl+C`) / Kill sub popup.
  - **Machine auto-shelving & drag-to-shelf:** Offline remote machines automatically drop into the bottom `已收纳` shelf (`6s` debounce on newly dropped links, immediate on initial startup) and bounce back to the primary area the instant they reconnect; pinned machines (`Pin to top`) and the currently focused machine stay in the primary area. Remote machines can be manually shelved via dragging onto the bottom dock bar / shelf row or via right-click `Move to shelf` (persisted in `machine.profiles.<key>.archived`, clears `pinned`); manually shelved machines restore via hover `移回`, dragging onto the top restore dock, or right-click `Restore to main`. Clicking a shelved machine row expands its spaces or login instructions inline without changing its archived state.
  - **Space drag reordering:** Left-dragging an L1 space within its own machine folds children temporarily, draws a `2px` `accent` drop line, and runs `space.move` on release.
  - **Tab-level Locate (crosshair button or Dispatch card hover crosshair):** Resets filter to `全部`, unfolds `Machine → Space → Settled bucket` (including opening the bottom shelf if the active machine is shelved, and fanning open parent L3 decks if focus is inside a sub-terminal), scrolls the target into view, and flashes a `650ms` `accent` highlight across the target Tab / entire split-group.
  - **Central Dispatch Inbox Zero flow:** Clicking a card in `待处理` or `执行中` focuses that pane while keeping the user inside the filtered queue so items can be triaged sequentially; clicking an inline `↳ sub ↗` badge peeks or focuses the blocking/working sub directly; opening the top **Sliders** popup lets the user switch the summary model from `~/.pi/agent/models.json` or trigger an immediate summary refresh.
  - **Motion:** Native GPU spinner for `working` indicators; brief ~`140ms` cubic/quadratic horizontal fan-out/stack-in interpolation (`cx.timer.after(16, ...)`) strictly while opening or folding an L3 sub deck; `650ms` locate flash timeout.

## Built from

- **Layout file:** `layouts/anytime.json` (`title: "Anytime"`, `preview: "mods/anytime/preview.svg"`, `cloned_from: { name: "main", version: "0.1.21" }`)
  - Root `row` (`id: "root"`, `titlebar: "none"`, `traffic_lights: [12, 16]`, `background: "chrome"`, `terminal_padding: [6, 18]`):
    - `sidebar` (`column`, `px: 268`, `min: 44`, `max: 480`, `resizable: false`):
      - `sidebar-top` (`block`, `px: 46`, `window_drag: true`, `mod: "anytime"`, `props: { part: "top" }`)
      - `sidebar-lists` (`column`) → `spaces` (`block`, `weight: 1`, `min: 90`, `mod: "anytime"`, `props: { part: "spaces" }`)
      - `sidebar-footer` (`block`, `px: 32`, `mod: "anytime"`, `props: { part: "foot" }`)
    - `work` (`column`, `resizable: false`):
      - `tabs` (`block`, `px: 46`, `window_drag: true`, `mod: "sheet-tabs"`)
      - `work-body` (`row`, `resizable: false`):
        - `sheet-left-margin` (`row`, `px: 8`, `hidden: true`)
        - `sheet` (`row`, `background: "background"`, `corners: { radii: [11,11,11,11], outside: "chrome" }`, `divider: { width: 1, color: "border" }`):
          - `main` (`block`, `tab: "active"`, `pane` with `gap: 1`, `focus_lone: false`, `veil: 0.15`, `lone: true`, `header: { mod: "sheet-pane", program_background: true, height: 32 }`)
          - `panel` (`column`, `hidden: true`, `px: 368`, `min: 280`, `max: 900`, `padding: [1, 0]`) → `panel-body` (`stack`, `active: "files"`) → `files` (`mod: "files"`, `props: { bare: true }`) & `changes` (`mod: "changes"`, `props: { bare: true }`)
        - `sheet-right-margin` (`row`, `px: 8`)
      - `work-bottom` (`row`, `px: 8`)
  - **Declared layout options (with Anytime defaults):**
    - `pane_gaps`: `"off" | "4" | "8" | "12"` (default `"8"`, sets `sheet.gap`, `main.content.pane.{gap,border,corners}`, `panel.{background,corners,padding}`)
    - `sidebar_button`: `"rail" | "hide"` (default `"hide"`)
    - `space_marks`: `"color" | "letter"` (default `"color"`)
    - `helpers`: `"show" | "folded"` (default `"folded"`)
- **Custom mod (`mods/anytime/`):**
  - `mod.json` (`{ "place": "none", "cloned_from": { "name": "sheet-side", "version": "0.1.21" } }`) & `jsconfig.json`
  - `main.js`: default-exports `SheetSide extends View`; dispatches `props().part` (`"top" | "spaces" | "foot" | "agents"`) and overlay popups (`machineMenu`, `subMenu`, `spacesSettings`, `menu: "machines" | "space"`).
  - `spaces.js`: `SpaceList` (O(N) render snapshot, 3-layer focus tree, L3 sub deck, Central Dispatch `inboxRows`, machine RPC latency probe, Git/worktree grouping, summary orchestrator), `SpacesSettingsMenu`, `renderMachineMenu`, `renderSubMenu`.
  - `menus.js`: `SidebarMenu` (machines & space context menus, color swatches, shortcut formatter).
  - `sidebar.js`: sidebar width persistence (`["sidebar.width", layout]`) and hide/rail toggle (`sheet-left-margin` sync).
  - `agents.js`: shared status ranking (`rank`, `urgency`), `mark`, `appIcon`, `age`, `clean`, and `AgentList` (retained for `part: "agents"` compatibility).
  - `summarize.py`: standalone Python 3 stdlib script invoked outside `hc` to generate 10–17 char Chinese terminal status summaries.
- **Shipped mods reused:** `sheet-tabs`, `sheet-pane`, `files`, `changes`, `menu`, `worktree`, `machine-add`, `agents` (sortMenu overlay), and icons from `mods/workspace-chrome/`.
- **Optional companion theme:** `themes/coastal-linen.json` (copy to `~/.config/herdr-app/themes/coastal-linen.json` if desired; selectable from Settings → Theme).
- **`herdr` APIs & commands used:**
  - Data/helpers: `agents`, `terminals`, `spaces`, `machines`, `panes`, `focused`, `layout`, `layoutOptions`, `theme`, `keys`, `updates`, `window`, `props`, `checking`, `shared`, `setShared`, `setAgentOrder`, `watchFolder`, `openOverlay`, `closeOverlay`, `notify`, `exec`, `hc`, `appHome`, `home`, `readTextFile`.
  - Commands (`run`): `app.palette`, `app.settings`, `mod.open`, `layout.resize`, `layout.hide`, `layout.show`, `space.new`, `space.select`, `space.move`, `space.rename`, `space.close`, `tab.new`, `tab.select`, `pane.focus`, `terminal.peek`, `terminal.keep`, `terminal.park`, `terminal.kill`, `terminal.pin`.
  - Shared state keys: `space.colors`, `machine.profiles`, `spaces.summaryModel`, `spaces.summaryRefresh`, `sidebar.width`, `["sidebar.width", <layout>]`, `agents.sort`.
  - LocalStorage keys: `machines.foldState`, `machines.reconnecting`, `tree.expandedSpaces`, `tree.expandAll`, `agents.changed`, `agents.pendingPins`, `helpers.folded`, `idle.open`, `card.summaries.v1`.
- **Security & external capabilities (disclose before installing):**
  - **External programs (`exec` / `hc`):**
    - `hc` (`machine ls`, `machine rm`, `machine add`, `file read --on <m> --json .herdr-rtt-probe-nonexistent`, `run --bg --json --no-notify --parent <id>`, `read --lines 40 <addr>`, `interrupt <addr>`, `kill <addr>`, `label <addr> herdr.pinned=...`)
    - `git` (`rev-parse`, `symbolic-ref`, `rev-list`) for repo/branch/worktree badges (runs on remote machine via `{ on }`)
    - `python3` (`<appHome>/mods/anytime/summarize.py`) for headless card summarization
  - **Files read outside `mods/anytime/`:** `~/.pi/agent/models.json` (read by `SpacesSettingsMenu` via `readTextFile` and by `summarize.py` to discover model IDs, gateway URL, and API key — never duplicated or stored in the mod).
  - **Network access:** `summarize.py` sends HTTP POST requests to the `baseUrl` configured in `~/.pi/agent/models.json` (Anthropic `/v1/messages` or OpenAI `/chat/completions`; localhost `127.0.0.1` / `localhost` / `::1` bypasses system HTTP proxies). If `~/.pi/agent/models.json` or `python3` is missing, summarization fails quietly into a 60s cooldown and cards render cleanly without summaries.
- **Art assets:** `mods/anytime/preview.svg` (`144×92` Settings card vector) and `mods/anytime/icons/{arrow-up-right,crosshair,lan,local,sliders,vlan,vps,x}.svg`.

## Watch out

- **Remote `bg sub` parent IDs:** When calling `hc run --bg --json --no-notify --parent <parent> --on <machine>`, `<parent>` MUST be a bare local terminal ID (strip the `<machine>/` prefix); the JSON `address` returned is already machine-qualified. Always poll `terminals()` (bounded, up to 2s) until Herdr's live snapshot sees the new terminal before calling `terminal.peek`, and never auto-retry an ambiguous launch.
- **Killing background subs preserves parent readability:** `killSub()` runs `hc kill <addr>` without calling `hc rm`, so a parent agent can still run `hc read` on the killed sub's final buffer.
- **Non-22 SSH ports & OpenSSH rate limits:** Machine latency is measured via `hc file read --on <name> --json .herdr-rtt-probe-nonexistent` over Core's existing multiplexed link (zero remote shell spawn, zero new SSH handshakes, works transparently on non-22 SSH ports). Probes run every `30s` with a `-15ms` macro offset (`LATENCY_OFFSET_MS`), 3-sample sliding window, and immediate single retry when `|sample - avg| > 20ms`.
- **Machine shelf anti-flicker & drag separation:** Auto-shelving waits until the first `hc machine ls` completes (`machinesLoaded`), ignores actively reconnecting machines, and debounces newly disconnected machines by `6s` (`OFFLINE_DEBOUNCE_MS`) while restoring reconnected ones immediately. Machine drags use `on_window_mouse_move` geometric bounds hit-testing against `e.local_position` / `e.bounds` and resolve tap vs. drop inside `on_window_mouse_up` (never cancelling `SpaceList`'s separate space-reorder drag).
- **Headless summarizer runs outside `hc`:** Never spawn a `pi` or agent process inside `hc` for summaries, or it will clutter `hc ls` and the agent list. `summarize.py` uses Python 3 stdlib only, defaults to `cpa/deepseek-flash` (`thinking: { type: "enabled", budget_tokens: 128 }`, `max_tokens: 512`), and automatically falls back to `cpa/gpt-6.2-sol` (`thinking: { type: "disabled" }`) on HTTP `402`/`429`/`5xx`. Concurrency is capped at `2`, working refresh cooldown is `25s`, error cooldown is `60s`, and screen input is ANSI-stripped and trimmed to the last 36 lines / 2200 chars with DJB2 hash + `(turn, status)` caching in `localStorage`.
- **Optional environment assumptions:** Summary lines require `python3` on `PATH` and a configured `~/.pi/agent/models.json`. Without them, every other feature (focus tree, sub deck, bg sub spawn/kill, Tab-level Locate, Central Dispatch cards with native `report.msg`) works identically.
- **Hard UI caps & animation note:** Attention strip caps at `3` visible rows (`ATTENTION_CAP`), collapsed rail agent strip caps at `6`, and L3 playing-card tiles lay out at fixed `34×28` (`min 3` per row). The L3 playing-card open/fold motion uses a ~`140ms` `cx.timer.after(16, ...)` tween strictly during toggle transitions (stops immediately at `0` or `1`, no idle polling); if refactoring to strict zero-timer motion, replace with native `.transition(...)`.
- **Optional companion files in repo:** `themes/coastal-linen.json`, `settings.example.json`, and `install.sh` are optional conveniences; an installing Agent only needs `layouts/anytime.json` and `mods/anytime/` (plus `themes/coastal-linen.json` if the user wants the matching light theme).

## Done when

- `herdr-app check ~/.config/herdr-app/mods/anytime` exits `0` with `check passed`.
- Switching via `layout.switch { "name": "anytime" }` loads with `"errors": []` in `herdr-app status`, displays `"Anytime"` with `mods/anytime/preview.svg` in Settings → Layout, and defaults to `pane_gaps: "8"`, `sidebar_button: "hide"`, `space_marks: "color"`, `helpers: "folded"`.
- In `全部` mode, clicking L0/L1/L2 rows folds/unfolds and focuses directly without tiny hit targets; hovering/clicking a vertical guide rail highlights and folds its parent Space or Sub deck; split tabs appear as flat peer L2 rows under a `2px` bracket.
- Clicking `+` on a live L2 pane spawns a background shell under that pane, fans open the L3 `34×28` playing-card sub deck, allows click-to-peek, right-click menu actions, and hover top-left `×` kill (`hc kill`).
- Clicking the top crosshair Locate button resets filters, unfolds the active `Machine → Space → Tab` (and shelf/settled/sub container if needed), scrolls it into view, and pulses the Tab/split-group for `650ms`.
- Offline remote machines (unpinned, non-active) auto-shelf into the collapsed bottom `已收纳` row and return automatically when back online; dragging any remote machine down reveals the bottom drop dock to archive it manually (or via right-click `Move to shelf`), and hover `移回` / upward drag / `Restore to main` brings it back cleanly.
- Switching to `待处理` and `执行中` shows flat pane-granularity cards with 1-line summaries (when `models.json` is configured) or clean 2-line fallback cards (when absent), clicking a card focuses the pane while staying in the queue, and the top Sliders popup lists models from `~/.pi/agent/models.json` and triggers summary refresh.
