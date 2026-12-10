// Anytime — Spatial HC Mesh Topology Canvas (Native Reverse & Cross-Node HC Discovery).
//
// Mental model:
// - Displays A's live SSH/HC reachability tree left-to-right (This Mac -> Direct -> Bridged).
// - Existing permanent SSH edges render quietly as thin solid cubic Bezier curves.
// - Connecting any two nodes `X - - > Y` (drag-and-drop OR click-then-click) mounts Y directly
//   into X's `hc` as a full-capability temporary machine (`hc machine add --temp --via ...`),
//   giving Agents on X native `hc ls / read / send / run / exec / file` access to Y.
// - Disconnecting (or TTL expiry / offline) automatically removes the machine from X (`hc machine rm`).

import { PathBuilder, div, svg } from "gpui-kit";
import { h_flex, v_flex, TextareaState, Textarea } from "gpui-base";
import { checking, closeOverlay, exec, machines, settings, window } from "herdr";
import {
  DISCOVERY_TTL_MS,
  isValidHcName,
  probeParentDownstream,
  readAllLocalMachines,
  readLocalCoreId,
  relayDiscoveryState,
  resolveRelayRoute,
  setParentDiscoveryState,
} from "./relay.js";
import {
  activePeers, connectPeer, describePeerTopology, disconnectAllPeers,
  disconnectPeer, refreshPeers,
} from "./peer.js";

const MOD = "anytime";
const I = (name) => `mods/${MOD}/icons/${name}.svg`;
const C = (name) => `mods/workspace-chrome/${name}.svg`;

export const TOPOLOGY_WIDTH = 820;
export const TOPOLOGY_HEIGHT = 516;
const HEADER_HEIGHT = 46;
const SHEET_HEIGHT = 96;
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
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  if (hh > 0) return `${hh}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
  return `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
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

function computePeerArc(from, to, slotIndex = 0, canvasH = 470) {
  const sameCol = from.col === to.col;
  if (sameCol) {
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

function computePermanentCrossArc(from, to, hasReverseSibling = false, slotIndex = 0) {
  if (from.col === to.col) {
    // Vertical same-column edge (e.g. company -> pve)
    const goDown = from.cy < to.cy;
    const sx = from.cx;
    const sy = goDown ? from.y + from.h : from.y;
    const ex = to.cx;
    const ey = goDown ? to.y : to.y + to.h;
    const dist = Math.abs(ey - sy);
    if (dist <= 95) {
      const bow = hasReverseSibling ? (goDown ? -16 : 16) : 0;
      const mx = sx + bow;
      const my = (sy + ey) / 2;
      const mid = cubicMidpoint(sx, sy, mx, sy + (ey - sy) * 0.35, mx, sy + (ey - sy) * 0.65, ex, ey);
      return { sx, sy, ex, ey: goDown ? ey - 1 : ey + 1, c1x: mx, c1y: sy + (ey - sy) * 0.35, c2x: mx, c2y: sy + (ey - sy) * 0.65, mid: { x: mid.x, y: my } };
    }
    const dir = from.col === 2 ? -1 : 1;
    const bx1 = dir === 1 ? from.x + from.w : from.x;
    const bx2 = dir === 1 ? to.x + to.w : to.x;
    const arch = 34 + slotIndex * 16;
    const mid = cubicMidpoint(bx1, from.cy, bx1 + dir * arch, from.cy, bx2 + dir * arch, to.cy, bx2, to.cy);
    return { sx: bx1, sy: from.cy, ex: bx2, ey: to.cy, c1x: bx1 + dir * arch, c1y: from.cy, c2x: bx2 + dir * arch, c2y: to.cy, mid };
  }

  // Right-to-left permanent native reverse edge (e.g. company -> This Mac as `home`)
  if (from.col > to.col) {
    const sx = from.x;
    const sy = from.cy - 9;
    const ex = to.x + to.w;
    const ey = to.cy - 9;
    const lift = 30 + slotIndex * 16;
    const c1x = sx + (ex - sx) * 0.32;
    const c2x = sx + (ex - sx) * 0.68;
    const c1y = sy - lift;
    const c2y = ey - lift;
    const mid = cubicMidpoint(sx, sy, c1x, c1y, c2x, c2y, ex, ey);
    return { sx, sy, ex: ex + 1, ey, c1x, c1y, c2x, c2y, mid };
  }

  // Left-to-right non-parent permanent edge
  const sx = from.x + from.w;
  const sy = from.cy + 9;
  const ex = to.x;
  const ey = to.cy + 9;
  const drop = 28 + slotIndex * 14;
  const c1x = sx + (ex - sx) * 0.32;
  const c2x = sx + (ex - sx) * 0.68;
  const c1y = sy + drop;
  const c2y = ey + drop;
  const mid = cubicMidpoint(sx, sy, c1x, c1y, c2x, c2y, ex, ey);
  return { sx, sy, ex: ex - 1, ey, c1x, c1y, c2x, c2y, mid };
}

export class TopologyOverlay {
  constructor(overlayId, cx, preselect = null) {
    this.overlayId = overlayId;
    this.closed = false;

    this.hcMachines = [];
    this.localCoreId = null;
    this.linkSource = preselect || null;
    this.drag = null;
    this.hoverNode = null;
    this.hoverLinkId = null;
    this.cursor = null;

    // Minimal draft: { consumer, provider, ttlSec: 0 | 1800 | 7200 }
    this.draft = null;
    this.selectedLinkId = null;
    this.selectedExtId = null;
    this._neighborProbeInFlight = false;

    this.busy = false;
    this.error = "";
    this.notice = "";
    this.copiedLinkId = null;
    this.copiedGen = 0;

    this.aliasInput = TextareaState.new({ placeholder: "自动命名（如 mac）", rows: 1 });
    this.aliasInput.set_auto_grow(1, 1);
    this.aliasInput.set_soft_wrap(false);

    if (checking()) return;

    cx.timer.after(20, (cx) => {
      if (this.closed) return;
      cx.spawn(async (cx) => {
        const [ms, cid] = await Promise.all([readAllLocalMachines(), readLocalCoreId(), refreshPeers()]);
        if (Array.isArray(ms)) this.hcMachines = ms;
        if (cid) this.localCoreId = cid;
        if (!this.closed) cx.notify();
        this.refreshNeighbors(cx, false);
      });
    });

    this._tick = 0;
    cx.timer.every(1000, (cx) => {
      if (this.closed) return;
      this._tick += 1;
      const live = activePeers();
      if (this.busy || this._tick % 4 === 1) {
        cx.spawn(async (cx) => {
          await refreshPeers();
          if (!this.closed) cx.notify();
        });
      } else if (live.length > 0 || this.selectedExtId) {
        cx.notify();
      }
      if (this._tick % 12 === 0) {
        this.refreshNeighbors(cx, true);
      }
    });
  }

  refreshNeighbors(cx, force = false) {
    if (this.closed || checking() || this._neighborProbeInFlight) return;
    const disc = relayDiscoveryState();
    const now = Date.now();
    const toProbe = (this.hcMachines ?? []).filter((m) => {
      if (!m?.name || m.temporary || m.state !== "connected") return false;
      if (force) return true;
      const prev = disc[m.name];
      return !(prev?.status === "ok" && Array.isArray(prev.neighbors) && (now - (prev.at ?? 0)) < DISCOVERY_TTL_MS);
    });
    if (toProbe.length === 0) return;
    this._neighborProbeInFlight = true;
    cx.spawn(async (cx) => {
      try {
        await Promise.allSettled(toProbe.map(async (m) => {
          const res = await probeParentDownstream(m, this.localCoreId, this.hcMachines, { allowViaReadOnly: true });
          if (res?.status === "ok") {
            setParentDiscoveryState(m.name, { ...res, at: Date.now() });
          }
        }));
      } finally {
        this._neighborProbeInFlight = false;
        if (!this.closed) cx.notify();
      }
    });
  }

  close() {
    this.closed = true;
    try { this.aliasInput.release?.(); } catch {}
  }

  machineDisplayName(key) {
    if (!key || key === "local") return window()?.platform === "macos" ? "This Mac" : "This computer";
    return key;
  }

  buildGraph(canvasH, liveLinks = []) {
    const slots = (machines() ?? []).filter((m) => m && m.name && !m.temporary);
    const slotByName = new Map(slots.map((s) => [s.name, s]));
    const hcList = Array.isArray(this.hcMachines) ? this.hcMachines.filter((m) => m && m.name && !m.temporary) : [];
    const hcByName = new Map(hcList.map((m) => [m.name, m]));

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
      if (route && route.parentName) bridged.push({ machine: m, route });
      else direct.push({ machine: m, route: null });
    }

    direct.sort((a, b) => (a.machine.connected ? 0 : 1) - (b.machine.connected ? 0 : 1) || a.machine.name.localeCompare(b.machine.name));
    const directIndex = new Map(direct.map((d, i) => [d.machine.name, i]));
    bridged.sort((a, b) => {
      const pa = directIndex.get(a.route.parentName) ?? 99;
      const pb = directIndex.get(b.route.parentName) ?? 99;
      if (pa !== pb) return pa - pb;
      return (a.machine.connected ? 0 : 1) - (b.machine.connected ? 0 : 1) || a.machine.name.localeCompare(b.machine.name);
    });

    const maxColCount = Math.max(1, direct.length, bridged.length);
    const nodeH = maxColCount >= 5 || (canvasH < 350 && maxColCount >= 4) ? NODE_H_COMPACT : NODE_H_NORMAL;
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

    const rootPos = placeCol(1, 0)[0];
    const localNode = {
      key: "local",
      label: this.machineDisplayName("local"),
      subtitle: "本机中枢",
      icon: "local",
      connected: true,
      parentKey: null,
      ...rootPos,
    };
    nodes.push(localNode);
    byKey.set("local", localNode);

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
        ...col1Pos[idx],
      };
      nodes.push(node);
      byKey.set(node.key, node);
    });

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

    const byCoreId = new Map();
    if (this.localCoreId) byCoreId.set(this.localCoreId, "local");
    for (const m of allM) {
      if (m.id) byCoreId.set(m.id, m.name);
    }

    const discAll = relayDiscoveryState();
    const structuralEdges = [];
    const structuralPairSet = new Set();
    const existingDirected = new Set();
    const existingEdgeAlias = new Map();

    for (const n of nodes) {
      if (!n.parentKey) continue;
      const p = byKey.get(n.parentKey);
      if (!p) continue;
      p.hasChildren = true;
      // Resolve exact remote alias on parent if available (e.g. `cloud-dev`)
      let edgeAlias = n.key;
      if (p.key !== "local") {
        const matchN = (discAll[p.key]?.neighbors ?? []).find((nb) => nb && (nb.localKey === n.key || (nb.id && byCoreId.get(nb.id) === n.key)));
        if (matchN?.remoteName) edgeAlias = matchN.remoteName;
      }
      structuralEdges.push({ from: p, to: n, alias: edgeAlias, connected: p.connected && n.connected });
      structuralPairSet.add(`${p.key}->${n.key}`);
      existingDirected.add(`${p.key}->${n.key}`);
      existingEdgeAlias.set(`${p.key}->${n.key}`, edgeAlias);
      // This Mac already natively reaches every node in the tree via hc / anytime-via
      existingDirected.add(`local->${n.key}`);
      if (!existingEdgeAlias.has(`local->${n.key}`)) existingEdgeAlias.set(`local->${n.key}`, n.key);
    }

    // Real cross/reverse permanent HC edges AND synced external temporary reverse tunnels
    // discovered read-only from each node's 1st-hop address book.
    const realCrossEdges = [];
    const externalPeers = [];
    const seenCross = new Set();
    const seenExternal = new Set();
    const localPeerPairs = new Set(
      (liveLinks ?? []).map((l) => `${l?.consumer?.machine ?? ""}->${l?.provider?.machine ?? ""}`),
    );
    const localPeerIds = new Set((liveLinks ?? []).map((l) => l?.linkId).filter(Boolean));

    for (const n of nodes) {
      if (n.key === "local") continue;
      const nbs = Array.isArray(discAll[n.key]?.neighbors) ? discAll[n.key].neighbors : [];
      for (const nb of nbs) {
        if (!nb) continue;
        let targetKey = null;
        if (nb.isLocalSelf || nb.localKey === null || (this.localCoreId && nb.id === this.localCoreId)) {
          targetKey = "local";
        } else if (nb.id && byCoreId.has(nb.id)) {
          targetKey = byCoreId.get(nb.id);
        } else if (typeof nb.localKey === "string" && byKey.has(nb.localKey)) {
          targetKey = nb.localKey;
        }
        if (!targetKey || targetKey === n.key || !byKey.has(targetKey)) continue;
        const pair = `${n.key}->${targetKey}`;
        const isLiveNeighbor = nb.remoteState === "connected" || nb.remoteState === "connecting";

        if (nb.temporary) {
          if (!isLiveNeighbor) continue;
          existingDirected.add(pair);
          if (nb.remoteName) existingEdgeAlias.set(pair, nb.remoteName);
          if (localPeerPairs.has(pair) || (nb.peerSig?.peerId && localPeerIds.has(nb.peerSig.peerId))) continue;
          if (seenExternal.has(pair)) continue;
          seenExternal.add(pair);
          const hubCoreId = nb.peerSig?.peerHub ?? null;
          const hubNodeKey = hubCoreId ? (byCoreId.get(hubCoreId) ?? null) : null;
          const hubLabel = hubNodeKey
            ? this.machineDisplayName(hubNodeKey)
            : (hubCoreId && hubCoreId !== "local" ? hubCoreId : null);
          externalPeers.push({
            extId: `ext:${n.key}:${nb.peerSig?.peerId || nb.remoteName || targetKey}`,
            from: n,
            to: byKey.get(targetKey),
            consumerMachine: n.key,
            providerMachine: targetKey,
            alias: nb.remoteName || targetKey,
            peerId: nb.peerSig?.peerId ?? null,
            hubCoreId,
            hubLabel,
            expiresAt: nb.peerSig?.peerExpMs ?? null,
            isAnytimePeer: Boolean(nb.peerSig?.peerId),
            connected: n.connected && isLiveNeighbor,
          });
          continue;
        }

        existingDirected.add(pair);
        if (nb.remoteName) existingEdgeAlias.set(pair, nb.remoteName);
        if (structuralPairSet.has(pair) || seenCross.has(pair)) continue;
        seenCross.add(pair);
        realCrossEdges.push({
          from: n,
          to: byKey.get(targetKey),
          alias: nb.remoteName || targetKey,
          connected: n.connected && isLiveNeighbor,
        });
      }
    }

    return { nodes, byKey, structuralEdges, realCrossEdges, externalPeers, existingDirected, existingEdgeAlias };
  }

  beginDraft(consumerKey, providerKey, cx, existingDirected, existingEdgeAlias, externalPeers = []) {
    if (!consumerKey || !providerKey || consumerKey === providerKey) return;
    this.linkSource = null;
    this.drag = null;
    this.selectedLinkId = null;
    this.selectedExtId = null;
    this.error = "";
    this.notice = "";

    const selectExistingReverse = (fromK, toK) => {
      const localDup = activePeers().find((l) => l.consumer?.machine === fromK && l.provider?.machine === toK);
      if (localDup) {
        this.selectedLinkId = localDup.linkId;
        cx.notify();
        return true;
      }
      const extDup = (externalPeers ?? []).find((e) => e.consumerMachine === fromK && e.providerMachine === toK);
      if (extDup) {
        this.selectedExtId = extDup.extId;
        const byHub = extDup.hubLabel ? ` ${extDup.hubLabel} ` : "其他端";
        this.notice = `该反向链路已由${byHub}建立（${fromK} 上 hc: ${extDup.alias}）`;
        cx.notify();
        return true;
      }
      return false;
    };

    // 1. If the exact requested direction already has an active local or synced external reverse peer, select it directly.
    if (selectExistingReverse(consumerKey, providerKey)) return;

    // 2. If user dragged an already-connected native permanent edge (e.g. This Mac -> cloud-dev or company -> pve),
    // smoothly auto-flip to the reverse direction if reverse isn't permanently connected yet!
    let c = consumerKey;
    let p = providerKey;
    if (existingDirected?.has(`${c}->${p}`)) {
      if (!existingDirected.has(`${p}->${c}`) && p !== "local") {
        [c, p] = [p, c];
      } else {
        if (selectExistingReverse(p, c)) return;
        const aliasFwd = existingEdgeAlias?.get(`${c}->${p}`);
        const aliasRev = existingEdgeAlias?.get(`${p}->${c}`);
        const aliasNote = c !== "local" && aliasFwd
          ? `（${c} 上 hc 别名: ${aliasFwd}）`
          : (p !== "local" && aliasRev ? `（${p} 上 hc 别名: ${aliasRev}）` : "");
        this.notice = `${this.machineDisplayName(c)} 与 ${this.machineDisplayName(p)} 已双向原生直达${aliasNote}`;
        cx.notify();
        return;
      }
    }

    // 3. Re-check after auto-flip in case reverse direction already has a local or synced external peer
    if (selectExistingReverse(c, p)) return;

    this.draft = { consumer: c, provider: p, ttlSec: 0 };
    const defaultAlias = p === "local" ? "mac" : p;
    this.aliasInput.set_value(defaultAlias);
    cx.notify();
  }

  flipDraft(cx, existingDirected) {
    if (!this.draft) return;
    const nextC = this.draft.provider;
    const nextP = this.draft.consumer;
    if (nextC === "local" || existingDirected?.has(`${nextC}->${nextP}`)) {
      this.error = `${this.machineDisplayName(nextC)} 已原生可达 ${this.machineDisplayName(nextP)}，无需反向挂载`;
      cx.notify();
      return;
    }
    this.draft.consumer = nextC;
    this.draft.provider = nextP;
    this.aliasInput.set_value(nextP === "local" ? "mac" : nextP);
    this.error = "";
    cx.notify();
  }

  handleNodeMouseDown(node, e, cx) {
    cx.stop_propagation();
    if (!node.connected) return;
    const lp = e?.local_position ?? { x: node.w / 2, y: node.h / 2 };
    const startX = node.x + lp.x;
    const startY = node.y + lp.y;
    this.drag = { from: node.key, startX, startY, curX: startX, curY: startY, moved: false };
    this.cursor = { x: startX, y: startY };
    cx.notify();
  }

  hitTestNode(x, y, nodes) {
    for (const n of nodes) {
      if (x >= n.x - 6 && x <= n.x + n.w + 6 && y >= n.y - 6 && y <= n.y + n.h + 6) return n;
    }
    return null;
  }

  handleCanvasMouseMove(e, cx, nodes) {
    const lp = e?.local_position;
    if (!lp || (!this.drag && !this.linkSource)) return;
    this.cursor = { x: lp.x, y: lp.y };
    if (this.drag) {
      if (Math.hypot(lp.x - this.drag.startX, lp.y - this.drag.startY) > 7) this.drag.moved = true;
      this.drag.curX = lp.x;
      this.drag.curY = lp.y;
    }
    const hit = this.hitTestNode(lp.x, lp.y, nodes);
    this.hoverNode = hit?.key ?? null;
    cx.notify();
  }

  handleCanvasMouseUp(cx, nodes, existingDirected, existingEdgeAlias, externalPeers = []) {
    if (!this.drag) return;
    const d = this.drag;
    this.drag = null;
    const hit = this.cursor ? this.hitTestNode(this.cursor.x, this.cursor.y, nodes) : null;

    if (d.moved) {
      if (hit && hit.connected && hit.key !== d.from) {
        this.beginDraft(d.from, hit.key, cx, existingDirected, existingEdgeAlias, externalPeers);
      } else {
        cx.notify();
      }
      return;
    }

    if (!this.linkSource) {
      this.linkSource = d.from;
      this.selectedLinkId = null;
      this.selectedExtId = null;
      this.draft = null;
      this.error = "";
      this.notice = "";
      cx.notify();
    } else if (this.linkSource === d.from) {
      this.linkSource = null;
      cx.notify();
    } else {
      this.beginDraft(this.linkSource, d.from, cx, existingDirected, existingEdgeAlias, externalPeers);
    }
  }

  submitDraft(cx) {
    if (!this.draft || this.busy) return;
    const d = { ...this.draft };
    const alias = (this.aliasInput.content()?.text ?? "").trim();
    this.error = "";
    this.notice = "";
    this.busy = true;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const resp = await connectPeer({
          consumer: d.consumer,
          provider: d.provider,
          alias,
          ttlSec: d.ttlSec,
        });
        if (this.closed) return;
        if (!resp?.ok) {
          this.error = resp?.error || "建立反向 HC 链路失败";
        } else {
          this.draft = null;
          this.selectedLinkId = resp.link?.linkId ?? null;
          this.notice = `已在 ${this.machineDisplayName(d.consumer)} 挂载 HC 设备「${resp.link?.alias}」，支持全量 hc 命令`;
        }
      } finally {
        this.busy = false;
        if (!this.closed) cx.notify();
      }
    });
  }

  snipLink(linkId, cx) {
    // Emergency disconnect must NEVER be blocked by `this.busy`
    if (!linkId) return;
    this.error = "";
    this.notice = "";
    cx.notify();
    cx.spawn(async (cx) => {
      const resp = await disconnectPeer(linkId);
      if (this.closed) return;
      if (!resp?.ok) {
        this.error = resp?.error || "断开链路失败";
      } else {
        const cs = resp.link?.cleanupState;
        const machine = this.machineDisplayName(resp.link?.consumer?.machine);
        const alias = resp.link?.alias || "";
        if (cs === "removed") {
          this.notice = `已断开并从 ${machine} 移除设备「${alias}」`;
        } else if (cs === "cleaning") {
          this.notice = `已切断本机桥接 · 远端设备「${alias}」正在清理`;
        } else {
          this.error = `已切断本机桥接，但 ${machine} 上设备「${alias}」移除未确认，请检查远端 hc machine ls`;
        }
        if (this.selectedLinkId === linkId) this.selectedLinkId = null;
      }
      cx.notify();
    });
  }

  snipAllLinks(cx) {
    this.error = "";
    this.notice = "";
    cx.notify();
    cx.spawn(async (cx) => {
      const resp = await disconnectAllPeers();
      if (this.closed) return;
      if (!resp?.ok) {
        this.error = resp?.error || "全部断开失败";
      } else {
        this.selectedLinkId = null;
        const links = Array.isArray(resp.links) ? resp.links : [];
        const unconfirmed = links.filter((l) => l && l.cleanupState && l.cleanupState !== "removed");
        if (unconfirmed.length === 0) {
          this.notice = "已断开全部反向 HC 链路并移除远端临时设备";
        } else if (unconfirmed.every((l) => l.cleanupState === "cleaning")) {
          this.notice = `已切断全部本机桥接 · ${unconfirmed.length} 条远端设备正在清理`;
        } else {
          this.error = `已切断全部本机桥接，但有 ${unconfirmed.length} 条远端设备未确认移除`;
        }
      }
      cx.notify();
    });
  }

  renderNodeCard(t, node, dark, fgHex, monoFont, activeLinkFrom) {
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
        ? "挂载到"
        : isDraftProvider
          ? "被发现"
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
          ? `点击建立 HC 反向发现：让 ${this.machineDisplayName(activeLinkFrom)} 发现 ${node.label}`
          : `拖曳或点击 ${node.label}，拉向任意目标节点建立反向 HC 发现`)
        : `${node.label} 当前离线`)
      .on_hover((over, cx) => {
        if (over) this.hoverNode = node.key;
        else if (this.hoverNode === node.key) this.hoverNode = null;
        cx.notify();
      })
      .on_mouse_down("left", (e, cx) => this.handleNodeMouseDown(node, e, cx))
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

  renderDraftSheet(t, dark, fgHex, accentHex, existingDirected) {
    const d = this.draft;
    if (!d) return null;
    const topo = describePeerTopology(d.consumer, d.provider, this.hcMachines.length ? this.hcMachines : machines());
    const consumerLabel = this.machineDisplayName(d.consumer);
    const providerLabel = this.machineDisplayName(d.provider);

    const chipBtn = (id, label, on, onClick) => div()
      .id(id)
      .h(22)
      .px(8)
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

    return v_flex()
      .id("topo-draft-sheet")
      .flex_none()
      .h(this.error ? 114 : SHEET_HEIGHT)
      .px(16)
      .py(11)
      .gap(8)
      .bg(t.background)
      .border_t(1)
      .border_color(t.border)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(h_flex().gap(8).items_center()
        .child(div().text_size(12.5).font_semibold().text_color(t.foreground)
          .child(`在 ${consumerLabel} 上挂载 ${providerLabel}`))
        .child(div()
          .id("topo-draft-flip")
          .h(20).px(6).rounded(5).flex().items_center().cursor_pointer()
          .bg(fgHex + "09").text_size(10.5).text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("反转方向")
          .on_click((_e, cx) => this.flipDraft(cx, existingDirected))
          .child("⇄"))
        .child(div().flex_1())
        .child(div().truncate().text_size(10.5).text_color(t.dim).child(topo.trustNote))
        .child(div()
          .id("topo-draft-cancel")
          .size(22).rounded_full().flex().items_center().justify_center().cursor_pointer()
          .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.draft = null; this.error = ""; cx.notify(); })
          .child(svg(I("x")).size(10))))
      .child(h_flex().gap(8).items_center()
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child("HC 设备名"))
        .child(div()
          .w(150).flex_none().h(28).px(9).rounded(7).border_1().border_color(t.border)
          .bg(dark ? t.surface : t.chrome).flex().items_center()
          .child(Textarea.new(this.aliasInput).w_full().min_w(0).text_size(11.5).text_color(t.foreground)))
        .child(div().w(1).h(12).mx(2).bg(t.border))
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child("保持"))
        .child(chipBtn("topo-ttl-0", "手动断开", d.ttlSec === 0, (_e, cx) => { this.draft.ttlSec = 0; cx.notify(); }))
        .child(chipBtn("topo-ttl-30m", "30m", d.ttlSec === 1800, (_e, cx) => { this.draft.ttlSec = 1800; cx.notify(); }))
        .child(chipBtn("topo-ttl-2h", "2h", d.ttlSec === 7200, (_e, cx) => { this.draft.ttlSec = 7200; cx.notify(); }))
        .child(div().flex_1())
        .child(h_flex()
          .id("topo-draft-submit")
          .h(28).px(14).gap(6).rounded(7.5).flex_none().items_center().justify_center().cursor_pointer()
          .bg(this.busy ? t.hover : t.accent)
          .text_size(11.5).font_semibold().text_color(this.busy ? t.dim : t.accent_foreground)
          .hover((s) => s.opacity(0.9))
          .on_click((_e, cx) => this.submitDraft(cx))
          .when(this.busy, (b) => b.child(svg(C("spinner")).size(11).text_color(t.dim).spin(900)))
          .child(this.busy ? "挂载中…" : "建立 HC 链路")))
      .when(Boolean(this.error), (el) => el.child(div().truncate().text_size(10.5).text_color(t.blocked).child(this.error)));
  }

  removeExternalPeer(ext, cx) {
    if (!ext || !isValidHcName(ext.consumerMachine) || !isValidHcName(ext.alias)) return;
    this.error = "";
    this.notice = "";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        // Ownership-guarded remote removal: verifies `ANYTIME_PEER_ID=<peerId>` (or `temporary == true`)
        // on consumer before invoking `hc machine rm <alias> --json`.
        const py = [
          "import json, os, shutil, subprocess, sys",
          "alias, peer_id = sys.argv[1], sys.argv[2]",
          "hc = shutil.which('hc') or os.path.expanduser('~/.local/bin/hc')",
          "ls = subprocess.run([hc, 'machine', 'ls', '--json'], capture_output=True, text=True, timeout=8)",
          "if ls.returncode != 0: sys.exit(2)",
          "items = json.loads(ls.stdout or '{}').get('machines') or []",
          "ent = next((m for m in items if isinstance(m, dict) and m.get('name') == alias), None)",
          "if ent is None: sys.exit(0)",
          "tgt = str(ent.get('target') or '')",
          "if peer_id and (f'ANYTIME_PEER_ID={peer_id}' not in tgt): sys.exit(3)",
          "if not peer_id and not ent.get('temporary'): sys.exit(3)",
          "rm = subprocess.run([hc, 'machine', 'rm', alias, '--json'], capture_output=True, text=True, timeout=8)",
          "sys.exit(rm.returncode)",
        ].join("\n");
        const sq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
        const sh = `PATH="$PATH:/opt/homebrew/bin:/usr/local/bin" python3 -c ${sq(py)} ${sq(ext.alias)} ${sq(ext.peerId || "")}`;
        const res = await exec("/bin/sh", ["-c", sh], { on: ext.consumerMachine, timeout: 12000 });
        if (this.closed) return;
        if (res.code === 0) {
          this.selectedExtId = null;
          this.notice = `已从 ${this.machineDisplayName(ext.consumerMachine)} 移除临时设备「${ext.alias}」`;
          const mObj = (this.hcMachines ?? []).find((m) => m?.name === ext.consumerMachine);
          if (mObj) {
            const p = await probeParentDownstream(mObj, this.localCoreId, this.hcMachines, { allowViaReadOnly: true });
            if (p?.status === "ok") setParentDiscoveryState(ext.consumerMachine, { ...p, at: Date.now() });
          }
        } else if (res.code === 3) {
          this.error = `远端设备「${ext.alias}」归属已变更，已中止移除`;
        } else {
          this.error = `未能从 ${this.machineDisplayName(ext.consumerMachine)} 移除设备「${ext.alias}」`;
        }
      } catch {
        if (!this.closed) this.error = "移除远端临时设备失败";
      }
      if (!this.closed) cx.notify();
    });
  }

  renderExternalInspectorSheet(t, ext, fgHex, accentHex, monoFont) {
    if (!ext) return null;
    const consumerLabel = this.machineDisplayName(ext.consumerMachine);
    const providerLabel = this.machineDisplayName(ext.providerMachine);
    const remSec = ext.expiresAt ? Math.max(0, Math.floor((ext.expiresAt - Date.now()) / 1000)) : null;
    const tone = ext.isAnytimePeer ? t.ansi6 : t.dim;
    const isCopied = this.copiedLinkId === ext.extId;
    const hubText = ext.hubLabel
      ? `由 ${ext.hubLabel} 中枢建立 · 只读同步`
      : (ext.isAnytimePeer ? "由其他端 Anytime 建立 · 只读同步" : "外部临时 HC 设备 · 只读同步");
    const usageCmd = `hc machine ls && hc exec --on ${ext.alias} -- hostname`;

    return v_flex()
      .id("topo-ext-inspector-sheet")
      .flex_none()
      .h(this.error ? 114 : SHEET_HEIGHT)
      .px(16)
      .py(11)
      .gap(8)
      .bg(t.background)
      .border_t(1)
      .border_color(t.border)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(h_flex().gap(8).items_center()
        .child(div().size(7).rounded_full().flex_none().border(1.5).border_color(tone))
        .child(div().text_size(12.5).font_semibold().text_color(t.foreground)
          .child(`${consumerLabel} ──▶ ${providerLabel}`))
        .child(div().px(7).py(1).rounded_full().bg(hex6(tone) + "1a").font_family(monoFont)
          .text_size(10.5).font_medium().text_color(tone).child(`hc: ${ext.alias}`))
        .when(remSec !== null, (el) => el.child(div().px(6.5).py(1).rounded_full().bg(fgHex + "09").font_family(monoFont)
          .text_size(10.5).text_color(t.muted).child(`剩余 ${formatCountdown(remSec)}`)))
        .child(div().flex_1())
        .child(div().text_size(10.5).text_color(t.dim).child(hubText))
        .child(div()
          .id("topo-ext-close")
          .size(22).rounded_full().flex().items_center().justify_center().cursor_pointer()
          .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.selectedExtId = null; cx.notify(); })
          .child(svg(I("x")).size(10))))
      .child(h_flex().gap(10).items_center()
        .child(h_flex().gap(12).items_center().flex_1().min_w(0).font_family(monoFont).text_size(11).text_color(t.muted)
          .child(`来源中枢 ${ext.hubLabel || "其他端"}`)
          .child("生命周期由建立端管理"))
        .child(h_flex().gap(6).items_center().flex_none()
          .child(h_flex()
            .id("topo-ext-copy")
            .h(28).px(11).gap(5).rounded(7.5).items_center().cursor_pointer()
            .bg(isCopied ? hex6(t.done) + "22" : accentHex + "20")
            .border_1().border_color(isCopied ? hex6(t.done) + "55" : accentHex + "48")
            .text_size(11.5).font_medium().text_color(isCopied ? t.done : t.accent)
            .hover((s) => s.opacity(0.88))
            .tooltip(`复制验证命令：${usageCmd}`)
            .on_click((_e, cx) => {
              cx.write_to_clipboard(usageCmd);
              this.copiedLinkId = ext.extId;
              const gen = ++this.copiedGen;
              cx.timer.after(2000, (cx) => {
                if (!this.closed && this.copiedGen === gen) {
                  this.copiedLinkId = null;
                  cx.notify();
                }
              });
              cx.notify();
            })
            .child(isCopied ? "已复制 ✓" : "复制 hc 命令"))
          .child(h_flex()
            .id("topo-ext-remove")
            .h(28).px(10).gap(5).rounded(7.5).items_center().cursor_pointer()
            .bg(fgHex + "07")
            .border_1().border_color(t.border)
            .text_size(11).font_medium().text_color(t.muted)
            .hover((s) => s.bg(hex6(t.blocked) + "18").border_color(hex6(t.blocked) + "44").text_color(t.blocked))
            .tooltip(`仅从 ${consumerLabel} 强制移除该临时 HC 条目，不影响建立端进程`)
            .on_click((_e, cx) => this.removeExternalPeer(ext, cx))
            .child("移除远端条目"))))
      .when(Boolean(this.error), (el) => el.child(div().truncate().text_size(10.5).text_color(t.blocked).child(this.error)));
  }

  renderInspectorSheet(t, link, fgHex, accentHex, monoFont) {
    if (!link) return null;
    const consumerLabel = this.machineDisplayName(link.consumer?.machine);
    const providerLabel = this.machineDisplayName(link.provider?.machine);
    const remSec = link.expiresAt ? Math.max(0, Math.floor((link.expiresAt - Date.now()) / 1000)) : null;
    const tone = remSec !== null && remSec <= 120 ? t.working : t.done;
    const isCopied = this.copiedLinkId === link.linkId;
    const viaJump = link.consumer?.jumpName || link.provider?.jumpName;
    const trustTag = viaJump ? `经 ${viaJump} 中转 · 下线自动移除` : "直连中转 · 下线自动移除";
    const usageCmd = `hc machine ls && hc exec --on ${link.alias} -- hostname`;

    return v_flex()
      .id("topo-inspector-sheet")
      .flex_none()
      .h(this.error ? 114 : SHEET_HEIGHT)
      .px(16)
      .py(11)
      .gap(8)
      .bg(t.background)
      .border_t(1)
      .border_color(t.border)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(h_flex().gap(8).items_center()
        .child(div().size(7).rounded_full().flex_none().bg(tone))
        .child(div().text_size(12.5).font_semibold().text_color(t.foreground)
          .child(`${consumerLabel} ──▶ ${providerLabel}`))
        .child(div().px(7).py(1).rounded_full().bg(hex6(tone) + "1a").font_family(monoFont)
          .text_size(10.5).font_medium().text_color(tone).child(`hc: ${link.alias}`))
        .when(remSec !== null, (el) => el.child(div().px(6.5).py(1).rounded_full().bg(fgHex + "09").font_family(monoFont)
          .text_size(10.5).text_color(t.muted).child(`剩余 ${formatCountdown(remSec)}`)))
        .child(div().flex_1())
        .child(div().text_size(10.5).text_color(t.dim).child(trustTag))
        .child(div()
          .id("topo-insp-close")
          .size(22).rounded_full().flex().items_center().justify_center().cursor_pointer()
          .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.selectedLinkId = null; cx.notify(); })
          .child(svg(I("x")).size(10))))
      .child(h_flex().gap(10).items_center()
        .child(h_flex().gap(12).items_center().flex_1().min_w(0).font_family(monoFont).text_size(11).text_color(t.muted)
          .child(`活跃连接 ${link.activeSessions ?? 0}`)
          .child(`累计流量 ${formatBytes(link.bytesRelayed)}`)
          .when(Boolean(link.remotePort), (el) => el.child(`回环 127.0.0.1:${link.remotePort}`)))
        .child(h_flex().gap(6).items_center().flex_none()
          .child(h_flex()
            .id("topo-insp-copy")
            .h(28).px(11).gap(5).rounded(7.5).items_center().cursor_pointer()
            .bg(isCopied ? hex6(t.done) + "22" : accentHex + "20")
            .border_1().border_color(isCopied ? hex6(t.done) + "55" : accentHex + "48")
            .text_size(11.5).font_medium().text_color(isCopied ? t.done : t.accent)
            .hover((s) => s.opacity(0.88))
            .tooltip(`复制验证命令：${usageCmd}`)
            .on_click((_e, cx) => {
              cx.write_to_clipboard(usageCmd);
              this.copiedLinkId = link.linkId;
              const gen = ++this.copiedGen;
              cx.timer.after(2000, (cx) => {
                if (!this.closed && this.copiedGen === gen) {
                  this.copiedLinkId = null;
                  cx.notify();
                }
              });
              cx.notify();
            })
            .child(isCopied ? "已复制 ✓" : "复制 hc 命令"))
          .child(h_flex()
            .id("topo-insp-snip")
            .h(28).px(11).gap(5).rounded(7.5).items_center().cursor_pointer()
            .bg(hex6(t.blocked) + "16")
            .border_1().border_color(hex6(t.blocked) + "44")
            .text_size(11.5).font_medium().text_color(t.blocked)
            .hover((s) => s.bg(hex6(t.blocked) + "28"))
            .on_click((_e, cx) => this.snipLink(link.linkId, cx))
            .child("断开并移除设备"))))
      .when(Boolean(this.error), (el) => el.child(div().truncate().text_size(10.5).text_color(t.blocked).child(this.error)));
  }

  removeExternalPeer(ext, cx) {
    if (!ext || !isValidHcName(ext.consumerMachine) || !isValidHcName(ext.alias)) return;
    this.error = "";
    this.notice = "";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        // Ownership-guarded remote removal: verifies `ANYTIME_PEER_ID=<peerId>` (or `temporary == true`)
        // on consumer before invoking `hc machine rm <alias> --json`.
        const py = [
          "import json, os, shutil, subprocess, sys",
          "alias, peer_id = sys.argv[1], sys.argv[2]",
          "hc = shutil.which('hc') or os.path.expanduser('~/.local/bin/hc')",
          "ls = subprocess.run([hc, 'machine', 'ls', '--json'], capture_output=True, text=True, timeout=8)",
          "if ls.returncode != 0: sys.exit(2)",
          "items = json.loads(ls.stdout or '{}').get('machines') or []",
          "ent = next((m for m in items if isinstance(m, dict) and m.get('name') == alias), None)",
          "if ent is None: sys.exit(0)",
          "tgt = str(ent.get('target') or '')",
          "if peer_id and (f'ANYTIME_PEER_ID={peer_id}' not in tgt): sys.exit(3)",
          "if not peer_id and not ent.get('temporary'): sys.exit(3)",
          "rm = subprocess.run([hc, 'machine', 'rm', alias, '--json'], capture_output=True, text=True, timeout=8)",
          "sys.exit(rm.returncode)",
        ].join("\n");
        const sq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
        const sh = `PATH="$PATH:/opt/homebrew/bin:/usr/local/bin" python3 -c ${sq(py)} ${sq(ext.alias)} ${sq(ext.peerId || "")}`;
        const res = await exec("/bin/sh", ["-c", sh], { on: ext.consumerMachine, timeout: 12000 });
        if (this.closed) return;
        if (res.code === 0) {
          this.selectedExtId = null;
          this.notice = `已从 ${this.machineDisplayName(ext.consumerMachine)} 移除临时设备「${ext.alias}」`;
          const mObj = (this.hcMachines ?? []).find((m) => m?.name === ext.consumerMachine);
          if (mObj) {
            const p = await probeParentDownstream(mObj, this.localCoreId, this.hcMachines, { allowViaReadOnly: true });
            if (p?.status === "ok") setParentDiscoveryState(ext.consumerMachine, { ...p, at: Date.now() });
          }
        } else if (res.code === 3) {
          this.error = `远端设备「${ext.alias}」归属已变更，已中止移除`;
        } else {
          this.error = `未能从 ${this.machineDisplayName(ext.consumerMachine)} 移除设备「${ext.alias}」`;
        }
      } catch {
        if (!this.closed) this.error = "移除远端临时设备失败";
      }
      if (!this.closed) cx.notify();
    });
  }

  renderExternalInspectorSheet(t, ext, fgHex, accentHex, monoFont) {
    if (!ext) return null;
    const consumerLabel = this.machineDisplayName(ext.consumerMachine);
    const providerLabel = this.machineDisplayName(ext.providerMachine);
    const remSec = ext.expiresAt ? Math.max(0, Math.floor((ext.expiresAt - Date.now()) / 1000)) : null;
    const tone = ext.isAnytimePeer ? t.ansi6 : t.dim;
    const isCopied = this.copiedLinkId === ext.extId;
    const hubText = ext.hubLabel
      ? `由 ${ext.hubLabel} 中枢建立 · 只读同步`
      : (ext.isAnytimePeer ? "由其他端 Anytime 建立 · 只读同步" : "外部临时 HC 设备 · 只读同步");
    const usageCmd = `hc machine ls && hc exec --on ${ext.alias} -- hostname`;

    return v_flex()
      .id("topo-ext-inspector-sheet")
      .flex_none()
      .h(this.error ? 114 : SHEET_HEIGHT)
      .px(16)
      .py(11)
      .gap(8)
      .bg(t.background)
      .border_t(1)
      .border_color(t.border)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(h_flex().gap(8).items_center()
        .child(div().size(7).rounded_full().flex_none().border(1.5).border_color(tone))
        .child(div().text_size(12.5).font_semibold().text_color(t.foreground)
          .child(`${consumerLabel} ──▶ ${providerLabel}`))
        .child(div().px(7).py(1).rounded_full().bg(hex6(tone) + "1a").font_family(monoFont)
          .text_size(10.5).font_medium().text_color(tone).child(`hc: ${ext.alias}`))
        .when(remSec !== null, (el) => el.child(div().px(6.5).py(1).rounded_full().bg(fgHex + "09").font_family(monoFont)
          .text_size(10.5).text_color(t.muted).child(`剩余 ${formatCountdown(remSec)}`)))
        .child(div().flex_1())
        .child(div().text_size(10.5).text_color(t.dim).child(hubText))
        .child(div()
          .id("topo-ext-close")
          .size(22).rounded_full().flex().items_center().justify_center().cursor_pointer()
          .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.selectedExtId = null; cx.notify(); })
          .child(svg(I("x")).size(10))))
      .child(h_flex().gap(10).items_center()
        .child(h_flex().gap(12).items_center().flex_1().min_w(0).font_family(monoFont).text_size(11).text_color(t.muted)
          .child(`来源中枢 ${ext.hubLabel || "其他端"}`)
          .child("生命周期由建立端管理"))
        .child(h_flex().gap(6).items_center().flex_none()
          .child(h_flex()
            .id("topo-ext-copy")
            .h(28).px(11).gap(5).rounded(7.5).items_center().cursor_pointer()
            .bg(isCopied ? hex6(t.done) + "22" : accentHex + "20")
            .border_1().border_color(isCopied ? hex6(t.done) + "55" : accentHex + "48")
            .text_size(11.5).font_medium().text_color(isCopied ? t.done : t.accent)
            .hover((s) => s.opacity(0.88))
            .tooltip(`复制验证命令：${usageCmd}`)
            .on_click((_e, cx) => {
              cx.write_to_clipboard(usageCmd);
              this.copiedLinkId = ext.extId;
              const gen = ++this.copiedGen;
              cx.timer.after(2000, (cx) => {
                if (!this.closed && this.copiedGen === gen) {
                  this.copiedLinkId = null;
                  cx.notify();
                }
              });
              cx.notify();
            })
            .child(isCopied ? "已复制 ✓" : "复制 hc 命令"))
          .child(h_flex()
            .id("topo-ext-remove")
            .h(28).px(10).gap(5).rounded(7.5).items_center().cursor_pointer()
            .bg(fgHex + "07")
            .border_1().border_color(t.border)
            .text_size(11).font_medium().text_color(t.muted)
            .hover((s) => s.bg(hex6(t.blocked) + "18").border_color(hex6(t.blocked) + "44").text_color(t.blocked))
            .tooltip(`仅从 ${consumerLabel} 强制移除该临时 HC 条目，不影响建立端进程`)
            .on_click((_e, cx) => this.removeExternalPeer(ext, cx))
            .child("移除远端条目"))))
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

    const liveLinks = activePeers();
    const selectedLink = this.selectedLinkId
      ? (liveLinks.find((l) => l.linkId === this.selectedLinkId) ?? null)
      : null;
    if (this.selectedLinkId && !selectedLink) this.selectedLinkId = null;

    // Pre-pass canvas height (reserve sheet if draft, local link, or external synced peer is selected)
    const tentativeSheetH = (this.draft || selectedLink || this.selectedExtId) ? (this.error ? 114 : SHEET_HEIGHT) : 0;
    const tentativeCanvasH = TOPOLOGY_HEIGHT - HEADER_HEIGHT - tentativeSheetH;
    const graph0 = this.buildGraph(tentativeCanvasH, liveLinks);
    const selectedExt = this.selectedExtId
      ? (graph0.externalPeers.find((e) => e.extId === this.selectedExtId) ?? null)
      : null;
    if (this.selectedExtId && !selectedExt) this.selectedExtId = null;

    const sheetH = (this.draft || selectedLink || selectedExt) ? (this.error ? 114 : SHEET_HEIGHT) : 0;
    const canvasH = TOPOLOGY_HEIGHT - HEADER_HEIGHT - sheetH;
    const {
      nodes, byKey, structuralEdges, realCrossEdges, externalPeers, existingDirected, existingEdgeAlias,
    } = sheetH === tentativeSheetH ? graph0 : this.buildGraph(canvasH, liveLinks);
    const onlineCount = nodes.filter((n) => n.connected).length;
    const activeLinkFrom = this.drag?.moved ? this.drag.from : this.linkSource;
    const focalKey = activeLinkFrom || this.hoverNode;

    const pathLayers = [];
    const focalAliasPills = [];

    // 1a. Permanent structural SSH/HC edges (illuminate outgoing edges of hovered/active node)
    const structColor = fgHex + (dark ? "28" : "30");
    const structMutedColor = fgHex + (dark ? "10" : "13");
    const structOfflineColor = fgHex + (dark ? "0e" : "12");
    const pushFocalAliasPill = (id, mid, aliasText) => {
      if (!aliasText) return;
      const pw = Math.min(92, Math.max(42, aliasText.length * 6.5 + 14));
      const ph = 18;
      const px = Math.max(8, Math.min(TOPOLOGY_WIDTH - pw - 8, mid.x - pw / 2));
      const py = Math.max(6, Math.min(canvasH - ph - 6, mid.y - ph / 2));
      focalAliasPills.push(h_flex()
        .id(id)
        .absolute()
        .left(px)
        .top(py)
        .h(ph)
        .px(6)
        .rounded_full()
        .items_center()
        .justify_center()
        .bg(t.popover)
        .border_1()
        .border_color(accentHex + "55")
        .shadow_xs()
        .child(div().max_w(80).truncate().font_family(monoFont).text_size(9.5).font_medium().text_color(t.accent).child(aliasText)));
    };

    for (const e of structuralEdges) {
      const x1 = e.from.x + e.from.w;
      const y1 = e.from.cy;
      const x2 = e.to.x;
      const y2 = e.to.cy;
      const c1x = x1 + (x2 - x1) * 0.45;
      const c2x = x1 + (x2 - x1) * 0.55;
      const isFocalOut = Boolean(focalKey && e.from.key === focalKey && e.connected);
      const col = !e.connected ? structOfflineColor : (isFocalOut ? t.accent : (focalKey ? structMutedColor : structColor));
      const strokePath = PathBuilder.stroke(isFocalOut ? 1.85 : 1.35)
        .move_to(x1, y1)
        .cubic_bezier_to(x2 - 5, y2, c1x, y1, c2x, y2)
        .build();
      const arrowPath = buildArrowheadPath(x2 - 1, y2, c2x, y2, isFocalOut ? 7 : 6, isFocalOut ? 3.6 : 3.1);
      pathLayers.push(globalThis.window.paint_path(strokePath, col).absolute().top(0).left(0).size_full());
      pathLayers.push(globalThis.window.paint_path(arrowPath, col).absolute().top(0).left(0).size_full());
      if (isFocalOut && e.from.key !== "local" && e.alias && e.alias !== e.to.key) {
        const mid = cubicMidpoint(x1, y1, c1x, y1, c2x, y2, x2 - 5, y2);
        pushFocalAliasPill(`topo-edge-s-${e.from.key}-${e.to.key}`, mid, e.alias);
      }
    }

    // 1a-2. Real native cross/reverse permanent edges (e.g. company -> This Mac `home`, company -> pve)
    realCrossEdges.forEach((e, idx) => {
      const hasRev = existingDirected.has(`${e.to.key}->${e.from.key}`);
      const arc = computePermanentCrossArc(e.from, e.to, hasRev, idx);
      const isFocalOut = Boolean(focalKey && e.from.key === focalKey && e.connected);
      const col = !e.connected ? structOfflineColor : (isFocalOut ? t.accent : (focalKey ? structMutedColor : structColor));
      const strokePath = PathBuilder.stroke(isFocalOut ? 1.85 : 1.25)
        .move_to(arc.sx, arc.sy)
        .cubic_bezier_to(arc.ex, arc.ey, arc.c1x, arc.c1y, arc.c2x, arc.c2y)
        .build();
      const arrowPath = buildArrowheadPath(arc.ex, arc.ey, arc.c2x, arc.c2y, isFocalOut ? 7 : 6, isFocalOut ? 3.6 : 3.1);
      pathLayers.push(globalThis.window.paint_path(strokePath, col).absolute().top(0).left(0).size_full());
      pathLayers.push(globalThis.window.paint_path(arrowPath, col).absolute().top(0).left(0).size_full());
      if (isFocalOut && e.alias) {
        pushFocalAliasPill(`topo-edge-c-${e.from.key}-${e.to.key}`, arc.mid, e.alias);
      }
    });

    // 1b. Active reverse/cross-node HC peer arcs + midpoint pills
    const linkPills = [];
    liveLinks.forEach((l, idx) => {
      const from = byKey.get(l.consumer?.machine);
      const to = byKey.get(l.provider?.machine);
      if (!from || !to) return;
      const arc = computePeerArc(from, to, idx, canvasH);
      const remSec = l.expiresAt ? Math.max(0, Math.floor((l.expiresAt - Date.now()) / 1000)) : null;
      const isSelected = this.selectedLinkId === l.linkId;
      const isHovered = this.hoverLinkId === l.linkId;
      const tone = isSelected ? t.accent : (remSec !== null && remSec <= 120 ? t.working : t.done);
      const strokePath = PathBuilder.stroke(isSelected || isHovered ? 2.4 : 1.9)
        .move_to(arc.sx, arc.sy)
        .cubic_bezier_to(arc.ex, arc.ey, arc.c1x, arc.c1y, arc.c2x, arc.c2y)
        .dash_array([6, 4])
        .build();
      const arrowPath = buildArrowheadPath(arc.ex, arc.ey, arc.c2x, arc.c2y, 8, 4.2);
      pathLayers.push(globalThis.window.paint_path(strokePath, tone).absolute().top(0).left(0).size_full());
      pathLayers.push(globalThis.window.paint_path(arrowPath, tone).absolute().top(0).left(0).size_full());

      const pillText = `hc: ${l.alias}`;
      const pillW = remSec !== null ? 138 : 96;
      const pillH = 22;
      const px = Math.max(10, Math.min(TOPOLOGY_WIDTH - pillW - 10, arc.mid.x - pillW / 2));
      const py = Math.max(6, Math.min(canvasH - pillH - 6, arc.mid.y - pillH / 2));
      linkPills.push(h_flex()
        .id(`topo-link-pill-${l.linkId}`)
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
          if (over) this.hoverLinkId = l.linkId;
          else if (this.hoverLinkId === l.linkId) this.hoverLinkId = null;
          cx.notify();
        })
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          this.draft = null;
          this.linkSource = null;
          this.selectedExtId = null;
          this.selectedLinkId = this.selectedLinkId === l.linkId ? null : l.linkId;
          cx.notify();
        })
        .child(div().size(5.5).rounded_full().flex_none().bg(tone))
        .child(div().max_w(82).truncate().font_family(monoFont).text_size(10.5).font_medium().text_color(t.foreground).child(pillText))
        .when(remSec !== null, (el) => el.child(div().flex_none().font_family(monoFont).text_size(10).text_color(tone).child(formatCountdown(remSec)))));
    });

    // 1b-2. Synced external reverse tunnels created by OTHER Anytime hubs (recognized via ANYTIME_PEER_ID)
    externalPeers.forEach((ext, extIdx) => {
      const arc = computePeerArc(ext.from, ext.to, liveLinks.length + extIdx, canvasH);
      const remSec = ext.expiresAt ? Math.max(0, Math.floor((ext.expiresAt - Date.now()) / 1000)) : null;
      const isSelected = this.selectedExtId === ext.extId;
      const isHovered = this.hoverLinkId === ext.extId;
      const baseTone = ext.isAnytimePeer ? t.ansi6 : t.dim;
      const tone = isSelected ? t.accent : baseTone;
      const strokePath = PathBuilder.stroke(isSelected || isHovered ? 2.2 : 1.75)
        .move_to(arc.sx, arc.sy)
        .cubic_bezier_to(arc.ex, arc.ey, arc.c1x, arc.c1y, arc.c2x, arc.c2y)
        .dash_array([5, 4])
        .build();
      const arrowPath = buildArrowheadPath(arc.ex, arc.ey, arc.c2x, arc.c2y, 7.5, 4.0);
      pathLayers.push(globalThis.window.paint_path(strokePath, tone).absolute().top(0).left(0).size_full());
      pathLayers.push(globalThis.window.paint_path(arrowPath, tone).absolute().top(0).left(0).size_full());

      const pillText = `hc: ${ext.alias}`;
      const pillW = remSec !== null ? 138 : 96;
      const pillH = 22;
      const px = Math.max(10, Math.min(TOPOLOGY_WIDTH - pillW - 10, arc.mid.x - pillW / 2));
      const py = Math.max(6, Math.min(canvasH - pillH - 6, arc.mid.y - pillH / 2));
      linkPills.push(h_flex()
        .id(`topo-ext-pill-${ext.extId}`)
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
        .tooltip(ext.hubLabel ? `由 ${ext.hubLabel} 中枢建立的同步反向 HC 链路` : "其他端建立的临时反向 HC 链路")
        .hover((s) => s.bg(t.selected))
        .on_hover((over, cx) => {
          if (over) this.hoverLinkId = ext.extId;
          else if (this.hoverLinkId === ext.extId) this.hoverLinkId = null;
          cx.notify();
        })
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          this.draft = null;
          this.linkSource = null;
          this.selectedLinkId = null;
          this.selectedExtId = this.selectedExtId === ext.extId ? null : ext.extId;
          cx.notify();
        })
        .child(div().size(5.5).rounded_full().flex_none().border(1.5).border_color(tone))
        .child(div().max_w(82).truncate().font_family(monoFont).text_size(10.5).font_medium().text_color(t.foreground).child(pillText))
        .when(remSec !== null, (el) => el.child(div().flex_none().font_family(monoFont).text_size(10).text_color(tone).child(formatCountdown(remSec)))));
    });

    // 1c. Draft preview arc
    if (this.draft) {
      const from = byKey.get(this.draft.consumer);
      const to = byKey.get(this.draft.provider);
      if (from && to) {
        const arc = computePeerArc(from, to, liveLinks.length + externalPeers.length, canvasH);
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

    const hoverOutCount = this.hoverNode && !activeLinkFrom
      ? (
        structuralEdges.filter((e) => e.from.key === this.hoverNode && e.connected).length
        + realCrossEdges.filter((e) => e.from.key === this.hoverNode && e.connected).length
        + liveLinks.filter((l) => l.consumer?.machine === this.hoverNode).length
        + externalPeers.filter((e) => e.consumerMachine === this.hoverNode).length
      )
      : 0;
    const totalReverseCount = liveLinks.length + externalPeers.length;
    const hintText = activeLinkFrom
      ? `正在从 ${this.machineDisplayName(activeLinkFrom)} 连线 · 点选目标节点（Esc 取消）`
      : this.hoverNode
        ? `${this.machineDisplayName(this.hoverNode)} 当前直达 ${hoverOutCount} 台设备 · 拖曳拉线新增反向发现`
        : "拖曳或依次点选两台节点，建立双向 / 跨节点 HC 发现";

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
          } else if (this.selectedLinkId || this.selectedExtId) {
            this.selectedLinkId = null;
            this.selectedExtId = null;
            cx.stop_propagation();
            cx.notify();
          } else if (this.overlayId) {
            closeOverlay(this.overlayId);
          }
        }
      })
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
        .child(div().text_size(13).font_semibold().text_color(t.foreground).child("HC 网络拓扑"))
        .child(h_flex().h(20).px(7).gap(5).rounded_full().items_center().bg(fgHex + "08")
          .child(div().size(5).rounded_full().bg(liveLinks.length > 0 ? t.done : (externalPeers.length > 0 ? t.ansi6 : t.dim)))
          .child(div().text_size(10.5).text_color(t.muted)
            .child(totalReverseCount > 0 ? `${onlineCount} 台在线 · ${totalReverseCount} 条反向 HC` : `${onlineCount} 台在线`)))
        .child(div().flex_1())
        .child(div().truncate().text_size(11).text_color(activeLinkFrom ? t.accent : t.dim).child(hintText))
        .when(liveLinks.length > 0 || this.busy, (el) => el.child(div()
          .id("topo-disconnect-all")
          .h(24).px(8).rounded(6).flex().items_center().cursor_pointer()
          .text_size(11).font_medium().text_color(t.blocked)
          .hover((s) => s.bg(hex6(t.blocked) + "1a"))
          .on_click((_e, cx) => this.snipAllLinks(cx))
          .child(liveLinks.length > 0 ? "全部断开" : "中止挂载")))
        .child(div()
          .id("topo-close")
          .size(26).rounded_full().flex().items_center().justify_center().cursor_pointer()
          .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => { if (this.overlayId) closeOverlay(this.overlayId); })
          .child(svg(I("x")).size(11))))
      .child(div()
        .id("topo-canvas")
        .relative()
        .w_full()
        .h(canvasH)
        .overflow_hidden()
        .bg(canvasBg)
        .on_window_mouse_move((e, cx) => this.handleCanvasMouseMove(e, cx, nodes))
        .on_window_mouse_up("left", (_e, cx) => this.handleCanvasMouseUp(cx, nodes, existingDirected, existingEdgeAlias, externalPeers))
        .on_mouse_down("left", (_e, cx) => {
          if (this.linkSource || this.selectedLinkId || this.selectedExtId) {
            this.linkSource = null;
            this.selectedLinkId = null;
            this.selectedExtId = null;
            cx.notify();
          }
        })
        .child(div().absolute().left(nodes.some((n) => n.col === 2) ? 34 : 110).top(14).text_size(10).font_medium().text_color(t.dim).opacity(0.65).child("本机中枢"))
        .when(nodes.some((n) => n.col === 1), (el) => el.child(div()
          .absolute().left(nodes.some((n) => n.col === 2) ? 316 : 490).top(14)
          .text_size(10).font_medium().text_color(t.dim).opacity(0.65).child("直连节点")))
        .when(nodes.some((n) => n.col === 2), (el) => el.child(div()
          .absolute().left(616).top(14)
          .text_size(10).font_medium().text_color(t.dim).opacity(0.65).child("借道下游")))
        .when(!this.draft && !selectedLink && !selectedExt, (el) => el.child(h_flex()
          .absolute().left(16).bottom(12).gap(14).items_center()
          .child(h_flex().gap(5).items_center()
            .child(div().w(16).h(1.5).bg(fgHex + "38"))
            .child(div().text_size(10).text_color(t.dim).child("固有 HC 链路")))
          .child(h_flex().gap(5).items_center()
            .child(h_flex().gap(2).items_center()
              .child(div().w(4).h(1.5).bg(t.done))
              .child(div().w(4).h(1.5).bg(t.done))
              .child(div().w(4).h(1.5).bg(t.done)))
            .child(div().text_size(10).text_color(t.dim).child("反向 HC 发现（下线自动移除设备）")))
          .when(externalPeers.length > 0, (e) => e.child(h_flex().gap(5).items_center()
            .child(h_flex().gap(2).items_center()
              .child(div().w(4).h(1.5).bg(t.ansi6))
              .child(div().w(4).h(1.5).bg(t.ansi6))
              .child(div().w(4).h(1.5).bg(t.ansi6)))
            .child(div().text_size(10).text_color(t.dim).child("他端同步链路"))))))
        .when(Boolean(this.notice), (el) => el.child(h_flex()
          .absolute().right(14).bottom(10).h(24).px(10).gap(6).rounded_full().items_center()
          .bg(t.popover).border_1().border_color(hex6(t.done) + "48").shadow_sm()
          .child(div().size(5.5).rounded_full().bg(t.done))
          .child(div().max_w(440).truncate().text_size(10.5).text_color(t.foreground).child(this.notice))
          .child(div().id("topo-notice-dismiss").text_size(10).text_color(t.dim).cursor_pointer()
            .hover((s) => s.text_color(t.foreground))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { this.notice = ""; cx.notify(); })
            .child("×"))))
        .children(pathLayers)
        .children(nodes.map((n) => this.renderNodeCard(t, n, dark, fgHex, monoFont, activeLinkFrom)))
        .children(focalAliasPills)
        .children(linkPills))
      .when(Boolean(this.draft), (el) => el.child(this.renderDraftSheet(t, dark, fgHex, accentHex, existingDirected)))
      .when(!this.draft && Boolean(selectedLink), (el) => el.child(this.renderInspectorSheet(t, selectedLink, fgHex, accentHex, monoFont)))
      .when(!this.draft && !selectedLink && Boolean(selectedExt), (el) => el.child(this.renderExternalInspectorSheet(t, selectedExt, fgHex, accentHex, monoFont)));
  }
}
