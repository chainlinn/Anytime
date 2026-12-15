// Anytime — Minimal Read-Only Plane Sync Panel with In-Page Configuration.
//
// Mental model:
// - Task view is 100% read-only: zero task checkboxes, forms, or write actions.
// - Automatically groups into calm daily focus sections: 进行中 -> 待处理 -> 今日已完成.
// - Configuration is editable directly inside the panel (gear icon or initial setup) and
//   saved atomically to `~/.config/herdr-app/plane.json` via `writeTextFile` (owner-only 0600);
//   API keys never enter CLI argv, localStorage, or shared state.

import { div, svg } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle, TextareaState, Textarea } from "gpui-base";
import { appHome, checking, exec, readTextFile, settings, shared, setShared, window, writeTextFile } from "herdr";

const MOD = "anytime";
const I = (name) => `mods/${MOD}/icons/${name}.svg`;
const C = (name) => `mods/workspace-chrome/${name}.svg`;

const SYNC_INTERVAL_MS = 90_000;
const MIN_SYNC_GAP_MS = 4_000;
const DEFAULT_BASE_URL = "https://api.plane.so";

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

export function maskApiKey(key) {
  const s = String(key ?? "").trim();
  if (!s) return "";
  if (s.length <= 8) return "••••";
  return `${s.slice(0, Math.min(10, s.length - 4))}••••${s.slice(-4)}`;
}

export function parseProjectsInput(raw) {
  return String(raw ?? "")
    .split(/[,，\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);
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
      // The exception message is at the end of a Python traceback.
      const errMsg = (res.stderr || "").trim().split(/\r?\n/).pop() || "Plane 同步返回异常";
      const next = prev?.status === "ok" && !force
        ? { ...prev, lastError: errMsg }
        : { status: "error", error: errMsg };
      setShared("plane.snapshot", next);
      return next;
    }
    if (parsed.status === "error") {
      const prev = readPlaneSnapshot();
      const next = prev?.status === "ok" && !force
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
    const next = prev?.status === "ok" && !force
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
    this.configScroll = ScrollHandle.new();
    this.panelWidth = 368;
    this.lastPollAt = 0;

    // In-page configuration form state (only used when user opens settings or initially unconfigured)
    this.configOpen = false;
    this.configLoaded = false;
    this.saving = false;
    this.formError = "";
    this.hasSavedKey = false;
    this.maskedKey = "";
    this.assigneeMode = "me"; // "me" | "all"
    this.includeBacklog = false;
    this.insecureSkipVerify = false;
    this.focusedField = null;

    const mkField = (key, placeholder) => {
      const st = TextareaState.new({ placeholder, rows: 1 });
      st.set_auto_grow(1, 1);
      st.set_soft_wrap(false);
      st.on("change", (_e, cx) => {
        if (this.formError) this.formError = "";
        cx.notify();
      });
      st.on("focus", (_e, cx) => { this.focusedField = key; cx.notify(); });
      st.on("blur", (_e, cx) => { if (this.focusedField === key) this.focusedField = null; cx.notify(); });
      st.on("submit", (e, cx) => {
        if (!e?.shift) this.saveConfig(cx);
      });
      return st;
    };

    this.baseUrlInput = mkField("baseUrl", DEFAULT_BASE_URL);
    this.workspaceInput = mkField("workspace", "例如 my-workspace");
    this.apiKeyInput = mkField("apiKey", "plane_api_...");
    this.projectsInput = mkField("projects", "留空为全部，逗号分隔如 PROJ, APP");

    if (checking()) return;

    // Load saved form metadata + trigger fresh read on mount
    cx.timer.after(30, (cx) => {
      if (this.closed) return;
      cx.spawn(async (cx) => {
        await this.loadFormFromDisk(false);
        const res = await runPlaneSync(false);
        if (res?.status === "unconfigured") {
          await this.loadFormFromDisk(true);
        }
        if (!this.closed) cx.notify();
      });
    });

    // Quiet background auto-refresh while configured
    cx.timer.every(10_000, (cx) => {
      if (this.closed || !window()?.visible) return;
      const snap = readPlaneSnapshot();
      const syncing = Boolean(shared("plane.syncing"));
      if (syncing || this.saving || this.configOpen) return;
      if (!snap || snap.status === "unconfigured") return;
      const now = Date.now();
      const refAt = snap?.syncedAt || this.lastPollAt;
      if (now - refAt >= SYNC_INTERVAL_MS) {
        this.lastPollAt = now;
        cx.spawn(async (cx) => {
          await runPlaneSync(false);
          if (!this.closed) cx.notify();
        });
      } else if (snap?.status === "ok") {
        cx.notify();
      }
    });
  }

  close() {
    this.closed = true;
    try { this.baseUrlInput?.release?.(); } catch {}
    try { this.workspaceInput?.release?.(); } catch {}
    try { this.apiKeyInput?.release?.(); } catch {}
    try { this.projectsInput?.release?.(); } catch {}
  }

  configPath() {
    return `${appHome()}/plane.json`;
  }

  async loadFormFromDisk(forcePopulate = true) {
    try {
      const raw = await readTextFile(this.configPath());
      if (!raw) {
        this.hasSavedKey = false;
        this.maskedKey = "";
        if (forcePopulate && !this.configLoaded) {
          this.baseUrlInput.set_value(DEFAULT_BASE_URL);
        }
        this.configLoaded = true;
        return;
      }
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        const key = String(parsed.apiKey || parsed.token || "").trim();
        this.hasSavedKey = Boolean(key);
        this.maskedKey = maskApiKey(key);
        if (forcePopulate || !this.configLoaded) {
          this.baseUrlInput.set_value(String(parsed.baseUrl || parsed.url || DEFAULT_BASE_URL).trim());
          this.workspaceInput.set_value(String(parsed.workspace || parsed.workspaceSlug || "").trim());
          this.apiKeyInput.set_value("");
          const projs = Array.isArray(parsed.projects)
            ? parsed.projects.join(", ")
            : (typeof parsed.projects === "string" ? parsed.projects : "");
          this.projectsInput.set_value(projs);
          this.assigneeMode = String(parsed.assignee || "me").toLowerCase() === "all" ? "all" : "me";
          this.includeBacklog = Boolean(parsed.includeBacklog);
          this.insecureSkipVerify = Boolean(parsed.insecureSkipVerify);
        }
      }
    } catch {
      this.hasSavedKey = false;
      this.maskedKey = "";
    }
    this.configLoaded = true;
  }

  openConfig(cx) {
    this.configOpen = true;
    this.formError = "";
    cx.notify();
    cx.spawn(async (cx) => {
      await this.loadFormFromDisk(true);
      if (!this.closed) cx.notify();
    });
  }

  closeConfig(cx) {
    this.configOpen = false;
    this.formError = "";
    this.apiKeyInput.set_value("");
    cx.notify();
  }

  saveConfig(cx) {
    if (this.saving || checking()) return;
    const baseUrl = (this.baseUrlInput.content()?.text ?? "").trim() || DEFAULT_BASE_URL;
    const workspace = (this.workspaceInput.content()?.text ?? "").trim();
    const typedKey = (this.apiKeyInput.content()?.text ?? "").trim();
    const projects = parseProjectsInput(this.projectsInput.content()?.text ?? "");

    if (!workspace) {
      this.formError = "请填写工作区 Slug";
      cx.notify();
      return;
    }
    if (!typedKey && !this.hasSavedKey) {
      this.formError = "请填写 Personal API Key";
      cx.notify();
      return;
    }

    this.saving = true;
    this.formError = "";
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const cfgPath = this.configPath();
        const prevRaw = await readTextFile(cfgPath);
        let prevObj = {};
        if (prevRaw) {
          try {
            const parsed = JSON.parse(prevRaw);
            if (parsed && typeof parsed === "object") prevObj = parsed;
          } catch {}
        }
        const finalKey = typedKey || String(prevObj.apiKey || prevObj.token || "").trim();
        if (!finalKey) {
          this.formError = "请填写 Personal API Key";
          return;
        }

        const nextCfg = {
          baseUrl,
          workspace,
          apiKey: finalKey,
          assignee: this.assigneeMode,
          includeBacklog: this.includeBacklog,
          insecureSkipVerify: this.insecureSkipVerify,
        };
        if (projects.length > 0) nextCfg.projects = projects;

        await writeTextFile(cfgPath, `${JSON.stringify(nextCfg, null, 2)}\n`, prevRaw);
        this.hasSavedKey = true;
        this.maskedKey = maskApiKey(finalKey);
        this.apiKeyInput.set_value("");

        const res = await runPlaneSync(true);
        if (res?.status === "ok") {
          this.configOpen = false;
          this.formError = "";
        } else {
          this.formError = res?.error || "已保存配置，但同步失败";
        }
      } catch (e) {
        this.formError = `保存失败：${String(e?.message ?? e ?? "未知错误")}`;
      } finally {
        this.saving = false;
        if (!this.closed) cx.notify();
      }
    });
  }

  clearConfig(cx) {
    if (this.saving || checking()) return;
    this.saving = true;
    this.formError = "";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const cfgPath = this.configPath();
        const prevRaw = await readTextFile(cfgPath);
        if (prevRaw !== null) {
          await writeTextFile(cfgPath, "{}\n", prevRaw);
        }
        this.hasSavedKey = false;
        this.maskedKey = "";
        this.baseUrlInput.set_value(DEFAULT_BASE_URL);
        this.workspaceInput.set_value("");
        this.apiKeyInput.set_value("");
        this.projectsInput.set_value("");
        this.assigneeMode = "me";
        this.includeBacklog = false;
        this.insecureSkipVerify = false;
        this.configOpen = true;
        setShared("plane.snapshot", { status: "unconfigured", configPath: cfgPath });
      } catch (e) {
        this.formError = `重置失败：${String(e?.message ?? e ?? "未知错误")}`;
      } finally {
        this.saving = false;
        if (!this.closed) cx.notify();
      }
    });
  }

  renderHeader(t, snap, syncing, showingConfig, monoFont, fgHex, accentHex, doneHex) {
    const ok = snap?.status === "ok";
    const startedN = Number(snap?.counts?.started ?? 0);
    const unstartedN = Number(snap?.counts?.unstarted ?? 0);
    const doneN = Number(snap?.counts?.doneToday ?? 0);
    const activeN = startedN + unstartedN;
    const totalToday = activeN + doneN;
    const allClear = ok && activeN === 0 && doneN > 0;
    const pct = ok && totalToday > 0 ? Math.min(1, doneN / totalToday) : 0;
    const fillW = !showingConfig ? Math.round(Math.max(0, this.panelWidth) * pct) : 0;

    const summaryPill = showingConfig || !ok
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

    const subtitle = showingConfig
      ? "仅保存于本机，任务视图为纯只读"
      : ok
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
              .child(showingConfig ? "Plane 配置" : "Plane"))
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
        .child(h_flex().flex_none().gap(5).items_center()
          .when(showingConfig && ok, (el) => el.child(h_flex()
            .id("plane-cfg-back")
            .h(24)
            .px(8)
            .gap(4)
            .rounded(6.5)
            .items_center()
            .cursor_pointer()
            .bg(fgHex + "0E")
            .text_size(11.5)
            .text_color(t.foreground)
            .hover((s) => s.bg(t.hover))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => this.closeConfig(cx))
            .child(svg(I("arrow-left")).size(11).text_color(t.muted))
            .child("返回")))
          .when(!showingConfig && Boolean(syncMeta), (el) => el.child(h_flex()
            .flex_none()
            .gap(4)
            .items_center()
            .when(syncing, (s) => s.child(svg(I("refresh")).size(10.5).text_color(t.accent).spin(900)))
            .child(div()
              .font_family(monoFont)
              .text_size(10)
              .text_color(syncing ? t.accent : t.dim)
              .child(syncMeta))))
          .when(!showingConfig, (el) => el.child(h_flex()
            .id("plane-open-config")
            .size(24)
            .rounded(6)
            .items_center()
            .justify_center()
            .cursor_pointer()
            .text_color(t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip("Plane 配置")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => this.openConfig(cx))
            .child(svg(C("settings")).size(13))))))
      .child(h_flex()
        .w_full()
        .h(fillW > 0 ? 1.5 : 1)
        .bg(t.border)
        .when(fillW > 0, (bar) => bar.child(
          div().h_full().w(fillW).bg(allClear ? t.done : accentHex + "AA"),
        )));
  }

  renderConfigView(t, dark, monoFont, fgHex, accentHex, doneHex) {
    const fieldBox = (key, label, state, hintEl = null) => v_flex()
      .flex_none()
      .gap(4.5)
      .child(h_flex().items_center().justify_between().px(2)
        .child(div().text_size(11.5).font_medium().text_color(t.muted).child(label))
        .when(Boolean(hintEl), (row) => row.child(hintEl)))
      .child(div()
        .w_full()
        .h(32)
        .px(10)
        .rounded(8)
        .border_1()
        .bg(dark ? t.raised : t.chrome)
        .border_color(this.focusedField === key ? accentHex + "80" : t.border)
        .flex()
        .items_center()
        .child(Textarea.new(state)
          .w_full()
          .min_w(0)
          .text_size(12)
          .text_color(t.foreground)));

    const toggleSwitch = (on) => h_flex()
      .w(28)
      .h(16)
      .p(2)
      .flex_none()
      .rounded_full()
      .items_center()
      .when(on, (el) => el.justify_end().bg(t.accent))
      .when(!on, (el) => el.justify_start().bg(fgHex + "24"))
      .child(div().size(12).rounded_full().bg("#ffffff"));

    const segBtn = (id, label, active, onClick) => h_flex()
      .id(id)
      .h(22)
      .px(9)
      .rounded(5.5)
      .items_center()
      .justify_center()
      .cursor_pointer()
      .text_size(11)
      .when(active, (el) => el.bg(dark ? t.background : t.background).font_medium().text_color(t.foreground).shadow_xs())
      .when(!active, (el) => el.text_color(t.dim).hover((s) => s.text_color(t.muted)))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(onClick)
      .child(label);

    const toggleRow = (id, title, sub, on, onToggle) => h_flex()
      .id(id)
      .px(10)
      .py(8)
      .gap(10)
      .items_center()
      .justify_between()
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(onToggle)
      .child(v_flex().min_w(0).gap(1)
        .child(div().text_size(12).text_color(t.foreground).child(title))
        .child(div().text_size(10.5).text_color(t.dim).child(sub)))
      .child(toggleSwitch(on));

    const keyHint = this.hasSavedKey
      ? div().font_family(monoFont).text_size(10).text_color(t.done).child(`已保存 ${this.maskedKey}`)
      : null;

    return v_flex()
      .id("plane-config-scroll")
      .flex_1()
      .min_h(0)
      .px(14)
      .pt(12)
      .pb(20)
      .gap(12)
      .overflow_y_scrollbar()
      .mode("hover")
      .track_scroll(this.configScroll)
      .child(fieldBox("baseUrl", "服务地址（支持自部署）", this.baseUrlInput))
      .child(fieldBox("workspace", "工作区 Slug", this.workspaceInput))
      .child(fieldBox("apiKey", this.hasSavedKey ? "API Key（留空保持不变）" : "Personal API Key", this.apiKeyInput, keyHint))
      .child(fieldBox("projects", "筛选项目（可选）", this.projectsInput))
      // Compact options card
      .child(v_flex()
        .flex_none()
        .rounded(9.5)
        .border_1()
        .border_color(t.border)
        .bg(dark ? t.raised : t.chrome)
        .overflow_hidden()
        .child(h_flex()
          .px(10)
          .py(8)
          .gap(8)
          .items_center()
          .justify_between()
          .child(div().text_size(12).text_color(t.foreground).child("任务范围"))
          .child(h_flex()
            .p(2)
            .gap(2)
            .rounded(7)
            .bg(fgHex + "0E")
            .child(segBtn("plane-seg-me", "指派给我", this.assigneeMode === "me", (_e, cx) => {
              this.assigneeMode = "me";
              cx.notify();
            }))
            .child(segBtn("plane-seg-all", "全部成员", this.assigneeMode === "all", (_e, cx) => {
              this.assigneeMode = "all";
              cx.notify();
            }))))
        .child(div().h(1).mx(10).bg(t.border).opacity(0.6))
        .child(toggleRow(
          "plane-opt-backlog",
          "显示 Backlog",
          "默认隐藏以保持今日聚焦",
          this.includeBacklog,
          (_e, cx) => { this.includeBacklog = !this.includeBacklog; cx.notify(); },
        ))
        .child(div().h(1).mx(10).bg(t.border).opacity(0.6))
        .child(toggleRow(
          "plane-opt-insecure",
          "忽略自签证书",
          "仅内网自部署自签 HTTPS 时开启",
          this.insecureSkipVerify,
          (_e, cx) => { this.insecureSkipVerify = !this.insecureSkipVerify; cx.notify(); },
        )))
      .when(Boolean(this.formError), (el) => el.child(div()
        .flex_none()
        .px(10)
        .py(7)
        .rounded(7.5)
        .bg(hex6(t.blocked, "#e07396") + "1A")
        .border_1()
        .border_color(hex6(t.blocked, "#e07396") + "38")
        .text_size(11.5)
        .line_height("17px")
        .text_color(t.blocked)
        .child(this.formError)))
      .child(h_flex()
        .flex_none()
        .pt(2)
        .gap(8)
        .items_center()
        .child(h_flex()
          .id("plane-cfg-save")
          .flex_1()
          .h(33)
          .rounded(8)
          .items_center()
          .justify_center()
          .gap(6)
          .cursor_pointer()
          .bg(this.saving ? accentHex + "20" : accentHex + "2E")
          .border_1()
          .border_color(accentHex + "55")
          .text_size(12.5)
          .font_medium()
          .text_color(t.accent)
          .hover((s) => s.bg(accentHex + "40"))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => this.saveConfig(cx))
          .when(this.saving, (b) => b.child(svg(I("refresh")).size(12).text_color(t.accent).spin(900)))
          .child(this.saving ? "保存并同步中…" : "保存并同步"))
        .when(this.hasSavedKey, (row) => row.child(h_flex()
          .id("plane-cfg-clear")
          .h(33)
          .px(11)
          .rounded(8)
          .items_center()
          .justify_center()
          .cursor_pointer()
          .border_1()
          .border_color(t.border)
          .text_size(11.5)
          .text_color(t.dim)
          .hover((s) => s.bg(hex6(t.blocked, "#e07396") + "18").text_color(t.blocked))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => this.clearConfig(cx))
          .child("清除"))))
      .child(div()
        .px(2)
        .font_family(monoFont)
        .text_size(10)
        .text_color(t.dim)
        .opacity(0.7)
        .child("~/.config/herdr-app/plane.json"));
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

  render(t) {
    const dark = luminance(t?.background) < 0.2;
    const monoFont = settings()?.font_family ?? "JetBrains Mono";
    const fgHex = hex6(t?.foreground, "#ffffff");
    const accentHex = hex6(t?.accent, "#6b9eff");
    const doneHex = hex6(t?.done, "#7ac29c");

    const snap = readPlaneSnapshot();
    const syncing = Boolean(shared("plane.syncing"));
    const status = snap?.status ?? "loading";
    const showingConfig = this.configOpen || status === "unconfigured";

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
      .child(this.renderHeader(t, snap, syncing, showingConfig, monoFont, fgHex, accentHex, doneHex))
      .when(showingConfig, (el) => el.child(this.renderConfigView(t, dark, monoFont, fgHex, accentHex, doneHex)))
      .when(!showingConfig && status === "loading", (el) => el.child(
        h_flex().flex_1().items_center().justify_center().gap(8).text_size(12).text_color(t.dim)
          .child(svg(I("refresh")).size(13).text_color(t.accent).spin(900))
          .child("正在同步 Plane…"),
      ))
      .when(!showingConfig && status === "error", (el) => el.child(
        v_flex().flex_1().items_center().justify_center().px(22).gap(10)
          .child(svg(I("plane")).size(18).text_color(t.blocked).opacity(0.8))
          .child(div().text_size(12).line_height("18px").text_color(t.muted).child(snap?.error || "Plane 同步失败"))
          .child(h_flex()
            .id("plane-err-open-cfg")
            .h(28)
            .px(12)
            .rounded(7)
            .items_center()
            .justify_center()
            .cursor_pointer()
            .bg(fgHex + "10")
            .text_size(11.5)
            .text_color(t.foreground)
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.openConfig(cx))
            .child("修改配置")),
      ))
      .when(!showingConfig && status === "ok", (el) => el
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
