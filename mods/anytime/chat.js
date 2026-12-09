// Anytime Central Dispatch Group Chat — traditional group-chat mental model:
// - Members: live top-level Agent panes (+ pinned top-level terminal panes)
// - Messages: only real speech events (Agent done/blocked reports + user @Agent dispatches; zero idle spam)
// - Typing indicator: working agents appear quietly above the composer ("正在处理…")
// - Native GPUI Textarea with atomic @Agent InlineTokens, @ fuzzy autocomplete, and `hc send` delivery receipts

import { div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, TextareaState, Textarea } from "gpui-base";
import {
  agents, terminals, spaces, panes, focused, run,
  exec, hc, appHome, window, checking, props,
} from "herdr";
import { appIcon, clean, urgency } from "./agents.js";
import { activeSummaryModel } from "./spaces.js";

const MOD = "anytime";
const I = (name) => `mods/${MOD}/icons/${name}.svg`;
const C = (name) => `mods/workspace-chrome/${name}.svg`;
const MAX_MESSAGES = 80;

const base = (path) => (path ?? "").replace(/\/+$/, "").split("/").pop() || "";

function luminance(hex) {
  if (typeof hex !== "string" || !/^#[0-9a-f]{6}$/i.test(hex)) return 0.2;
  const [r, g, b] = [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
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

export class DispatchChat {
  constructor(cx, persist) {
    this.persist = persist;
    this.seq = 0;
    this.scroll = ScrollHandle.new();
    this.membersOpen = false;
    this.hoveredMsg = null;
    this.expandedScreens = new Set();
    this.loadingScreens = new Set();
    this.enrichInFlight = new Set();
    this.seenEvents = new Set();
    this.prevMemberStatus = new Map();
    this.awaitingReply = new Set(); // addresses dispatched from Chat so even focused working->idle posts a reply
    this.mention = null; // { range: { start, end }, query, index }
    this.inputFocused = false;
    this.sendHint = "";
    this.hintGen = 0;
    this.pendingScrollBottom = false;
    this.sendingCount = 0;
    this.lastMembers = [];

    try {
      const saved = JSON.parse(localStorage.getItem("chat.messages.v1") ?? "[]");
      this.messages = Array.isArray(saved)
        ? saved.slice(-MAX_MESSAGES).map((m) => ({ ...m, loadingSummary: false }))
        : [];
    } catch { this.messages = []; }

    for (const m of this.messages) {
      if (m?.eventKey) this.seenEvents.add(m.eventKey);
    }

    this.input = TextareaState.new({ placeholder: "@Agent 回复待处理或布置任务…", rows: 1 });
    this.input.set_auto_grow(1, 5);
    this.input.set_soft_wrap(true);
    this.input.on("change", (_e, cx) => {
      if (this.sendHint) this.sendHint = "";
      this.updateMention(cx);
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
    // Gentle heartbeat for agent event ingestion while panel stays alive
    cx.timer.after(150, (cx) => {
      this.syncEvents(this.collectMembers(), cx);
      if (this.messages.length) {
        this.pendingScrollBottom = true;
        cx.notify();
      }
    });
  }

  close() {
    try { this.input?.release?.(); } catch {}
  }

  saveMessages() {
    if (!this.persist || checking()) return;
    const trimmed = this.messages.slice(-MAX_MESSAGES);
    localStorage.setItem("chat.messages.v1", JSON.stringify(trimmed));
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

    // Identify child sub-panes so members strictly match top-level Pane granularity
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

    // Sort: blocked -> done -> working -> pinned -> idle -> plain shell -> name
    members.sort((a, b) => (urgency(b.status) - urgency(a.status))
      || (Number(b.pinned) - Number(a.pinned))
      || a.name.localeCompare(b.name));
    this.lastMembers = members;
    return members;
  }

  syncEvents(members, cx) {
    if (checking() || !this.persist) return;
    let added = false;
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
      if (this.seenEvents.has(eventKey)) continue;
      this.seenEvents.add(eventKey);
      if (finishedDispatched || cur === "done") this.awaitingReply.delete(m.addr);

      const initialText = m.reportMsg && !m.name.toLowerCase().includes(m.reportMsg.toLowerCase())
        ? m.reportMsg
        : "";
      const msg = {
        id: `msg-${++this.seq}-${Date.now()}`,
        role: "agent",
        eventKey,
        addr: m.addr,
        pane: m.pane,
        name: m.name,
        spaceName: m.spaceName,
        machine: m.machine,
        program: m.program ? { icon: m.program.icon, tint: m.program.tint, name: m.program.name } : null,
        status: statusKind,
        blockKind: m.blockKind,
        turn: m.turn,
        text: initialText,
        screen: "",
        replied: false,
        loadingSummary: !initialText,
        at: Date.now(),
      };
      this.messages.push(msg);
      if (this.messages.length > MAX_MESSAGES) {
        this.messages = this.messages.slice(-MAX_MESSAGES);
      }
      added = true;
      this.enrichAgentMessage(msg, cx);
    }
    for (const addr of [...this.prevMemberStatus.keys()]) {
      if (!liveAddrs.has(addr)) {
        this.prevMemberStatus.delete(addr);
        this.awaitingReply.delete(addr);
      }
    }
    if (added) {
      this.pendingScrollBottom = true;
      this.saveMessages();
    }
  }

  enrichAgentMessage(msg, cx) {
    if (!msg?.addr || this.enrichInFlight.has(msg.id)) return;
    this.enrichInFlight.add(msg.id);
    cx.spawn(async (cx) => {
      try {
        const readRes = await hc(["read", "--lines", "40", msg.addr]);
        if (readRes.code !== 0) {
          if (!msg.text) msg.text = msg.status === "blocked" ? "等待你的确认或输入" : "本轮任务已完成";
          msg.loadingSummary = false;
          this.saveMessages();
          cx.notify();
          return;
        }
        const lines = cleanScreenLines(readRes.stdout);
        const tail16 = lines.slice(-16).join("\n");
        msg.screen = tail16;

        const cleaned = lines.slice(-36).join("\n");
        const clipped = cleaned.length > 2200 ? cleaned.slice(-2200) : cleaned;
        let summary = "";
        if (clipped.length >= 8) {
          try {
            const script = `${appHome()}/mods/${MOD}/summarize.py`;
            const modelId = activeSummaryModel();
            const pyRes = await exec(
              "python3",
              [script, String(modelId || ""), String(msg.status || "done"), String(msg.name || ""), clipped, "chat"],
              { timeout: 15000 },
            );
            if (pyRes.code === 0) {
              const parsed = JSON.parse(pyRes.stdout || "");
              if (typeof parsed?.summary === "string") summary = parsed.summary.trim();
            }
          } catch {}
        }

        if (summary) {
          msg.text = summary;
        } else if (!msg.text) {
          const fallbackLine = [...lines].reverse().find((l) => l.trim().length >= 4) || "";
          msg.text = fallbackLine
            ? (fallbackLine.trim().length > 90 ? `${fallbackLine.trim().slice(0, 89)}…` : fallbackLine.trim())
            : (msg.status === "blocked" ? "等待你的确认或输入" : "本轮任务已完成");
        }
        msg.loadingSummary = false;
        this.saveMessages();
        cx.notify();
      } catch {
        if (!msg.text) msg.text = msg.status === "blocked" ? "等待你的确认或输入" : "本轮任务已完成";
        msg.loadingSummary = false;
        cx.notify();
      } finally {
        this.enrichInFlight.delete(msg.id);
      }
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

  updateMention(_cx) {
    const content = this.input.content();
    const sel = this.input.selected_range();
    if (!content || !sel || sel.start !== sel.end) {
      this.mention = null;
      return;
    }
    const text = content.text ?? "";
    const cursor = sel.start;
    const tokens = content.tokens ?? [];

    // Stop scanning if we hit an existing token span or whitespace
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
    this.pickMention(target, cx);
  }

  send(cx) {
    const content = this.input.content();
    const rawText = content?.text ?? "";
    const spans = [...(content?.tokens ?? [])];

    // Collect unique targets from InlineTokens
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

    // Remove token spans from rawText to get clean payload
    let body = rawText;
    const descSpans = [...spans].sort((a, b) => b.range.start - a.range.start);
    for (const sp of descSpans) {
      body = body.slice(0, sp.range.start) + body.slice(sp.range.end);
    }
    body = body.trim();

    // Fallback: allow manual plain `@Name message` if user didn't pick from dropdown
    if (targets.length === 0 && rawText.trim().startsWith("@")) {
      const rest = rawText.trim().slice(1);
      const match = this.lastMembers.find((m) => rest.toLowerCase().startsWith(`${m.name.toLowerCase()} `) || rest.toLowerCase() === m.name.toLowerCase());
      if (match) {
        targets.push({ addr: match.addr, name: match.name, pane: match.pane, status: match.status });
        body = rest.slice(match.name.length).trim();
      }
    }

    if (targets.length === 0) {
      this.flashHint("先输入 @ 选择要调度的 Agent", cx);
      return;
    }
    if (!body) {
      this.flashHint("请输入要发送的指令或回复内容", cx);
      return;
    }

    // Clear composer right away for snappy group-chat feel
    this.input.set_value("");
    this.mention = null;
    this.sendHint = "";

    const msg = {
      id: `user-${++this.seq}-${Date.now()}`,
      role: "user",
      targets: targets.map((tg) => ({ addr: tg.addr, name: tg.name, pane: tg.pane, ok: null, error: null })),
      text: body,
      delivery: "sending", // sending | sent | partial | error
      at: Date.now(),
    };
    this.messages.push(msg);
    if (this.messages.length > MAX_MESSAGES) this.messages = this.messages.slice(-MAX_MESSAGES);
    this.pendingScrollBottom = true;
    this.saveMessages();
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

        // Mark latest agent report bubble for successfully replied targets & await their next completion reply
        const repliedAddrs = new Set(msg.targets.filter((t) => t.ok).map((t) => t.addr));
        for (const addr of repliedAddrs) this.awaitingReply.add(addr);
        for (let i = this.messages.length - 1; i >= 0; i--) {
          const prev = this.messages[i];
          if (prev.role === "agent" && repliedAddrs.has(prev.addr)) {
            prev.replied = true;
            repliedAddrs.delete(prev.addr);
          }
        }
        this.saveMessages();
      } finally {
        this.sendingCount = Math.max(0, this.sendingCount - 1);
        cx.notify();
      }
    });
  }

  memberChip(t, m, compact = false, dupNames = null) {
    const dotColor = m.status === "blocked"
      ? t.blocked
      : m.status === "done"
        ? t.done
        : m.status === "working"
          ? t.working
          : t.dim;
    const pic = appIcon(m.program, 12, t) ?? svg(C("terminal")).size(11).flex_none().text_color(t.muted);
    const shortId = m.addr.includes("/") ? m.addr.split("/").pop() : m.addr;
    const displayName = dupNames?.has(m.name) ? `${m.name} (${shortId})` : m.name;
    return h_flex()
      .id(`chat-member-${compact ? "q-" : ""}${m.addr}`)
      .h(22)
      .px(6)
      .gap(4.5)
      .rounded(6)
      .flex_none()
      .items_center()
      .cursor_pointer()
      .bg(t.foreground + "08")
      .border_1()
      .border_color(m.status === "blocked" ? t.blocked + "55" : t.foreground + "12")
      .hover((s) => s.bg(t.hover).border_color(t.foreground + "26"))
      .tooltip(`点击 @${m.name}（${m.spaceName} · ${m.addr}）`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => this.pickMention(m, cx))
      .child(pic)
      .child(div().max_w(136).truncate().text_size(11).text_color(t.foreground).child(displayName))
      .when(m.status === "working", (el) => el.child(svg(C("spinner")).size(9.5).flex_none().text_color(t.working).spin(900)))
      .when(m.status !== "working", (el) => el.child(div().size(5).rounded_full().flex_none().bg(dotColor).opacity(m.status === "idle" || !m.status ? 0.55 : 1)));
  }

  renderMessage(t, msg, dark, liveByAddr) {
    if (msg.role === "user") {
      const bubbleBg = dark ? t.accent + "28" : t.accent + "18";
      const bubbleBorder = dark ? t.accent + "44" : t.accent + "30";
      const failed = msg.targets.filter((tg) => tg.ok === false);
      return v_flex()
        .id(msg.id)
        .w_full()
        .mb(10)
        .pl(28)
        .items_end()
        .gap(3)
        .child(v_flex()
          .max_w_full()
          .px(10)
          .py(7)
          .gap(4)
          .rounded(10)
          .border_1()
          .bg(bubbleBg)
          .border_color(bubbleBorder)
          .child(h_flex().gap(4).flex_wrap().items_center().children(msg.targets.map((tg) => div()
            .px(4.5).py(1).rounded(4).bg(t.accent + "22").text_size(11).font_medium().text_color(t.accent)
            .child(`@${tg.name}`))))
          .child(div().text_size(12.5).line_height("18px").text_color(t.foreground).child(msg.text)))
        .child(h_flex().gap(6).items_center().px(2)
          .child(div().text_size(10).text_color(t.dim).child(formatClock(msg.at)))
          .when(msg.delivery === "sending", (el) => el.child(div().text_size(10).text_color(t.dim).child("发送中…")))
          .when(msg.delivery === "sent", (el) => el.child(div().text_size(10).text_color(t.dim).child("✓ 已送达")))
          .when(failed.length > 0, (el) => el.child(div().text_size(10).text_color(t.blocked).child(failed.length === msg.targets.length ? "发送失败" : "部分失败"))))
        .when(failed.length > 0, (el) => el.child(v_flex().w_full().gap(2).items_end().children(failed.map((tg) => {
          const live = liveByAddr.get(tg.addr);
          const paneId = live?.pane ?? tg.pane;
          return h_flex().gap(6).px(6).py(3).rounded(6).bg(t.blocked + "14").items_center()
            .child(div().min_w(0).truncate().text_size(10.5).text_color(t.blocked).child(`${tg.name}: ${tg.error || "发送失败"}`))
            .when(Boolean(paneId), (b) => b.child(div()
              .id(`err-jump-${msg.id}-${tg.addr}`)
              .flex_none().text_size(10.5).font_medium().text_color(t.foreground).cursor_pointer()
              .hover((s) => s.text_color(t.accent))
              .on_click(() => run("pane.focus", { pane: paneId }))
              .child("前往窗口 ↗")));
        }))));
    }

    // Left-aligned Agent message bubble
    const live = liveByAddr.get(msg.addr);
    const isAlive = Boolean(live);
    const isBlocked = msg.status === "blocked";
    const isPermission = isBlocked && msg.blockKind === "permission";
    const hovered = this.hoveredMsg === msg.id;
    const screenOpen = this.expandedScreens.has(msg.id);
    const bubbleBg = dark ? t.foreground + "07" : t.surface;
    const bubbleBorder = isBlocked
      ? t.blocked + "55"
      : (dark ? t.foreground + "12" : t.border);
    const pic = appIcon(live?.program ?? msg.program, 13, t)
      ?? svg(C("terminal")).size(12).flex_none().text_color(t.muted);
    const paneId = live?.pane ?? msg.pane;
    const loc = [msg.machine, msg.spaceName].filter(Boolean).join(" · ");

    const actionLink = (id, label, onClick, accent = false) => div()
      .id(id)
      .px(5)
      .py(1.5)
      .rounded(4)
      .text_size(10.5)
      .cursor_pointer()
      .when(accent, (el) => el.bg(t.blocked + "1E").text_color(t.blocked).font_medium().hover((s) => s.bg(t.blocked + "30")))
      .when(!accent, (el) => el.text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(onClick)
      .child(label);

    return v_flex()
      .id(msg.id)
      .w_full()
      .mb(10)
      .pr(18)
      .gap(4)
      .on_hover((over, cx) => {
        if (over) this.hoveredMsg = msg.id;
        else if (this.hoveredMsg === msg.id) this.hoveredMsg = null;
        cx.notify();
      })
      // Sender header row: icon + Name · Space + status pill + time
      .child(h_flex().gap(5).px(2).items_center()
        .child(div().flex_none().child(pic))
        .child(div().min_w(0).truncate().text_size(11.5).font_medium().text_color(t.foreground).child(msg.name))
        .when(Boolean(loc), (el) => el.child(div().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(`· ${loc}`)))
        .when(isBlocked, (el) => el.child(div().flex_none().px(4).h(14).rounded(3.5).bg(t.blocked + "20")
          .flex().items_center().text_size(9.5).font_medium().text_color(t.blocked)
          .child(isPermission ? "待审批" : "待确认")))
        .when(msg.replied, (el) => el.child(div().flex_none().text_size(10).text_color(t.dim).child("已回复")))
        .child(div().flex_1())
        .child(div().flex_none().text_size(10).text_color(t.dim).child(formatClock(msg.at))))
      // Speech bubble body
      .child(v_flex()
        .relative()
        .w_full()
        .pl(isBlocked ? 12 : 10)
        .pr(10)
        .py(8)
        .gap(6)
        .rounded(10)
        .border_1()
        .bg(bubbleBg)
        .border_color(bubbleBorder)
        .when(isBlocked, (el) => el.child(
          div().absolute().left(3).top(8).bottom(8).w(2.5).rounded_full().bg(t.blocked),
        ))
        .child(div().text_size(12.5).line_height("18px")
          .text_color(msg.loadingSummary ? t.dim : t.foreground)
          .child(msg.loadingSummary ? "正在总结状态…" : (msg.text || "状态已更新")))
        .when(screenOpen, (el) => el.child(v_flex()
          .w_full()
          .p(7)
          .gap(1)
          .rounded(6)
          .bg(t.background)
          .border_1()
          .border_color(t.border)
          .children(this.loadingScreens.has(msg.id)
            ? [div().text_size(10.5).text_color(t.dim).child("读取屏幕中…")]
            : (msg.screen || "(无屏幕输出)").split("\n").map((ln) => div()
              .w_full().min_w(0).truncate().text_size(10.5).line_height("15px").text_color(t.muted).child(ln || " ")))))
        .when(isPermission || hovered || screenOpen, (el) => el.child(h_flex().gap(4).items_center().pt(1)
          .when(isPermission && Boolean(paneId), (b) => b.child(actionLink(
            `msg-approve-${msg.id}`,
            "前往审批 ↗",
            () => run("pane.focus", { pane: paneId }),
            true,
          )))
          .when(isAlive, (b) => b.child(actionLink(
            `msg-reply-${msg.id}`,
            "回复",
            (_e, cx) => this.replyTo(msg, cx),
          )))
          .when(isAlive || Boolean(msg.screen), (b) => b.child(actionLink(
            `msg-screen-${msg.id}`,
            screenOpen ? "收起原屏" : "原屏",
            (_e, cx) => this.toggleScreen(msg, cx),
          )))
          .when(Boolean(paneId) && !isPermission, (b) => b.child(actionLink(
            `msg-focus-${msg.id}`,
            "窗口 ↗",
            () => run("pane.focus", { pane: paneId }),
          ))))));
  }

  render(t, cx) {
    const bare = props()?.bare === true;
    const dark = luminance(t?.background) < 0.2;
    const members = this.collectMembers();
    this.syncEvents(members, cx);

    const liveByAddr = new Map(members.map((m) => [m.addr, m]));
    const nameCounts = new Map();
    for (const m of members) nameCounts.set(m.name, (nameCounts.get(m.name) ?? 0) + 1);
    const dupNames = new Set([...nameCounts.entries()].filter(([, n]) => n > 1).map(([k]) => k));
    const workingMembers = members.filter((m) => m.status === "working");
    const mentionCands = this.mentionCandidates();
    if (this.mention && mentionCands.length > 0 && this.mention.index >= mentionCands.length) {
      this.mention.index = 0;
    }

    const content = this.input.content();
    const hasTokens = (content?.tokens?.length ?? 0) > 0;
    const rawVal = (content?.text ?? "").trim();
    const canSend = (hasTokens || rawVal.startsWith("@")) && rawVal.length > 0;

    if (this.pendingScrollBottom && this.messages.length > 0) {
      this.pendingScrollBottom = false;
      this.scroll.scroll_to_item(this.messages.length - 1);
    }

    return v_flex()
      .id("dispatch-chat")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .text_color(t.foreground)
      .text_size(12.5)
      .when(!bare, (el) => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      // 1. Minimal header matching Files / Changes (`32px` in bare mode)
      .child(h_flex()
        .h(bare ? 32 : 42)
        .flex_none()
        .px(14)
        .gap(8)
        .items_center()
        .when(bare, (el) => el.text_size(12.5))
        .when(!bare, (el) => el.border_b(1).border_color(t.border))
        .child((bare ? div().font_medium() : div().font_semibold()).child("中央调度"))
        .child(h_flex()
          .id("chat-members-toggle")
          .h(20)
          .px(6)
          .gap(3)
          .rounded(5)
          .items_center()
          .cursor_pointer()
          .text_size(11)
          .text_color(this.membersOpen ? t.foreground : t.dim)
          .when(this.membersOpen, (el) => el.bg(t.hover))
          .when(!this.membersOpen, (el) => el.hover((s) => s.bg(t.hover).text_color(t.muted)))
          .tooltip("展开群成员（点击任意成员直接 @它）")
          .on_click((_e, cx) => { this.membersOpen = !this.membersOpen; cx.notify(); })
          .child(`${members.length} 人`)
          .child(svg(C(`chevron-${this.membersOpen ? "down" : "right"}`)).size(10)))
        .child(div().flex_1())
        .when(this.messages.length > 0, (el) => el.child(div()
          .id("chat-clear")
          .px(6)
          .py(2)
          .rounded(5)
          .text_size(11)
          .text_color(t.dim)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("清空聊天记录")
          .on_click((_e, cx) => {
            this.messages = [];
            this.expandedScreens.clear();
            this.saveMessages();
            cx.notify();
          })
          .child("清空"))))
      // Optional expandable group member drawer
      .when(this.membersOpen, (el) => el.child(h_flex()
        .flex_none()
        .px(12)
        .pb(8)
        .pt(2)
        .gap(5)
        .flex_wrap()
        .border_b(1)
        .border_color(t.border)
        .children(members.length
          ? members.map((m) => this.memberChip(t, m, false, dupNames))
          : [div().text_size(11).text_color(t.dim).child("当前没有在线 Agent 或已钉选终端")])))
      // 2. Group chat timeline
      .child(v_flex()
        .id("chat-timeline")
        .flex_1()
        .min_h(0)
        .px(12)
        .pt(8)
        .pb(6)
        .overflow_y_scrollbar()
        .mode("hover")
        .track_scroll(this.scroll)
        .when(this.messages.length === 0, (el) => el.child(v_flex()
          .flex_1()
          .px(12)
          .py(28)
          .gap(8)
          .items_center()
          .justify_center()
          .child(svg(I("chat")).size(20).text_color(t.dim).opacity(0.55))
          .child(div().text_size(12.5).text_color(t.muted).child("群里暂时安静"))
          .child(div().text_size(11).text_color(t.dim).child("Agent 完工或求助时会自动发言，随时可 @点名派活"))
          .when(members.length > 0, (q) => q.child(h_flex().mt(6).gap(5).flex_wrap().justify_center()
            .children(members.slice(0, 4).map((m) => this.memberChip(t, m, true, dupNames)))))))
        .when(this.messages.length > 0, (el) => el.children(
          this.messages.map((msg) => this.renderMessage(t, msg, dark, liveByAddr)),
        )))
      // 3. Quiet "typing..." bar above composer (only while >= 1 agent is working)
      .when(workingMembers.length > 0, (el) => el.child(h_flex()
        .flex_none()
        .h(20)
        .px(14)
        .gap(5)
        .items_center()
        .child(svg(C("spinner")).size(10).flex_none().text_color(t.working).spin(900))
        .child(div().min_w(0).truncate().text_size(10.5).text_color(t.dim)
          .child(`${workingMembers.slice(0, 3).map((m) => m.name).join("、")}${workingMembers.length > 3 ? ` 等 ${workingMembers.length} 人` : ""} 正在处理…`))))
      // 4. Inline @ mention autocomplete popover (floats directly above composer)
      .when(Boolean(this.mention) && mentionCands.length > 0, (el) => el.child(v_flex()
        .id("chat-mention-menu")
        .flex_none()
        .mx(10)
        .mb(4)
        .p(4)
        .gap(1)
        .rounded(9)
        .bg(t.popover)
        .border_1()
        .border_color(t.border)
        .children(mentionCands.map((m, idx) => {
          const active = idx === this.mention.index;
          const pic = appIcon(m.program, 13, t) ?? svg(C("terminal")).size(12).flex_none().text_color(t.muted);
          const dotColor = m.status === "blocked" ? t.blocked : m.status === "done" ? t.done : m.status === "working" ? t.working : t.dim;
          const shortId = m.addr.includes("/") ? m.addr.split("/").pop() : m.addr;
          const candName = dupNames.has(m.name) ? `${m.name} (${shortId})` : m.name;
          return h_flex()
            .id(`chat-cand-${m.addr}`)
            .h(28)
            .px(8)
            .gap(7)
            .rounded(6)
            .flex_none()
            .items_center()
            .cursor_pointer()
            .when(active, (r) => r.bg(t.selected))
            .when(!active, (r) => r.hover((s) => s.bg(t.hover)))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => this.pickMention(m, cx))
            .child(pic)
            .child(div().min_w(0).truncate().text_size(12).font_medium().text_color(t.foreground).child(candName))
            .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(m.spaceName))
            .when(m.status === "working", (s) => s.child(svg(C("spinner")).size(10).flex_none().text_color(t.working).spin(900)))
            .when(m.status !== "working", (s) => s.child(div().size(5.5).rounded_full().flex_none().bg(dotColor).opacity(m.status === "idle" || !m.status ? 0.5 : 1)));
        }))))
      // 5. Traditional group chat composer
      .child(v_flex()
        .flex_none()
        .px(10)
        .pb(10)
        .pt(4)
        .gap(4)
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
          }
        })
        .when(Boolean(this.sendHint), (el) => el.child(div().px(4).text_size(10.5).text_color(t.blocked).child(this.sendHint)))
        .child(h_flex()
          .w_full()
          .px(8)
          .py(6)
          .gap(6)
          .rounded(10)
          .border_1()
          .bg(dark ? t.surface : t.background)
          .border_color(this.inputFocused ? t.accent : t.input)
          .items_end()
          .child(Textarea.new(this.input)
            .flex_1()
            .min_w(0)
            .text_size(12.5)
            .text_color(t.foreground)
            .token((ctx) => h_flex()
              .px(5)
              .py(1)
              .rounded(5)
              .bg(t.accent + "22")
              .text_color(t.accent)
              .text_size(11.5)
              .font_medium()
              .child(ctx.token.label ?? ctx.token.text)))
          .child(div()
            .id("chat-send-btn")
            .flex_none()
            .h(24)
            .px(9)
            .rounded(6)
            .flex()
            .items_center()
            .justify_center()
            .text_size(11.5)
            .font_medium()
            .cursor_pointer()
            .when(canSend, (b) => b.bg(t.solid).text_color(t.solid_foreground).hover((s) => s.opacity(0.88)))
            .when(!canSend, (b) => b.bg(t.hover).text_color(t.dim))
            .tooltip("发送 (Enter)")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => this.send(cx))
            .child("发送"))));
  }
}
