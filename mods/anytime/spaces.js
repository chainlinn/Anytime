// Anytime — Unified Focus-Context Tree & Central Dispatch sidebar for Herdr 0.1.21:
// - 3-layer compressed tree (Machine -> Space -> Window/Tab, with on-demand L3 Panes & Sub-agents)
// - Layer-by-layer Focus Trail illumination + bottom-up Status Bubbling (including panless sub-agents)
// - Adaptive Attention/Pinned strip (hard-capped 3 rows) + 1-click Active Agents patrol filter
// - Lightweight hc file read RPC latency (30s interval, -15ms calibration, >20ms deviation retry)

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import {
  agents, terminals, spaces, machines, panes, focused, run,
  openOverlay, closeOverlay, exec, hc, notify, shared, setShared,
  setAgentOrder, watchFolder, window, checking, layoutOptions, appHome,
  home, readTextFile, settings,
} from "herdr";
import {
  rank, urgency, clean, age, appIcon, mark,
  helperChoices, saveHelperChoices,
} from "./agents.js";
import {
  AUTO_CONNECT_FAIL_COOLDOWN_MS,
  DISCOVERY_TTL_MS,
  allScopeTargets,
  directScopeRoots,
  disconnectRelayMachine,
  dismissedRelayIds,
  isBridgedMachine,
  probeParentDownstream,
  readAllLocalMachines,
  readLocalCoreId,
  registerRelayMachine,
  relayAutoDiscover,
  relayDiscoveryState,
  relayRoutes,
  relayScope,
  resolveRelayRoute,
  resolveScopeNeighborMap,
  safeReconnectRelayMachine,
  saveRelayRoutes,
  setParentDiscoveryState,
  setRelayAutoDiscover,
  setRelayIdDismissed,
  setRelayScope,
} from "./relay.js";
import { activePeers } from "./peer.js";
import { TOPOLOGY_WIDTH, TOPOLOGY_HEIGHT } from "./topology.js";

const MOD = "anytime";
const I = (name) => `mods/${MOD}/icons/${name}.svg`;
const C = (name) => `mods/workspace-chrome/${name}.svg`;

export function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}

function spaceLocations(sp, ps) {
  const spaceByTab = new Map();
  const cwdBySpace = new Map();
  for (const s of sp) for (const tab of s.tabs ?? []) spaceByTab.set(tab.id, s.id);
  for (const pane of ps) {
    const id = spaceByTab.get(pane.tab);
    if (id && pane.cwd && !cwdBySpace.has(id)) cwdBySpace.set(id, pane.cwd);
  }
  const locations = sp.map((s) => {
    const machine = s.machine ?? null;
    const cwd = cwdBySpace.get(s.id) ?? s.folder;
    return { machine, cwd, key: JSON.stringify([machine, cwd]) };
  });
  return { spaceByTab, locations };
}

const RAIL_CELL = 32;
const SIDE_MIN = 48;
const ATTENTION_CAP = 3;
const RECENT_CAP = 5;
const RECENT_STORE_MAX = 12;
const railCell = (el) => h_flex().flex_none().justify_center().child(el);
const base = (path) => (path ?? "").replace(/\/+$/, "").split("/").pop() || "";
const repoName = (common) => {
  if (common.endsWith("/.git")) return base(common.slice(0, -5));
  const own = base(common);
  return own === ".bare" ? base(common.slice(0, -own.length - 1)) : own.replace(/\.git$/, "");
};
const FALLBACK = 60000;
const AT_ONCE = 6;

async function both(a, b) {
  const done = await Promise.allSettled([a, b]);
  const failed = done.find((d) => d.status === "rejected");
  if (failed) throw failed.reason;
  return done.map((d) => d.value);
}

export const PALETTE = [
  ["ansi6", "Cyan"], ["ansi3", "Yellow"], ["ansi4", "Blue"],
  ["ansi5", "Magenta"], ["ansi2", "Green"], ["ansi1", "Red"],
];
export const DEFAULT_COLOR = PALETTE[0][0];

const TONE_DEFS = [
  { id: "silver", label: "Silver", key: "muted", fallback: "#90869f" },
  { id: "blue", label: "Blue", key: "ansi4", fallback: "#7f95dc" },
  { id: "teal", label: "Teal", key: "ansi6", fallback: "#7fb8c4" },
  { id: "indigo", label: "Indigo", key: "ansi5", fallback: "#b98ae0" },
  { id: "amber", label: "Amber", key: "ansi3", fallback: "#dcae76" },
  { id: "green", label: "Green", key: "ansi2", fallback: "#83bb8d" },
  { id: "rose", label: "Rose", key: "ansi1", fallback: "#e07396" },
];
const TONE_DEF_MAP = Object.fromEntries(TONE_DEFS.map((x) => [x.id, x]));
const toneHex = (id, t) => {
  const def = TONE_DEF_MAP[id] ?? TONE_DEF_MAP.blue;
  return t?.[def.key] ?? def.fallback;
};
const DEVICE_TONE_ORDER = ["blue", "amber", "teal", "indigo", "green", "rose"];

const DEVICE_KINDS = [
  { id: "local", label: "LOCAL", tag: "LOCAL" },
  { id: "lan", label: "LAN", tag: "LAN" },
  { id: "vlan", label: "VLAN", tag: "VLAN" },
  { id: "vps", label: "VPS", tag: "VPS" },
  { id: "relay", label: "RELAY", tag: "RELAY" },
];
const DEVICE_KIND_IDS = new Set(DEVICE_KINDS.map((k) => k.id));
const DEVICE_TAG = Object.fromEntries(DEVICE_KINDS.map((k) => [k.id, k.tag]));

function cleanEndpoint(target) {
  if (!target) return "";
  return target.replace(/^ssh:\/\//i, "").replace(/^[^@]+@/, "");
}

function displayTarget(machine, route) {
  if (route?.displayEndpoint) return cleanEndpoint(route.displayEndpoint);
  if (machine?.via) return machine.host || "";
  return cleanEndpoint(machine?.target);
}

function cleanHost(target, host) {
  const raw = cleanEndpoint(target || "").split(":")[0].replace(/^\[|\]$/g, "").toLowerCase();
  return raw || (host ?? "").toLowerCase();
}

function isPrivateLanHost(addr) {
  if (!addr) return false;
  if (/^(192\.168\.|10\.|169\.254\.|127\.)/.test(addr)) return true;
  const m172 = /^172\.(\d+)\./.exec(addr);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  return /\.(local|lan|home|internal)$/.test(addr);
}

function isVlanHost(addr, name, machine) {
  if (addr) {
    const m100 = /^100\.(\d+)\./.exec(addr);
    if (m100 && Number(m100[1]) >= 64 && Number(m100[1]) <= 127) return true;
    if (/\.(ts\.net|zt)$/.test(addr)) return true;
  }
  const text = [name, machine?.host, machine?.via ? null : machine?.target].filter(Boolean).join(" ").toLowerCase();
  return /\b(tailscale|zerotier|wireguard|headscale|vlan|vpn|mesh)\b/.test(text);
}

function inferKind(name, machine, route = null) {
  if (!name) return "local";
  if (route || machine?.via) return "relay";
  const addr = cleanHost(machine?.target, machine?.host);
  if (isPrivateLanHost(addr) || isPrivateLanHost((machine?.host ?? "").toLowerCase())) return "lan";
  if (isVlanHost(addr, name, machine)) return "vlan";
  return "vps";
}

function preferredTone(kind) {
  if (kind === "local") return "blue";
  if (kind === "lan") return "teal";
  if (kind === "vlan") return "indigo";
  if (kind === "relay") return "teal";
  return "amber";
}

function formatLatency(ms) {
  if (ms < 1) return "<1ms";
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

function latencyKey({ name, id, target, via, session }, route = null) {
  return JSON.stringify([name, id, target, via, session, route?.revision ?? 0]);
}

const LATENCY_PROBE_PATH = ".herdr-rtt-probe-nonexistent";
const LATENCY_POLL_MS = 30000;
const LATENCY_WINDOW = 3;
const LATENCY_TIMEOUT_MS = 3000;
const LATENCY_OFFSET_MS = -15; // Macro calibration offset (compensates local hc spawn + GPUI frame wakeup)
const LATENCY_DEV_THRESHOLD_MS = 20; // Invalidate sample and retry immediately when |sample - avg| > 20ms
const OFFLINE_DEBOUNCE_MS = 6000; // Wait 6s before auto-shelving a newly disconnected machine to avoid flicker

function averageLatency(samples) {
  if (!samples.length) return null;
  return samples.reduce((sum, n) => sum + n, 0) / samples.length;
}

function calibrateLatency(ms) {
  return Math.max(0.5, ms + LATENCY_OFFSET_MS);
}

function isNotFoundProbe(result) {
  if (result.code === 0) return true;
  if (result.code !== 3) return false;
  try {
    const body = JSON.parse(result.stdout || result.stderr || "{}");
    return body?.error?.kind === "not_found";
  } catch {
    return /"kind"\s*:\s*"not_found"/.test(result.stdout || result.stderr || "");
  }
}

async function measureCoreRpc(name, cx) {
  const start = Date.now();
  let timer = null;
  // Probe a fixed nonexistent file over Core's existing link: pure RPC with no remote
  // shell/process spawn and no new SSH connection (avoids OpenSSH PerSourcePenalties).
  const req = hc(["file", "read", "--on", name, "--json", LATENCY_PROBE_PATH]);
  try {
    const result = cx?.timer
      ? await Promise.race([
          req,
          new Promise((resolve) => { timer = cx.timer.after(LATENCY_TIMEOUT_MS, () => resolve(null)); }),
        ])
      : await req;
    timer?.cancel?.();
    if (!result) return { ms: null, pending: req };
    const ms = Date.now() - start;
    if (isNotFoundProbe(result) && ms >= 0) return { ms, pending: null };
  } catch {
    timer?.cancel?.();
  }
  return { ms: null, pending: null };
}

function foldKey(m) {
  return m ?? "__local__";
}

const colorFill = (t, color) => (typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color)
  ? color
  : (t?.[color ?? DEFAULT_COLOR] ?? t?.[DEFAULT_COLOR] ?? "#7fb8c4"));

export const markFill = (t, color) => colorFill(t, color);

const luminance = (hex) => {
  if (typeof hex !== "string" || !/^#[0-9a-f]{6}$/i.test(hex)) return 0.2;
  const [r, g, b] = [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

export const inkFor = (fill) => (luminance(fill) > 0.28 ? "#171717" : "#ffffff");

const lettersOn = () => layoutOptions().space_marks === "letter";

const letterMark = (name, fill, size, text, radius = 4) => h_flex().size(size).flex_none().rounded(radius).bg(fill)
  .items_center().justify_center().text_size(text).font_bold()
  .text_color(inkFor(fill))
  .child(EMOJI.exec(name)?.[0] ?? ([...name][0]?.toUpperCase() ?? "?"));

const EMOJI = /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=\uFE0F)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}\u200D])/u;

function glyph(status) {
  return status === "blocked" || status === "done" ? "●" : "·";
}

function tone(t, status) {
  return t[status] ?? t.unknown;
}

function maxStatus(...statuses) {
  let best = null;
  for (const s of statuses) {
    if (urgency(s) > urgency(best)) best = s;
  }
  return best;
}

function isTellingTitle(lead) {
  const live = clean(lead?.title);
  const prog = lead?.program?.name;
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  if (!live || live === (lead?.terminal ?? lead?.address) || live === prog || path || live.includes("@")) return null;
  if (live.toLowerCase() === lead?.program?.key) return null;
  return live;
}

function leadPane(tabPanes) {
  let lead = null;
  for (const p of tabPanes) {
    if (!lead || (!lead.program?.agent && (p.program?.agent || (!lead.focused && p.focused)))) lead = p;
  }
  return lead;
}

function tabTitle(tab, lead) {
  const prog = lead?.program?.name;
  if (!lead) return tab.name || "Terminal";
  if (lead.terminal === null) return tab.named ? tab.name : (lead.name || lead.title || lead.mod || "Panel");
  const baseName = tab.named ? tab.name : (lead.name || prog || "Terminal");
  if (!lead.program?.agent) {
    if (tab.named) return tab.name;
    const folder = lead.cwd ? base(lead.cwd) : "";
    const shell = lead.program?.shell;
    if (shell && folder && folder !== "~") return `${prog || "shell"} · ${folder}`;
    return baseName;
  }
  const telling = isTellingTitle(lead);
  return (tab.name === prog || !tab.named) && telling ? telling : baseName;
}

function paneTitle(p) {
  if (p.name) return p.name;
  if (p.terminal === null) return p.title || p.mod || "Panel";
  const prog = p.program?.name || "Terminal";
  const telling = isTellingTitle(p);
  if (p.program?.agent) return telling || prog;
  if (telling) return telling;
  const folder = p.cwd ? base(p.cwd) : "";
  return folder && folder !== "~" ? `${prog} · ${folder}` : prog;
}

function helperStatus(k, listed) {
  return listed.get(k.address) ?? (k.status === "error" ? "blocked" : k.status === "done" ? "idle" : k.status);
}

export async function coreMachines() {
  const result = await hc(["machine", "ls", "--json"]);
  return result.code === 0 ? (JSON.parse(result.stdout).machines ?? []).filter((m) => !m.temporary) : null;
}

export function profiles() {
  const p = shared("machine.profiles");
  return p && typeof p === "object" && !Array.isArray(p) ? p : {};
}

export function updateProfile(key, patch) {
  const all = { ...profiles() };
  const next = { ...(all[key] ?? {}), ...patch };
  for (const k of Object.keys(next)) if (next[k] == null) delete next[k];
  if (Object.keys(next).length === 0) delete all[key];
  else all[key] = next;
  setShared("machine.profiles", all);
}

export function setMachineArchived(name, archived) {
  if (!name) return;
  updateProfile(foldKey(name), archived ? { archived: true, pinned: null } : { archived: null });
}

function collectRemoteOfflineItems(allMachines) {
  const registeredIds = new Set((allMachines ?? []).map((m) => m?.id).filter(Boolean));
  const parentNames = new Set((allMachines ?? []).map((m) => m?.name).filter(Boolean));
  const discAll = relayDiscoveryState();
  const seenIds = new Set();
  const out = [];
  for (const [parentName, state] of Object.entries(discAll)) {
    if (!parentNames.has(parentName)) continue;
    for (const it of state?.items ?? []) {
      if (!it || it.eligibility !== "offline_remote") continue;
      if (it.localName || (it.id && registeredIds.has(it.id))) continue;
      const dedupeKey = it.id || `${parentName}:${it.remoteName}`;
      if (seenIds.has(dedupeKey)) continue;
      seenIds.add(dedupeKey);
      out.push({ parentName, item: it });
    }
  }
  return out;
}

function viaTagEl(parentName, t, monoFont, size = 10.5) {
  return h_flex()
    .flex_none()
    .items_center()
    .gap(3)
    .child(svg(I("corner-down-right")).size(size + 0.5).flex_none().text_color(t.dim))
    .child(div().font_family(monoFont).text_size(size).text_color(t.muted).child(parentName));
}

export function renderMachineMenu(t, info, overlayId) {
  const m = info.name;
  const key = foldKey(m);
  const prof = profiles()[key] ?? {};
  const route = info.route ?? null;
  const activeKind = DEVICE_KIND_IDS.has(prof.kind) ? prof.kind : info.defaultKind;
  const activeTone = prof.tone ?? info.defaultTone;
  const isPinned = Boolean(prof.pinned);
  const isArchived = Boolean(m && prof.archived);
  const kinds = DEVICE_KINDS;
  const title = m ?? (window()?.platform === "macos" ? "This Mac" : "This computer");
  const endpoint = route
    ? cleanEndpoint(route.displayEndpoint)
    : (info.via ? (info.host || "") : cleanEndpoint(info.target));
  const subtitle = route
    ? `↳ ${route.parentName}${endpoint ? ` · ${endpoint}` : ""}`
    : endpoint;
  const copyTarget = route
    ? (route.displayEndpoint || "")
    : (info.via ? "" : (info.target || ""));
  const canOpenScope = Boolean(m);

  const item = (id, iconPath, label, action, danger = false) => h_flex()
    .id(id).h(29).px(8).gap(9).rounded(7).items_center().cursor_pointer()
    .text_color(danger ? t.ansi1 : t.foreground).hover((s) => s.bg(danger ? t.ansi1 + "18" : t.hover))
    .on_click(action)
    .child(svg(iconPath).size(13).flex_none().text_color(danger ? t.ansi1 : t.muted))
    .child(div().flex_1().truncate().child(label));

  return v_flex().w_full().p(6).bg(t.popover).text_size(12.5).gap(2)
    .child(v_flex().px(8).pt(4).pb(6).gap(1)
      .child(div().font_semibold().text_color(t.foreground).truncate().child(title))
      .when(Boolean(route), (el) => el.child(h_flex().min_w(0).items_center().gap(3)
        .child(svg(I("corner-down-right")).size(11).flex_none().text_color(t.dim))
        .child(div().flex_none().text_size(11).text_color(t.muted).child(route.parentName))
        .when(Boolean(endpoint), (e) => e
          .child(div().flex_none().text_size(11).text_color(t.dim).opacity(0.6).child("·"))
          .child(div().min_w(0).truncate().text_size(11).text_color(t.dim).child(endpoint)))))
      .when(!route && Boolean(subtitle), (el) => el.child(div().text_size(11).text_color(t.dim).truncate().child(subtitle))))
    .child(div().h(1).mx(4).my(2).bg(t.border))
    .child(div().px(8).pt(4).pb(3).text_size(10.5).font_medium().text_color(t.dim).child("Icon"))
    .child(h_flex().px(6).pb(4).gap(4).flex_wrap().children(kinds.map((k) => {
      const on = activeKind === k.id;
      const hex = toneHex(activeTone, t);
      return div().id(`mm-kind-${k.id}`).size(28).rounded(7).flex().items_center().justify_center().cursor_pointer()
        .tooltip(k.label)
        .when(on, (el) => el.bg(hex + "24").border_1().border_color(hex + "66"))
        .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click(() => updateProfile(key, { kind: k.id === info.defaultKind && !prof.kind ? null : k.id }))
        .child(svg(I(k.id)).size(14).text_color(on ? hex : t.muted));
    })))
    .child(div().px(8).pt(2).pb(3).text_size(10.5).font_medium().text_color(t.dim).child("Accent"))
    .child(h_flex().px(8).pb(6).gap(7).items_center().children(TONE_DEFS.map((c) => {
      const on = activeTone === c.id;
      return div().id(`mm-tone-${c.id}`).size(18).rounded_full().flex().items_center().justify_center().cursor_pointer()
        .tooltip(c.label)
        .when(on, (el) => el.border(1.5).border_color(t.foreground))
        .on_click(() => updateProfile(key, { tone: c.id }))
        .child(div().size(12).rounded_full().bg(toneHex(c.id, t)));
    })))
    .child(div().h(1).mx(4).my(2).bg(t.border))
    .child(item("mm-topology", I("topology"), "HC 网络拓扑 / 反向发现…", () => {
      closeOverlay(overlayId);
      openOverlay({
        mod: MOD,
        kind: "dialog",
        frame: "none",
        width: TOPOLOGY_WIDTH,
        height: TOPOLOGY_HEIGHT,
        props: { topology: true, preselect: m ?? "local" },
      });
    }))
    .child(item("mm-new-space", C("plus"), m ? `New space on ${m}` : "New local space", () => {
      closeOverlay(overlayId);
      run("space.new", { machine: m ?? "" });
    }))
    .when(canOpenScope, (el) => el.child(item(
      "mm-scope",
      I("relay"),
      relayScope() === m ? "切回 This computer 视角" : `切换到 ${m} 视角`,
      () => {
        setRelayScope(relayScope() === m ? null : m);
        closeOverlay(overlayId);
      },
    )))
    .child(item("mm-pin", C(isPinned ? "pin-off" : "pin"), isPinned ? "Unpin device" : "Pin to top", () => {
      updateProfile(key, !isPinned ? { pinned: true, archived: null } : { pinned: null });
      closeOverlay(overlayId);
    }))
    .when(Boolean(m), (el) => el.child(item(
      "mm-archive",
      isArchived ? I("arrow-up-right") : C("archive"),
      isArchived ? "Restore to main" : "Move to shelf",
      () => {
        setMachineArchived(m, !isArchived);
        closeOverlay(overlayId);
      },
    )))
    .when(Boolean(copyTarget), (el) => el.child(item("mm-copy-target", C("terminal"), "Copy SSH target", (_e, cx) => {
      cx.write_to_clipboard(copyTarget);
      closeOverlay(overlayId);
    })))
    .when(Boolean(prof.kind || prof.tone || prof.pinned), (el) => el.child(item("mm-reset", C("x"), "Reset appearance", () => {
      updateProfile(key, { kind: null, tone: null, pinned: null });
      closeOverlay(overlayId);
    })))
    .when(Boolean(m), (el) => el.child(item("mm-settings", C("settings"), "Machine settings…", () => {
      closeOverlay(overlayId);
      run("app.settings", { section: "machines" });
    })))
    .when(Boolean(m && route?.managed), (el) => el
      .child(div().h(1).mx(4).my(2).bg(t.border))
      .child(item("mm-disconnect-relay", I("x"), "断开借道连接", (_e, cx) => {
        cx.spawn(async () => {
          const res = await disconnectRelayMachine(m, route.expectedCoreId);
          if (!res.ok) {
            notify({ title: `无法断开 ${m}`, body: res.error || "Disconnect failed", level: "warning", timeout: 4000 });
          } else {
            updateProfile(key, { archived: null, pinned: null });
            setShared("relay.refresh", Date.now());
          }
          closeOverlay(overlayId);
        });
      }, true)));
}

export function renderSubMenu(t, info, overlayId) {
  const item = (id, iconPath, label, action, danger = false) => h_flex()
    .id(id).h(29).px(8).gap(9).rounded(7).items_center().cursor_pointer()
    .text_color(danger ? t.ansi1 : t.foreground).hover((s) => s.bg(danger ? t.ansi1 + "18" : t.hover))
    .on_click(action)
    .child(svg(iconPath).size(13).flex_none().text_color(danger ? t.ansi1 : t.muted))
    .child(div().flex_1().truncate().child(label));

  const subMeta = [
    info.isPane ? "Sub-window" : "Background",
    info.address,
    info.status && info.status !== "idle" ? info.status : null,
  ].filter(Boolean).join(" · ");

  return v_flex().w_full().p(6).bg(t.popover).text_size(12.5).gap(2)
    .child(v_flex().px(8).pt(4).pb(6).gap(1)
      .child(div().font_semibold().text_color(t.foreground).truncate().child(info.name || info.address))
      .child(div().text_size(11).text_color(t.dim).truncate().child(subMeta)))
    .child(div().h(1).mx(4).my(2).bg(t.border))
    .when(info.isPane, (el) => el
      .child(item("sm-focus", I("arrow-up-right"), "Focus pane", () => {
        closeOverlay(overlayId);
        run("pane.focus", { pane: info.pane });
      }))
      .child(item("sm-park", C("layers"), "Send to background", () => {
        closeOverlay(overlayId);
        run("terminal.park", { terminal: info.address });
      })))
    .when(!info.isPane, (el) => el
      .child(item("sm-peek", I("arrow-up-right"), "Quick peek", () => {
        closeOverlay(overlayId);
        run("terminal.peek", { terminal: info.address });
      }))
      .child(item("sm-keep-split", C("plus"), "Open as split", () => {
        closeOverlay(overlayId);
        run("terminal.keep", { terminal: info.address, place: "right" });
      }))
      .child(item("sm-keep-tab", C("terminal"), "Open as tab", () => {
        closeOverlay(overlayId);
        run("terminal.keep", { terminal: info.address, place: "tab" });
      })))
    .child(item("sm-interrupt", C("terminal"), "Interrupt (Ctrl+C)", (_e, cx) => {
      cx.spawn(async () => {
        try {
          const res = await hc(["interrupt", info.address]);
          if (res.code !== 0) notify({ title: "Couldn't interrupt sub", body: parseHcError(res), level: "warning", timeout: 4000 });
        } catch {}
        closeOverlay(overlayId);
      });
    }))
    .child(div().h(1).mx(4).my(2).bg(t.border))
    .child(item("sm-kill", I("x"), "Kill sub", () => {
      closeOverlay(overlayId);
      run("terminal.kill", { terminal: info.address });
    }, true));
}

function parseHcError(res) {
  const raw = (res?.stderr || res?.stdout || "").trim();
  if (!raw) return `hc exited with code ${res?.code ?? "?"}`;
  try {
    const parsed = JSON.parse(raw);
    const err = parsed?.error;
    if (err?.message) return err.hint ? `${err.message} (${err.hint})` : err.message;
  } catch {}
  return raw.split("\n")[0].slice(0, 160);
}

function extractBareParent(parentAddr, machine) {
  if (!parentAddr) return null;
  if (!machine) return parentAddr.includes("/") ? null : parentAddr;
  const prefix = `${machine}/`;
  if (!parentAddr.startsWith(prefix)) return null;
  const bare = parentAddr.slice(prefix.length);
  return bare && !bare.includes("/") ? bare : null;
}

const waitMs = (cx, ms) => new Promise((resolve) => cx.timer.after(ms, () => resolve()));

// Headless card summary engine (runs strictly outside herdr-core via exec, zero `hc ls` pollution)
export const SUMMARY_MODEL_DEFAULT = "cpa/deepseek-flash";
const SUMMARY_WORKING_COOLDOWN_MS = 25000;
const SUMMARY_PINNED_SHELL_COOLDOWN_MS = 60000;
const SUMMARY_ERR_COOLDOWN_MS = 60000;
const SUMMARY_CONCURRENCY = 2;

export function activeSummaryModel() {
  const saved = shared("spaces.summaryModel");
  return typeof saved === "string" && saved.trim() ? saved.trim() : SUMMARY_MODEL_DEFAULT;
}

function shortModelLabel(id) {
  if (!id || typeof id !== "string") return "";
  const idx = id.indexOf("/");
  return idx >= 0 && idx < id.length - 1 ? id.slice(idx + 1) : id;
}

function modelProviderTag(id) {
  if (!id || typeof id !== "string") return "";
  const idx = id.indexOf("/");
  if (idx <= 0) return "";
  const prefix = id.slice(0, idx).toLowerCase();
  if (prefix === "llama-cpp" || prefix === "ollama" || prefix === "lmstudio") return "local";
  return prefix;
}

function formatAgoShort(ts) {
  if (!ts || ts <= 0) return "";
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return "刚刚";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m 前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h 前`;
  return `${Math.floor(hr / 24)}d 前`;
}

function liveSummaryCount() {
  const s = shared("spaces.summaryCount");
  if (typeof s === "number") return s;
  try {
    const saved = JSON.parse(localStorage.getItem("card.summaries.v1") ?? "{}");
    if (saved && typeof saved === "object" && !Array.isArray(saved)) {
      return Object.values(saved).filter((v) => v && typeof v.text === "string" && v.text.trim()).length;
    }
  } catch {}
  return 0;
}

export class SpacesSettingsMenu {
  constructor(overlayId, cx, initialOpen = false) {
    this.overlayId = overlayId;
    this.modelOpen = Boolean(initialOpen);
    this.models = [{ id: SUMMARY_MODEL_DEFAULT, name: "DeepSeek V4.1 Flash", provider: "magpie", reasoning: true }];
    this.loadError = null;
    this.scroll = ScrollHandle.new();
    this.focus = cx.focus_handle();
    this.focus.focus();
    if (checking()) return;
    cx.spawn(async (cx) => {
      try {
        const raw = await readTextFile(`${home()}/.pi/agent/models.json`);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        const list = [];
        const seen = new Set();
        for (const [provKey, prov] of Object.entries(parsed?.providers ?? {})) {
          for (const m of prov?.models ?? []) {
            if (!m?.id || seen.has(m.id)) continue;
            seen.add(m.id);
            list.push({
              id: m.id,
              name: m.name || m.id,
              provider: prov?.name || provKey,
              reasoning: Boolean(m.reasoning),
            });
          }
        }
        if (list.length) this.models = list;
      } catch {
        this.loadError = "无法读取 ~/.pi/agent/models.json";
      }
      cx.notify();
    });
  }

  render(t) {
    const current = activeSummaryModel();
    const autoDiscover = relayAutoDiscover();
    const dark = luminance(t?.popover) < 0.2;
    const monoFont = settings()?.font_family ?? "JetBrains Mono";
    const fgBase = typeof t?.foreground === "string" && t.foreground.length >= 7 ? t.foreground.slice(0, 7) : "#ffffff";

    // Live scan recency across direct jump hosts
    const discAll = relayDiscoveryState();
    const discList = Object.values(discAll);
    const isScanning = discList.some((d) => d?.status === "loading");
    const lastScanAt = discList.reduce((max, d) => Math.max(max, Number(d?.at ?? 0)), 0);
    const scanMeta = isScanning ? "扫描中…" : formatAgoShort(lastScanAt);

    // Live cached summary count
    const summaryCount = liveSummaryCount();
    const summaryMeta = summaryCount > 0 ? `${summaryCount} 条` : "";

    const cardFrame = (el) => el
      .p(5)
      .rounded(11)
      .bg(t.popover)
      .border_1()
      .border_color(dark ? fgBase + "12" : t.border)
      .shadow_lg()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => cx.stop_propagation());

    const divider = () => div().h(1).mx(7).my(3.5).flex_none().bg(t.border).opacity(0.6);

    const closeSubmenu = (cx) => {
      if (!this.modelOpen) return;
      this.modelOpen = false;
      cx.notify();
    };

    const menuRow = (id, iconPath, label, rightEl, { active = false, onHover = null, onClick = null } = {}) => h_flex()
      .id(id)
      .h(33)
      .px(8)
      .gap(8.5)
      .rounded(7.5)
      .border_1()
      .flex_none()
      .items_center()
      .cursor_pointer()
      .when(active, (el) => el
        .bg(dark ? t.raised : t.selected)
        .border_color(dark ? fgBase + "12" : t.border))
      .when(!active, (el) => el
        .border_color("#00000000")
        .hover((s) => s.bg(t.hover)))
      .when(Boolean(onHover), (el) => el.on_hover(onHover))
      .when(Boolean(onClick), (el) => el.on_click(onClick))
      .child(svg(iconPath).size(13.5).flex_none().text_color(active ? t.foreground : t.muted))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(label))
      .when(Boolean(rightEl), (el) => el.child(rightEl));

    const toggleSwitch = (on) => h_flex()
      .w(28)
      .h(16)
      .p(2)
      .flex_none()
      .rounded_full()
      .items_center()
      .when(on, (el) => el.justify_end().bg(t.accent))
      .when(!on, (el) => el.justify_start().bg(fgBase + "22"))
      .child(div().size(12).rounded_full().bg("#ffffff"));

    const mainCard = cardFrame(v_flex().w(244).flex_none().gap(1))
      // Group 1: Remote host topology discovery
      .child(menuRow(
        "ss-auto-discover",
        I("relay"),
        "自动发现主机",
        toggleSwitch(autoDiscover),
        {
          onHover: (over, cx) => { if (over) closeSubmenu(cx); },
          onClick: (_e, cx) => {
            cx.stop_propagation();
            setRelayAutoDiscover(!autoDiscover);
            cx.notify();
          },
        },
      ))
      .child(menuRow(
        "ss-rescan-relay",
        I("scan"),
        "扫描远端主机",
        scanMeta
          ? div().flex_none().font_family(monoFont).text_size(11)
            .text_color(isScanning ? t.accent : t.dim)
            .child(scanMeta)
          : null,
        {
          onHover: (over, cx) => { if (over) closeSubmenu(cx); },
          onClick: (_e, cx) => {
            cx.stop_propagation();
            setShared("relay.rescan", Date.now());
            closeOverlay(this.overlayId);
          },
        },
      ))
      .child(divider())
      // Group 2: AI Summary
      .child(menuRow(
        "ss-nav-model",
        I("sparkle"),
        "摘要模型",
        h_flex().flex_none().items_center().gap(3.5)
          .child(div().max_w(108).truncate().font_family(monoFont).text_size(11.5).text_color(t.dim).child(shortModelLabel(current)))
          .child(svg(C("chevron-right")).size(11).flex_none().text_color(this.modelOpen ? t.muted : t.dim)),
        {
          active: this.modelOpen,
          onHover: (over, cx) => {
            if (over && !this.modelOpen) {
              this.modelOpen = true;
              cx.notify();
            }
          },
          onClick: (_e, cx) => {
            cx.stop_propagation();
            this.modelOpen = !this.modelOpen;
            cx.notify();
          },
        },
      ))
      .child(menuRow(
        "ss-refresh-summaries",
        I("refresh"),
        "刷新摘要",
        summaryMeta
          ? div().flex_none().font_family(monoFont).text_size(11).text_color(t.dim).child(summaryMeta)
          : null,
        {
          onHover: (over, cx) => { if (over) closeSubmenu(cx); },
          onClick: (_e, cx) => {
            cx.stop_propagation();
            setShared("spaces.summaryRefresh", Date.now());
            closeOverlay(this.overlayId);
          },
        },
      ));

    // Cascading right-side model submenu (5px transparent hover-safe bridge, crisp flat rows)
    const modelSubmenu = div()
      .id("ss-models-bridge")
      .pl(5)
      .pt(72)
      .flex_none()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(cardFrame(v_flex().w(222).flex_none().gap(1))
        .child(v_flex()
          .id("ss-models-list")
          .w_full()
          .min_h(0)
          .gap(1)
          .when(this.models.length > 7, (s) => s.h(224).overflow_y_scrollbar().mode("hover").track_scroll(this.scroll))
          .children(this.models.map((m) => {
            const on = m.id === current;
            const shortName = shortModelLabel(m.id);
            const provTag = modelProviderTag(m.id);
            return h_flex()
              .id(`ss-model-${m.id}`)
              .h(32)
              .px(8)
              .gap(8)
              .rounded(7)
              .flex_none()
              .items_center()
              .cursor_pointer()
              .tooltip(m.id)
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => {
                cx.stop_propagation();
                if (m.id !== current) {
                  setShared("spaces.summaryModel", m.id);
                  setShared("spaces.summaryRefresh", Date.now());
                }
                closeOverlay(this.overlayId);
              })
              .child(h_flex().w(14).flex_none().items_center().justify_center()
                .when(on, (c) => c.child(svg(C("check")).size(12.5).text_color(t.accent))))
              .child(div().flex_1().min_w(0).truncate().text_size(12.5)
                .when(on, (d) => d.font_medium())
                .text_color(on ? t.foreground : t.muted)
                .child(shortName))
              .when(Boolean(provTag), (el) => el.child(
                div().flex_none().font_family(monoFont).text_size(11).text_color(t.dim).child(provTag),
              ));
          })))
        .when(Boolean(this.loadError), (el) => el.child(
          div().px(8).py(3).text_size(10.5).text_color(t.blocked).child(this.loadError),
        )));

    return h_flex()
      .id("spaces-settings-popover")
      .track_focus(this.focus)
      .w_full()
      .p(4)
      .items_start()
      .on_mouse_down("left", () => closeOverlay(this.overlayId))
      .on_key_down((e, cx) => {
        if (e.key !== "escape") return;
        cx.stop_propagation();
        if (this.modelOpen) {
          this.modelOpen = false;
          cx.notify();
        } else {
          closeOverlay(this.overlayId);
        }
      })
      .child(mainCard)
      .when(this.modelOpen, (el) => el.child(modelSubmenu));
  }
}

export class MachineShelfMenu {
  constructor(overlayId, cx) {
    this.overlayId = overlayId;
    this.machines = [];
    this.loaded = false;
    this.copiedLogin = null;
    this.reconnecting = {};
    this.scroll = ScrollHandle.new();
    this.focus = cx.focus_handle();
    this.focus.focus();
    if (checking()) return;
    this.refresh(cx);
  }

  refresh(cx) {
    cx.spawn(async (cx) => {
      try {
        const known = await coreMachines();
        if (known) this.machines = known;
      } catch {} finally {
        this.loaded = true;
      }
      cx.notify();
    });
  }

  reconnect(machine, cx) {
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    const state = this.reconnecting[name] ??= { busy: false, error: null };
    state.busy = true;
    state.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const route = resolveRelayRoute(name, machine, this.machines);
        if (route?.managed) {
          const res = await safeReconnectRelayMachine(machine, route);
          if (!res.ok) throw new Error(res.error || "Couldn't reconnect relay.");
          delete this.reconnecting[name];
          setShared("relay.refresh", Date.now());
        } else {
          const ask = async (args) => {
            const r = await hc([...args, "--json"]);
            if (r.code !== 0) {
              let error;
              try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
              throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
            }
          };
          await ask(["machine", "rm", name]);
          const args = ["machine", "add"];
          if (machine.via) args.push("--via", machine.target);
          else args.push(machine.target);
          args.push("--name", name);
          if (machine.session) args.push("--session", machine.session);
          if (machine.temporary) args.push("--temp");
          await ask(args);
          delete this.reconnecting[name];
        }
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      this.refresh(cx);
      cx.notify();
    });
  }

  render(t) {
    const dark = luminance(t?.popover) < 0.2;
    const allSpaces = spaces();
    const profs = profiles();
    const byName = new Map(this.machines.map((m) => [m.name, m]));
    const names = new Set([
      ...this.machines.map((m) => m.name),
      ...allSpaces.map((s) => s.machine).filter(Boolean),
    ]);
    for (const [k, p] of Object.entries(profs)) {
      if (k !== "__local__" && p?.archived) names.add(k);
    }

    const entries = [];
    for (const name of [...names].sort()) {
      const prof = profs[foldKey(name)] ?? {};
      const machine = byName.get(name) ?? null;
      const mine = allSpaces.filter((s) => s.machine === name);
      const hasActive = mine.some((s) => s.active);
      const isManual = Boolean(prof.archived);
      const isOffline = Boolean(this.loaded && machine && machine.state !== "connected" && !prof.pinned && !hasActive);
      if (!isManual && !isOffline) continue;
      const route = resolveRelayRoute(name, machine, this.machines);
      const parentMachine = route ? byName.get(route.parentName) ?? null : null;
      const parentOffline = Boolean(route && parentMachine && parentMachine.state !== "connected");
      const rebuilt = machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
      const login = machine?.state === "needs_login" ? `hc machine login ${name}` : null;
      const hasBlocked = mine.some((s) => s.status === "blocked");
      const needsAttn = Boolean(rebuilt || login || hasBlocked);
      const kind = DEVICE_KIND_IDS.has(prof.kind) ? prof.kind : inferKind(name, machine, route);
      const tone = prof.tone ?? preferredTone(kind);
      entries.push({ rowKey: name, name, machine, route, parentOffline, mine, isManual, isRemoteOffline: false, rebuilt, login, hasBlocked, needsAttn, kind, tone });
    }
    if (this.loaded) {
      for (const { parentName, item } of collectRemoteOfflineItems(this.machines)) {
        const parentMachine = byName.get(parentName) ?? null;
        const parentOffline = Boolean(parentMachine && parentMachine.state !== "connected");
        const displayName = item.remoteName || item.host || "node";
        const route = {
          parentName,
          displayEndpoint: item.via ? (item.host || "") : (item.target || ""),
          remoteHost: item.host ?? null,
          managed: false,
        };
        entries.push({
          rowKey: `remote-${parentName}-${item.id || displayName}`,
          name: displayName,
          machine: null,
          route,
          parentOffline,
          mine: [],
          isManual: false,
          isRemoteOffline: true,
          rebuilt: false,
          login: null,
          hasBlocked: false,
          needsAttn: false,
          kind: "relay",
          tone: preferredTone("relay"),
        });
      }
    }
    entries.sort((a, b) => (b.needsAttn - a.needsAttn)
      || ((a.isManual ? 0 : 1) - (b.isManual ? 0 : 1))
      || a.name.localeCompare(b.name));

    const offlineCount = entries.filter((e) => !e.isManual).length;
    const manualCount = entries.filter((e) => e.isManual).length;
    const summaryParts = [
      offlineCount > 0 ? `${offlineCount} 离线` : null,
      manualCount > 0 ? `${manualCount} 已隐藏` : null,
    ].filter(Boolean);

    return v_flex()
      .id("machine-shelf-popup")
      .track_focus(this.focus)
      .w_full()
      .min_h(0)
      .p(6)
      .bg(t.popover)
      .text_size(12.5)
      .gap(2)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          cx.stop_propagation();
          closeOverlay(this.overlayId);
        }
      })
      .child(h_flex().px(8).pt(4).pb(5).items_center().justify_between().gap(6).flex_none()
        .child(h_flex().gap(6).items_center()
          .child(svg(C("archive")).size(13).flex_none().text_color(t.muted))
          .child(div().font_semibold().text_color(t.foreground).child("已收纳的机器"))
          .when(entries.length > 0, (el) => el.child(div().text_size(11).text_color(t.dim).child(String(entries.length)))))
        .when(summaryParts.length > 0, (el) => el.child(div().text_size(10.5).text_color(t.dim).child(summaryParts.join(" · ")))))
      .child(div().h(1).mx(4).my(1).flex_none().bg(t.border))
      .when(!this.loaded && entries.length === 0, (el) => el.child(
        v_flex().py(18).items_center().justify_center()
          .child(div().text_size(12).text_color(t.dim).child("Loading…")),
      ))
      .when(this.loaded && entries.length === 0, (el) => el.child(
        v_flex().px(12).py(18).gap(6).items_center().justify_center()
          .child(svg(C("archive")).size(18).text_color(t.dim).opacity(0.55))
          .child(div().text_size(12).text_color(t.muted).child("当前没有已收纳的机器"))
          .child(div().text_size(10.5).text_color(t.dim).child("离线 VPS 自动收纳，也可拖拽或右键收纳")),
      ))
      .when(entries.length > 0, (el) => el.child(
        v_flex()
          .id("machine-shelf-list")
          .w_full()
          .min_h(0)
          .gap(2)
          .when(entries.length > 6, (s) => s.h(252).overflow_y_scrollbar().mode("hover").track_scroll(this.scroll))
          .children(entries.map((entry) => {
            const connected = entry.machine?.state === "connected";
            const hex = toneHex(entry.tone, t);
            const pipColor = (entry.rebuilt || entry.login) ? t.blocked : connected ? t.ansi2 : t.dim;
            const statusText = entry.rebuilt
              ? "已重建"
              : entry.login
                ? "待登录"
                : !connected
                  ? "离线"
                  : "已隐藏";
            const statusColor = (entry.rebuilt || entry.login) ? t.blocked : t.dim;
            const endpoint = displayTarget(entry.machine, entry.route) || entry.machine?.host || "";
            const subLine = entry.login
              ? entry.login
              : (!connected && entry.route && entry.parentOffline)
                ? `跳板 ${entry.route.parentName} 离线`
                : entry.route
                  ? `↳ ${entry.route.parentName}${endpoint ? ` · ${endpoint}` : ""}`
                  : (endpoint || (connected ? "已连接" : "离线 · 上线后自动恢复"));
            const repair = this.reconnecting[entry.name];
            const canJump = entry.mine.length > 0;

            return h_flex()
              .id(`ms-row-${entry.rowKey}`)
              .h(40)
              .px(8)
              .gap(8)
              .rounded(7)
              .flex_none()
              .items_center()
              .when(canJump, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)))
              .tooltip([
                entry.name,
                entry.route ? `↳ ${entry.route.parentName}` : null,
                endpoint,
                entry.isRemoteOffline ? "远端离线 · 上线后自动接入" : statusText,
                canJump ? "点击跳转其工作区" : null,
              ].filter(Boolean).join(" · "))
              .on_click(() => {
                if (!canJump) return;
                const target = entry.mine.find((s) => s.active) ?? entry.mine[0];
                setRelayScope(entry.route ? entry.route.parentName : null);
                closeOverlay(this.overlayId);
                if (target) run("space.select", { id: target.id });
              })
              .child(div().relative().flex_none().size(24).rounded_full()
                .bg(connected ? hex + (dark ? "22" : "18") : t.hover)
                .flex().items_center().justify_center()
                .child(svg(I(entry.kind)).size(12).text_color(connected ? hex : t.muted))
                .child(div().absolute().right(-1).bottom(-1).size(6.5).rounded_full().border(1.5).border_color(t.popover).bg(pipColor)))
              .child(v_flex().flex_1().min_w(0).gap(1)
                .child(h_flex().gap(5).items_center()
                  .child(div().min_w(0).truncate().text_size(12.5).font_medium()
                    .text_color(connected ? t.foreground : t.muted)
                    .child(entry.name))
                  .child(div().flex_none().px(4).h(14).rounded(3).bg(t.foreground + "0D")
                    .flex().items_center().text_size(9.5).text_color(statusColor).child(statusText))
                  .when(entry.mine.length > 0, (s) => s.child(div().flex_none().text_size(10).text_color(t.dim).child(`${entry.mine.length}`))))
                .when(!entry.login && !( !connected && entry.route && entry.parentOffline ) && Boolean(entry.route), (el) => el.child(
                  h_flex().min_w(0).items_center().gap(3)
                    .child(svg(I("corner-down-right")).size(10.5).flex_none().text_color(t.dim))
                    .child(div().flex_none().text_size(10.5).text_color(t.muted).child(entry.route.parentName))
                    .when(Boolean(endpoint), (e) => e
                      .child(div().flex_none().text_size(10.5).text_color(t.dim).opacity(0.6).child("·"))
                      .child(div().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(endpoint))),
                ))
                .when(Boolean(entry.login) || (!connected && Boolean(entry.route) && entry.parentOffline) || !entry.route, (el) => el.child(
                  div().min_w(0).truncate().text_size(10.5)
                    .text_color(entry.login || entry.rebuilt ? t.blocked : t.dim)
                    .child(subLine),
                )))
              .when(entry.rebuilt, (r) => r.child(div()
                .id(`ms-connect-${entry.name}`)
                .flex_none().px(7).h(22).rounded(6).flex().items_center().justify_center()
                .bg(t.raised).border_1().border_color(t.border)
                .text_size(11).font_medium().text_color(repair?.error ? t.blocked : t.foreground)
                .hover((s) => s.bg(t.selected))
                .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
                .on_click((_ev, cx) => { cx.stop_propagation(); this.reconnect(entry.machine, cx); })
                .child(repair?.busy ? "…" : "Connect")))
              .when(!entry.rebuilt && Boolean(entry.login), (r) => r.child(div()
                .id(`ms-copy-${entry.name}`)
                .flex_none().px(7).h(22).rounded(6).flex().items_center().justify_center()
                .bg(t.raised).border_1().border_color(t.border)
                .text_size(11).text_color(t.foreground)
                .hover((s) => s.bg(t.selected))
                .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
                .on_click((_ev, cx) => { cx.stop_propagation(); cx.write_to_clipboard(entry.login); this.copiedLogin = entry.login; cx.notify(); })
                .child(this.copiedLogin === entry.login ? "Copied" : "Copy")))
              .when(!entry.rebuilt && !entry.login && entry.isManual, (r) => r.child(div()
                .id(`ms-restore-${entry.name}`)
                .flex_none().px(7).h(22).rounded(6).flex().items_center().justify_center()
                .bg(t.raised).border_1().border_color(t.border)
                .text_size(11).text_color(t.foreground)
                .hover((s) => s.bg(t.selected))
                .tooltip(`将 ${entry.name} 移回侧边栏主区`)
                .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
                .on_click((_ev, cx) => { cx.stop_propagation(); setMachineArchived(entry.name, false); cx.notify(); })
                .child("移回")))
              .when(!entry.rebuilt && !entry.login && !entry.isManual && !entry.isRemoteOffline, (r) => r.child(div()
                .id(`ms-pin-${entry.name}`)
                .flex_none().size(22).rounded(6).flex().items_center().justify_center()
                .text_color(t.dim).hover((s) => s.bg(t.raised).text_color(t.foreground))
                .tooltip("钉选到主区（离线也保留显示）")
                .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
                .on_click((_ev, cx) => {
                  cx.stop_propagation();
                  updateProfile(foldKey(entry.name), { pinned: true, archived: null });
                  cx.notify();
                })
                .child(svg(C("pin")).size(12))));
          })),
      ))
      .when(manualCount > 0, (el) => el
        .child(div().h(1).mx(4).my(1).flex_none().bg(t.border))
        .child(h_flex()
          .id("ms-restore-all")
          .h(28)
          .px(8)
          .gap(7)
          .rounded(7)
          .flex_none()
          .items_center()
          .cursor_pointer()
          .text_size(12)
          .text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => {
            for (const entry of entries) if (entry.isManual) setMachineArchived(entry.name, false);
            cx.notify();
          })
          .child(svg(I("arrow-up-right")).size(12.5).text_color(t.muted))
          .child(`全部移回主区 (${manualCount})`)));
  }
}

function cleanScreenText(raw) {
  if (!raw) return "";
  const noAnsi = raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "");
  const lines = noAnsi
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => {
      const s = l.trim();
      if (!s) return false;
      if (s.startsWith("[hc] incomplete:")) return false;
      if (/^[─━═\-_=·•\s]{4,}$/.test(s)) return false;
      return true;
    });
  const tail = lines.slice(-36).join("\n");
  return tail.length > 2200 ? tail.slice(-2200) : tail;
}

function hashText(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h) ^ str.charCodeAt(i);
  return (h >>> 0).toString(36);
}

function cleanReportMsg(msg, title) {
  const s = (msg ?? "").trim();
  if (!s) return "";
  if (title && title.toLowerCase().includes(s.toLowerCase())) return "";
  return s;
}

export class SpaceList {
  constructor(cx, persist) {
    this.persist = persist;
    this.git = {};
    this.checked = {};
    this.unsure = new Set();
    this.pending = new Set();
    this.busy = {};
    this.ready = {};
    this.at = {};
    this.watching = new Map();
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.over = null;
    this.dragging = false;
    this.activeAt = -1;
    this.machines = [];
    this.machinesLoaded = false;
    this.latency = new Map();
    this.latencyInFlight = new Set();
    this.offlineSince = new Map();
    this.initialOffline = new Set();
    this.machineDrag = null;

    // Unified tree + attention + patrol state
    this.lastActiveSpace = null;
    this.collapsedActive = new Set();
    this.settledOpen = new Set();
    this.hoveredMachine = null;
    this.hoveredSpaceRow = null;
    this.hoveredL2Row = null;
    this.hoveredPathSpace = null;
    this.hoveredPathItem = null;
    this.hoveredSubTile = null;
    this.hoveredKillBtn = null;
    this.hoveredInboxCard = null;
    this.hoveredGuideOwner = null;
    this.hoveredAgent = null;
    this.openSubs = new Set();
    this.filterSubsState = new Map();
    this.subAnim = new Map();
    this.spawningSub = new Set();
    this.killingSub = new Set();
    this.summaryInFlight = new Set();
    this.summaryCooldown = new Map();
    this.lastSummarySnap = null;
    this.lastRefreshToken = Number(shared("spaces.summaryRefresh") ?? 0);
    this.locateFlashTab = null;
    this.locateFlashGen = 0;
    this.pendingLocateScroll = false;
    this.suppressRevealUntil = 0;
    this.attentionExpanded = false;
    this.filterMode = "all";
    this.filterCollapsed = new Set();
    this.pendingPins = new Map();
    this.writingPins = new Set();
    this.restoringPins = new Set();
    this.prevAgentStatus = new Map();
    this.localCoreId = null;
    this.discoveryInFlight = new Set();
    this.autoBridgeInFlight = new Set();
    this.connectingRelayIds = new Set();
    this.bridgeFailCooldown = new Map();
    this.lastRelayRefreshToken = Number(shared("relay.refresh") ?? 0);
    this.lastRelayRescanToken = Number(shared("relay.rescan") ?? 0);
    this.lastSeenScope = relayScope();
    // Hydrate persisted relay routes & auto-discover flag from localStorage into shared state on boot
    const bootRoutes = relayRoutes();
    if (!shared("relay.routes") && Object.keys(bootRoutes).length > 0) saveRelayRoutes(bootRoutes, false);
    if (typeof shared("relay.autoDiscover") !== "boolean") setRelayAutoDiscover(relayAutoDiscover(), false);

    try {
      const saved = JSON.parse(localStorage.getItem("recent.completed.v1") ?? "[]");
      this.recentCompleted = Array.isArray(saved)
        ? saved.filter((e) => e && typeof e.addr === "string" && typeof e.at === "number")
        : [];
    } catch { this.recentCompleted = []; }

    try {
      this.reconnecting = JSON.parse(localStorage.getItem("machines.reconnecting") ?? "{}");
      if (!this.reconnecting || typeof this.reconnecting !== "object" || Array.isArray(this.reconnecting)) this.reconnecting = {};
      for (const state of Object.values(this.reconnecting)) state.busy = false;
    } catch { this.reconnecting = {}; }
    try {
      const saved = JSON.parse(localStorage.getItem("machines.foldState") ?? "{}");
      this.foldState = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
    } catch { this.foldState = {}; }
    try {
      const saved = JSON.parse(localStorage.getItem("tree.expandedSpaces") ?? "[]");
      this.manualExpanded = new Set(Array.isArray(saved) ? saved : []);
    } catch { this.manualExpanded = new Set(); }
    try {
      this.expandAll = localStorage.getItem("tree.expandAll") === "true";
    } catch { this.expandAll = false; }
    try {
      this.changed = JSON.parse(localStorage.getItem("agents.changed") ?? "{}");
      if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};
    } catch { this.changed = {}; }
    try {
      const saved = JSON.parse(localStorage.getItem("card.summaries.v1") ?? "{}");
      this.summaries = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
    } catch { this.summaries = {}; }
    if (!checking() && persist) {
      const n = Object.values(this.summaries).filter((v) => v && typeof v.text === "string" && v.text.trim()).length;
      setShared("spaces.summaryCount", n);
    }

    if (checking() || !persist) return;
    this.refreshMachines(cx);
    cx.timer.every(15000, (cx) => { if (window()?.visible) this.refreshMachines(cx); });
    cx.timer.every(LATENCY_POLL_MS, (cx) => { if (window()?.visible) this.refreshLatencies(cx, true); });
    cx.timer.every(30000, (cx) => { if (window()?.visible && agents().length) cx.notify(); });
    cx.timer.every(250, (cx) => { if (window()?.visible) this.checkNew(cx); });
    cx.timer.every(3000, (cx) => { if (window()?.visible) this.refreshSummaries(cx); });
    cx.timer.after(500, (cx) => { if (window()?.visible) this.refreshSummaries(cx); });
  }

  save(key, value) {
    if (this.persist) localStorage.setItem(key, JSON.stringify(value));
  }

  markUserClick() {
    this.suppressRevealUntil = Date.now() + 450;
  }

  hasOtherSpacesOpen(sp = spaces()) {
    return sp.some((s) => !s.active && (s.tabs?.length ?? 0) > 0 && this.manualExpanded.has(s.id));
  }

  // Explicit tree organizer: if extra non-active spaces are open, collapse them to keep only current;
  // otherwise expand all spaces with tabs. Never auto-collapses behind the user's back on click!
  toggleExpandAll(cx) {
    const all = spaces();
    const active = all.find((s) => s.active);
    if (this.hasOtherSpacesOpen(all)) {
      this.manualExpanded.clear();
      if (active) this.manualExpanded.add(active.id);
      this.expandAll = false;
    } else {
      for (const s of all) {
        if ((s.tabs?.length ?? 0) > 0) this.manualExpanded.add(s.id);
      }
      this.expandAll = true;
    }
    this.collapsedActive.clear();
    this.save("tree.expandedSpaces", [...this.manualExpanded]);
    if (this.persist) localStorage.setItem("tree.expandAll", String(this.expandAll));
    cx.notify();
  }

  setFilterMode(mode, cx) {
    if (this.filterMode === mode) return;
    this.filterMode = mode;
    this.filterCollapsed.clear();
    this.filterSubsState.clear();
    this.hoveredGuideOwner = null;
    cx.notify();
    if (mode !== "all" && !checking() && this.persist) {
      cx.timer.after(60, (cx) => this.refreshSummaries(cx));
    }
  }

  refreshSummaries(cx) {
    if (checking() || !this.persist || !this.lastSummarySnap) return;
    const tok = Number(shared("spaces.summaryRefresh") ?? 0);
    if (tok !== this.lastRefreshToken) {
      this.lastRefreshToken = tok;
      this.summaries = {};
      this.summaryCooldown.clear();
      this.save("card.summaries.v1", {});
      setShared("spaces.summaryCount", 0);
      cx.notify();
    }
    const modelId = activeSummaryModel();
    const { pendingItems, workingItems, pinnedItems = [], recentItems = [] } = this.lastSummarySnap;
    const seen = new Set();
    const targets = [];
    const pushTarget = (item, slowCooldown) => {
      const addr = item.pane?.terminal;
      if (!addr || seen.has(addr)) return;
      seen.add(addr);
      targets.push({ item, slowCooldown });
    };
    for (const it of pendingItems) pushTarget(it, false);
    for (const it of workingItems) pushTarget(it, false);
    for (const it of [...pinnedItems, ...recentItems]) {
      const cached = this.summaries[it.pane?.terminal];
      if (this.filterMode === "recent" || !cached?.text) pushTarget(it, true);
    }
    const now = Date.now();
    for (const { item, slowCooldown } of targets) {
      if (this.summaryInFlight.size >= SUMMARY_CONCURRENCY) break;
      const addr = item.pane?.terminal;
      if (!addr || this.summaryInFlight.has(addr)) continue;
      if (now < (this.summaryCooldown.get(addr) ?? 0)) continue;
      const cached = this.summaries[addr];
      const sameModel = !cached?.requestedModel || cached.requestedModel === modelId;
      if (item.status === "working") {
        if (cached && sameModel && now - cached.at < SUMMARY_WORKING_COOLDOWN_MS) continue;
      } else if (slowCooldown && !item.isAgent) {
        if (cached && sameModel && cached.text && (this.filterMode !== "recent" || now - cached.at < SUMMARY_PINNED_SHELL_COOLDOWN_MS)) continue;
      } else if (
        cached && sameModel && cached.text && cached.turn === item.turn
        && (cached.status === item.status || (cached.status === "done" && item.status === "idle"))
      ) {
        continue;
      }
      this.summarizeTerminal(item, modelId, cx);
    }
  }

  summarizeTerminal(item, modelId, cx) {
    const addr = item.pane?.terminal;
    if (!addr || this.summaryInFlight.has(addr)) return;
    const { turn, status, title } = item;
    this.summaryInFlight.add(addr);
    cx.spawn(async (cx) => {
      try {
        const readRes = await hc(["read", "--lines", "40", addr]);
        if (readRes.code !== 0) {
          this.summaryCooldown.set(addr, Date.now() + SUMMARY_ERR_COOLDOWN_MS);
          return;
        }
        const cleaned = cleanScreenText(readRes.stdout);
        if (cleaned.length < 8) {
          this.summaryCooldown.set(addr, Date.now() + SUMMARY_WORKING_COOLDOWN_MS);
          return;
        }
        const hash = hashText(cleaned);
        const prev = this.summaries[addr];
        if (prev && prev.hash === hash && prev.text && (!prev.requestedModel || prev.requestedModel === modelId)) {
          this.summaries[addr] = { ...prev, turn, status, at: Date.now(), requestedModel: modelId };
          this.save("card.summaries.v1", this.summaries);
          return;
        }

        const script = `${appHome()}/mods/${MOD}/summarize.py`;
        const pyRes = await exec("python3", [script, String(modelId || ""), String(status || "shell"), String(title || ""), cleaned], { timeout: 15000 });
        if (pyRes.code !== 0) {
          this.summaryCooldown.set(addr, Date.now() + SUMMARY_ERR_COOLDOWN_MS);
          return;
        }
        let summary = "";
        let usedModel = modelId;
        try {
          const parsed = JSON.parse(pyRes.stdout || "");
          if (typeof parsed?.summary === "string") summary = parsed.summary.trim();
          if (typeof parsed?.model === "string" && parsed.model) usedModel = parsed.model;
        } catch {}
        if (!summary) {
          this.summaryCooldown.set(addr, Date.now() + SUMMARY_ERR_COOLDOWN_MS);
          return;
        }
        const now = Date.now();
        this.summaries[addr] = { text: summary, hash, turn, status, at: now, model: usedModel, requestedModel: modelId };
        // Prune stale summaries older than 24h for dead terminals
        const liveSet = new Set(terminals().filter((tm) => tm.state === "live").map((tm) => tm.address));
        for (const [k, v] of Object.entries(this.summaries)) {
          if (!liveSet.has(k) && now - (v?.at ?? 0) > 86400000) delete this.summaries[k];
        }
        this.save("card.summaries.v1", this.summaries);
        setShared("spaces.summaryCount", Object.values(this.summaries).filter((v) => v && typeof v.text === "string" && v.text.trim()).length);
        cx.notify();
      } catch {
        this.summaryCooldown.set(addr, Date.now() + SUMMARY_ERR_COOLDOWN_MS);
      } finally {
        this.summaryInFlight.delete(addr);
        if (window()?.visible) this.refreshSummaries(cx);
      }
    });
  }

  isFolded(m, mine, machine, rebuilt, login) {
    const k = foldKey(m);
    if (this.filterMode !== "all") return this.filterCollapsed.has(`machine:${k}`);
    if (k in this.foldState) return Boolean(this.foldState[k]);
    return Boolean(m) && mine.length === 0 && !rebuilt && !login && machine?.keeps_running_after_logout !== false;
  }

  toggleFold(m, currentlyFolded, cx) {
    const k = foldKey(m);
    if (this.filterMode !== "all") {
      const fk = `machine:${k}`;
      if (currentlyFolded) this.filterCollapsed.delete(fk);
      else this.filterCollapsed.add(fk);
      cx.notify();
      return;
    }
    this.foldState[k] = !currentlyFolded;
    this.save("machines.foldState", this.foldState);
    cx.notify();
  }

  isSpaceOpen(w) {
    if (this.dragging) return false;
    if (this.filterMode !== "all") return !this.filterCollapsed.has(`space:${w.id}`);
    return this.manualExpanded.has(w.id);
  }

  toggleSpaceOpen(w, cx) {
    const open = this.isSpaceOpen(w);
    if (this.filterMode !== "all") {
      const fk = `space:${w.id}`;
      if (open) this.filterCollapsed.add(fk);
      else this.filterCollapsed.delete(fk);
      cx.notify();
      return;
    }
    if (open) {
      this.manualExpanded.delete(w.id);
      this.collapsedActive.add(w.id);
    } else {
      this.manualExpanded.add(w.id);
      this.collapsedActive.delete(w.id);
    }
    this.save("tree.expandedSpaces", [...this.manualExpanded]);
    cx.notify();
  }

  revealTreeTarget(spaceId, machine) {
    this.filterMode = "all";
    this.filterCollapsed.clear();
    this.filterSubsState.clear();
    this.collapsedActive.delete(spaceId);
    this.manualExpanded.add(spaceId);
    this.save("tree.expandedSpaces", [...this.manualExpanded]);
    const mk = foldKey(machine ?? null);
    if (this.foldState[mk]) {
      this.foldState[mk] = false;
      this.save("machines.foldState", this.foldState);
    }
  }

  // O(1) Tab-level locate (O(D) ancestor walk only when peeking/focusing a derived sub)
  locateActive(cx) {
    const foc = focused();
    const allSpaces = spaces();
    const sp = (foc?.space ? allSpaces.find((s) => s.id === foc.space) : null)
      ?? allSpaces.find((s) => s.active);
    if (!sp) return;

    const tabId = foc?.tab ?? sp.tabs?.find((tb) => tb.active)?.id ?? null;
    const tabObj = tabId ? (sp.tabs ?? []).find((tb) => tb.id === tabId) : null;

    // 1. Reset filter so the full tree path is guaranteed visible
    this.filterMode = "all";
    this.filterCollapsed.clear();
    this.filterSubsState.clear();

    // 2. Unfold Machine -> Space -> Settled bucket (if target tab is settled)
    const mk = foldKey(sp.machine ?? null);
    if (this.foldState[mk]) {
      this.foldState[mk] = false;
      this.save("machines.foldState", this.foldState);
    }
    const curScope = relayScope();
    const targetMachine = sp.machine ?? null;
    const targetVisibleInCurScope = (() => {
      if (curScope === null) {
        if (!targetMachine) return true;
        const mInfo = this.machines.find((k) => k.name === targetMachine) ?? this.reconnecting[targetMachine]?.machine;
        return !resolveRelayRoute(targetMachine, mInfo, this.machines);
      }
      if (targetMachine === curScope) return true;
      const scopeMap = resolveScopeNeighborMap(curScope, this.machines, this.localCoreId, relayDiscoveryState(), activePeers());
      return scopeMap.knownPeers.has(targetMachine);
    })();

    if (sp.machine) {
      const mInfo = this.machines.find((k) => k.name === sp.machine) ?? this.reconnecting[sp.machine]?.machine;
      const mRoute = resolveRelayRoute(sp.machine, mInfo, this.machines);
      if (!targetVisibleInCurScope) {
        const targetScope = mRoute ? mRoute.parentName : null;
        if (curScope !== targetScope) setRelayScope(targetScope);
      }
      if (this.machineShelfReason(sp.machine, mInfo, false) !== null) {
        openOverlay({ mod: MOD, kind: "popup", width: 276, height: 320, props: { machineShelf: true } });
      }
    } else if (!targetVisibleInCurScope && curScope !== null) {
      setRelayScope(null);
    }
    this.collapsedActive.delete(sp.id);
    this.manualExpanded.add(sp.id);
    this.save("tree.expandedSpaces", [...this.manualExpanded]);
    if (tabObj?.settled) this.settledOpen.add(sp.id);

    // 3. If focus is currently on a bg sub or kept child sub-window, fan open its parent's L3 deck
    const focusTerm = foc?.terminal ?? foc?.agent ?? null;
    if (focusTerm) {
      const spTabIds = new Set((sp.tabs ?? []).map((tb) => tb.id));
      const spacePaneTerms = new Set(panes().filter((p) => spTabIds.has(p.tab) && p.terminal).map((p) => p.terminal));
      const termByAddr = new Map(terminals().map((tm) => [tm.address, tm]));
      let cur = termByAddr.get(focusTerm)?.parent;
      let topParent = null;
      const seen = new Set([focusTerm]);
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        if (spacePaneTerms.has(cur)) topParent = cur;
        cur = termByAddr.get(cur)?.parent;
      }
      if (topParent) this.setSubsOpen(topParent, true, cx, true);
    }

    // 4. Scroll to active Tab/Pane & flash a brief Tab-level visual pulse
    this.locateFlashTab = tabId;
    this.pendingLocateScroll = true;
    const gen = ++this.locateFlashGen;
    cx.notify();
    if (!checking()) {
      cx.timer.after(650, (cx) => {
        if (this.locateFlashGen === gen) {
          this.locateFlashTab = null;
          cx.notify();
        }
      });
    }
  }

  // Jump from a flat Pending/Working card straight back to its Space tree location + pulse
  locatePaneInTree(spaceId, tabId, paneId, cx) {
    const sp = spaces().find((s) => s.id === spaceId);
    if (!sp) return;
    const tabObj = tabId ? (sp.tabs ?? []).find((tb) => tb.id === tabId) : null;
    this.filterMode = "all";
    this.filterCollapsed.clear();
    this.filterSubsState.clear();
    const mk = foldKey(sp.machine ?? null);
    if (this.foldState[mk]) {
      this.foldState[mk] = false;
      this.save("machines.foldState", this.foldState);
    }
    const curScope = relayScope();
    const targetMachine = sp.machine ?? null;
    const targetVisibleInCurScope = (() => {
      if (curScope === null) {
        if (!targetMachine) return true;
        const mInfo = this.machines.find((k) => k.name === targetMachine) ?? this.reconnecting[targetMachine]?.machine;
        return !resolveRelayRoute(targetMachine, mInfo, this.machines);
      }
      if (targetMachine === curScope) return true;
      const scopeMap = resolveScopeNeighborMap(curScope, this.machines, this.localCoreId, relayDiscoveryState(), activePeers());
      return scopeMap.knownPeers.has(targetMachine);
    })();

    if (sp.machine) {
      const mInfo = this.machines.find((k) => k.name === sp.machine) ?? this.reconnecting[sp.machine]?.machine;
      const mRoute = resolveRelayRoute(sp.machine, mInfo, this.machines);
      if (!targetVisibleInCurScope) {
        const targetScope = mRoute ? mRoute.parentName : null;
        if (curScope !== targetScope) setRelayScope(targetScope);
      }
      if (this.machineShelfReason(sp.machine, mInfo, false) !== null) {
        openOverlay({ mod: MOD, kind: "popup", width: 276, height: 320, props: { machineShelf: true } });
      }
    } else if (!targetVisibleInCurScope && curScope !== null) {
      setRelayScope(null);
    }
    this.collapsedActive.delete(sp.id);
    this.manualExpanded.add(sp.id);
    this.save("tree.expandedSpaces", [...this.manualExpanded]);
    if (tabObj?.settled) this.settledOpen.add(sp.id);
    if (paneId) run("pane.focus", { pane: paneId });
    this.locateFlashTab = tabId;
    this.pendingLocateScroll = true;
    const gen = ++this.locateFlashGen;
    cx.notify();
    if (!checking()) {
      cx.timer.after(650, (cx) => {
        if (this.locateFlashGen === gen) {
          this.locateFlashTab = null;
          cx.notify();
        }
      });
    }
  }

  isSubsOpen(addr, subs, filtering) {
    if (!addr || !subs.length || this.dragging) return false;
    if (filtering) {
      if (this.filterSubsState.has(addr)) return Boolean(this.filterSubsState.get(addr));
      if (this.filterMode === "running") return subs.some((k) => k.status === "blocked" || k.status === "working");
      return false;
    }
    return this.openSubs.has(addr);
  }

  setSubsOpen(addr, wantOpen, cx, animate = true) {
    if (!addr) return;
    const filtering = this.filterMode !== "all";
    if (filtering) {
      this.filterSubsState.set(addr, wantOpen);
    } else if (wantOpen) {
      this.openSubs.add(addr);
    } else {
      this.openSubs.delete(addr);
    }
    if (!animate || checking()) {
      this.subAnim.delete(addr);
      cx.notify();
      return;
    }
    const prev = this.subAnim.get(addr);
    const startP = prev ? prev.progress : (wantOpen ? 0 : 1);
    const gen = (prev?.gen ?? 0) + 1;
    const state = { progress: startP, dir: wantOpen ? 1 : -1, gen };
    this.subAnim.set(addr, state);
    cx.notify();
    const step = (cx) => {
      const cur = this.subAnim.get(addr);
      if (!cur || cur.gen !== gen) return;
      cur.progress = cur.dir > 0 ? Math.min(1, cur.progress + 0.12) : Math.max(0, cur.progress - 0.14);
      if ((cur.dir > 0 && cur.progress >= 1) || (cur.dir < 0 && cur.progress <= 0)) {
        this.subAnim.delete(addr);
        cx.notify();
        return;
      }
      cx.notify();
      cx.timer.after(16, step);
    };
    cx.timer.after(16, step);
  }

  toggleSubs(addr, subs, filtering, cx) {
    const open = this.isSubsOpen(addr, subs, filtering);
    this.setSubsOpen(addr, !open, cx, true);
  }

  openSubMenu(item) {
    openOverlay({
      mod: MOD,
      kind: "popup",
      width: 214,
      height: item.isPane ? 228 : 258,
      props: {
        subMenu: {
          address: item.terminal.address,
          name: item.subName,
          status: item.status,
          isPane: item.isPane,
          pane: item.listedPane?.pane ?? null,
        },
      },
    });
  }

  killSub(addr, isPane, cx) {
    if (!addr || this.killingSub.has(addr)) return;
    if (isPane) {
      run("terminal.kill", { terminal: addr });
      return;
    }
    this.killingSub.add(addr);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await hc(["kill", addr]);
        if (res.code !== 0) {
          notify({ title: "Couldn't kill background shell", body: parseHcError(res), level: "error", timeout: 4500 });
          return;
        }
      } catch {
        notify({ title: "Couldn't kill background shell", body: `Failed to stop ${addr}.`, level: "error", timeout: 4500 });
      } finally {
        this.killingSub.delete(addr);
        cx.notify();
      }
    });
  }

  canSpawnBgSub(space, pane, snap) {
    if (!pane?.terminal) return false;
    const term = snap.termByAddr.get(pane.terminal);
    if (term && term.state !== "live") return false;
    const machine = space.machine ?? null;
    if (!extractBareParent(pane.terminal, machine)) return false;
    if (!machine) return true;
    const slot = machines().find((m) => m.name === machine);
    if (slot?.layout === "unavailable") return false;
    const mInfo = this.machines.find((k) => k.name === machine);
    if (this.rebuilt(mInfo) || Boolean(this.reconnecting[machine])) return false;
    if (mInfo && mInfo.state !== "connected") return false;
    return true;
  }

  spawnBgSub(spaceId, paneId, parentAddr, cx) {
    if (!parentAddr || this.spawningSub.has(parentAddr)) return;
    const liveSpace = spaces().find((s) => s.id === spaceId);
    const livePane = panes().find((p) => p.pane === paneId);
    if (!liveSpace || !livePane || livePane.terminal !== parentAddr) return;
    const liveParent = terminals().find((tm) => tm.address === parentAddr && tm.state === "live");
    if (!liveParent) {
      notify({ title: "Parent terminal unavailable", body: "Cannot start a background shell for an ended terminal.", level: "warning", timeout: 4000 });
      return;
    }

    const machine = liveSpace.machine ?? null;
    const bareParent = extractBareParent(parentAddr, machine);
    if (!bareParent) return;
    if (machine) {
      const slot = machines().find((m) => m.name === machine);
      const mInfo = this.machines.find((k) => k.name === machine);
      if (slot?.layout === "unavailable" || this.rebuilt(mInfo) || Boolean(this.reconnecting[machine]) || (mInfo && mInfo.state !== "connected")) {
        notify({ title: `${machine} is unavailable`, body: "Reconnect the machine before starting a background shell.", level: "warning", timeout: 4000 });
        return;
      }
    }

    const cwd = (livePane.cwd || liveSpace.folder || "").trim();
    const startFocus = focused();
    const shouldAutoPeek = Boolean(startFocus && startFocus.space === spaceId && startFocus.pane === paneId && !startFocus.shown);

    this.spawningSub.add(parentAddr);
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const args = ["run", "--bg", "--json", "--no-notify", "--parent", bareParent];
        if (machine) args.push("--on", machine);
        if (cwd) args.push("--cwd", cwd);

        let res;
        try {
          res = await hc(args);
        } catch {
          notify({
            title: "Couldn't confirm background shell",
            body: "The shell may still have started — check the sub tray before retrying.",
            level: "warning",
            timeout: 5000,
          });
          return;
        }

        if (res.code !== 0) {
          notify({
            title: "Couldn't start background shell",
            body: parseHcError(res),
            level: "error",
            timeout: 5000,
          });
          return;
        }

        let newAddr = null;
        try {
          const data = JSON.parse(res.stdout || "");
          if (typeof data?.address === "string" && data.address.trim()) newAddr = data.address.trim();
        } catch {}

        if (!newAddr) {
          notify({
            title: "Couldn't confirm background shell",
            body: "Unexpected reply from hc — check the sub tray before retrying.",
            level: "warning",
            timeout: 5000,
          });
          return;
        }

        // Fan open the parent's L3 playing-card sub deck cleanly
        const stillLiveParent = terminals().some((tm) => tm.address === parentAddr && tm.state === "live");
        if (stillLiveParent) {
          this.setSubsOpen(parentAddr, true, cx, true);
        }

        // Wait boundedly until Herdr App's live snapshot observes newAddr before issuing terminal.peek
        if (shouldAutoPeek && stillLiveParent) {
          for (let attempt = 0; attempt < 40; attempt++) {
            const curTerms = terminals();
            const childLive = curTerms.some((tm) => tm.address === newAddr && tm.state === "live");
            const parentOk = curTerms.some((tm) => tm.address === parentAddr && tm.state === "live");
            if (!parentOk) break;
            if (childLive) {
              const curFocus = focused();
              if (curFocus && curFocus.space === spaceId && curFocus.pane === paneId && !curFocus.shown) {
                run("terminal.peek", { terminal: newAddr });
              }
              break;
            }
            await waitMs(cx, 50);
          }
        }
      } finally {
        this.spawningSub.delete(parentAddr);
        cx.notify();
      }
    });
  }

  // Serialized pin persistence (migrated from agents.js so rapid clicks never invert state)
  restorePins(all) {
    const stored = localStorage.getItem("agents.pendingPins");
    if (!stored) return;
    let pins;
    try { pins = JSON.parse(stored); } catch { return; }
    if (!Array.isArray(pins) || !pins.length) return;
    const live = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = pins.filter((address) => {
      if (typeof address !== "string" || !address) return false;
      const terminal = live.get(address);
      if (!terminal || terminal.labels?.["herdr.pinned"]) {
        this.restoringPins.delete(address);
        return !terminal;
      }
      if (!this.restoringPins.has(address)) {
        this.restoringPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length !== pins.length) localStorage.setItem("agents.pendingPins", JSON.stringify(pending));
  }

  isTerminalPinned(addr, coreTerm, ag) {
    if (!addr) return false;
    const raw = Boolean(ag?.pinned || coreTerm?.labels?.["herdr.pinned"]);
    const req = this.pendingPins.get(addr);
    if (!req?.visible) return raw;
    if (req.accepted && raw === req.pinned) {
      this.pendingPins.delete(addr);
      return raw;
    }
    return req.pinned;
  }

  toggleTerminalPin(addr, currentlyPinned, cx) {
    if (!addr) return;
    const req = this.pendingPins.get(addr);
    this.writePin(addr, !(req?.visible ? req.pinned : currentlyPinned), cx);
  }

  togglePin(agent, cx) {
    this.toggleTerminalPin(agent.address, agent.pinned, cx);
  }

  writePin(address, pinned, cx) {
    const request = { pinned, accepted: false, visible: true };
    this.pendingPins.set(address, request);
    this.hoveredAgent = null;
    cx.notify();
    cx.timer.after(4000, (cx) => {
      if (this.pendingPins.get(address) !== request) return;
      request.visible = false;
      if (request.accepted) this.pendingPins.delete(address);
      cx.notify();
    });
    if (this.writingPins.has(address)) return;
    this.writingPins.add(address);
    cx.spawn(async (cx) => {
      try {
        for (let next = this.pendingPins.get(address); next; next = this.pendingPins.get(address)) {
          let accepted = false;
          try {
            const result = await hc(["label", address, `herdr.pinned=${next.pinned ? "1" : ""}`]);
            accepted = result.code === 0;
          } catch {}
          if (this.pendingPins.get(address) !== next) continue;
          if (accepted && next.visible) next.accepted = true;
          else this.pendingPins.delete(address);
          cx.notify();
          break;
        }
      } finally {
        this.writingPins.delete(address);
      }
    });
  }

  trackAgents(list, now) {
    let dirty = false;
    for (const a of list) {
      const status = a.status === "done" ? "idle" : a.status;
      const previous = this.changed[a.address];
      if ((previous?.s ?? previous?.status) === status) continue;
      this.changed[a.address] = { s: status, at: a.since ?? now };
      dirty = true;
    }
    if (!dirty) return;
    const addresses = new Set(list.map((a) => a.address));
    for (const [address, entry] of Object.entries(this.changed)) {
      if (!addresses.has(address) && now - entry.at > 30 * 86400000) delete this.changed[address];
    }
    if (this.persist) {
      const liveTerms = new Set(terminals().filter((tm) => tm.state === "live").map((tm) => tm.address));
      const choices = helperChoices();
      const stale = Object.keys(choices).filter((a) => !addresses.has(a) && !liveTerms.has(a) && !(a in this.changed));
      if (stale.length) { for (const a of stale) delete choices[a]; saveHelperChoices(choices); }
      localStorage.setItem("agents.changed", JSON.stringify(this.changed));
    }
  }

  trackRecentCompletions(agentList, topLevelTermAddrs, termByAddr, now) {
    let dirty = false;
    const record = (addr, at, turn) => {
      const existing = this.recentCompleted.find((e) => e.addr === addr);
      if (existing) {
        if (at > existing.at || (turn && turn !== existing.turn)) {
          existing.at = Math.max(existing.at, at);
          if (turn) existing.turn = turn;
          dirty = true;
        }
      } else {
        this.recentCompleted.push({ addr, at, turn: turn ?? 0 });
        dirty = true;
      }
    };

    const liveAgentAddrs = new Set();
    for (const a of agentList) {
      liveAgentAddrs.add(a.address);
      const prev = this.prevAgentStatus.get(a.address);
      const cur = a.status;
      if (topLevelTermAddrs.has(a.address)) {
        const turn = termByAddr.get(a.address)?.turn ?? 0;
        if (cur === "done" && prev !== "done") {
          record(a.address, a.since ?? now, turn);
        } else if (prev === "working" && cur === "idle") {
          record(a.address, now, turn);
        } else if (prev === "done" && cur === "idle") {
          // Clicking a `done` agent merely views it: preserve its existing slot so `近期完成` never jumps on click
          if (!this.recentCompleted.some((e) => e.addr === a.address)) {
            record(a.address, a.since ?? now, turn);
          }
        }
      }
      this.prevAgentStatus.set(a.address, cur);
    }
    for (const addr of [...this.prevAgentStatus.keys()]) {
      if (!liveAgentAddrs.has(addr)) this.prevAgentStatus.delete(addr);
    }

    if (topLevelTermAddrs.size > 0) {
      const before = this.recentCompleted.length;
      this.recentCompleted = this.recentCompleted.filter((e) => topLevelTermAddrs.has(e.addr));
      if (this.recentCompleted.length !== before) dirty = true;
    }
    if (dirty) {
      this.recentCompleted.sort((a, b) => b.at - a.at);
      if (this.recentCompleted.length > RECENT_STORE_MAX) {
        this.recentCompleted = this.recentCompleted.slice(0, RECENT_STORE_MAX);
      }
      this.save("recent.completed.v1", this.recentCompleted);
    }
  }

  agentAge(a, now) {
    const at = a.since ?? this.changed[a.address]?.at ?? now;
    return age(now - at);
  }

  resolveVisuals(allMachines) {
    const profs = profiles();
    const out = {};
    const used = new Set();
    for (const m of allMachines) {
      const t = profs[foldKey(m)]?.tone;
      if (t) used.add(t);
    }
    for (const m of allMachines) {
      const key = foldKey(m);
      const machine = m ? (this.machines.find((k) => k.name === m) ?? this.reconnecting[m]?.machine) : null;
      const route = m ? resolveRelayRoute(m, machine, this.machines) : null;
      const prof = profs[key] ?? {};
      const kind = DEVICE_KIND_IDS.has(prof.kind) ? prof.kind : inferKind(m, machine, route);
      let color = prof.tone;
      if (!color) {
        const pref = preferredTone(kind);
        color = !used.has(pref) ? pref : (DEVICE_TONE_ORDER.find((c) => !used.has(c)) ?? pref);
        used.add(color);
      }
      out[key] = { kind, tone: color, pinned: Boolean(prof.pinned) };
    }
    return out;
  }

  checkNew(cx) {
    this.syncScope(cx);
    const now = Date.now();
    const sp = spaces(), ms = machines();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const due = this.due(now, sp, panes(), ms);
    if (due.size) this.refreshGit(due, cx);
    if (sp.some((s) => !this.shown.has(s.id)) || this.orderingDue(now, ms)) cx.notify();
  }

  due(now, sp, ps, ms) {
    const { spaceByTab, locations } = spaceLocations(sp, ps);
    const at = Object.fromEntries(sp.map((s, i) => [s.id, locations[i].key]));
    const placeByKey = new Map();
    for (const loc of locations) if (loc.cwd) placeByKey.set(loc.key, loc.machine);
    const keys = new Set(placeByKey.keys());
    for (const k of Object.keys(this.git)) if (!keys.has(k)) {
      delete this.git[k];
      delete this.checked[k];
      this.unsure.delete(k);
    }
    const repos = new Set(Object.values(this.git).filter(Boolean).map((g) => g.repo));
    for (const [repo, pending] of this.watching) if (!repos.has(JSON.stringify([null, repo]))) {
      this.watching.delete(repo);
      pending.cancel();
    }
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const busy = {};
    for (const p of ps) {
      const space = spaceByTab.get(p.tab);
      if (!p.terminal || !space) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[space], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    const returned = new Set();
    for (const m of ms) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) returned.add(m.name);
      this.ready[m.name] = ready;
    }
    const active = window()?.active;
    for (const [key, machine] of placeByKey) {
      if (returned.has(machine)) due.add(key);
      if (active && (this.git[key] || this.unsure.has(key)) && this.foldState[foldKey(machine)] !== true
        && now - (this.checked[key] ?? 0) > FALLBACK) due.add(key);
    }
    return due;
  }

  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    cx.spawn(async (cx) => {
      try {
        const known = await coreMachines();
        if (known) {
          const firstLoad = !this.machinesLoaded;
          const now = Date.now();
          const knownNames = new Set(known.map((m) => m.name));
          for (const name of [...this.offlineSince.keys()]) {
            if (!knownNames.has(name)) {
              this.offlineSince.delete(name);
              this.initialOffline.delete(name);
            }
          }
          let scheduleDebounce = false;
          for (const machine of known) {
            if (machine.state === "connected") {
              this.offlineSince.delete(machine.name);
              this.initialOffline.delete(machine.name);
            } else if (!this.offlineSince.has(machine.name)) {
              this.offlineSince.set(machine.name, now);
              if (firstLoad) this.initialOffline.add(machine.name);
              else scheduleDebounce = true;
            }
          }
          if (scheduleDebounce && !checking()) {
            cx.timer.after(OFFLINE_DEBOUNCE_MS + 120, (cx) => cx.notify());
          }
          this.machines = known;
          this.machinesLoaded = true;
          let repaired = false;
          for (const machine of known) {
            if (machine.state !== "connected" || !Object.hasOwn(this.reconnecting, machine.name)) continue;
            if (this.reconnecting[machine.name].busy) continue;
            delete this.reconnecting[machine.name];
            repaired = true;
          }
          if (repaired) this.save("machines.reconnecting", this.reconnecting);
          this.refreshLatencies(cx);
          const scope = relayScope();
          if (scope) {
            const targets = allScopeTargets(known, spaces()).all;
            if (!targets.includes(scope)) setRelayScope(null);
          }
          if (relayAutoDiscover()) this.ensureAllDirectDiscovery(cx, false);
          if (scope && this.machines.some((m) => m.name === scope && m.state === "connected")) {
            this.ensureScopeDiscovery(scope, cx, false, true);
          }
        }
      } catch {}
      cx.notify();
    });
  }

  // Called reactively on timer so scope switches, disconnects, and manual rescan triggers take effect promptly
  syncScope(cx) {
    if (checking() || !this.persist) return;
    const tok = Number(shared("relay.refresh") ?? 0);
    if (tok !== this.lastRelayRefreshToken) {
      this.lastRelayRefreshToken = tok;
      this.refreshMachines(cx);
    }
    const rescanTok = Number(shared("relay.rescan") ?? 0);
    if (rescanTok !== this.lastRelayRescanToken) {
      this.lastRelayRescanToken = rescanTok;
      this.ensureAllDirectDiscovery(cx, true);
      const cur = relayScope();
      if (cur) this.ensureScopeDiscovery(cur, cx, true, true);
    }
    const scope = relayScope();
    if (scope !== this.lastSeenScope) {
      this.lastSeenScope = scope;
      if (scope) this.ensureScopeDiscovery(scope, cx, false, true);
    }
  }

  // Default auto-discover across ALL connected direct jump hosts (explicit force rescan still updates inventory)
  ensureAllDirectDiscovery(cx, force = false) {
    if (checking() || !this.persist) return;
    if (!force && !relayAutoDiscover()) return;
    const directParents = this.machines.filter((m) => (
      m?.name && !m.temporary && !m.via && m.state === "connected" && !isBridgedMachine(m.name, m, this.machines)
    ));
    for (const parent of directParents) {
      this.ensureScopeDiscovery(parent.name, cx, force, false);
    }
  }

  ensureScopeDiscovery(scope, cx, force = false, userSelected = false) {
    if (!scope || checking() || !this.persist) return;
    if (!force && !userSelected && !relayAutoDiscover()) return;
    const parent = this.machines.find((m) => m.name === scope) ?? null;
    if (!parent || parent.state !== "connected") return;
    const isDirect = !parent.via && !isBridgedMachine(scope, parent, this.machines);
    if (!isDirect && !userSelected && !force) return;
    if (this.discoveryInFlight.has(scope)) return;
    const prev = relayDiscoveryState()[scope] ?? null;
    if (!force && prev?.status === "ok" && Array.isArray(prev.neighbors) && Date.now() - (prev.at ?? 0) < DISCOVERY_TTL_MS) {
      if (isDirect && relayAutoDiscover()) this.autoBridgeScope(parent, prev.items ?? [], cx, false);
      return;
    }

    this.discoveryInFlight.add(scope);
    if (!prev || force) {
      setParentDiscoveryState(scope, {
        status: "loading",
        error: null,
        items: prev?.items ?? [],
        neighbors: prev?.neighbors ?? [],
        at: prev?.at ?? 0,
      });
      cx.notify();
    }

    cx.spawn(async (cx) => {
      try {
        if (!this.localCoreId) this.localCoreId = await readLocalCoreId();
        const allLocal = (await readAllLocalMachines()) ?? this.machines;
        const result = await probeParentDownstream(parent, this.localCoreId, allLocal, { allowViaReadOnly: !isDirect });
        setParentDiscoveryState(scope, { ...result, at: Date.now() });
        cx.notify();
        if (isDirect && result.status === "ok" && result.items.length > 0 && relayAutoDiscover()) {
          this.autoBridgeScope(parent, result.items, cx, force);
        }
      } catch (e) {
        setParentDiscoveryState(scope, {
          status: "error",
          error: String(e?.message ?? e ?? "探测失败"),
          items: prev?.items ?? [],
          neighbors: prev?.neighbors ?? [],
          at: Date.now(),
        });
        cx.notify();
      } finally {
        this.discoveryInFlight.delete(scope);
      }
    });
  }

  autoBridgeScope(parentMachine, items, cx, force = false) {
    const scope = parentMachine?.name;
    if (!scope || !Array.isArray(items) || !items.length || !relayAutoDiscover()) return;
    if (this.autoBridgeInFlight.has(scope)) return;
    const dismissed = dismissedRelayIds();
    const now = Date.now();
    const queue = items.filter((item) => {
      if (!item || item.eligibility !== "connectable" || item.localName) return false;
      if (!force && dismissed[item.id]) return false;
      const failKey = `${scope}:${item.id}`;
      const cool = this.bridgeFailCooldown.get(failKey);
      if (!force && cool && now - cool.at < AUTO_CONNECT_FAIL_COOLDOWN_MS) return false;
      return true;
    });
    if (!queue.length) return;

    this.autoBridgeInFlight.add(scope);
    cx.spawn(async (cx) => {
      try {
        for (let i = 0; i < queue.length; i++) {
          const item = queue[i];
          const failKey = `${scope}:${item.id}`;
          // Re-check latest local machines before each sequential registration
          const allLocal = (await readAllLocalMachines()) ?? this.machines;
          if (allLocal.some((m) => m.id && m.id === item.id)) continue;

          this.connectingRelayIds.add(item.id);
          this.bridgeFailCooldown.delete(failKey);
          cx.notify();
          try {
            const res = await registerRelayMachine(parentMachine, item, allLocal);
            if (res.ok) {
              const cur = relayDiscoveryState()[scope];
              if (cur?.items) {
                setParentDiscoveryState(scope, {
                  items: cur.items.map((x) => (x.id === item.id ? { ...x, localName: res.localName, eligibility: "registered" } : x)),
                });
              }
              this.refreshMachines(cx);
            } else {
              this.bridgeFailCooldown.set(failKey, { at: Date.now(), error: res.error || "连接失败" });
            }
          } catch (e) {
            this.bridgeFailCooldown.set(failKey, { at: Date.now(), error: String(e?.message ?? e ?? "连接失败") });
          } finally {
            this.connectingRelayIds.delete(item.id);
            cx.notify();
          }
          if (i < queue.length - 1) await waitMs(cx, 250);
        }
      } finally {
        this.autoBridgeInFlight.delete(scope);
      }
    });
  }

  retryRelayItem(parentName, item, cx) {
    if (!parentName || !item || this.connectingRelayIds.has(item.id)) return;
    const parentMachine = this.machines.find((m) => m.name === parentName) ?? null;
    if (!parentMachine || parentMachine.state !== "connected") return;
    setRelayIdDismissed(item.id, false);
    this.bridgeFailCooldown.delete(`${parentName}:${item.id}`);
    this.connectingRelayIds.add(item.id);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const allLocal = (await readAllLocalMachines()) ?? this.machines;
        const res = await registerRelayMachine(parentMachine, item, allLocal);
        if (res.ok) {
          const cur = relayDiscoveryState()[parentName];
          if (cur?.items) {
            setParentDiscoveryState(parentName, {
              items: cur.items.map((x) => (x.id === item.id ? { ...x, localName: res.localName, eligibility: "registered" } : x)),
            });
          }
          this.refreshMachines(cx);
        } else {
          this.bridgeFailCooldown.set(`${parentName}:${item.id}`, { at: Date.now(), error: res.error || "连接失败" });
        }
      } catch (e) {
        this.bridgeFailCooldown.set(`${parentName}:${item.id}`, { at: Date.now(), error: String(e?.message ?? e ?? "连接失败") });
      } finally {
        this.connectingRelayIds.delete(item.id);
        cx.notify();
      }
    });
  }

  // Returns null (stay in primary) | "manual" | "offline"
  machineShelfReason(m, machine, hasActive) {
    if (!m) return null; // Local machine is never shelved
    const prof = profiles()[foldKey(m)] ?? {};
    if (prof.archived) return "manual";
    if (!this.machinesLoaded) return null;
    if (this.reconnecting[m]) return null;
    if (prof.pinned) return null; // Explicit pin overrides auto-shelving offline machines
    if (hasActive) return null; // Never yank the floor from under the currently focused space
    if (!machine || machine.state === "connected") return null;
    const since = this.offlineSince.get(m);
    if (since && !this.initialOffline.has(m) && Date.now() - since < OFFLINE_DEBOUNCE_MS) return null;
    return "offline";
  }

  syncShelfMeta(shelvedEntries) {
    if (!this.persist || checking()) return;
    const count = shelvedEntries.length;
    const offline = shelvedEntries.filter((e) => e.reason === "offline").length;
    const manual = shelvedEntries.filter((e) => e.reason === "manual").length;
    const attn = shelvedEntries.filter((e) => e.needsAttn).length;
    const prev = shared("machines.shelfMeta");
    if (prev?.count !== count || prev?.offline !== offline || prev?.manual !== manual || prev?.attn !== attn) {
      setShared("machines.shelfMeta", { count, offline, manual, attn });
    }
  }

  archiveMachine(name, archived, cx) {
    if (!name) return;
    setMachineArchived(name, archived);
    cx.notify();
  }

  onWindowMouseMove(e, cx) {
    const drag = this.machineDrag;
    if (!drag) return;
    if (e.pressed_button !== "left") {
      this.machineDrag = null;
      cx.notify();
      return;
    }
    if (!drag.active) {
      const dx = (e.position?.x ?? 0) - drag.startX;
      const dy = (e.position?.y ?? 0) - drag.startY;
      if (Math.hypot(dx, dy) >= 7) {
        drag.active = true;
        cx.notify();
      }
    }
  }

  setDragHit(hit, cx) {
    const drag = this.machineDrag;
    if (!drag || !drag.active) return;
    const next = Boolean(hit);
    if (drag.overDock !== next) {
      drag.overDock = next;
      cx.notify();
    }
  }

  onWindowMouseUp(cx) {
    const drag = this.machineDrag;
    if (!drag) return;
    this.machineDrag = null;
    if (!drag.active) {
      drag.onTap?.(cx);
      return;
    }
    if (drag.overDock) {
      this.archiveMachine(drag.name, true, cx);
      return;
    }
    cx.notify();
  }

  dragDockBar(t) {
    const drag = this.machineDrag;
    if (!drag?.active) return null;
    const over = Boolean(drag.overDock);
    const label = over ? `松手收纳「${drag.name}」` : `拖到此处收纳「${drag.name}」`;

    return h_flex()
      .id("machine-drop-shelf")
      .flex_none()
      .mx(6)
      .mt(4)
      .mb(5)
      .h(34)
      .px(10)
      .gap(7)
      .rounded(8)
      .border_1()
      .items_center()
      .justify_center()
      .when(over, (el) => el.bg(t.accent + "22").border_color(t.accent).text_color(t.foreground).font_medium())
      .when(!over, (el) => el.bg(t.surface).border_color(t.input).text_color(t.muted))
      .on_window_mouse_move((e, cx) => {
        if (!this.machineDrag?.active) return;
        const lp = e.local_position;
        const b = e.bounds;
        const hit = Boolean(lp && b && lp.x >= -4 && lp.x <= b.width + 4 && lp.y >= -8 && lp.y <= b.height + 28);
        this.setDragHit(hit, cx);
      })
      .child(svg(C("archive")).size(13).flex_none().text_color(over ? t.accent : t.muted))
      .child(div().min_w(0).truncate().text_size(11.5).child(label));
  }

  recordLatency(key, ms, reset = false) {
    const prev = reset ? null : this.latency.get(key);
    const samples = [...(prev?.samples ?? []), ms].slice(-LATENCY_WINDOW);
    const avg = averageLatency(samples);
    this.latency.set(key, { ms: calibrateLatency(avg), avg, samples, misses: 0, at: Date.now() });
  }

  recordLatencyMiss(key, cx) {
    const last = this.latency.get(key);
    if (!last || ++last.misses < 2) return;
    this.latency.delete(key);
    cx.notify();
  }

  refreshLatencies(cx, periodic = false) {
    const connected = this.machines.filter((m) => m.state === "connected");
    const keyOf = (m) => latencyKey(m, resolveRelayRoute(m.name, m, this.machines));
    const keys = new Set(connected.map(keyOf));
    for (const key of this.latency.keys()) {
      if (!keys.has(key)) this.latency.delete(key);
    }
    const now = Date.now();
    for (const machine of connected) {
      const key = keyOf(machine);
      if (this.latencyInFlight.has(key)) continue;
      const existing = this.latency.get(key);
      if (!periodic && existing) continue;
      if (periodic && existing && now - (existing.at ?? 0) < LATENCY_POLL_MS - 1000) continue;
      this.latencyInFlight.add(key);
      cx.spawn(async (cx) => {
        let pending = null;
        const stillConnected = () => this.machines.some((m) => m.state === "connected" && keyOf(m) === key);
        try {
          const prev = this.latency.get(key);
          const avg = prev?.samples?.length ? averageLatency(prev.samples) : null;
          const first = await measureCoreRpc(machine.name, cx);
          pending = first.pending;
          if (!stillConnected()) return;
          if (first.ms === null) {
            this.recordLatencyMiss(key, cx);
            return;
          }
          if (avg === null) {
            this.recordLatency(key, first.ms);
            cx.notify();
            const second = await measureCoreRpc(machine.name, cx);
            pending = second.pending;
            if (!stillConnected() || second.ms === null) return;
            const outlier = Math.abs(second.ms - first.ms) > LATENCY_DEV_THRESHOLD_MS;
            this.recordLatency(key, second.ms, outlier);
            cx.notify();
            return;
          }
          if (Math.abs(first.ms - avg) > LATENCY_DEV_THRESHOLD_MS) {
            const second = await measureCoreRpc(machine.name, cx);
            pending = second.pending;
            if (!stillConnected()) return;
            if (second.ms === null) {
              this.recordLatencyMiss(key, cx);
              return;
            }
            const regimeShift = Math.abs(second.ms - avg) > LATENCY_DEV_THRESHOLD_MS;
            this.recordLatency(key, second.ms, regimeShift);
            cx.notify();
            return;
          }
          this.recordLatency(key, first.ms);
          cx.notify();
        } finally {
          if (pending) await pending.catch(() => {});
          this.latencyInFlight.delete(key);
        }
      });
    }
  }

  // Instant 1-click live Core RPC re-ping triggered directly from a machine's latency badge
  probeMachineNow(machine, cx) {
    if (!machine || machine.state !== "connected") return;
    const keyOf = (m) => latencyKey(m, resolveRelayRoute(m.name, m, this.machines));
    const key = keyOf(machine);
    if (this.latencyInFlight.has(key)) return;
    this.latencyInFlight.add(key);
    cx.notify();
    cx.spawn(async (cx) => {
      let pending = null;
      const stillConnected = () => this.machines.some((m) => m.state === "connected" && keyOf(m) === key);
      try {
        const res = await measureCoreRpc(machine.name, cx);
        pending = res.pending;
        if (!stillConnected()) return;
        if (res.ms === null) {
          this.recordLatencyMiss(key, cx);
          return;
        }
        const prev = this.latency.get(key);
        const avg = prev?.samples?.length ? averageLatency(prev.samples) : null;
        const outlier = avg !== null && Math.abs(res.ms - avg) > LATENCY_DEV_THRESHOLD_MS;
        this.recordLatency(key, res.ms, outlier);
      } finally {
        if (pending) await pending.catch(() => {});
        this.latencyInFlight.delete(key);
        cx.notify();
      }
    });
  }

  rebuilt(machine) {
    return machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
  }

  reconnect(machine, cx) {
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    const state = this.reconnecting[name] ??= { machine, removed: false };
    state.busy = true;
    state.error = null;
    this.save("machines.reconnecting", this.reconnecting);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const route = resolveRelayRoute(name, machine, this.machines);
        if (route?.managed) {
          const res = await safeReconnectRelayMachine(machine, route);
          if (!res.ok) throw new Error(res.error || "Couldn't reconnect relay.");
          this.foldState[foldKey(name)] = false;
          this.save("machines.foldState", this.foldState);
          delete this.reconnecting[name];
        } else {
          const ask = async (args) => {
            const r = await hc([...args, "--json"]);
            if (r.code !== 0) {
              let error;
              try { error = JSON.parse(r.stdout || r.stderr).error?.message; } catch {}
              throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
            }
          };
          if (!state.removed) {
            await ask(["machine", "rm", name]);
            state.removed = true;
            this.save("machines.reconnecting", this.reconnecting);
          }
          const args = ["machine", "add"];
          if (machine.via) args.push("--via", machine.target);
          else args.push(machine.target);
          args.push("--name", name);
          if (machine.session) args.push("--session", machine.session);
          if (machine.temporary) args.push("--temp");
          await ask(args);
          this.foldState[foldKey(name)] = false;
          this.save("machines.foldState", this.foldState);
          delete this.reconnecting[name];
        }
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      this.save("machines.reconnecting", this.reconnecting);
      this.refreshMachines(cx);
      cx.notify();
    });
  }

  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(AT_ONCE, keys.length) }, async () => {
          while (next < keys.length) await this.check(keys[next++], cx);
        }));
      }
      this.refreshing = false;
      cx.notify();
    });
  }

  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      const [r, common] = await both(
        exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on }),
        exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }),
      );
      if (r.code !== 0 || common.code !== 0) {
        if (!/not a git repository/i.test(r.code !== 0 ? r.stderr : common.stderr)) {
          this.unsure.add(key);
          this.git[key] ??= null;
        } else this.git[key] = null;
        return;
      }
      const top = r.stdout.replace(/\n$/, ""), repo = common.stdout.replace(/\n$/, "");
      const [branch, counts] = await both(
        exec("git", ["symbolic-ref", "-q", "HEAD"], { cwd, on }),
        exec("git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { cwd, on }),
      );
      const name = repoName(repo);
      const [ahead, behind] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [0, 0];
      const info = { name, branch: branch.code === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, "") : "(detached)", ahead, behind, repo: JSON.stringify([on, repo]), linked: repo !== `${top}/.git` };
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
    } catch {
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    const pending = watchFolder(repo);
    this.watching.set(repo, pending);
    cx.spawn(async (cx) => {
      let current = pending;
      try {
        for (;;) {
          await current;
          if (this.watching.get(repo) !== current) return;
          const mine = JSON.stringify([null, repo]);
          const keys = Object.keys(this.git).filter((k) => this.git[k]?.repo === mine);
          if (!keys.length) break;
          this.refreshGit(keys, cx);
          current = watchFolder(repo);
          this.watching.set(repo, current);
        }
      } catch {}
      if (this.watching.get(repo) === current) this.watching.delete(repo);
    });
  }

  menu(w) {
    openOverlay({ mod: MOD, kind: "popup", width: 216, height: 260, props: { menu: "space", space: w.id } });
  }

  tabMenu(tab, space) {
    openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: tab.id, space: space.id } } });
  }

  paneMenu(p) {
    openOverlay({ mod: "menu", kind: "popup", width: 220, props: { tab: "pane", target: { pane: p.pane, terminal: p.terminal } } });
  }

  openMachineMenu(m, machine, visual, route = null) {
    openOverlay({
      mod: MOD,
      kind: "popup",
      width: 236,
      height: m ? (route?.managed ? 448 : (!machine?.via ? 426 : 392)) : 360,
      props: {
        machineMenu: {
          name: m,
          host: machine?.host ?? null,
          target: machine?.target ?? null,
          via: Boolean(machine?.via),
          route: route ?? null,
          defaultKind: visual.kind,
          defaultTone: visual.tone,
        },
      },
    });
  }

  orderingDue(now, ms) {
    return this.ordering && now - this.ordering.at >= 1000
      && this.ordering.machines.every((name) => ms.some((m) => m.name === name && m.layout === "ready"));
  }

  ordered(sp, ms, ps) {
    const { locations } = spaceLocations(sp, ps);
    const now = Date.now();
    const list = sp.map((w, i) => {
      const key = locations[i].key;
      if (!this.shown.has(w.id) && (key in this.git || now - (this.born[w.id] ??= now) > 1500))
        this.shown.add(w.id);
      return { w, i, g: this.git[key] ?? null };
    });
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => r.g?.linked && mains.has(r.g.repo);
    const worktrees = new Map();
    for (const r of list) {
      if (!nested(r)) continue;
      if (!worktrees.has(r.g.repo)) worktrees.set(r.g.repo, []);
      worktrees.get(r.g.repo).push({ ...r, tree: true });
    }
    const out = [];
    const placed = new Set();
    for (const r of list) {
      if (nested(r)) continue;
      out.push({ ...r, tree: false });
      if (!r.g || r.g.linked || placed.has(r.g.repo)) continue;
      placed.add(r.g.repo);
      for (const k of worktrees.get(r.g.repo) ?? []) out.push(k);
    }
    const order = sp.map((w) => w.id);
    const target = out.map((r) => r.w.id);
    const key = JSON.stringify([order, target, ms]);
    if (order.every((id, i) => id === target[i])) {
      this.ordering = null;
    } else if (this.ordering?.key !== key || this.orderingDue(now, ms)) {
      const moved = new Set();
      this.ordering = { key, at: Date.now(), machines: [] };
      for (let i = 0; i < out.length; i++) {
        const from = order.indexOf(out[i].w.id);
        if (from === i) continue;
        run("space.move", { id: out[i].w.id, index: i + 1 });
        moved.add(out[i].w.machine ?? null);
        order.splice(i, 0, order.splice(from, 1)[0]);
      }
      this.ordering.machines = [...moved];
    }
    return out.filter((r) => this.shown.has(r.w.id));
  }

  // O(N) snapshot built once per render: indexes panes, agents, parent-chain helpers,
  // publishes priority agent navigation order, and derives Attention + Patrol collections.
  snapshot(sp) {
    const ps = panes();
    const allTerms = terminals();
    const foc = focused();
    const now = Date.now();
    if (this.persist) this.restorePins(allTerms);

    const activeSpace = sp.find((s) => s.active)?.id ?? null;
    if (activeSpace !== this.lastActiveSpace) {
      this.lastActiveSpace = activeSpace;
      this.collapsedActive.clear();
      // Explicit tree memory: only open the newly focused Space; never auto-collapse previously open Spaces above!
      if (activeSpace && !this.manualExpanded.has(activeSpace)) {
        this.manualExpanded.add(activeSpace);
        this.save("tree.expandedSpaces", [...this.manualExpanded]);
      }
    } else if (activeSpace && this.manualExpanded.size === 0 && !this.collapsedActive.has(activeSpace)) {
      this.manualExpanded.add(activeSpace);
      this.save("tree.expandedSpaces", [...this.manualExpanded]);
    }

    const agentList = agents().map((agent) => {
      const req = this.pendingPins.get(agent.address);
      if (!req?.visible) return agent;
      if (req.accepted && agent.pinned === req.pinned) {
        this.pendingPins.delete(agent.address);
        return agent;
      }
      return { ...agent, pinned: req.pinned };
    });
    this.trackAgents(agentList, now);

    const spaceById = new Map(sp.map((s) => [s.id, s]));
    const tabById = new Map();
    const spaceByTab = new Map();
    for (const s of sp) {
      for (const tab of s.tabs ?? []) {
        tabById.set(tab.id, tab);
        spaceByTab.set(tab.id, s);
      }
    }

    const panesByTab = new Map();
    const paneByTerm = new Map();
    const termByAddr = new Map(allTerms.map((term) => [term.address, term]));
    for (const p of ps) {
      if (!panesByTab.has(p.tab)) panesByTab.set(p.tab, []);
      panesByTab.get(p.tab).push(p);
      if (p.terminal) paneByTerm.set(p.terminal, p);
    }

    const agentByPane = new Map();
    const agentByAddr = new Map();
    const listedStatus = new Map();
    for (const a of agentList) {
      agentByPane.set(a.pane, a);
      agentByAddr.set(a.address, a);
      listedStatus.set(a.address, a.status);
    }

    // Parent-child helper family tree (catches panless sub-agents whose status doesn't bubble in SpaceInfo)
    const families = new Map();
    for (const term of allTerms) {
      if (!term.parent || term.state !== "live") continue;
      if (!families.has(term.parent)) families.set(term.parent, []);
      families.get(term.parent).push(term);
    }

    const descendantsCache = new Map();
    const descendantsOf = (addr, seen = new Set()) => {
      if (descendantsCache.has(addr)) return descendantsCache.get(addr);
      if (seen.has(addr)) return [];
      seen.add(addr);
      const out = [];
      for (const kid of families.get(addr) ?? []) {
        const st = helperStatus(kid, listedStatus);
        out.push({ terminal: kid, status: st });
        for (const sub of descendantsOf(kid.address, seen)) out.push(sub);
      }
      descendantsCache.set(addr, out);
      return out;
    };

    const helpersByAddr = new Map();
    const nestedAddrs = new Set();
    for (const a of agentList) {
      const kids = descendantsOf(a.address);
      helpersByAddr.set(a.address, kids);
      for (const k of kids) nestedAddrs.add(k.terminal.address);
    }

    // Respect explicit `done` resolutions from Central Dispatch Chat (`@reply` or manual `✓`)
    const rawChatAck = shared("chat.ack");
    const chatAck = rawChatAck && typeof rawChatAck === "object" && !Array.isArray(rawChatAck) ? rawChatAck : {};
    const resolveDoneAck = (addr, status) => {
      if (status !== "done" || !addr) return status;
      const ackTurn = chatAck[addr];
      if (typeof ackTurn !== "number") return status;
      const turn = termByAddr.get(addr)?.turn ?? 0;
      return ackTurn >= turn ? "idle" : status;
    };

    const effectiveAgentStatus = (a) => {
      const kids = helpersByAddr.get(a.address) ?? [];
      return maxStatus(resolveDoneAck(a.address, a.status), ...kids.map((k) => (k.status === "done" ? "idle" : k.status)));
    };

    // Priority order for agent.next / agent.prev / agent.select (decoupled from tree visual order)
    const navOrder = agentList
      .filter((a) => a.pinned || !nestedAddrs.has(a.address))
      .map((a) => ({ agent: a, state: effectiveAgentStatus(a) }))
      .sort((a, b) => (b.agent.pinned - a.agent.pinned)
        || (urgency(b.state) - urgency(a.state))
        || ((this.changed[b.agent.address]?.at ?? 0) - (this.changed[a.agent.address]?.at ?? 0))
        || (b.agent.seq - a.agent.seq));
    setAgentOrder(navOrder.map(({ agent }) => agent.address));

    // Bottom-up status maps (including sub-agent bubbling & explicit Chat `done` acks)
    const tabStatusMap = new Map();
    const spaceStatusMap = new Map();
    for (const s of sp) {
      const sTabs = s.tabs ?? [];
      let sBest = sTabs.length ? null : s.status;
      for (const tab of sTabs) {
        const tPanes = panesByTab.get(tab.id) ?? [];
        let tBest = tPanes.length ? null : tab.status;
        for (const p of tPanes) {
          tBest = maxStatus(tBest, resolveDoneAck(p.terminal, p.status));
          const ag = agentByPane.get(p.pane);
          if (ag) tBest = maxStatus(tBest, effectiveAgentStatus(ag));
          else if (p.terminal) {
            for (const k of descendantsOf(p.terminal)) {
              tBest = maxStatus(tBest, k.status === "done" ? "idle" : k.status);
            }
          }
        }
        tabStatusMap.set(tab.id, tBest);
        sBest = maxStatus(sBest, tBest);
      }
      spaceStatusMap.set(s.id, sBest);
    }

    // Attention strip items (hard interrupts only: blocked agents + blocked panless sub-agents;
    // user-pinned panes now live cleanly at the top of `近期` with full 3-line cards)
    const attention = [];
    const seenAttn = new Set();
    const pushAttn = (item) => {
      if (seenAttn.has(item.address)) return;
      seenAttn.add(item.address);
      attention.push(item);
    };
    const labelForAgent = (a) => {
      const tab = tabById.get(a.tab);
      const tabPanes = panesByTab.get(a.tab) ?? [];
      const p = tabPanes.find((x) => x.pane === a.pane);
      return tabPanes.length > 1 && p ? paneTitle(p) : (tab ? tabTitle(tab, p ?? leadPane(tabPanes)) : (a.title || a.program?.name || a.address));
    };

    for (const { agent: a } of navOrder) {
      const spObj = spaceById.get(a.space);
      if (a.status === "blocked") {
        pushAttn({
          kind: "agent",
          address: a.address,
          pane: a.pane,
          space: a.space,
          machine: spObj?.machine ?? null,
          spaceName: a.space_name,
          title: labelForAgent(a),
          program: a.program,
          status: a.status,
          pinned: a.pinned,
          focused: a.focused,
          ageText: this.agentAge(a, now),
          agent: a,
          sortKey: 30 * 1e13 + (this.changed[a.address]?.at ?? 0),
        });
      }
      // Surface blocked panless sub-agents even if their parent isn't blocked!
      for (const kid of helpersByAddr.get(a.address) ?? []) {
        if (kid.status !== "blocked") continue;
        const kt = kid.terminal;
        const hasPane = paneByTerm.get(kt.address);
        pushAttn({
          kind: "helper",
          address: kt.address,
          pane: hasPane?.pane ?? null,
          space: a.space,
          machine: spObj?.machine ?? null,
          spaceName: a.space_name,
          title: kt.name || kt.template || kt.program?.name || kt.address,
          program: kt.program,
          status: "blocked",
          pinned: false,
          focused: foc?.agent === kt.address || foc?.terminal === kt.address,
          ageText: "",
          agent: null,
          sortKey: 29 * 1e13,
        });
      }
    }
    attention.sort((a, b) => b.sortKey - a.sortKey);

    // Flat Pane-level (non-sub) Action Queues: `pendingItems` (blocked/error + unread done) and `workingItems` (working)
    const spacePaneTermsBySpace = new Map();
    for (const p of ps) {
      const sObj = spaceByTab.get(p.tab);
      if (!sObj || !p.terminal) continue;
      if (!spacePaneTermsBySpace.has(sObj.id)) spacePaneTermsBySpace.set(sObj.id, new Set());
      spacePaneTermsBySpace.get(sObj.id).add(p.terminal);
    }
    const childPaneIdsGlobal = new Set();
    for (const p of ps) {
      const sObj = spaceByTab.get(p.tab);
      if (!sObj || !p.terminal) continue;
      const peerSet = spacePaneTermsBySpace.get(sObj.id);
      let cur = termByAddr.get(p.terminal)?.parent;
      const seen = new Set([p.terminal]);
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        if (peerSet?.has(cur)) {
          childPaneIdsGlobal.add(p.pane);
          break;
        }
        cur = termByAddr.get(cur)?.parent;
      }
    }

    const topLevelTermAddrs = new Set();
    for (const p of ps) {
      if (!childPaneIdsGlobal.has(p.pane) && p.terminal) topLevelTermAddrs.add(p.terminal);
    }
    this.trackRecentCompletions(agentList, topLevelTermAddrs, termByAddr, now);
    const recentOrder = new Map(this.recentCompleted.map((e, idx) => [e.addr, { at: e.at, idx }]));

    const pendingItems = [];
    const workingItems = [];
    const pinnedItems = [];
    const recentCandidates = [];
    for (const p of ps) {
      if (childPaneIdsGlobal.has(p.pane)) continue;
      const tab = tabById.get(p.tab);
      const spObj = spaceByTab.get(p.tab);
      if (!tab || !spObj) continue;

      const ag = agentByPane.get(p.pane);
      const coreTerm = p.terminal ? termByAddr.get(p.terminal) : null;
      const isAgent = Boolean(ag || p.program?.agent);
      const pinned = this.isTerminalPinned(p.terminal, coreTerm, ag);
      const subs = p.terminal ? descendantsOf(p.terminal) : [];
      const tabTopCount = (panesByTab.get(tab.id) ?? []).filter((x) => !childPaneIdsGlobal.has(x.pane)).length;
      const inSplit = tabTopCount > 1;
      const title = inSplit ? (p.name || coreTerm?.name || paneTitle(p)) : tabTitle(tab, p);
      const ownStatus = resolveDoneAck(p.terminal, ag ? ag.status : (p.status ?? null));
      const isError = coreTerm?.report?.state === "error" || coreTerm?.status === "error";
      const blockKind = coreTerm?.report?.kind ?? (isError ? "error" : null);
      const progress = typeof coreTerm?.report?.progress === "number" ? coreTerm.report.progress : null;
      const blockedSubs = subs.filter((k) => k.status === "blocked");
      const workingSubs = subs.filter((k) => k.status === "working");
      const isFocused = Boolean(spObj.active && tab.active && (p.focused || foc?.pane === p.pane));

      const formatSubHint = (list) => {
        if (!list.length) return null;
        const first = list[0];
        const kt = first.terminal;
        const lp = paneByTerm.get(kt.address);
        const name = lp?.name || kt.name || kt.template || kt.program?.name || kt.address;
        return {
          address: kt.address,
          pane: lp?.pane ?? null,
          label: list.length > 1 ? `${name} +${list.length - 1}` : name,
          status: first.status,
        };
      };

      const sinceMs = (ag?.since ?? (p.terminal ? this.changed[p.terminal]?.at : null) ?? coreTerm?.status_ms ?? null);
      const elapsedMs = sinceMs ? Math.max(0, now - sinceMs) : 0;
      const ageText = sinceMs ? age(elapsedMs) : "";
      const turn = coreTerm?.turn ?? 0;
      const reportMsg = cleanReportMsg(coreTerm?.report?.msg, title);

      // Pending inbox: blocked / error / unread done / blocked sub
      if (ownStatus === "blocked" || isError || ownStatus === "done" || blockedSubs.length > 0) {
        const isBlocked = ownStatus === "blocked" || isError || blockedSubs.length > 0;
        const leadSub = formatSubHint(blockedSubs);
        pendingItems.push({
          id: `inbox-pending-${p.pane}`,
          pane: p,
          tab,
          space: spObj,
          inSplit,
          title,
          program: p.program,
          isAgent,
          pinned,
          status: isBlocked ? "blocked" : "done",
          blockKind: isBlocked ? (blockKind || (blockedSubs.length > 0 && ownStatus !== "blocked" ? "sub blocked" : null)) : null,
          progress: null,
          ageText,
          turn,
          reportMsg,
          longRunning: false,
          isFocused,
          leadSub,
          sortKey: (isBlocked ? 2 : 1) * 1e14 + (sinceMs ?? 0) + (ag?.seq ?? 0),
        });
      }

      // Working monitor: own working or active working sub
      if (ownStatus === "working" || workingSubs.length > 0) {
        const ownWorking = ownStatus === "working";
        const leadSub = formatSubHint(workingSubs);
        workingItems.push({
          id: `inbox-working-${p.pane}`,
          pane: p,
          tab,
          space: spObj,
          inSplit,
          title,
          program: p.program,
          isAgent,
          pinned,
          status: "working",
          blockKind: null,
          progress,
          ageText,
          turn,
          reportMsg,
          longRunning: elapsedMs >= 15 * 60000,
          isFocused,
          leadSub,
          sortKey: (ownWorking ? 2 : 1) * 1e14 + (sinceMs ?? 0) + (ag?.seq ?? 0),
        });
      }

      // Live card status for Pinned & Recent (null for plain idle shells)
      const isBlockedAny = ownStatus === "blocked" || isError || blockedSubs.length > 0;
      const liveStatus = isBlockedAny
        ? "blocked"
        : (ownStatus === "done"
          ? "done"
          : ((ownStatus === "working" || workingSubs.length > 0)
            ? "working"
            : (isAgent ? "idle" : null)));
      const liveLeadSub = isBlockedAny ? formatSubHint(blockedSubs) : formatSubHint(workingSubs);

      // Pinned top-level terminal panes (Agent OR regular shell — scope B)
      if (pinned && p.terminal) {
        pinnedItems.push({
          id: `inbox-pinned-${p.pane}`,
          pane: p,
          tab,
          space: spObj,
          inSplit,
          title,
          program: p.program,
          isAgent,
          pinned: true,
          status: liveStatus,
          blockKind: isBlockedAny ? (blockKind || (blockedSubs.length > 0 && ownStatus !== "blocked" ? "sub blocked" : null)) : null,
          progress: liveStatus === "working" ? progress : null,
          ageText: liveStatus && liveStatus !== "idle" ? ageText : "",
          turn,
          reportMsg,
          longRunning: liveStatus === "working" && elapsedMs >= 15 * 60000,
          isFocused,
          leadSub: liveLeadSub,
          sortKey: urgency(liveStatus) * 1e14 + (sinceMs ?? 0) + (ag?.seq ?? 0),
        });
      } else if (p.terminal && recentOrder.has(p.terminal)) {
        const rec = recentOrder.get(p.terminal);
        const completedAge = age(Math.max(0, now - rec.at));
        recentCandidates.push({
          id: `inbox-recent-${p.pane}`,
          pane: p,
          tab,
          space: spObj,
          inSplit,
          title,
          program: p.program,
          isAgent,
          pinned: false,
          status: liveStatus,
          blockKind: isBlockedAny ? (blockKind || (blockedSubs.length > 0 && ownStatus !== "blocked" ? "sub blocked" : null)) : null,
          progress: liveStatus === "working" ? progress : null,
          ageText: liveStatus === "working" ? ageText : completedAge,
          turn,
          reportMsg,
          longRunning: liveStatus === "working" && elapsedMs >= 15 * 60000,
          isFocused,
          leadSub: liveLeadSub,
          sortKey: rec.at,
        });
      }
    }
    pendingItems.sort((a, b) => b.sortKey - a.sortKey);
    workingItems.sort((a, b) => b.sortKey - a.sortKey);
    // Keep pinnedItems in stable Space/Tab/Pane order so clicking a `done` pinned card never re-sorts & jumps!
    recentCandidates.sort((a, b) => b.sortKey - a.sortKey);
    const recentItems = recentCandidates.slice(0, RECENT_CAP);
    this.lastSummarySnap = { pendingItems, workingItems, pinnedItems, recentItems };

    const pendingBlocked = pendingItems.filter((x) => x.status === "blocked").length;

    // Rail mini agents: blocked / pinned / done / working (compact top rail strip)
    const railAgents = navOrder
      .filter(({ agent: a, state }) => a.pinned || (state && state !== "idle"))
      .slice(0, 6);

    return {
      ps, foc, now, spaceById, tabById, spaceByTab,
      panesByTab, paneByTerm, termByAddr, agentByPane, agentByAddr,
      helpersByAddr, descendantsOf, effectiveAgentStatus, resolveDoneAck,
      tabStatusMap, spaceStatusMap,
      attention, pendingItems, workingItems, pinnedItems, recentItems, railAgents,
      counts: {
        pending: pendingItems.length,
        pendingBlocked,
        working: workingItems.length,
        pinned: pinnedItems.length,
        recent: recentItems.length,
        total: agentList.length,
      },
      focusKey: `${foc?.space ?? activeSpace ?? ""}|${foc?.tab ?? ""}|${foc?.pane ?? ""}`,
    };
  }

  renderDispatchCard(t, item, colors, dark, out, { hidePinBadge = false, showDivider = false, prevHighlighted = false } = {}) {
    const fgBase = typeof t?.foreground === "string" && t.foreground.length >= 7 ? t.foreground.slice(0, 7) : "#ffffff";
    const monoFont = settings()?.font_family ?? "JetBrains Mono";
    const isBlocked = item.status === "blocked";
    const isHero = Boolean(item.isFocused);
    const hovered = this.hoveredInboxCard === item.id;
    const pic = appIcon(item.program, 14, t)
      ?? svg(C(item.pane.terminal === null ? "file-text" : "terminal")).size(13.5).flex_none().text_color(isHero ? t.foreground : t.muted);
    const locParts = [
      item.space.machine ?? (window()?.platform === "macos" ? "This Mac" : "local"),
      item.space.name,
      item.inSplit && item.tab.named ? item.tab.name : null,
    ].filter(Boolean);
    const locText = locParts.join(" · ");
    const cardMachine = item.space.machine ? this.machines.find((k) => k.name === item.space.machine) : null;
    const cardRoute = item.space.machine ? resolveRelayRoute(item.space.machine, cardMachine, this.machines) : null;
    const metricText = item.progress !== null ? `${item.progress}%` : item.ageText;
    const cachedSummary = item.pane.terminal ? this.summaries[item.pane.terminal]?.text : "";
    const summaryText = cachedSummary || item.reportMsg || "";
    const hasSummary = Boolean(summaryText);
    const canPin = Boolean(item.pane.terminal);

    // Full-width hairline aligned flush with highlight edges; dissolves (opacity 0) adjacent to selected/hovered items
    if (showDivider) {
      const hideLine = prevHighlighted || isHero || hovered;
      out.push(div().w_full().my(1).h(1).flex_none().bg(t.border).opacity(hideLine ? 0 : (dark ? 0.45 : 0.65)));
    }

    const card = v_flex()
      .id(item.id)
      .relative()
      .w_full()
      // Constant-height box model: identical my(2) + border_1() + padding in BOTH focused and resting states -> 0px shift!
      .my(2)
      .pl(isBlocked ? 13 : 11)
      .pr(11)
      .py(hasSummary ? 9.5 : 8.5)
      .gap(hasSummary ? 3.5 : 2.5)
      .rounded(isHero ? 12 : 11)
      .border_1()
      .flex_none()
      .cursor_pointer()
      .tooltip([item.title, summaryText, locText, cardRoute ? `↳ ${cardRoute.parentName}` : null, item.blockKind].filter(Boolean).join(" · "))
      // Only the focused item paints an elevated surface & border; resting items keep a transparent 1px border
      .when(isHero, (el) => el
        .bg(dark ? t.raised : t.background)
        .border_color(dark ? fgBase + "18" : t.border)
        .shadow_xs())
      .when(!isHero, (el) => el
        .border_color("#00000000")
        .hover((s) => s.bg(t.hover)))
      .on_hover((over, cx) => {
        if (over) this.hoveredInboxCard = item.id;
        else if (this.hoveredInboxCard === item.id) this.hoveredInboxCard = null;
        cx.notify();
      })
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.markUserClick();
        // Focus the Pane while staying inside Pending/Working/Recent for smooth Inbox Zero & review flow
        run("pane.focus", { pane: item.pane.pane });
      })
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        if (item.inSplit) this.paneMenu(item.pane);
        else this.tabMenu(item.tab, item.space);
      })
      .when(isBlocked, (el) => el.child(
        div().absolute().left(3.5).top(11).bottom(11).w(2).rounded_full().bg(t.blocked),
      ))
      // Line 1: Bare icon + Crisp title + Hover (Pin + Locate) / Rest (Mono duration) + Status
      .child(h_flex().h(20).gap(8).items_center()
        .child(h_flex().w(16).flex_none().items_center().justify_center()
          .opacity(isHero ? 1 : 0.78).child(pic))
        .child(div().flex_1().min_w(0).truncate().text_size(13)
          .when(isHero, (d) => d.font_semibold().text_color(t.foreground))
          .when(!isHero, (d) => d.font_medium().text_color(dark ? fgBase + "E0" : t.foreground))
          .child(item.title))
        .when(hovered && canPin, (el) => el.child(
          div().id(`pin-card-${item.pane.pane}`).flex_none().size(18).rounded_full()
            .flex().items_center().justify_center()
            .text_color(item.pinned ? t.accent : t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip(item.pinned ? "取消钉选" : "钉选到近期顶部")
            .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
            .on_click((_ev, cx) => {
              cx.stop_propagation();
              this.hoveredInboxCard = null;
              this.toggleTerminalPin(item.pane.terminal, item.pinned, cx);
            })
            .child(svg(C(item.pinned ? "pin-off" : "pin")).size(11.5)),
        ))
        .when(hovered, (el) => el.child(
          div().id(`locate-card-${item.pane.pane}`).flex_none().size(18).rounded_full()
            .flex().items_center().justify_center().text_color(t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip("在树中定位")
            .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
            .on_click((_ev, cx) => {
              cx.stop_propagation();
              this.hoveredInboxCard = null;
              this.locatePaneInTree(item.space.id, item.tab.id, item.pane.pane, cx);
            })
            .child(svg(I("crosshair")).size(11.5)),
        ))
        .when(!hovered && item.pinned && !hidePinBadge, (el) => el.child(
          svg(C("pin")).size(10.5).flex_none().text_color(t.accent).opacity(0.75),
        ))
        .when(!hovered && Boolean(metricText), (el) => el.child(
          div().flex_none().font_family(monoFont).text_size(11)
            .when(item.longRunning, (d) => d.font_medium())
            .text_color(item.longRunning ? t.working : t.dim)
            .child(metricText),
        ))
        .when(Boolean(item.status), (el) => el.child(mark(t, item.status, true))))
      // Line 2 (optional): Clean 1-line summary aligned cleanly under title text
      .when(hasSummary, (el) => el.child(
        div().pl(24).pr(2).min_w(0).truncate().text_size(11.5).line_height("16px")
          .text_color(isBlocked ? t.blocked : t.muted)
          .child(summaryText),
      ))
      // Line 3: Pure monospace location breadcrumb aligned under title & summary (zero noisy color squares)
      .child(h_flex().pl(24).gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().font_family(monoFont).text_size(10.5).text_color(t.dim).child(locText))
        .when(Boolean(item.blockKind) && !item.leadSub, (el) => el.child(
          div().flex_none().font_family(monoFont).text_size(10).text_color(t.blocked).opacity(0.9)
            .child(item.blockKind),
        ))
        .when(Boolean(item.leadSub), (el) => el.child(
          h_flex().id(`card-sub-${item.pane.pane}`).flex_none().h(16).px(4.5).gap(2.5).rounded(4).items_center().cursor_pointer()
            .bg(item.leadSub.status === "blocked" ? t.blocked.slice(0, 7) + "1A" : fgBase + "0A")
            .font_family(monoFont)
            .text_size(9.5)
            .text_color(item.leadSub.status === "blocked" ? t.blocked : t.muted)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip(`Sub: ${item.leadSub.label} · Click to quick-peek`)
            .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
            .on_click((_ev, cx) => {
              cx.stop_propagation();
              if (item.leadSub.pane) run("pane.focus", { pane: item.leadSub.pane });
              else run("terminal.peek", { terminal: item.leadSub.address });
            })
            .child(div().max_w(68).truncate().child(`↳ ${item.leadSub.label}`))
            .child(svg(I("arrow-up-right")).size(7.5)),
        )));

    if (isHero) this.activeAt = out.length;
    out.push(card);
    return isHero || hovered;
  }

  // Flat 1-level Pane-granularity Linear/Raycast rows for `待处理` (Pending), `执行中` (Working), and `近期` (Pinned + Recent 5)
  inboxRows(t, snap, colors) {
    const dark = luminance(t?.chrome) < 0.2;
    this.activeAt = -1;

    const sectionHeader = (text, count, rightMark = null) => h_flex()
      .h(22).px(8).mb(2).gap(5).flex_none().items_center().justify_between()
      .child(h_flex().gap(4).items_center().text_size(11).font_medium().text_color(t.dim)
        .child(text)
        .child(div().opacity(0.6).child("·"))
        .child(div().opacity(0.85).child(String(count))))
      .when(Boolean(rightMark), (el) => el.child(rightMark));

    const pushList = (items, opts, out) => {
      let prevHighlighted = false;
      for (let i = 0; i < items.length; i++) {
        prevHighlighted = this.renderDispatchCard(t, items[i], colors, dark, out, {
          ...opts,
          showDivider: i > 0,
          prevHighlighted,
        });
      }
    };

    if (this.filterMode === "recent") {
      const { pinnedItems, recentItems } = snap;
      if (!pinnedItems.length && !recentItems.length) {
        return [
          v_flex().px(12).py(24).gap(6).items_center().justify_center()
            .child(div().text_size(12).text_color(t.dim).child("暂无钉选或近期完成的窗口"))
            .child(div().text_size(10.5).text_color(t.dim).opacity(0.8).child("悬停任意项点钉选图标即可常驻顶部"))
            .child(div().id("sheet-filter-reset").mt(4).px(9).py(4).rounded(6).cursor_pointer()
              .bg(t.hover).text_size(11).text_color(t.muted).hover((s) => s.bg(t.selected).text_color(t.foreground))
              .on_click((_e, cx) => this.setFilterMode("all", cx))
              .child("查看全部")),
        ];
      }
      const out = [];
      if (pinnedItems.length > 0) {
        out.push(sectionHeader("已钉选", pinnedItems.length, svg(C("pin")).size(10.5).text_color(t.accent).opacity(0.75)));
        pushList(pinnedItems, { hidePinBadge: true }, out);
      }
      if (pinnedItems.length > 0 && recentItems.length > 0) {
        out.push(div().h(1).w_full().mt(5).mb(7).flex_none().bg(t.border));
      }
      if (recentItems.length > 0) {
        out.push(sectionHeader("近期完成", recentItems.length));
        pushList(recentItems, {}, out);
      }
      return out;
    }

    const isPending = this.filterMode === "pending";
    const items = isPending ? snap.pendingItems : snap.workingItems;
    if (!items.length) {
      const msg = isPending ? "全部已处理 ✓" : "当前没有执行中的任务";
      return [
        v_flex().px(10).py(24).gap(8).items_center().justify_center()
          .child(div().text_size(12).text_color(t.dim).child(msg))
          .child(div().id("sheet-filter-reset").px(9).py(4).rounded(6).cursor_pointer()
            .bg(t.hover).text_size(11).text_color(t.muted).hover((s) => s.bg(t.selected).text_color(t.foreground))
            .on_click((_e, cx) => this.setFilterMode("all", cx))
            .child("查看全部")),
      ];
    }

    const out = [];
    const dotTone = isPending
      ? (snap.counts.pendingBlocked > 0 ? t.blocked : t.done)
      : t.working;
    out.push(sectionHeader(
      isPending ? "待处理" : "执行中",
      items.length,
      div().size(5.5).rounded_full().bg(dotTone),
    ));
    pushList(items, {}, out);
    return out;
  }

  // Adaptive Attention / Pinned strip (0..3 rows + "+N more", no section header, 1px hairline below)
  attentionStrip(t, snap) {
    const items = snap.attention;
    if (!items.length) return null;
    const expanded = this.attentionExpanded;
    const shown = expanded ? items : items.slice(0, ATTENTION_CAP);
    const overflow = items.length - shown.length;

    const renderItem = (item) => {
      const hovered = this.hoveredAgent === `attn:${item.address}`;
      const isBlocked = item.status === "blocked";
      const pic = appIcon(item.program, 13, t);
      return h_flex()
        .id(`attn-${item.address}`)
        .relative()
        .h(25)
        .pl(isBlocked ? 8 : 6)
        .pr(6)
        .gap(6)
        .rounded(6)
        .flex_none()
        .items_center()
        .cursor_pointer()
        .when(item.focused, (el) => el.bg(t.selected))
        .when(!item.focused, (el) => el.hover((s) => s.bg(t.hover)))
        .tooltip([item.spaceName, item.title, item.machine].filter(Boolean).join(" · "))
        .on_hover((over, cx) => {
          const key = `attn:${item.address}`;
          if (over) this.hoveredAgent = key;
          else if (this.hoveredAgent === key) this.hoveredAgent = null;
          cx.notify();
        })
        .on_click((_e, cx) => {
          this.revealTreeTarget(item.space, item.machine);
          if (item.pane) run("pane.focus", { pane: item.pane });
          else run("terminal.peek", { terminal: item.address });
          cx.notify();
        })
        .when(isBlocked, (el) => el.child(div().absolute().left(2).top(5).bottom(5).w(2).rounded_full().bg(t.blocked)))
        .when(Boolean(pic), (el) => el.child(div().flex_none().opacity(item.focused ? 1 : 0.85).child(pic)))
        .child(h_flex().flex_1().min_w(0).items_center().gap(4)
          .child(div().min_w(0).truncate().text_size(11.5).font_medium().text_color(t.foreground).child(item.spaceName))
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(`· ${item.title}`)))
        .when(hovered && Boolean(item.agent), (el) => el.child(
          div().id(`attn-pin-${item.address}`).p(2).rounded(4).flex_none().text_color(t.dim).cursor_pointer()
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip(item.pinned ? "Unpin" : "Pin to top")
            .on_click((_e, cx) => { cx.stop_propagation(); this.togglePin(item.agent, cx); })
            .child(svg(C(item.pinned ? "pin-off" : "pin")).size(11.5)),
        ))
        .when(!hovered && Boolean(item.ageText), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(item.ageText)))
        .when(!hovered && item.pinned && !item.ageText && item.status === "idle", (el) => el.child(svg(C("pin")).size(10.5).flex_none().text_color(t.dim)))
        .child(mark(t, item.status, true));
    };

    return v_flex()
      .flex_none()
      .px(6)
      .pb(5)
      .mb(4)
      .gap(1)
      .border_b(1)
      .border_color(t.border)
      .children(shown.map(renderItem))
      .when(overflow > 0 || (expanded && items.length > ATTENTION_CAP), (el) => el.child(
        h_flex().id("attn-overflow").h(20).px(6).rounded(5).items_center().justify_between().cursor_pointer()
          .text_size(10.5).text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.muted))
          .on_click((_e, cx) => { this.attentionExpanded = !this.attentionExpanded; cx.notify(); })
          .child(overflow > 0 ? `+${overflow} more` : "Show less"),
      ));
  }

  deviceBadge(kind, hex, pipColor, pipRing, active, t, size = 28) {
    const dark = luminance(t?.chrome) < 0.2;
    const iconSize = size >= 28 ? 14 : size >= 24 ? 12 : 10.5;
    const pipSize = size >= 28 ? 8 : size >= 24 ? 7 : 6;
    const bgFill = active ? hex + (dark ? "22" : "18") : t.hover;
    const iconColor = active ? hex : t.muted;
    return div()
      .relative()
      .flex_none()
      .size(size)
      .rounded_full()
      .bg(bgFill)
      .flex()
      .items_center()
      .justify_center()
      .child(svg(I(kind)).size(iconSize).text_color(iconColor))
      .when(Boolean(pipColor), (el) => el.child(
        div().absolute().right(-1).bottom(-1).size(pipSize).rounded_full().border(size >= 28 ? 2 : 1.5).border_color(pipRing).bg(pipColor),
      ));
  }

  railAgentStrip(t, snap) {
    if (!snap.railAgents.length) return null;
    return v_flex()
      .flex_none()
      .items_center()
      .pb(5)
      .mb(4)
      .gap(2)
      .border_b(1)
      .border_color(t.border)
      .children(snap.railAgents.map(({ agent: a, state }, i) => h_flex()
        .id(`rail-agent-${a.address}`)
        .w(36)
        .h(24)
        .px(2)
        .gap(3)
        .rounded(6)
        .flex_none()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .when(a.focused, (el) => el.bg(t.selected))
        .when(!a.focused, (el) => el.hover((s) => s.bg(t.hover)))
        .tooltip(`${a.space_name} · ${a.tab_name}`)
        .on_click(() => run("pane.focus", { pane: a.pane }))
        .child(appIcon(a.program, 14, t) ?? div().text_size(11).text_color(a.focused ? t.foreground : t.muted).child(String(i + 1)))
        .child(mark(t, state, true))));
  }

  paneMatchesFilter(p, snap) {
    if (this.filterMode === "all") return true;
    const ag = snap.agentByPane.get(p.pane);
    if (this.filterMode === "agents") {
      return Boolean(ag || p.program?.agent || (p.terminal && snap.descendantsOf(p.terminal).length > 0));
    }
    const st = ag ? snap.effectiveAgentStatus(ag) : snap.resolveDoneAck(p.terminal, p.status);
    if (st && st !== "idle") return true;
    if (p.terminal) {
      for (const k of snap.descendantsOf(p.terminal)) {
        if (k.status && k.status !== "idle" && k.status !== "done") return true;
      }
    }
    return false;
  }

  tabMatchesFilter(tab, snap) {
    if (this.filterMode === "all") return true;
    if (this.filterMode === "running") {
      const st = snap.tabStatusMap.get(tab.id);
      if (st && st !== "idle") return true;
    }
    const tabPanes = snap.panesByTab.get(tab.id) ?? [];
    return tabPanes.some((p) => this.paneMatchesFilter(p, snap));
  }

  spaceMatchesFilter(space, snap) {
    if (this.filterMode === "all") return true;
    if (this.filterMode === "running") {
      const st = snap.spaceStatusMap.get(space.id);
      if (st && st !== "idle") return true;
    }
    return (space.tabs ?? []).some((tb) => this.tabMatchesFilter(tb, snap));
  }

  // Interactive clickable vertical guide rail: 11px hit slot centered at leftPx
  // state: "active" | "hoverPath" | "idle"
  guideSlot(slotId, ownerKey, ownerName, leftPx, state, trimBottom, t, onFold) {
    const hovered = this.hoveredGuideOwner === ownerKey;
    const dark = luminance(t?.chrome) < 0.2;
    const idleColor = t.foreground + (dark ? "15" : "18");
    const hoverPathColor = t.foreground + (dark ? "3C" : "36");
    const activeColor = t.accent + (dark ? "8C" : "78");
    const lineColor = hovered ? t.accent : state === "active" ? activeColor : state === "hoverPath" ? hoverPathColor : idleColor;
    const lineW = hovered ? 2 : state === "idle" ? 1 : 1.5;
    const lineLeft = hovered ? 4.5 : 5;
    return div()
      .id(slotId)
      .absolute()
      .top(0)
      .bottom(trimBottom ? 3 : 0)
      .left(leftPx - 5)
      .w(11)
      .cursor_pointer()
      .tooltip(`Fold ${ownerName}`)
      .on_hover((over, cx) => {
        if (over) this.hoveredGuideOwner = ownerKey;
        else if (this.hoveredGuideOwner === ownerKey) this.hoveredGuideOwner = null;
        cx.notify();
      })
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        if (this.pressed !== null) return;
        cx.stop_propagation();
        this.hoveredGuideOwner = null;
        onFold(cx);
      })
      .child(div().absolute().top(0).bottom(0).left(lineLeft).w(lineW).bg(lineColor));
  }

  // Classify a Space's Tabs & Panes into clean L2 peer groups (sibling splits stay flat at L2;
  // kept sub-windows whose ancestor terminal lives in this Space move to that ancestor's L3 Sub tray).
  spaceWorkLayout(space, snap, filtering) {
    const allTabs = space.tabs ?? [];
    const activeTabs = allTabs.filter((tb) => !tb.settled);
    const settledTabs = allTabs.filter((tb) => tb.settled);
    const settledShown = this.settledOpen.has(space.id);
    const visibleTabs = filtering
      ? allTabs.filter((tb) => this.tabMatchesFilter(tb, snap))
      : (settledShown ? [...activeTabs, ...settledTabs] : activeTabs);

    const spacePaneTerms = new Set();
    for (const tb of visibleTabs) {
      for (const p of snap.panesByTab.get(tb.id) ?? []) {
        if (p.terminal) spacePaneTerms.add(p.terminal);
      }
    }

    const childPaneIds = new Set();
    for (const tb of visibleTabs) {
      for (const p of snap.panesByTab.get(tb.id) ?? []) {
        if (!p.terminal) continue;
        let cur = snap.termByAddr.get(p.terminal)?.parent;
        const seen = new Set([p.terminal]);
        while (cur && !seen.has(cur)) {
          seen.add(cur);
          if (spacePaneTerms.has(cur)) {
            childPaneIds.add(p.pane);
            break;
          }
          cur = snap.termByAddr.get(cur)?.parent;
        }
      }
    }

    const groups = [];
    let l2Count = 0;
    for (const tb of visibleTabs) {
      const rawPanes = snap.panesByTab.get(tb.id) ?? [];
      if (!rawPanes.length) {
        groups.push({ tab: tb, panes: [], empty: true });
        l2Count++;
        continue;
      }
      let topPanes = rawPanes.filter((p) => !childPaneIds.has(p.pane));
      if (filtering) {
        const matched = topPanes.filter((p) => this.paneMatchesFilter(p, snap));
        if (matched.length) topPanes = matched;
      }
      if (!topPanes.length) continue;
      groups.push({ tab: tb, panes: topPanes, empty: false });
      l2Count += topPanes.length;
    }

    return { activeTabs, settledTabs, settledShown, groups, l2Count };
  }

  // Render L3 Sub layer as a playing-card deck tray (fans horizontally on open, stacks back on fold)
  subTileRows(t, snap, space, parentKey, parentLabel, subs, fan, isLastL2InSpace, inSplit, splitActive, isLastInSplit, nested, width, onFoldSubs, out) {
    const dark = luminance(t?.chrome) < 0.2;
    const l1Rail = nested ? 21 : 13;
    const splitBarLeft = nested ? 28 : 20;
    const l2Rail = nested ? (inSplit ? 38 : 33) : (inSplit ? 30 : 25);
    const trayMl = nested ? (inSplit ? 45 : 40) : (inSplit ? 37 : 32);
    const splitBarColor = splitActive ? t.accent + (dark ? "7A" : "6A") : t.foreground + (dark ? "24" : "20");

    const TILE_W = 34;
    const TILE_H = 28;
    const TILE_GAP = 5;
    const ROW_H = 35;
    const availW = Math.max(120, width - 12 - trayMl);
    const perRow = Math.max(3, Math.floor((availW + TILE_GAP) / (TILE_W + TILE_GAP)));
    const settled = fan >= 0.98;
    const cardAlpha = Math.min(1, 0.18 + fan * 0.82);

    const tiles = subs.map((k) => {
      const kt = k.terminal;
      const listedPane = snap.paneByTerm.get(kt.address);
      const isPane = Boolean(listedPane);
      const subFocused = Boolean(
        (listedPane && (listedPane.focused || snap.foc?.pane === listedPane.pane))
        || snap.foc?.agent === kt.address
        || (!listedPane && snap.foc?.terminal === kt.address),
      );
      const subName = listedPane?.name || kt.name || kt.template || kt.program?.name || kt.address;
      const st = k.status;
      return {
        id: `sub-${parentKey}-${kt.address}`,
        terminal: kt,
        listedPane,
        isPane,
        subFocused,
        subName,
        status: st,
      };
    });

    const chunks = [];
    for (let i = 0; i < tiles.length; i += perRow) chunks.push(tiles.slice(i, i + perRow));
    const activeChunkIdx = chunks.findIndex((ch) => ch.some((x) => x.subFocused));
    const isHoveredParent = this.hoveredPathItem === parentKey;

    for (let ci = 0; ci < chunks.length; ci++) {
      const chunk = chunks[ci];
      const isLastChunk = ci === chunks.length - 1;
      const l2State = (activeChunkIdx !== -1 && ci <= activeChunkIdx)
        ? "active"
        : isHoveredParent ? "hoverPath" : "idle";
      const deckW = Math.max(TILE_W, chunk.length * TILE_W + Math.max(0, chunk.length - 1) * TILE_GAP);

      const row = h_flex()
        .relative()
        .w_full()
        .h(ROW_H)
        .flex_none()
        .items_center()
        .child(this.guideSlot(
          `g-l1-${space.id}-sub-${parentKey}-${ci}`,
          `space:${space.id}`,
          space.name,
          l1Rail,
          "idle",
          isLastL2InSpace && isLastChunk,
          t,
          (cx) => this.toggleSpaceOpen(space, cx),
        ))
        .when(inSplit, (el) => el.child(
          div().absolute().top(0).bottom(isLastInSplit && isLastChunk ? 3 : 0).left(splitBarLeft).w(2).bg(splitBarColor),
        ))
        .child(this.guideSlot(
          `g-l2-sub-${parentKey}-${ci}`,
          `subs:${parentKey}`,
          parentLabel,
          l2Rail,
          l2State,
          isLastChunk,
          t,
          onFoldSubs,
        ))
        .child(div()
          .relative()
          .ml(trayMl)
          .w(deckW)
          .h(ROW_H)
          .flex_none()
          .children(chunk.map((item, ti) => {
            const tileHovered = settled && this.hoveredSubTile === item.id;
            const killId = `kill-${item.id}`;
            const killHovered = tileHovered && this.hoveredKillBtn === killId;
            const killing = this.killingSub.has(item.terminal.address);
            const isBlocked = item.status === "blocked";
            const isWorking = item.status === "working";
            const isDone = item.status === "done";
            const pic = appIcon(item.terminal.program, 13, t)
              ?? svg(C("terminal")).size(12.5).flex_none().text_color(item.subFocused ? t.foreground : t.muted);

            const closedX = ti * 5;
            const openX = ti * (TILE_W + TILE_GAP);
            const curX = Math.round(closedX + (openX - closedX) * fan);
            const curY = Math.round(3.5 - (1 - fan) * 4);

            const bgIdle = isBlocked
              ? t.blocked + "18"
              : item.isPane
                ? (dark ? t.foreground + "0D" : t.background)
                : (dark ? t.foreground + "07" : t.background + "B8");
            const borderIdle = isBlocked
              ? t.blocked + "88"
              : isWorking
                ? t.working + "48"
                : item.isPane
                  ? t.foreground + "22"
                  : t.foreground + "14";
            const bgHover = isBlocked
              ? t.blocked + "26"
              : (dark ? t.foreground + "14" : t.background);
            const borderHover = isBlocked
              ? t.blocked
              : t.foreground + "2E";

            const pipColor = isBlocked ? t.blocked : isWorking ? t.working : isDone ? t.done : null;
            const tip = [
              item.subName,
              item.isPane ? "Sub-window" : "Background",
              item.status && item.status !== "idle" ? item.status : null,
              item.isPane ? "Click to focus · Right-click menu" : "Click to quick-peek · Right-click menu",
            ].filter(Boolean).join(" · ");

            return div()
              .id(item.id)
              .absolute()
              .left(curX)
              .top(curY)
              .w(TILE_W)
              .h(TILE_H)
              .rounded(7)
              .border_1()
              .opacity(killing ? 0.45 : cardAlpha)
              .cursor_pointer()
              .tooltip(tip)
              .when(item.subFocused, (el) => el.bg(t.selected).border_color(t.accent + "99"))
              .when(!item.subFocused, (el) => el.bg(bgIdle).border_color(borderIdle).hover((s) => s.bg(bgHover).border_color(borderHover)))
              .on_hover((over, cx) => {
                if (over) {
                  this.hoveredSubTile = item.id;
                  this.hoveredPathSpace = space.id;
                  this.hoveredPathItem = parentKey;
                } else {
                  if (this.hoveredSubTile === item.id) this.hoveredSubTile = null;
                  if (this.hoveredKillBtn === killId) this.hoveredKillBtn = null;
                  if (this.hoveredPathItem === parentKey && this.hoveredL2Row !== parentKey) this.hoveredPathItem = null;
                  if (this.hoveredPathSpace === space.id && this.hoveredSpaceRow !== space.id && this.hoveredPathItem === null) {
                    this.hoveredPathSpace = null;
                  }
                }
                cx.notify();
              })
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                if (this.pressed !== null || killing) return;
                cx.stop_propagation();
                this.markUserClick();
                if (item.listedPane) run("pane.focus", { pane: item.listedPane.pane });
                else run("terminal.peek", { terminal: item.terminal.address });
              })
              .on_mouse_down("right", (_e, cx) => {
                cx.stop_propagation();
                this.openSubMenu(item);
              })
              // Center-left program/terminal glyph
              .child(div().absolute().left(7).top(0).bottom(0).flex().items_center()
                .opacity(item.subFocused || tileHovered ? 1 : 0.78).child(pic))
              // Top-right quick-access arrow (always crisp on bg tasks, brightens on hover)
              .child(div().absolute().top(2.5).right(2.5)
                .opacity(tileHovered ? 1 : (item.isPane ? 0.45 : 0.72))
                .text_color(tileHovered ? t.foreground : t.muted)
                .child(svg(I("arrow-up-right")).size(8)))
              // Bottom-right status pip
              .when(Boolean(pipColor), (el) => el.child(
                div().absolute().bottom(3.5).right(3.5).size(5.5).rounded_full().bg(pipColor),
              ))
              .when(!pipColor, (el) => el.child(
                div().absolute().bottom(3.5).right(3.5).size(5).rounded_full().border_1().border_color(t.dim).opacity(0.55),
              ))
              // Subtle bottom mount bar distinguishing mounted visible sub-windows from pure bg tasks
              .when(item.isPane, (el) => el.child(
                div().absolute().bottom(2).left(12).w(10).h(1.5).rounded_full()
                  .bg(item.subFocused ? t.accent : t.dim).opacity(item.subFocused ? 0.95 : 0.45),
              ))
              // Top-left macOS-style kill corner badge (revealed strictly on tile hover)
              .when(tileHovered && !killing, (el) => el.child(
                div()
                  .id(killId)
                  .absolute()
                  .top(-3.5)
                  .left(-3.5)
                  .size(14)
                  .rounded_full()
                  .border_1()
                  .flex()
                  .items_center()
                  .justify_center()
                  .cursor_pointer()
                  .bg(killHovered ? t.ansi1 : t.raised)
                  .border_color(killHovered ? t.ansi1 : t.border)
                  .tooltip(`Kill ${item.subName}`)
                  .on_hover((over, cx) => {
                    if (over) this.hoveredKillBtn = killId;
                    else if (this.hoveredKillBtn === killId) this.hoveredKillBtn = null;
                    cx.notify();
                  })
                  .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
                  .on_click((_ev, cx) => {
                    cx.stop_propagation();
                    this.hoveredKillBtn = null;
                    this.hoveredSubTile = null;
                    this.killSub(item.terminal.address, item.isPane, cx);
                  })
                  .child(svg(I("x")).size(7.5).text_color(killHovered ? "#ffffff" : t.muted)),
              ));
          })));

      if (chunk.some((x) => x.subFocused)) this.activeAt = out.length;
      out.push(row);
    }
  }

  // Render L2 Work Surface rows (single tabs & flat peer split-groups) + L3 Sub square tile trays
  pushSpaceChildren(t, snap, space, nested, width, out) {
    const filtering = this.filterMode !== "all";
    const dark = luminance(t?.chrome) < 0.2;
    const { settledTabs, settledShown, groups } = this.spaceWorkLayout(space, snap, filtering);
    const l1Rail = nested ? 21 : 13;
    const pillMl = nested ? 28 : 20;
    const splitBarLeft = nested ? 28 : 20;
    const splitPillMl = nested ? 33 : 25;

    // Flatten L2 items for clean focus-trail & hover-trail index math
    const flatItems = [];
    for (const g of groups) {
      if (g.empty) {
        flatItems.push({ kind: "empty", tab: g.tab, key: `tab:${g.tab.id}`, inSplit: false });
      } else {
        const inSplit = g.panes.length > 1;
        for (let pi = 0; pi < g.panes.length; pi++) {
          const p = g.panes[pi];
          flatItems.push({
            kind: "pane",
            tab: g.tab,
            pane: p,
            key: `pane:${p.pane}`,
            inSplit,
            isFirstInSplit: inSplit && pi === 0,
            isLastInSplit: inSplit && pi === g.panes.length - 1,
            splitCount: g.panes.length,
          });
        }
      }
    }

    const isItemActiveOrOwnsFocus = (item) => {
      if (!space.active) return false;
      if (item.kind === "empty") return Boolean(item.tab.active);
      const p = item.pane;
      if (item.tab.active && (p.focused || snap.foc?.pane === p.pane)) return true;
      if (p.terminal) {
        for (const k of snap.descendantsOf(p.terminal)) {
          const lp = snap.paneByTerm.get(k.terminal.address);
          if ((lp && (lp.focused || snap.foc?.pane === lp.pane))
            || snap.foc?.agent === k.terminal.address
            || snap.foc?.terminal === k.terminal.address) return true;
        }
      }
      return false;
    };

    const activeFlatIdx = space.active ? flatItems.findIndex(isItemActiveOrOwnsFocus) : -1;
    const hoveredFlatIdx = this.hoveredPathSpace === space.id && this.hoveredPathItem
      ? flatItems.findIndex((it) => it.key === this.hoveredPathItem)
      : -1;

    for (let fi = 0; fi < flatItems.length; fi++) {
      const item = flatItems[fi];
      const tab = item.tab;
      const isActiveTab = Boolean(space.active && tab.active);
      const isLocatedTab = Boolean(this.locateFlashTab && this.locateFlashTab === tab.id);
      const isLastL2InSpace = fi === flatItems.length - 1 && (filtering || settledTabs.length === 0);
      const l1State = (space.active && activeFlatIdx !== -1 && fi <= activeFlatIdx)
        ? "active"
        : (this.hoveredPathSpace === space.id && (hoveredFlatIdx === -1 || fi <= hoveredFlatIdx))
          ? "hoverPath"
          : "idle";

      // Named multi-pane split group eyebrow (only rendered when user explicitly named the Tab)
      if (item.isFirstInSplit && tab.named) {
        out.push(h_flex()
          .relative()
          .w_full()
          .h(19)
          .flex_none()
          .items_center()
          .child(this.guideSlot(
            `g-l1-${space.id}-grp-${tab.id}`,
            `space:${space.id}`,
            space.name,
            l1Rail,
            l1State,
            false,
            t,
            (cx) => this.toggleSpaceOpen(space, cx),
          ))
          .child(h_flex()
            .id(`split-group-${tab.id}`)
            .ml(pillMl)
            .flex_1()
            .min_w(0)
            .h(18)
            .px(4)
            .gap(4)
            .rounded(4)
            .items_center()
            .cursor_pointer()
            .text_size(10.5)
            .text_color(isActiveTab ? t.muted : t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => {
              if (this.pressed !== null) return;
              cx.stop_propagation();
              this.markUserClick();
              if (!space.active) run("space.select", { id: space.id });
              run("tab.select", { id: tab.id });
            })
            .on_mouse_down("right", (_e, cx) => {
              cx.stop_propagation();
              this.tabMenu(tab, space);
            })
            .child(div().min_w(0).truncate().child(tab.name))
            .child(div().flex_none().opacity(0.65).child(`· ${item.splitCount}`))));
      }

      if (item.kind === "empty") {
        const title = tab.name || `Tab ${tab.index}`;
        const l2Hovered = this.hoveredL2Row === item.key;
        const row = h_flex()
          .relative()
          .w_full()
          .h(26)
          .flex_none()
          .items_center()
          .child(this.guideSlot(
            `g-l1-${space.id}-${item.key}`,
            `space:${space.id}`,
            space.name,
            l1Rail,
            l1State,
            isLastL2InSpace,
            t,
            (cx) => this.toggleSpaceOpen(space, cx),
          ))
          .child(h_flex()
            .id(`tab-${tab.id}`)
            .ml(pillMl)
            .flex_1()
            .min_w(0)
            .h(24)
            .px(6)
            .gap(6)
            .rounded(6)
            .items_center()
            .cursor_pointer()
            .when(isLocatedTab, (el) => el.bg(t.accent + (dark ? "28" : "20")).border_1().border_color(t.accent + "99"))
            .when(!isLocatedTab && isActiveTab, (el) => el.bg(t.selected))
            .when(!isLocatedTab && !isActiveTab, (el) => el.hover((s) => s.bg(t.hover)))
            .on_hover((over, cx) => {
              if (over) {
                this.hoveredL2Row = item.key;
                this.hoveredPathSpace = space.id;
                this.hoveredPathItem = item.key;
              } else {
                if (this.hoveredL2Row === item.key) this.hoveredL2Row = null;
                if (this.hoveredPathItem === item.key) this.hoveredPathItem = null;
                if (this.hoveredPathSpace === space.id && this.hoveredSpaceRow !== space.id && this.hoveredPathItem === null) {
                  this.hoveredPathSpace = null;
                }
              }
              cx.notify();
            })
            .on_click((_e, cx) => {
              if (this.pressed !== null) return;
              cx.stop_propagation();
              this.markUserClick();
              if (!space.active) run("space.select", { id: space.id });
              run("tab.select", { id: tab.id });
            })
            .on_mouse_down("right", (_e, cx) => {
              cx.stop_propagation();
              this.tabMenu(tab, space);
            })
            .child(svg(C("terminal")).size(12).flex_none().text_color(isActiveTab ? t.foreground : t.dim))
            .child(div().flex_1().min_w(0).truncate().text_size(12)
              .when(isActiveTab, (d) => d.font_medium())
              .text_color(isActiveTab ? t.foreground : (space.active ? t.muted : t.dim))
              .child(title)));
        if (isActiveTab) this.activeAt = out.length;
        out.push(row);
        continue;
      }

      const p = item.pane;
      const ag = snap.agentByPane.get(p.pane);
      const coreTerm = p.terminal ? snap.termByAddr.get(p.terminal) : null;
      const subs = p.terminal ? snap.descendantsOf(p.terminal) : [];
      const hasSubs = subs.length > 0;
      const subsOpen = hasSubs && this.isSubsOpen(p.terminal, subs, filtering);
      const anim = p.terminal ? this.subAnim.get(p.terminal) : null;
      const renderSubs = hasSubs && !this.dragging && (subsOpen || Boolean(anim));
      const animRaw = anim ? anim.progress : (subsOpen ? 1 : 0);
      const fan = anim ? (anim.dir > 0 ? 1 - Math.pow(1 - animRaw, 3) : animRaw * animRaw) : 1;

      const subOwnsFocus = hasSubs && subs.some((k) => {
        const lp = snap.paneByTerm.get(k.terminal.address);
        return Boolean(
          (lp && (lp.focused || snap.foc?.pane === lp.pane))
          || snap.foc?.agent === k.terminal.address
          || (!lp && snap.foc?.terminal === k.terminal.address),
        );
      });
      const pFocused = Boolean(isActiveTab && (p.focused || snap.foc?.pane === p.pane) && !subOwnsFocus);
      const isFocusedRow = pFocused || (subOwnsFocus && !subsOpen);
      const isActiveRow = pFocused || subOwnsFocus;

      const title = item.inSplit
        ? (p.name || coreTerm?.name || paneTitle(p))
        : tabTitle(tab, p);
      const isMod = p.terminal === null;
      const pic = appIcon(p.program, 13, t)
        ?? svg(C(isMod ? "file-text" : "terminal")).size(12).flex_none().text_color(isFocusedRow ? t.foreground : t.dim);

      // Show own status (or bubbled status from folded subs!)
      const agOwnStatus = ag ? snap.resolveDoneAck(ag.address, ag.status) : null;
      const pOwnStatus = snap.resolveDoneAck(p.terminal, p.status);
      const ownStatus = ag
        ? (subsOpen ? agOwnStatus : snap.effectiveAgentStatus(ag))
        : maxStatus(
          pOwnStatus && pOwnStatus !== "idle" ? pOwnStatus : null,
          ...(!subsOpen ? subs.map((k) => (k.status === "done" ? "idle" : k.status)) : []),
        );
      const showStatus = ag ? ownStatus : (ownStatus && ownStatus !== "idle" ? ownStatus : null);
      const ageText = ag && agOwnStatus !== "idle" ? this.agentAge(ag, snap.now) : "";
      const l2Hovered = this.hoveredL2Row === item.key;
      const splitBarColor = isLocatedTab ? t.accent : isActiveTab ? t.accent + (dark ? "7A" : "6A") : t.foreground + (dark ? "24" : "20");

      const tipParts = [
        space.name,
        item.inSplit && tab.named ? tab.name : null,
        title,
        item.inSplit ? "Split pane" : null,
        hasSubs ? `${subs.length} ${subs.length === 1 ? "sub" : "subs"}` : null,
        space.machine,
      ].filter(Boolean);

      const canPin = Boolean(p.terminal);
      const isPinned = this.isTerminalPinned(p.terminal, coreTerm, ag);
      const canSpawn = this.canSpawnBgSub(space, p, snap);
      const isSpawning = Boolean(p.terminal && this.spawningSub.has(p.terminal));
      const showPinHover = l2Hovered && canPin;
      const showActionSlot = isSpawning || (l2Hovered && canSpawn);
      const hideRestMeta = showActionSlot || showPinHover;

      const pinPaneBtn = div()
        .id(`pane-pin-${p.pane}`)
        .flex_none()
        .size(18)
        .rounded_full()
        .flex()
        .items_center()
        .justify_center()
        .text_color(isPinned ? t.accent : t.dim)
        .hover((s) => s.bg(t.raised).text_color(t.foreground))
        .tooltip(isPinned ? "取消钉选" : "钉选到近期顶部")
        .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
        .on_click((_ev, cx) => {
          if (this.pressed !== null) return;
          cx.stop_propagation();
          this.toggleTerminalPin(p.terminal, isPinned, cx);
        })
        .child(svg(C(isPinned ? "pin-off" : "pin")).size(11));

      const addSubBtn = isSpawning
        ? div()
          .id(`pane-bg-busy-${p.pane}`)
          .flex_none()
          .size(18)
          .rounded_full()
          .flex()
          .items_center()
          .justify_center()
          .text_size(10)
          .text_color(t.dim)
          .tooltip("Starting background shell…")
          .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
          .child("…")
        : div()
          .id(`pane-bg-add-${p.pane}`)
          .flex_none()
          .size(18)
          .rounded_full()
          .flex()
          .items_center()
          .justify_center()
          .text_color(t.muted)
          .hover((s) => s.bg(t.raised).text_color(t.foreground))
          .tooltip(`New background shell under ${title}`)
          .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
          .on_click((_ev, cx) => {
            if (this.pressed !== null) return;
            cx.stop_propagation();
            this.spawnBgSub(space.id, p.pane, p.terminal, cx);
          })
          .child(svg(C("plus")).size(11.5));

      const paneRow = h_flex()
        .relative()
        .w_full()
        .h(26)
        .flex_none()
        .items_center()
        .child(this.guideSlot(
          `g-l1-${space.id}-${item.key}`,
          `space:${space.id}`,
          space.name,
          l1Rail,
          l1State,
          isLastL2InSpace && !renderSubs,
          t,
          (cx) => this.toggleSpaceOpen(space, cx),
        ))
        .when(item.inSplit, (el) => el.child(
          div()
            .absolute()
            .top(item.isFirstInSplit ? 3 : 0)
            .bottom(item.isLastInSplit && !renderSubs ? 3 : 0)
            .left(splitBarLeft)
            .w(2)
            .when(item.isFirstInSplit, (b) => b.rounded_t(2))
            .when(item.isLastInSplit && !renderSubs, (b) => b.rounded_b(2))
            .bg(splitBarColor),
        ))
        .child(h_flex()
          .id(`pane-l2-${p.pane}`)
          .ml(item.inSplit ? splitPillMl : pillMl)
          .flex_1()
          .min_w(0)
          .h(24)
          .px(6)
          .gap(6)
          .rounded(6)
          .items_center()
          .cursor_pointer()
          .when(isLocatedTab, (el) => el.bg(t.accent + (dark ? "28" : "20")).border_1().border_color(t.accent + "99"))
          .when(!isLocatedTab && isFocusedRow, (el) => el.bg(t.selected))
          .when(!isLocatedTab && !isFocusedRow, (el) => el.hover((s) => s.bg(t.hover)))
          .tooltip(tipParts.join(" · "))
          .on_hover((over, cx) => {
            if (over) {
              this.hoveredL2Row = item.key;
              this.hoveredPathSpace = space.id;
              this.hoveredPathItem = item.key;
            } else {
              if (this.hoveredL2Row === item.key) this.hoveredL2Row = null;
              if (this.hoveredPathItem === item.key) this.hoveredPathItem = null;
              if (this.hoveredPathSpace === space.id && this.hoveredSpaceRow !== space.id && this.hoveredPathItem === null) {
                this.hoveredPathSpace = null;
              }
            }
            cx.notify();
          })
          .on_click((_e, cx) => {
            if (this.pressed !== null) return;
            cx.stop_propagation();
            this.markUserClick();
            if (hasSubs) {
              if (pFocused) {
                this.toggleSubs(p.terminal, subs, filtering, cx);
              } else {
                if (!subsOpen) this.setSubsOpen(p.terminal, true, cx, true);
                run("pane.focus", { pane: p.pane });
              }
              return;
            }
            run("pane.focus", { pane: p.pane });
          })
          .on_mouse_down("right", (_e, cx) => {
            cx.stop_propagation();
            if (item.inSplit) this.paneMenu(p);
            else this.tabMenu(tab, space);
          })
          .child(div().flex_none().opacity(isActiveRow ? 1 : 0.6).child(pic))
          .child(div().flex_1().min_w(0).truncate().text_size(12)
            .when(isActiveRow, (d) => d.font_medium())
            .when(tab.settled, (d) => d.opacity(0.65))
            .text_color(isActiveRow ? t.foreground : (space.active ? t.muted : t.dim))
            .child(title))
          .child(h_flex().flex_none().gap(4).items_center()
            .when(!hideRestMeta && isPinned, (el) => el.child(svg(C("pin")).size(10).flex_none().text_color(t.accent).opacity(0.8)))
            .when(!hideRestMeta && Boolean(ageText), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(ageText)))
            .when(hasSubs && Boolean(showStatus), (el) => el.child(mark(t, showStatus, true)))
            .when(showPinHover, (el) => el.child(pinPaneBtn))
            .when(showActionSlot, (el) => el.child(addSubBtn))
            .when(!hasSubs && Boolean(showStatus), (el) => el.child(mark(t, showStatus, true)))
            .when(!hideRestMeta && hasSubs, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(String(subs.length))))
            .when(hasSubs, (el) => el.child(svg(C(`chevron-${subsOpen ? "down" : "right"}`)).size(11).flex_none().text_color(t.dim)))));

      if (isFocusedRow || (isLocatedTab && this.activeAt < 0)) this.activeAt = out.length;
      out.push(paneRow);

      if (renderSubs) {
        this.subTileRows(
          t, snap, space, item.key, title, subs, fan,
          isLastL2InSpace, item.inSplit, isActiveTab, item.isLastInSplit, nested, width,
          (cx) => this.setSubsOpen(p.terminal, false, cx, true),
          out,
        );
      }
    }

    // Passive settled tabs bucket (hidden while filtering, only rendered if settled tabs actually exist)
    if (!filtering && settledTabs.length > 0 && !this.dragging) {
      out.push(h_flex()
        .relative()
        .w_full()
        .h(22)
        .flex_none()
        .items_center()
        .child(this.guideSlot(
          `g-l1-${space.id}-settled`,
          `space:${space.id}`,
          space.name,
          l1Rail,
          "idle",
          true,
          t,
          (cx) => this.toggleSpaceOpen(space, cx),
        ))
        .child(h_flex()
          .id(`settled-${space.id}`)
          .ml(pillMl)
          .flex_1()
          .h(20)
          .px(6)
          .gap(4)
          .rounded(5)
          .items_center()
          .cursor_pointer()
          .text_size(10.5)
          .text_color(t.dim)
          .hover((s) => s.bg(t.hover).text_color(t.muted))
          .on_click((_e, cx) => {
            if (this.pressed !== null) return;
            cx.stop_propagation();
            if (this.settledOpen.has(space.id)) this.settledOpen.delete(space.id);
            else this.settledOpen.add(space.id);
            cx.notify();
          })
          .child(`${settledTabs.length} settled`)
          .child(svg(C(`chevron-${settledShown ? "down" : "right"}`)).size(9.5))));
    }
  }

  gitTail(g, tree, name, t, wide) {
    const raw = g.branch ?? "detached";
    const fullName = name.toLowerCase();
    const emoji = EMOJI.exec(name)?.[0];
    const label = emoji ? name.slice(emoji.length).trim().toLowerCase() : fullName;
    const same = (a) => {
      const text = a.toLowerCase();
      return text === fullName || text === label;
    };
    const branch = same(raw) || raw === "master" || raw === "main" ? "" : raw;
    const repo = tree || same(g.name) ? "" : g.name;
    const whereText = wide ? [repo, branch].filter(Boolean).join(" \u00b7 ") : "";
    const hasArrows = g.ahead > 0 || g.behind > 0;
    if (!whereText && !hasArrows) return null;
    return h_flex()
      .flex_none()
      .gap(4)
      .items_center()
      .text_size(10.5)
      .text_color(t.dim)
      .when(Boolean(whereText), (el) => el.child(div().min_w(0).max_w(88).truncate().child(whereText)))
      .when(g.ahead > 0, (el) => el.child(div().flex_none().text_color(t.ansi2).child(`\u2191${g.ahead}`)))
      .when(g.behind > 0, (el) => el.child(div().flex_none().text_color(t.ansi1).child(`\u2193${g.behind}`)));
  }

  spaceRow({ w, i, g, tree }, t, fill, fromIndex, sp, nested, isActiveMachine, snap, width, open) {
    const on = w.active;
    const emoji = EMOJI.exec(w.name)?.[0];
    const letters = lettersOn();
    const tabs = w.tabs ?? [];
    const { l2Count } = this.spaceWorkLayout(w, snap, this.filterMode !== "all");
    const activeTabCount = l2Count || tabs.length;
    const hasTabs = tabs.length > 0;
    const spaceStatus = snap.spaceStatusMap.get(w.id) ?? null;
    const showBubbled = !open && spaceStatus && spaceStatus !== "idle";
    const highlightRow = on && !open; // Only take t.selected when collapsed; expanded leaves take t.selected!
    const rowHovered = this.hoveredSpaceRow === w.id;
    const wide = width >= 320;
    const gitEl = g ? this.gitTail(g, tree, w.name, t, wide) : null;
    const tipParts = [
      w.name,
      g?.name && g.name !== w.name ? g.name : null,
      g?.branch && g.branch !== "main" && g.branch !== "master" ? g.branch : null,
      `${tabs.length} ${tabs.length === 1 ? "window" : "windows"}`,
    ].filter(Boolean);

    const markGlyph = tree
      ? svg(C("branch")).size(11.5).flex_none().text_color(on ? t.foreground : t.dim)
      : letters
        ? letterMark(w.name, fill, 15, 9, 4)
        : emoji
          ? div().text_size(12).child(emoji)
          : div().size(6).rounded_full().bg(fill).opacity(on ? 0.9 : (isActiveMachine ? 0.65 : 0.45));

    return v_flex()
      .relative()
      .id(`space-${w.id}`)
      .when(nested, (el) => el.ml(8))
      .px(6)
      .h(tree ? 25 : 27)
      .flex_none()
      .justify_center()
      .rounded(7)
      .cursor_pointer()
      .text_size(tree ? 11.5 : 12)
      .tooltip(tipParts.join(" · "))
      .when(highlightRow, (el) => el.bg(t.selected))
      .when(!highlightRow, (el) => el.hover((s) => s.bg(t.hover)))
      .when(this.pressed === w.id && this.over !== null && this.over !== w.id, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === w.id && this.pressed !== w.id, (el) => el.child(
        div().absolute().left(0).right(0).h(2).bg(t.accent)
          .when(fromIndex < i, (line) => line.bottom(0))
          .when(fromIndex > i, (line) => line.top(0)),
      ))
      .on_hover((over, cx) => {
        if (over) {
          this.hoveredSpaceRow = w.id;
          this.hoveredPathSpace = w.id;
          this.hoveredPathItem = null;
        } else {
          if (this.hoveredSpaceRow === w.id) this.hoveredSpaceRow = null;
          if (this.hoveredPathSpace === w.id && this.hoveredPathItem === null) this.hoveredPathSpace = null;
        }
        cx.notify();
      })
      .on_mouse_down("left", (_e, cx) => {
        cx.stop_propagation();
        this.pressed = w.id;
        this.over = w.id;
        this.dragging = false;
      })
      .on_mouse_move((e, cx) => {
        if (this.pressed === null) return;
        if (e.pressed_button !== "left") {
          this.pressed = null;
          this.over = null;
          this.dragging = false;
          cx.notify();
          return;
        }
        const source = sp.find((s) => s.id === this.pressed);
        const sameMachine = source && (source.machine ?? null) === (w.machine ?? null);
        const over = sameMachine ? w.id : null;
        const enterDrag = !this.dragging && this.pressed !== w.id;
        if (this.over !== over || enterDrag) {
          if (enterDrag) this.dragging = true;
          this.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        cx.stop_propagation();
        const from = this.pressed;
        const over = this.over;
        const wasDragging = this.dragging;
        this.pressed = null;
        this.over = null;
        this.dragging = false;
        if (from !== null && over === w.id && from !== w.id) {
          const index = spaces().findIndex((s) => s.id === w.id);
          if (index !== -1) run("space.move", { id: from, index: index + 1 });
        } else if (from === w.id && !wasDragging) {
          this.markUserClick();
          if (!hasTabs) {
            run("space.select", { id: w.id });
          } else if (open) {
            this.toggleSpaceOpen(w, cx);
            return;
          } else if (w.active) {
            this.toggleSpaceOpen(w, cx);
            return;
          } else {
            this.collapsedActive.delete(w.id);
            this.filterCollapsed.delete(`space:${w.id}`);
            this.manualExpanded.add(w.id);
            this.save("tree.expandedSpaces", [...this.manualExpanded]);
            run("space.select", { id: w.id });
          }
        }
        cx.notify();
      })
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        this.menu(w);
      })
      .child(
        h_flex()
          .gap(7)
          .items_center()
          .child(h_flex()
            .w(16)
            .h(22)
            .flex_none()
            .items_center()
            .justify_center()
            .child(markGlyph))
          .child(div().flex_1().min_w(SIDE_MIN).truncate()
            .when(highlightRow, (d) => d.font_medium())
            .text_color(highlightRow ? t.foreground : (on ? t.muted : t.dim))
            .child(emoji && !tree ? w.name.slice(emoji.length).trimStart() : w.name))
          .when(!rowHovered && Boolean(gitEl), (el) => el.child(gitEl))
          .child(h_flex().flex_none().gap(5).items_center()
            .when(Boolean(showBubbled), (el) => el.child(mark(t, spaceStatus, true)))
            .when(rowHovered, (el) => el.child(
              div().id(`space-add-${w.id}`).flex_none().size(18).rounded_full()
                .flex().items_center().justify_center().text_color(t.muted)
                .hover((s) => s.bg(t.raised).text_color(t.foreground))
                .tooltip(`New window in ${w.name}`)
                .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
                .on_mouse_up("left", (_ev, cx) => cx.stop_propagation())
                .on_click((_ev, cx) => {
                  cx.stop_propagation();
                  this.collapsedActive.delete(w.id);
                  this.filterCollapsed.delete(`space:${w.id}`);
                  run("tab.new", { space: w.id });
                })
                .child(svg(C("plus")).size(11.5)),
            ))
            .when(!rowHovered && hasTabs, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(String(activeTabCount))))
            .when(hasTabs, (el) => el.child(svg(C(`chevron-${open ? "down" : "right"}`)).size(11).flex_none().text_color(t.dim)))),
      );
  }

  compact({ w }, t, fill, snap) {
    const emoji = EMOJI.exec(w.name)?.[0];
    const st = snap.spaceStatusMap.get(w.id) ?? w.status;
    return railCell(h_flex()
      .id(`space-${w.id}`)
      .relative()
      .w(RAIL_CELL)
      .h(26)
      .rounded(6)
      .justify_center()
      .items_center()
      .cursor_pointer()
      .when(w.active, (el) => el.bg(t.selected))
      .when(!w.active, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click(() => run("space.select", { id: w.id }))
      .on_mouse_down("right", () => this.menu(w))
      .tooltip(w.name)
      .child(lettersOn() ? letterMark(w.name, fill, 18, 10.5, 5)
        : emoji ? div().text_size(14).child(emoji)
        : div().size(12).rounded(4).bg(fill).opacity(w.active ? 1 : 0.75))
      .child(div().absolute().right(2).text_size(10).text_color(tone(t, st)).child(glyph(st))));
  }

  grouped(t, collapsed, sp, ms, colors, snap, width) {
    const filtering = !collapsed && this.filterMode !== "all";
    const allRows = this.ordered(sp, ms, snap.ps);
    const rows = filtering ? allRows.filter((r) => this.spaceMatchesFilter(r.w, snap)) : allRows;
    const fromIndex = this.pressed === null ? -1 : sp.findIndex((s) => s.id === this.pressed);
    const remoteRaw = [...new Set([...allRows.map((r) => r.w.machine).filter(Boolean), ...this.machines.map((m) => m.name), ...Object.keys(this.reconnecting)])].sort();

    this.activeAt = -1;
    if (filtering && !rows.length) {
      const msg = this.filterMode === "running" ? "当前没有运行中的工作项" : "当前没有活跃的 Agent";
      return [
        v_flex().px(10).py(16).gap(6).items_center().justify_center()
          .child(div().text_size(12).text_color(t.dim).child(msg))
          .child(div().id("sheet-filter-reset").px(8).py(3).rounded(5).cursor_pointer()
            .bg(t.hover).text_size(11).text_color(t.muted).hover((s) => s.bg(t.selected).text_color(t.foreground))
            .on_click((_e, cx) => this.setFilterMode("all", cx))
            .child("显示全部")),
      ];
    }

    const loading = (m) => {
      const layoutState = ms.find((k) => k.name === m)?.layout;
      return layoutState === "loading" || (!layoutState && this.machines.some((k) => k.name === m && k.state === "connected"))
        || sp.some((s) => (s.machine ?? null) === m && !this.shown.has(s.id));
    };
    const loadingRow = (m) => h_flex().id(`machine-loading-${m ?? "local"}`).h(26).flex_none().px(collapsed ? 0 : 8).items_center().when(collapsed, (el) => el.justify_center()).text_size(12).text_color(t.dim).child(collapsed ? "…" : "Loading…");

    const pushSpace = (r, nested, isActiveMachine, out) => {
      const fill = markFill(t, colors[r.w.id]);
      if (collapsed) {
        if (r.w.active) this.activeAt = out.length;
        out.push(this.compact(r, t, fill, snap));
        return;
      }
      const open = this.isSpaceOpen(r.w);
      if (r.w.active && !open) this.activeAt = out.length;
      out.push(this.spaceRow(r, t, fill, fromIndex, sp, nested, isActiveMachine, snap, width, open));
      if (open) this.pushSpaceChildren(t, snap, r.w, nested, width, out);
    };

    // Single-machine mode (no remote machines): zero L0 header, zero extra left indent
    if (!remoteRaw.length) {
      this.syncShelfMeta([]);
      if (!filtering && loading(null) && !rows.length) return [loadingRow(null)];
      const out = [];
      for (const r of rows) pushSpace(r, false, true, out);
      return out;
    }

    const profs = profiles();
    const rawScope = relayScope();
    const scopeTargets = allScopeTargets(this.machines, sp).all;
    const activeScope = rawScope && (!this.machinesLoaded || scopeTargets.includes(rawScope)) ? rawScope : null;
    const discAll = relayDiscoveryState();
    const livePeerLinks = activePeers();
    const scopeMap = activeScope
      ? resolveScopeNeighborMap(activeScope, this.machines, this.localCoreId, discAll, livePeerLinks)
      : null;

    const allMachines = [null, ...remoteRaw].sort((a, b) => {
      if (activeScope) {
        if (a === activeScope && b !== activeScope) return -1;
        if (b === activeScope && a !== activeScope) return 1;
      }
      const pa = Boolean(profs[foldKey(a)]?.pinned), pb = Boolean(profs[foldKey(b)]?.pinned);
      if (pa !== pb) return pb - pa;
      if (activeScope && scopeMap) {
        const ma = scopeMap.knownPeers.get(a)?.isManagedChild ? 0 : 1;
        const mb = scopeMap.knownPeers.get(b)?.isManagedChild ? 0 : 1;
        if (ma !== mb) return ma - mb;
      }
      const ha = rows.some((r) => (r.w.machine ?? null) === a), hb = rows.some((r) => (r.w.machine ?? null) === b);
      if (ha !== hb) return hb - ha;
      if (a === null) return -1;
      if (b === null) return 1;
      return a.localeCompare(b);
    });
    const visuals = this.resolveVisuals(allMachines);
    const machineByName = new Map(this.machines.map((k) => [k.name, k]));
    const routeByName = new Map();
    for (const m of allMachines) {
      if (!m) continue;
      const machine = machineByName.get(m) ?? this.reconnecting[m]?.machine;
      const route = resolveRelayRoute(m, machine, this.machines);
      if (route) routeByName.set(m, route);
    }

    // Archive shelf is global across ALL machines (direct + bridged, uncategorized)
    const globalShelvedEntries = [];
    const shelvedNames = new Set();
    for (const m of allMachines) {
      if (!m) continue;
      const mine = allRows.filter((r) => (r.w.machine ?? null) === m);
      const repair = this.reconnecting[m];
      const machine = machineByName.get(m) ?? repair?.machine;
      const hasActive = mine.some((r) => r.w.active);
      const reason = filtering ? null : this.machineShelfReason(m, machine, hasActive);
      if (!reason) continue;
      const rebuilt = this.rebuilt(machine) || !!repair;
      const login = machine?.state === "needs_login" ? `hc machine login ${m}` : null;
      const mStatus = maxStatus(...mine.map((r) => snap.spaceStatusMap.get(r.w.id)));
      const needsAttn = Boolean(rebuilt || login || mStatus === "blocked");
      globalShelvedEntries.push({ m, reason, machine, repair, mine, hasActive, rebuilt, login, mStatus, needsAttn });
      shelvedNames.add(m);
    }
    if (!filtering && this.machinesLoaded) {
      for (const { parentName, item } of collectRemoteOfflineItems(this.machines)) {
        globalShelvedEntries.push({
          m: item.remoteName || item.host || `${parentName}-node`,
          reason: "offline",
          machine: null,
          repair: null,
          mine: [],
          hasActive: false,
          rebuilt: false,
          login: null,
          mStatus: null,
          needsAttn: false,
          isRemoteOffline: true,
        });
      }
    }
    globalShelvedEntries.sort((a, b) => (b.needsAttn - a.needsAttn)
      || ((a.reason === "manual" ? 0 : 1) - (b.reason === "manual" ? 0 : 1))
      || a.m.localeCompare(b.m));

    // Scope filter (1st-person perspective):
    // - null ("This computer"): local machine + direct 1st-hop HC machines
    // - "<machine>" (e.g. "company" / "pve" / "cloud-dev"): that machine + ALL of its 1st-hop HC neighbors
    //   (managed bridged children + already-direct peers like `This Mac`/`pve` + live reverse-mounted peers)
    const inActiveScope = (m) => {
      if (filtering) return true;
      if (activeScope === null) {
        if (m === null) return true;
        return !routeByName.has(m);
      }
      if (m === activeScope) return true;
      if (scopeMap?.knownPeers.has(m)) return true;
      const route = m ? routeByName.get(m) : null;
      return Boolean(route && route.parentName === activeScope);
    };

    const visibleMachines = filtering
      ? allMachines.filter((m) => rows.some((r) => (r.w.machine ?? null) === m))
      : allMachines.filter(inActiveScope);

    const primaryMachines = visibleMachines.filter((m) => !m || !shelvedNames.has(m));

    const dark = luminance(t?.chrome) < 0.2;
    const monoFont = settings()?.font_family ?? "JetBrains Mono";
    const fgBase = typeof t?.foreground === "string" && t.foreground.length >= 7 ? t.foreground.slice(0, 7) : "#ffffff";

    // Pure monospace Core RPC latency readout (calm dim for normal latency; alert red ONLY >= 200ms; 1-click re-ping)
    const latencyReadout = (machine, lat, inFlight, route = null) => {
      const ms = lat?.ms ?? null;
      const isHigh = ms !== null && ms >= 200;
      const latColor = inFlight ? t.accent : isHigh ? t.ansi1 : t.dim;
      const samplesStr = lat?.samples?.length
        ? lat.samples.map((s) => `${Math.round(calibrateLatency(s))}ms`).join(" / ")
        : "";
      const viaHint = route ? ` · 经由 ${route.parentName}` : "";
      const tip = inFlight
        ? `正在测速 ${machine.name}…`
        : ms !== null
          ? `Core RPC RTT ${formatLatency(ms)}${viaHint}${samplesStr ? ` · 近 ${lat.samples.length} 次: ${samplesStr}` : ""} · 点击立即测速`
          : `点击探测 ${machine.name} Core RPC 延迟`;

      return h_flex()
        .id(`machine-lat-${machine.name}`)
        .flex_none()
        .gap(4)
        .items_center()
        .rounded(4)
        .px(2)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .tooltip(tip)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.probeMachineNow(machine, cx);
        })
        .child(div().font_family(monoFont).text_size(10.5).text_color(t.dim).opacity(0.6).child("·"))
        .child(div()
          .font_family(monoFont)
          .text_size(10.5)
          .when(isHigh, (d) => d.font_medium())
          .text_color(latColor)
          .child(inFlight ? "···" : (ms !== null ? formatLatency(ms) : "ping")));
    };

    const isBottomRowHighlighted = (mine, folded, isFoldedFocusCard, isHovered) => {
      if (folded || !mine.length) return isFoldedFocusCard || isHovered;
      const lastW = mine[mine.length - 1].w;
      const open = this.isSpaceOpen(lastW);
      if (!open) return Boolean((lastW.active && !open) || this.hoveredSpaceRow === lastW.id);
      const { settledTabs, groups } = this.spaceWorkLayout(lastW, snap, filtering);
      if (!filtering && settledTabs.length > 0 && !this.dragging) return false;
      if (!groups.length) return Boolean(this.hoveredSpaceRow === lastW.id);
      const lastGrp = groups[groups.length - 1];
      if (lastGrp.empty) {
        return Boolean((lastW.active && lastGrp.tab.active) || this.hoveredL2Row === `tab:${lastGrp.tab.id}`);
      }
      const lastPane = lastGrp.panes[lastGrp.panes.length - 1];
      const subs = lastPane.terminal ? snap.descendantsOf(lastPane.terminal) : [];
      if (subs.length > 0 && this.isSubsOpen(lastPane.terminal, subs, filtering)) return false;
      const focusedRow = Boolean(lastW.active && lastGrp.tab.active && (lastPane.focused || snap.foc?.pane === lastPane.pane));
      return focusedRow || this.hoveredL2Row === `pane:${lastPane.pane}`;
    };

    const out = [];
    const renderMachine = (m, idx, prevBottomHighlighted) => {
      const mKey = foldKey(m);
      const mine = rows.filter((r) => (r.w.machine ?? null) === m);
      const repair = this.reconnecting[m];
      const machine = machineByName.get(m) ?? repair?.machine;
      const route = m ? (routeByName.get(m) ?? null) : null;
      const parentMachine = route ? (machineByName.get(route.parentName) ?? null) : null;
      const parentOffline = Boolean(route && parentMachine && parentMachine.state !== "connected");
      const connected = !m || machine?.state === "connected";
      const rebuilt = this.rebuilt(machine) || !!repair;
      const login = machine?.state === "needs_login" ? `hc machine login ${m}` : null;
      const lingerWarn = machine?.keeps_running_after_logout === false;
      const folded = this.isFolded(m, mine, machine, rebuilt, login);
      const vis = visuals[mKey];
      const hex = toneHex(vis.tone, t);
      const hasActive = mine.some((r) => r.w.active);
      const mStatus = maxStatus(...mine.map((r) => snap.spaceStatusMap.get(r.w.id)));
      const urgencyStatus = mStatus && mStatus !== "idle" ? mStatus : null;
      const label = m ?? (window()?.platform === "macos" ? "This Mac" : "This computer");
      const tag = m ? (DEVICE_TAG[vis.kind] ?? "VPS") : null;
      const endpoint = displayTarget(machine, route);
      const hostHint = machine?.host && machine.host !== m ? `${machine.host}${endpoint ? ` · ${endpoint}` : ""}` : endpoint;
      const stateText = rebuilt
        ? (repair?.error || "Rebuilt")
        : login
          ? "Needs login"
          : !connected
            ? (route && parentOffline ? `跳板 ${route.parentName} 离线` : (machine?.state ?? "offline").replace(/_/g, " "))
            : lingerWarn
              ? "Stops on logout"
              : "";
      const subText = m ? (stateText || endpoint || machine?.host || "Remote machine") : (window()?.platform === "macos" ? "macOS · localhost" : "localhost");
      const latKeyStr = m && connected && machine ? latencyKey(machine, route) : null;
      const lat = latKeyStr && !stateText ? this.latency.get(latKeyStr) : null;
      const latInFlight = Boolean(latKeyStr && this.latencyInFlight.has(latKeyStr));
      const latText = lat ? formatLatency(lat.ms) : null;
      const pipColor = (rebuilt || login || lingerWarn) ? t.blocked : connected ? t.ansi2 : t.dim;
      const pipRing = t.chrome;
      const isHovered = this.hoveredMachine === mKey;
      const canDragMachine = !collapsed && Boolean(m);
      const isDragged = Boolean(this.machineDrag?.active && this.machineDrag.name === m);
      // Only a folded active host takes the single sculpted focus card (zero Russian-doll outer boxes on expanded trees!)
      const isFoldedFocusCard = !collapsed && hasActive && folded;

      const tip = login
        ? `${m} needs login: run ${login}`
        : m
          ? [
              m,
              route ? `↳ ${route.parentName}` : tag,
              hostHint,
              latText ? `${latText} Core RPC` : null,
              connected ? (machine?.version ? `hc ${machine.version}` : "connected") : stateText,
              "拖拽向下或右键收纳",
            ].filter(Boolean).join(" · ")
          : `${label} · ${subText}`;

      // Full-width hairline aligned flush with left/right edges of highlight boxes;
      // hides smoothly (opacity: 0) when adjacent above or below a selected/hovered row (zero layout shift).
      if (!collapsed && idx > 0) {
        const hideDivider = prevBottomHighlighted || isFoldedFocusCard || isHovered;
        out.push(div().w_full().my(4).h(1).flex_none().bg(t.border).opacity(hideDivider ? 0 : (dark ? 0.55 : 0.75)));
      }

      const scopePeerMeta = (activeScope && m !== activeScope) ? (scopeMap?.knownPeers.get(m) ?? null) : null;
      const showScopeAlias = Boolean(
        scopePeerMeta
        && !scopePeerMeta.isManagedChild
        && (scopePeerMeta.isReversePeer || scopePeerMeta.temporary || (scopePeerMeta.remoteName && scopePeerMeta.remoteName !== (m ?? ""))),
      );
      const scopeAliasText = showScopeAlias
        ? (scopePeerMeta.isReversePeer || scopePeerMeta.temporary
          ? `hc: ${scopePeerMeta.remoteName} · 反向`
          : `hc: ${scopePeerMeta.remoteName}`)
        : "";

      const line2 = route && !stateText
        ? h_flex().min_w(0).items_center().gap(3)
          .child(viaTagEl(route.parentName, t, monoFont))
          .when(Boolean(endpoint), (e) => e
            .child(div().flex_none().font_family(monoFont).text_size(10.5).text_color(t.dim).opacity(0.6).child("·"))
            .child(div().min_w(0).truncate().font_family(monoFont).text_size(10.5).text_color(t.dim).child(endpoint)))
          .when(Boolean(m && connected && machine), (e) => e.child(latencyReadout(machine, lat, latInFlight, route)))
        : route && stateText
          ? h_flex().min_w(0).items_center().gap(3)
            .child(viaTagEl(route.parentName, t, monoFont))
            .child(div().flex_none().font_family(monoFont).text_size(10.5).text_color(t.dim).opacity(0.6).child("·"))
            .child(div().min_w(0).truncate().font_family(monoFont).text_size(10.5)
              .text_color((rebuilt || login || lingerWarn || parentOffline) ? t.blocked : t.dim)
              .child(stateText))
          : h_flex().min_w(0).items_center().gap(2)
            .when(showScopeAlias, (e) => e
              .child(div().flex_none().font_family(monoFont).text_size(10.5)
                .text_color((scopePeerMeta.isReversePeer || scopePeerMeta.temporary) ? t.done : t.muted)
                .child(scopeAliasText))
              .child(div().flex_none().font_family(monoFont).text_size(10.5).text_color(t.dim).opacity(0.6).child("·")))
            .child(div().min_w(0).truncate().font_family(monoFont).text_size(10.5)
              .text_color(m && (rebuilt || login || lingerWarn) ? t.blocked : t.dim)
              .child(subText))
            .when(Boolean(m && connected && !stateText && machine), (e) => e.child(latencyReadout(machine, lat, latInFlight, null)));

      const head = h_flex()
        .id(`machine-${m ?? "local"}`)
        .h(collapsed ? 30 : 46)
        .flex_none()
        .when(!collapsed, (el) => el.my(1).px(8).border_1())
        .gap(9)
        .items_center()
        .rounded(isFoldedFocusCard ? 11 : 9)
        .cursor_pointer()
        .tooltip(tip)
        .when(collapsed, (el) => el.mt(3).w(RAIL_CELL).justify_center().rounded(8))
        .when(collapsed && hasActive && folded, (el) => el.bg(t.selected))
        .when(isDragged, (el) => el.opacity(0.45).border_color(t.accent.slice(0, 7) + "66"))
        .when(!isDragged && isFoldedFocusCard, (el) => el
          .bg(dark ? t.raised : t.background)
          .border_color(dark ? fgBase + "18" : t.border)
          .shadow_xs())
        .when(!isDragged && !isFoldedFocusCard, (el) => el
          .when(!collapsed, (b) => b.border_color("#00000000"))
          .hover((s) => s.bg(t.hover)))
        .on_hover((over, cx) => {
          if (over) this.hoveredMachine = mKey;
          else if (this.hoveredMachine === mKey) this.hoveredMachine = null;
          cx.notify();
        })
        .when(canDragMachine, (el) => el.on_mouse_down("left", (e, cx) => {
          cx.stop_propagation();
          this.machineDrag = {
            name: m,
            startX: e.position?.x ?? 0,
            startY: e.position?.y ?? 0,
            active: false,
            overDock: false,
            onTap: (cx) => this.toggleFold(m, folded, cx),
          };
        }))
        .when(!canDragMachine, (el) => el.on_click((_e, cx) => {
          if (collapsed && login) { run("app.settings", { section: "machines" }); return; }
          this.toggleFold(m, folded, cx);
        }))
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          this.openMachineMenu(m, machine, vis, route);
        })
        .when(collapsed, (el) => el.child(this.deviceBadge(vis.kind, hex, pipColor, pipRing, hasActive, t, 24)))
        .when(!collapsed, (el) => el
          // Restraint: bare monochrome 15.5px sculptural icon (bright on active host, muted on others)
          .child(h_flex().w(18).flex_none().items_center().justify_center()
            .child(svg(I(vis.kind)).size(15.5).text_color(hasActive ? t.foreground : (isHovered ? t.foreground : t.muted))))
          .child(v_flex().flex_1().min_w(0).gap(2)
            // Line 1: Clear L0 typographic anchor — always authoritative 13px semibold + tiny live dot
            .child(h_flex().gap(5.5).items_center()
              .child(div().min_w(0).truncate().text_size(13).font_semibold()
                .text_color(hasActive || !folded ? t.foreground : (dark ? fgBase + "D4" : t.foreground))
                .child(label))
              .child(div().size(5.5).rounded_full().flex_none().bg(pipColor))
              .when(lingerWarn, (e) => e.child(div().id(`machine-logout-${m}`).flex_none().text_size(11).text_color(t.blocked)
                .tooltip("Agents stop when you disconnect. Click for the fix.")
                .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
                .on_click((_ev, cx) => { cx.stop_propagation(); openOverlay({ mod: "machine-add", kind: "dialog", width: 560 }); })
                .child("⚠"))))
            // Line 2: Pure monospace lineage + endpoint + clickable Core RPC RTT (zero pills/bars)
            .child(line2))
          .when(rebuilt, (e) => e.child(div().id(`machine-connect-${m}`).flex_none().px(8).h(22).rounded_full()
            .flex().items_center().justify_center()
            .bg(t.raised).border_1().border_color(t.border)
            .text_size(11).font_medium().text_color(repair?.error ? t.blocked : t.foreground)
            .hover((s) => s.bg(t.hover))
            .tooltip(repair?.error || "This machine was rebuilt or replaced. Click to connect to the new one.")
            .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
            .on_click((_ev, cx) => { cx.stop_propagation(); this.reconnect(machine, cx); })
            .child(repair?.busy ? "Connecting…" : "Connect")))
          .when(!rebuilt, (e) => e.child(h_flex().flex_none().gap(6).items_center()
            .when(Boolean(urgencyStatus) && folded, (u) => u.child(div().mr(2).child(mark(t, urgencyStatus, true))))
            .when(connected && isHovered, (c) => c.child(div().id(`machine-add-${m ?? "local"}`).flex_none().size(18).rounded_full()
              .flex().items_center().justify_center().text_color(t.muted)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip(`New space on ${label}`)
              .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
              .on_click((_ev, cx) => { cx.stop_propagation(); run("space.new", { machine: m ?? "" }); })
              .child(svg(C("plus")).size(11.5))))
            .when(!isHovered && mine.length > 0, (c) => c.child(div().flex_none().text_size(11).text_color(t.dim).child(String(mine.length))))
            .child(svg(C(`chevron-${folded ? "right" : "down"}`)).size(11).flex_none().text_color(t.dim)))));

      const empty = h_flex().id(`machine-new-${m ?? "local"}`).h(26).flex_none().ml(collapsed ? 0 : 8).px(collapsed ? 0 : 6).gap(7).items_center().rounded(6)
        .text_size(11.5).text_color(t.dim).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => run("space.new", { machine: m ?? "" }))
        .when(collapsed, (el) => el.w(RAIL_CELL).rounded(6).justify_center().tooltip(`New space on ${label}`)
          .child(h_flex().size(18).rounded(5).border_1().border_color(t.dim).items_center().justify_center()
            .child(svg(C("plus")).size(10))))
        .when(!collapsed, (el) => el.child(svg(C("plus")).size(11.5)).child("New space there"));

      const cell = collapsed ? railCell : (el) => el;
      if (hasActive && folded) this.activeAt = out.length;
      out.push(cell(head));
      if (!collapsed && rebuilt) return isHovered;

      if (!collapsed && login) {
        out.push(v_flex().px(10).pb(6).gap(3).flex_none()
          .child(div().text_size(11).text_color(t.blocked).child("needs a login: run"))
          .child(h_flex().gap(5).items_center()
            .child(div().flex_1().min_w(0).truncate().tooltip(login).font_family(monoFont).text_size(10.5).text_color(t.muted).child(login))
            .child(div().id(`machine-login-copy-${m}`).flex_none().px(5).py(2).rounded(4)
              .text_size(11).text_color(t.foreground).bg(t.raised).cursor_pointer().hover((s) => s.bg(t.hover))
              .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
              .on_click((_ev, cx) => { cx.stop_propagation(); cx.write_to_clipboard(login); this.copiedLogin = login; cx.notify(); })
              .child(this.copiedLogin === login ? "Copied" : "Copy"))));
      }

      if (folded) return isFoldedFocusCard || isHovered;

      if (mine.length) {
        for (const r of mine) pushSpace(r, true, hasActive, out);
      } else if (loading(m)) {
        out.push(loadingRow(m));
      } else {
        out.push(cell(empty));
      }
      return isBottomRowHighlighted(mine, folded, isFoldedFocusCard, isHovered);
    };

    let prevBottomHighlighted = false;
    for (let idx = 0; idx < primaryMachines.length; idx++) {
      prevBottomHighlighted = renderMachine(primaryMachines[idx], idx, prevBottomHighlighted);
    }

    // In a remote scope (e.g. `company` / `cloud-dev`), gracefully render pending auto-bridge rows
    // or read-only 2nd/3rd-hop unregistered 1st-hop neighbors (visible without recursive auto-bridging)
    if (!collapsed && !filtering && activeScope) {
      const disc = discAll[activeScope] ?? null;
      const registeredIds = new Set(this.machines.map((k) => k.id).filter(Boolean));
      const dismissed = dismissedRelayIds();
      const pendingItems = (disc?.items ?? []).filter((it) => it
        && !it.localName
        && !registeredIds.has(it.id)
        && it.eligibility !== "offline_remote");
      const pendingIds = new Set(pendingItems.map((it) => it.id).filter(Boolean));
      const readOnlyUnreg = (scopeMap?.unregistered ?? []).filter((n) => n
        && n.remoteState === "connected"
        && (!n.id || (!registeredIds.has(n.id) && !pendingIds.has(n.id))));
      const displayPending = [
        ...pendingItems,
        ...readOnlyUnreg.map((n) => ({
          remoteName: n.remoteName,
          id: n.id || `ro:${n.remoteName}`,
          host: n.host,
          target: n.target,
          via: n.via,
          remoteState: n.remoteState,
          eligibility: "remote_only",
        })),
      ];

      for (const item of displayPending) {
        const isConnecting = this.connectingRelayIds.has(item.id);
        const failInfo = this.bridgeFailCooldown.get(`${activeScope}:${item.id}`) ?? null;
        const isDismissed = Boolean(dismissed[item.id]);
        const canRetry = !isConnecting && item.eligibility === "connectable";
        const endpoint = item.via ? (item.host || "") : cleanEndpoint(item.target);
        const statusText = isConnecting
          ? "连接中…"
          : failInfo
            ? "连接失败 · 点此重试"
            : isDismissed
              ? "已断开 · 点此重连"
              : item.eligibility === "remote_only"
                ? `仅在 ${activeScope} 可达`
                : item.eligibility === "offline_remote"
                  ? "远端离线"
                  : item.eligibility === "unsupported"
                    ? "自定义通道"
                    : item.eligibility === "invalid_target"
                      ? "地址不受支持"
                      : "准备连接…";
        const pip = isConnecting ? t.working : failInfo ? t.blocked : (item.eligibility === "remote_only" ? t.ansi2 : t.dim);
        const rowId = `relay-cand-${activeScope}-${item.id}`;
        const isHovered = this.hoveredMachine === rowId;

        if (out.length > 0) {
          const hideDivider = prevBottomHighlighted || isHovered;
          out.push(div().w_full().my(4).h(1).flex_none().bg(t.border).opacity(hideDivider ? 0 : (dark ? 0.55 : 0.75)));
        }

        out.push(h_flex()
          .id(rowId)
          .h(46)
          .flex_none()
          .my(1)
          .px(8)
          .border_1()
          .border_color("#00000000")
          .gap(9)
          .items_center()
          .rounded(9)
          .when(canRetry, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)))
          .tooltip([item.remoteName, `↳ ${activeScope}`, endpoint, failInfo?.error || statusText].filter(Boolean).join(" · "))
          .on_hover((over, cx) => {
            if (over) this.hoveredMachine = rowId;
            else if (this.hoveredMachine === rowId) this.hoveredMachine = null;
            cx.notify();
          })
          .when(canRetry, (el) => el.on_click((_e, cx) => {
            cx.stop_propagation();
            this.retryRelayItem(activeScope, item, cx);
          }))
          .child(h_flex().w(18).flex_none().items_center().justify_center().opacity(0.6)
            .child(svg(I("relay")).size(15.5).text_color(t.muted)))
          .child(v_flex().flex_1().min_w(0).gap(2)
            .child(h_flex().gap(5.5).items_center()
              .child(div().min_w(0).truncate().text_size(13).font_semibold().text_color(t.muted).child(item.remoteName || item.host || "node"))
              .child(div().size(5.5).rounded_full().flex_none().bg(pip)))
            .child(h_flex().min_w(0).items_center().gap(3)
              .child(viaTagEl(activeScope, t, monoFont))
              .when(Boolean(endpoint), (e) => e
                .child(div().flex_none().font_family(monoFont).text_size(10.5).text_color(t.dim).opacity(0.6).child("·"))
                .child(div().min_w(0).truncate().font_family(monoFont).text_size(10.5).text_color(t.dim).child(endpoint)))
              .child(div().flex_none().font_family(monoFont).text_size(10.5).text_color(t.dim).opacity(0.6).child("·"))
              .child(div().flex_none().font_family(monoFont).text_size(10.5)
                .text_color(failInfo ? t.blocked : (isConnecting ? t.working : t.dim))
                .child(statusText)))));
        prevBottomHighlighted = isHovered;
      }

      if (disc?.status === "loading" && displayPending.length === 0 && primaryMachines.length <= 1) {
        out.push(h_flex().id(`relay-loading-${activeScope}`).h(28).px(10).gap(6).flex_none().items_center()
          .font_family(monoFont).text_size(10.5).text_color(t.dim)
          .child(`正在读取 ${activeScope} 的直连设备…`));
      } else if (disc?.status === "error" && disc.error) {
        out.push(h_flex().id(`relay-err-${activeScope}`).h(28).px(10).gap(6).flex_none().items_center().rounded(6)
          .cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.ensureScopeDiscovery(activeScope, cx, true, true);
          })
          .child(div().flex_1().min_w(0).truncate().font_family(monoFont).text_size(10.5).text_color(t.dim)
            .child(`${disc.error} · 点击重试`)));
      }
    }

    // Publish global shelf summary across ALL machines (direct + bridged) without polluting the Spaces list
    this.syncShelfMeta(globalShelvedEntries);

    return out;
  }

  build(t, collapsed, sp, width) {
    const ms = machines();
    const colors = { ...(shared("space.colors") ?? {}) };
    let changed = false;
    if (sp.length && this.machinesLoaded && ms.length && ms.every((m) => m.layout === "ready")
      && this.machines.every((m) => m.state === "connected" && ms.some((slot) => slot.name === m.name))) {
      const ids = new Set(sp.map((p) => p.id));
      for (const id of Object.keys(colors)) {
        if (ids.has(id)) continue;
        delete colors[id];
        changed = true;
      }
    }
    const counts = new Map(PALETTE.map(([token]) => [token, 0]));
    for (const color of Object.values(colors)) if (counts.has(color)) counts.set(color, counts.get(color) + 1);
    for (const p of sp) {
      if (colors[p.id] || p.name === "~") continue;
      let color = DEFAULT_COLOR;
      for (const [token, count] of counts) if (count < counts.get(color)) color = token;
      colors[p.id] = color;
      counts.set(color, counts.get(color) + 1);
      changed = true;
    }
    if (changed) setShared("space.colors", colors);

    const snap = this.snapshot(sp);
    if (this.filterMode !== "all" && this.filterMode !== "pending" && this.filterMode !== "working" && this.filterMode !== "recent") this.filterMode = "all";
    const attention = collapsed ? this.railAgentStrip(t, snap) : (this.filterMode !== "all" ? null : this.attentionStrip(t, snap));
    const listRows = !collapsed && this.filterMode !== "all"
      ? this.inboxRows(t, snap, colors)
      : this.grouped(t, collapsed, sp, ms, colors, snap, width);
    const dragDockBottom = !collapsed && this.filterMode === "all" ? this.dragDockBar(t) : null;

    return { snap, attention, rows: listRows, dragDockBottom };
  }

  // Backward-compatible wrapper if anything calls rows() directly
  rows(t, collapsed, sp, width = 268) {
    return this.build(t, collapsed, sp, width).rows;
  }
}
