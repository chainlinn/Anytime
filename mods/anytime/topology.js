// Anytime — Spatial Network Topology Canvas & Zero-Intrusion Ephemeral Grant UI.
//
// Mental model:
// - Displays A's live SSH/HC reachability tree left-to-right (This Mac -> Direct -> Bridged).
// - Existing permanent SSH edges render quietly as thin solid cubic Bezier curves.
// - Connecting any two nodes (drag-and-drop OR click-then-click) draws a live dashed
//   temporary bridge `X - - > Y` ("Allow X to access Y"), opening a compact bottom sheet
//   to configure either an ephemeral pickup window (`artifact` | `snapshot` | `service`)
//   or a single verified streaming `push`.
// - Every active grant displays a clickable frosted midpoint pill (`label · 08:42`) right
//   on its glowing arc; clicking opens the Edge Inspector for 1-click safe command copy
//   (`curl --noproxy '*' -K -`) or instant wire-snip revocation.

import { PathBuilder, div, svg } from "gpui-kit";
import { h_flex, v_flex, TextareaState, Textarea } from "gpui-base";
import {
  checking, closeOverlay, machines, panes, settings, shared, spaces, window,
} from "herdr";
import { readAllLocalMachines, resolveRelayRoute } from "./relay.js";
import {
  activeGrants, allGrants, describeGrantTopology, fetchGrantToken,
  formatSafeConsumerSnippet, openGrant, pushTransfer, refreshGrants,
  revokeAllGrants, revokeGrant,
} from "./grant.js";

const MOD = "anytime";
const I = (name) => `mods/${MOD}/icons/${name}.svg`;
const C = (name) => `mods/workspace-chrome/${name}.svg`;

export const TOPOLOGY_WIDTH = 820;
export const TOPOLOGY_HEIGHT = 536;
const HEADER_HEIGHT = 46;
const NODE_W = 166;
const NODE_H_NORMAL = 48;
const NODE_H_COMPACT = 42;

function luminance(hex) {
  if (typeof hex !== "string" || !/^#[0-9a-f]{6}$/i.test(hex)) return 0.2;
  const [r, g, b] = [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function hex6(hex, fallback = "#888888") {
  if (typeof hex !== "string") return fallback;
  const m = hex.trim().match(/^#([0-9a-f]{6})/i);
  return m ? `#${m[1]}` : fallback;
}

function mixHex(a, b, ratio) {
  const ha = hex6(a, "#111317");
  const hb = hex6(b, "#111317");
  const k = Math.max(0, Math.min(1, ratio));
  const ch = (i) => {
    const va = parseInt(ha.slice(i, i + 2), 16);
    const vb = parseInt(hb.slice(i, i + 2), 16);
    return Math.round(va + (vb - va) * k).toString(16).padStart(2, "0");
  };
  return `#${ch(1)}${ch(3)}${ch(5)}`;
}

function formatCountdown(sec) {
  const s = Math.max(0, Math.floor(sec ?? 0));
  const mm = String(Math.floor(s / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

function formatBytes(bytes) {
  const n = Number(bytes ?? 0);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function cleanEndpoint(target) {
  if (!target) return "";
  return String(target).replace(/^ssh:\/\//, "").replace(/^[^@]+@/, "").trim();
}

function buildArrowheadPath(ex, ey, c2x, c2y, size = 7.5, halfW = 3.8) {
  let dx = ex - c2x;
  let dy = ey - c2y;
  const len = Math.hypot(dx, dy);
  if (len < 0.001) { dx = 1; dy = 0; } else { dx /= len; dy /= len; }
  const px = -dy;
  const py = dx;
  const bx = ex - dx * size;
  const by = ey - dy * size;
  return PathBuilder.fill()
    .add_polygon([
      [ex, ey],
      [bx + px * halfW, by + py * halfW],
      [bx - px * halfW, by - py * halfW],
    ], true)
    .build();
}

function cubicMidpoint(sx, sy, c1x, c1y, c2x, c2y, ex, ey) {
  return {
    x: 0.125 * sx + 0.375 * c1x + 0.375 * c2x + 0.125 * ex,
    y: 0.125 * sy + 0.375 * c1y + 0.375 * c2y + 0.125 * ey,
  };
}

// Compute a clean, non-overlapping cubic Bezier arc between consumer node `from` and provider node `to`.
function computeGrantArc(from, to, slotIndex = 0, canvasW = TOPOLOGY_WIDTH, canvasH = 470) {
  const sameCol = from.col === to.col;
  if (sameCol) {
    // Curve cleanly outward to the right flank (col 2) or left/right flank (col 1)
    const dir = from.col === 2 ? -1 : 1;
    const sx = dir === 1 ? from.x + from.w : from.x;
    const sy = from.cy;
    const ex = dir === 1 ? to.x + to.w : to.x;
    const ey = to.cy;
    const arch = 56 + slotIndex * 24;
    const c1x = sx + dir * arch;
    const c2x = ex + dir * arch;
    const mid = cubicMidpoint(sx, sy, c1x, sy, c2x, ey, ex, ey);
    return { sx, sy, ex, ey, c1x, c1y: sy, c2x, c2y: ey, mid };
  }

  // Cross-column arc: bow gracefully above the tree (or below if both nodes live near bottom)
  const avgY = (from.cy + to.cy) / 2;
  const goBelow = avgY > canvasH * 0.62 && slotIndex % 2 === 1;
  if (!goBelow) {
    const sx = from.cx;
    const sy = from.y;
    const ex = to.cx;
    const ey = to.y;
    const lift = 46 + slotIndex * 26;
    const topY = Math.max(18, Math.min(sy, ey) - lift);
    const c1x = sx + (ex - sx) * 0.18;
    const c2x = ex - (ex - sx) * 0.18;
    const mid = cubicMidpoint(sx, sy, c1x, topY, c2x, topY, ex, ey);
    return { sx, sy, ex, ey, c1x, c1y: topY, c2x, c2y: topY, mid };
  }
  const sx = from.cx;
  const sy = from.y + from.h;
  const ex = to.cx;
  const ey = to.y + to.h;
  const drop = 44 + slotIndex * 24;
  const botY = Math.min(canvasH - 18, Math.max(sy, ey) + drop);
  const c1x = sx + (ex - sx) * 0.18;
  const c2x = ex - (ex - sx) * 0.18;
  const mid = cubicMidpoint(sx, sy, c1x, botY, c2x, botY, ex, ey);
  return { sx, sy, ex, ey, c1x, c1y: botY, c2x, c2y: botY, mid };
}

export class TopologyOverlay {
  constructor(overlayId, cx, preselect = null) {
    this.overlayId = overlayId;
    this.closed = false;

    // Interactive graph states
    this.hcMachines = [];
    this.linkSource = preselect || null; // machine key ("local" | machine name) when click-linking
    this.drag = null; // { from, startX, startY, curX, curY, moved }
    this.hoverNode = null;
    this.hoverGrantId = null;
    this.cursor = null; // { x, y } inside canvas

    // Bottom sheet mode:
    //   draft: { consumer, provider, mode: "grant"|"push", kind: "artifact"|"snapshot"|"service",
    //            ttlSec, maxUses, paneAddr, overwrite, methods: "GET"|"POST"|"GET+POST" }
    //   selectedGrantId: string (inspect active grant)
    this.draft = null;
    this.selectedGrantId = null;

    // Feedback / async state
    this.busy = false;
    this.error = "";
    this.notice = "";
    this.copiedGrantId = null;
    this.copiedGen = 0;

    // Native single-line Textareas for the compact configuration sheet
    this.pathInput = TextareaState.new({ placeholder: "文件绝对路径（支持从 Finder 直接拖入）", rows: 1 });
    this.pathInput.set_auto_grow(1, 1);
    this.pathInput.set_soft_wrap(false);

    this.destPathInput = TextareaState.new({ placeholder: "目标机器写入路径（如 /tmp/file.bin）", rows: 1 });
    this.destPathInput.set_auto_grow(1, 1);
    this.destPathInput.set_soft_wrap(false);

    this.portInput = TextareaState.new({ placeholder: "8080", rows: 1 });
    this.portInput.set_auto_grow(1, 1);
    this.portInput.set_soft_wrap(false);

    this.servicePathInput = TextareaState.new({ placeholder: "/v1/messages", rows: 1 });
    this.servicePathInput.set_auto_grow(1, 1);
    this.servicePathInput.set_soft_wrap(false);

    this.snapshotTextInput = TextareaState.new({ placeholder: "输入要共享的文本片段，或上方点选活跃窗口…", rows: 1 });
    this.snapshotTextInput.set_auto_grow(1, 2);
    this.snapshotTextInput.set_soft_wrap(true);

    if (checking()) return;

    // Initial sync with live hc machines + hub daemon (non-auto-starting, instant when idle)
    cx.timer.after(20, (cx) => {
      if (this.closed) return;
      cx.spawn(async (cx) => {
        const [ms] = await Promise.all([readAllLocalMachines(), refreshGrants()]);
        if (Array.isArray(ms)) this.hcMachines = ms;
        if (!this.closed) cx.notify();
      });
    });

    // 1s live countdown & daemon refresh strictly while overlay stays open
    cx.timer.every(1000, (cx) => {
      if (this.closed) return;
      const live = activeGrants();
      if (live.length > 0) {
        if (Math.floor(Date.now() / 1000) % 3 === 0) {
          cx.spawn(async (cx) => {
            await refreshGrants();
            if (!this.closed) cx.notify();
          });
        } else {
          cx.notify();
        }
      }
    });
  }

  close() {
    this.closed = true;
    for (const inp of [this.pathInput, this.destPathInput, this.portInput, this.servicePathInput, this.snapshotTextInput]) {
      try { inp.release?.(); } catch {}
    }
  }

  machineDisplayName(key) {
    if (!key || key === "local") return window()?.platform === "macos" ? "This Mac" : "This computer";
    return key;
  }

  // Build deterministic 3-column node positions + permanent structural edges from live `hc` + `machines()` + `relay.js`
  buildGraph(canvasH) {
    const slots = (machines() ?? []).filter((m) => m && m.name && !m.temporary);
    const slotByName = new Map(slots.map((s) => [s.name, s]));
    const hcList = Array.isArray(this.hcMachines) ? this.hcMachines.filter((m) => m && m.name && !m.temporary) : [];
    const hcByName = new Map(hcList.map((m) => [m.name, m]));

    // Union of Herdr slots and live hc machines so endpoints & connection state are exact
    const names = new Set([...slotByName.keys(), ...hcByName.keys()]);
    const allM = [...names].map((name) => {
      const slot = slotByName.get(name) ?? null;
      const hcInfo = hcByName.get(name) ?? null;
      const connected = hcInfo
        ? hcInfo.state === "connected"
        : (slot ? slot.layout !== "unavailable" : false);
      return {
        name,
        target: hcInfo?.target ?? slot?.target ?? "",
        host: hcInfo?.host ?? slot?.host ?? "",
        via: Boolean(hcInfo?.via ?? slot?.via),
        id: hcInfo?.id ?? slot?.id ?? null,
        connected,
      };
    });

    const direct = [];
    const bridged = [];

    for (const m of allM) {
      const route = resolveRelayRoute(m.name, m, allM);
      if (route && route.parentName) {
        bridged.push({ machine: m, route });
      } else {
        direct.push({ machine: m, route: null });
      }
    }

    direct.sort((a, b) => {
      const ac = a.machine.connected ? 0 : 1;
      const bc = b.machine.connected ? 0 : 1;
      return ac - bc || a.machine.name.localeCompare(b.machine.name);
    });

    const directIndex = new Map(direct.map((d, i) => [d.machine.name, i]));
    bridged.sort((a, b) => {
      const pa = directIndex.get(a.route.parentName) ?? 99;
      const pb = directIndex.get(b.route.parentName) ?? 99;
      if (pa !== pb) return pa - pb;
      const ac = a.machine.connected ? 0 : 1;
      const bc = b.machine.connected ? 0 : 1;
      return ac - bc || a.machine.name.localeCompare(b.machine.name);
    });

    const maxColCount = Math.max(1, direct.length, bridged.length);
    const nodeH = maxColCount >= 5 || (canvasH < 340 && maxColCount >= 4) ? NODE_H_COMPACT : NODE_H_NORMAL;
    const hasBridged = bridged.length > 0;
    const colX = hasBridged ? [34, 316, 616] : [110, 490, 616];

    const placeCol = (count, colIdx) => {
      if (count <= 0) return [];
      const topPad = 56;
      const bottomPad = 24;
      const avail = Math.max(nodeH, canvasH - topPad - bottomPad);
      const maxGap = Math.min(28, Math.max(8, (avail - count * nodeH) / Math.max(1, count - 1)));
      const totalH = count * nodeH + Math.max(0, count - 1) * maxGap;
      const startY = topPad + Math.max(0, (avail - totalH) / 2);
      return Array.from({ length: count }, (_, i) => {
        const x = colX[colIdx];
        const y = startY + i * (nodeH + maxGap);
        return { x, y, w: NODE_W, h: nodeH, cx: x + NODE_W / 2, cy: y + nodeH / 2, col: colIdx };
      });
    };

    const nodes = [];
    const byKey = new Map();

    // Column 0: This Mac (Hub)
    const rootPos = placeCol(1, 0)[0];
    const localNode = {
      key: "local",
      label: this.machineDisplayName("local"),
      subtitle: "本机中枢",
      icon: "local",
      connected: true,
      parentKey: null,
      rttMs: null,
      ...rootPos,
    };
    nodes.push(localNode);
    byKey.set("local", localNode);

    // Column 1: Direct SSH / HC machines
    const col1Pos = placeCol(direct.length, 1);
    direct.forEach(({ machine: m }, idx) => {
      const ep = cleanEndpoint(m.target) || m.host || "";
      const node = {
        key: m.name,
        label: m.name,
        subtitle: ep || "直连 SSH",
        icon: "vps",
        connected: m.connected,
        parentKey: "local",
        rttMs: null,
        ...col1Pos[idx],
      };
      nodes.push(node);
      byKey.set(node.key, node);
    });

    // Column 2: Bridged downstream machines
    const col2Pos = placeCol(bridged.length, 2);
    bridged.forEach(({ machine: m, route }, idx) => {
      const ep = cleanEndpoint(route.displayEndpoint) || m.host || "";
      const parentKey = byKey.has(route.parentName) ? route.parentName : "local";
      const node = {
        key: m.name,
        label: m.name,
        subtitle: ep || `经 ${route.parentName}`,
        icon: "relay",
        connected: m.connected,
        parentKey,
        jumpName: route.parentName,
        ...col2Pos[idx],
      };
      nodes.push(node);
      byKey.set(node.key, node);
    });

    // Permanent structural SSH/HC edges
    const structuralEdges = [];
    for (const n of nodes) {
      if (!n.parentKey) continue;
      const p = byKey.get(n.parentKey);
      if (!p) continue;
      p.hasChildren = true;
      structuralEdges.push({ from: p, to: n, connected: p.connected && n.connected });
    }

    return { nodes, byKey, structuralEdges };
  }

  // Collect live panes belonging to `machineKey` ("local" or machine name) for Snapshot picker
  panesOnMachine(machineKey) {
    const allSpaces = spaces() ?? [];
    const spaceById = new Map(allSpaces.map((s) => [s.id, s]));
    const want = machineKey === "local" ? null : machineKey;
    const out = [];
    for (const p of panes() ?? []) {
      if (!p?.terminal) continue;
      const pm = p.machine ?? null;
      if (pm !== want) continue;
      const sp = spaceById.get(p.space);
      const addr = pm ? `${pm}/${p.terminal}` : p.terminal;
      const title = p.name || p.program?.name || p.terminal;
      out.push({ addr, title, spaceName: sp?.name ?? "", isAgent: Boolean(p.program?.agent) });
    }
    return out.slice(0, 8);
  }

  beginDraft(consumerKey, providerKey, cx, prefillPath = null) {
    if (!consumerKey || !providerKey || consumerKey === providerKey) return;
    this.linkSource = null;
    this.drag = null;
    this.selectedGrantId = null;
    this.error = "";
    this.notice = "";
    const providerPanes = this.panesOnMachine(providerKey);
    this.draft = {
      consumer: consumerKey,
      provider: providerKey,
      mode: "grant", // "grant" | "push"
      kind: "artifact", // "artifact" | "snapshot" | "service"
      ttlSec: 600,
      maxUses: 32,
      paneAddr: providerPanes[0]?.addr ?? "",
      overwrite: false,
      methods: "GET",
    };
    if (prefillPath) {
      this.pathInput.set_value(prefillPath);
    }
    cx.notify();
  }

  flipDraft(cx) {
    if (!this.draft) return;
    const { consumer, provider } = this.draft;
    this.draft.consumer = provider;
    this.draft.provider = consumer;
    const nextPanes = this.panesOnMachine(this.draft.provider);
    this.draft.paneAddr = nextPanes[0]?.addr ?? "";
    this.error = "";
    cx.notify();
  }

  handleNodeMouseDown(node, e, cx) {
    cx.stop_propagation();
    if (!node.connected) return;
    const lp = e?.local_position ?? { x: node.w / 2, y: node.h / 2 };
    const startX = node.x + lp.x;
    const startY = node.y + lp.y;
    this.drag = {
      from: node.key,
      startX,
      startY,
      curX: startX,
      curY: startY,
      moved: false,
    };
    this.cursor = { x: startX, y: startY };
    cx.notify();
  }

  hitTestNode(x, y, nodes) {
    for (const n of nodes) {
      if (x >= n.x - 6 && x <= n.x + n.w + 6 && y >= n.y - 6 && y <= n.y + n.h + 6) {
        return n;
      }
    }
    return null;
  }

  handleCanvasMouseMove(e, cx, nodes) {
    const lp = e?.local_position;
    if (!lp) return;
    const needTrack = Boolean(this.drag || this.linkSource);
    if (!needTrack) return;
    this.cursor = { x: lp.x, y: lp.y };
    if (this.drag) {
      const dist = Math.hypot(lp.x - this.drag.startX, lp.y - this.drag.startY);
      if (dist > 7) this.drag.moved = true;
      this.drag.curX = lp.x;
      this.drag.curY = lp.y;
    }
    const hit = this.hitTestNode(lp.x, lp.y, nodes);
    this.hoverNode = hit?.key ?? null;
    cx.notify();
  }

  handleCanvasMouseUp(cx, nodes) {
    if (!this.drag) return;
    const d = this.drag;
    this.drag = null;
    const hit = this.cursor ? this.hitTestNode(this.cursor.x, this.cursor.y, nodes) : null;

    if (d.moved) {
      if (hit && hit.connected && hit.key !== d.from) {
        this.beginDraft(d.from, hit.key, cx);
      } else {
        cx.notify();
      }
      return;
    }

    // Crisp click-then-click flow
    if (!this.linkSource) {
      this.linkSource = d.from;
      this.selectedGrantId = null;
      this.draft = null;
      this.error = "";
      this.notice = "";
      cx.notify();
    } else if (this.linkSource === d.from) {
      this.linkSource = null;
      cx.notify();
    } else {
      this.beginDraft(this.linkSource, d.from, cx);
    }
  }

  submitDraft(cx) {
    if (!this.draft || this.busy) return;
    const d = { ...this.draft };
    this.error = "";
    this.notice = "";

    if (d.mode === "push") {
      const destPath = (this.destPathInput.content()?.text ?? "").trim();
      if (!destPath) {
        this.error = "请填写目标机器的写入路径（例如 /tmp/artifact.bin）";
        cx.notify();
        return;
      }
      let source;
      if (d.kind === "snapshot") {
        const customText = (this.snapshotTextInput.content()?.text ?? "").trim();
        if (customText) {
          source = { machine: d.provider, kind: "snapshot", text: customText };
        } else if (d.paneAddr) {
          source = { machine: d.provider, kind: "snapshot", pane: d.paneAddr, lines: 120 };
        } else {
          this.error = "请选择一个活跃窗口或输入文本快照";
          cx.notify();
          return;
        }
      } else {
        const srcPath = (this.pathInput.content()?.text ?? "").trim();
        if (!srcPath) {
          this.error = "请填写源文件路径（支持从 Finder 直接拖入）";
          cx.notify();
          return;
        }
        source = { machine: d.provider, kind: "file", path: srcPath };
      }

      this.busy = true;
      cx.notify();
      cx.spawn(async (cx) => {
        try {
          const resp = await pushTransfer({
            source,
            dest: { machine: d.consumer, path: destPath },
            overwrite: d.overwrite,
          });
          if (this.closed) return;
          if (!resp.ok) {
            this.error = resp.error || "推送失败";
          } else {
            this.draft = null;
            this.notice = `已校验推送 ${formatBytes(resp.bytes)} → ${this.machineDisplayName(d.consumer)}:${resp.dest?.path ?? destPath}（sha256 ${String(resp.sha256 || "").slice(0, 10)}）`;
          }
        } finally {
          this.busy = false;
          if (!this.closed) cx.notify();
        }
      });
      return;
    }

    // Tier 2: Open Ephemeral Pickup Window
    const opts = {
      consumer: d.consumer,
      provider: d.provider,
      kind: d.kind,
      ttlSec: d.ttlSec,
      maxUses: d.maxUses,
    };

    if (d.kind === "artifact") {
      const p = (this.pathInput.content()?.text ?? "").trim();
      if (!p) {
        this.error = "请填写要共享的文件路径（支持从 Finder 拖入）";
        cx.notify();
        return;
      }
      opts.path = p;
    } else if (d.kind === "snapshot") {
      const customText = (this.snapshotTextInput.content()?.text ?? "").trim();
      if (customText) {
        opts.text = customText;
      } else if (d.paneAddr) {
        opts.pane = d.paneAddr;
        opts.lines = 120;
      } else {
        this.error = "请选择一个窗口快照或输入共享文本";
        cx.notify();
        return;
      }
    } else if (d.kind === "service") {
      const port = Number((this.portInput.content()?.text ?? "").trim());
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        this.error = "请填写有效端口号（1~65535）";
        cx.notify();
        return;
      }
      const sp = (this.servicePathInput.content()?.text ?? "").trim();
      if (!sp || !sp.startsWith("/") || sp.includes("..")) {
        this.error = "请明确填写允许的路径前缀（须以 / 开头，如 /v1/messages）";
        cx.notify();
        return;
      }
      opts.servicePort = port;
      opts.allowedPaths = [sp];
      opts.allowedMethods = d.methods === "GET+POST" ? ["GET", "POST"] : [d.methods];
    }

    this.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const resp = await openGrant(opts);
        if (this.closed) return;
        if (!resp.ok) {
          this.error = resp.error || "开启临时链路失败";
        } else {
          this.draft = null;
          this.selectedGrantId = resp.grant?.grantId ?? null;
          // Do NOT silently place bearer credentials onto the OS clipboard; require explicit user click!
          this.notice = `临时链路已就绪（${resp.grant?.remoteEndpoint ?? ""}），点击下方「复制拉取命令」按需获取凭证`;
        }
      } finally {
        this.busy = false;
        if (!this.closed) cx.notify();
      }
    });
  }

  copyGrantSnippet(grant, cx) {
    if (!grant?.grantId || this.busy) return;
    this.error = "";
    cx.spawn(async (cx) => {
      const bundle = await fetchGrantToken(grant.grantId);
      if (this.closed) return;
      if (!bundle.ok) {
        this.error = bundle.error || "获取授权命令失败";
        cx.notify();
        return;
      }
      const snippet = formatSafeConsumerSnippet(bundle, grant.kind === "artifact" ? grant.filename : null);
      if (snippet) {
        cx.write_to_clipboard(snippet);
        this.copiedGrantId = grant.grantId;
        const gen = ++this.copiedGen;
        cx.timer.after(2000, (cx) => {
          if (!this.closed && this.copiedGen === gen) {
            this.copiedGrantId = null;
            cx.notify();
          }
        });
      }
      cx.notify();
    });
  }

  snipGrant(grantId, cx) {
    // Emergency revoke must NEVER be blocked by `this.busy` (e.g. during a slow open)
    if (!grantId) return;
    this.error = "";
    cx.notify();
    cx.spawn(async (cx) => {
      const resp = await revokeGrant(grantId);
      if (this.closed) return;
      if (!resp?.ok) {
        this.error = resp?.error || "断开链路失败";
      } else {
        const ts = resp.grant?.transportState;
        this.notice = ts === "cleaned"
          ? "A 侧授权已即刻吊销 · 本地通道进程已清理"
          : "A 侧授权已即刻吊销 · 远端清理状态待超时自动回收";
        if (this.selectedGrantId === grantId) this.selectedGrantId = null;
      }
      cx.notify();
    });
  }

  snipAllGrants(cx) {
    // Emergency revoke-all must ALWAYS execute regardless of `this.busy` and check authoritative `resp.ok`
    this.error = "";
    cx.notify();
    cx.spawn(async (cx) => {
      const resp = await revokeAllGrants();
      if (this.closed) return;
      if (!resp?.ok) {
        this.error = resp?.error || "全部断开失败，请检查本地守护进程状态";
      } else {
        this.selectedGrantId = null;
        this.notice = "已全部收回生效中的临时授权链路";
      }
      cx.notify();
    });
  }

  renderNodeCard(t, node, dark, fgHex, accentHex, monoFont, activeLinkFrom) {
    const isSource = activeLinkFrom === node.key;
    const isDraftConsumer = this.draft?.consumer === node.key;
    const isDraftProvider = this.draft?.provider === node.key;
    const isHovered = this.hoverNode === node.key;
    const isCandidate = Boolean(activeLinkFrom && activeLinkFrom !== node.key && node.connected);
    const highlighted = isSource || isDraftConsumer || isDraftProvider || (isCandidate && isHovered);

    const cardBg = highlighted
      ? mixHex(dark ? t.popover : t.raised, t.accent, dark ? 0.16 : 0.10)
      : (dark ? mixHex(t.popover, t.selected, 0.25) : t.raised);
    const borderCol = isSource || isDraftConsumer
      ? t.accent
      : isDraftProvider
        ? t.done
        : (isCandidate && isHovered)
          ? hex6(t.accent) + "aa"
          : (dark ? fgHex + "14" : fgHex + "18");

    const dotCol = node.connected ? t.done : t.dim;
    const badgeText = isSource
      ? "起点"
      : isDraftConsumer
        ? "访问方"
        : isDraftProvider
          ? "提供方"
          : null;
    const badgeCol = isDraftProvider ? t.done : t.accent;

    return v_flex()
      .id(`topo-node-${node.key}`)
      .absolute()
      .left(node.x)
      .top(node.y)
      .w(node.w)
      .h(node.h)
      .px(10.5)
      .justify_center()
      .gap(2.5)
      .rounded(11)
      .bg(cardBg)
      .border_1()
      .border_color(borderCol)
      .when(!dark, (el) => el.shadow_xs())
      .when(!node.connected, (el) => el.opacity(0.42))
      .when(node.connected, (el) => el.cursor_pointer())
      .tooltip(node.connected
        ? (activeLinkFrom && activeLinkFrom !== node.key
          ? `点击建立：${this.machineDisplayName(activeLinkFrom)} → ${node.label}`
          : `拖曳或点击 ${node.label} 发起临时链路（也可直接拖入本机文件）`)
        : `${node.label} 当前离线`)
      .on_hover((over, cx) => {
        if (over) this.hoverNode = node.key;
        else if (this.hoverNode === node.key) this.hoverNode = null;
        cx.notify();
      })
      .on_mouse_down("left", (e, cx) => this.handleNodeMouseDown(node, e, cx))
      .on_drop((e, cx) => {
        const dropped = e?.paths?.[0];
        if (!dropped || !node.connected) return;
        // Dropping a local Finder file onto a remote node opens a grant/push from local -> that node!
        if (node.key !== "local") {
          this.beginDraft(node.key, "local", cx, dropped);
        } else if (this.draft) {
          this.pathInput.set_value(dropped);
          cx.notify();
        }
      })
      .when(node.col > 0, (el) => el.child(div()
        .absolute().left(-3).top(node.h / 2 - 2.5).size(5).rounded_full()
        .bg(node.connected ? (dark ? mixHex(t.background, t.foreground, 0.32) : mixHex(t.raised, t.foreground, 0.28)) : fgHex + "14")))
      .when(node.hasChildren, (el) => el.child(div()
        .absolute().right(-3).top(node.h / 2 - 2.5).size(5).rounded_full()
        .bg(node.connected ? (dark ? mixHex(t.background, t.foreground, 0.32) : mixHex(t.raised, t.foreground, 0.28)) : fgHex + "14")))
      .child(h_flex().gap(6).items_center().min_w(0)
        .child(svg(I(node.icon)).size(13).flex_none().text_color(highlighted ? t.accent : t.muted))
        .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(t.foreground).child(node.label))
        .when(Boolean(badgeText), (el) => el.child(div()
          .flex_none().px(5).py(0.5).rounded_full().bg(hex6(badgeCol) + "22")
          .text_size(9.5).font_medium().text_color(badgeCol).child(badgeText)))
        .when(!badgeText, (el) => el.child(div().size(5.5).rounded_full().flex_none().bg(dotCol))))
      .child(div()
        .min_w(0)
        .truncate()
        .font_family(monoFont)
        .text_size(10)
        .text_color(t.dim)
        .child(node.subtitle));
  }

  renderDraftSheet(t, dark, fgHex, accentHex, monoFont) {
    const d = this.draft;
    if (!d) return null;
    const topo = describeGrantTopology(d.consumer, d.provider, machines());
    const consumerLabel = this.machineDisplayName(d.consumer);
    const providerLabel = this.machineDisplayName(d.provider);
    const isPush = d.mode === "push";
    const providerPanes = d.kind === "snapshot" ? this.panesOnMachine(d.provider) : [];

    const segBtn = (id, label, on, onClick) => div()
      .id(id)
      .h(22)
      .px(8)
      .rounded(6)
      .flex()
      .items_center()
      .cursor_pointer()
      .text_size(11)
      .when(on, (el) => el.bg(dark ? t.selected : t.raised).text_color(t.foreground).font_medium().border_1().border_color(dark ? fgHex + "18" : t.border))
      .when(!on, (el) => el.text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.muted)))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(onClick)
      .child(label);

    const chipBtn = (id, label, on, onClick) => div()
      .id(id)
      .h(22)
      .px(7.5)
      .rounded_full()
      .flex()
      .items_center()
      .cursor_pointer()
      .text_size(10.5)
      .when(on, (el) => el.bg(accentHex + "22").border_1().border_color(accentHex + "55").text_color(t.accent).font_medium())
      .when(!on, (el) => el.bg(fgHex + "07").border_1().border_color("#00000000").text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(onClick)
      .child(label);

    const inputBox = (state, flexW = true, fixedW = null) => div()
      .when(flexW, (el) => el.flex_1().min_w(0))
      .when(Boolean(fixedW), (el) => el.w(fixedW).flex_none())
      .h(28)
      .px(9)
      .rounded(7)
      .border_1()
      .border_color(t.border)
      .bg(dark ? t.surface : t.chrome)
      .flex()
      .items_center()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(Textarea.new(state).w_full().min_w(0).text_size(11.5).text_color(t.foreground));

    return v_flex()
      .id("topo-draft-sheet")
      .flex_none()
      .h(168)
      .px(16)
      .py(11)
      .gap(8)
      .bg(t.background)
      .border_t(1)
      .border_color(t.border)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_drop((e, cx) => {
        const dropped = e?.paths?.[0];
        if (!dropped) return;
        this.draft.kind = "artifact";
        this.pathInput.set_value(dropped);
        cx.notify();
      })
      // Row 0: Natural-language intent + Flip + Mode toggle + Trust note
      .child(h_flex().gap(8).items_center()
        .child(h_flex().gap(6).items_center().min_w(0)
          .child(div().text_size(12.5).font_semibold().text_color(t.foreground)
            .child(isPush ? `推送文件到 ${consumerLabel}` : `允许 ${consumerLabel} 访问 ${providerLabel}`))
          .child(div()
            .id("topo-draft-flip")
            .h(20).px(6).rounded(5).flex().items_center().cursor_pointer()
            .bg(fgHex + "09").text_size(10.5).text_color(t.muted)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip("反转访问方向")
            .on_click((_e, cx) => this.flipDraft(cx))
            .child("⇄")))
        .child(h_flex().gap(2).p(2).rounded(7.5).bg(dark ? t.surface : t.chrome).items_center()
          .child(segBtn("topo-mode-grant", "临时取件窗", !isPush, (_e, cx) => {
            this.draft.mode = "grant";
            this.error = "";
            cx.notify();
          }))
          .child(segBtn("topo-mode-push", "单次推送", isPush, (_e, cx) => {
            this.draft.mode = "push";
            if (this.draft.kind === "service") this.draft.kind = "artifact";
            this.error = "";
            cx.notify();
          })))
        .child(div().flex_1())
        .child(div().truncate().text_size(10.5).text_color(t.dim).child(topo.trustNote))
        .child(div()
          .id("topo-draft-cancel")
          .size(22).rounded_full().flex().items_center().justify_center().cursor_pointer()
          .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.draft = null; this.error = ""; cx.notify(); })
          .child(svg(I("x")).size(10))))
      // Row 1: Resource kind selector + inline input
      .child(h_flex().gap(7).items_center()
        .child(chipBtn("topo-kind-art", "文件", d.kind === "artifact", (_e, cx) => { this.draft.kind = "artifact"; this.error = ""; cx.notify(); }))
        .child(chipBtn("topo-kind-snap", "窗口快照", d.kind === "snapshot", (_e, cx) => { this.draft.kind = "snapshot"; this.error = ""; cx.notify(); }))
        .when(!isPush, (el) => el.child(chipBtn("topo-kind-svc", "本机端口", d.kind === "service", (_e, cx) => { this.draft.kind = "service"; this.error = ""; cx.notify(); })))
        .when(d.kind === "artifact", (el) => el.child(inputBox(this.pathInput, true)))
        .when(d.kind === "snapshot", (el) => el
          .when(providerPanes.length > 0, (r) => r.child(h_flex().gap(4).items_center().flex_none().children(providerPanes.slice(0, 3).map((p) => chipBtn(
            `topo-pane-${p.addr}`,
            p.title.slice(0, 14),
            d.paneAddr === p.addr,
            (_e, cx) => { this.draft.paneAddr = p.addr; this.snapshotTextInput.set_value(""); cx.notify(); },
          )))))
          .child(inputBox(this.snapshotTextInput, true)))
        .when(d.kind === "service", (el) => el
          .child(inputBox(this.portInput, false, 84))
          .child(inputBox(this.servicePathInput, true))
          .child(chipBtn("topo-m-get", "GET", d.methods === "GET", (_e, cx) => { this.draft.methods = "GET"; cx.notify(); }))
          .child(chipBtn("topo-m-post", "POST", d.methods === "POST", (_e, cx) => { this.draft.methods = "POST"; cx.notify(); }))
          .child(chipBtn("topo-m-both", "GET+POST", d.methods === "GET+POST", (_e, cx) => { this.draft.methods = "GET+POST"; cx.notify(); }))))
      // Row 2: Policy controls (TTL + Quota OR Push destination) + Submit CTA
      .child(h_flex().gap(8).items_center()
        .when(!isPush, (el) => el
          .child(div().text_size(10.5).text_color(t.dim).child("有效期"))
          .child(chipBtn("topo-ttl-5", "5m", d.ttlSec === 300, (_e, cx) => { this.draft.ttlSec = 300; cx.notify(); }))
          .child(chipBtn("topo-ttl-15", "15m", d.ttlSec === 900, (_e, cx) => { this.draft.ttlSec = 900; cx.notify(); }))
          .child(chipBtn("topo-ttl-30", "30m", d.ttlSec === 1800, (_e, cx) => { this.draft.ttlSec = 1800; cx.notify(); }))
          .child(div().w(1).h(12).mx(2).bg(t.border))
          .child(div().text_size(10.5).text_color(t.dim).child("次数"))
          .child(chipBtn("topo-use-1", "1 次", d.maxUses === 1, (_e, cx) => { this.draft.maxUses = 1; cx.notify(); }))
          .child(chipBtn("topo-use-32", "32 次", d.maxUses === 32, (_e, cx) => { this.draft.maxUses = 32; cx.notify(); }))
          .child(div().flex_1()))
        .when(isPush, (el) => el
          .child(div().flex_none().text_size(10.5).text_color(t.dim).child("写入路径"))
          .child(inputBox(this.destPathInput, true))
          .child(chipBtn("topo-push-ow", d.overwrite ? "✓ 允许覆盖" : "不覆盖已有", d.overwrite, (_e, cx) => {
            this.draft.overwrite = !this.draft.overwrite;
            cx.notify();
          })))
        .child(h_flex()
          .id("topo-draft-submit")
          .h(28)
          .px(13)
          .gap(6)
          .rounded(7.5)
          .flex_none()
          .items_center()
          .justify_center()
          .cursor_pointer()
          .bg(this.busy ? t.hover : t.accent)
          .text_size(11.5)
          .font_semibold()
          .text_color(this.busy ? t.dim : t.accent_foreground)
          .hover((s) => s.opacity(0.9))
          .on_click((_e, cx) => this.submitDraft(cx))
          .when(this.busy, (b) => b.child(svg(C("spinner")).size(11).text_color(t.dim).spin(900)))
          .child(this.busy ? "建立中…" : (isPush ? "校验并推送" : "开启临时链路"))))
      // Optional inline error whisper
      .when(Boolean(this.error), (el) => el.child(div()
        .truncate().text_size(10.5).text_color(t.blocked).child(this.error)));
  }

  renderInspectorSheet(t, grant, dark, fgHex, accentHex, monoFont) {
    if (!grant) return null;
    const consumerLabel = this.machineDisplayName(grant.consumer?.machine);
    const providerLabel = this.machineDisplayName(grant.provider?.machine);
    const remSec = Math.max(0, Math.floor((grant.expiresAt - Date.now()) / 1000));
    const lowTime = remSec <= 60;
    const tone = lowTime ? t.working : t.done;
    const isCopied = this.copiedGrantId === grant.grantId;
    const viaJump = grant.consumer?.jumpName || grant.provider?.jumpName;
    const trustTag = viaJump ? `经 ${viaJump} 中转 · 0 残留回环` : "直连回环 · 无中间跳板";

    return v_flex()
      .id("topo-inspector-sheet")
      .flex_none()
      .h(116)
      .px(16)
      .py(12)
      .gap(8)
      .bg(t.background)
      .border_t(1)
      .border_color(t.border)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(h_flex().gap(8).items_center()
        .child(div().size(7).rounded_full().flex_none().bg(tone))
        .child(div().text_size(12.5).font_semibold().text_color(t.foreground)
          .child(`${consumerLabel} ──▶ ${providerLabel}`))
        .child(div().px(6.5).py(1).rounded_full().bg(fgHex + "09").font_family(monoFont)
          .text_size(10.5).text_color(t.muted).child(grant.label || grant.kind))
        .child(div().px(6.5).py(1).rounded_full().bg(hex6(tone) + "1a").font_family(monoFont)
          .text_size(10.5).font_medium().text_color(tone).child(`剩余 ${formatCountdown(remSec)}`))
        .child(div().flex_1())
        .child(div().text_size(10.5).text_color(t.dim).child(trustTag))
        .child(div()
          .id("topo-insp-close")
          .size(22).rounded_full().flex().items_center().justify_center().cursor_pointer()
          .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.selectedGrantId = null; cx.notify(); })
          .child(svg(I("x")).size(10))))
      .child(h_flex().gap(10).items_center()
        .child(h_flex().gap(12).items_center().flex_1().min_w(0).font_family(monoFont).text_size(11).text_color(t.muted)
          .when(Boolean(grant.remoteEndpoint), (el) => el.child(`入口 ${grant.remoteEndpoint}`))
          .child(`命中 ${grant.hits}/${grant.maxUses}`)
          .child(`已传 ${formatBytes(grant.bytesServed)}`)
          .when(Boolean(grant.sha256), (el) => el.child(`sha256 ${grant.sha256.slice(0, 10)}`)))
        .child(h_flex().gap(6).items_center().flex_none()
          .child(h_flex()
            .id("topo-insp-copy")
            .h(28).px(11).gap(5).rounded(7.5).items_center().cursor_pointer()
            .bg(isCopied ? hex6(t.done) + "22" : accentHex + "20")
            .border_1().border_color(isCopied ? hex6(t.done) + "55" : accentHex + "48")
            .text_size(11.5).font_medium().text_color(isCopied ? t.done : t.accent)
            .hover((s) => s.opacity(0.88))
            .tooltip("按需复制含一次性令牌的 curl -K - 命令（请注意剪贴板与终端历史安全）")
            .on_click((_e, cx) => this.copyGrantSnippet(grant, cx))
            .child(isCopied ? "已复制安全命令 ✓" : "复制拉取命令"))
          .child(h_flex()
            .id("topo-insp-snip")
            .h(28).px(11).gap(5).rounded(7.5).items_center().cursor_pointer()
            .bg(hex6(t.blocked) + "16")
            .border_1().border_color(hex6(t.blocked) + "44")
            .text_size(11.5).font_medium().text_color(t.blocked)
            .hover((s) => s.bg(hex6(t.blocked) + "28"))
            .on_click((_e, cx) => this.snipGrant(grant.grantId, cx))
            .child("剪断链路"))))
      .when(Boolean(this.error), (el) => el.child(div().truncate().text_size(10.5).text_color(t.blocked).child(this.error)));
  }

  render(t, cx) {
    const dark = luminance(t?.background) < 0.2;
    const monoFont = settings()?.font_family ?? "JetBrains Mono";
    const fgHex = hex6(t.foreground);
    const accentHex = hex6(t.accent);
    const canvasBg = dark
      ? mixHex(t.chrome, t.background, 0.30)
      : mixHex(t.chrome, t.surface, 0.35);

    const liveGrants = activeGrants();
    const selectedGrant = this.selectedGrantId
      ? (liveGrants.find((g) => g.grantId === this.selectedGrantId) ?? null)
      : null;
    if (this.selectedGrantId && !selectedGrant) this.selectedGrantId = null;

    const sheetH = this.draft ? 168 : (selectedGrant ? 116 : 0);
    const canvasH = TOPOLOGY_HEIGHT - HEADER_HEIGHT - sheetH;
    const { nodes, byKey, structuralEdges } = this.buildGraph(canvasH);
    const onlineCount = nodes.filter((n) => n.connected).length;
    const activeLinkFrom = this.drag?.moved ? this.drag.from : this.linkSource;

    // 1. Paint GPU vector layers: structural SSH edges, active grant arcs, draft/rubber-band wire
    const pathLayers = [];

    // 1a. Permanent structural SSH edges (quiet wireframe)
    const structColor = fgHex + (dark ? "28" : "30");
    const structOfflineColor = fgHex + (dark ? "10" : "14");
    for (const e of structuralEdges) {
      const x1 = e.from.x + e.from.w;
      const y1 = e.from.cy;
      const x2 = e.to.x;
      const y2 = e.to.cy;
      const c1x = x1 + (x2 - x1) * 0.45;
      const c2x = x1 + (x2 - x1) * 0.55;
      const col = e.connected ? structColor : structOfflineColor;
      const strokePath = PathBuilder.stroke(1.35)
        .move_to(x1, y1)
        .cubic_bezier_to(x2 - 5, y2, c1x, y1, c2x, y2)
        .build();
      const arrowPath = buildArrowheadPath(x2 - 1, y2, c2x, y2, 6, 3.1);
      pathLayers.push(globalThis.window.paint_path(strokePath, col).absolute().top(0).left(0).size_full());
      pathLayers.push(globalThis.window.paint_path(arrowPath, col).absolute().top(0).left(0).size_full());
    }

    // 1b. Active temporary grant arcs + midpoint countdown pills
    const grantPills = [];
    liveGrants.forEach((g, idx) => {
      const from = byKey.get(g.consumer?.machine);
      const to = byKey.get(g.provider?.machine);
      if (!from || !to) return;
      const arc = computeGrantArc(from, to, idx, TOPOLOGY_WIDTH, canvasH);
      const remSec = Math.max(0, Math.floor((g.expiresAt - Date.now()) / 1000));
      const isSelected = this.selectedGrantId === g.grantId;
      const isHovered = this.hoverGrantId === g.grantId;
      const tone = isSelected ? t.accent : (remSec <= 60 ? t.working : t.done);
      const strokePath = PathBuilder.stroke(isSelected || isHovered ? 2.4 : 1.9)
        .move_to(arc.sx, arc.sy)
        .cubic_bezier_to(arc.ex, arc.ey, arc.c1x, arc.c1y, arc.c2x, arc.c2y)
        .dash_array([6, 4])
        .build();
      const arrowPath = buildArrowheadPath(arc.ex, arc.ey, arc.c2x, arc.c2y, 8, 4.2);
      pathLayers.push(globalThis.window.paint_path(strokePath, tone).absolute().top(0).left(0).size_full());
      pathLayers.push(globalThis.window.paint_path(arrowPath, tone).absolute().top(0).left(0).size_full());

      const pillLabel = (g.label || g.kind || "grant").slice(0, 14);
      const pillW = 136;
      const pillH = 22;
      const px = Math.max(10, Math.min(TOPOLOGY_WIDTH - pillW - 10, arc.mid.x - pillW / 2));
      const py = Math.max(6, Math.min(canvasH - pillH - 6, arc.mid.y - pillH / 2));
      grantPills.push(h_flex()
        .id(`topo-grant-pill-${g.grantId}`)
        .absolute()
        .left(px)
        .top(py)
        .h(pillH)
        .px(8)
        .gap(5)
        .rounded_full()
        .items_center()
        .cursor_pointer()
        .bg(t.popover)
        .border_1()
        .border_color(hex6(tone) + (isSelected ? "bb" : "58"))
        .shadow_sm()
        .hover((s) => s.bg(t.selected))
        .on_hover((over, cx) => {
          if (over) this.hoverGrantId = g.grantId;
          else if (this.hoverGrantId === g.grantId) this.hoverGrantId = null;
          cx.notify();
        })
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          this.draft = null;
          this.linkSource = null;
          this.selectedGrantId = this.selectedGrantId === g.grantId ? null : g.grantId;
          cx.notify();
        })
        .child(div().size(5.5).rounded_full().flex_none().bg(tone))
        .child(div().max_w(78).truncate().text_size(10.5).font_medium().text_color(t.foreground).child(pillLabel))
        .child(div().flex_none().font_family(monoFont).text_size(10).text_color(tone).child(formatCountdown(remSec))));
    });

    // 1c. Draft arc (while configuring new edge)
    if (this.draft) {
      const from = byKey.get(this.draft.consumer);
      const to = byKey.get(this.draft.provider);
      if (from && to) {
        const arc = computeGrantArc(from, to, liveGrants.length, TOPOLOGY_WIDTH, canvasH);
        const strokePath = PathBuilder.stroke(2.2)
          .move_to(arc.sx, arc.sy)
          .cubic_bezier_to(arc.ex, arc.ey, arc.c1x, arc.c1y, arc.c2x, arc.c2y)
          .dash_array([6, 4])
          .build();
        const arrowPath = buildArrowheadPath(arc.ex, arc.ey, arc.c2x, arc.c2y, 8, 4.2);
        pathLayers.push(globalThis.window.paint_path(strokePath, t.accent).absolute().top(0).left(0).size_full());
        pathLayers.push(globalThis.window.paint_path(arrowPath, t.accent).absolute().top(0).left(0).size_full());
      }
    }

    // 1d. Live rubber-band wire while dragging or click-linking
    if (activeLinkFrom && this.cursor) {
      const from = byKey.get(activeLinkFrom);
      if (from) {
        const snapNode = this.hoverNode && this.hoverNode !== activeLinkFrom ? byKey.get(this.hoverNode) : null;
        const sx = from.cx;
        const sy = from.y;
        const ex = snapNode && snapNode.connected ? snapNode.cx : this.cursor.x;
        const ey = snapNode && snapNode.connected ? snapNode.y : this.cursor.y;
        const topY = Math.max(16, Math.min(sy, ey) - 36);
        const c1x = sx + (ex - sx) * 0.2;
        const c2x = ex - (ex - sx) * 0.2;
        const wirePath = PathBuilder.stroke(2.0)
          .move_to(sx, sy)
          .cubic_bezier_to(ex, ey, c1x, topY, c2x, topY)
          .dash_array([5, 4])
          .build();
        const arrowPath = buildArrowheadPath(ex, ey, c2x, topY, 8, 4.2);
        pathLayers.push(globalThis.window.paint_path(wirePath, t.accent).absolute().top(0).left(0).size_full());
        pathLayers.push(globalThis.window.paint_path(arrowPath, t.accent).absolute().top(0).left(0).size_full());
      }
    }

    const hintText = activeLinkFrom
      ? `正在从 ${this.machineDisplayName(activeLinkFrom)} 连线 · 点选目标节点（Esc 取消）`
      : "拖曳或依次点选两台节点连线 · 支持直接拖入文件";

    return v_flex()
      .id("anytime-topology")
      .w(TOPOLOGY_WIDTH)
      .h(TOPOLOGY_HEIGHT)
      .rounded(14)
      .overflow_hidden()
      .bg(t.background)
      .border_1()
      .border_color(t.border)
      .shadow_lg()
      .text_color(t.foreground)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          if (this.linkSource || this.drag) {
            this.linkSource = null;
            this.drag = null;
            cx.stop_propagation();
            cx.notify();
          } else if (this.draft) {
            this.draft = null;
            this.error = "";
            cx.stop_propagation();
            cx.notify();
          } else if (this.selectedGrantId) {
            this.selectedGrantId = null;
            cx.stop_propagation();
            cx.notify();
          } else if (this.overlayId) {
            closeOverlay(this.overlayId);
          }
        }
      })
      // 1. Minimal obsidian header bar
      .child(h_flex()
        .h(HEADER_HEIGHT)
        .flex_none()
        .px(16)
        .gap(9)
        .items_center()
        .bg(t.background)
        .border_b(1)
        .border_color(t.border)
        .child(svg(I("topology")).size(15).flex_none().text_color(t.accent))
        .child(div().text_size(13).font_semibold().text_color(t.foreground).child("网络拓扑"))
        .child(h_flex().h(20).px(7).gap(5).rounded_full().items_center().bg(fgHex + "08")
          .child(div().size(5).rounded_full().bg(liveGrants.length > 0 ? t.done : t.dim))
          .child(div().text_size(10.5).text_color(t.muted)
            .child(liveGrants.length > 0 ? `${onlineCount} 台在线 · ${liveGrants.length} 条临时链路` : `${onlineCount} 台在线`)))
        .child(div().flex_1())
        .child(div().truncate().text_size(11).text_color(activeLinkFrom ? t.accent : t.dim).child(hintText))
        .when(liveGrants.length > 0, (el) => el.child(div()
          .id("topo-revoke-all")
          .h(24).px(8).rounded(6).flex().items_center().cursor_pointer()
          .text_size(11).font_medium().text_color(t.blocked)
          .hover((s) => s.bg(hex6(t.blocked) + "1a"))
          .on_click((_e, cx) => this.snipAllGrants(cx))
          .child("全部断开")))
        .child(div()
          .id("topo-close")
          .size(26).rounded_full().flex().items_center().justify_center().cursor_pointer()
          .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => { if (this.overlayId) closeOverlay(this.overlayId); })
          .child(svg(I("x")).size(11))))
      // 2. Interactive spatial vector canvas
      .child(div()
        .id("topo-canvas")
        .relative()
        .w_full()
        .h(canvasH)
        .overflow_hidden()
        .bg(canvasBg)
        .on_window_mouse_move((e, cx) => this.handleCanvasMouseMove(e, cx, nodes))
        .on_window_mouse_up("left", (_e, cx) => this.handleCanvasMouseUp(cx, nodes))
        .on_mouse_down("left", (_e, cx) => {
          if (this.linkSource || this.selectedGrantId) {
            this.linkSource = null;
            this.selectedGrantId = null;
            cx.notify();
          }
        })
        // Quiet column lane headers
        .child(div().absolute().left(34).top(14).text_size(10).font_medium().text_color(t.dim).opacity(0.65).child("本机中枢"))
        .when(nodes.some((n) => n.col === 1), (el) => el.child(div()
          .absolute().left(nodes.some((n) => n.col === 2) ? 316 : 490).top(14)
          .text_size(10).font_medium().text_color(t.dim).opacity(0.65).child("直连节点")))
        .when(nodes.some((n) => n.col === 2), (el) => el.child(div()
          .absolute().left(616).top(14)
          .text_size(10).font_medium().text_color(t.dim).opacity(0.65).child("借道下游")))
        // Quiet legend at bottom-left when no bottom sheet is covering it
        .when(!this.draft && !selectedGrant, (el) => el.child(h_flex()
          .absolute().left(16).bottom(12).gap(14).items_center()
          .child(h_flex().gap(5).items_center()
            .child(div().w(16).h(1.5).bg(fgHex + "38"))
            .child(div().text_size(10).text_color(t.dim).child("固有 SSH 链路")))
          .child(h_flex().gap(5).items_center()
            .child(h_flex().gap(2).items_center()
              .child(div().w(4).h(1.5).bg(t.done))
              .child(div().w(4).h(1.5).bg(t.done))
              .child(div().w(4).h(1.5).bg(t.done)))
            .child(div().text_size(10).text_color(t.dim).child("临时授权（点击药丸查看 / 剪断）")))))
        // Quiet transient status notice pill (bottom-center of canvas)
        .when(Boolean(this.notice), (el) => el.child(h_flex()
          .absolute().right(14).bottom(10).h(24).px(10).gap(6).rounded_full().items_center()
          .bg(t.popover).border_1().border_color(hex6(t.done) + "48").shadow_sm()
          .child(div().size(5.5).rounded_full().bg(t.done))
          .child(div().max_w(420).truncate().text_size(10.5).text_color(t.foreground).child(this.notice))
          .child(div().id("topo-notice-dismiss").text_size(10).text_color(t.dim).cursor_pointer()
            .hover((s) => s.text_color(t.foreground))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { this.notice = ""; cx.notify(); })
            .child("×"))))
        // GPU vector paths (structural + active grant arcs + rubber-band)
        .children(pathLayers)
        // Interactive machine node pills
        .children(nodes.map((n) => this.renderNodeCard(t, n, dark, fgHex, accentHex, monoFont, activeLinkFrom)))
        // Clickable midpoint countdown pills floating on active grant arcs
        .children(grantPills))
      // 3. Contextual docked bottom sheet (Edge Creator OR Edge Inspector)
      .when(Boolean(this.draft), (el) => el.child(this.renderDraftSheet(t, dark, fgHex, accentHex, monoFont)))
      .when(!this.draft && Boolean(selectedGrant), (el) => el.child(this.renderInspectorSheet(t, selectedGrant, dark, fgHex, accentHex, monoFont)));
  }
}
