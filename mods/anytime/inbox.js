// Anytime — Unified Global Attention & Notification Inbox Reducer.
//
// Single authoritative owner (driven by always-mounted primary `AnytimeTabs`):
// - Canonical unit: 1 live root terminal per pending item (rolling up blocked/error descendants)
// - Separate explicit `✓` dismissal (with Undo) vs Herdr native `herdr.seen`
// - Latches eligible `done` completions across same-turn focus so glancing never drops them;
//   auto-clears on forward progress (`working` / newer `turn`) or terminal exit
// - Reuses `spaces.js` card summaries via lightweight `shared("spaces.summaryMap")` (zero duplicate LLM)

import { agents, checking, focused, panes, run, setShared, shared, spaces, terminals } from "herdr";
import { clean } from "./agents.js";
import { isMachineEffectivelyHidden } from "./relay.js";

const INBOX_STATE_KEY = "inbox.state";
const INBOX_DISMISSED_KEY = "inbox.dismissed";
const INBOX_UNDO_KEY = "inbox.undo";
const SUMMARY_MAP_KEY = "spaces.summaryMap";
const DISMISSED_STORAGE_KEY = "anytime.inbox.dismissed.v1";
const DISMISSED_MAX = 120;
const UNDO_TTL_MS = 8000;

const base = (path) => (path ?? "").replace(/\/+$/, "").split("/").pop() || "";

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

export function terminalIncarnation(term) {
  if (!term) return "0";
  if (term.created_ms) return String(term.created_ms);
  if (term.pid) return `p${term.pid}`;
  return "0";
}

export function dismissalKey(addr, term) {
  return `${addr}::${terminalIncarnation(term)}`;
}

export function readDismissedMap() {
  const s = shared(INBOX_DISMISSED_KEY);
  if (s && typeof s === "object" && !Array.isArray(s)) return s;
  try {
    const raw = JSON.parse(localStorage.getItem(DISMISSED_STORAGE_KEY) ?? "{}");
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  } catch {}
  return {};
}

function writeDismissedMap(map) {
  const entries = Object.entries(map).sort((a, b) => (b[1]?.at ?? 0) - (a[1]?.at ?? 0)).slice(0, DISMISSED_MAX);
  const compact = Object.fromEntries(entries);
  if (!checking()) {
    try { localStorage.setItem(DISMISSED_STORAGE_KEY, JSON.stringify(compact)); } catch {}
    setShared(INBOX_DISMISSED_KEY, compact);
  }
  return compact;
}

export function isDoneDismissed(addr, term, dismissed = null) {
  if (!addr) return false;
  const map = dismissed ?? readDismissedMap();
  const rec = map[dismissalKey(addr, term)];
  if (!rec || typeof rec.turn !== "number") return false;
  const turn = typeof term?.turn === "number" ? term.turn : 0;
  return rec.turn >= turn;
}

export function resolveDoneState(addr, status, term, dismissed = null, inboxState = null) {
  if (!addr) return status;
  if (status === "done") {
    return isDoneDismissed(addr, term, dismissed) ? "idle" : "done";
  }
  if (status === "idle") {
    const st = inboxState ?? readInboxState();
    const latched = st?.latchedDone;
    if (latched && latched[addr] && !isDoneDismissed(addr, term, dismissed)) {
      const turn = typeof term?.turn === "number" ? term.turn : 0;
      if (latched[addr] === turn) return "done";
    }
  }
  return status;
}

export function dismissInboxDone(item) {
  if (!item || item.status !== "done" || !item.addr) return;
  const map = { ...readDismissedMap() };
  const key = item.dismissKey;
  const prev = map[key] ?? null;
  map[key] = { turn: item.turn ?? 0, at: Date.now() };
  writeDismissedMap(map);
  if (!checking()) {
    setShared(INBOX_UNDO_KEY, {
      key,
      addr: item.addr,
      title: item.title,
      turn: item.turn ?? 0,
      prev,
      at: Date.now(),
    });
  }
}

export function undoLastDismissal() {
  const undo = readActiveUndo();
  if (!undo) return false;
  // Never resurrect a dismissal if the terminal has already moved to a newer turn
  const liveTerm = terminals().find((t) => t.address === undo.addr && t.state === "live");
  if (!liveTerm || (typeof liveTerm.turn === "number" && liveTerm.turn > undo.turn)) {
    if (!checking()) setShared(INBOX_UNDO_KEY, null);
    return false;
  }
  const map = { ...readDismissedMap() };
  if (undo.prev) map[undo.key] = undo.prev;
  else delete map[undo.key];
  writeDismissedMap(map);
  if (!checking()) setShared(INBOX_UNDO_KEY, null);
  return true;
}

export function readActiveUndo() {
  const u = shared(INBOX_UNDO_KEY);
  if (!u || typeof u !== "object" || !u.key || !u.at) return null;
  if (Date.now() - u.at > UNDO_TTL_MS) return null;
  return u;
}

export function readInboxState() {
  const s = shared(INBOX_STATE_KEY);
  if (s && typeof s === "object" && Array.isArray(s.items)) return s;
  return { version: 1, count: 0, blocked: 0, done: 0, items: [] };
}

export function publishSummaryMap(summariesObj) {
  if (checking()) return;
  const compact = {};
  for (const [addr, v] of Object.entries(summariesObj ?? {})) {
    if (!v || typeof v.text !== "string" || !v.text.trim()) continue;
    compact[addr] = {
      text: v.text.trim(),
      turn: typeof v.turn === "number" ? v.turn : null,
      status: v.status ?? null,
      at: v.at ?? 0,
    };
  }
  const prev = shared(SUMMARY_MAP_KEY);
  if (JSON.stringify(prev ?? {}) !== JSON.stringify(compact)) {
    setShared(SUMMARY_MAP_KEY, compact);
  }
}

export function focusInboxItem(item) {
  if (!item) return false;
  const allTerms = terminals();
  const live = allTerms.find((t) => t.address === item.focusAddr && t.state === "live")
    ?? allTerms.find((t) => t.address === item.addr && t.state === "live");
  if (!live) return false;
  if (item.focusIsPanless && item.focusAddr) {
    run("terminal.peek", { terminal: item.focusAddr });
    return true;
  }
  if (item.focusPane) {
    run("pane.focus", { pane: item.focusPane });
    return true;
  }
  if (item.pane) {
    run("pane.focus", { pane: item.pane });
    return true;
  }
  if (item.focusAddr) {
    run("agent.focus", { terminal: item.focusAddr });
    return true;
  }
  return false;
}

// Always-mounted controller owned by primary `AnytimeTabs`
export class InboxController {
  constructor() {
    this.latchedDone = new Map(); // dismissKey -> { turn, at }
    this.observedAt = new Map(); // `${addr}::${status}::${turn}` -> local epoch ms
    this.lastSig = "";
    // Seed shared dismissed map once from localStorage
    if (!checking()) {
      const saved = readDismissedMap();
      if (Object.keys(saved).length > 0 && !shared(INBOX_DISMISSED_KEY)) {
        setShared(INBOX_DISMISSED_KEY, saved);
      }
    }
  }

  reconcile() {
    if (checking()) return readInboxState();
    const sp = spaces();
    const ps = panes();
    const allTerms = terminals();
    const agentList = agents();
    const foc = focused();
    const dismissed = readDismissedMap();
    const summaryMap = shared(SUMMARY_MAP_KEY) ?? {};
    const now = Date.now();

    const tabById = new Map();
    const spaceByTab = new Map();
    for (const s of sp) {
      for (const tab of s.tabs ?? []) {
        tabById.set(tab.id, tab);
        spaceByTab.set(tab.id, s);
      }
    }

    const panesByTab = new Map();
    const paneByAddr = new Map();
    const spacePaneTerms = new Map();
    for (const p of ps) {
      if (!panesByTab.has(p.tab)) panesByTab.set(p.tab, []);
      panesByTab.get(p.tab).push(p);
      if (p.terminal) {
        paneByAddr.set(p.terminal, p);
        const sObj = spaceByTab.get(p.tab);
        if (sObj) {
          if (!spacePaneTerms.has(sObj.id)) spacePaneTerms.set(sObj.id, new Set());
          spacePaneTerms.get(sObj.id).add(p.terminal);
        }
      }
    }

    const termByAddr = new Map();
    const childrenByParent = new Map();
    for (const tm of allTerms) {
      if (!tm?.address) continue;
      termByAddr.set(tm.address, tm);
      if (tm.state === "live" && tm.parent) {
        if (!childrenByParent.has(tm.parent)) childrenByParent.set(tm.parent, []);
        childrenByParent.get(tm.parent).push(tm);
      }
    }

    const agentByAddr = new Map(agentList.map((a) => [a.address, a]));

    // Descendants helper (for rolling up blocked/error sub-agents onto their root pane)
    const descendantsOf = (rootAddr) => {
      const out = [];
      const queue = [...(childrenByParent.get(rootAddr) ?? [])];
      const seen = new Set([rootAddr]);
      while (queue.length) {
        const cur = queue.shift();
        if (!cur?.address || seen.has(cur.address)) continue;
        seen.add(cur.address);
        out.push(cur);
        for (const next of childrenByParent.get(cur.address) ?? []) queue.push(next);
      }
      return out;
    };

    // Identify child panes nested under another pane in the same Space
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

    const liveDismissKeys = new Set();
    const items = [];
    const seenRootAddrs = new Set();

    for (const p of ps) {
      if (childPaneIds.has(p.pane) || !p.terminal) continue;
      if (seenRootAddrs.has(p.terminal)) continue;
      const tab = tabById.get(p.tab);
      const spObj = spaceByTab.get(p.tab);
      if (!tab || !spObj) continue;
      if (isMachineEffectivelyHidden(spObj.machine)) continue;

      const coreTerm = termByAddr.get(p.terminal);
      if (coreTerm && coreTerm.state !== "live") continue;
      const ag = agentByAddr.get(p.terminal) ?? null;

      seenRootAddrs.add(p.terminal);
      const dKey = dismissalKey(p.terminal, coreTerm);
      liveDismissKeys.add(dKey);
      const turn = typeof coreTerm?.turn === "number" ? coreTerm.turn : 0;

      const baseRootStatus = ag?.status ?? p.status ?? null;
      const rootRawErr = (coreTerm?.report?.state === "error" || coreTerm?.status === "error") && baseRootStatus !== "working";
      const rootRawStatus = rootRawErr ? "blocked" : baseRootStatus;

      // Check descendants for blocked/error helpers
      const kids = descendantsOf(p.terminal);
      const urgentKids = kids.filter((k) => {
        const ka = agentByAddr.get(k.address);
        const kBase = ka?.status ?? null;
        const kErr = (k.report?.state === "error" || k.status === "error") && kBase !== "working";
        const kSt = kErr ? "blocked" : kBase;
        return kSt === "blocked";
      });

      // Maintain latched `done` across same-turn native `herdr.seen` (`done -> idle`)
      const prevLatch = this.latchedDone.get(dKey);
      if (rootRawStatus === "working" || rootRawStatus === "blocked") {
        this.latchedDone.delete(dKey);
      } else if (prevLatch && turn > prevLatch.turn) {
        this.latchedDone.delete(dKey);
      } else if (rootRawStatus === "done" && !isDoneDismissed(p.terminal, coreTerm, dismissed)) {
        if (!prevLatch || prevLatch.turn !== turn) {
          this.latchedDone.set(dKey, { turn, at: now });
        }
      }

      const activeLatch = this.latchedDone.get(dKey);
      if (activeLatch && isDoneDismissed(p.terminal, coreTerm, dismissed)) {
        this.latchedDone.delete(dKey);
      }

      const rootBlocked = rootRawStatus === "blocked";
      const hasBlocked = rootBlocked || urgentKids.length > 0;
      const hasPendingDone = !hasBlocked && !isDoneDismissed(p.terminal, coreTerm, dismissed) && (
        rootRawStatus === "done"
        || Boolean(this.latchedDone.get(dKey) && rootRawStatus === "idle")
      );

      if (!hasBlocked && !hasPendingDone) continue;

      const effStatus = hasBlocked ? "blocked" : "done";
      const focusKid = !rootBlocked && urgentKids.length > 0 ? urgentKids[0] : null;
      const focusTerm = focusKid ?? coreTerm;
      const focusAddr = focusKid ? focusKid.address : p.terminal;
      const focusPaneObj = paneByAddr.get(focusAddr) ?? null;
      const focusIsPanless = Boolean(focusKid && !focusPaneObj);

      const blockKind = focusTerm?.report?.kind
        ?? ((focusTerm?.report?.state === "error" || focusTerm?.status === "error") ? "error" : null);
      const reportMsg = (focusTerm?.report?.msg ?? "").trim();

      const tabTopCount = (panesByTab.get(tab.id) ?? []).filter((x) => !childPaneIds.has(x.pane)).length;
      const title = tabTopCount > 1 ? (p.name || coreTerm?.name || paneTitle(p)) : tabTitle(tab, p);

      const obsKey = `${focusAddr}::${effStatus}::${focusTerm?.turn ?? turn}::${blockKind ?? ""}`;
      if (!this.observedAt.has(obsKey)) this.observedAt.set(obsKey, now);
      const observedMs = this.observedAt.get(obsKey);

      // Prefer cached Spaces card summary (only when generation/status matches); fallback immediately
      const cachedSum = summaryMap[focusAddr] ?? summaryMap[p.terminal] ?? null;
      const sumFresh = Boolean(
        cachedSum?.text
        && (cachedSum.turn == null || cachedSum.turn === (focusTerm?.turn ?? turn))
        && (!cachedSum.status || cachedSum.status === effStatus || (effStatus === "done" && cachedSum.status === "idle")),
      );
      let subtitle = "";
      if (effStatus === "blocked") {
        if (sumFresh) subtitle = cachedSum.text;
        else if (blockKind === "permission") subtitle = reportMsg ? `待批准 · ${reportMsg}` : "等待权限批准";
        else if (blockKind === "error") subtitle = reportMsg || "执行出错，需要处理";
        else subtitle = reportMsg || "等待你的确认或输入";
      } else {
        subtitle = sumFresh ? cachedSum.text : (reportMsg || "本轮任务已完成");
      }
      if (subtitle.length > 64) subtitle = `${subtitle.slice(0, 63)}…`;

      const isFocused = Boolean(
        (foc?.pane && (foc.pane === p.pane || foc.pane === focusPaneObj?.pane))
        || (foc?.terminal && (foc.terminal === p.terminal || foc.terminal === focusAddr)),
      );

      items.push({
        id: `${p.terminal}::${effStatus}`,
        addr: p.terminal,
        pane: p.pane,
        focusAddr,
        focusPane: focusPaneObj?.pane ?? (focusKid ? null : p.pane),
        focusIsPanless,
        dismissKey: dKey,
        title,
        spaceName: spObj.name || "",
        machine: spObj.machine ?? null,
        program: p.program ? { icon: p.program.icon, tint: p.program.tint, name: p.program.name } : null,
        status: effStatus,
        blockKind,
        blockedHelpers: urgentKids.length,
        turn,
        subtitle,
        at: observedMs,
        isFocused,
      });
    }

    // Prune dead latched entries and publish latched map for Spaces parity
    const latchedMap = {};
    for (const [k, v] of [...this.latchedDone.entries()]) {
      if (!liveDismissKeys.has(k)) {
        this.latchedDone.delete(k);
        continue;
      }
      const addr = k.split("::")[0];
      if (addr) latchedMap[addr] = v.turn;
    }

    // Sort: blocked before done -> newest observed time -> stable address
    items.sort((a, b) => {
      const ua = a.status === "blocked" ? 2 : 1;
      const ub = b.status === "blocked" ? 2 : 1;
      if (ua !== ub) return ub - ua;
      if (a.at !== b.at) return b.at - a.at;
      return a.addr.localeCompare(b.addr);
    });

    const blocked = items.filter((i) => i.status === "blocked").length;
    const done = items.length - blocked;
    const nextState = {
      version: 1,
      count: items.length,
      blocked,
      done,
      items,
      latchedDone: latchedMap,
    };

    const sig = JSON.stringify([
      items.map((i) => [i.addr, i.focusAddr, i.status, i.blockKind, i.turn, i.subtitle, i.blockedHelpers, i.isFocused]),
      latchedMap,
    ]);
    if (sig !== this.lastSig) {
      this.lastSig = sig;
      setShared(INBOX_STATE_KEY, nextState);
    }
    // Expire stale undo banner automatically
    const undo = shared(INBOX_UNDO_KEY);
    if (undo && undo.at && now - undo.at > UNDO_TTL_MS) {
      setShared(INBOX_UNDO_KEY, null);
    }
    return nextState;
  }
}
