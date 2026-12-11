// Anytime — Unified Notification Deck (iOS Stacked Cards) + 1v1 Single-Window Timeline.
//
// Mental model:
// - Top: iOS-style stacked notification deck for global pending agents (`blocked` / `done`),
//   collapsing to 0px when clear; click jumps directly, `✓` dismisses `done` with 8s Undo.
// - Below: strict 1v1 session brief & heartbeat timeline for the currently focused terminal
//   (Pi / Claude Code / Antigravity exact JSONL binding + honest unbound/shell fallback).

import { div, svg } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import {
  agents, appHome, checking, exec, focused, hc, layout, panes,
  readTextFile, settings, spaces, terminals, window,
} from "herdr";
import { appIcon, clean } from "./agents.js";
import {
  dismissInboxDone, focusInboxItem, readActiveUndo, readInboxState, undoLastDismissal,
} from "./inbox.js";
import { findNode } from "./sidebar.js";
import { activeSummaryModel } from "./spaces.js";

const MOD = "anytime";
const I = (name) => `mods/${MOD}/icons/${name}.svg`;
const C = (name) => `mods/workspace-chrome/${name}.svg`;

const IDLE_BREAK_SEC = 300; // Collapse idle gaps >= 5 minutes into wavy break
const REFRESH_ACTIVE_MS = 4500;
const REFRESH_IDLE_MS = 12000;
const FP_TTL_MS = 10000;
const TARGET_BACKOFF_MS = 15000;
const DIGEST_WORKING_COOLDOWN_MS = 45000;
const DIGEST_ERR_COOLDOWN_MS = 60000;
const BRIEF_CACHE_STORAGE_KEY = "anytime.timeline.briefs.v1";
const BRIEF_CACHE_MAX = 60;
const PIN_CACHE_STORAGE_KEY = "anytime.timeline.pin.v1";
const PIN_CACHE_MAX = 80;

let cachedPySource = null;

function hex6(color, fallback = "#ffffff") {
  return typeof color === "string" && color.length >= 7 ? color.slice(0, 7) : fallback;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function fmtClock(ms) {
  if (!ms || !Number.isFinite(ms)) return "";
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fmtDayLabel(ms) {
  if (!ms || !Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const now = new Date();
  const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(d, now)) return "Today";
  const yest = new Date(now.getTime() - 86400000);
  if (sameDay(d, yest)) return "Yesterday";
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  if (h < 24) return rm > 0 ? `${h}h${rm}m` : `${h}h`;
  const days = Math.floor(h / 24);
  const rh = h % 24;
  return rh > 0 ? `${days}d${rh}h` : `${days}d`;
}

function fmtAge(ms) {
  if (!ms || !Number.isFinite(ms)) return "";
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 30) return "刚刚";
  return fmtDuration(sec);
}

function sourceBadge(src) {
  if (src === "antigravity") return "agy";
  if (src === "claude") return "cc";
  if (src === "pi") return "pi";
  if (src === "shell") return "shell";
  return null;
}

function safeSlice(str, n) {
  return Array.from(String(str ?? "")).slice(0, n).join("");
}

function isSupportedAgentHint(target) {
  const p = (target.programName || "").toLowerCase();
  return p.includes("claude") || p.includes("antigravity") || p === "agy" || p === "pi" || p === "π";
}

export class TimelinePanel {
  constructor(cx, persist = true) {
    this.persist = persist;
    this.closed = false;
    this.scroll = ScrollHandle.new();
    this.deckScroll = ScrollHandle.new();

    this.deckExpanded = false;
    this.cache = new Map(); // targetKey -> { data, at, error, statusSig }
    this.fpCache = new Map(); // addr -> { fp, at, sig }
    this.targetBackoffUntil = new Map(); // targetKey -> epoch ms
    this.inFlight = new Set(); // targetKey
    this.lastTargetKey = null;
    this.focusGen = 0;
    this.reqSeq = 0;

    this.collapsedBriefs = new Set(); // per-window targetKey (defaults to expanded)
    this.expandedTools = new Set();
    this.expandedText = new Set();
    this.polishedBriefs = new Map(); // exactKey -> { sessKey, goal, now, next, model, at }
    this.latestBriefBySession = new Map(); // sessKey -> { goal, now, next, model, at }
    this.polishingKey = null;
    this.digestCooldownUntil = new Map(); // sessKey -> epoch ms
    this.lastDigestAt = new Map(); // sessKey -> epoch ms
    this.lastDigestError = null;
    this.pinnedSessions = new Map(); // targetKey -> { path, at } (100% local UI memory, zero remote intrusion)
    this.copiedKey = null;
    this.copiedGen = 0;

    if (!checking() && persist) {
      this.loadBriefCache();
      this.loadPinnedSessions();
    }

    if (checking() || !persist) return;
    cx.timer.every(1500, (cx) => {
      if (this.closed || !window()?.visible) return;
      if (!this.isVisible()) return;
      this.syncActive(cx, false, false);
    });
  }

  loadBriefCache() {
    try {
      const saved = JSON.parse(localStorage.getItem(BRIEF_CACHE_STORAGE_KEY) ?? "[]");
      if (!Array.isArray(saved)) return;
      for (const rec of saved) {
        if (!rec || typeof rec.key !== "string" || !rec.goal) continue;
        this.polishedBriefs.set(rec.key, rec);
        if (rec.sessKey) {
          const prev = this.latestBriefBySession.get(rec.sessKey);
          if (!prev || (rec.at ?? 0) >= (prev.at ?? 0)) {
            this.latestBriefBySession.set(rec.sessKey, rec);
          }
        }
      }
    } catch {}
  }

  saveBriefCache() {
    if (checking() || !this.persist) return;
    try {
      const list = [...this.polishedBriefs.values()]
        .sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
        .slice(0, BRIEF_CACHE_MAX);
      localStorage.setItem(BRIEF_CACHE_STORAGE_KEY, JSON.stringify(list));
    } catch {}
  }

  loadPinnedSessions() {
    try {
      const saved = JSON.parse(localStorage.getItem(PIN_CACHE_STORAGE_KEY) ?? "{}");
      if (!saved || typeof saved !== "object" || Array.isArray(saved)) return;
      for (const [k, v] of Object.entries(saved)) {
        if (v && typeof v.path === "string" && v.path) this.pinnedSessions.set(k, v);
      }
    } catch {}
  }

  savePinnedSessions() {
    if (checking() || !this.persist) return;
    try {
      const entries = [...this.pinnedSessions.entries()]
        .sort((a, b) => (b[1]?.at ?? 0) - (a[1]?.at ?? 0))
        .slice(0, PIN_CACHE_MAX);
      localStorage.setItem(PIN_CACHE_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
    } catch {}
  }

  pinSession(targetKey, path, cx) {
    if (!targetKey || !path) return;
    this.pinnedSessions.set(targetKey, { path, at: Date.now() });
    this.savePinnedSessions();
    this.cache.delete(targetKey);
    this.targetBackoffUntil.delete(targetKey);
    this.syncActive(cx, true, false);
  }

  unpinSession(targetKey, cx) {
    if (!targetKey) return;
    this.pinnedSessions.delete(targetKey);
    this.savePinnedSessions();
    this.cache.delete(targetKey);
    this.targetBackoffUntil.delete(targetKey);
    this.syncActive(cx, true, false);
  }

  digestKeys(target, data) {
    const turns = Array.isArray(data?.turns) ? data.turns : [];
    const last = turns[turns.length - 1];
    const lastTs = last?.endTs || last?.ts || data?.updatedAt || 0;
    const stateBucket = target.status === "blocked" || target.status === "error"
      ? "urgent"
      : target.status === "working"
        ? "work"
        : "ready";
    const sessKey = data?.sessionId || target.key;
    const model = activeSummaryModel();
    const exactKey = `${sessKey}::${turns.length}:${lastTs}:${stateBucket}:${model}`;
    return { sessKey, exactKey, stateBucket };
  }

  close() {
    this.closed = true;
  }

  isVisible() {
    const root = layout();
    const panel = findNode(root, "panel");
    const body = findNode(root, "panel-body");
    return Boolean(panel && !panel.hidden && (body?.active === "timeline" || body?.active === "chat"));
  }

  resolveFocusTarget() {
    const foc = focused();
    const allPanes = panes();
    const allTerms = terminals();
    const allSpaces = spaces();
    const allAgents = agents();

    // Check explicit focused terminal first (supports layout terminal blocks without a pane)
    let pane = null;
    let directAddr = null;
    if (foc?.pane) {
      pane = allPanes.find((p) => p.pane === foc.pane) ?? null;
    }
    if (!pane && foc?.terminal) {
      pane = allPanes.find((p) => p.terminal === foc.terminal) ?? null;
      if (!pane) directAddr = foc.terminal;
    }
    if (!pane && !directAddr) {
      pane = allPanes.find((p) => p.focused) ?? null;
    }
    if (!pane && !directAddr && foc?.shown) {
      pane = allPanes.find((p) => p.pane === foc.shown) ?? null;
    }

    const tabMap = new Map();
    const spaceByTab = new Map();
    for (const s of allSpaces) {
      for (const tab of s.tabs ?? []) {
        tabMap.set(tab.id, tab);
        spaceByTab.set(tab.id, s);
      }
    }

    const tab = pane ? tabMap.get(pane.tab) : (foc?.tab ? tabMap.get(foc.tab) : null);
    const space = pane ? spaceByTab.get(pane.tab) : (allSpaces.find((s) => s.active) ?? null);
    const address = pane?.terminal ?? directAddr ?? null;
    const term = address ? (allTerms.find((x) => x.address === address) ?? null) : null;
    const agent = address ? (allAgents.find((x) => x.address === address) ?? null) : null;

    const machine = space?.machine ?? term?.machine ?? null;
    const cwd = pane?.cwd || term?.cwd || space?.folder || "";
    const program = pane?.program ?? term?.program ?? agent?.program ?? null;
    const programName = program?.name || program?.key || "";
    const rawTitle = clean(pane?.title || term?.title || agent?.title || "");
    const tabName = tab?.name || "";
    const displayTitle = (tab?.named ? tabName : "")
      || rawTitle
      || tabName
      || programName
      || (address ? `Terminal ${address}` : "当前会话");

    const termStrStatus = typeof term?.status === "string" ? term.status : term?.status?.state;
    const liveStatus = agent?.status || termStrStatus || "idle";
    const isErr = (term?.report?.state === "error" || termStrStatus === "error") && liveStatus !== "working";
    const status = isErr ? "error" : liveStatus;
    const blockKind = isErr ? "error" : (status === "blocked" ? (term?.report?.kind || "") : "");
    const statusMsg = status === "working" ? "" : (agent?.message || term?.report?.msg || "").trim();
    const turn = typeof term?.turn === "number" ? term.turn : 0;
    const incarnation = term?.created_ms ? String(term.created_ms) : (term?.pid ? `p${term.pid}` : "0");

    // Key identifies the exact terminal incarnation (not just cwd)
    const key = `${machine ?? "local"}::${address ?? pane?.pane ?? "none"}::${incarnation}`;
    const statusSig = `${status}::${turn}::${rawTitle}::${cwd}::${programName}`;

    return {
      key,
      statusSig,
      machine,
      address,
      paneId: pane?.pane ?? null,
      cwd,
      program,
      programName,
      rawTitle,
      tabName,
      displayTitle,
      status,
      blockKind,
      statusMsg,
      turn,
      createdMs: term?.created_ms ?? 0,
      statusMs: term?.status_ms ?? 0,
      pid: term?.pid ?? null,
      labels: term?.labels ?? {},
    };
  }

  async getScriptSource() {
    if (cachedPySource) return cachedPySource;
    try {
      const src = await readTextFile(`${appHome()}/mods/${MOD}/transcript.py`);
      if (typeof src === "string" && src.trim()) {
        cachedPySource = src;
        return src;
      }
      return "";
    } catch {
      return "";
    }
  }

  async getFingerprint(target, force = false) {
    const base = {
      app: "",
      program: target.programName || "",
      fgName: "",
      pid: target.pid || null,
      rootPid: target.pid || null,
      cwd: target.cwd || "",
      argv: [],
      labels: target.labels || {},
      title: target.rawTitle || "",
      tabName: target.tabName || "",
      createdMs: target.createdMs || 0,
      statusMs: target.statusMs || 0,
      status: target.status || "idle",
      blockKind: target.blockKind || "",
      statusMsg: target.statusMsg || "",
    };
    if (!target.address) return base;

    const cached = this.fpCache.get(target.address);
    const now = Date.now();
    if (!force && cached && cached.sig === target.statusSig && (now - cached.at) < FP_TTL_MS) {
      return {
        ...cached.fp,
        status: base.status,
        blockKind: base.blockKind,
        statusMsg: base.statusMsg,
        title: base.title || cached.fp.title,
        tabName: base.tabName,
      };
    }

    try {
      const r = await hc(["get", target.address, "--json"]);
      if (r.code === 0 && (r.stdout || "").trim()) {
        const info = JSON.parse(r.stdout.trim());
        const fg = info?.foreground || {};
        const st = info?.status || {};
        const merged = {
          ...base,
          app: st.app || "",
          fgName: fg.name || "",
          pid: fg.pid ?? info?.pid ?? base.pid,
          rootPid: info?.pid ?? base.rootPid,
          cwd: fg.cwd || info?.cwd || base.cwd,
          argv: Array.isArray(fg.argv) && fg.argv.length ? fg.argv : (Array.isArray(info?.argv) ? info.argv : []),
          labels: (info?.labels && typeof info.labels === "object") ? info.labels : base.labels,
          title: clean(info?.title || base.title),
          createdMs: info?.created_ms ?? base.createdMs,
          statusMs: info?.status_ms ?? base.statusMs,
        };
        this.fpCache.set(target.address, { fp: merged, at: now, sig: target.statusSig });
        return merged;
      }
    } catch {}
    return base;
  }

  syncActive(cx, force = false, fromRender = false) {
    const target = this.resolveFocusTarget();
    if (!target.address && !target.cwd) return;

    const switched = target.key !== this.lastTargetKey;
    if (switched) {
      this.lastTargetKey = target.key;
      this.focusGen += 1;
      if (!fromRender) cx.notify();
    }

    const now = Date.now();
    if (!force && now < (this.targetBackoffUntil.get(target.key) ?? 0)) return;

    const prev = this.cache.get(target.key);
    const sigChanged = Boolean(prev && prev.statusSig !== target.statusSig);
    const ttl = target.status === "working" || target.status === "blocked" ? REFRESH_ACTIVE_MS : REFRESH_IDLE_MS;

    if (this.inFlight.has(target.key)) return;
    if (!force && prev && !sigChanged && (now - prev.at) < ttl) {
      if (!fromRender && prev.data && this.shouldRunDigest(target, prev.data, false)) {
        cx.spawn(async (cx) => this.runDigestAsync(target, prev.data, cx, false));
      }
      return;
    }

    const myFocusGen = this.focusGen;
    const myReqSeq = ++this.reqSeq;
    this.inFlight.add(target.key);
    if (!fromRender) cx.notify();

    cx.spawn(async (cx) => {
      let freshData = null;
      try {
        const data = await this.fetchTranscript(target, prev?.data ?? null, force || sigChanged);
        if (this.closed) return;
        // ABA guard: only commit if this response is still relevant for the key
        if (myReqSeq < this.reqSeq && myFocusGen !== this.focusGen && target.key === this.lastTargetKey) return;
        this.targetBackoffUntil.delete(target.key);
        this.cache.set(target.key, {
          data,
          at: Date.now(),
          error: null,
          statusSig: target.statusSig,
        });
        freshData = data;
      } catch (err) {
        if (this.closed) return;
        this.targetBackoffUntil.set(target.key, Date.now() + TARGET_BACKOFF_MS);
        const existing = this.cache.get(target.key);
        this.cache.set(target.key, {
          data: existing?.data ?? null,
          at: Date.now(),
          error: String(err?.message ?? err ?? "读取失败").slice(0, 120),
          statusSig: target.statusSig,
        });
      } finally {
        this.inFlight.delete(target.key);
        if (!this.closed) cx.notify();
      }
      // Run AI digest inside this already-spawned async task (never nest cx.spawn inside AsyncCx!)
      if (!this.closed && freshData && target.key === this.lastTargetKey && this.isVisible()) {
        await this.runDigestAsync(target, freshData, cx, false);
      }
    });
  }

  async fetchTranscript(target, prevData, forceFp) {
    const fp = await this.getFingerprint(target, forceFp);
    const pin = this.pinnedSessions.get(target.key);
    if (pin?.path) fp.pinnedPath = pin.path;
    // Attach conditional file-identity check ONLY when we already have parsed turns AND status didn't flip urgency
    const prevId = prevData?.fileIdentity;
    const prevUrgent = Boolean(prevData?.brief?.urgent);
    const curUrgent = target.status === "blocked" || target.status === "error";
    if (prevId && prevId.path && prevUrgent === curUrgent && !forceFp) {
      fp.prevPath = prevId.path;
      fp.prevDev = prevId.dev;
      fp.prevIno = prevId.ino;
      fp.prevSize = prevId.size;
      fp.prevMtimeNs = prevId.mtimeNs;
    }

    const fpJson = JSON.stringify(fp);
    let res = null;
    if (!target.machine) {
      const scriptPath = `${appHome()}/mods/${MOD}/transcript.py`;
      res = await exec("python3", ["-B", scriptPath, "--fingerprint-json", fpJson, "--max-turns", "24"], { timeout: 6500 });
    } else {
      const pySrc = await this.getScriptSource();
      if (!pySrc) throw new Error("无法读取本地 transcript.py");
      res = await exec("python3", ["-B", "-c", pySrc, "--fingerprint-json", fpJson, "--max-turns", "24"], {
        on: target.machine,
        timeout: 8500,
      });
    }

    if (!res || res.code !== 0) {
      throw new Error((res?.stderr || res?.stdout || `exit ${res?.code ?? "?"}`).trim() || "远程读取超时");
    }
    const parsed = JSON.parse((res.stdout || "").trim());
    if (!parsed || !parsed.ok) {
      throw new Error(parsed?.error || "解析会话记录失败");
    }

    // Conditional unchanged short-circuit: preserve previous turns & artifacts, update live status hints
    if (parsed.unchanged && prevData) {
      const nextBrief = prevData.brief ? { ...prevData.brief } : null;
      if (nextBrief) {
        if (target.status === "blocked" || target.status === "error") {
          nextBrief.urgent = true;
          if (target.statusMsg) nextBrief.next = target.statusMsg;
        } else if (target.status === "working") {
          nextBrief.urgent = false;
        }
      }
      return {
        ...prevData,
        binding: parsed.binding ?? prevData.binding,
        bindingReason: parsed.bindingReason ?? prevData.bindingReason,
        fileIdentity: parsed.fileIdentity ?? prevData.fileIdentity,
        brief: nextBrief,
      };
    }

    // Plain shell fallback: read a tiny live tail ONLY for plain shells (never forge agent turns)
    if (parsed.binding === "unsupported" && target.address) {
      let tailLine = target.statusMsg || "";
      try {
        const r = await hc(["read", target.address, "--lines", "30"]);
        if (r.code === 0 && r.stdout) {
          const lines = r.stdout
            .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
            .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
            .replace(/\r/g, "")
            .split("\n")
            .map((l) => l.trim())
            .filter((l) => l.length >= 2 && !/^[─━═\-_=·•\s]{4,}$/.test(l));
          if (lines.length) tailLine = lines[lines.length - 1];
        }
      } catch {}
      parsed.screenTail = tailLine.length > 130 ? `${tailLine.slice(0, 129)}…` : tailLine;
    }

    return parsed;
  }

  shouldRunDigest(target, data, force = false) {
    if (checking() || !this.persist || this.closed) return false;
    if (!data?.turns?.length || data.binding === "unbound" || data.binding === "unsupported") return false;
    const { sessKey, exactKey, stateBucket } = this.digestKeys(target, data);
    if (!force && this.polishedBriefs.has(exactKey)) return false;
    if (this.polishingKey) return false;
    const now = Date.now();
    if (!force) {
      if (now < (this.digestCooldownUntil.get(sessKey) ?? 0)) return false;
      const hasPrior = this.latestBriefBySession.has(sessKey);
      if (hasPrior && stateBucket === "work" && now - (this.lastDigestAt.get(sessKey) ?? 0) < DIGEST_WORKING_COOLDOWN_MS) {
        return false;
      }
    }
    return true;
  }

  async runDigestAsync(target, data, cx, force = false) {
    if (!this.shouldRunDigest(target, data, force)) return;
    const { sessKey, exactKey } = this.digestKeys(target, data);
    const now = Date.now();
    this.polishingKey = exactKey;
    this.lastDigestAt.set(sessKey, now);
    this.lastDigestError = null;
    cx.notify();

    const lines = data.turns.slice(-8).map((t) => {
      const who = t.role === "user" ? "User" : (t.kind === "asked" ? "Asked" : "Agent");
      const meta = (t.toolsCount ?? 0) > 0
        ? ` [${t.toolsCount}工具${(t.errorsCount ?? 0) > 0 ? `,${t.errorsCount}错` : ""}]`
        : "";
      return `${who}${meta}: ${safeSlice(t.text || "", 160)}`;
    });
    const arts = (data.artifacts ?? []).map((a) => `${a.kind}:${a.label}`).join(", ");
    if (arts) lines.push(`产物: ${arts}`);
    if (data.activeTool?.name) lines.push(`当前工具: ${data.activeTool.name} ${data.activeTool.summary || ""}`.trim());
    if (target.statusMsg) lines.push(`状态提示: ${safeSlice(target.statusMsg, 120)}`);
    const excerpt = lines.join("\n");

    try {
      const script = `${appHome()}/mods/${MOD}/summarize.py`;
      const res = await exec("python3", [
        script,
        activeSummaryModel(),
        String(target.status || "idle"),
        String(target.displayTitle || ""),
        excerpt,
        "brief",
      ], { timeout: 22000 });
      if (this.closed) return;
      if (res.code === 0 && (res.stdout || "").trim()) {
        const obj = JSON.parse(res.stdout.trim());
        if (obj && (obj.goal || obj.now || obj.next)) {
          const rec = {
            key: exactKey,
            sessKey,
            goal: obj.goal || data.brief?.goal || "",
            now: obj.now || data.brief?.now || "",
            next: obj.next || data.brief?.next || "",
            model: obj.model || "",
            at: Date.now(),
          };
          this.polishedBriefs.set(exactKey, rec);
          this.latestBriefBySession.set(sessKey, rec);
          this.digestCooldownUntil.delete(sessKey);
          this.lastDigestError = null;
          this.saveBriefCache();
        } else {
          this.lastDigestError = "摘要返回为空";
          this.digestCooldownUntil.set(sessKey, Date.now() + DIGEST_ERR_COOLDOWN_MS);
        }
      } else {
        this.lastDigestError = (res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 80);
        this.digestCooldownUntil.set(sessKey, Date.now() + DIGEST_ERR_COOLDOWN_MS);
      }
    } catch (err) {
      this.lastDigestError = String(err?.message ?? err ?? "摘要失败").slice(0, 80);
      this.digestCooldownUntil.set(sessKey, Date.now() + DIGEST_ERR_COOLDOWN_MS);
    } finally {
      if (this.polishingKey === exactKey) this.polishingKey = null;
      if (!this.closed) cx.notify();
    }
  }

  copyValue(key, value, cx) {
    cx.write_to_clipboard(value);
    this.copiedKey = key;
    const gen = ++this.copiedGen;
    cx.timer.after(1800, (cx) => {
      if (!this.closed && this.copiedGen === gen) {
        this.copiedKey = null;
        cx.notify();
      }
    });
    cx.notify();
  }

  // ---------------- Top iOS Stacked Notification Deck ----------------

  renderDeckCard(t, item, monoFont, fgHex, isTopCollapsed, extraCount, cx) {
    const isBlocked = item.status === "blocked";
    const blockedHex = hex6(t.blocked, "#e07396");
    const doneHex = hex6(t.done, "#7ac29c");
    const dotColor = isBlocked ? t.blocked : t.done;
    const cardBorder = isBlocked ? blockedHex + "4D" : t.border;
    const cardBg = isBlocked ? blockedHex + "0B" : t.raised;

    return v_flex()
      .id(`deck-card-${item.id}`)
      .w_full()
      .px(10)
      .py(8.5)
      .gap(4)
      .rounded(10)
      .bg(cardBg)
      .border_1()
      .border_color(cardBorder)
      .shadow_xs()
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        this.deckExpanded = false;
        focusInboxItem(item);
        cx.timer.after(120, (cx) => {
          if (!this.closed) this.syncActive(cx, false, false);
        });
        cx.notify();
      })
      // Row 1: status dot + title + remote pill + age + optional stack expand pill
      .child(h_flex().items_center().gap(6)
        .child(h_flex().size(12).flex_none().items_center().justify_center().rounded_full()
          .bg((isBlocked ? blockedHex : doneHex) + "28")
          .child(div().size(6).rounded_full().bg(dotColor)))
        .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(t.foreground).child(item.title))
        .when(Boolean(item.machine), (el) => el.child(div()
          .flex_none().px(4.5).h(15).rounded(4).flex().items_center()
          .bg(fgHex + "0C").font_family(monoFont).text_size(9.5).text_color(t.muted)
          .child(item.machine)))
        .when(Boolean(item.at), (el) => el.child(div()
          .flex_none().font_family(monoFont).text_size(9.5).text_color(t.dim)
          .child(fmtAge(item.at))))
        .when(isTopCollapsed && extraCount > 0, (el) => el.child(h_flex()
          .id("deck-expand-pill")
          .h(18)
          .px(5.5)
          .gap(2.5)
          .flex_none()
          .items_center()
          .rounded_full()
          .bg(fgHex + "12")
          .hover((s) => s.bg(fgHex + "20"))
          .font_family(monoFont)
          .text_size(10)
          .font_semibold()
          .text_color(t.foreground)
          .tooltip(`展开全部 ${extraCount + 1} 条待处理通知`)
          .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
          .on_click((_ev, cx) => {
            cx.stop_propagation();
            this.deckExpanded = true;
            cx.notify();
          })
          .child(`+${extraCount}`)
          .child(svg(C("chevron-down")).size(9.5).text_color(t.muted)))))
      // Row 2: summary/reason subtitle + optional helper hint + `done` ✓ dismiss button
      .child(h_flex().items_center().gap(6).pl(18)
        .child(div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(11)
          .text_color(isBlocked ? t.blocked : t.muted)
          .child(item.subtitle || (isBlocked ? "等待处理" : "已完成")))
        .when((item.blockedHelpers ?? 0) > 0, (el) => el.child(div()
          .flex_none().px(4.5).h(15).rounded(4).flex().items_center()
          .bg(blockedHex + "1E").text_size(9.5).font_medium().text_color(t.blocked)
          .child(`+${item.blockedHelpers} 助手`)))
        .when(!isBlocked, (el) => el.child(h_flex()
          .id(`deck-dismiss-${item.addr}`)
          .size(18)
          .flex_none()
          .items_center()
          .justify_center()
          .rounded(5)
          .text_color(t.dim)
          .hover((s) => s.bg(doneHex + "24").text_color(t.done))
          .tooltip("标记已处理（8秒内可撤销）")
          .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
          .on_click((_ev, cx) => {
            cx.stop_propagation();
            dismissInboxDone(item);
            cx.notify();
          })
          .child(svg(I("check")).size(10.5)))));
  }

  renderStackedDeck(t, monoFont, fgHex, cx) {
    const inbox = readInboxState();
    const undo = readActiveUndo();
    const items = Array.isArray(inbox?.items) ? inbox.items : [];

    if (items.length <= 1 && this.deckExpanded) {
      this.deckExpanded = false;
    }

    if (items.length === 0 && !undo) return null;

    const undoStrip = undo ? h_flex()
      .id("deck-undo-bar")
      .w_full()
      .h(26)
      .px(9)
      .gap(6)
      .rounded(7)
      .items_center()
      .bg(t.raised)
      .border_1()
      .border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child(`已忽略「${undo.title}」`))
      .child(div()
        .id("deck-undo-btn")
        .flex_none()
        .px(6)
        .h(18)
        .rounded(5)
        .flex()
        .items_center()
        .cursor_pointer()
        .bg(hex6(t.accent, "#6b9eff") + "1E")
        .hover((s) => s.opacity(0.85))
        .text_size(10.5)
        .font_semibold()
        .text_color(t.accent)
        .on_click((_e, cx) => {
          undoLastDismissal();
          cx.notify();
        })
        .child("撤销")) : null;

    if (items.length === 0) {
      return v_flex().flex_none().px(12).pt(8).pb(4).child(undoStrip);
    }

    if (!this.deckExpanded) {
      const top = items[0];
      const extra = items.length - 1;
      return v_flex()
        .flex_none()
        .px(12)
        .pt(8)
        .pb(4)
        .gap(5)
        .when(Boolean(undoStrip), (el) => el.child(undoStrip))
        .child(v_flex().w_full().items_stretch()
          .child(this.renderDeckCard(t, top, monoFont, fgHex, true, extra, cx))
          // iOS lock-screen stacked peek layer #2
          .when(items.length >= 2, (el) => el.child(div()
            .id("deck-peek-1")
            .mx(7)
            .h(5.5)
            .rounded_b(8)
            .bg(t.raised)
            .border_b(1)
            .border_l(1)
            .border_r(1)
            .border_color(t.border)
            .opacity(0.82)
            .cursor_pointer()
            .hover((s) => s.opacity(1))
            .tooltip(`点击展开 ${items.length} 条待处理通知`)
            .on_click((_e, cx) => {
              this.deckExpanded = true;
              cx.notify();
            })))
          // iOS lock-screen stacked peek layer #3
          .when(items.length >= 3, (el) => el.child(div()
            .id("deck-peek-2")
            .mx(15)
            .h(4.5)
            .rounded_b(7)
            .bg(t.raised)
            .border_b(1)
            .border_l(1)
            .border_r(1)
            .border_color(t.border)
            .opacity(0.52)
            .cursor_pointer()
            .hover((s) => s.opacity(0.85))
            .on_click((_e, cx) => {
              this.deckExpanded = true;
              cx.notify();
            }))));
    }

    // Expanded scrollable stack
    return v_flex()
      .flex_none()
      .px(12)
      .pt(8)
      .pb(6)
      .gap(6)
      .border_b(1)
      .border_color(t.border)
      .child(h_flex().items_center().justify_between().px(2)
        .child(h_flex().items_center().gap(6)
          .child(div().text_size(11).font_semibold().text_color(t.muted).child(`待处理通知 · ${items.length}`))
          .when(inbox.blocked > 0, (el) => el.child(div().text_size(10).text_color(t.blocked).child(`${inbox.blocked} 阻塞`)))
          .when(inbox.done > 0, (el) => el.child(div().text_size(10).text_color(t.done).child(`${inbox.done} 完成`))))
        .child(h_flex()
          .id("deck-collapse-btn")
          .h(20)
          .px(6)
          .gap(3)
          .rounded(5.5)
          .items_center()
          .cursor_pointer()
          .text_size(10.5)
          .text_color(t.dim)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => {
            this.deckExpanded = false;
            cx.notify();
          })
          .child("收起")))
      .when(Boolean(undoStrip), (el) => el.child(undoStrip))
      .child(v_flex()
        .id("deck-expanded-scroll")
        .w_full()
        .max_h(216)
        .gap(5)
        .overflow_y_scrollbar()
        .mode("hover")
        .track_scroll(this.deckScroll)
        .children(items.map((item) => this.renderDeckCard(t, item, monoFont, fgHex, false, 0, cx))));
  }

  // ---------------- 1v1 Single-Window Header, Brief & Timeline ----------------

  renderHeader(t, target, entry, loading, monoFont, fgHex, cx) {
    const data = entry?.data;
    const srcTag = sourceBadge(data?.source);
    const binding = data?.binding;
    const isLocalPin = data?.bindingReason === "local_pin";
    const bindingHint = isLocalPin
      ? { label: "已指认 ×", color: t.accent, tip: "本机已手动关联此会话（点击解除关联恢复自动探测）", removable: true }
      : binding === "tentative"
        ? { label: "推测", color: t.dim, tip: `按工作目录与时间推测绑定（${data?.bindingReason || ""}）`, removable: false }
        : binding === "unbound"
          ? { label: "未绑定", color: t.working, tip: `未找到唯一匹配的会话文件（${data?.bindingReason || ""}），不猜测其他窗口`, removable: false }
          : null;

    return h_flex()
      .flex_none()
      .h(38)
      .px(12)
      .gap(6.5)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .when(Boolean(target.program), (el) => el.child(appIcon(target.program, 13.5, t)))
      .when(!target.program, (el) => el.child(svg(I("timeline")).size(13.5).flex_none().text_color(t.muted)))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(target.displayTitle))
      .when(Boolean(target.machine), (el) => el.child(div()
        .flex_none().px(5.5).h(17).rounded(4.5).flex().items_center()
        .bg(fgHex + "0C").font_family(monoFont).text_size(10).text_color(t.muted)
        .child(target.machine)))
      .when(Boolean(srcTag), (el) => el.child(div()
        .flex_none().font_family(monoFont).text_size(10).text_color(t.dim)
        .child(srcTag)))
      .when(Boolean(bindingHint), (el) => el.child(div()
        .id("tl-binding-badge")
        .flex_none().px(4.5).h(15).rounded(4).flex().items_center()
        .bg(fgHex + "0A").text_size(9.5).text_color(bindingHint.color)
        .when(Boolean(bindingHint.removable), (d) => d.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.unpinSession(target.key, cx)))
        .tooltip(bindingHint.tip)
        .child(bindingHint.label)))
      .child(div()
        .id("tl-refresh")
        .size(24)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .rounded(6)
        .cursor_pointer()
        .text_color(loading ? t.accent : t.dim)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("刷新当前窗口时间轴")
        .on_click((_e, cx) => this.syncActive(cx, true, false))
        .child(svg(I("refresh")).size(12.5).when(loading, (s) => s.spin(900))));
  }

  renderBriefCard(t, target, data, monoFont, fgHex, cx) {
    const rawBrief = data?.brief;
    if (!rawBrief) return null;
    const { sessKey, exactKey } = this.digestKeys(target, data);
    const exactDigest = this.polishedBriefs.get(exactKey) ?? null;
    const digest = exactDigest ?? this.latestBriefBySession.get(sessKey) ?? null;
    const polishing = this.polishingKey === exactKey;
    const collapsed = this.collapsedBriefs.has(target.key);
    const brief = digest
      ? {
          ...rawBrief,
          goal: digest.goal || rawBrief.goal,
          now: digest.now || rawBrief.now,
          next: rawBrief.urgent && target.statusMsg ? rawBrief.next : (digest.next || rawBrief.next),
        }
      : rawBrief;

    const artifacts = Array.isArray(data?.artifacts) ? data.artifacts : [];
    const accentHex = hex6(t.accent, "#6b9eff");
    const doneHex = hex6(t.done, "#7ac29c");
    const workHex = hex6(t.working, "#e5b567");
    const blockedHex = hex6(t.blocked, "#e07396");
    const isWorking = target.status === "working";
    const nowTone = isWorking ? t.working : t.done;
    const nowHex = isWorking ? workHex : doneHex;

    const epHint = rawBrief.episodeStartKnown === false
      ? "阶段起点超出窗口"
      : rawBrief.focusSliced
        ? `近期焦点 · ${fmtAge(rawBrief.episodeStartTs)}`
        : (rawBrief.episodeStartTs && Date.now() - rawBrief.episodeStartTs >= 60_000)
          ? `本阶段 · ${fmtAge(rawBrief.episodeStartTs)}`
          : "";

    const iconChip = (bgHex, col, iconPath, spin = false) => h_flex()
      .size(18)
      .flex_none()
      .mt(1)
      .rounded(5)
      .items_center()
      .justify_center()
      .bg(bgHex + "20")
      .child(svg(iconPath).size(spin ? 11.5 : 10.5).text_color(col).when(spin, (s) => s.spin(900)));

    return v_flex()
      .flex_none()
      .mx(12)
      .mt(8)
      .mb(4)
      .px(11)
      .py(collapsed ? 7.5 : 9.5)
      .gap(6)
      .rounded(10)
      .bg(t.raised)
      .border_1()
      .border_color(brief.urgent ? blockedHex + "44" : t.border)
      // Goal row (1-line compact when collapsed; crisp summary when expanded)
      .child(h_flex()
        .id("tl-brief-toggle")
        .gap(7.5)
        .items_start()
        .cursor_pointer()
        .on_click((_e, cx) => {
          if (this.collapsedBriefs.has(target.key)) this.collapsedBriefs.delete(target.key);
          else this.collapsedBriefs.add(target.key);
          cx.notify();
        })
        .child(iconChip(accentHex, t.accent, I("target")))
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(div()
            .w_full()
            .when(collapsed, (d) => d.truncate())
            .text_size(12.5)
            .line_height("17px")
            .font_semibold()
            .text_color(t.foreground)
            .child(brief.goal || target.displayTitle))
          .when(!collapsed && Boolean(epHint || digest || polishing), (el) => el.child(h_flex().gap(6).items_center()
            .when(Boolean(epHint), (x) => x.child(div().text_size(10).text_color(t.dim).child(epHint)))
            .when(polishing, (x) => x.child(div().text_size(10).text_color(t.accent).child("✦ 提炼摘要…")))
            .when(!polishing && Boolean(digest), (x) => x.child(div().text_size(10).text_color(t.accent).opacity(0.85).child("✦ 摘要")))))
          .when(collapsed, (el) => el.child(div()
            .w_full().truncate().text_size(11).text_color(brief.urgent ? t.blocked : t.muted)
            .child(brief.urgent ? brief.next : (brief.now || "")))))
        // Refresh AI Digest button (auto-runs once per turn; click forces refresh)
        .when((data?.turns?.length ?? 0) > 0, (el) => el.child(h_flex()
          .id("tl-brief-polish")
          .size(20)
          .flex_none()
          .items_center()
          .justify_center()
          .rounded(5)
          .cursor_pointer()
          .text_color(polishing || exactDigest ? t.accent : t.dim)
          .hover((s) => s.bg(t.hover).text_color(t.accent))
          .tooltip(polishing ? "正在提炼摘要…" : (this.lastDigestError ? `上次摘要失败（${this.lastDigestError}），点击重试` : "刷新本窗口 AI 摘要"))
          .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
          .on_click((_ev, cx) => {
            cx.stop_propagation();
            cx.spawn(async (cx) => this.runDigestAsync(target, data, cx, true));
          })
          .child(div().text_size(11.5).child(polishing ? "…" : "✦"))))
        .child(svg(C(collapsed ? "chevron-right" : "chevron-down"))
          .size(11).flex_none().mt(3.5).text_color(t.dim)))
      .when(!collapsed, (card) => card
        // Now row
        .child(h_flex().gap(7.5).items_start()
          .child(isWorking
            ? h_flex().size(18).flex_none().mt(1).rounded(5).items_center().justify_center().bg(workHex + "24")
              .child(div().size(6.5).rounded_full().bg(t.working))
            : iconChip(nowHex, nowTone, I("check"), false))
          .child(div()
            .flex_1().min_w(0).text_size(11.5).line_height("16.5px").text_color(t.muted)
            .child(brief.now || "会话进行中")))
        // Next / Blocked row
        .child(h_flex().gap(7.5).items_start()
          .child(iconChip(brief.urgent ? blockedHex : fgHex, brief.urgent ? t.blocked : t.muted, I("arrow-up-right")))
          .child(div()
            .flex_1().min_w(0).text_size(11.5).line_height("16.5px")
            .when(brief.urgent, (d) => d.font_medium())
            .text_color(brief.urgent ? t.blocked : t.foreground)
            .child(brief.next || "可继续下达指令")))
        // Verified Paired Artifacts (Files / Commits / URLs)
        .when(artifacts.length > 0, (c) => c
          .child(div().w_full().h(1).bg(t.border).opacity(0.55).my(1))
          .child(h_flex().flex_wrap().gap(5).items_center()
            .children(artifacts.map((art, idx) => {
              const ck = `art-${idx}-${art.value}`;
              const copied = this.copiedKey === ck;
              const isFile = art.kind === "file";
              const isCommit = art.kind === "commit";
              const chipTone = copied ? t.done : isCommit ? t.accent : isFile ? t.foreground : t.muted;
              const chipBg = copied
                ? doneHex + "20"
                : isCommit
                  ? accentHex + "16"
                  : fgHex + "0B";
              const tip = isFile && art.detail ? `已修改文件（点击复制路径）：${art.detail}` : `点击复制：${art.value}`;
              return h_flex()
                .id(ck)
                .h(20)
                .px(6.5)
                .gap(4)
                .rounded(5.5)
                .items_center()
                .cursor_pointer()
                .bg(chipBg)
                .hover((s) => s.opacity(0.82))
                .tooltip(tip)
                .on_click((_e, cx) => this.copyValue(ck, art.value, cx))
                .when(art.kind === "url", (e) => e.child(svg(I("link")).size(9.5).flex_none().text_color(chipTone)))
                .when(isCommit, (e) => e.child(div().size(5).rounded_full().flex_none().bg(t.accent)))
                .child(div()
                  .max_w(170)
                  .truncate()
                  .font_family(monoFont)
                  .text_size(10.5)
                  .text_color(chipTone)
                  .child(copied ? "已复制 ✓" : art.label));
            })))));
  }

  renderUnboundOrShell(t, target, data, monoFont, cx) {
    const isShell = data?.binding === "unsupported";
    const cands = !isShell && Array.isArray(data?.candidates) ? data.candidates : [];
    const headline = isShell
      ? "普通终端窗口"
      : `暂未绑定到 ${sourceBadge(data?.source) || "Agent"} 会话记录`;
    const sub = isShell
      ? (data?.screenTail || "仅支持 Pi / Claude Code / Antigravity 自动解析结构化时间轴")
      : cands.length > 0
        ? "同目录存在多个并发会话，点击下方任一条即可关联到此窗口（仅本机记录，0 侵入远端）"
        : "未能唯一确认此窗口对应的 JSONL 日志（为避免串台，不会猜测其他会话）";

    return v_flex()
      .flex_1()
      .px(16)
      .py(22)
      .gap(10)
      .items_start()
      .child(v_flex()
        .w_full()
        .p(12)
        .gap(6)
        .rounded(10)
        .bg(t.raised)
        .border_1()
        .border_color(t.border)
        .child(h_flex().items_center().gap(7)
          .child(svg(I("timeline")).size(14).text_color(isShell ? t.dim : t.working))
          .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(headline)))
        .child(div().text_size(11.5).line_height("17px").text_color(t.muted).child(sub))
        .when(cands.length > 0, (el) => el.child(v_flex().w_full().pt(2).gap(4)
          .children(cands.map((c, idx) => h_flex()
            .id(`tl-cand-${idx}-${c.sessionId}`)
            .w_full()
            .px(8)
            .py(6)
            .gap(6)
            .rounded(7)
            .items_center()
            .cursor_pointer()
            .bg(t.background)
            .border_1()
            .border_color(t.border)
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.pinSession(target.key, c.path, cx))
            .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(c.label || c.sessionId))
            .when(Boolean(c.updatedAt), (x) => x.child(div().flex_none().font_family(monoFont).text_size(10).text_color(t.dim).child(fmtAge(c.updatedAt))))))))
        .when(!isShell && Boolean(data?.bindingReason), (el) => el.child(div()
          .font_family(monoFont).text_size(10).text_color(t.dim)
          .child(`reason: ${data.bindingReason}`)))
        .when(!isShell, (el) => el.child(h_flex().pt(2)
          .child(div()
            .id("tl-retry-bind")
            .px(8).h(22).rounded(6).flex().items_center().cursor_pointer()
            .bg(t.hover).text_size(11).text_color(t.foreground)
            .on_click((_e, cx) => this.syncActive(cx, true, false))
            .child("重新探测绑定")))));
  }

  renderTimelineRows(t, target, data, monoFont, fgHex, cx) {
    const turns = Array.isArray(data?.turns) ? data.turns : [];
    const nowMs = Date.now();
    const statusDotColor = target.status === "blocked" || target.status === "error"
      ? t.blocked
      : target.status === "working"
        ? t.working
        : target.status === "done"
          ? t.done
          : t.accent;
    const statusHex = hex6(statusDotColor, "#6b9eff");
    const blockedHex = hex6(t.blocked, "#e07396");
    const spanSec = data?.startedAt ? Math.max(0, Math.floor((nowMs - data.startedAt) / 1000)) : 0;

    const rows = [];

    // Top "Now" live anchor
    rows.push(
      h_flex()
        .flex_none()
        .items_center()
        .gap(8)
        .pt(8)
        .pb(2)
        .child(div().w(44).flex_none().text_right().font_family(monoFont).text_size(10).text_color(t.dim).child(fmtClock(nowMs)))
        .child(h_flex().w(18).flex_none().items_center().justify_center()
          .child(h_flex().size(14).rounded_full().items_center().justify_center().bg(statusHex + "24")
            .child(div().size(7.5).rounded_full().bg(statusDotColor))))
        .child(h_flex().flex_1().min_w(0).items_center().gap(6)
          .child(div().text_size(12).font_semibold().text_color(t.foreground).child("Now"))
          .when(spanSec >= 60, (e) => e.child(div().font_family(monoFont).text_size(10.5).text_color(t.dim).child(`· ${fmtDuration(spanSec)}`)))
          .when(turns.length > 0, (e) => e.child(div().font_family(monoFont).text_size(10.5).text_color(t.dim).child(`· ${turns.length} 轮`)))),
    );

    if (turns.length === 0) {
      rows.push(
        h_flex().flex_none().items_center().gap(8).py(8)
          .child(div().w(44).flex_none())
          .child(h_flex().w(18).flex_none().justify_center().child(div().w(1.5).h(22).bg(t.border).opacity(0.6)))
          .child(div().flex_1().text_size(11.5).text_color(t.dim).child("已绑定会话，等待第一轮对话写入")),
      );
      return rows;
    }

    const desc = [...turns].reverse();
    let prevTs = nowMs;
    let lastDay = "";

    const pushConnector = (gapSec, segmentKind) => {
      if (gapSec >= IDLE_BREAK_SEC) {
        rows.push(
          h_flex()
            .flex_none()
            .items_center()
            .gap(8)
            .h(24)
            .child(div().w(44).flex_none().text_right().font_family(monoFont).text_size(9.5).text_color(t.dim).opacity(0.85)
              .child(`(${fmtDuration(gapSec)})`))
            .child(h_flex().w(18).flex_none().items_center().justify_center()
              .child(svg(I("wave-break")).w(12).h(22).text_color(t.dim).opacity(0.65)))
            .child(div().flex_1()),
        );
        return;
      }

      const barH = Math.round(Math.min(24, Math.max(10, 10 + (gapSec / 180) * 14)));
      const barW = segmentKind === "idle" ? 1.5 : 2.5;
      const barColor = segmentKind === "blocked"
        ? t.blocked
        : segmentKind === "working"
          ? t.accent
          : t.border;
      rows.push(
        h_flex()
          .flex_none()
          .items_center()
          .gap(8)
          .h(barH)
          .child(div().w(44).flex_none())
          .child(h_flex().w(18).h_full().flex_none().justify_center()
            .child(div().w(barW).h_full().rounded_full().bg(barColor).opacity(segmentKind === "idle" ? 0.65 : 0.85)))
          .child(div().flex_1()),
      );
    };

    for (let i = 0; i < desc.length; i++) {
      const turn = desc[i];
      const anchorTs = turn.endTs || turn.ts || prevTs;
      const gapSec = prevTs && anchorTs ? Math.max(0, Math.floor((prevTs - anchorTs) / 1000)) : 0;

      let segKind = "idle";
      if (i === 0) {
        if (target.status === "blocked" || target.status === "error" || turn.kind === "asked") segKind = "blocked";
        else if (target.status === "working") segKind = "working";
      } else {
        const newerTurn = desc[i - 1];
        if (turn.kind === "asked" || (newerTurn.errorsCount ?? 0) > 0) segKind = "blocked";
        else if (newerTurn.role === "agent" && (newerTurn.durationSec >= 5 || newerTurn.toolsCount > 0)) segKind = "working";
      }

      pushConnector(gapSec, segKind);

      const dayLabel = fmtDayLabel(turn.ts || anchorTs);
      if (dayLabel && dayLabel !== lastDay) {
        lastDay = dayLabel;
        rows.push(
          h_flex()
            .flex_none()
            .items_center()
            .gap(8)
            .pb(2)
            .child(div().w(44).flex_none())
            .child(h_flex().w(18).flex_none().justify_center().child(div().w(1.5).h(14).bg(t.border).opacity(0.6)))
            .child(div().text_size(10.5).font_medium().text_color(t.dim).child(dayLabel)),
        );
      }

      const isUser = turn.role === "user";
      const isAsked = turn.kind === "asked";
      const toolsOpen = this.expandedTools.has(turn.id);
      const textOpen = this.expandedText.has(turn.id);
      const tCount = turn.toolsCount ?? 0;
      const errCount = turn.errorsCount ?? 0;
      const hasTools = tCount > 0;
      const canExpandText = Boolean(turn.fullText && turn.fullText.length > (turn.text?.length ?? 0) + 12);

      const dotEl = isUser
        ? div().size(7.5).rounded_full().border(1.75).border_color(t.foreground).bg(t.background)
        : isAsked || errCount > 0
          ? div().size(7.5).rounded_full().bg(t.blocked)
          : div().size(7).rounded_full().bg(t.accent);

      const roleLabel = isUser ? "You" : isAsked ? "Asked" : "Agent";
      const roleColor = isUser ? t.foreground : isAsked ? t.blocked : t.muted;
      const bodyText = textOpen ? (turn.fullText || turn.text) : turn.text;
      const toolsPillLabel = errCount > 0
        ? (toolsOpen ? `−${tCount} · ${errCount}错` : `+${tCount} · ${errCount}错`)
        : (toolsOpen ? `−${tCount}` : `+${tCount}`);

      rows.push(
        h_flex()
          .id(`tl-row-${turn.id}`)
          .flex_none()
          .items_stretch()
          .gap(8)
          // Col 1: HH:MM
          .child(div()
            .w(44).flex_none().pt(2).text_right()
            .font_family(monoFont).text_size(10).text_color(t.dim)
            .child(fmtClock(turn.ts || anchorTs)))
          // Col 2: Rail + node dot
          .child(v_flex()
            .w(18).flex_none().items_center()
            .child(div().w(1.5).h(5).bg(t.border).opacity(0.6))
            .child(dotEl)
            .when(i < desc.length - 1, (c) => c.child(div().w(1.5).flex_1().min_h(8).bg(t.border).opacity(0.6))))
          // Col 3: Content
          .child(v_flex()
            .flex_1().min_w(0).pb(6).gap(2.5)
            .child(h_flex().items_center().gap(6)
              .child(div()
                .text_size(11.5)
                .when(isUser || isAsked, (d) => d.font_semibold())
                .when(!isUser && !isAsked, (d) => d.font_medium())
                .text_color(roleColor)
                .child(roleLabel))
              .when((turn.durationSec ?? 0) >= 8, (e) => e.child(div()
                .font_family(monoFont).text_size(10).text_color(t.dim)
                .child(fmtDuration(turn.durationSec))))
              .child(div().flex_1())
              .when(hasTools, (e) => e.child(h_flex()
                .id(`tl-tools-btn-${turn.id}`)
                .h(16.5)
                .px(5.5)
                .rounded_full()
                .items_center()
                .cursor_pointer()
                .bg(errCount > 0 ? blockedHex + "1E" : (toolsOpen ? t.selected : fgHex + "0C"))
                .hover((s) => s.bg(t.hover))
                .font_family(monoFont)
                .text_size(10)
                .text_color(errCount > 0 ? t.blocked : (toolsOpen ? t.foreground : t.muted))
                .tooltip(toolsOpen ? "收起工具步骤" : `展开 ${tCount} 项工具操作${errCount > 0 ? `（含 ${errCount} 项失败）` : ""}`)
                .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
                .on_click((_ev, cx) => {
                  cx.stop_propagation();
                  if (this.expandedTools.has(turn.id)) this.expandedTools.delete(turn.id);
                  else this.expandedTools.add(turn.id);
                  cx.notify();
                })
                .child(toolsPillLabel))))
            .child(div()
              .id(`tl-text-${turn.id}`)
              .w_full()
              .rounded(6)
              .when(canExpandText, (d) => d.cursor_pointer().hover((s) => s.bg(t.hover)).px(4).py(2).mx(-4))
              .text_size(12)
              .line_height("17px")
              .text_color(isUser ? t.foreground : t.muted)
              .when(canExpandText, (d) => d.on_click((_ev, cx) => {
                if (this.expandedText.has(turn.id)) this.expandedText.delete(turn.id);
                else this.expandedText.add(turn.id);
                cx.notify();
              }))
              .child(bodyText || ""))
            // Expanded grouped tool list
            .when(toolsOpen && Array.isArray(turn.tools) && turn.tools.length > 0, (col) => col.child(
              v_flex()
                .mt(3)
                .pl(8)
                .py(3)
                .gap(3.5)
                .border_l(1.5)
                .border_color(t.border)
                .children(turn.tools.map((tl, tidx) => {
                  const isErr = tl.status === "error";
                  const isReadGroup = tl.kind === "read_group";
                  const label = isReadGroup && (tl.count ?? 1) > 1
                    ? `${tl.name} ×${tl.count}`
                    : (tl.name || "tool");
                  return v_flex().id(`tl-tool-${turn.id}-${tidx}`).gap(1.5)
                    .child(h_flex().gap(6).items_center()
                      .child(div().size(4.5).rounded_full().flex_none()
                        .bg(isErr ? t.blocked : tl.kind === "edit" ? t.accent : tl.kind === "exec" ? t.done : t.dim))
                      .child(div().flex_none().font_family(monoFont).text_size(10.5)
                        .text_color(isErr ? t.blocked : isReadGroup ? t.dim : t.muted)
                        .child(label))
                      .when(Boolean(tl.summary), (s) => s.child(div()
                        .flex_1().min_w(0).truncate()
                        .font_family(monoFont).text_size(10).text_color(t.dim)
                        .child(tl.summary))))
                    .when(isErr && Boolean(tl.errorText), (s) => s.child(div()
                      .pl(10).text_size(10).line_height("14px").text_color(t.blocked).opacity(0.9)
                      .child(tl.errorText)));
                })),
            ))),
      );

      prevTs = turn.ts || anchorTs;
    }

    return rows;
  }

  render(t, cx) {
    const monoFont = settings()?.font_family ?? "JetBrains Mono";
    const fgHex = hex6(t.foreground, "#ffffff");
    const target = this.resolveFocusTarget();

    if (!checking() && this.persist && this.isVisible()) {
      const prev = this.cache.get(target.key);
      const ttl = target.status === "working" || target.status === "blocked" ? REFRESH_ACTIVE_MS : REFRESH_IDLE_MS;
      const stale = Boolean(prev && (prev.statusSig !== target.statusSig || (Date.now() - prev.at) >= ttl));
      if (target.key !== this.lastTargetKey || !prev || stale) {
        this.syncActive(cx, false, true);
      }
    }

    const entry = this.cache.get(target.key) ?? null;
    const loading = this.inFlight.has(target.key);
    const data = entry?.data ?? null;
    const isUnboundOrShell = Boolean(data && (data.binding === "unbound" || data.binding === "unsupported"));
    const deck = this.renderStackedDeck(t, monoFont, fgHex, cx);

    return v_flex()
      .id("anytime-timeline")
      .size_full()
      .min_h(0)
      .bg(t.background)
      // 1. Top iOS Stacked Notification Deck (0px when clear)
      .when(Boolean(deck), (el) => el.child(deck))
      // 2. 1v1 Focused Window Header
      .child(this.renderHeader(t, target, entry, loading, monoFont, fgHex, cx))
      // 3. Body: Brief + Heartbeat Timeline, or Honest Unbound/Shell/Loading state
      .when(Boolean(data) && !isUnboundOrShell, (el) => el
        .child(this.renderBriefCard(t, target, data, monoFont, fgHex, cx))
        .child(v_flex()
          .id("tl-scroll")
          .flex_1()
          .min_h(0)
          .px(12)
          .pb(18)
          .overflow_y_scrollbar()
          .mode("hover")
          .track_scroll(this.scroll)
          .children(this.renderTimelineRows(t, target, data, monoFont, fgHex, cx))))
      .when(isUnboundOrShell, (el) => el.child(this.renderUnboundOrShell(t, target, data, monoFont, cx)))
      .when(!data && loading, (el) => el.child(
        h_flex().flex_1().items_center().justify_center().gap(8).text_size(12).text_color(t.dim)
          .child(svg(I("refresh")).size(13).text_color(t.accent).spin(900))
          .child("正在读取当前窗口时间轴…"),
      ))
      .when(!data && !loading, (el) => el.child(
        v_flex().flex_1().items_center().justify_center().px(20).gap(6)
          .child(svg(I("timeline")).size(20).text_color(t.dim).opacity(0.6))
          .child(div().text_size(12).text_color(t.dim).child(entry?.error || (isSupportedAgentHint(target) ? "正在准备会话时间轴" : "聚焦任意窗口即可查看会话简报与时间轴"))),
      ));
  }
}
