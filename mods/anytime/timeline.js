// Anytime — Single-Session Heartbeat Timeline & Brief Panel.
// Complements horizontal `Chat` (Central Dispatch across 20+ agents) with vertical
// single-session temporal awareness:
// - 3-line Session Brief Card (Goal / Now / Next + zero-cost URL/PR/Commit chips)
// - Compressed Heartbeat Timeline (colored active/blocked rail segments + wavy idle breaks)
// - Multi-agent native transcript engine (Antigravity, Pi, Claude Code) + cross-machine remote exec

import { div, svg } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import {
  agents, appHome, checking, exec, focused, hc, layout, panes,
  readTextFile, settings, spaces, terminals, window,
} from "herdr";
import { appIcon, clean } from "./agents.js";
import { findNode } from "./sidebar.js";

const MOD = "anytime";
const I = (name) => `mods/${MOD}/icons/${name}.svg`;
const C = (name) => `mods/workspace-chrome/${name}.svg`;

const IDLE_BREAK_SEC = 300; // Collapse idle gaps >= 5 minutes into wavy break
const REFRESH_TTL_MS = 12000;

let cachedPySource = null;

function sq(s) {
  return `'${String(s ?? "").replace(/'/g, "'\\''")}'`;
}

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

function sourceBadge(src) {
  if (src === "antigravity") return "agy";
  if (src === "claude") return "claude";
  if (src === "pi") return "pi";
  if (src === "codex") return "codex";
  return "term";
}

function extractScreenEntities(rawText) {
  if (!rawText) return [];
  const seen = new Set();
  const out = [];
  const urlRe = /(?:https?:\/\/[^\s<>'"`)\]}]+|\blocalhost:\d{2,5}(?:\/[^\s<>'"`)\]}]*)?)/g;
  const prRe = /\b(?:PR|pull|merge|merged|issue|closes?|fixes?)\s*#(\d{1,6})\b/gi;
  let m;
  while ((m = urlRe.exec(rawText)) !== null && out.length < 6) {
    const u = m[0].replace(/[.,;:!?`"')\]}>]+$/, "");
    if (u.length < 8 || u.includes("file://") || seen.has(`u:${u}`)) continue;
    seen.add(`u:${u}`);
    const lbl = u.replace(/^https?:\/\//, "");
    out.push({ kind: "url", label: lbl.length > 34 ? `${lbl.slice(0, 33)}…` : lbl, value: u.startsWith("http") ? u : `http://${u}` });
  }
  while ((m = prRe.exec(rawText)) !== null && out.length < 6) {
    const k = `pr:${m[1]}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ kind: "pr", label: `#${m[1]}`, value: `#${m[1]}` });
  }
  return out;
}

export class TimelinePanel {
  constructor(cx, persist = true) {
    this.persist = persist;
    this.closed = false;
    this.scroll = ScrollHandle.new();
    this.cache = new Map(); // targetKey -> { data, at, error }
    this.inFlight = new Set();
    this.lastTargetKey = null;
    this.briefCollapsed = false;
    this.expandedTools = new Set(); // turnId
    this.expandedText = new Set(); // turnId
    this.copiedKey = null;
    this.copiedGen = 0;

    if (checking() || !persist) return;
    cx.timer.every(1200, (cx) => {
      if (this.closed || !window()?.visible) return;
      if (!this.isVisible()) return;
      this.syncActive(cx, false);
    });
  }

  close() {
    this.closed = true;
  }

  isVisible() {
    const root = layout();
    const panel = findNode(root, "panel");
    const body = findNode(root, "panel-body");
    return Boolean(panel && !panel.hidden && body?.active === "timeline");
  }

  resolveFocusTarget() {
    const foc = focused();
    const allPanes = panes();
    const allTerms = terminals();
    const allSpaces = spaces();
    const allAgents = agents();

    let pane = allPanes.find((p) => p.pane === foc?.pane)
      ?? allPanes.find((p) => p.focused)
      ?? null;
    if (!pane && foc?.tab) {
      pane = allPanes.find((p) => p.tab === foc.tab) ?? null;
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
    const address = pane?.terminal ?? null;
    const term = address ? (allTerms.find((x) => x.address === address) ?? null) : null;
    const agent = address ? (allAgents.find((x) => x.address === address) ?? null) : null;

    const machine = space?.machine ?? term?.machine ?? null;
    const cwd = pane?.cwd || term?.cwd || space?.folder || "";
    const program = pane?.program ?? term?.program ?? agent?.program ?? null;
    const programName = program?.name || program?.key || "";
    const rawTitle = clean(pane?.title || term?.title || agent?.title || "");
    const tabName = tab?.name || "";
    const displayTitle = tabName || rawTitle || programName || (address ? `Terminal ${address}` : "当前会话");
    const status = agent?.status || term?.status?.state || "idle";
    const statusMsg = agent?.message || term?.status?.msg || "";
    const key = `${machine ?? "local"}::${address ?? pane?.pane ?? "none"}::${cwd}::${tabName}`;

    return {
      key,
      machine,
      address,
      cwd,
      program,
      programName,
      rawTitle,
      tabName,
      displayTitle,
      status,
      statusMsg,
      createdMs: term?.created_ms ?? 0,
    };
  }

  getScriptSource() {
    if (cachedPySource !== null) return cachedPySource;
    try {
      cachedPySource = readTextFile(`${appHome()}/mods/${MOD}/transcript.py`) ?? "";
    } catch {
      cachedPySource = "";
    }
    return cachedPySource;
  }

  syncActive(cx, force = false, fromRender = false) {
    const target = this.resolveFocusTarget();
    if (!target.address && !target.cwd) return;
    const prev = this.cache.get(target.key);
    const now = Date.now();
    const switched = target.key !== this.lastTargetKey;
    this.lastTargetKey = target.key;

    if (switched && !fromRender) cx.notify();
    if (this.inFlight.has(target.key)) return;
    if (!force && prev && (now - prev.at) < REFRESH_TTL_MS) return;

    this.inFlight.add(target.key);
    if (!fromRender) cx.notify();

    cx.spawn(async (cx) => {
      try {
        const data = await this.fetchTranscript(target);
        if (this.closed) return;
        this.cache.set(target.key, { data, at: Date.now(), error: null });
      } catch (err) {
        if (this.closed) return;
        const existing = this.cache.get(target.key);
        this.cache.set(target.key, {
          data: existing?.data ?? null,
          at: Date.now(),
          error: String(err?.message ?? err ?? "读取失败").slice(0, 120),
        });
      } finally {
        this.inFlight.delete(target.key);
        if (!this.closed) cx.notify();
      }
    });
  }

  async fetchTranscript(target) {
    const scriptPath = `${appHome()}/mods/${MOD}/transcript.py`;
    const cliArgs = [
      "--cwd", target.cwd || "",
      "--program", target.programName || "",
      "--title", target.rawTitle || "",
      "--tab-name", target.tabName || "",
      "--status", target.status || "idle",
      "--status-msg", target.statusMsg || "",
      "--max-turns", "24",
    ];

    let res = null;
    if (!target.machine) {
      res = await exec("python3", [scriptPath, ...cliArgs], { timeout: 8000 });
    } else {
      const pySrc = this.getScriptSource();
      if (pySrc) {
        const argStr = cliArgs.map(sq).join(" ");
        const sh = `PATH="$PATH:/opt/homebrew/bin:/usr/local/bin" python3 -c ${sq(pySrc)} ${argStr}`;
        res = await exec("/bin/sh", ["-c", sh], { on: target.machine, timeout: 10000 });
      }
    }

    let parsed = null;
    if (res && res.code === 0 && (res.stdout || "").trim()) {
      try {
        parsed = JSON.parse(res.stdout.trim());
      } catch {}
    }

    if (parsed && parsed.ok && (parsed.source !== "screen" || (parsed.turns?.length ?? 0) > 0)) {
      return parsed;
    }

    // Graceful fallback: read live terminal screen via hc & extract links/PRs
    let screenText = "";
    if (target.address) {
      try {
        const r = await hc(["read", target.address, "--lines", "120"]);
        if (r.code === 0) screenText = r.stdout || "";
      } catch {}
    }
    const cleanLines = screenText
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      .replace(/\r/g, "")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length >= 3 && !/^[─━═\-_=·•\s]{4,}$/.test(l));
    const tailLine = cleanLines[cleanLines.length - 1] || target.statusMsg || "终端运行中";
    const entities = extractScreenEntities(screenText);
    return {
      ok: true,
      source: "screen",
      sessionId: "",
      sessionTitle: target.displayTitle,
      model: "",
      startedAt: target.createdMs || Date.now(),
      updatedAt: Date.now(),
      brief: {
        goal: target.displayTitle,
        now: tailLine.length > 130 ? `${tailLine.slice(0, 129)}…` : tailLine,
        next: target.status === "blocked"
          ? (target.statusMsg || "等待你的确认或输入")
          : target.status === "working"
            ? "终端正在输出中…"
            : "当前窗口为普通终端或暂未产生结构化对话记录",
        urgent: target.status === "blocked",
      },
      turns: [],
      entities,
    };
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

  renderHeader(t, target, entry, loading, monoFont, fgHex, cx) {
    const src = entry?.data?.source;
    const srcTag = src ? sourceBadge(src) : null;
    return h_flex()
      .flex_none()
      .h(40)
      .px(12)
      .gap(7)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .when(Boolean(target.program), (el) => el.child(appIcon(target.program, 14, t)))
      .when(!target.program, (el) => el.child(svg(I("timeline")).size(14).flex_none().text_color(t.muted)))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(target.displayTitle))
      .when(Boolean(target.machine), (el) => el.child(div()
        .flex_none()
        .px(5.5)
        .h(17)
        .rounded(4.5)
        .flex()
        .items_center()
        .bg(fgHex + "0C")
        .font_family(monoFont)
        .text_size(10)
        .text_color(t.muted)
        .child(target.machine)))
      .when(Boolean(srcTag), (el) => el.child(div()
        .flex_none()
        .font_family(monoFont)
        .text_size(10)
        .text_color(t.dim)
        .child(srcTag)))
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
        .tooltip("刷新当前会话时间轴")
        .on_click((_e, cx) => this.syncActive(cx, true))
        .child(svg(I("refresh")).size(12.5).when(loading, (s) => s.spin(900))));
  }

  renderBriefCard(t, target, data, monoFont, fgHex, cx) {
    const brief = data?.brief;
    if (!brief) return null;
    const entities = Array.isArray(data?.entities) ? data.entities : [];
    const accentHex = hex6(t.accent, "#6b9eff");
    const doneHex = hex6(t.done, "#7ac29c");
    const workHex = hex6(t.working, "#e5b567");
    const blockedHex = hex6(t.blocked, "#e07396");
    const isWorking = target.status === "working";
    const nowTone = isWorking ? t.working : t.done;
    const nowHex = isWorking ? workHex : doneHex;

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
      .mt(10)
      .mb(4)
      .px(11)
      .py(10)
      .gap(7)
      .rounded(10)
      .bg(t.raised)
      .border_1()
      .border_color(t.border)
      // Goal row (clickable to fold/unfold card body)
      .child(h_flex()
        .id("tl-brief-toggle")
        .gap(8)
        .items_start()
        .cursor_pointer()
        .on_click((_e, cx) => {
          this.briefCollapsed = !this.briefCollapsed;
          cx.notify();
        })
        .child(iconChip(accentHex, t.accent, I("target")))
        .child(div()
          .flex_1()
          .min_w(0)
          .text_size(12.5)
          .line_height("17px")
          .font_semibold()
          .text_color(t.foreground)
          .child(brief.goal || target.displayTitle))
        .child(svg(C(this.briefCollapsed ? "chevron-right" : "chevron-down"))
          .size(11)
          .flex_none()
          .mt(3)
          .text_color(t.dim)))
      .when(!this.briefCollapsed, (card) => card
        // Now row
        .child(h_flex().gap(8).items_start()
          .child(iconChip(nowHex, nowTone, isWorking ? I("refresh") : I("check"), isWorking))
          .child(div()
            .flex_1()
            .min_w(0)
            .text_size(11.5)
            .line_height("16.5px")
            .text_color(t.muted)
            .child(brief.now || "会话进行中")))
        // Next / Blocked row
        .child(h_flex().gap(8).items_start()
          .child(iconChip(brief.urgent ? blockedHex : fgHex, brief.urgent ? t.blocked : t.muted, I("arrow-up-right")))
          .child(div()
            .flex_1()
            .min_w(0)
            .text_size(11.5)
            .line_height("16.5px")
            .when(brief.urgent, (d) => d.font_medium())
            .text_color(brief.urgent ? t.blocked : t.foreground)
            .child(brief.next || "可继续下达指令")))
        // Entities row (URLs / PRs / Commits)
        .when(entities.length > 0, (c) => c
          .child(div().w_full().h(1).bg(t.border).opacity(0.55).my(1))
          .child(h_flex().flex_wrap().gap(5).items_center()
            .children(entities.map((ent, idx) => {
              const ck = `ent-${idx}-${ent.value}`;
              const copied = this.copiedKey === ck;
              const isPr = ent.kind === "pr";
              const isCommit = ent.kind === "commit";
              const chipTone = copied ? t.done : isPr ? t.done : isCommit ? t.accent : t.muted;
              const chipBg = copied
                ? doneHex + "20"
                : isPr
                  ? doneHex + "18"
                  : isCommit
                    ? accentHex + "16"
                    : fgHex + "0B";
              return h_flex()
                .id(ck)
                .h(20)
                .px(6.5)
                .gap(4)
                .rounded(5.5)
                .items_center()
                .cursor_pointer()
                .bg(chipBg)
                .hover((s) => s.opacity(0.85))
                .tooltip(`点击复制：${ent.value}`)
                .on_click((_e, cx) => this.copyValue(ck, ent.value, cx))
                .when(ent.kind === "url", (e) => e.child(svg(I("link")).size(9.5).flex_none().text_color(chipTone)))
                .child(div()
                  .max_w(190)
                  .truncate()
                  .font_family(monoFont)
                  .text_size(10.5)
                  .text_color(chipTone)
                  .child(copied ? "已复制 ✓" : ent.label));
            })))));
  }

  renderTimelineRows(t, target, data, monoFont, fgHex, cx) {
    const turns = Array.isArray(data?.turns) ? data.turns : [];
    const nowMs = Date.now();
    const statusDotColor = target.status === "blocked"
      ? t.blocked
      : target.status === "working"
        ? t.working
        : target.status === "done"
          ? t.done
          : t.accent;
    const statusHex = hex6(statusDotColor, "#6b9eff");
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
          .child(div().flex_1().text_size(11.5).text_color(t.dim).child("暂无结构化对话节点，切到 Claude / Pi / Antigravity 会话将自动呈现完整时间轴")),
      );
      return rows;
    }

    // Reverse chronological: newest turn right below "Now"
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

      const barH = Math.round(Math.min(26, Math.max(10, 10 + (gapSec / 180) * 16)));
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

      // Determine connector color above this node (between prevTs and this turn)
      let segKind = "idle";
      if (i === 0) {
        if (target.status === "blocked" || turn.kind === "asked") segKind = "blocked";
        else if (target.status === "working") segKind = "working";
      } else {
        const newerTurn = desc[i - 1];
        if (turn.kind === "asked") segKind = "blocked";
        else if (newerTurn.role === "agent" && (newerTurn.durationSec >= 5 || newerTurn.toolsCount > 0)) segKind = "working";
      }

      pushConnector(gapSec, segKind);

      // Day label divider when calendar day changes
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
      const hasTools = (turn.toolsCount ?? 0) > 0;
      const canExpandText = Boolean(turn.fullText && turn.fullText.length > (turn.text?.length ?? 0) + 12);

      const dotEl = isUser
        ? div().size(7.5).rounded_full().border(1.75).border_color(t.foreground).bg(t.background)
        : isAsked
          ? div().size(7.5).rounded_full().bg(t.blocked)
          : div().size(7).rounded_full().bg(t.accent);

      const roleLabel = isUser ? "You" : isAsked ? "Asked" : "Agent";
      const roleColor = isUser ? t.foreground : isAsked ? t.blocked : t.muted;
      const bodyText = textOpen ? (turn.fullText || turn.text) : turn.text;

      rows.push(
        h_flex()
          .id(`tl-row-${turn.id}`)
          .flex_none()
          .items_stretch()
          .gap(8)
          // Col 1: HH:MM timestamp
          .child(div()
            .w(44)
            .flex_none()
            .pt(2)
            .text_right()
            .font_family(monoFont)
            .text_size(10)
            .text_color(t.dim)
            .child(fmtClock(turn.ts || anchorTs)))
          // Col 2: Rail + node dot
          .child(v_flex()
            .w(18)
            .flex_none()
            .items_center()
            .child(div().w(1.5).h(5).bg(t.border).opacity(0.6))
            .child(dotEl)
            .when(i < desc.length - 1, (c) => c.child(div().w(1.5).flex_1().min_h(8).bg(t.border).opacity(0.6))))
          // Col 3: Turn content
          .child(v_flex()
            .flex_1()
            .min_w(0)
            .pb(6)
            .gap(2.5)
            // Turn header row: role + duration + optional `+N` tools pill
            .child(h_flex().items_center().gap(6)
              .child(div()
                .text_size(11.5)
                .when(isUser || isAsked, (d) => d.font_semibold())
                .when(!isUser && !isAsked, (d) => d.font_medium())
                .text_color(roleColor)
                .child(roleLabel))
              .when((turn.durationSec ?? 0) >= 8, (e) => e.child(div()
                .font_family(monoFont)
                .text_size(10)
                .text_color(t.dim)
                .child(fmtDuration(turn.durationSec))))
              .child(div().flex_1())
              .when(hasTools, (e) => e.child(h_flex()
                .id(`tl-tools-btn-${turn.id}`)
                .h(16)
                .px(5.5)
                .rounded_full()
                .items_center()
                .cursor_pointer()
                .bg(toolsOpen ? t.selected : fgHex + "0C")
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .font_family(monoFont)
                .text_size(10)
                .text_color(toolsOpen ? t.foreground : t.muted)
                .tooltip(toolsOpen ? "收起工具步骤" : `展开 ${turn.toolsCount} 项工具操作`)
                .on_mouse_down("left", (_ev, cx) => cx.stop_propagation())
                .on_click((_ev, cx) => {
                  cx.stop_propagation();
                  if (this.expandedTools.has(turn.id)) this.expandedTools.delete(turn.id);
                  else this.expandedTools.add(turn.id);
                  cx.notify();
                })
                .child(toolsOpen ? `−${turn.toolsCount}` : `+${turn.toolsCount}`))))
            // Turn message body (click to toggle full multiline text when truncated)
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
            // Expanded tool calls sub-list
            .when(toolsOpen && Array.isArray(turn.tools) && turn.tools.length > 0, (col) => col.child(
              v_flex()
                .mt(3)
                .pl(8)
                .py(3)
                .gap(3)
                .border_l(1.5)
                .border_color(t.border)
                .children(turn.tools.map((tl, tidx) => h_flex()
                  .id(`tl-tool-${turn.id}-${tidx}`)
                  .gap(6)
                  .items_center()
                  .child(div().flex_none().font_family(monoFont).text_size(10.5).text_color(t.muted).child(tl.name || "tool"))
                  .when(Boolean(tl.summary), (s) => s.child(div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .font_family(monoFont)
                    .text_size(10)
                    .text_color(t.dim)
                    .child(tl.summary))))),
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
      if (target.key !== this.lastTargetKey || !prev) {
        this.syncActive(cx, false, true);
      }
    }

    const entry = this.cache.get(target.key) ?? null;
    const loading = this.inFlight.has(target.key);
    const data = entry?.data ?? null;

    return v_flex()
      .id("anytime-timeline")
      .size_full()
      .min_h(0)
      .bg(t.background)
      .child(this.renderHeader(t, target, entry, loading, monoFont, fgHex, cx))
      .when(Boolean(data), (el) => el.child(this.renderBriefCard(t, target, data, monoFont, fgHex, cx)))
      .when(!data && loading, (el) => el.child(
        h_flex().flex_1().items_center().justify_center().gap(8).text_size(12).text_color(t.dim)
          .child(svg(C("spinner")).size(13).text_color(t.accent).spin(900))
          .child("正在读取会话时间轴…"),
      ))
      .when(!data && !loading, (el) => el.child(
        v_flex().flex_1().items_center().justify_center().px(20).gap(6)
          .child(svg(I("timeline")).size(20).text_color(t.dim).opacity(0.6))
          .child(div().text_size(12).text_color(t.dim).child(entry?.error || "聚焦任意终端即可查看会话简报与时间轴")),
      ))
      .when(Boolean(data), (el) => el.child(
        v_flex()
          .id("tl-scroll")
          .flex_1()
          .min_h(0)
          .px(12)
          .pb(18)
          .overflow_y_scrollbar()
          .mode("hover")
          .track_scroll(this.scroll)
          .children(this.renderTimelineRows(t, target, data, monoFont, fgHex, cx)),
      ));
  }
}
