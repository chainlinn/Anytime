// Anytime — Minimal Read-Only Plane Sync Panel.
//
// Mental model:
// - Pure read-only mirror of your Plane work items — zero forms, zero buttons, zero write actions.
// - Automatically groups into calm daily focus sections: 进行中 -> 待处理 -> 今日已完成.
// - Reads local credentials strictly inside `plane.py` (`~/.config/herdr-app/plane.json` or env),
//   so API keys never touch JS memory, shared state, or localStorage.

import { div, svg } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle } from "gpui-base";
import { appHome, checking, exec, settings, shared, setShared, window } from "herdr";

const MOD = "anytime";
const I = (name) => `mods/${MOD}/icons/${name}.svg`;

const SYNC_INTERVAL_MS = 90_000;
const UNCONFIGURED_POLL_MS = 6_000;
const MIN_SYNC_GAP_MS = 4_000;

let bgInFlight = false;
let lastSyncAttemptAt = 0;

function hex6(color, fallback = "#ffffff") {
  return typeof color === "string" && /^#[0-9a-f]{6}/i.test(color) ? color.slice(0, 7) : fallback;
}

function luminance(hex) {
  if (typeof hex !== "string" || !/^#[0-9a-f]{6}/i.test(hex)) return 0.1;
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function fmtAgo(ms) {
  if (!ms || !Number.isFinite(ms)) return "";
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 30) return "刚刚";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m 前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h 前`;
  return `${Math.floor(hr / 24)}d 前`;
}

function parseDay(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s ?? ""));
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

export function formatDueCue(targetDate, todayStr) {
  if (!targetDate) return null;
  const td = parseDay(targetDate);
  const now = parseDay(todayStr);
  if (!td || !now) return { label: targetDate.slice(5), tone: "dim" };
  const diff = Math.round((td.getTime() - now.getTime()) / 86400000);
  if (diff < 0) return { label: `逾期 ${Math.abs(diff)}天`, tone: "blocked" };
  if (diff === 0) return { label: "今天到期", tone: "working" };
  if (diff === 1) return { label: "明天", tone: "working" };
  return { label: targetDate.slice(5), tone: "dim" };
}

export function formatPriorityCue(priority) {
  if (priority === "urgent") return { label: "紧急", tone: "blocked" };
  if (priority === "high") return { label: "高", tone: "working" };
  return null;
}

export function readPlaneSnapshot() {
  const snap = shared("plane.snapshot");
  return snap && typeof snap === "object" ? snap : null;
}

export function readPlaneBadgeCount() {
  const snap = readPlaneSnapshot();
  if (!snap || snap.status !== "ok") return 0;
  return Number(snap.counts?.active ?? 0);
}

export async function runPlaneSync(force = false) {
  if (checking()) return null;
  const now = Date.now();
  if (bgInFlight) return readPlaneSnapshot();
  if (!force && now - lastSyncAttemptAt < MIN_SYNC_GAP_MS) return readPlaneSnapshot();

  bgInFlight = true;
  lastSyncAttemptAt = now;
  setShared("plane.syncing", true);
  try {
    const script = `${appHome()}/mods/${MOD}/plane.py`;
    const res = await exec("python3", [script], { timeout: 22_000 });
    const raw = (res.stdout || "").trim();
    let parsed = null;
    if (raw) {
      try { parsed = JSON.parse(raw); } catch {}
    }
    if (!parsed || typeof parsed !== "object") {
      const prev = readPlaneSnapshot();
      const errMsg = (res.stderr || "").trim().split("\n")[0] || "Plane 同步返回异常";
      const next = prev?.status === "ok"
        ? { ...prev, lastError: errMsg }
        : { status: "error", error: errMsg };
      setShared("plane.snapshot", next);
      return next;
    }
    if (parsed.status === "error") {
      const prev = readPlaneSnapshot();
      // Preserve last good read-only list on transient network errors, surfacing subtle inline notice
      const next = prev?.status === "ok"
        ? { ...prev, lastError: parsed.error || "同步失败" }
        : parsed;
      setShared("plane.snapshot", next);
      return next;
    }
    setShared("plane.snapshot", { ...parsed, lastError: "" });
    return parsed;
  } catch (e) {
    const prev = readPlaneSnapshot();
    const errMsg = String(e?.message ?? e ?? "Plane 同步失败");
    const next = prev?.status === "ok"
      ? { ...prev, lastError: errMsg }
      : { status: "error", error: errMsg };
    setShared("plane.snapshot", next);
    return next;
  } finally {
    bgInFlight = false;
    setShared("plane.syncing", false);
  }
}

export class PlanePanel {
  constructor(cx, persist = true) {
    this.persist = persist && !checking();
    this.closed = false;
    this.scroll = ScrollHandle.new();
    this.panelWidth = 368;
    this.lastPollAt = 0;

    if (checking()) return;

    // Immediate fresh read on mount
    cx.timer.after(40, (cx) => {
      if (this.closed) return;
      cx.spawn(async (cx) => {
        await runPlaneSync(true);
        if (!this.closed) cx.notify();
      });
    });

    // Quiet background auto-refresh (fast auto-detect while unconfigured, calm 90s interval once synced)
    cx.timer.every(5000, (cx) => {
      if (this.closed || !window()?.visible) return;
      const snap = readPlaneSnapshot();
      const syncing = Boolean(shared("plane.syncing"));
      if (syncing) return;
      const now = Date.now();
      const interval = !snap || snap.status === "unconfigured" ? UNCONFIGURED_POLL_MS : SYNC_INTERVAL_MS;
      const refAt = snap?.syncedAt || this.lastPollAt;
      if (now - refAt >= interval) {
        this.lastPollAt = now;
        cx.spawn(async (cx) => {
          await runPlaneSync(false);
          if (!this.closed) cx.notify();
        });
      } else if (snap?.status === "ok") {
        // Keep relative timestamp ("刚刚" -> "1m 前") gently fresh
        cx.notify();
      }
    });
  }

  close() {
    this.closed = true;
  }

  renderHeader(t, snap, syncing, monoFont, fgHex, accentHex, doneHex) {
    const ok = snap?.status === "ok";
    const startedN = Number(snap?.counts?.started ?? 0);
    const unstartedN = Number(snap?.counts?.unstarted ?? 0);
    const doneN = Number(snap?.counts?.doneToday ?? 0);
    const activeN = startedN + unstartedN;
    const totalToday = activeN + doneN;
    const allClear = ok && activeN === 0 && doneN > 0;
    const pct = ok && totalToday > 0 ? Math.min(1, doneN / totalToday) : 0;
    const fillW = Math.round(Math.max(0, this.panelWidth) * pct);

    const summaryPill = !ok
      ? ""
      : allClear
        ? "今日已清"
        : startedN > 0 && unstartedN > 0
          ? `${startedN} 进行 · ${unstartedN} 待办`
          : startedN > 0
            ? `${startedN} 进行`
            : unstartedN > 0
              ? `${unstartedN} 待办`
              : "";

    const subtitle = ok
      ? [
          snap.workspace,
          snap.assigneeMode === "all" ? "全部成员" : (snap.me || "指派给我"),
        ].filter(Boolean).join(" · ")
      : "只读项目视图";

    const syncMeta = syncing
      ? "同步中…"
      : (ok && snap.syncedAt ? fmtAgo(snap.syncedAt) : "");

    return v_flex()
      .flex_none()
      .bg(t.background)
      .child(h_flex()
        .px(14)
        .pt(12)
        .pb(10)
        .gap(8)
        .items_center()
        .justify_between()
        .child(v_flex().min_w(0).gap(1.5)
          .child(h_flex().gap(7).items_center()
            .child(div()
              .text_size(14.5)
              .font_semibold()
              .text_color(t.foreground)
              .child("Plane"))
            .when(Boolean(summaryPill), (el) => el.child(h_flex()
              .h(18)
              .px(6.5)
              .rounded_full()
              .items_center()
              .gap(3.5)
              .bg(allClear ? doneHex + "20" : fgHex + "0E")
              .when(allClear, (b) => b.child(svg(I("check")).size(9.5).text_color(t.done)))
              .child(div()
                .font_family(monoFont)
                .text_size(10)
                .font_medium()
                .text_color(allClear ? t.done : t.muted)
                .child(summaryPill)))))
          .child(div()
            .min_w(0)
            .truncate()
            .text_size(11)
            .text_color(t.dim)
            .child(subtitle)))
        .when(Boolean(syncMeta), (el) => el.child(h_flex()
          .flex_none()
          .gap(4.5)
          .items_center()
          .when(syncing, (s) => s.child(svg(I("refresh")).size(10.5).text_color(t.accent).spin(900)))
          .child(div()
            .font_family(monoFont)
            .text_size(10)
            .text_color(syncing ? t.accent : t.dim)
            .child(syncMeta)))))
      .child(h_flex()
        .w_full()
        .h(fillW > 0 ? 1.5 : 1)
        .bg(t.border)
        .when(fillW > 0, (bar) => bar.child(
          div().h_full().w(fillW).bg(allClear ? t.done : accentHex + "AA"),
        )));
  }

  renderWorkItem(item, kind, todayStr, t, monoFont, fgHex) {
    const isStarted = kind === "started";
    const isDone = kind === "done";
    const isBacklog = kind === "backlog";
    const stateHex = hex6(item.stateColor, isStarted ? hex6(t.working, "#e5b567") : (isDone ? hex6(t.done, "#7ac29c") : hex6(t.dim, "#888888")));
    const due = !isDone ? formatDueCue(item.targetDate, todayStr) : null;
    const prio = !isDone ? formatPriorityCue(item.priority) : null;

    const toneColor = (tone) => (tone === "blocked" ? t.blocked : tone === "working" ? t.working : t.dim);
    const toneBg = (tone) => (tone === "blocked" ? hex6(t.blocked, "#e07396") + "1E" : hex6(t.working, "#e5b567") + "1E");

    const marker = isDone
      ? h_flex()
          .size(15)
          .mt(1.5)
          .flex_none()
          .rounded_full()
          .bg(hex6(t.done, "#7ac29c") + "24")
          .items_center()
          .justify_center()
          .child(svg(I("check")).size(9).text_color(t.done))
      : isStarted
        ? h_flex()
            .size(15)
            .mt(1.5)
            .flex_none()
            .rounded_full()
            .bg(stateHex + "22")
            .items_center()
            .justify_center()
            .child(div().size(6.5).rounded_full().bg(stateHex))
        : h_flex()
            .size(15)
            .mt(1.5)
            .flex_none()
            .rounded_full()
            .border_1()
            .border_color(isBacklog ? fgHex + "24" : stateHex + "99")
            .items_center()
            .justify_center()
            .when(!isBacklog, (m) => m.child(div().size(4).rounded_full().bg(stateHex).opacity(0.45)));

    const metaParts = [];
    if (item.key) {
      metaParts.push(div()
        .flex_none()
        .font_family(monoFont)
        .text_size(10)
        .text_color(t.dim)
        .child(item.key));
    }
    if (item.stateName && !isDone) {
      metaParts.push(div()
        .min_w(0)
        .truncate()
        .text_size(10.5)
        .text_color(t.dim)
        .child(item.stateName));
    }

    return h_flex()
      .id(`plane-item-${item.id}`)
      .w_full()
      .px(9)
      .py(7)
      .gap(9)
      .rounded(8)
      .items_start()
      .when(isStarted, (el) => el.bg(fgHex + "06"))
      .child(marker)
      .child(v_flex()
        .flex_1()
        .min_w(0)
        .gap(3)
        .child(div()
          .w_full()
          .text_size(12.5)
          .line_height("18px")
          .when(isStarted, (d) => d.font_medium())
          .text_color(isDone || isBacklog ? t.dim : t.foreground)
          .when(isDone, (d) => d.opacity(0.68))
          .child(item.title))
        .when(metaParts.length > 0 || Boolean(prio) || Boolean(due), (col) => col.child(h_flex()
          .gap(5.5)
          .items_center()
          .children(metaParts.flatMap((part, idx) => (idx === 0
            ? [part]
            : [div().flex_none().text_size(10).text_color(t.dim).opacity(0.45).child("·"), part])))
          .when(Boolean(prio), (row) => row.child(div()
            .flex_none()
            .px(4.5)
            .h(14.5)
            .rounded(3.5)
            .flex()
            .items_center()
            .bg(toneBg(prio.tone))
            .text_size(9.5)
            .font_medium()
            .text_color(toneColor(prio.tone))
            .child(prio.label)))
          .when(Boolean(due), (row) => row.child(div()
            .flex_none()
            .font_family(monoFont)
            .text_size(10)
            .when(due.tone !== "dim", (d) => d.font_medium())
            .text_color(toneColor(due.tone))
            .child(due.label))))));
  }

  renderSection(id, title, count, dotColor, items, kind, todayStr, t, monoFont, fgHex, dimmed = false) {
    if (!items.length) return null;
    return v_flex()
      .id(`plane-sec-${id}`)
      .flex_none()
      .gap(2)
      .child(h_flex()
        .px(9)
        .pt(6)
        .pb(3)
        .gap(6)
        .items_center()
        .child(div().size(5.5).rounded_full().flex_none().bg(dotColor).opacity(dimmed ? 0.55 : 0.9))
        .child(div()
          .text_size(11)
          .font_medium()
          .text_color(dimmed ? t.dim : t.muted)
          .child(title))
        .child(div()
          .font_family(monoFont)
          .text_size(10)
          .text_color(t.dim)
          .opacity(0.8)
          .child(String(count))))
      .children(items.map((item) => this.renderWorkItem(item, kind, todayStr, t, monoFont, fgHex)));
  }

  renderUnconfigured(t, snap, dark, monoFont) {
    const sample = [
      "{",
      '  "baseUrl": "https://api.plane.so",',
      '  "workspace": "your-workspace",',
      '  "apiKey": "plane_api_..."',
      "}",
    ].join("\n");
    return v_flex()
      .flex_1()
      .min_h(0)
      .px(16)
      .py(24)
      .gap(12)
      .justify_center()
      .child(h_flex().gap(8).items_center()
        .child(svg(I("plane")).size(16).text_color(t.accent))
        .child(div().text_size(13).font_semibold().text_color(t.foreground).child("连接 Plane 工作区")))
      .child(div()
        .text_size(11.5)
        .line_height("18px")
        .text_color(t.muted)
        .child("本面板为纯只读实时视图。将配置写入下方文件后，会自动开始同步，无需重启："))
      .child(v_flex()
        .px(11)
        .py(9)
        .gap(6)
        .rounded(9)
        .bg(dark ? t.raised : t.chrome)
        .border_1()
        .border_color(t.border)
        .child(div()
          .font_family(monoFont)
          .text_size(10.5)
          .text_color(t.accent)
          .child("~/.config/herdr-app/plane.json"))
        .child(div()
          .font_family(monoFont)
          .text_size(11)
          .line_height("17px")
          .text_color(t.foreground)
          .child(sample)))
      .child(div()
        .text_size(10.5)
        .line_height("16px")
        .text_color(t.dim)
        .child("支持自部署 Plane 地址；可选字段 projects（如 [\"PROJ\"]）、assignee（\"me\" 或 \"all\"）、includeBacklog（true/false）。"));
  }

  render(t) {
    const dark = luminance(t?.background) < 0.2;
    const monoFont = settings()?.font_family ?? "JetBrains Mono";
    const fgHex = hex6(t?.foreground, "#ffffff");
    const accentHex = hex6(t?.accent, "#6b9eff");
    const doneHex = hex6(t?.done, "#7ac29c");

    const snap = readPlaneSnapshot();
    const syncing = Boolean(shared("plane.syncing"));
    const status = snap?.status ?? (syncing ? "loading" : "loading");

    const started = Array.isArray(snap?.started) ? snap.started : [];
    const unstarted = Array.isArray(snap?.unstarted) ? snap.unstarted : [];
    const doneToday = Array.isArray(snap?.doneToday) ? snap.doneToday : [];
    const backlog = Array.isArray(snap?.backlog) ? snap.backlog : [];
    const todayStr = snap?.today || "";
    const emptyAll = status === "ok" && started.length === 0 && unstarted.length === 0 && doneToday.length === 0 && backlog.length === 0;
    const allClearToday = status === "ok" && started.length === 0 && unstarted.length === 0 && doneToday.length > 0;
    const notice = snap?.lastError || snap?.warning || "";

    return v_flex()
      .id("anytime-plane")
      .size_full()
      .min_h(0)
      .bg(t.background)
      .on_size_change(({ width }, cx) => {
        if (!width || Math.abs(width - this.panelWidth) < 1) return;
        this.panelWidth = width;
        cx.notify();
      })
      .child(this.renderHeader(t, snap, syncing, monoFont, fgHex, accentHex, doneHex))
      .when(status === "unconfigured", (el) => el.child(this.renderUnconfigured(t, snap, dark, monoFont)))
      .when(status === "loading", (el) => el.child(
        h_flex().flex_1().items_center().justify_center().gap(8).text_size(12).text_color(t.dim)
          .child(svg(I("refresh")).size(13).text_color(t.accent).spin(900))
          .child("正在同步 Plane…"),
      ))
      .when(status === "error", (el) => el.child(
        v_flex().flex_1().items_center().justify_center().px(22).gap(8)
          .child(svg(I("plane")).size(18).text_color(t.blocked).opacity(0.8))
          .child(div().text_size(12).line_height("18px").text_color(t.muted).child(snap?.error || "Plane 同步失败"))
          .child(div().text_size(10.5).text_color(t.dim).child("检查 ~/.config/herdr-app/plane.json 后会自动重试")),
      ))
      .when(status === "ok", (el) => el
        .when(Boolean(notice), (box) => box.child(div()
          .flex_none()
          .mx(12)
          .mt(8)
          .px(9)
          .py(5)
          .rounded(6.5)
          .bg(hex6(t.working, "#e5b567") + "18")
          .text_size(10.5)
          .text_color(t.working)
          .child(notice)))
        .child(v_flex()
          .id("plane-scroll")
          .flex_1()
          .min_h(0)
          .px(7)
          .pt(6)
          .pb(18)
          .gap(8)
          .overflow_y_scrollbar()
          .mode("hover")
          .track_scroll(this.scroll)
          .when(allClearToday, (col) => col.child(v_flex()
            .flex_none()
            .py(18)
            .px(16)
            .items_center()
            .gap(5)
            .child(h_flex().size(26).rounded_full().bg(doneHex + "20").items_center().justify_center()
              .child(svg(I("check")).size(13).text_color(t.done)))
            .child(div().text_size(12.5).font_medium().text_color(t.foreground).child("当前无待办"))
            .child(div().text_size(11).text_color(t.dim).child(`今日已完成 ${doneToday.length} 项`))))
          .when(emptyAll, (col) => col.child(v_flex()
            .flex_1()
            .py(48)
            .px(16)
            .items_center()
            .justify_center()
            .gap(6)
            .child(svg(I("plane")).size(18).text_color(t.dim).opacity(0.55))
            .child(div().text_size(12.5).font_medium().text_color(t.muted).child("暂无活跃任务"))
            .child(div().text_size(11).text_color(t.dim).child("Plane 中指派给你的进行中与待处理任务会显示在这里"))))
          .when(started.length > 0, (col) => col.child(
            this.renderSection("started", "进行中", started.length, t.working, started, "started", todayStr, t, monoFont, fgHex),
          ))
          .when(unstarted.length > 0, (col) => col.child(
            this.renderSection("unstarted", "待处理", unstarted.length, t.muted, unstarted, "unstarted", todayStr, t, monoFont, fgHex),
          ))
          .when(doneToday.length > 0, (col) => col.child(
            this.renderSection("done", "今日已完成", doneToday.length, t.done, doneToday, "done", todayStr, t, monoFont, fgHex, true),
          ))
          .when(backlog.length > 0, (col) => col.child(
            this.renderSection("backlog", "Backlog", backlog.length, t.dim, backlog, "backlog", todayStr, t, monoFont, fgHex, true),
          ))));
  }
}
