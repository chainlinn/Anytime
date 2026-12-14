// Anytime top tab bar: extends Herdr 0.1.21 sheet-tabs with the unified `Timeline`
// drawer button (carrying the global pending attention badge) next to `Files` and `Changes`.
import { div, svg, image, PathBuilder, Background } from "gpui-kit";
import { Button, h_flex, v_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, focused, checking, run, openOverlay, closeOverlay, props, window, shared, setShared, layout, settings, nextCommand } from "herdr";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, railWidth, sidebarMode, sidebarWidthKey, resizeSidebar, rememberWidth, toggleSidebar, hideSidebar, showSidebar } from "./sidebar.js";
import { markFill } from "./spaces.js";
import { setRelayScope } from "./relay.js";
import { TOPOLOGY_WIDTH, TOPOLOGY_HEIGHT } from "./topology.js";
import { InboxController, readInboxState } from "./inbox.js";
import { readPlaneBadgeCount, readPlaneSnapshot, runPlaneSync } from "./plane.js";

const MOD = "anytime";
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();
const TAB_HEIGHT = 35;
const MAX_BACK_STACK = 16;

function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

function inkOn(hex) {
  const lin = (v) => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  const [r, g, b] = [1, 3, 5].map((i) => lin(parseInt(hex.slice(i, i + 2), 16)));
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (light + 0.05) / 0.05 >= 1.05 / (light + 0.05) ? "#000000" : "#ffffff";
}

function mix(background, foreground, weight) {
  return "#" + [1, 3, 5].map((i) => {
    const base = parseInt(background.slice(i, i + 2), 16);
    const ink = parseInt(foreground.slice(i, i + 2), 16);
    return Math.round(base + (ink - base) * weight).toString(16).padStart(2, "0");
  }).join("");
}

function shownPanel(panel, body) {
  return panel && !panel.hidden ? body?.active ?? null : null;
}

const PER_SPACE_PANELS = new Set(["files", "changes"]);
const GLOBAL_PANELS = new Set(["plane", "timeline"]);

function savedPanels() {
  try {
    const panels = JSON.parse(localStorage.getItem("tabs.panels") ?? "{}");
    if (panels && typeof panels === "object" && !Array.isArray(panels)) {
      const cleanMap = {};
      let mutated = false;
      for (const [k, v] of Object.entries(panels)) {
        if (v === null || PER_SPACE_PANELS.has(v)) cleanMap[k] = v;
        else mutated = true;
      }
      if (mutated && !checking()) {
        try { localStorage.setItem("tabs.panels", JSON.stringify(cleanMap)); } catch {}
      }
      return cleanMap;
    }
  } catch {}
  return {};
}

export class AnytimeTabs {
  constructor(cx, hiddenIds = null, backStackPopup = false) {
    if (backStackPopup) {
      this.stackMenu = { at: 0, focus: cx.focus_handle(), scroll: ScrollHandle.new() };
      this.stackMenu.focus.focus();
      return;
    }
    if (hiddenIds) {
      this.menu = { ids: hiddenIds, at: 0, focus: cx.focus_handle(), scroll: ScrollHandle.new() };
      this.menu.focus.focus();
      return;
    }
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
    this.shown = [];
    this.widths = new Map();
    this.edges = { left: [], right: [] };

    // Android-style deduplicated LIFO Back Stack (FLAG_ACTIVITY_REORDER_TO_FRONT + finish() pruning + CLEAR_TOP)
    this.backStack = [];
    this.poppingTarget = null;
    this.lastPopToSeq = Number(shared("nav.popTo")?.seq ?? 0);
    if (!checking()) {
      try {
        const saved = JSON.parse(localStorage.getItem("nav.backStack.v1") ?? "[]");
        if (Array.isArray(saved)) {
          this.backStack = saved.filter((e) => e && typeof e.pane === "string").slice(-MAX_BACK_STACK);
        }
      } catch {}

      // Always-mounted global attention & notification inbox reducer
      this.inbox = new InboxController();
      this.inbox.reconcile();
      cx.timer.every(1000, (cx) => {
        if (!window()?.visible) return;
        const prev = readInboxState();
        const next = this.inbox.reconcile();
        if (next.count !== prev.count || next.blocked !== prev.blocked) cx.notify();
      });

      // Clear legacy chat.* shared keys & sanitize stale saved `chat` / `todo` stack selection
      if (shared("chat.badge") !== null) setShared("chat.badge", null);
      if (shared("chat.ack") !== null) setShared("chat.ack", null);
      savedPanels();
      const root = layout();
      const body = findNode(root, "panel-body");
      if (body?.active === "chat") {
        run("layout.select", { stack: "panel-body", child: "timeline" });
      } else if (body?.active === "todo") {
        run("layout.select", { stack: "panel-body", child: "plane" });
      }

      // Quiet background Plane sync so top-bar active count stays live even with drawer closed
      cx.timer.after(1500, (cx) => {
        cx.spawn(async (cx) => {
          await runPlaneSync(false);
          cx.notify();
        });
      });
      cx.timer.every(180000, (cx) => {
        if (!window()?.visible) return;
        const snap = readPlaneSnapshot();
        if (snap?.status === "unconfigured") return;
        cx.spawn(async (cx) => {
          await runPlaneSync(false);
          cx.notify();
        });
      });

      // Single authoritative listener for `anytime.*` commands (keybinding, command palette, CLI)
      cx.spawn(async (cx) => {
        for (;;) {
          const cmd = await nextCommand();
          if (cmd === "back") this.goBack(cx);
          else if (cmd === "settings") openOverlay({ mod: MOD, kind: "popup", frame: "none", width: 492, height: 340, props: { spacesSettings: true } });
          else if (cmd === "settings.models") openOverlay({ mod: MOD, kind: "popup", frame: "none", width: 492, height: 340, props: { spacesSettings: true, openModelSubmenu: true } });
          else if (cmd === "topology") openOverlay({ mod: MOD, kind: "dialog", frame: "none", width: TOPOLOGY_WIDTH, height: TOPOLOGY_HEIGHT, props: { topology: true } });
          else if (typeof cmd === "string" && cmd.startsWith("topology.")) openOverlay({ mod: MOD, kind: "dialog", frame: "none", width: TOPOLOGY_WIDTH, height: TOPOLOGY_HEIGHT, props: { topology: true, preselect: cmd.slice(9) || "local" } });
          else if (cmd === "timeline") {
            const r = layout();
            const p = findNode(r, "panel"), b = findNode(r, "panel-body");
            const cur = shownPanel(p, b);
            this.showPanel(cur === "timeline" ? null : "timeline", cx);
          }
          else if (cmd === "plane" || cmd === "todo") {
            const r = layout();
            const p = findNode(r, "panel"), b = findNode(r, "panel-body");
            const cur = shownPanel(p, b);
            this.showPanel(cur === "plane" ? null : "plane", cx);
          }
          else if (cmd === "scope.local") setRelayScope(null);
          else if (typeof cmd === "string" && cmd.startsWith("scope.")) setRelayScope(cmd.slice(6) || null);
        }
      });
    }
  }

  saveBackStack() {
    if (checking()) return;
    const trimmed = this.backStack.slice(-MAX_BACK_STACK);
    this.backStack = trimmed;
    localStorage.setItem("nav.backStack.v1", JSON.stringify(trimmed));
    const prev = shared("nav.backStack");
    const same = Array.isArray(prev) && prev.length === trimmed.length
      && prev.every((e, i) => e?.pane === trimmed[i]?.pane && e?.label === trimmed[i]?.label && e?.spaceName === trimmed[i]?.spaceName);
    if (!same) setShared("nav.backStack", trimmed);
  }

  buildStackEntry(paneObj, allPanes, allSpaces) {
    let tabObj = null;
    let spaceObj = null;
    for (const s of allSpaces) {
      const tb = (s.tabs ?? []).find((c) => c.id === paneObj.tab);
      if (tb) { tabObj = tb; spaceObj = s; break; }
    }
    const tabPanes = allPanes.filter((p) => p.tab === paneObj.tab);
    const title = tabPanes.length > 1
      ? (paneObj.name || paneObj.program?.name || (tabObj ? label(tabObj, paneObj) : "Pane"))
      : (tabObj ? label(tabObj, paneObj) : (paneObj.name || paneObj.program?.name || "Terminal"));
    return {
      pane: paneObj.pane,
      terminal: paneObj.terminal ?? null,
      tab: paneObj.tab,
      space: spaceObj?.id ?? null,
      label: title,
      spaceName: spaceObj?.name ?? "",
      machine: spaceObj?.machine ?? null,
      program: paneObj.program ? { icon: paneObj.program.icon, tint: paneObj.program.tint, name: paneObj.program.name } : null,
    };
  }

  syncBackStack(allSpaces, allPanes, cx) {
    if (checking()) return;
    // Handle CLEAR_TOP jump request from right-click BackStackMenu overlay
    const popReq = shared("nav.popTo");
    if (popReq && typeof popReq.seq === "number" && popReq.seq > this.lastPopToSeq) {
      this.lastPopToSeq = popReq.seq;
      if (typeof popReq.pane === "string") this.popTo(popReq.pane, cx);
    }

    const paneById = new Map(allPanes.map((p) => [p.pane, p]));
    let dirty = false;

    // 1. Auto-prune closed panes (Android finish() semantics) & refresh live titles
    if (allPanes.length > 0 && this.backStack.length > 0) {
      const next = [];
      for (const entry of this.backStack) {
        const live = paneById.get(entry.pane);
        if (!live) { dirty = true; continue; }
        const fresh = this.buildStackEntry(live, allPanes, allSpaces);
        if (fresh.label !== entry.label || fresh.spaceName !== entry.spaceName || fresh.space !== entry.space) {
          dirty = true;
        }
        next.push(fresh);
      }
      if (next.length !== this.backStack.length || dirty) {
        this.backStack = next;
        dirty = true;
      }
    }

    const foc = focused();
    const curPane = foc?.pane ? paneById.get(foc.pane) : null;
    if (!curPane) {
      if (dirty) this.saveBackStack();
      return;
    }

    // 2. Pop settle guard: ignore focus frames while our own Back/CLEAR_TOP navigation is landing
    if (this.poppingTarget) {
      if (curPane.pane === this.poppingTarget.pane) {
        this.poppingTarget = null;
        if (dirty) this.saveBackStack();
        return;
      }
      if (Date.now() < this.poppingTarget.until) {
        if (dirty) this.saveBackStack();
        return;
      }
      this.poppingTarget = null;
    }

    // 3. Push with FLAG_ACTIVITY_REORDER_TO_FRONT deduplication (each Pane exists at most once)
    const top = this.backStack[this.backStack.length - 1];
    if (top?.pane !== curPane.pane) {
      const entry = this.buildStackEntry(curPane, allPanes, allSpaces);
      this.backStack = this.backStack.filter((e) => e.pane !== curPane.pane);
      this.backStack.push(entry);
      if (this.backStack.length > MAX_BACK_STACK) {
        this.backStack = this.backStack.slice(-MAX_BACK_STACK);
      }
      dirty = true;
    }

    if (dirty) this.saveBackStack();
  }

  // Android onBackPressed(): strict LIFO pop(), no Forward stack
  goBack(cx) {
    const liveIds = new Set(panes().map((p) => p.pane));
    if (liveIds.size > 0) {
      this.backStack = this.backStack.filter((e) => liveIds.has(e.pane));
    }
    if (this.backStack.length <= 1) return;
    this.backStack.pop();
    const target = this.backStack[this.backStack.length - 1];
    if (!target) return;
    this.poppingTarget = { pane: target.pane, until: Date.now() + 500 };
    this.saveBackStack();
    run("pane.focus", { pane: target.pane });
    cx?.notify?.();
  }

  // Android CLEAR_TOP: jump straight to any ancestor in the stack and pop all detours above it
  popTo(paneId, cx) {
    const liveIds = new Set(panes().map((p) => p.pane));
    if (liveIds.size > 0) {
      this.backStack = this.backStack.filter((e) => liveIds.has(e.pane));
    }
    const idx = this.backStack.findIndex((e) => e.pane === paneId);
    if (idx === -1) return;
    this.backStack = this.backStack.slice(0, idx + 1);
    const target = this.backStack[idx];
    this.poppingTarget = { pane: target.pane, until: Date.now() + 500 };
    this.saveBackStack();
    run("pane.focus", { pane: target.pane });
    cx?.notify?.();
  }

  renderStackMenu(t) {
    const close = () => closeOverlay(props().overlay);
    const colors = shared("space.colors") ?? {};
    const raw = Array.isArray(shared("nav.backStack")) ? shared("nav.backStack") : [];
    // Show stack entries below current top (newest first, root at bottom)
    const items = raw.length > 1 ? [...raw.slice(0, -1)].reverse() : [];
    const pick = (entry) => {
      close();
      setShared("nav.popTo", { pane: entry.pane, seq: Date.now() });
    };
    if (this.stackMenu.at >= items.length && items.length > 0) this.stackMenu.at = 0;

    return v_flex().id("back-stack-menu").track_focus(this.stackMenu.focus).w_full().min_h(0).p(5).bg(t.popover).text_size(12.5)
      .when(items.length > 8, (el) => el.h(310).overflow_y_scrollbar().mode("hover").track_scroll(this.stackMenu.scroll))
      .on_key_down((e, cx) => {
        if (e.key === "escape") close();
        else if ((e.key === "up" || e.key === "down") && items.length) {
          this.stackMenu.at = (this.stackMenu.at + (e.key === "down" ? 1 : items.length - 1)) % items.length;
          if (items.length > 8) this.stackMenu.scroll.scroll_to_item(this.stackMenu.at);
        } else if (e.key === "enter") { if (items[this.stackMenu.at]) pick(items[this.stackMenu.at]); }
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(h_flex().h(22).px(8).items_center().justify_between().flex_none()
        .child(div().text_size(10.5).font_medium().text_color(t.dim).child(`返回栈 · ${items.length} 层`))
        .child(div().text_size(10).text_color(t.dim).opacity(0.75).child("CLEAR_TOP")))
      .when(!items.length, (el) => el.child(div().px(8).py(10).text_size(11.5).text_color(t.dim).child("当前已是栈底，无上一屏")))
      .children(items.map((entry, i) => {
        const loc = [entry.machine, entry.spaceName].filter(Boolean).join(" · ");
        const fill = markFill(t, colors[entry.space]);
        const isRoot = i === items.length - 1 && items.length > 1;
        return h_flex()
          .id(`stack-entry-${entry.pane}`)
          .h(36)
          .px(8)
          .gap(8)
          .rounded(7)
          .items_center()
          .flex_none()
          .cursor_pointer()
          .text_color(t.foreground)
          .when(i === this.stackMenu.at, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .on_click(() => pick(entry))
          .child(div().size(14).flex_none().flex().items_center().justify_center()
            .when(Boolean(entry.program?.icon), (el) => el.child(entry.program.tint ? svg(entry.program.icon).size(13.5).text_color(t.muted) : image(entry.program.icon).size(13.5)))
            .when(!entry.program?.icon, (el) => el.child(svg("mods/workspace-chrome/terminal.svg").size(12.5).text_color(t.muted))))
          .child(v_flex().flex_1().min_w(0).gap(1)
            .child(h_flex().gap(5).items_center()
              .child(div().min_w(0).truncate().text_size(12).font_medium().text_color(t.foreground).child(entry.label))
              .when(isRoot, (el) => el.child(div().flex_none().px(4).h(14).rounded(3.5).bg(t.foreground.slice(0, 7) + "0D")
                .flex().items_center().text_size(9).text_color(t.dim).child("起点"))))
            .when(Boolean(loc), (el) => el.child(h_flex().gap(4).items_center()
              .child(div().size(5).rounded_full().flex_none().bg(fill).opacity(0.8))
              .child(div().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(loc)))));
      }));
  }

  measure(cx) {
    if (!this.shown.length || this.measuring) return;
    this.measuring = cx.timer.after(30, (cx) => {
      this.measuring = null;
      const next = this.hidden(), key = (e) => `${e.left}|${e.right}`;
      if (key(next) !== key(this.edges)) { this.edges = next; cx.notify(); }
    });
  }

  hidden() {
    const off = this.scroll.offset().x, view = this.scroll.viewport_size().width;
    const left = [], right = [];
    if (view <= 0) return { left, right };
    let x = 0;
    for (const { id } of this.shown) {
      const w = this.widths.get(id);
      if (w === undefined) return this.edges;
      if (x < off - 1) left.unshift(id);
      else if (x + w > off + view + 1) right.push(id);
      x += w;
    }
    return { left, right };
  }

  savePanel(space, value) {
    if (value !== null && !PER_SPACE_PANELS.has(value)) return; // Global Timeline never overwrites per-Space Files/Changes memory
    const panels = savedPanels();
    if (checking() || panels[space] === value) return;
    localStorage.setItem("tabs.panels", JSON.stringify({ ...panels, [space]: value }));
  }

  showPanel(value, cx) {
    const pending = { want: value };
    this.pending = pending;
    cx.timer.after(1000, (cx) => {
      if (this.pending !== pending) return;
      this.pending = null;
      cx.notify();
    });
    if (value) {
      run("layout.select", { stack: "panel-body", child: value });
      run("layout.show", { id: "panel" });
    } else {
      run("layout.hide", { id: "panel" });
    }
  }

  choosePanel(space, value, cx) {
    if (space && (value === null || PER_SPACE_PANELS.has(value))) this.savePanel(space.id, value);
    this.showPanel(value, cx);
  }

  syncSidebar(sidebar) {
    const previous = this.sidebarMode;
    const mode = this.sidebarMode = sidebarMode();
    if (!sidebar) return;

    const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    if (mode === "hide" && !expanded(width) && (previous === "rail" || sidebar.hidden)) {
      if (previous === "rail" && !sidebar.hidden) hideSidebar();
      const remembered = shared(sidebarWidthKey());
      resizeSidebar(expanded(remembered) ? remembered : DEFAULT_SIDEBAR_WIDTH);
    } else if (mode === "rail" && previous === "hide" && sidebar.hidden) {
      if (expanded(width)) setShared(sidebarWidthKey(), width);
      resizeSidebar(railWidth());
      showSidebar();
    }
  }

  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  // Global Timeline stays pinned open when switching Spaces; Files/Changes keep per-Space memory.
  syncPanel(space, panel, body, enabled, cx) {
    if (!space || !panel) return;
    if (body?.active === "chat") {
      run("layout.select", { stack: "panel-body", child: "timeline" });
      return;
    }
    if (body?.active === "todo") {
      run("layout.select", { stack: "panel-body", child: "plane" });
      return;
    }
    const now = shownPanel(panel, body);
    const stored = savedPanels()[space.id];
    if (space.id !== this.space) {
      const switching = this.space !== undefined;
      this.space = space.id;
      this.pending = null;
      if (GLOBAL_PANELS.has(now)) return;
      const want = enabled.includes(stored) ? stored : null;
      if (switching && want !== now) {
        this.showPanel(want, cx);
        return;
      }
    }
    if (this.pending && this.pending.want !== now) return;
    this.pending = null;
    if (GLOBAL_PANELS.has(now)) return;
    if (now !== null || typeof stored !== "string" || enabled.includes(stored)) {
      this.savePanel(space.id, now);
    }
  }

  renderMenu(t) {
    const close = () => closeOverlay(props().overlay);
    const allPanes = panes();
    const tabs = (spaces().find((s) => s.active)?.tabs ?? []).filter((tab) => this.menu.ids.includes(tab.id));
    const pick = (tab) => { close(); run("tab.select", { id: tab.id }); };
    return v_flex().id("hidden-tabs").track_focus(this.menu.focus).w_full().min_h(0).p(5).bg(t.popover).text_size(12.8)
      .when(tabs.length > 9, (el) => el.h(300).overflow_y_scrollbar().mode("hover").track_scroll(this.menu.scroll))
      .on_key_down((e, cx) => {
        if (e.key === "escape") close();
        else if ((e.key === "up" || e.key === "down") && tabs.length) {
          this.menu.at = (this.menu.at + (e.key === "down" ? 1 : tabs.length - 1)) % tabs.length;
          if (tabs.length > 9) this.menu.scroll.scroll_to_item(this.menu.at);
        } else if (e.key === "enter") { if (tabs[this.menu.at]) pick(tabs[this.menu.at]); }
        else return;
        cx.stop_propagation();
        cx.notify();
      })
      .children(tabs.map((tab, i) => {
        const lead = allPanes.find((p) => p.tab === tab.id && p.program?.agent) ?? allPanes.find((p) => p.tab === tab.id);
        const program = lead?.program;
        return h_flex().id(`hidden-tab-${tab.id}`).h(31).px(8).gap(9).rounded(7).items_center().flex_none()
          .text_color(t.foreground).when(i === this.menu.at, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover)).cursor_pointer()
          .on_click(() => pick(tab))
          .child(div().size(14).flex_none().when(Boolean(program?.icon), (el) => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14))))
          .child(div().flex_1().min_w(0).truncate().child(label(tab, lead)))
          .when(tab.status === "working", (el) => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
          .when(tab.status === "blocked" || tab.status === "done", (el) => el.child(div().size(6).rounded(3).flex_none().bg(t[tab.status])));
      }));
  }

  render(t, cx) {
    if (this.stackMenu) return this.renderStackMenu(t);
    if (this.menu) return this.renderMenu(t);
    const allSpaces = spaces();
    const allPanes = panes();
    this.syncBackStack(allSpaces, allPanes, cx);
    const space = allSpaces.find((p) => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex((tab) => tab.active);
    const selected = shown[active]?.id;
    const root = layout(), sidebar = findNode(root, SIDEBAR.id), w = window();
    rememberWidth(root, sidebar);
    this.syncSidebar(sidebar);
    const leftMargin = findNode(root, "sheet-left-margin");
    if (leftMargin && Boolean(leftMargin.hidden) === Boolean(sidebar?.hidden))
      run(sidebar?.hidden ? "layout.show" : "layout.hide", { id: "sheet-left-margin" });
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(0, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 0;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const enabled = shared("workspace.panels") ?? ["files", "changes"];
    const windows = w?.platform === "windows";
    const rowWidth = (this.rowWidth ?? Infinity) / settings().zoom;
    const captions = w?.buttons ? 3 * (windows ? 28 : 22) + 2 * 8 + 16 : 0;
    const restore = sidebar?.hidden ? 28 : 0;
    const compact = rowWidth - Math.max(11, lightsPadding) - 12 - captions - restore - 28 < 90;
    const backWidth = compact ? 0 : 30;
    const left = Math.max(compact ? 4 : 11, lightsPadding);
    const right = compact ? 4 : 12;
    const captionWidth = w?.buttons && compact ? 3 * 20 + 2 * 4 : captions;
    const tabRoom = rowWidth - left - right - restore - backWidth - captionWidth - 28;
    const panelWidths = 68 + 88 + (enabled.includes("files") ? 64 : 0) + (enabled.includes("changes") ? 86 : 0);
    const iconWidths = (2 + enabled.filter((panel) => panel === "files" || panel === "changes").length) * 32;
    const panelLabels = tabRoom >= 110 + panelWidths;
    const panelIcons = panelLabels || tabRoom >= 110 + iconWidths;
    const tabWidth = tabRoom - (panelLabels ? panelWidths : panelIcons ? iconWidths : 0);
    const narrowTab = tabWidth < 145;

    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, iconEl, lbl, action, round = false, size = round ? 22 : 28) => div().id(id).size(size).flex_none().flex().items_center().justify_center()
      .rounded(round ? size / 2 : 6).when(round, (el) => el.bg(t.raised)).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label(lbl).tooltip(lbl).on_mouse_down("left", stop).on_click(action).child(iconEl);
    const onSheet = allPanes.filter((p) => p.tab === selected);
    const sheetColor = (onSheet.find((p) => p.zoomed) ?? (onSheet.length === 1 ? onSheet[0] : null))?.program_background ?? null;
    const sheetInk = sheetColor && inkOn(sheetColor);
    const closeInk = sheetColor && mix(sheetColor, sheetInk, 0.78);
    const foot = (side) => svg(`mods/sheet-tabs/foot-${side}.svg`).size(9).absolute().bottom(0).text_color(sheetColor ?? t.background);

    const item = (c, i) => {
      const lead = allPanes.find((p) => p.tab === c.id && p.program?.agent) ?? allPanes.find((p) => p.tab === c.id);
      const program = lead?.program;
      const name = label(c, lead);
      const programSheet = c.active && sheetColor;
      const ink = c.active ? sheetInk ?? t.foreground : t.muted;
      const squeeze = c.active && narrowTab;
      const tab = h_flex().id(`tab-${c.id}`).h(TAB_HEIGHT).px(squeeze ? 4 : 13).gap(squeeze ? 4 : 7).rounded_t(9).items_center().flex_none().text_size(12.5)
        .when(c.active, (el) => el.bg(sheetColor ?? t.background).font_medium()
          .when(Number.isFinite(tabWidth), (tb) => tb.max_w(Math.max(0, tabWidth - (compact ? 0 : 18))).tooltip(name)))
        .when(!programSheet, (el) => el.hover((s) => s.bg(t.hover)))
        .text_color(ink)
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = c.id; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from && from !== c.id && shown.some((tb) => tb.id === from)) run("tab.move", { id: from, index: i + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), (el) => el.child(div().flex_none().opacity(c.active ? 1 : 0.6)
          .child(program.tint ? svg(program.icon).size(14).text_color(ink) : image(program.icon).size(14))))
        .child(div().min_w(0).max_w(170).truncate().child(name))
        .when(!squeeze && Boolean(c.zoomed), (el) => el.child(svg("mods/pane/unzoom.svg").size(12).flex_none().text_color(t.accent)))
        .when(!squeeze && c.status === "working", (el) => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(!squeeze && (c.status === "blocked" || c.status === "done"), (el) => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active && !squeeze, (el) => el.child(div().id(`close-${c.id}`).flex_none().text_color(closeInk ?? t.dim).hover((s) => s.text_color(ink))
          .accessibility_label("Close tab").tooltip("Close tab")
          .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
      return h_flex().id(`tab-slot-${c.id}`).relative().h(TAB_HEIGHT).items_start().flex_none()
        .when(c.active && !compact, (el) => el.px(9))
        .on_size_change((size, cx) => {
          this.widths.set(c.id, size.width / settings().zoom);
          if (i <= active) { this.scroll.scroll_to_item(active); cx.notify(); }
          this.measure(cx);
        })
        .child(tab)
        .when(c.active && !compact, (el) => el.child(foot("left").left(0)))
        .when(c.active && !compact, (el) => el.child(foot("right").right(0)));
    };
    this.shown = shown;
    const ids = new Set(shown.map((tb) => tb.id));
    for (const id of this.widths.keys()) if (!ids.has(id)) this.widths.delete(id);
    if (!shown.length) {
      this.measuring?.cancel();
      this.measuring = null;
      this.edges = { left: [], right: [] };
    }
    const shape = `${[...ids]}|${selected}|${this.rowWidth}`;
    if (shape !== this.shape) { this.shape = shape; this.measure(cx); }
    const hiddenLeft = this.edges.left.filter((id) => ids.has(id)), hiddenRight = this.edges.right.filter((id) => ids.has(id));
    const more = (side, hidden) => div().h(TAB_HEIGHT).self_end().flex_none().flex().items_center().when(side === "left", (el) => el.mr(4)).when(side === "right", (el) => el.ml(4).mr(6))
      .child(h_flex().id(`more-${side}`).h(22).px(7).items_center().rounded(11).text_size(11.5).font_medium()
        .bg(t.raised).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .accessibility_label(`${hidden.length} more tabs`).tooltip(`${hidden.length} more`)
        .on_mouse_down("left", stop).on_click(() => openOverlay({ mod: MOD, kind: "popup", width: 220,
          height: Math.min(310, hidden.length * 31 + 10), props: { hidden } }))
        .child(side === "left" ? `‹ ${hidden.length}` : `${hidden.length} ›`));
    const rect = PathBuilder.fill().move_to("0%", "0%").line_to("100%", "0%").line_to("100%", "100%").line_to("0%", "100%").close().build();
    const fade = (side) => div().absolute().top(0).h_full().w(36).when(side === "left", (el) => el.left(0)).when(side === "right", (el) => el.right(0))
      .child(globalThis.window.paint_path(rect, Background.linear_gradient(side === "left" ? 270 : 90, `${t.chrome}00`, t.chrome)).absolute().top(0).left(0).size_full());

    const panel = findNode(root, "panel"), body = findNode(root, "panel-body");
    this.syncPanel(space, panel, body, enabled, cx);

    // Authoritative global attention count from always-mounted InboxController + Plane active count
    const inboxState = this.inbox ? this.inbox.reconcile() : readInboxState();
    const pendingCount = inboxState.count ?? 0;
    const blockedCount = inboxState.blocked ?? 0;
    const planeCount = readPlaneBadgeCount();

    const panelButton = (id, lbl, iconPath, badge = 0, urgent = false, badgeTone = "status") => {
      const on = panel && !panel.hidden && body?.active === id;
      const fgHex = typeof t.foreground === "string" && t.foreground.length >= 7 ? t.foreground.slice(0, 7) : "#ffffff";
      const badgeBg = badgeTone === "neutral"
        ? fgHex + "14"
        : (urgent ? t.blocked + "26" : t.done + "24");
      const badgeInk = badgeTone === "neutral"
        ? (on ? t.foreground : t.muted)
        : (urgent ? t.blocked : t.done);
      const dotBg = badgeTone === "neutral"
        ? t.accent
        : (urgent ? t.blocked : t.done);
      return h_flex().id(`panel-${id}`).relative().h(28).px(9).gap(6).flex_none().items_center().rounded(7).cursor_pointer()
        .accessibility_label(lbl).when(!panelLabels, (el) => el.tooltip(lbl))
        .text_size(12.5).when(on, (el) => el.bg(t.selected)).text_color(on ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click((_e, cx) => this.choosePanel(space, on ? null : id, cx))
        .child(svg(iconPath).size(14))
        .when(panelLabels, (el) => el.child(lbl))
        .when(badge > 0 && panelLabels, (el) => el.child(div().px(4.5).h(15).rounded_full().flex().items_center().justify_center()
          .bg(badgeBg)
          .text_size(10).font_semibold()
          .text_color(badgeInk)
          .child(String(badge))))
        .when(badge > 0 && !panelLabels, (el) => el.child(div().absolute().top(4).right(4).size(5.5).rounded_full()
          .bg(dotBg)));
    };
    const windowIcon = (name) => svg(`mods/tabs/win-${name}.svg`).size(windows && !compact ? 16 : 14);
    const captionSize = compact ? 20 : windows ? 28 : 22;

    const backDepth = Math.max(0, this.backStack.length - 1);
    const backPrev = backDepth > 0 ? this.backStack[this.backStack.length - 2] : null;
    const backLoc = backPrev ? [backPrev.machine, backPrev.spaceName].filter(Boolean).join(" · ") : "";
    const backTip = backPrev
      ? `返回：${backPrev.label}${backLoc ? `（${backLoc}）` : ""}${backDepth > 1 ? ` · 右键查看 ${backDepth} 层返回栈` : ""}`
      : "返回上一屏（当前已在栈底）";
    const openStackMenu = () => {
      if (backDepth <= 0) return;
      openOverlay({
        mod: MOD,
        kind: "popup",
        width: 248,
        height: Math.min(320, backDepth * 36 + 34),
        props: { backStack: true },
      });
    };
    const backBtn = h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center().mr(4)
      .child(div()
        .id("nav-back")
        .size(26)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .rounded(6)
        .accessibility_label("Go back")
        .tooltip(backTip)
        .when(backDepth > 0, (el) => el
          .cursor_pointer()
          .text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", stop)
          .on_click((_e, cx) => { cx.stop_propagation(); this.goBack(cx); })
          .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openStackMenu(); }))
        .when(backDepth === 0, (el) => el.text_color(t.dim).opacity(0.32).on_mouse_down("left", stop))
        .child(svg(`mods/${MOD}/icons/arrow-left.svg`).size(13.5)));

    return h_flex().id("sheet-tab-row").relative().size_full().min_w(0).pl(left).pr(right)
      .on_size_change(({ width }, cx) => {
        if (width === this.rowWidth) return;
        this.rowWidth = width;
        cx.notify();
      })
      .on_window_mouse_move((e) => { if (e.pressed_button !== "left") this.pressed = null; })
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_mouse_down("back", (_e, cx) => { cx.stop_propagation(); this.goBack(cx); })
      .on_scroll_wheel((e, cx) => { this.wheel(e); this.measure(cx); })
      .when(Boolean(sidebar?.hidden), (el) => el.child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        .child(Button.new("restore-sidebar").size(28).flex_none().flex().items_center().justify_center().rounded(6)
          .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).focus((s) => s.bg(t.selected))
          .accessibility_label("Show sidebar").tooltip("Show sidebar").on_mouse_down("left", stop)
          .on_click(toggleSidebar).child(svg("mods/workspace-chrome/sidebar.svg").size(15)))))
      .when(!compact, (el) => el.child(backBtn))
      .when(hiddenLeft.length > 0, (el) => el.child(more("left", hiddenLeft)))
      .child(div().relative().flex_initial().min_w(0).h_full()
        .child(h_flex().id("tab-scroll").h_full().items_end().overflow_x_scroll().track_scroll(this.scroll)
          .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } this.measure(cx); })
          .children(shown.map(item)))
        .when(hiddenLeft.length > 0, (el) => el.child(fade("left")))
        .when(hiddenRight.length > 0, (el) => el.child(fade("right"))))
      .when(hiddenRight.length > 0, (el) => el.child(more("right", hiddenRight)))
      .child(div().h(TAB_HEIGHT).self_end().flex_none().flex().items_center()
        .child(button("tab-new", svg("mods/workspace-chrome/plus.svg").size(15), "New tab", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 }))))
      .child(div().flex_1())
      .child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center().gap(2)
        .when(panelIcons, (el) => el.child(panelButton("plane", "Plane", `mods/${MOD}/icons/plane.svg`, planeCount, false, "neutral")))
        .when(panelIcons, (el) => el.child(panelButton("timeline", "Timeline", `mods/${MOD}/icons/timeline.svg`, pendingCount, blockedCount > 0)))
        .when(panelIcons && enabled.includes("files"), (el) => el.child(panelButton("files", "Files", "mods/files/file.svg")))
        .when(panelIcons && enabled.includes("changes"), (el) => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
        .when(w?.buttons, (el) => el.child(h_flex().ml(compact ? 0 : 16).gap(compact ? 4 : 8).flex_none()
          .child(button("minimize", windowIcon("min"), "Minimize", () => run("window.minimize"), !windows, captionSize))
          .child(button("maximize", windowIcon(w.maximized ? "restore" : "max"), w.maximized ? "Restore" : "Maximize", () => run("window.maximize"), !windows, captionSize))
          .child(button("close-window", windowIcon("close"), "Close window", () => run("window.close"), !windows, captionSize)))));
  }
}
