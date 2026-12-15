import { div, svg } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { closeOverlay, exec, keys, machines, openOverlay, panes, props, run, setShared, shared, spaces, window } from "herdr";
import { coreMachines, DEFAULT_COLOR, PALETTE, inkFor, markFill, place } from "./spaces.js";
import { allScopeTargets, isInboundReverseMachine, isMachineEffectivelyHidden, isMachineHidden, readLocalCoreId, relayDiscoveryState, relayScope, resolveScopeNeighborMap, setRelayScope } from "./relay.js";
import { activePeers } from "./peer.js";

export function formatShortcut(keys, mac) {
  const labels = mac
    ? { control: "⌃", alt: "⌥", shift: "⇧", platform: "⌘", function: "Fn" }
    : { control: "Ctrl", alt: "Alt", shift: "⇧", platform: "Super", function: "Fn" };
  const modifier = new Map([
    ["ctrl", "control"], ["alt", "alt"], ["shift", "shift"], ["fn", "function"],
    ["cmd", "platform"], ["super", "platform"], ["win", "platform"],
    ["secondary", mac ? "platform" : "control"],
  ]);
  const keyLabels = new Map([...Object.entries(labels), ["escape", "Esc"], ["pageup", "Page Up"], ["pagedown", "Page Down"]]);
  const lowerAscii = text => text.replace(/[A-Z]/g, letter => letter.toLowerCase());

  return (keys ?? "").split(/\p{White_Space}+/u).filter(Boolean).map(stroke => {
    const parts = stroke.split("-");
    const held = new Set();
    let key;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const lower = lowerAscii(part);
      const mod = modifier.get(lower);
      if (mod) {
        held.add(mod);
      } else if (i === parts.length - 1) {
        if (/^[A-Z]$/.test(part)) held.add("shift");
        key = lower;
      } else if (parts[i + 1] === "" && stroke.endsWith("-")) {
        key = "-";
        break;
      } else if (parts[i + 1].length > 1 && parts[i + 1].startsWith(">")) {
        key = part;
        i++;
      } else {
        return stroke;
      }
    }
    // A modifier-only stroke presses the first held key in GPUI's priority order.
    if (key === undefined) {
      key = ["shift", "control", "alt", "platform", "function"].find(mod => held.has(mod));
      if (key === undefined) return stroke;
      held.delete(key);
    }
    const first = [...key][0] ?? "";
    const label = keyLabels.get(key) ?? first.toUpperCase() + key.slice(first.length);
    return [...Object.keys(labels).filter(mod => held.has(mod)).map(mod => labels[mod]), label].join(mac ? "" : " ");
  }).join(", ");
}

export function icon(name, size) {
  return svg(`mods/workspace-chrome/${name}.svg`).size(size).flex_none();
}

export class SidebarMenu {
  constructor(options, cx) {
    this.options = options;
    this.at = 0;
    this.colors = false;
    this.focus = cx.focus_handle();
    this.focus.focus();
    if (options.menu !== "space") {
      this.scroll = ScrollHandle.new();
      this.localCoreId = null;
      const scope = relayScope();
      if (scope) {
        const initialAll = allScopeTargets(machines().map((m) => ({ name: m.name, via: false })), spaces()).all;
        const idx = initialAll.indexOf(scope);
        if (idx >= 0) this.at = idx + 1;
      }
      cx.spawn(async cx => {
        try {
          const [cm, cid] = await Promise.all([coreMachines(), readLocalCoreId()]);
          this.coreMachines = cm;
          this.localCoreId = cid;
          const sc = relayScope();
          if (sc && Array.isArray(cm)) {
            const ordered = allScopeTargets(cm, spaces()).all;
            const idx = ordered.indexOf(sc);
            if (idx >= 0) this.at = idx + 1;
          }
          cx.notify();
        } catch {}
      });
      return;
    }
    const space = spaces().find(s => s.id === options.space);
    const cwd = space && place(space, panes());
    if (!cwd) return;
    cx.spawn(async cx => {
      try {
        const on = space.machine;
        const [top, common] = await Promise.all([
          exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on }),
          exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }),
        ]);
        if (top.code === 0 && common.code === 0) {
          this.git = common.stdout.replace(/\n$/, "") === `${top.stdout.replace(/\n$/, "")}/.git` ? "main" : "linked";
          cx.notify();
        }
      } catch {}
    });
  }

  machines() {
    const close = () => closeOverlay(props().overlay);
    const currentScope = relayScope();
    const coreList = this.coreMachines ?? [];
    const slotList = machines().map((m) => ({ name: m.name, via: false }));
    const mergedList = coreList.length ? coreList : slotList;
    const allSpaces = spaces();
    const { direct: rawDirect, bridged: rawBridged } = allScopeTargets(mergedList, allSpaces);
    const direct = rawDirect.filter((name) => !isMachineEffectivelyHidden(name));
    const bridged = rawBridged.filter(({ name }) => !isMachineEffectivelyHidden(name));
    const discovery = relayDiscoveryState();
    const livePeerLinks = activePeers();

    // Count truthful 1st-hop direct neighbors per device perspective
    const countNeighbors = (machineName) => {
      const map = resolveScopeNeighborMap(machineName, mergedList, this.localCoreId, discovery, livePeerLinks);
      const knownVisible = [...map.knownPeers.keys()].filter((k) => !isMachineEffectivelyHidden(k)).length;
      const unregOnline = map.unregistered.filter((n) => n?.remoteState === "connected" && !isMachineEffectivelyHidden(n.remoteName)).length;
      return knownVisible + unregOnline;
    };

    const inboundReverseCount = mergedList.filter((m) => isInboundReverseMachine(m) && !isMachineEffectivelyHidden(m.name)).length;
    const localDirectCount = direct.length + inboundReverseCount;

    const items = [
      {
        label: "This computer",
        icon: "monitor",
        checked: currentScope === null,
        hint: localDirectCount > 0 ? `+${localDirectCount}` : "",
        action: () => {
          setRelayScope(null);
          close();
        },
      },
      ...direct.map((name) => {
        const subCount = countNeighbors(name);
        const hiddenTag = isMachineHidden(name) ? "已隐藏" : "";
        return {
          label: name,
          icon: "server",
          checked: currentScope === name,
          hint: [hiddenTag, subCount > 0 ? `+${subCount}` : ""].filter(Boolean).join(" · "),
          action: () => {
            setRelayScope(name);
            close();
          },
        };
      }),
      ...bridged.map(({ name }) => {
        const subCount = countNeighbors(name);
        const hiddenTag = isMachineHidden(name) ? "已隐藏" : "";
        return {
          label: name,
          customIcon: "mods/anytime/icons/relay.svg",
          checked: currentScope === name,
          hint: [hiddenTag, subCount > 0 ? `+${subCount}` : ""].filter(Boolean).join(" · "),
          action: () => {
            setRelayScope(name);
            close();
          },
        };
      }),
      { label: "Add machine", icon: "plus", separated: true, action: () => { close(); run("mod.open", { name: "machine-add" }); } },
      { label: "Manage machines", icon: "settings", action: () => { close(); run("app.settings", { section: "machines" }); } },
    ];
    return items;
  }

  spaceItems() {
    const { space: id } = this.options;
    const command = (label, icon, name) => ({ label, icon, hint: formatShortcut(keys().find(b => b.section === "global"
      && (b.action === name || b.action === `${name}:${id}`))?.keys, window()?.platform === "macos"), action: () => {
      closeOverlay(props().overlay);
      run(name, { id });
    } });
    const worktree = (label, action) => ({ label, icon: "git-branch", action: () => {
      closeOverlay(props().overlay);
      openOverlay({ mod: "worktree", kind: "dialog",
        ...(action === "open" ? { width: 560, height: 480 } : { width: 440, height: 260 }),
        props: { space: id, action } });
    } });
    return [
      command("Rename", "square-pen", "space.rename"),
      ...(this.git ? [worktree("New worktree", "new"), worktree("Open worktree", "open")] : []),
      ...(this.git === "linked" ? [worktree("Remove worktree", "remove")] : []),
      { label: "Color", icon: "circle-check", action: () => { this.colors = !this.colors; this.colorAt = -1; } },
      { ...command("Close", "x", "space.close"), separated: true },
    ];
  }

  chooseColor(token) {
    const id = this.options.space;
    if (spaces().some(s => s.id === id)) setShared("space.colors", { ...(shared("space.colors") ?? {}), [id]: token });
    closeOverlay(props().overlay);
  }

  render(t) {
    const menu = this.options.menu === "space" ? this.spaceItems() : this.machines();
    const selected = shared("space.colors")?.[this.options.space] ?? DEFAULT_COLOR;
    return v_flex().id("sheet-side-menu").track_focus(this.focus).w_full().min_h(0).p(5).bg(t.popover).text_size(12.8)
      .when(Boolean(this.scroll) && menu.length > 9, el => el.h(300).overflow_y_scrollbar().mode("hover").track_scroll(this.scroll))
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          if (this.colors) { this.colors = false; this.colorAt = -1; }
          else closeOverlay(props().overlay);
        } else if (e.key === "up" || e.key === "down") {
          this.colorAt = -1;
          this.at = (this.at + (e.key === "down" ? 1 : menu.length - 1)) % menu.length;
          this.scroll?.scroll_to_item(this.at);
        } else if (this.colors && (e.key === "left" || e.key === "right")) {
          const count = PALETTE.length;
          this.colorAt = this.colorAt < 0 ? (e.key === "right" ? 0 : count - 1)
            : (this.colorAt + (e.key === "right" ? 1 : count - 1)) % count;
        } else if (e.key === "enter") {
          if (this.colors && this.colorAt >= 0) this.chooseColor(PALETTE[this.colorAt][0]);
          else menu[this.at]?.action();
        } else return;
        cx.stop_propagation();
        cx.notify();
      })
      .children(menu.flatMap((item, i) => {
        const color = item.label === "Color";
        const row = h_flex().id(`menu-item-${i}`).h(31).px(8).gap(9).rounded(7).items_center().flex_none()
          .text_color(t.foreground).when(i === this.at, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
          .on_click((_e, cx) => {
            this.at = i;
            item.action();
            cx.notify();
          })
          .child((item.customIcon ? svg(item.customIcon).size(14).flex_none() : icon(item.icon, 14)).text_color(t.muted))
          .child(div().flex_1().truncate().child(item.label))
          .when(Boolean(item.hint), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(item.hint)))
          .when(item.checked, el => el.child(icon("check", 14)))
          .when(color, el => el.child(icon(`chevron-${this.colors ? "down" : "right"}`, 11).text_color(t.dim)));
        if (item.separated) return [v_flex().flex_none().child(div().mx(7).my(4).h(1).bg(t.border)).child(row)];
        if (!color || !this.colors) return [row];
        return [row, h_flex().h(33).px(6).gap(3).items_center().children(PALETTE.map(([token, name], j) =>
          h_flex().id(`swatch-${token}`).size(28).items_center().justify_center().rounded(5)
            .tooltip(name).cursor_pointer().hover(s => s.bg(t.hover))
            .when(j === this.colorAt, el => el.bg(t.selected))
            .on_click(() => this.chooseColor(token))
            .child(h_flex().size(16).items_center().justify_center().rounded(4).bg(markFill(t, token))
              .when(token === selected, el => el.child(icon("check", 11).text_color(inkFor(markFill(t, token))))))))];
      }));
  }
}
