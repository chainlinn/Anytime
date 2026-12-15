import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { agents, checking, closeOverlay, keys, layout, layoutOptions, openOverlay, props, run, shared, spaces, theme, updates, window } from "herdr";
import { AgentList, groupedBySpace } from "./agents.js";
import { SidebarMenu, formatShortcut, icon } from "./menus.js";
import { SpaceList, SpacesSettingsMenu, renderMachineMenu, renderSubMenu } from "./spaces.js";
import { hiddenMachinesCount, hydrateHiddenMachines, relayScope, setShowHiddenMachines, showHiddenMachines } from "./relay.js";
import { activePeers } from "./peer.js";
import { TopologyOverlay, TOPOLOGY_WIDTH, TOPOLOGY_HEIGHT } from "./topology.js";
import { AnytimeTabs } from "./tabs.js";
import { TimelinePanel } from "./timeline.js";
import { PlanePanel } from "./plane.js";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, sidebarMode, rememberWidth, toggleSidebar } from "./sidebar.js";

export default class SheetSide extends View {
  init(_props, cx) {
    const options = props();
    if (options?.machineMenu) { this.machineMenuData = options.machineMenu; return; }
    if (options?.subMenu) { this.subMenuData = options.subMenu; return; }
    if (options?.spacesSettings) { this.spacesSettings = new SpacesSettingsMenu(options.overlay, cx, Boolean(options.openModelSubmenu)); return; }
    if (options?.topology) { this.topology = new TopologyOverlay(options.overlay, cx, options.preselect ?? null); return; }
    if (options?.backStack) { this.tabs = new AnytimeTabs(cx, null, true); return; }
    if (options?.hidden) { this.tabs = new AnytimeTabs(cx, options.hidden); return; }
    if (options?.menu) { this.menu = new SidebarMenu(options, cx); return; }
    // Layout-level `"toast": "anytime"` takeover: intercept Herdr's built-in in-app popups.
    // Default ("errors"): silently dismiss all Agent finished/blocked & info toasts immediately
    // since Central Dispatch & Chat replace them cleanly, while preserving critical error alerts.
    const isToast = Boolean(
      options?.overlay
      && !options.part && !options.menu && !options.machineMenu && !options.subMenu
      && !options.spacesSettings && !options.topology && !options.hidden && !options.backStack
      && ("title" in options || "body" in options || "level" in options),
    );
    if (isToast) {
      this.toast = options;
      const toastMode = layoutOptions()?.in_app_toasts ?? "errors";
      const isAgentPopup = options.action?.name === "agent.focus" || options.action?.name === "pane.focus";
      const hasInboxBadge = Boolean(shared("inbox.state"));
      this.suppressToast = toastMode === "off"
        || (toastMode === "errors" && (options.level !== "error" || (isAgentPopup && hasInboxBadge)));
      if (this.suppressToast && !checking() && options.overlay) {
        closeOverlay(options.overlay);
        cx.timer.after(0, () => closeOverlay(options.overlay));
      }
      return;
    }
    this.part = options?.part ?? "spaces";
    this.mounted = false;
    this.lastNarrow = null;
    this.swipeBack = { dx: 0, at: 0, fired: false, vertical: false };
    const persist = !checking();
    if (persist) hydrateHiddenMachines();
    if (this.part === "spaces") {
      this.spaces = new SpaceList(cx, persist);
      this.scroll = ScrollHandle.new();
    } else if (this.part === "agents") {
      this.agents = new AgentList(cx, persist);
    } else if (this.part === "tabs") {
      this.tabs = new AnytimeTabs(cx);
    } else if (this.part === "timeline" || this.part === "chat") {
      this.timeline = new TimelinePanel(cx, persist);
    } else if (this.part === "plane" || this.part === "todo") {
      this.plane = new PlanePanel(cx, persist);
    }
  }

  close() {
    this.timeline?.close?.();
    this.plane?.close?.();
    this.topology?.close?.();
  }

  button(t, id, glyph, label, action) {
    return h_flex().id(id).size(24).flex_none().items_center().justify_center().rounded(6)
      .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().tooltip(label)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action).child(icon(glyph, 14));
  }

  search(t, mac, width) {
    const hint = formatShortcut(keys().find(k => k.section === "global" && k.action === "app.palette")?.keys, mac);
    return h_flex().id("sheet-search").h(28).flex_1().min_w(0).items_center().px(9).gap(8).rounded(7)
      .bg(t.hover).text_color(t.dim).hover(s => s.bg(t.selected).text_color(t.foreground)).cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => run("app.palette"))
      .child(image("frame/welcome/herdr.png").size(16).rounded(4).flex_none())
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).child("Search or run"))
      .when(Boolean(hint) && width >= 210, el => el.child(div().flex_none().text_size(11).child(hint)));
  }

  top(t, narrow, mac, width) {
    const label = narrow ? "Expand sidebar" : sidebarMode() === "hide" ? "Hide sidebar" : "Fold sidebar";
    const toggle = this.button(t, "sheet-sidebar-toggle", "sidebar", label,
      toggleSidebar);
    const hasLights = mac && !window()?.fullscreen;
    if (narrow) {
      // The bottom expand button stays clear of the native title bar at any zoom.
      const rail = h_flex().size_full().justify_center();
      return hasLights && window()?.titlebar === "none" ? rail : rail.pt(11).items_center().child(toggle);
    }

    // The window buttons take this row's left side, so the search field sits under them.
    // pt(11): the row's middle meets the tab labels' (46 - 35/2), one line across the top.
    if (hasLights) return h_flex().size_full().pt(11).pr(8).items_center().justify_end().child(toggle);
    return h_flex().size_full().pt(11).pl(10).pr(8).gap(3).items_center().child(this.search(t, mac, width)).child(toggle);
  }

  agentsTitle(t) {
    const list = agents();
    const needs = groupedBySpace() ? list.filter(a => a.status === "blocked").length : 0;
    return h_flex().gap(6).items_center().child("Agents")
      .when(list.length > 0, el => el.child(div().text_color(t.dim).opacity(0.8).child(String(list.length))))
      .when(needs > 0, el => el.child(div().text_color(t.blocked).child(`${needs} ${needs === 1 ? "needs" : "need"} you`)));
  }

  heading(t, title) {
    return h_flex().h(28).flex_none().px(6).items_center().justify_between()
      .text_size(11.5).font_medium().text_color(t.dim).child(title);
  }

  footer(t, narrow, width) {
    const scope = relayScope();
    const label = scope ?? "This computer";
    const openMachines = () => openOverlay({ mod: "anytime", kind: "popup", width: 248, height: 320,
      props: { menu: "machines" } });
    const openTopology = () => openOverlay({ mod: "anytime", kind: "dialog", frame: "none",
      width: TOPOLOGY_WIDTH, height: TOPOLOGY_HEIGHT, props: { topology: true } });
    const livePeerList = activePeers();
    const livePeerCount = livePeerList.length;
    const lowPeer = livePeerList.some((l) => l.expiresAt && (l.expiresAt - Date.now()) <= 120000);
    const topoTip = livePeerCount > 0
      ? `HC 网络拓扑 · ${livePeerCount} 条反向发现生效中`
      : "HC 网络拓扑（拉线让任意节点反向发现彼此）";
    const topoBtn = h_flex()
      .id("sheet-topology")
      .relative()
      .h(24)
      .when(!narrow && livePeerCount > 0, el => el.px(6).gap(3.5))
      .when(narrow || livePeerCount === 0, el => el.w(narrow ? 20 : 24))
      .flex_none()
      .items_center()
      .justify_center()
      .rounded(6)
      .cursor_pointer()
      .text_color(livePeerCount > 0 ? t.foreground : t.dim)
      .hover(s => s.bg(t.hover).text_color(t.foreground))
      .tooltip(topoTip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(openTopology)
      .child(svg("mods/anytime/icons/topology.svg").size(13.5).flex_none())
      .when(!narrow && livePeerCount > 0, el => el.child(div().text_size(10.5)
        .text_color(lowPeer ? t.working : t.done)
        .child(String(livePeerCount))))
      .when(livePeerCount > 0, el => el.child(div().absolute().top(3).right(3).size(5).rounded_full().bg(lowPeer ? t.working : t.done)));
    const scopeTip = scope
      ? `当前视角：${scope} 及一级直连设备（点击切换视角）`
      : "当前视角：本机及一级直连设备（点击切换视角）";

    const hiddenCount = hiddenMachinesCount();
    const showingHidden = showHiddenMachines();
    const hiddenTip = hiddenCount === 0
      ? "暂无隐藏设备（悬停设备点击小眼睛可全局隐藏）"
      : showingHidden
        ? `正在显示 ${hiddenCount} 台已隐藏设备（点击重新隐藏）`
        : `显示 ${hiddenCount} 台已隐藏设备`;
    const hiddenBtn = h_flex()
      .id("sheet-hidden-machines")
      .relative()
      .h(24)
      .when(!narrow && hiddenCount > 0, el => el.px(6).gap(3.5))
      .when(narrow || hiddenCount === 0, el => el.w(narrow ? 20 : 24))
      .flex_none()
      .items_center()
      .justify_center()
      .rounded(6)
      .when(showingHidden, el => el.bg(t.selected).text_color(t.accent))
      .when(!showingHidden, el => el.text_color(hiddenCount > 0 ? t.muted : t.dim).when(hiddenCount === 0, d => d.opacity(0.65)))
      .when(hiddenCount > 0 || showingHidden, el => el.cursor_pointer().hover(s => s.bg(t.hover).text_color(showingHidden ? t.accent : t.foreground)))
      .tooltip(hiddenTip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(() => {
        if (hiddenCount > 0 || showingHidden) setShowHiddenMachines(!showingHidden);
      })
      .child(svg(`mods/anytime/icons/${showingHidden ? "eye" : "eye-off"}.svg`).size(13.5).flex_none())
      .when(!narrow && hiddenCount > 0, el => el.child(div().text_size(10.5)
        .when(showingHidden, d => d.font_medium())
        .text_color(showingHidden ? t.accent : t.muted)
        .child(String(hiddenCount))))
      .when(narrow && hiddenCount > 0, el => el.child(div().absolute().top(3).right(3).size(5).rounded_full().bg(showingHidden ? t.accent : t.muted)));

    const { app, mode } = updates();
    const settings = this.button(t, "sheet-settings", "settings", "Settings", () => run("app.settings"))
      .relative().when(Boolean(app.ready || (app.available && !(mode === "auto" && app.downloading))), el => el.child(div().absolute().top(3).right(3).size(5).rounded_full().bg(t.accent)));
    if (narrow) return h_flex().size_full().items_center().justify_center()
      .child(this.button(t, "sheet-machines", scope ? "server" : "monitor", scopeTip, openMachines).w(20))
      .when(width >= 60, el => el.child(topoBtn))
      .when(width >= 82 || hiddenCount > 0, el => el.child(hiddenBtn))
      .child(settings.w(20));

    // A hairline like the one over Agents: a long list ends here instead of running into the footer.
    return h_flex().size_full().px(8).items_center().justify_between().border_t(1).border_color(t.border)
      .child(h_flex().id("sheet-machines").h(28).min_w(0).px(8).gap(9).items_center().rounded(7)
        .text_size(12.5).text_color(scope ? t.foreground : t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().tooltip(scopeTip).on_click(openMachines)
        .child(icon(scope ? "server" : "monitor", 15))
        .child(div().min_w(0).truncate().when(Boolean(scope), d => d.font_medium()).child(label)).child(icon("chevron-down", 13)))
      .child(h_flex().flex_none().gap(2).items_center()
        .child(topoBtn)
        .child(hiddenBtn)
        .child(settings));
  }

  revealSpace() {
    if (this.spaces.activeAt >= 0) this.scroll.scroll_to_item(this.spaces.activeAt);
  }

  cancelSpaceDrag(cx) {
    if (this.spaces.pressed === null) return;
    this.spaces.pressed = this.spaces.over = null;
    this.spaces.dragging = false;
    cx.notify();
  }

  filterBar(t, counts) {
    const mode = this.spaces.filterMode;
    const ch = t?.chrome ?? "#181818";
    const dark = /^#[0-9a-f]{6}/i.test(ch)
      ? (parseInt(ch.slice(1, 3), 16) + parseInt(ch.slice(3, 5), 16) + parseInt(ch.slice(5, 7), 16)) / 3 < 128
      : true;
    const fgBase = typeof t?.foreground === "string" && t.foreground.length >= 7 ? t.foreground.slice(0, 7) : "#ffffff";
    const pill = (id, label, dotColor, count, urgent = false) => {
      const on = mode === id;
      return h_flex()
        .id(`sheet-filter-${id}`)
        .h(23)
        .px(8)
        .gap(4)
        .rounded(6.5)
        .border_1()
        .flex_none()
        .items_center()
        .cursor_pointer()
        .text_size(11.5)
        .when(on, (el) => el
          .bg(dark ? t.raised : t.background)
          .border_color(dark ? fgBase + "1E" : t.border)
          .shadow_xs()
          .text_color(t.foreground)
          .font_medium())
        .when(!on, (el) => el.border_color("#00000000").text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.muted)))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => this.spaces.setFilterMode(id, cx))
        .when(Boolean(dotColor), (el) => el.child(div().size(5.5).rounded_full().bg(dotColor)))
        .child(label)
        .when(count > 0, (el) => el.child(
          div().text_size(10.5)
            .when(urgent, (d) => d.font_semibold())
            .text_color(urgent ? t.blocked : (on ? t.muted : t.dim))
            .child(String(count)),
        ));
    };
    const hasBlocked = (counts.pendingBlocked ?? 0) > 0;
    return h_flex()
      .flex_none()
      .px(6)
      .pb(7)
      .gap(3)
      .items_center()
      .child(pill("all", "全部", null, 0))
      .child(pill("pending", "待处理", hasBlocked ? t.blocked : t.done, counts.pending ?? 0, hasBlocked))
      .child(pill("working", "执行中", t.working, counts.working ?? 0))
      .child(pill("recent", "近期", null, 0));
  }

  handleSwipeBack(e) {
    if (e.delta_lines || !e.delta) return;
    const s = this.swipeBack;
    const now = Date.now();
    if (e.touch_phase === "started" || now - s.at > 260) {
      s.dx = 0; s.fired = false; s.vertical = false;
    }
    s.at = now;
    if (s.fired || s.vertical) return;
    const dx = e.delta.x ?? 0;
    const dy = e.delta.y ?? 0;
    if (Math.abs(dy) > 1.5 && Math.abs(dy) > Math.abs(dx) * 0.7) {
      s.vertical = true;
      return;
    }
    s.dx += dx;
    if (s.dx <= -70) {
      s.fired = true;
      run("anytime.back");
    }
  }

  spaceList(t, narrow, mac, width) {
    const searchRow = mac && !narrow && !window()?.fullscreen;
    const allSpaces = spaces();
    const { snap, attention, rows: spaceRows } = this.spaces.build(t, narrow, allSpaces, width);
    const focusKey = snap.focusKey;
    if (focusKey !== this.revealed || this.narrow !== narrow || this.spaces.pendingLocateScroll) {
      this.revealed = focusKey;
      this.narrow = narrow;
      const forceLocate = this.spaces.pendingLocateScroll;
      this.spaces.pendingLocateScroll = false;
      const userClicked = Date.now() < this.spaces.suppressRevealUntil;
      if (forceLocate || (this.spaces.filterMode === "all" && !userClicked)) this.revealSpace();
    }

    const hasOtherSpaces = !narrow && this.spaces.filterMode === "all" && this.spaces.hasOtherSpacesOpen(allSpaces);
    const actions = h_flex().flex_none().gap(2).items_center()
      .when(!narrow, (el) => el.child(
        h_flex().id("sheet-locate-active").size(24).flex_none().items_center().justify_center().rounded(6)
          .text_color(this.spaces.locateFlashTab ? t.accent : t.dim)
          .hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
          .tooltip("Locate current window")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => this.spaces.locateActive(cx))
          .child(svg("mods/anytime/icons/crosshair.svg").size(13.5).flex_none()),
      ))
      .when(!narrow && this.spaces.filterMode === "all", (el) => el.child(
        this.button(
          t,
          "sheet-tree-expand-all",
          "layers",
          hasOtherSpaces ? "仅保留当前，折叠其余工作区" : "展开全部工作区",
          (_e, cx) => this.spaces.toggleExpandAll(cx),
        ).when(hasOtherSpaces, (b) => b.bg(t.hover).text_color(t.foreground)),
      ))
      .when(!narrow, (el) => el.child(
        h_flex().id("sheet-spaces-settings").size(24).flex_none().items_center().justify_center().rounded(6)
          .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
          .tooltip("设置")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click(() => openOverlay({ mod: "anytime", kind: "popup", frame: "none", width: 492, height: 340, props: { spacesSettings: true } }))
          .child(svg("mods/anytime/icons/sliders.svg").size(13.5).flex_none()),
      ))
      .child(this.button(t, "sheet-new-space", "plus", "New space", () => run("space.new")));

    return v_flex().size_full().min_h(0).text_size(12.5)
      .on_window_mouse_move((e, cx) => {
        if (e.pressed_button !== "left") this.cancelSpaceDrag(cx);
      })
      .on_mouse_down("back", (_e, cx) => {
        cx.stop_propagation();
        run("anytime.back");
      })
      .on_scroll_wheel((e) => this.handleSwipeBack(e))
      .when(searchRow, el => el.child(h_flex().flex_none().px(6).child(this.search(t, mac, width))))
      .child(this.heading(t, narrow ? "" : "Spaces").mt(2).mx(narrow ? 0 : 6)
        .when(narrow, el => el.justify_center().px(0))
        .child(actions))
      .when(!narrow, el => el.child(this.filterBar(t, snap.counts)))
      .when(Boolean(attention), el => el.child(attention))
      .child(v_flex().id("sheet-spaces").flex_1().min_h(0).px(narrow ? 0 : 6)
        .overflow_y_scrollbar().mode("hover").track_scroll(this.scroll)
        .on_size_change((_size, cx) => {
          // Gate reveal strictly to initial mount or rail/expanded transitions so dynamic
          // Attention strip height changes never hijack the user's scroll position.
          if (this.mounted && this.lastNarrow === narrow) return;
          this.mounted = true;
          this.lastNarrow = narrow;
          if (this.spaces.activeAt < 0 || this.spaces.filterMode !== "all") return;
          this.revealSpace();
          cx.notify();
        })
        .on_mouse_up("left", (_e, cx) => this.cancelSpaceDrag(cx))
        .children(spaceRows))
      .when(narrow, el => el.child(h_flex().h(28).flex_none().items_center().justify_center()
        .child(div().id("sheet-agents-expand").text_color(t.dim).hover(s => s.text_color(t.foreground)).cursor_pointer().tooltip("Expand sidebar")
          .on_click(toggleSidebar).child("»"))));
  }

  agentList(t, narrow) {
    const grouped = groupedBySpace();
    const sort = this.button(t, "sheet-agent-sort", grouped ? "layers" : "clock",
      `Sort agents: ${grouped ? "Grouped by space" : "Priority"}`,
      () => openOverlay({ mod: "agents", kind: "popup", width: 200, height: 140, props: { sortMenu: true } }));
    return v_flex().size_full().min_h(0).text_size(13)
      .when(!narrow, el => el.child(this.heading(t, this.agentsTitle(t)).mx(8).mt(6).child(sort)))
      .when(!narrow && agents().length === 0, el => el.child(div().px(16).text_size(12).line_height("18px").text_color(t.dim)
        .tooltip("Older versions and agents inside tmux may not report it.")
        .child("Agents show up here once they report their status.")))
      .child(v_flex().id("sheet-agents").flex_1().min_h(0).px(narrow ? 0 : 8)
        .overflow_y_scrollbar().mode("hover").children(this.agents.rows(t, narrow)))
      .when(narrow, el => el.child(h_flex().h(28).flex_none().items_center().justify_center()
        .child(div().id("sheet-agents-expand").text_color(t.dim).hover(s => s.text_color(t.foreground)).tooltip("Expand sidebar")
          .on_click(toggleSidebar).child("»"))));
  }

  renderToast(t) {
    if (this.suppressToast) return div().size(0);
    const p = this.toast ?? {};
    const dot = { error: "blocked", warning: "working", success: "done", info: "accent" }[p.level] ?? "accent";
    const login = /^([a-z0-9][a-z0-9_.-]{0,31}) needs login; run hc machine login \1$/.exec(p.body ?? "");
    const command = login ? `hc machine login ${login[1]}` : null;
    const text = (value) => p.fitHeight
      ? div().child(value)
      : div().truncate().child(typeof value === "string" ? value.split("\n", 1)[0] : value);
    return h_flex()
      .id("anytime-toast")
      .when(p.fitHeight, (el) => el.w_full().min_h(64).flex_none().py(10))
      .when(!p.fitHeight, (el) => el.size_full())
      .px(16)
      .gap(11)
      .items_center()
      .bg(t.popover)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click(() => {
        if (p.action?.name) run(p.action.name, p.action.args ?? {});
        if (p.overlay) closeOverlay(p.overlay);
      })
      .child(p.icon ? image(p.icon).w(16).h(16).flex_none() : div().size(7).rounded_full().flex_none().bg(t[dot] ?? t.accent))
      .child(v_flex().flex_1().overflow_hidden().gap(2)
        .child(text(login ? `${login[1]} needs a login: run` : p.title ?? "").font_semibold().text_size(12.5).text_color(t.foreground))
        .when(!login && Boolean(p.body), (el) => el.child(text(p.body).text_size(11.5).text_color(t.muted)))
        .when(Boolean(login), (el) => el.child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).truncate().tooltip(command).text_size(11.5).text_color(t.muted).child(command))
          .child(div().id("anytime-toast-copy").flex_none().px(6).py(2.5).rounded(4).bg(t.raised)
            .text_size(11).text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => { cx.stop_propagation(); cx.write_to_clipboard(command); this.toastCopied = true; cx.notify(); })
            .child(this.toastCopied ? "Copied" : "Copy")))));
  }

  render(cx) {
    const t = theme();
    if (this.toast) return this.renderToast(t);
    if (this.machineMenuData) return renderMachineMenu(t, this.machineMenuData, props().overlay);
    if (this.subMenuData) return renderSubMenu(t, this.subMenuData, props().overlay);
    if (this.spacesSettings) return this.spacesSettings.render(t);
    if (this.topology) return this.topology.render(t, cx);
    if (this.menu) return this.menu.render(t);
    if (this.tabs) return this.tabs.render(t, cx);
    if (this.timeline) return this.timeline.render(t, cx);
    if (this.plane) return this.plane.render(t, cx);
    const root = layout();
    const node = findNode(root, SIDEBAR.id);
    const width = node?.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    const narrow = !expanded(width);
    if (this.part === "top") rememberWidth(root, node);
    switch (this.part) {
      case "top": return this.top(t, narrow, window()?.platform === "macos", width);
      case "foot": return this.footer(t, narrow, width);
      case "agents": return this.agents ? this.agentList(t, narrow) : div().size_full();
      default: return this.spaces ? this.spaceList(t, narrow, window()?.platform === "macos", width) : div().size_full();
    }
  }
}
