// Anytime Central Dispatch Group Chat — minimal mental model & summary-first state machine:
// - Summary-first delivery: agents wait in the quiet bottom "整理汇报…" bar until their AI summary,
//   conservative `action` / `fyi` classification, and 16-line screen snapshot are ready
// - Clear browsing vs. resolution boundary: viewing raw screen (`原屏`) or jumping (`窗口 ↗`) never
//   falsely clears a pending item; replying (`@Agent`), terminal follow-up (`working` / next `turn`),
//   or clicking the reversible `✓` checkmark on any bubble cleanly resolves it
// - Consecutive message grouping, 5-minute time dividers, Space-color binding, live avatar status pips,
//   zero-layout-shift floating hover action bar, quoted replies, native @Agent InlineTokens

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, TextareaState, Textarea } from "gpui-base";
import {
  agents, terminals, spaces, panes, run,
  exec, hc, appHome, checking, props, shared, setShared, settings,
} from "herdr";
import { appIcon, clean, urgency } from "./agents.js";
import { activeSummaryModel } from "./spaces.js";

const MOD = "anytime";
const I = (name) => `mods/${MOD}/icons/${name}.svg`;
const C = (name) => `mods/workspace-chrome/${name}.svg`;
const MAX_MESSAGES = 80;
const GROUP_WINDOW_MS = 3 * 60 * 1000;
const DIVIDER_GAP_MS = 5 * 60 * 1000;

const base = (path) => (path ?? "").replace(/\/+$/, "").split("/").pop() || "";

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

// Curated Telegram-inspired per-speaker name hues calibrated for dark (Obsidian) & light themes
const TG_NAME_DARK = ["#84acd8", "#7ec49f", "#b69ad8", "#72bcc4", "#d9b472", "#e28a8d"];
const TG_NAME_LIGHT = ["#2d6ea3", "#3d824b", "#7d4f94", "#1f7e91", "#9b701e", "#b84a42"];

function senderTone(key, dark) {
  const s = String(key ?? "");
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const pal = dark ? TG_NAME_DARK : TG_NAME_LIGHT;
  return pal[(h >>> 0) % pal.length];
}

function isTellingTitle(lead) {
  const live = clean(lead?.title);
  const prog = lead?.program?.name;
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  if (!live || live === (lead?.terminal ?? lead?.address) || live === prog || path || live.includes("@")) return null;
  if (live.toLowerCase() === lead?.program?.key) return null;
  return live;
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

function tabTitle(tab, lead) {
  const prog = lead?.program?.name;
  if (!lead) return tab.name || "Terminal";
  if (lead.terminal === null) return tab.named ? tab.name : (lead.name || lead.title || lead.mod || "Panel");
  const baseName = tab.named ? tab.name : (lead.name || prog || "Terminal");
  if (!lead.program?.agent) {
    if (tab.named) return tab.name;
    const folder = lead.cwd ? base(lead.cwd) : "";
    if (lead.program?.shell && folder && folder !== "~") return `${prog || "shell"} · ${folder}`;
    return baseName;
  }
  const telling = isTellingTitle(lead);
  return (tab.name === prog || !tab.named) && telling ? telling : baseName;
}

function cleanScreenLines(raw) {
  if (!raw) return [];
  const noAnsi = raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "");
  return noAnsi
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => {
      const s = l.trim();
      if (!s) return false;
      if (s.startsWith("[hc] incomplete:")) return false;
      if (/^[─━═\-_=·•\s]{4,}$/.test(s)) return false;
      return true;
    });
}

function parseHcError(res) {
  const raw = (res?.stderr || res?.stdout || "").trim();
  if (!raw) return `hc exited with code ${res?.code ?? "?"}`;
  try {
    const parsed = JSON.parse(raw);
    const err = parsed?.error;
    if (err?.message) return err.hint ? `${err.message} (${err.hint})` : err.message;
  } catch {}
  return raw.split("\n")[0].slice(0, 140);
}

function formatClock(ts) {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function formatDividerTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate();
  const clock = formatClock(ts);
  if (sameDay) return clock;
  return `${d.getMonth() + 1}/${d.getDate()} ${clock}`;
}

function cleanFallbackText(member, lines, statusKind) {
  const report = (member?.reportMsg ?? "").trim();
  if (report && !member.name.toLowerCase().includes(report.toLowerCase())) return report;
  const tail = [...lines].reverse().find((l) => l.trim().length >= 4) || "";
  if (tail) {
    const trimmed = tail.trim();
    return trimmed.length > 96 ? `${trimmed.slice(0, 95)}…` : trimmed;
  }
  if (statusKind === "blocked") {
    return member?.blockKind === "permission" ? "等待你的权限审批" : "等待你的确认或输入";
  }
  return "本轮任务已完成";
}

function msgKind(msg) {
  if (!msg || msg.role !== "agent") return "fyi";
  if (msg.status === "blocked") return "action"; // Hard safety floor: blocked is NEVER fyi
  return msg.kind === "fyi" ? "fyi" : "action";
}

function msgState(msg) {
  if (!msg || msg.role !== "agent") return "resolved";
  if (msg.state === "pending" || msg.state === "resolved") return msg.state;
  return msg.replied ? "resolved" : "pending";
}

function shallowObjEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (a[k] !== b[k]) return false;
  return true;
}

export class DispatchChat {
  constructor(cx, persist) {
    this.persist = persist;
    this.seq = 0;
    this.scroll = ScrollHandle.new();
    this.membersOpen = false;
    this.hoveredMsg = null;
    this.hoveredToolbar = null;
    this.expandedScreens = new Set();
    this.loadingScreens = new Set();
    this.drafting = new Map(); // eventKey -> { addr, name, status, startedAt }
    this.seenEvents = new Set();
    this.prevMemberStatus = new Map();
    this.awaitingReply = new Set();
    this.mention = null; // { range: { start, end }, query, index }
    this.replyQuote = null; // { msgId, addr, name, text }
    this.inputFocused = false;
    this.sendHint = "";
    this.hintGen = 0;
    this.pendingScrollItem = null; // null | "bottom" | number (index)
    this.unreadBelow = 0;
    this.sendingCount = 0;
    this.lastMembers = [];
    this.swipeBack = { dx: 0, at: 0, fired: false, vertical: false };

    try {
      const saved = JSON.parse(localStorage.getItem("chat.messages.v1") ?? "[]");
      // Drop any legacy placeholder messages that had empty text or stuck loading flags
      this.messages = Array.isArray(saved)
        ? saved
          .filter((m) => m && !m.loadingSummary && (m.role === "user" || Boolean((m.text ?? "").trim())))
          .slice(-MAX_MESSAGES)
        : [];
    } catch { this.messages = []; }

    for (const m of this.messages) {
      if (m?.eventKey) this.seenEvents.add(m.eventKey);
    }

    this.input = TextareaState.new({ placeholder: "@Agent 发送指令或回复…", rows: 1 });
    this.input.set_auto_grow(1, 5);
    this.input.set_soft_wrap(true);
    this.input.on("change", (_e, cx) => {
      if (this.sendHint) this.sendHint = "";
      this.updateMention();
      cx.notify();
    });
    this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    this.input.on("submit", (e, cx) => {
      const cands = this.mentionCandidates();
      if (this.mention && cands.length > 0) {
        const idx = Math.max(0, Math.min(this.mention.index, cands.length - 1));
        this.pickMention(cands[idx], cx);
        return;
      }
      if (!e?.shift) this.send(cx);
    });

    if (checking() || !persist) return;
    cx.timer.after(150, (cx) => {
      const members = this.collectMembers();
      this.syncEvents(members, cx);
      this.reconcileAndPublish(members);
      if (this.messages.length) {
        this.pendingScrollItem = "bottom";
        cx.notify();
      }
    });
    // Keep summary-first event detection & badge/ack sync alive even while Chat drawer is closed/hidden
    cx.timer.every(2000, (cx) => {
      const members = this.collectMembers();
      this.syncEvents(members, cx);
      this.reconcileAndPublish(members);
    });
  }

  isActivePendingAction(msg, liveByAddr) {
    if (!msg || msg.role !== "agent") return false;
    if (msgKind(msg) !== "action" || msgState(msg) !== "pending") return false;
    if (msg.status !== "blocked" && msg.status !== "done") return false;
    return liveByAddr.has(msg.addr);
  }

  reconcileAndPublish(members) {
    if (!this.persist || checking()) return { count: 0, blocked: 0 };
    const liveByAddr = new Map((members ?? []).map((m) => [m.addr, m]));
    let count = 0;
    let blocked = 0;
    let mutated = false;

    // Track explicit resolution acks (`@reply` or manual `✓`) per live addr for left-sidebar sync
    const explicitAckTurn = new Map();
    const pendingDoneMinTurn = new Map();

    for (const msg of this.messages) {
      if (!msg || msg.role !== "agent") continue;
      const kind = msgKind(msg);
      let state = msgState(msg);
      const live = liveByAddr.get(msg.addr);
      const turn = msg.turn ?? 0;

      // Auto-resolve ONLY when the terminal genuinely moves forward (`working` or newer `turn`),
      // NEVER when merely focused/glanced (`done -> idle` at the same turn).
      if (kind === "action" && state === "pending" && live) {
        const liveTurn = live.turn ?? 0;
        const canAutoResolve = msg.manualPinnedPending
          ? liveTurn > (msg.autoResolveAfterTurn ?? turn)
          : (live.status === "working" || liveTurn > turn);
        if (canAutoResolve) {
          msg.state = "resolved";
          msg.replied = true;
          msg.resolvedBy = "terminal";
          msg.manualPinnedPending = false;
          state = "resolved";
          mutated = true;
        }
      }

      if (kind === "action" && state === "pending" && live && (msg.status === "blocked" || msg.status === "done")) {
        count++;
        if (msg.status === "blocked") blocked++;
        if (msg.status === "done") {
          const prevMin = pendingDoneMinTurn.get(msg.addr);
          if (prevMin === undefined || turn < prevMin) pendingDoneMinTurn.set(msg.addr, turn);
        }
      } else if (
        state === "resolved"
        && live
        && msg.status === "done"
        && (msg.resolvedBy === "reply" || msg.resolvedBy === "manual")
      ) {
        const prevAck = explicitAckTurn.get(msg.addr);
        if (prevAck === undefined || turn > prevAck) explicitAckTurn.set(msg.addr, turn);
      }
    }

    if (mutated) this.saveMessages();

    const prevBadge = shared("chat.badge");
    if (prevBadge?.count !== count || prevBadge?.blocked !== blocked) {
      setShared("chat.badge", { count, blocked });
    }

    // Only publish `chat.ack` for turns explicitly resolved by user reply or manual checkmark,
    // never hiding a turn that still has an active unresolved `action` message.
    const nextAck = {};
    for (const [addr, ackTurn] of explicitAckTurn.entries()) {
      const pendingTurn = pendingDoneMinTurn.get(addr);
      if (pendingTurn !== undefined && pendingTurn >= ackTurn) continue;
      nextAck[addr] = ackTurn;
    }
    const prevAck = shared("chat.ack") ?? {};
    if (!shallowObjEqual(prevAck, nextAck)) {
      setShared("chat.ack", nextAck);
    }

    return { count, blocked };
  }

  toggleResolved(msg, cx) {
    if (!msg || msg.role !== "agent") return;
    const live = this.lastMembers.find((m) => m.addr === msg.addr);
    if (msgState(msg) === "resolved") {
      msg.state = "pending";
      msg.replied = false;
      msg.resolvedBy = null;
      msg.manualPinnedPending = true;
      msg.autoResolveAfterTurn = Math.max(msg.turn ?? 0, live?.turn ?? 0);
    } else {
      msg.state = "resolved";
      msg.replied = true;
      msg.resolvedBy = "manual";
      msg.manualPinnedPending = false;
      msg.resolvedAt = Date.now();
      if (this.replyQuote?.msgId === msg.id) this.replyQuote = null;
    }
    this.saveMessages();
    this.reconcileAndPublish(this.collectMembers());
    cx.notify();
  }

  promoteFyiToAction(msg, cx) {
    if (!msg || msg.role !== "agent") return;
    const live = this.lastMembers.find((m) => m.addr === msg.addr);
    msg.kind = "action";
    msg.state = "pending";
    msg.replied = false;
    msg.resolvedBy = null;
    msg.manualPinnedPending = true;
    msg.autoResolveAfterTurn = Math.max(msg.turn ?? 0, live?.turn ?? 0);
    this.saveMessages();
    this.reconcileAndPublish(this.collectMembers());
    cx.notify();
  }

  close() {
    try { this.input?.release?.(); } catch {}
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

  saveMessages() {
    if (!this.persist || checking()) return;
    const trimmed = this.messages.slice(-MAX_MESSAGES);
    localStorage.setItem("chat.messages.v1", JSON.stringify(trimmed));
  }

  isNearBottom() {
    const view = this.scroll.viewport_size().height;
    const content = this.scroll.content_size().height;
    if (view <= 0 || content <= view + 4) return true;
    return this.scroll.offset().y + view >= content - 48;
  }

  flashHint(text, cx) {
    this.sendHint = text;
    const gen = ++this.hintGen;
    cx.notify();
    if (!checking()) {
      cx.timer.after(2800, (cx) => {
        if (this.hintGen === gen) {
          this.sendHint = "";
          cx.notify();
        }
      });
    }
  }

  collectMembers() {
    const sp = spaces();
    const ps = panes();
    const allTerms = terminals();
    const agentList = agents();

    const tabById = new Map();
    const spaceByTab = new Map();
    for (const s of sp) {
      for (const tab of s.tabs ?? []) {
        tabById.set(tab.id, tab);
        spaceByTab.set(tab.id, s);
      }
    }

    const panesByTab = new Map();
    const termByAddr = new Map(allTerms.map((tm) => [tm.address, tm]));
    const spacePaneTerms = new Map();
    for (const p of ps) {
      if (!panesByTab.has(p.tab)) panesByTab.set(p.tab, []);
      panesByTab.get(p.tab).push(p);
      const sObj = spaceByTab.get(p.tab);
      if (sObj && p.terminal) {
        if (!spacePaneTerms.has(sObj.id)) spacePaneTerms.set(sObj.id, new Set());
        spacePaneTerms.get(sObj.id).add(p.terminal);
      }
    }

    const childPaneIds = new Set();
    for (const p of ps) {
      const sObj = spaceByTab.get(p.tab);
      if (!sObj || !p.terminal) continue;
      const peerSet = spacePaneTerms.get(sObj.id);
      let cur = termByAddr.get(p.terminal)?.parent;
      const seen = new Set([p.terminal]);
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        if (peerSet?.has(cur)) {
          childPaneIds.add(p.pane);
          break;
        }
        cur = termByAddr.get(cur)?.parent;
      }
    }

    const agentByPane = new Map(agentList.map((a) => [a.pane, a]));
    const members = [];
    for (const p of ps) {
      if (childPaneIds.has(p.pane) || !p.terminal) continue;
      const tab = tabById.get(p.tab);
      const spObj = spaceByTab.get(p.tab);
      if (!tab || !spObj) continue;
      const ag = agentByPane.get(p.pane);
      const coreTerm = termByAddr.get(p.terminal);
      const isAgent = Boolean(ag || p.program?.agent);
      const pinned = Boolean(ag?.pinned || coreTerm?.labels?.["herdr.pinned"]);
      if (!isAgent && !pinned) continue;

      const tabTopCount = (panesByTab.get(tab.id) ?? []).filter((x) => !childPaneIds.has(x.pane)).length;
      const inSplit = tabTopCount > 1;
      const name = inSplit ? (p.name || coreTerm?.name || paneTitle(p)) : tabTitle(tab, p);
      const isError = coreTerm?.report?.state === "error" || coreTerm?.status === "error";
      const rawStatus = ag ? ag.status : (p.status ?? null);
      const status = (rawStatus === "blocked" || isError)
        ? "blocked"
        : rawStatus === "done"
          ? "done"
          : rawStatus === "working"
            ? "working"
            : isAgent
              ? "idle"
              : null;
      const blockKind = coreTerm?.report?.kind ?? (isError ? "error" : null);
      const reportMsg = (coreTerm?.report?.msg ?? "").trim();

      members.push({
        addr: p.terminal,
        pane: p.pane,
        tabId: tab.id,
        spaceId: spObj.id,
        name,
        spaceName: spObj.name,
        machine: spObj.machine ?? null,
        status,
        blockKind,
        reportMsg,
        turn: coreTerm?.turn ?? 0,
        pinned,
        isAgent,
        program: p.program,
      });
    }

    members.sort((a, b) => (urgency(b.status) - urgency(a.status))
      || (Number(b.pinned) - Number(a.pinned))
      || a.name.localeCompare(b.name));
    this.lastMembers = members;
    return members;
  }

  // Summary-first notification pipeline: wait until summary + screen are ready before publishing
  syncEvents(members, cx) {
    if (checking() || !this.persist) return;
    const liveAddrs = new Set();
    for (const m of members) {
      liveAddrs.add(m.addr);
      const prev = this.prevMemberStatus.get(m.addr);
      const cur = m.status;
      this.prevMemberStatus.set(m.addr, cur);

      const finishedDispatched = prev === "working" && cur === "idle" && this.awaitingReply.has(m.addr);
      if (cur !== "blocked" && cur !== "done" && !finishedDispatched) continue;

      const statusKind = cur === "blocked" ? "blocked" : "done";
      const eventKey = `${m.addr}|${m.turn}|${statusKind}`;
      if (this.seenEvents.has(eventKey) || this.drafting.has(eventKey)) continue;
      if (finishedDispatched || cur === "done") this.awaitingReply.delete(m.addr);

      // Keep agent quietly in the bottom "整理汇报…" indicator until summary completes
      this.drafting.set(eventKey, { addr: m.addr, name: m.name, status: statusKind, startedAt: Date.now() });
      this.draftAndPublish({ ...m }, statusKind, eventKey, cx);
    }
    for (const addr of [...this.prevMemberStatus.keys()]) {
      if (!liveAddrs.has(addr)) {
        this.prevMemberStatus.delete(addr);
        this.awaitingReply.delete(addr);
      }
    }
  }

  draftAndPublish(member, statusKind, eventKey, cx) {
    cx.spawn(async (cx) => {
      let lines = [];
      let summary = "";
      let kind = "action"; // Conservative default: always require action unless proven pure FYI
      try {
        const readRes = await hc(["read", "--lines", "40", member.addr]);
        if (readRes.code === 0) {
          lines = cleanScreenLines(readRes.stdout);
          const cleaned = lines.slice(-36).join("\n");
          const clipped = cleaned.length > 2200 ? cleaned.slice(-2200) : cleaned;
          if (clipped.length >= 8) {
            try {
              const script = `${appHome()}/mods/${MOD}/summarize.py`;
              const modelId = activeSummaryModel();
              const pyRes = await exec(
                "python3",
                [script, String(modelId || ""), String(statusKind), String(member.name || ""), clipped, "chat"],
                { timeout: 15000 },
              );
              if (pyRes.code === 0) {
                const parsed = JSON.parse(pyRes.stdout || "");
                if (typeof parsed?.summary === "string") summary = parsed.summary.trim();
                if (statusKind === "done" && parsed?.kind === "fyi") kind = "fyi";
              }
            } catch {}
          }
        }
      } catch {} finally {
        this.drafting.delete(eventKey);
      }

      if (this.seenEvents.has(eventKey)) {
        cx.notify();
        return;
      }

      const finalText = summary || cleanFallbackText(member, lines, statusKind);
      const nearBottom = this.isNearBottom();
      this.seenEvents.add(eventKey);
      this.messages.push({
        id: `msg-${++this.seq}-${Date.now()}`,
        role: "agent",
        eventKey,
        addr: member.addr,
        pane: member.pane,
        spaceId: member.spaceId,
        name: member.name,
        spaceName: member.spaceName,
        machine: member.machine,
        program: member.program ? { icon: member.program.icon, tint: member.program.tint, name: member.program.name } : null,
        status: statusKind,
        kind: statusKind === "blocked" ? "action" : kind,
        state: "pending",
        resolvedBy: null,
        blockKind: member.blockKind,
        turn: member.turn,
        text: finalText,
        screen: lines.slice(-16).join("\n"),
        replied: false,
        at: Date.now(),
      });
      if (this.messages.length > MAX_MESSAGES) {
        this.messages = this.messages.slice(-MAX_MESSAGES);
      }
      if (nearBottom) {
        this.pendingScrollItem = "bottom";
        this.unreadBelow = 0;
      } else {
        this.unreadBelow++;
      }
      this.saveMessages();
      this.reconcileAndPublish(this.collectMembers());
      cx.notify();
    });
  }

  toggleScreen(msg, cx) {
    if (this.expandedScreens.has(msg.id)) {
      this.expandedScreens.delete(msg.id);
      cx.notify();
      return;
    }
    this.expandedScreens.add(msg.id);
    cx.notify();
    if (!msg.screen && msg.addr && !this.loadingScreens.has(msg.id)) {
      this.loadingScreens.add(msg.id);
      cx.spawn(async (cx) => {
        try {
          const r = await hc(["read", "--lines", "30", msg.addr]);
          if (r.code === 0) {
            msg.screen = cleanScreenLines(r.stdout).slice(-16).join("\n") || "(屏幕为空)";
            this.saveMessages();
          } else {
            msg.screen = `无法读取终端：${parseHcError(r)}`;
          }
        } catch {
          msg.screen = "无法读取终端输出";
        } finally {
          this.loadingScreens.delete(msg.id);
          cx.notify();
        }
      });
    }
  }

  updateMention() {
    const content = this.input.content();
    const sel = this.input.selected_range();
    if (!content || !sel || sel.start !== sel.end) {
      this.mention = null;
      return;
    }
    const text = content.text ?? "";
    const cursor = sel.start;
    const tokens = content.tokens ?? [];

    let atPos = -1;
    for (let i = cursor - 1; i >= 0; i--) {
      if (tokens.some((tk) => i >= tk.range.start && i < tk.range.end)) break;
      const ch = text[i];
      if (ch === "@") {
        const prev = i > 0 ? text[i - 1] : "";
        const prevIsTokenEnd = tokens.some((tk) => tk.range.end === i);
        if (i === 0 || prevIsTokenEnd || /\s/.test(prev)) atPos = i;
        break;
      }
      if (/\s/.test(ch)) break;
    }

    if (atPos === -1) {
      this.mention = null;
      return;
    }
    const query = text.slice(atPos + 1, cursor);
    const prevIdx = this.mention && this.mention.range.start === atPos ? this.mention.index : 0;
    this.mention = { range: { start: atPos, end: cursor }, query, index: prevIdx };
  }

  triggerAtPicker(cx) {
    this.input.focus();
    const content = this.input.content();
    const sel = this.input.selected_range() ?? { start: (content?.text ?? "").length, end: (content?.text ?? "").length };
    const text = content?.text ?? "";
    const before = sel.start > 0 ? text[sel.start - 1] : "";
    const prefix = before && !/\s/.test(before) ? " @" : "@";
    this.input.replace(prefix);
    this.updateMention();
    cx.notify();
  }

  mentionCandidates() {
    if (!this.mention) return [];
    const q = (this.mention.query ?? "").trim().toLowerCase();
    const list = this.lastMembers;
    if (!q) return list.slice(0, 6);
    return list
      .filter((m) => `${m.name} ${m.spaceName} ${m.machine ?? ""}`.toLowerCase().includes(q))
      .slice(0, 6);
  }

  pickMention(member, cx) {
    if (!member) return;
    const tok = { id: member.addr, text: `@${member.name}`, label: `@${member.name}` };
    if (this.mention) {
      this.input.replace_range_with_token(this.mention.range, tok);
      this.input.replace(" ");
      this.mention = null;
    } else {
      const content = this.input.content();
      const existing = content?.tokens ?? [];
      if (!existing.some((t) => t.token?.id === member.addr)) {
        const text = content?.text ?? "";
        const end = text.length;
        this.input.set_selected_range({ start: end, end });
        if (text.length > 0 && !/\s$/.test(text)) this.input.replace(" ");
        this.input.replace_with_token(tok);
        this.input.replace(" ");
      }
    }
    this.sendHint = "";
    this.input.focus();
    cx.notify();
  }

  replyTo(msg, cx) {
    const live = this.lastMembers.find((m) => m.addr === msg.addr);
    const target = live ?? { addr: msg.addr, name: msg.name };
    this.replyQuote = {
      msgId: msg.id,
      addr: msg.addr,
      name: target.name,
      text: (msg.text || "").slice(0, 68),
    };
    this.pickMention(target, cx);
  }

  send(cx) {
    const content = this.input.content();
    const rawText = content?.text ?? "";
    const spans = [...(content?.tokens ?? [])];

    const targets = [];
    const seenAddrs = new Set();
    for (const sp of spans) {
      const addr = sp.token?.id;
      if (!addr || seenAddrs.has(addr)) continue;
      seenAddrs.add(addr);
      const live = this.lastMembers.find((m) => m.addr === addr);
      targets.push({
        addr,
        name: live?.name ?? (sp.token?.label ?? sp.token?.text ?? addr).replace(/^@/, ""),
        pane: live?.pane ?? null,
        status: live?.status ?? null,
      });
    }

    let body = rawText;
    const descSpans = [...spans].sort((a, b) => b.range.start - a.range.start);
    for (const sp of descSpans) {
      body = body.slice(0, sp.range.start) + body.slice(sp.range.end);
    }
    body = body.trim();

    if (targets.length === 0 && rawText.trim().startsWith("@")) {
      const rest = rawText.trim().slice(1);
      const match = this.lastMembers.find((m) => rest.toLowerCase().startsWith(`${m.name.toLowerCase()} `) || rest.toLowerCase() === m.name.toLowerCase());
      if (match) {
        targets.push({ addr: match.addr, name: match.name, pane: match.pane, status: match.status });
        body = rest.slice(match.name.length).trim();
      }
    }

    if (targets.length === 0) {
      this.flashHint("先输入 @ 或点击左下角 @ 选择成员", cx);
      return;
    }
    if (!body) {
      this.flashHint("请输入要发送的指令或回复内容", cx);
      return;
    }

    const quoteMsgId = this.replyQuote?.msgId ?? null;
    const quote = this.replyQuote ? { name: this.replyQuote.name, text: this.replyQuote.text } : null;
    this.input.set_value("");
    this.mention = null;
    this.replyQuote = null;
    this.sendHint = "";

    const msg = {
      id: `user-${++this.seq}-${Date.now()}`,
      role: "user",
      targets: targets.map((tg) => ({ addr: tg.addr, name: tg.name, pane: tg.pane, ok: null, error: null })),
      quote,
      text: body,
      delivery: "sending",
      at: Date.now(),
    };
    this.messages.push(msg);
    if (this.messages.length > MAX_MESSAGES) this.messages = this.messages.slice(-MAX_MESSAGES);

    // 0ms optimistic state resolution: replying marks ALL unresolved bubbles from the targeted Agent(s)
    // (plus the quoted bubble) as resolved immediately, rolling back cleanly if `hc send` fails.
    const targetAddrSet = new Set(targets.map((tg) => tg.addr));
    const rollbackByAddr = new Map();
    const now = Date.now();
    for (const prev of this.messages) {
      if (prev.role !== "agent") continue;
      const matchesTarget = targetAddrSet.has(prev.addr) && msgState(prev) === "pending";
      const matchesQuote = quoteMsgId && prev.id === quoteMsgId && targetAddrSet.has(prev.addr);
      if (!matchesTarget && !matchesQuote) continue;
      if (!rollbackByAddr.has(prev.addr)) rollbackByAddr.set(prev.addr, []);
      rollbackByAddr.get(prev.addr).push({
        msg: prev,
        state: prev.state,
        replied: prev.replied,
        resolvedBy: prev.resolvedBy,
        manualPinnedPending: prev.manualPinnedPending,
        resolvedAt: prev.resolvedAt,
      });
      prev.state = "resolved";
      prev.replied = true;
      prev.resolvedBy = "reply";
      prev.manualPinnedPending = false;
      prev.resolvedAt = now;
    }

    this.pendingScrollItem = "bottom";
    this.unreadBelow = 0;
    this.saveMessages();
    this.reconcileAndPublish(this.collectMembers());
    this.sendingCount++;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        await Promise.all(msg.targets.map(async (tg) => {
          const live = this.lastMembers.find((m) => m.addr === tg.addr);
          const args = ["send"];
          if (live?.status === "blocked") args.push("--force");
          args.push("--json", tg.addr, body);
          try {
            const res = await hc(args);
            if (res.code === 0) {
              tg.ok = true;
            } else {
              tg.ok = false;
              tg.error = parseHcError(res);
            }
          } catch (err) {
            tg.ok = false;
            tg.error = String(err?.message ?? err ?? "发送失败");
          }
        }));

        const okCount = msg.targets.filter((t) => t.ok).length;
        msg.delivery = okCount === msg.targets.length ? "sent" : (okCount > 0 ? "partial" : "error");

        for (const tg of msg.targets) {
          if (tg.ok) {
            this.awaitingReply.add(tg.addr);
          } else {
            // Roll back optimistic resolution for targets whose `hc send` failed
            for (const snap of rollbackByAddr.get(tg.addr) ?? []) {
              snap.msg.state = snap.state;
              snap.msg.replied = snap.replied;
              snap.msg.resolvedBy = snap.resolvedBy;
              snap.msg.manualPinnedPending = snap.manualPinnedPending;
              snap.msg.resolvedAt = snap.resolvedAt;
            }
          }
        }
        this.saveMessages();
        this.reconcileAndPublish(this.collectMembers());
      } finally {
        this.sendingCount = Math.max(0, this.sendingCount - 1);
        cx.notify();
      }
    });
  }

  memberChip(t, m, colors, dark, dupNames = null) {
    const dotColor = m.status === "blocked"
      ? t.blocked
      : m.status === "done"
        ? t.done
        : m.status === "working"
          ? t.working
          : t.dim;
    const tone = senderTone(m.addr || m.name, dark);
    const pic = appIcon(m.program, 12.5, t) ?? svg(C("terminal")).size(11.5).flex_none().text_color(tone);
    const shortId = m.addr.includes("/") ? m.addr.split("/").pop() : m.addr;
    const displayName = dupNames?.has(m.name) ? `${m.name} (${shortId})` : m.name;
    const fg = hex6(t.foreground);
    return h_flex()
      .id(`chat-member-q-${m.addr}`)
      .h(28)
      .pl(6)
      .pr(9)
      .gap(6)
      .rounded_full()
      .flex_none()
      .items_center()
      .cursor_pointer()
      .bg(dark ? mixHex(t.surface, t.selected, 0.25) : t.raised)
      .border_1()
      .border_color(m.status === "blocked" ? hex6(t.blocked) + "52" : fg + (dark ? "12" : "14"))
      .hover((s) => s.bg(t.hover).border_color(fg + "28"))
      .tooltip(`点击 @${m.name} · 右键跳转窗口（${m.spaceName} · ${m.addr}）`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => this.pickMention(m, cx))
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        if (m.pane) run("pane.focus", { pane: m.pane });
      })
      .child(div().size(18).rounded_full().flex().items_center().justify_center()
        .bg(hex6(tone) + (dark ? "24" : "1c"))
        .child(pic))
      .child(div().max_w(130).truncate().text_size(11.5).text_color(t.foreground).child(displayName))
      .when(m.status === "working", (el) => el.child(svg(C("spinner")).size(9.5).flex_none().text_color(t.working).spin(900)))
      .when(m.status !== "working", (el) => el.child(div().size(5).rounded_full().flex_none().bg(dotColor).opacity(m.status === "idle" || !m.status ? 0.5 : 1)));
  }

  memberRosterRow(t, m, dark, dupNames, monoFont) {
    const dotColor = m.status === "blocked"
      ? t.blocked
      : m.status === "done"
        ? t.done
        : m.status === "working"
          ? t.working
          : t.dim;
    const tone = senderTone(m.addr || m.name, dark);
    const pic = appIcon(m.program, 13.5, t) ?? svg(C("terminal")).size(12).flex_none().text_color(tone);
    const shortId = m.addr.includes("/") ? m.addr.split("/").pop() : m.addr;
    const displayName = dupNames?.has(m.name) ? `${m.name} (${shortId})` : m.name;
    const loc = [m.machine, m.spaceName].filter(Boolean).join(" · ");
    const statusLabel = m.status === "blocked"
      ? (m.blockKind === "permission" ? "待审批" : "待确认")
      : m.status === "done"
        ? "待处理"
        : m.status === "working"
          ? "处理中"
          : "";
    return h_flex()
      .id(`chat-roster-${m.addr}`)
      .h(40)
      .px(8)
      .gap(9)
      .rounded(8)
      .flex_none()
      .items_center()
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .tooltip(`点击 @${m.name} · 右键前往窗口`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        this.membersOpen = false;
        this.pickMention(m, cx);
      })
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        if (m.pane) run("pane.focus", { pane: m.pane });
      })
      .child(div()
        .relative()
        .size(26)
        .flex_none()
        .rounded_full()
        .bg(hex6(tone) + (dark ? "22" : "1a"))
        .flex()
        .items_center()
        .justify_center()
        .child(pic)
        .child(div().absolute().right(-1).bottom(-1).size(7).rounded_full().border(1.5).border_color(t.background).bg(dotColor)))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(div().truncate().text_size(12).font_medium().text_color(t.foreground).child(displayName))
        .when(Boolean(loc), (el) => el.child(div().truncate().font_family(monoFont).text_size(10).text_color(t.dim).child(loc))))
      .when(m.status === "working", (el) => el.child(h_flex().gap(4).items_center().flex_none()
        .child(svg(C("spinner")).size(10).text_color(t.working).spin(900))
        .child(div().text_size(10.5).text_color(t.working).child("处理中"))))
      .when(m.status === "blocked" || m.status === "done", (el) => el.child(div()
        .flex_none()
        .px(6)
        .py(1.5)
        .rounded_full()
        .bg(hex6(dotColor) + "1c")
        .text_size(10)
        .font_medium()
        .text_color(dotColor)
        .child(statusLabel)))
      .when(m.status !== "working" && m.status !== "blocked" && m.status !== "done", (el) => el.child(div()
        .flex_none()
        .text_size(11.5)
        .text_color(t.dim)
        .opacity(0.6)
        .child("@")));
  }

  renderUserBubble(t, msg, isFirst, isLast, dark, liveByAddr, monoFont) {
    const failed = msg.targets.filter((tg) => tg.ok === false);
    const accentHex = hex6(t.accent);
    const outBg = dark ? mixHex(t.popover, t.accent, 0.27) : mixHex(t.raised, t.accent, 0.14);
    const outBorder = accentHex + (dark ? "34" : "2a");
    return v_flex()
      .id(msg.id)
      .w_full()
      .mt(isFirst ? 10 : 2.5)
      .pl(42)
      .items_end()
      .gap(3)
      .child(v_flex()
        .max_w_full()
        .px(11.5)
        .pt(7)
        .pb(5.5)
        .gap(3.5)
        .rounded(15)
        .when(!isFirst, (el) => el.rounded_tr(5))
        .rounded_br(isLast ? 4 : 5)
        .bg(outBg)
        .border_1()
        .border_color(outBorder)
        .when(!dark, (el) => el.shadow_xs())
        // Telegram 2-line accent-bar quoted reply block
        .when(Boolean(msg.quote), (el) => el.child(h_flex()
          .gap(7)
          .px(7.5)
          .py(4.5)
          .rounded(7)
          .bg(accentHex + (dark ? "22" : "18"))
          .child(div().w(2.5).rounded_full().flex_none().bg(t.accent))
          .child(v_flex().flex_1().min_w(0).gap(1)
            .child(div().truncate().text_size(10.5).font_semibold().text_color(t.accent).child(msg.quote.name))
            .child(div().truncate().text_size(11).text_color(t.foreground).opacity(0.76).child(msg.quote.text)))))
        // Target @mention badges
        .child(h_flex().gap(4).flex_wrap().items_center().children(msg.targets.map((tg) => div()
          .px(5.5)
          .py(0.5)
          .rounded(5)
          .bg(accentHex + (dark ? "2a" : "1e"))
          .text_size(11)
          .font_medium()
          .text_color(t.accent)
          .child(`@${tg.name}`))))
        // Message body
        .child(div().text_size(12.5).line_height("18.5px").text_color(t.foreground).child(msg.text))
        // In-bubble bottom-right clock + Telegram delivery checkmarks (no w_full so short bubbles hug text!)
        .child(h_flex().justify_end().items_center().gap(3.5)
          .child(div().font_family(monoFont).text_size(10).text_color(t.muted).opacity(0.78).child(formatClock(msg.at)))
          .when(msg.delivery === "sending", (s) => s.child(svg(C("spinner")).size(9.5).flex_none().text_color(t.muted).spin(900)))
          .when(msg.delivery === "sent", (s) => s.child(svg(I("check-double")).size(12.5).flex_none().text_color(t.accent)))
          .when(failed.length > 0, (s) => s.child(div().text_size(10).font_medium().text_color(t.blocked)
            .child(failed.length === msg.targets.length ? "发送失败" : "部分失败")))))
      .when(failed.length > 0, (el) => el.child(v_flex().w_full().gap(2).items_end().children(failed.map((tg) => {
        const live = liveByAddr.get(tg.addr);
        const paneId = live?.pane ?? tg.pane;
        return h_flex().gap(6).px(8).py(4).rounded(8).bg(hex6(t.blocked) + "14").border_1().border_color(hex6(t.blocked) + "33").items_center()
          .child(div().min_w(0).truncate().text_size(10.5).text_color(t.blocked).child(`${tg.name}: ${tg.error || "发送失败"}`))
          .when(Boolean(paneId), (b) => b.child(div()
            .id(`err-jump-${msg.id}-${tg.addr}`)
            .flex_none().text_size(10.5).font_medium().text_color(t.foreground).cursor_pointer()
            .hover((s) => s.text_color(t.accent))
            .on_click(() => run("pane.focus", { pane: paneId }))
            .child("前往窗口 ↗")));
      }))));
  }

  renderAgentBubble(t, msg, isFirst, isLast, dark, liveByAddr, colors, latestMsgIdByAddr, monoFont, canvasBg) {
    const live = liveByAddr.get(msg.addr);
    const isAlive = Boolean(live);
    const kind = msgKind(msg);
    const state = msgState(msg);
    const isResolved = state === "resolved";
    const isActionPending = kind === "action" && !isResolved;
    const isFyiPending = kind === "fyi" && !isResolved;
    const isBlockedPending = isActionPending && msg.status === "blocked";
    const isPermissionPending = isBlockedPending && msg.blockKind === "permission";
    const isReplying = this.replyQuote?.msgId === msg.id;
    const isRunningReply = isResolved
      && msg.resolvedBy === "reply"
      && live?.status === "working"
      && latestMsgIdByAddr?.get(msg.addr) === msg.id;
    const hovered = this.hoveredMsg === msg.id || this.hoveredToolbar === msg.id;
    const screenOpen = this.expandedScreens.has(msg.id);

    const fgHex = hex6(t.foreground);
    const nameColor = senderTone(msg.addr || msg.name, dark);
    const baseInBg = dark ? mixHex(t.popover, t.selected, 0.28) : t.raised;
    const settledBg = dark ? mixHex(t.background, t.surface, 0.72) : mixHex(t.raised, t.surface, 0.52);

    const railColor = isReplying
      ? t.accent
      : isBlockedPending
        ? t.blocked
        : null;
    const bubbleBg = isBlockedPending
      ? mixHex(baseInBg, t.blocked, dark ? 0.11 : 0.08)
      : isActionPending
        ? mixHex(baseInBg, t.done, dark ? 0.09 : 0.065)
        : isResolved
          ? settledBg
          : baseInBg;
    const bubbleBorder = isReplying
      ? t.accent
      : isBlockedPending
        ? hex6(t.blocked) + "46"
        : isActionPending
          ? hex6(t.done) + "38"
          : fgHex + (dark ? "0a" : "0e");
    const avatarBg = dark ? mixHex(t.popover, t.selected, 0.45) : t.raised;
    const avatarBorder = isBlockedPending
      ? hex6(t.blocked) + "66"
      : isActionPending
        ? hex6(t.done) + "52"
        : fgHex + (dark ? "16" : "14");

    const pic = appIcon(live?.program ?? msg.program, 14, t)
      ?? svg(C("terminal")).size(12.5).flex_none().text_color(nameColor);
    const paneId = live?.pane ?? msg.pane;
    const loc = [msg.machine, msg.spaceName].filter(Boolean).join(" · ");
    const livePipColor = !isAlive
      ? t.dim
      : live.status === "blocked"
        ? t.blocked
        : live.status === "done"
          ? t.done
          : live.status === "working"
            ? t.working
            : t.dim;
    const clockEl = div()
      .flex_none()
      .font_family(monoFont)
      .text_size(10)
      .text_color(t.dim)
      .opacity(0.82)
      .child(formatClock(msg.at));

    const floatBtn = (id, icon, label, tip, onClick) => h_flex()
      .id(id)
      .h(20)
      .px(label ? 6 : 5)
      .gap(3.5)
      .rounded(5.5)
      .items_center()
      .text_size(10.5)
      .text_color(t.muted)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(onClick)
      .when(Boolean(icon), (el) => el.child(svg(I(icon)).size(11).flex_none()))
      .when(Boolean(label), (el) => el.child(label));

    // Telegram-native in-bubble bottom-right metadata: status pill / checkmarks + timestamp
    const statusCluster = () => {
      if (isReplying) {
        return h_flex().gap(5.5).items_center()
          .child(div()
            .h(17).px(6).rounded_full().flex().items_center()
            .bg(hex6(t.accent) + "1c").text_size(10).font_medium().text_color(t.accent)
            .child("回复中…"))
          .child(clockEl);
      }
      if (isActionPending) {
        const tone = isBlockedPending ? t.blocked : t.done;
        const toneHex = hex6(tone);
        const lbl = isPermissionPending ? "待审批" : isBlockedPending ? "待确认" : "待处理";
        return h_flex().gap(5.5).items_center()
          .child(h_flex()
            .id(`msg-check-${msg.id}`)
            .h(18).px(6.5).gap(4).rounded_full().items_center().cursor_pointer()
            .bg(toneHex + "18")
            .border_1().border_color(toneHex + "3a")
            .text_size(10).font_medium().text_color(tone)
            .hover((s) => s.bg(toneHex + "2c").border_color(toneHex + "68"))
            .tooltip("点击打勾标为已处理")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => this.toggleResolved(msg, cx))
            .child(div().size(8.5).rounded_full().border(1.3).border_color(tone))
            .child(lbl))
          .child(clockEl);
      }
      if (isFyiPending) {
        return h_flex().gap(4.5).items_center()
          .child(div()
            .id(`msg-fyi-${msg.id}`)
            .h(17).px(5.5).rounded_full().flex().items_center().cursor_pointer()
            .bg(fgHex + "09")
            .text_size(10).text_color(t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.muted))
            .tooltip("AI 判定无需后续处理 · 点击转为待处理")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => this.promoteFyiToAction(msg, cx))
            .child("通知"))
          .child(div()
            .id(`msg-check-${msg.id}`)
            .size(17).rounded_full().flex().items_center().justify_center().cursor_pointer()
            .bg(fgHex + "0a")
            .border_1().border_color(fgHex + "1c")
            .text_color(t.muted)
            .hover((s) => s.bg(hex6(t.done) + "20").border_color(hex6(t.done) + "58").text_color(t.done))
            .tooltip("打勾归档")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => this.toggleResolved(msg, cx))
            .child(svg(I("check")).size(10)))
          .child(clockEl);
      }
      if (isRunningReply) {
        return h_flex().gap(5.5).items_center()
          .child(h_flex()
            .id(`msg-check-${msg.id}`)
            .h(17).px(6).gap(4).rounded_full().items_center().cursor_pointer()
            .bg(hex6(t.working) + "18")
            .text_size(10).font_medium().text_color(t.working)
            .hover((s) => s.bg(hex6(t.working) + "28"))
            .tooltip("Agent 正在处理你的回复 · 点击可取消勾选")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => this.toggleResolved(msg, cx))
            .child(svg(C("spinner")).size(9).flex_none().text_color(t.working).spin(900))
            .child("执行中"))
          .child(clockEl);
      }
      const isReplied = msg.resolvedBy === "reply";
      const tip = kind === "fyi"
        ? "已归档 · 点击取消归档"
        : isReplied
          ? "已回复 · 点击恢复为待处理"
          : "已处理 · 点击恢复为待处理";
      return h_flex()
        .id(`msg-check-${msg.id}`)
        .h(17)
        .px(4.5)
        .gap(3.5)
        .rounded_full()
        .items_center()
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .tooltip(tip)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => this.toggleResolved(msg, cx))
        .child(clockEl)
        .child(svg(I(isReplied ? "check-double" : "check"))
          .size(isReplied ? 12.5 : 11)
          .flex_none()
          .text_color(isReplied ? t.accent : t.dim)
          .opacity(isReplied ? 0.85 : 0.72));
    };

    return h_flex()
      .id(msg.id)
      .w_full()
      .mt(isFirst ? 10 : 2.5)
      .pr(18)
      .gap(7.5)
      .items_end()
      .on_hover((over, cx) => {
        if (over) this.hoveredMsg = msg.id;
        else if (this.hoveredMsg === msg.id) this.hoveredMsg = null;
        cx.notify();
      })
      // Telegram bottom-aligned 28px avatar column (appears on LAST bubble of each consecutive group)
      .child(!isLast
        ? div().w(28).flex_none()
        : div()
          .id(`msg-avatar-${msg.id}`)
          .relative()
          .size(28)
          .flex_none()
          .rounded_full()
          .bg(avatarBg)
          .border_1()
          .border_color(avatarBorder)
          .flex()
          .items_center()
          .justify_center()
          .cursor_pointer()
          .tooltip(paneId ? `点击跳转 ${msg.name} 窗口（不改变消息状态）` : msg.name)
          .on_click(() => { if (paneId) run("pane.focus", { pane: paneId }); })
          .child(pic)
          .child(div().absolute().right(-1).bottom(-1).size(7.5).rounded_full().border(1.5).border_color(canvasBg).bg(livePipColor)))
      // Content-hugging Telegram incoming speech bubble
      .child(v_flex().flex_1().min_w(0).items_start()
        .child(v_flex()
          .relative()
          .max_w_full()
          .when(screenOpen, (el) => el.w_full())
          .pl(railColor ? 13 : 11.5)
          .pr(11)
          .pt(isFirst ? 7 : 6.5)
          .pb(5.5)
          .gap(3)
          .rounded(15)
          .when(!isFirst, (el) => el.rounded_tl(5))
          .rounded_bl(isLast ? 4 : 5)
          .border_1()
          .bg(bubbleBg)
          .border_color(bubbleBorder)
          .when(!dark && !isResolved, (el) => el.shadow_xs())
          .when(Boolean(railColor), (el) => el.child(
            div().absolute().left(3.5).top(8).bottom(8).w(2.5).rounded_full().bg(railColor),
          ))
          // Zero-shift floating Telegram hover action capsule
          .when(hovered && !isPermissionPending, (el) => el.child(h_flex()
            .id(`msg-toolbar-${msg.id}`)
            .absolute()
            .top(-11)
            .right(6)
            .h(24)
            .px(3)
            .gap(1)
            .rounded(8)
            .items_center()
            .bg(t.popover)
            .border_1()
            .border_color(t.border)
            .shadow_sm()
            .on_hover((over, cx) => {
              if (over) this.hoveredToolbar = msg.id;
              else if (this.hoveredToolbar === msg.id) this.hoveredToolbar = null;
              cx.notify();
            })
            .when(isAlive, (b) => b.child(floatBtn(`msg-reply-${msg.id}`, "reply", "回复", "引用并 @ 回复", (_e, cx) => this.replyTo(msg, cx))))
            .when(isAlive || Boolean(msg.screen), (b) => b.child(floatBtn(`msg-screen-${msg.id}`, null, screenOpen ? "收起" : "原屏", "查看最近 16 行终端输出", (_e, cx) => this.toggleScreen(msg, cx))))
            .when(Boolean(paneId), (b) => b.child(floatBtn(`msg-focus-${msg.id}`, "arrow-up-right", "", `前往 ${msg.name} 窗口`, () => run("pane.focus", { pane: paneId }))))))
          // Iconic Telegram colored sender name INSIDE top of first bubble in a group
          .when(isFirst, (el) => el.child(h_flex().gap(5.5).items_center().min_w(0)
            .child(div()
              .id(`msg-name-${msg.id}`)
              .min_w(0).truncate().text_size(11.5).font_semibold().text_color(nameColor)
              .when(isResolved, (s) => s.opacity(0.84))
              .cursor_pointer().hover((s) => s.opacity(1))
              .tooltip(paneId ? `点击跳转 ${msg.name} 窗口` : msg.name)
              .on_click(() => { if (paneId) run("pane.focus", { pane: paneId }); })
              .child(msg.name))
            .when(Boolean(loc), (s) => s.child(div()
              .min_w(0).truncate().text_size(10).text_color(t.dim).opacity(0.75)
              .child(loc)))))
          // Main report text (subtly settled once resolved)
          .child(div()
            .text_size(12.5)
            .line_height("18.5px")
            .text_color(t.foreground)
            .when(isResolved, (s) => s.opacity(0.76))
            .when(isFyiPending, (s) => s.opacity(0.92))
            .child(msg.text))
          // Inline collapsible Telegram code-block terminal screen preview (never alters resolution state)
          .when(screenOpen, (el) => el.child(v_flex()
            .w_full()
            .mt(2)
            .rounded(9)
            .bg(dark ? t.chrome : t.surface)
            .border_1()
            .border_color(t.border)
            .overflow_hidden()
            .child(h_flex().h(24).px(8.5).items_center().justify_between().bg(fgHex + "05").border_b(1).border_color(t.border)
              .child(div().font_family(monoFont).text_size(10).text_color(t.dim).child("终端原屏 · 16 行"))
              .child(div().id(`msg-screen-close-${msg.id}`).text_size(10).text_color(t.dim).cursor_pointer()
                .hover((s) => s.text_color(t.foreground))
                .on_click((_e, cx) => this.toggleScreen(msg, cx))
                .child("收起")))
            .child(v_flex().p(8).gap(1).children(this.loadingScreens.has(msg.id)
              ? [div().font_family(monoFont).text_size(10.5).text_color(t.dim).child("读取屏幕中…")]
              : (msg.screen || "(无屏幕输出)").split("\n").map((ln) => div()
                .w_full().min_w(0).truncate().font_family(monoFont).text_size(10.5).line_height("15.5px").text_color(t.muted).child(ln || " "))))))
          // In-bubble bottom row: optional permission CTA (left) + Telegram timestamp/status (right)
          // Omit w_full so short bubbles hug their content organically like Telegram
          .child(h_flex().items_center().justify_end().gap(5)
            .when(isPermissionPending, (el) => el
              .when(Boolean(paneId), (b) => b.child(div()
                .id(`msg-approve-${msg.id}`)
                .h(22).px(8.5).rounded(7).flex().items_center().cursor_pointer()
                .bg(t.blocked).text_size(10.5).font_medium().text_color("#ffffff")
                .hover((s) => s.opacity(0.9))
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .on_click(() => run("pane.focus", { pane: paneId }))
                .child("前往审批 ↗")))
              .when(isAlive, (b) => b.child(floatBtn(`msg-reply-${msg.id}`, "reply", "回复", null, (_e, cx) => this.replyTo(msg, cx))))
              .when(isAlive || Boolean(msg.screen), (b) => b.child(floatBtn(`msg-screen-${msg.id}`, null, screenOpen ? "收起" : "原屏", null, (_e, cx) => this.toggleScreen(msg, cx))))
              .child(div().flex_1().min_w(8)))
            .child(statusCluster()))));
  }

  render(t, cx) {
    const bare = props()?.bare === true;
    const dark = luminance(t?.background) < 0.2;
    const monoFont = settings()?.font_family ?? "JetBrains Mono";
    const fgHex = hex6(t.foreground);
    const accentHex = hex6(t.accent);
    const canvasBg = dark
      ? mixHex(t.chrome, t.background, 0.30)
      : mixHex(t.chrome, t.surface, 0.35);
    const dividerBg = dark
      ? hex6(mixHex(t.surface, t.selected, 0.55)) + "cc"
      : fgHex + "0c";

    const colors = shared("space.colors") ?? {};
    const members = this.collectMembers();
    this.syncEvents(members, cx);

    const liveByAddr = new Map(members.map((m) => [m.addr, m]));
    const nameCounts = new Map();
    for (const m of members) nameCounts.set(m.name, (nameCounts.get(m.name) ?? 0) + 1);
    const dupNames = new Set([...nameCounts.entries()].filter(([, n]) => n > 1).map(([k]) => k));
    const workingMembers = members.filter((m) => m.status === "working");
    const draftingList = [...this.drafting.values()];
    const hasBlockedMember = members.some((m) => m.status === "blocked");
    const hasDoneMember = members.some((m) => m.status === "done");
    const headerDotColor = hasBlockedMember ? t.blocked : workingMembers.length ? t.working : hasDoneMember ? t.done : t.done;

    const mentionCands = this.mentionCandidates();
    if (this.mention && mentionCands.length > 0 && this.mention.index >= mentionCands.length) {
      this.mention.index = 0;
    }

    const content = this.input.content();
    const tokens = content?.tokens ?? [];
    const targetAddrs = new Set(tokens.map((tk) => tk.token?.id).filter(Boolean));
    const rawVal = (content?.text ?? "").trim();
    const canSend = (targetAddrs.size > 0 || rawVal.startsWith("@")) && rawVal.length > 0;

    // Build timeline children with 5-min Telegram date/time pills & two-sided (isFirst / isLast) sender grouping
    const timelineEls = [];
    let firstPendingIdx = -1;
    const badgeStats = this.reconcileAndPublish(members);
    const unrepliedPendingCount = badgeStats.count;
    const unrepliedBlockedCount = badgeStats.blocked;
    const latestMsgIdByAddr = new Map();
    for (const m of this.messages) {
      if (m?.role === "agent" && m.addr) latestMsgIdByAddr.set(m.addr, m.id);
    }
    let prev = null;
    for (let i = 0; i < this.messages.length; i++) {
      const msg = this.messages[i];
      const needDivider = !prev || (msg.at - prev.at >= DIVIDER_GAP_MS);
      if (needDivider) {
        timelineEls.push(h_flex()
          .id(`chat-div-${msg.id}`)
          .w_full()
          .mt(prev ? 14 : 4)
          .mb(6)
          .justify_center()
          .child(div()
            .px(9.5)
            .py(2)
            .rounded_full()
            .bg(dividerBg)
            .border_1()
            .border_color(fgHex + (dark ? "0a" : "0d"))
            .font_family(monoFont)
            .text_size(10)
            .font_medium()
            .text_color(t.muted)
            .child(formatDividerTime(msg.at))));
      }
      const samePrev = Boolean(
        !needDivider && prev && prev.role === msg.role
        && (msg.at - prev.at < GROUP_WINDOW_MS)
        && (msg.role === "user" || prev.addr === msg.addr),
      );
      const next = i + 1 < this.messages.length ? this.messages[i + 1] : null;
      const nextDivider = !next || (next.at - msg.at >= DIVIDER_GAP_MS);
      const sameNext = Boolean(
        !nextDivider && next && next.role === msg.role
        && (next.at - msg.at < GROUP_WINDOW_MS)
        && (msg.role === "user" || next.addr === msg.addr),
      );
      const isFirst = !samePrev;
      const isLast = !sameNext;

      if (firstPendingIdx === -1 && this.isActivePendingAction(msg, liveByAddr)) {
        firstPendingIdx = timelineEls.length;
      }
      timelineEls.push(msg.role === "user"
        ? this.renderUserBubble(t, msg, isFirst, isLast, dark, liveByAddr, monoFont)
        : this.renderAgentBubble(t, msg, isFirst, isLast, dark, liveByAddr, colors, latestMsgIdByAddr, monoFont, canvasBg));
      prev = msg;
    }

    if (this.pendingScrollItem !== null && timelineEls.length > 0) {
      const idx = this.pendingScrollItem === "bottom"
        ? timelineEls.length - 1
        : Math.max(0, Math.min(this.pendingScrollItem, timelineEls.length - 1));
      this.pendingScrollItem = null;
      this.scroll.scroll_to_item(idx);
    }
    if (this.unreadBelow > 0 && this.isNearBottom()) this.unreadBelow = 0;

    // Live Telegram header subtitle + quiet canvas typing strip
    let headerSubtitle = members.length > 0 ? `${members.length} 位成员在线` : "暂无在线成员";
    let headerSubColor = t.dim;
    if (draftingList.length > 0) {
      headerSubtitle = `${draftingList[0].name} 正在整理汇报…`;
      headerSubColor = t.accent;
    } else if (workingMembers.length > 0) {
      headerSubtitle = `${members.length} 位成员 · ${workingMembers.length} 处理中`;
      headerSubColor = t.muted;
    }

    let typingLabel = "";
    let typingColor = t.working;
    if (draftingList.length > 0) {
      const names = draftingList.slice(0, 2).map((d) => d.name).join("、");
      const extraWork = workingMembers.length > 0 ? ` · 另有 ${workingMembers.length} 人处理中` : "";
      typingLabel = `${names} 正在整理汇报…${extraWork}`;
      typingColor = t.accent;
    } else if (workingMembers.length > 0) {
      const names = workingMembers.slice(0, 3).map((m) => m.name).join("、");
      typingLabel = `${names}${workingMembers.length > 3 ? ` 等 ${workingMembers.length} 人` : ""} 正在处理…`;
      typingColor = t.working;
    }

    const rosterHeight = Math.min(220, Math.max(46, members.length * 40 + 12));

    return v_flex()
      .id("dispatch-chat")
      .relative()
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(12.5)
      .on_mouse_down("back", (_e, cx) => { cx.stop_propagation(); run("anytime.back"); })
      .on_scroll_wheel((e) => this.handleSwipeBack(e))
      .when(!bare, (el) => el.rounded(10).border_1().border_color(t.border))
      // 1. Telegram-style two-tier group header
      .child(h_flex()
        .h(bare ? 42 : 46)
        .flex_none()
        .px(10)
        .gap(8)
        .items_center()
        .bg(t.background)
        .border_b(1)
        .border_color(t.border)
        .child(v_flex()
          .id("chat-members-toggle")
          .min_w(0)
          .px(4)
          .py(3)
          .gap(1)
          .rounded(7)
          .cursor_pointer()
          .when(this.membersOpen, (el) => el.bg(t.hover))
          .when(!this.membersOpen, (el) => el.hover((s) => s.bg(t.hover)))
          .tooltip("展开群成员（左键 @它 · 右键前往窗口）")
          .on_click((_e, cx) => { this.membersOpen = !this.membersOpen; cx.notify(); })
          .child(h_flex().gap(5).items_center()
            .child(div().text_size(12.5).font_semibold().line_height("15px").text_color(t.foreground).child("中央调度"))
            .child(svg(C(`chevron-${this.membersOpen ? "down" : "right"}`)).size(9.5).flex_none().text_color(t.dim).opacity(0.7)))
          .child(h_flex().gap(5).items_center().min_w(0)
            .when(members.length > 0, (el) => el.child(div().size(5).rounded_full().flex_none().bg(headerDotColor)))
            .child(div().min_w(0).truncate().text_size(10.5).line_height("13px").text_color(headerSubColor).child(headerSubtitle))))
        .child(div().flex_1())
        .when(unrepliedPendingCount > 0 && firstPendingIdx >= 0, (el) => el.child(h_flex()
          .id("chat-jump-pending")
          .h(22)
          .px(8)
          .gap(4.5)
          .rounded_full()
          .items_center()
          .cursor_pointer()
          .bg(hex6(unrepliedBlockedCount > 0 ? t.blocked : t.done) + "1c")
          .border_1()
          .border_color(hex6(unrepliedBlockedCount > 0 ? t.blocked : t.done) + "38")
          .text_size(10.5)
          .font_medium()
          .text_color(unrepliedBlockedCount > 0 ? t.blocked : t.done)
          .hover((s) => s.opacity(0.86))
          .tooltip("定位到最早一条待处理的汇报")
          .on_click((_e, cx) => {
            this.pendingScrollItem = firstPendingIdx;
            cx.notify();
          })
          .child(div().size(5).rounded_full().bg(unrepliedBlockedCount > 0 ? t.blocked : t.done))
          .child(`待处理 ${unrepliedPendingCount}`)))
        .when(this.messages.length > 0, (el) => el.child(div()
          .id("chat-clear")
          .size(26)
          .rounded_full()
          .flex()
          .items_center()
          .justify_center()
          .text_color(t.dim)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("清空聊天记录")
          .on_click((_e, cx) => {
            this.messages = [];
            this.expandedScreens.clear();
            this.replyQuote = null;
            this.unreadBelow = 0;
            this.saveMessages();
            this.reconcileAndPublish(this.collectMembers());
            cx.notify();
          })
          .child(svg(I("trash")).size(13)))))
      // Collapsible Telegram member roster sheet
      .when(this.membersOpen, (el) => el.child(v_flex()
        .id("chat-roster-sheet")
        .flex_none()
        .h(rosterHeight)
        .px(6)
        .py(5)
        .gap(1)
        .bg(t.background)
        .border_b(1)
        .border_color(t.border)
        .overflow_y_scrollbar()
        .mode("hover")
        .children(members.length
          ? members.map((m) => this.memberRosterRow(t, m, dark, dupNames, monoFont))
          : [div().px(10).py(12).text_size(11.5).text_color(t.dim).child("当前没有在线 Agent 或已钉选终端")])))
      // 2. Recessed Telegram chat canvas + floating scroll-to-bottom FAB + live typing strip
      .child(v_flex()
        .relative()
        .flex_1()
        .min_h(0)
        .bg(canvasBg)
        .child(v_flex()
          .id("chat-timeline")
          .flex_1()
          .min_h(0)
          .px(11)
          .pt(6)
          .pb(12)
          .overflow_y_scrollbar()
          .mode("hover")
          .track_scroll(this.scroll)
          .when(timelineEls.length === 0, (el) => el.child(v_flex()
            .flex_1()
            .px(18)
            .py(36)
            .gap(10)
            .items_center()
            .justify_center()
            .child(div().size(44).rounded_full().bg(accentHex + "14").border_1().border_color(accentHex + "28")
              .flex().items_center().justify_center()
              .child(svg(I("chat")).size(19).text_color(t.accent)))
            .child(div().text_size(13).font_semibold().text_color(t.foreground).child("群里暂时安静"))
            .child(v_flex().items_center().gap(2.5)
              .child(div().text_size(11).text_color(t.dim).child("Agent 完工或求助并整理好汇报后自动发言"))
              .child(div().text_size(11).text_color(t.dim).child("点击下方成员或输入 @ 随时派活")))
            .when(members.length > 0, (q) => q.child(h_flex().mt(6).gap(6).flex_wrap().justify_center()
              .children(members.slice(0, 6).map((m) => this.memberChip(t, m, colors, dark, dupNames)))))))
          .when(timelineEls.length > 0, (el) => el.children(timelineEls)))
        // Quiet typing / drafting strip resting cleanly at the foot of the chat canvas
        .when(Boolean(typingLabel), (el) => el.child(h_flex()
          .flex_none()
          .h(22)
          .px(13)
          .gap(6)
          .items_center()
          .child(svg(C("spinner")).size(10).flex_none().text_color(typingColor).spin(900))
          .child(div().min_w(0).truncate().text_size(11).text_color(t.dim).child(typingLabel))))
        // Iconic Telegram circular scroll-to-bottom FAB with unread counter badge
        .when(this.unreadBelow > 0, (el) => el.child(div()
          .id("chat-scroll-bottom")
          .absolute()
          .bottom(typingLabel ? 32 : 12)
          .right(14)
          .size(34)
          .rounded_full()
          .flex()
          .items_center()
          .justify_center()
          .cursor_pointer()
          .bg(t.popover)
          .border_1()
          .border_color(t.border)
          .shadow_sm()
          .text_color(t.foreground)
          .hover((s) => s.bg(t.selected))
          .tooltip(`${this.unreadBelow} 条新汇报 · 回到底部`)
          .on_click((_e, cx) => {
            this.unreadBelow = 0;
            this.pendingScrollItem = "bottom";
            cx.notify();
          })
          .child(svg(I("arrow-down")).size(14))
          .child(div()
            .absolute()
            .top(-8)
            .h(17)
            .px(5.5)
            .rounded_full()
            .flex()
            .items_center()
            .justify_center()
            .bg(t.accent)
            .text_size(10)
            .font_semibold()
            .text_color(t.accent_foreground)
            .child(String(this.unreadBelow))))))
      // 3. Telegram Desktop composer dock (mention menu + reply banner + pill input + paper-plane send)
      .child(v_flex()
        .flex_none()
        .bg(t.background)
        .border_t(1)
        .border_color(t.border)
        .on_key_down((e, cx) => {
          if (this.mention && mentionCands.length > 0) {
            if (e.key === "up" || e.key === "down") {
              this.mention.index = (this.mention.index + (e.key === "down" ? 1 : mentionCands.length - 1)) % mentionCands.length;
              cx.stop_propagation();
              cx.notify();
              return;
            }
            if (e.key === "tab" || e.key === "enter") {
              this.pickMention(mentionCands[this.mention.index], cx);
              cx.stop_propagation();
              return;
            }
            if (e.key === "escape") {
              this.mention = null;
              cx.stop_propagation();
              cx.notify();
              return;
            }
          } else if (e.key === "escape" && this.replyQuote) {
            this.replyQuote = null;
            cx.stop_propagation();
            cx.notify();
          }
        })
        // Inline Telegram @ mention autocomplete menu
        .when(Boolean(this.mention) && mentionCands.length > 0, (el) => el.child(v_flex()
          .id("chat-mention-menu")
          .flex_none()
          .mx(8)
          .mt(6)
          .p(4)
          .gap(1)
          .rounded(11)
          .bg(t.popover)
          .border_1()
          .border_color(t.border)
          .shadow_sm()
          .children(mentionCands.map((m, idx) => {
            const active = idx === this.mention.index;
            const tone = senderTone(m.addr || m.name, dark);
            const pic = appIcon(m.program, 12.5, t) ?? svg(C("terminal")).size(11.5).flex_none().text_color(tone);
            const dotColor = m.status === "blocked" ? t.blocked : m.status === "done" ? t.done : m.status === "working" ? t.working : t.dim;
            const shortId = m.addr.includes("/") ? m.addr.split("/").pop() : m.addr;
            const candName = dupNames.has(m.name) ? `${m.name} (${shortId})` : m.name;
            const loc = [m.machine, m.spaceName].filter(Boolean).join(" · ");
            return h_flex()
              .id(`chat-cand-${m.addr}`)
              .h(34)
              .px(8)
              .gap(8)
              .rounded(7.5)
              .flex_none()
              .items_center()
              .cursor_pointer()
              .when(active, (r) => r.bg(t.selected))
              .when(!active, (r) => r.hover((s) => s.bg(t.hover)))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => this.pickMention(m, cx))
              .child(div().relative().size(22).flex_none().rounded_full()
                .bg(hex6(tone) + (dark ? "24" : "1c"))
                .flex().items_center().justify_center()
                .child(pic)
                .child(div().absolute().right(-1).bottom(-1).size(6).rounded_full().border(1.5).border_color(t.popover).bg(dotColor)))
              .child(div().min_w(0).truncate().text_size(12).font_medium().text_color(t.foreground).child(candName))
              .child(div().flex_1().min_w(0).truncate().font_family(monoFont).text_size(10).text_color(t.dim).child(loc))
              .when(m.status === "working", (s) => s.child(svg(C("spinner")).size(10).flex_none().text_color(t.working).spin(900)));
          }))))
        // Telegram slide-up reply quote banner
        .when(Boolean(this.replyQuote), (el) => el.child(h_flex()
          .px(12)
          .py(6.5)
          .gap(8)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(svg(I("reply")).size(13).flex_none().text_color(t.accent))
          .child(div().w(2.5).h(24).rounded_full().flex_none().bg(t.accent))
          .child(v_flex().flex_1().min_w(0).gap(1)
            .child(div().truncate().text_size(11).font_semibold().text_color(t.accent).child(`回复 ${this.replyQuote.name}`))
            .child(div().truncate().text_size(11).text_color(t.muted).child(this.replyQuote.text)))
          .child(div()
            .id("chat-quote-clear")
            .size(22)
            .rounded_full()
            .flex()
            .items_center()
            .justify_center()
            .text_color(t.dim)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { this.replyQuote = null; cx.notify(); })
            .child(svg(I("x")).size(10)))))
        // Validation hint or multi-target broadcast status
        .when(Boolean(this.sendHint) || targetAddrs.size > 1, (el) => el.child(h_flex()
          .px(14)
          .pt(5)
          .gap(6)
          .items_center()
          .when(Boolean(this.sendHint), (s) => s.child(div().text_size(10.5).text_color(t.blocked).child(this.sendHint)))
          .when(!this.sendHint && targetAddrs.size > 1, (s) => s.child(div().text_size(10.5).text_color(t.accent).child(`并行发给 ${targetAddrs.size} 位成员`)))))
        // Unified single-row Telegram input capsule + @ button + circular paper-plane send button
        .child(h_flex()
          .w_full()
          .px(10)
          .py(8)
          .gap(7)
          .items_end()
          .child(div()
            .id("chat-at-trigger")
            .size(30)
            .flex_none()
            .rounded_full()
            .flex()
            .items_center()
            .justify_center()
            .text_size(14)
            .font_medium()
            .text_color(this.mention ? t.accent : t.muted)
            .when(Boolean(this.mention), (el) => el.bg(accentHex + "1e"))
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .cursor_pointer()
            .tooltip("点名成员 (@)")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => this.triggerAtPicker(cx))
            .child("@"))
          .child(v_flex()
            .flex_1()
            .min_w(0)
            .min_h(30)
            .justify_center()
            .px(12)
            .py(5)
            .rounded(15)
            .border_1()
            .bg(dark ? t.surface : t.chrome)
            .border_color(this.inputFocused ? accentHex + "78" : t.border)
            .child(Textarea.new(this.input)
              .w_full()
              .min_w(0)
              .text_size(12.5)
              .text_color(t.foreground)
              .token((ctx) => h_flex()
                .px(5.5)
                .py(0.5)
                .rounded(5)
                .bg(accentHex + "24")
                .text_color(t.accent)
                .text_size(11.5)
                .font_medium()
                .child(ctx.token.label ?? ctx.token.text))))
          .child(div()
            .id("chat-send-btn")
            .size(30)
            .flex_none()
            .rounded_full()
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .when(canSend, (b) => b.bg(t.accent).text_color(t.accent_foreground).shadow_xs().hover((s) => s.opacity(0.88)))
            .when(!canSend, (b) => b.bg(fgHex + "09").text_color(t.dim))
            .tooltip(canSend ? "发送 (Enter · ⇧↵ 换行)" : "输入 @成员 与内容后发送")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => this.send(cx))
            .child(svg(I("send")).size(14)))));
  }
}
