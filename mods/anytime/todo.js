// Anytime — Minimal Local Daily TODO Panel (Things 3 / Apple Reminders mental model).
//
// Design principles:
// - Pure local persistence (`localStorage` key `anytime.todo.v1`), zero cloud/multi-device sync.
// - Single mental model: "Today". Unfinished tasks automatically roll over with a quiet age cue
//   (`昨日` / `N天前`); completed tasks from prior days retire into a calm 14-day read-only History.
// - Zero metadata bloat: no folders, tags, due-date pickers, or P0-P3 dropdowns — only a binary
//   Focus star (`★`) to float what matters most to the top, inline edit, and 6s Undo on delete/clear.

import { div, svg } from "gpui-kit";
import { h_flex, v_flex, ScrollHandle, TextareaState, Textarea } from "gpui-base";
import { checking, settings, shared, setShared, window } from "herdr";

const MOD = "anytime";
const I = (name) => `mods/${MOD}/icons/${name}.svg`;
const C = (name) => `mods/workspace-chrome/${name}.svg`;

export const TODO_STORAGE_KEY = "anytime.todo.v1";
const HISTORY_KEEP_DAYS = 14;
const UNDO_TTL_MS = 6000;
const MAX_ITEMS = 300;
const WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function hex6(color, fallback = "#ffffff") {
  return typeof color === "string" && color.length >= 7 ? color.slice(0, 7) : fallback;
}

function luminance(hex) {
  if (typeof hex !== "string" || !/^#[0-9a-f]{6}/i.test(hex)) return 0.1;
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

export function todayKey(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function parseDayKey(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key ?? ""));
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

export function dayDiff(fromKey, toKey) {
  const a = parseDayKey(fromKey);
  const b = parseDayKey(toKey);
  if (!a || !b) return 0;
  return Math.round((b.getTime() - a.getTime()) / 86400000);
}

function fmtTodaySubhead(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  return `${d.getMonth() + 1}月${d.getDate()}日 · ${WEEKDAYS_ZH[d.getDay()]}`;
}

function fmtHistoryDayLabel(key, today) {
  const diff = dayDiff(key, today);
  if (diff === 1) return "昨天";
  if (diff === 2) return "前天";
  const d = parseDayKey(key);
  if (!d) return key;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${WEEKDAYS_ZH[d.getDay()]}`;
}

function fmtCarryBadge(createdDay, today) {
  const diff = dayDiff(createdDay, today);
  if (diff <= 0) return "";
  if (diff === 1) return "昨日";
  return `${diff}天前`;
}

function makeId() {
  return `td_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function normalizeItem(raw, fallbackDay) {
  if (!raw || typeof raw !== "object") return null;
  const text = String(raw.text ?? "").replace(/\s+/g, " ").trim();
  if (!text) return null;
  const createdDay = parseDayKey(raw.createdDay) ? raw.createdDay : fallbackDay;
  const done = Boolean(raw.done);
  const doneDay = done ? (parseDayKey(raw.doneDay) ? raw.doneDay : fallbackDay) : null;
  return {
    id: typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : makeId(),
    text,
    createdDay,
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now(),
    done,
    doneDay,
    doneAt: done ? (Number.isFinite(Number(raw.doneAt)) ? Number(raw.doneAt) : Date.now()) : null,
    focused: Boolean(raw.focused),
  };
}

export function pruneTodoItems(items, today = todayKey()) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(items) ? items : []) {
    const it = normalizeItem(raw, today);
    if (!it || seen.has(it.id)) continue;
    // Retain all active items + completed items within HISTORY_KEEP_DAYS
    if (it.done && it.doneDay && dayDiff(it.doneDay, today) > HISTORY_KEEP_DAYS) continue;
    seen.add(it.id);
    out.push(it);
  }
  return out.slice(0, MAX_ITEMS);
}

export function loadTodoItems(today = todayKey()) {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(TODO_STORAGE_KEY) : null;
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : []);
    return pruneTodoItems(list, today);
  } catch {
    return [];
  }
}

export function saveTodoItems(items, today = todayKey(), persist = true) {
  const clean = pruneTodoItems(items, today);
  const pending = clean.filter((it) => !it.done).length;
  if (persist) {
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(TODO_STORAGE_KEY, JSON.stringify({ version: 1, items: clean }));
      }
    } catch {}
    setShared("todo.pendingCount", pending);
  }
  return clean;
}

// Always-available lightweight count for top tab bar badge even before Todo drawer is opened
export function readTodoBadgeCount() {
  const cached = shared("todo.pendingCount");
  if (typeof cached === "number" && Number.isFinite(cached)) return Math.max(0, cached);
  const items = loadTodoItems();
  const count = items.filter((it) => !it.done).length;
  if (!checking()) setShared("todo.pendingCount", count);
  return count;
}

export function addTodoItem(items, rawText, now = new Date()) {
  const text = String(rawText ?? "").replace(/\s+/g, " ").trim();
  if (!text) return items;
  const day = todayKey(now);
  const nextItem = {
    id: makeId(),
    text,
    createdDay: day,
    createdAt: now instanceof Date ? now.getTime() : Number(now),
    done: false,
    doneDay: null,
    doneAt: null,
    focused: false,
  };
  return pruneTodoItems([nextItem, ...items], day);
}

export function toggleTodoItem(items, id, now = new Date()) {
  const day = todayKey(now);
  const ts = now instanceof Date ? now.getTime() : Number(now);
  return items.map((it) => {
    if (it.id !== id) return it;
    const nextDone = !it.done;
    return {
      ...it,
      done: nextDone,
      doneDay: nextDone ? day : null,
      doneAt: nextDone ? ts : null,
    };
  });
}

export function toggleFocusItem(items, id) {
  return items.map((it) => (it.id === id ? { ...it, focused: !it.focused } : it));
}

export function updateTodoItem(items, id, rawText) {
  const text = String(rawText ?? "").replace(/\s+/g, " ").trim();
  if (!text) return items;
  return items.map((it) => (it.id === id ? { ...it, text } : it));
}

export function deleteTodoItem(items, id) {
  return items.filter((it) => it.id !== id);
}

export function clearCompletedToday(items, today = todayKey()) {
  return items.filter((it) => !(it.done && it.doneDay === today));
}

export function partitionTodoItems(items, today = todayKey()) {
  const active = [];
  const doneToday = [];
  const historyMap = new Map();

  for (const it of items) {
    if (!it.done) {
      active.push(it);
    } else if (it.doneDay === today) {
      doneToday.push(it);
    } else if (it.doneDay && dayDiff(it.doneDay, today) > 0) {
      if (!historyMap.has(it.doneDay)) historyMap.set(it.doneDay, []);
      historyMap.get(it.doneDay).push(it);
    }
  }

  // Focused items float calmly to the top; within each group newest stays on top for immediate feedback
  active.sort((a, b) => {
    if (Boolean(a.focused) !== Boolean(b.focused)) return a.focused ? -1 : 1;
    return (b.createdAt ?? 0) - (a.createdAt ?? 0);
  });
  doneToday.sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0));

  const historyDays = [...historyMap.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([day, list]) => ({
      day,
      items: list.sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0)),
    }));

  return { active, doneToday, historyDays };
}

export class TodoPanel {
  constructor(cx, persist = true) {
    this.persist = persist && !checking();
    this.closed = false;
    this.today = todayKey();
    this.items = loadTodoItems(this.today);
    if (this.persist) {
      this.items = saveTodoItems(this.items, this.today, true);
    }

    this.scroll = ScrollHandle.new();
    this.panelWidth = 368;
    this.viewMode = "today"; // "today" | "history"
    this.doneCollapsed = false;
    this.hoveredId = null;

    this.inputFocused = false;
    this.input = TextareaState.new({ placeholder: "添加今日待办…", rows: 1 });
    this.input.set_auto_grow(1, 3);
    this.input.set_soft_wrap(true);
    this.input.on("change", (_e, cx) => cx.notify());
    this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    this.input.on("submit", (e, cx) => {
      if (!e?.shift) this.submitNew(cx);
    });

    this.editingId = null;
    this.editInput = TextareaState.new({ placeholder: "编辑待办…", rows: 1 });
    this.editInput.set_auto_grow(1, 3);
    this.editInput.set_soft_wrap(true);
    this.editInput.on("change", (_e, cx) => cx.notify());
    this.editInput.on("submit", (e, cx) => {
      if (!e?.shift) this.commitEdit(cx);
    });
    this.editInput.on("blur", (_e, cx) => {
      if (this.editingId) this.commitEdit(cx);
    });

    this.undoState = null; // { label, snapshot, expiresAt }
    this.undoTimer = null;

    if (checking()) return;
    // Gently detect midnight rollover while Herdr stays open across days
    cx.timer.every(30000, (cx) => {
      if (this.closed || !window()?.visible) return;
      const nowDay = todayKey();
      if (nowDay !== this.today) {
        this.today = nowDay;
        this.items = saveTodoItems(this.items, this.today, this.persist);
        cx.notify();
      }
    });
  }

  close() {
    this.closed = true;
    this.undoTimer?.cancel?.();
    this.undoTimer = null;
    try { this.input?.release?.(); } catch {}
    try { this.editInput?.release?.(); } catch {}
  }

  commit(nextItems, cx) {
    this.today = todayKey();
    this.items = saveTodoItems(nextItems, this.today, this.persist);
    cx.notify();
  }

  setUndo(label, snapshot, cx) {
    this.undoTimer?.cancel?.();
    this.undoState = { label, snapshot, expiresAt: Date.now() + UNDO_TTL_MS };
    this.undoTimer = cx.timer.after(UNDO_TTL_MS + 50, (cx) => {
      if (this.closed) return;
      if (this.undoState && Date.now() >= this.undoState.expiresAt) {
        this.undoState = null;
        cx.notify();
      }
    });
  }

  performUndo(cx) {
    if (!this.undoState) return;
    const snap = this.undoState.snapshot;
    this.undoState = null;
    this.undoTimer?.cancel?.();
    this.undoTimer = null;
    this.commit(snap, cx);
  }

  submitNew(cx) {
    const raw = (this.input.content()?.text ?? "").trim();
    if (!raw) return;
    const next = addTodoItem(this.items, raw, new Date());
    this.input.set_value("");
    this.viewMode = "today";
    this.commit(next, cx);
    this.input.focus();
  }

  startEdit(item, cx) {
    this.editingId = item.id;
    this.editInput.set_value(item.text);
    cx.notify();
    cx.timer.after(15, () => {
      if (!this.closed && this.editingId === item.id) this.editInput.focus();
    });
  }

  cancelEdit(cx) {
    if (!this.editingId) return;
    this.editingId = null;
    this.editInput.set_value("");
    cx.notify();
  }

  commitEdit(cx) {
    const id = this.editingId;
    if (!id) return;
    const text = (this.editInput.content()?.text ?? "").trim();
    this.editingId = null;
    this.editInput.set_value("");
    if (text) {
      this.commit(updateTodoItem(this.items, id, text), cx);
    } else {
      cx.notify();
    }
  }

  handleToggle(id, cx) {
    if (this.editingId === id) this.cancelEdit(cx);
    this.commit(toggleTodoItem(this.items, id, new Date()), cx);
  }

  handleFocus(id, cx) {
    this.commit(toggleFocusItem(this.items, id), cx);
  }

  handleDelete(item, cx) {
    if (this.editingId === item.id) this.cancelEdit(cx);
    const snap = this.items;
    this.setUndo(`已删除「${item.text.slice(0, 14)}${item.text.length > 14 ? "…" : ""}」`, snap, cx);
    this.commit(deleteTodoItem(this.items, item.id), cx);
  }

  handleClearDone(doneCount, cx) {
    if (doneCount <= 0) return;
    const snap = this.items;
    this.setUndo(`已清空 ${doneCount} 项已完成`, snap, cx);
    this.commit(clearCompletedToday(this.items, this.today), cx);
  }

  handleReaddFromHistory(item, cx) {
    const next = addTodoItem(this.items, item.text, new Date());
    this.viewMode = "today";
    this.commit(next, cx);
  }

  renderHeader(t, activeCount, doneCount, hasHistory, monoFont, fgHex, accentHex, doneHex) {
    const total = activeCount + doneCount;
    const allDone = total > 0 && activeCount === 0;
    const pct = total > 0 ? Math.min(1, doneCount / total) : 0;
    const fillW = Math.round(Math.max(0, this.panelWidth) * pct);
    const inHistory = this.viewMode === "history";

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
              .child(inHistory ? "往日回顾" : "今天"))
            .when(!inHistory && total > 0, (el) => el.child(h_flex()
              .h(18)
              .px(6.5)
              .rounded_full()
              .items_center()
              .gap(3.5)
              .bg(allDone ? doneHex + "20" : fgHex + "0E")
              .when(allDone, (b) => b.child(svg(I("check")).size(9.5).text_color(t.done)))
              .child(div()
                .font_family(monoFont)
                .text_size(10)
                .font_medium()
                .text_color(allDone ? t.done : t.muted)
                .child(allDone ? "已清" : `${doneCount}/${total}`)))))
          .child(div()
            .text_size(11)
            .text_color(t.dim)
            .child(inHistory ? "最近 14 天已完成" : fmtTodaySubhead())))
        .child(h_flex().flex_none().gap(4).items_center()
          .when(inHistory, (el) => el.child(h_flex()
            .id("todo-back-today")
            .h(24)
            .px(8)
            .gap(4.5)
            .rounded(6.5)
            .items_center()
            .cursor_pointer()
            .bg(fgHex + "0E")
            .text_size(11.5)
            .text_color(t.foreground)
            .hover((s) => s.bg(t.hover))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { this.viewMode = "today"; cx.notify(); })
            .child(svg(I("arrow-left")).size(11.5).text_color(t.muted))
            .child("今天")))
          .when(!inHistory && hasHistory, (el) => el.child(h_flex()
            .id("todo-open-history")
            .size(26)
            .rounded(6.5)
            .items_center()
            .justify_center()
            .cursor_pointer()
            .text_color(t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip("往日回顾（最近 14 天已完成）")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { this.viewMode = "history"; cx.notify(); })
            .child(svg(I("history")).size(13.5))))))
      // Ultra-thin progress hairline embedded on the header bottom border
      .child(h_flex()
        .w_full()
        .h(inHistory ? 1 : (total > 0 ? 1.5 : 1))
        .bg(t.border)
        .when(!inHistory && fillW > 0, (bar) => bar.child(
          div().h_full().w(fillW).bg(allDone ? t.done : accentHex + "BB"),
        )));
  }

  renderQuickAdd(t, dark, fgHex, accentHex, cx) {
    const hasDraft = Boolean((this.input.content()?.text ?? "").trim());
    return h_flex()
      .flex_none()
      .mx(12)
      .mt(10)
      .mb(6)
      .px(10)
      .py(6.5)
      .gap(8)
      .min_h(34)
      .rounded(9.5)
      .border_1()
      .bg(dark ? t.raised : t.chrome)
      .border_color(this.inputFocused ? accentHex + "70" : t.border)
      .items_center()
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.inputFocused) {
          this.input.set_value("");
          cx.stop_propagation();
          cx.notify();
        }
      })
      .child(h_flex()
        .size(16)
        .flex_none()
        .items_center()
        .justify_center()
        .text_color(this.inputFocused || hasDraft ? t.accent : t.dim)
        .child(svg(C("plus")).size(12.5)))
      .child(div()
        .flex_1()
        .min_w(0)
        .child(Textarea.new(this.input)
          .w_full()
          .min_w(0)
          .text_size(12.5)
          .text_color(t.foreground)))
      .when(hasDraft, (el) => el.child(h_flex()
        .id("todo-add-submit")
        .h(20)
        .px(7)
        .flex_none()
        .rounded(5.5)
        .items_center()
        .justify_center()
        .cursor_pointer()
        .bg(accentHex + "24")
        .text_size(10.5)
        .font_medium()
        .text_color(t.accent)
        .hover((s) => s.bg(accentHex + "38"))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); this.submitNew(cx); })
        .child("添加")))
      .when(!hasDraft && this.inputFocused, (el) => el.child(div()
        .flex_none()
        .px(4.5)
        .py(1)
        .rounded(4)
        .bg(fgHex + "0C")
        .text_size(9.5)
        .text_color(t.dim)
        .child("↵")));
  }

  renderItemRow(item, t, dark, monoFont, fgHex, accentHex, doneHex, workHex) {
    const isEditing = this.editingId === item.id;
    const isHovered = this.hoveredId === item.id;
    const carry = !item.done ? fmtCarryBadge(item.createdDay, this.today) : "";
    const focusColor = workHex;

    const checkbox = h_flex()
      .id(`todo-chk-${item.id}`)
      .size(16)
      .mt(1.5)
      .flex_none()
      .rounded_full()
      .border_1()
      .items_center()
      .justify_center()
      .cursor_pointer()
      .when(item.done, (el) => el
        .bg(t.done)
        .border_color(t.done)
        .child(svg(I("check")).size(10).text_color("#ffffff")))
      .when(!item.done, (el) => el
        .border_color(item.focused ? focusColor + "AA" : (isHovered ? accentHex + "99" : fgHex + "38"))
        .bg(item.focused ? focusColor + "12" : "#00000000")
        .hover((s) => s.border_color(t.accent).bg(accentHex + "18")))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.handleToggle(item.id, cx);
      });

    const actionIcon = (id, iconPath, tip, onClick, activeColor = null, danger = false) => h_flex()
      .id(id)
      .size(21)
      .flex_none()
      .rounded(5)
      .items_center()
      .justify_center()
      .cursor_pointer()
      .text_color(activeColor || t.dim)
      .hover((s) => s.bg(danger ? hex6(t.blocked, "#e07396") + "1C" : t.hover)
        .text_color(danger ? t.blocked : (activeColor || t.foreground)))
      .tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(svg(iconPath).size(11.5));

    return h_flex()
      .id(`todo-row-${item.id}`)
      .w_full()
      .px(9)
      .py(7)
      .gap(9)
      .rounded(8.5)
      .items_start()
      .border_1()
      .when(isEditing, (el) => el.bg(dark ? t.raised : t.chrome).border_color(accentHex + "55"))
      .when(!isEditing && item.focused && !item.done, (el) => el
        .bg(isHovered ? t.hover : (dark ? fgHex + "07" : fgHex + "05"))
        .border_color(isHovered ? focusColor + "33" : "#00000000"))
      .when(!isEditing && (!item.focused || item.done), (el) => el
        .border_color("#00000000")
        .hover((s) => s.bg(t.hover)))
      .on_hover((over, cx) => {
        if (over) this.hoveredId = item.id;
        else if (this.hoveredId === item.id) this.hoveredId = null;
        cx.notify();
      })
      .on_key_down((e, cx) => {
        if (isEditing && e.key === "escape") {
          cx.stop_propagation();
          this.cancelEdit(cx);
        }
      })
      .child(checkbox)
      .when(isEditing, (el) => el.child(div()
        .flex_1()
        .min_w(0)
        .child(Textarea.new(this.editInput)
          .w_full()
          .min_w(0)
          .text_size(12.5)
          .text_color(t.foreground))))
      .when(!isEditing, (el) => el.child(v_flex()
        .flex_1()
        .min_w(0)
        .gap(2)
        .when(!item.done, (col) => col.cursor_pointer().on_mouse_down("left", (e, cx) => {
          if (e.click_count === 2) {
            cx.stop_propagation();
            this.startEdit(item, cx);
          }
        }))
        .child(div()
          .w_full()
          .text_size(12.5)
          .line_height("18px")
          .when(item.focused && !item.done, (d) => d.font_medium())
          .text_color(item.done ? t.dim : t.foreground)
          .when(item.done, (d) => d.opacity(0.68))
          .child(item.text))
        .when(Boolean(carry), (col) => col.child(div()
          .font_family(monoFont)
          .text_size(10)
          .text_color(t.dim)
          .opacity(0.8)
          .child(carry)))))
      // Quiet right affordances: visible on hover (or subtle focus star at rest for focused active items)
      .when(!isEditing && !isHovered && item.focused && !item.done, (el) => el.child(h_flex()
        .size(21)
        .flex_none()
        .items_center()
        .justify_center()
        .text_color(t.working)
        .opacity(0.85)
        .child(svg(I("star-filled")).size(10.5))))
      .when(!isEditing && isHovered, (el) => el.child(h_flex()
        .flex_none()
        .gap(1.5)
        .items_center()
        .when(!item.done, (bar) => bar
          .child(actionIcon(
            `todo-star-${item.id}`,
            item.focused ? I("star-filled") : I("star"),
            item.focused ? "取消焦点置顶" : "设为今日焦点",
            (cx) => this.handleFocus(item.id, cx),
            item.focused ? t.working : null,
          ))
          .child(actionIcon(
            `todo-edit-${item.id}`,
            I("edit"),
            "编辑（或双击文本）",
            (cx) => this.startEdit(item, cx),
          )))
        .child(actionIcon(
          `todo-del-${item.id}`,
          I("x"),
          "删除",
          (cx) => this.handleDelete(item, cx),
          null,
          true,
        ))));
  }

  renderHistoryView(t, historyDays, monoFont, fgHex) {
    if (!historyDays.length) {
      return v_flex()
        .flex_1()
        .items_center()
        .justify_center()
        .px(24)
        .gap(6)
        .child(svg(I("history")).size(18).text_color(t.dim).opacity(0.5))
        .child(div().text_size(12).text_color(t.dim).child("还没有往日已完成记录"));
    }

    return v_flex()
      .id("todo-history-scroll")
      .flex_1()
      .min_h(0)
      .px(12)
      .pt(10)
      .pb(18)
      .gap(14)
      .overflow_y_scrollbar()
      .mode("hover")
      .track_scroll(this.scroll)
      .children(historyDays.map((group) => v_flex()
        .id(`todo-hist-day-${group.day}`)
        .gap(3)
        .child(h_flex()
          .px(6)
          .pb(2)
          .items_center()
          .justify_between()
          .child(div()
            .text_size(11)
            .font_medium()
            .text_color(t.muted)
            .child(fmtHistoryDayLabel(group.day, this.today)))
          .child(div()
            .font_family(monoFont)
            .text_size(10)
            .text_color(t.dim)
            .child(`${group.items.length} 项`)))
        .children(group.items.map((item) => {
          const hovered = this.hoveredId === `h:${item.id}`;
          return h_flex()
            .id(`todo-hist-item-${item.id}`)
            .px(8)
            .py(6)
            .gap(8)
            .rounded(7.5)
            .items_start()
            .hover((s) => s.bg(t.hover))
            .on_hover((over, cx) => {
              if (over) this.hoveredId = `h:${item.id}`;
              else if (this.hoveredId === `h:${item.id}`) this.hoveredId = null;
              cx.notify();
            })
            .child(h_flex()
              .size(14)
              .mt(2)
              .flex_none()
              .rounded_full()
              .bg(hex6(t.done, "#7ac29c") + "26")
              .items_center()
              .justify_center()
              .child(svg(I("check")).size(8.5).text_color(t.done)))
            .child(div()
              .flex_1()
              .min_w(0)
              .text_size(12)
              .line_height("17px")
              .text_color(t.muted)
              .child(item.text))
            .when(hovered, (el) => el.child(h_flex()
              .id(`todo-hist-readd-${item.id}`)
              .size(20)
              .flex_none()
              .rounded(5)
              .items_center()
              .justify_center()
              .cursor_pointer()
              .text_color(t.dim)
              .hover((s) => s.bg(fgHex + "14").text_color(t.foreground))
              .tooltip("重新加入今天")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => { cx.stop_propagation(); this.handleReaddFromHistory(item, cx); })
              .child(svg(C("plus")).size(11))));
        }))));
  }

  renderUndoBar(t, accentHex) {
    if (!this.undoState) return null;
    if (Date.now() >= this.undoState.expiresAt) {
      this.undoState = null;
      return null;
    }
    return h_flex()
      .id("todo-undo-bar")
      .flex_none()
      .mx(12)
      .mb(10)
      .px(11)
      .h(32)
      .rounded(8)
      .bg(t.raised)
      .border_1()
      .border_color(t.border)
      .items_center()
      .justify_between()
      .gap(8)
      .child(div().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(this.undoState.label))
      .child(h_flex()
        .id("todo-undo-btn")
        .h(21)
        .px(8)
        .flex_none()
        .rounded(5)
        .items_center()
        .justify_center()
        .cursor_pointer()
        .bg(accentHex + "24")
        .text_size(11)
        .font_medium()
        .text_color(t.accent)
        .hover((s) => s.bg(accentHex + "3A"))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); this.performUndo(cx); })
        .child("撤销"));
  }

  render(t, cx) {
    // Re-check local day synchronously on render so wake-from-sleep rolls over immediately
    const nowDay = todayKey();
    if (nowDay !== this.today) {
      this.today = nowDay;
      this.items = saveTodoItems(this.items, this.today, this.persist);
    }

    const dark = luminance(t?.background) < 0.2;
    const monoFont = settings()?.font_family ?? "JetBrains Mono";
    const fgHex = hex6(t?.foreground, "#ffffff");
    const accentHex = hex6(t?.accent, "#6b9eff");
    const doneHex = hex6(t?.done, "#7ac29c");
    const workHex = hex6(t?.working, "#e5b567");

    const { active, doneToday, historyDays } = partitionTodoItems(this.items, this.today);
    const hasHistory = historyDays.length > 0;
    const inHistory = this.viewMode === "history";
    const undoBar = this.renderUndoBar(t, accentHex);

    return v_flex()
      .id("anytime-todo")
      .size_full()
      .min_h(0)
      .bg(t.background)
      .on_size_change(({ width }, cx) => {
        if (!width || Math.abs(width - this.panelWidth) < 1) return;
        this.panelWidth = width;
        cx.notify();
      })
      .child(this.renderHeader(t, active.length, doneToday.length, hasHistory, monoFont, fgHex, accentHex, doneHex))
      .when(inHistory, (el) => el.child(this.renderHistoryView(t, historyDays, monoFont, fgHex)))
      .when(!inHistory, (el) => el
        .child(this.renderQuickAdd(t, dark, fgHex, accentHex, cx))
        .child(v_flex()
          .id("todo-scroll")
          .flex_1()
          .min_h(0)
          .px(9)
          .pb(16)
          .gap(2)
          .overflow_y_scrollbar()
          .mode("hover")
          .track_scroll(this.scroll)
          // Active Today items
          .children(active.map((item) => this.renderItemRow(item, t, dark, monoFont, fgHex, accentHex, doneHex, workHex)))
          // Calm empty / all-clear state
          .when(active.length === 0, (col) => col.child(v_flex()
            .flex_none()
            .py(doneToday.length > 0 ? 22 : 44)
            .px(16)
            .items_center()
            .justify_center()
            .gap(6)
            .child(h_flex()
              .size(28)
              .rounded_full()
              .items_center()
              .justify_center()
              .bg(doneToday.length > 0 ? doneHex + "20" : fgHex + "0A")
              .child(svg(doneToday.length > 0 ? I("check") : I("todo"))
                .size(14)
                .text_color(doneToday.length > 0 ? t.done : t.dim)
                .opacity(doneToday.length > 0 ? 1 : 0.65)))
            .child(div()
              .text_size(12.5)
              .font_medium()
              .text_color(doneToday.length > 0 ? t.foreground : t.muted)
              .child(doneToday.length > 0 ? "今日事已清" : "今天还没有待办"))
            .child(div()
              .text_size(11)
              .text_color(t.dim)
              .child(doneToday.length > 0 ? "明天会自动为你清空已完成项" : "在上方输入并回车，未完成会自动顺延到明天"))))
          // Completed Today section
          .when(doneToday.length > 0, (col) => col
            .child(h_flex()
              .mt(10)
              .mb(2)
              .px(8)
              .h(24)
              .items_center()
              .justify_between()
              .child(h_flex()
                .id("todo-done-toggle")
                .gap(5)
                .items_center()
                .cursor_pointer()
                .text_color(t.dim)
                .hover((s) => s.text_color(t.muted))
                .on_click((_e, cx) => {
                  this.doneCollapsed = !this.doneCollapsed;
                  cx.notify();
                })
                .child(svg(C(this.doneCollapsed ? "chevron-right" : "chevron-down")).size(10.5))
                .child(div().text_size(11).font_medium().child(`已完成 · ${doneToday.length}`)))
              .child(div()
                .id("todo-done-clear")
                .px(6)
                .py(2)
                .rounded(5)
                .cursor_pointer()
                .text_size(10.5)
                .text_color(t.dim)
                .hover((s) => s.bg(t.hover).text_color(t.muted))
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .on_click((_e, cx) => { cx.stop_propagation(); this.handleClearDone(doneToday.length, cx); })
                .child("清空")))
            .when(!this.doneCollapsed, (list) => list.children(
              doneToday.map((item) => this.renderItemRow(item, t, dark, monoFont, fgHex, accentHex, doneHex, workHex)),
            )))))
      .when(Boolean(undoBar), (el) => el.child(undoBar));
  }
}
