#!/usr/bin/env python3
"""
Anytime — Zero-dependency Multi-Agent Session Transcript Extractor.

Runs locally or in-place on any remote machine (via `hc exec --on <machine>`)
to produce a compact (~3-6 KB) structured timeline payload without ever
transferring multi-megabyte JSONL transcripts across the network.

Supports:
- Antigravity (`~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`)
- Pi (`~/.pi/agent/sessions/--<cwd>--/*.jsonl`)
- Claude Code (`~/.claude/projects/<cwd>/*.jsonl`)
- Codex (`~/.codex/sessions/*/*/*/*.jsonl`)
- Graceful empty fallback (`source: "screen"`) for shells / unknown agents
"""

import argparse
import glob
import json
import os
import re
import sqlite3
import sys
import time
from datetime import datetime, timezone

HEAD_READ_BYTES = 64 * 1024
TAIL_READ_BYTES = 512 * 1024

URL_RE = re.compile(
    r"(?:https?://[^\s<>'\"`)\]}]+|\blocalhost:\d{2,5}(?:/[^\s<>'\"`)\]}]*)?|\b127\.0\.0\.1:\d{2,5}(?:/[^\s<>'\"`)\]}]*)?)"
)
PR_RE = re.compile(r"(?:\b(?:PR|pull|merge|merged|issue|closes?|fixes?)\s*#(\d{1,6})\b)", re.IGNORECASE)
COMMIT_RE = re.compile(r"(?:(?:\[main\s+|\bcommit\s+|\bpush(?:ed)?\s+(?:to\s+\S+\s+)?\(?|推送[^\n]{0,12}[（(])([0-9a-f]{7,10})\b)", re.IGNORECASE)
MD_LINK_RE = re.compile(r"\[([^\]]+)\]\((?:file://|https?://)[^)]+\)")
TAG_STRIP_RE = re.compile(r"</?(?:USER_REQUEST|ADDITIONAL_METADATA|CONTEXT_SUMMARY|SYSTEM_MESSAGE|hc)[^>]*>", re.IGNORECASE)


def parse_iso_ms(val) -> int:
    if isinstance(val, (int, float)):
        v = int(val)
        return v * 1000 if 0 < v < 10_000_000_000 else v
    if not isinstance(val, str) or not val.strip():
        return 0
    s = val.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp() * 1000)
    except Exception:
        return 0


def clean_text(raw: str, max_len: int = 240) -> str:
    if not raw:
        return ""
    s = str(raw)
    # Strip Antigravity metadata blocks appended after </USER_REQUEST>
    if "<USER_REQUEST>" in s and "</USER_REQUEST>" in s:
        m = re.search(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", s, re.DOTALL)
        if m:
            s = m.group(1)
    s = TAG_STRIP_RE.sub("", s)
    s = MD_LINK_RE.sub(r"\1", s)
    # Remove fenced code blocks for concise timeline previews
    s = re.sub(r"```[\s\S]*?```", " [code] ", s)
    s = re.sub(r"`([^`]+)`", r"\1", s)
    s = re.sub(r"\*\*([^*]+)\*\*", r"\1", s)
    s = re.sub(r"^#{1,6}\s+", "", s, flags=re.MULTILINE)
    lines = [ln.strip() for ln in s.splitlines() if ln.strip()]
    # Skip pure system/noise prefixes
    filtered = [
        ln for ln in lines
        if not ln.startswith("The user has uploaded")
        and not ln.startswith("- /Users/")
        and not ln.startswith("The current local time is:")
    ]
    joined = " ".join(filtered or lines)
    joined = re.sub(r"\s+", " ", joined).strip()
    if max_len > 0 and len(joined) > max_len:
        return joined[: max_len - 1].rstrip() + "…"
    return joined


def clean_multiline(raw: str, max_len: int = 900) -> str:
    if not raw:
        return ""
    s = str(raw)
    if "<USER_REQUEST>" in s and "</USER_REQUEST>" in s:
        m = re.search(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", s, re.DOTALL)
        if m:
            s = m.group(1)
    s = TAG_STRIP_RE.sub("", s)
    s = MD_LINK_RE.sub(r"\1", s)
    s = re.sub(r"\n{3,}", "\n\n", s).strip()
    if max_len > 0 and len(s) > max_len:
        return s[: max_len - 1].rstrip() + "…"
    return s


def looks_like_question(text: str) -> bool:
    if not text:
        return False
    tail = text[-140:].strip()
    if tail.endswith("?") or tail.endswith("？"):
        return True
    cues = ("是否需要", "你更倾向", "要我现在", "需要我", "请确认", "哪一种", "选哪个", "还是", "should i", "would you like", "which option")
    low = tail.lower()
    return any(c in low for c in cues) and ("?" in tail or "？" in tail)


def extract_entities(texts) -> list:
    seen = set()
    out = []
    # Scan newest-first so latest links/PRs/commits rank first
    for raw in reversed(texts):
        if not raw:
            continue
        for m in URL_RE.finditer(raw):
            u = m.group(0).rstrip(".,;:!?`\"'）】>》")
            if len(u) < 8 or "file://" in u or "127.0.0.1:0" in u or "example.com" in u:
                continue
            key = ("url", u)
            if key not in seen:
                seen.add(key)
                label = re.sub(r"^https?://", "", u)
                if len(label) > 36:
                    label = label[:35] + "…"
                out.append({"kind": "url", "label": label, "value": u if u.startswith("http") else f"http://{u}"})
        for m in PR_RE.finditer(raw):
            num = m.group(1)
            key = ("pr", num)
            if key not in seen:
                seen.add(key)
                out.append({"kind": "pr", "label": f"#{num}", "value": f"#{num}"})
        for m in COMMIT_RE.finditer(raw):
            sha = m.group(1)
            if sha.isdigit() or len(set(sha)) <= 2:
                continue
            key = ("commit", sha[:7])
            if key not in seen:
                seen.add(key)
                out.append({"kind": "commit", "label": sha[:7], "value": sha[:7]})
        if len(out) >= 8:
            break
    return out[:6]


def read_head_and_tail_lines(path: str):
    size = os.path.getsize(path)
    if size <= HEAD_READ_BYTES + TAIL_READ_BYTES:
        with open(path, "rb") as fp:
            data = fp.read()
        lines = data.decode("utf-8", errors="replace").splitlines()
        return lines, lines
    with open(path, "rb") as fp:
        head_raw = fp.read(HEAD_READ_BYTES)
        fp.seek(max(0, size - TAIL_READ_BYTES))
        tail_raw = fp.read(TAIL_READ_BYTES)
    head_lines = head_raw.decode("utf-8", errors="replace").splitlines()
    # Drop potentially truncated final line of head chunk
    if len(head_lines) > 1:
        head_lines = head_lines[:-1]
    tail_lines = tail_raw.decode("utf-8", errors="replace").splitlines()
    # Drop potentially truncated first line of tail chunk
    if len(tail_lines) > 1:
        tail_lines = tail_lines[1:]
    return head_lines, tail_lines


def summarize_tool(name: str, args) -> dict:
    nm = str(name or "tool").strip()
    summary = ""
    if isinstance(args, dict):
        for k in ("Path", "path", "file_path", "CommandLine", "command", "cmd", "query", "url", "Pattern", "pattern"):
            v = args.get(k)
            if isinstance(v, str) and v.strip():
                val = v.strip().splitlines()[0]
                if k in ("Path", "path", "file_path"):
                    val = os.path.basename(val.rstrip("/")) or val
                summary = val[:54] + ("…" if len(val) > 54 else "")
                break
    elif isinstance(args, str) and args.strip():
        val = args.strip().splitlines()[0]
        summary = val[:54] + ("…" if len(val) > 54 else "")
    return {"name": nm, "summary": summary}


def collapse_turns(raw_events: list, max_turns: int) -> list:
    """Merge consecutive agent/tool steps into crisp alternating User <-> Agent turns."""
    turns = []
    pending_tools = []
    pending_tool_ts = 0

    for ev in raw_events:
        role = ev.get("role")
        ts = ev.get("ts") or 0
        if role == "tool":
            if not pending_tool_ts and ts:
                pending_tool_ts = ts
            pending_tools.append(ev["tool"])
            continue

        if role == "user":
            # Flush orphan tools (agent ran tools without emitting a final text reply yet)
            if pending_tools:
                if turns and turns[-1]["role"] == "agent":
                    turns[-1]["tools"].extend(pending_tools)
                    turns[-1]["toolsCount"] = len(turns[-1]["tools"])
                    if ts and ts > turns[-1]["endTs"]:
                        turns[-1]["endTs"] = ts
                else:
                    turns.append({
                        "role": "agent",
                        "kind": "reply",
                        "ts": pending_tool_ts or ts,
                        "endTs": ts or pending_tool_ts,
                        "text": f"执行了 {len(pending_tools)} 项操作",
                        "fullText": "",
                        "tools": list(pending_tools),
                        "toolsCount": len(pending_tools),
                    })
                pending_tools = []
                pending_tool_ts = 0

            txt = clean_text(ev.get("text", ""), 180)
            full = clean_multiline(ev.get("text", ""), 480)
            if not txt:
                continue
            turns.append({
                "role": "user",
                "kind": "user",
                "ts": ts,
                "endTs": ts,
                "text": txt,
                "fullText": full,
                "tools": [],
                "toolsCount": 0,
            })
            continue

        if role == "agent":
            txt = clean_text(ev.get("text", ""), 190)
            full = clean_multiline(ev.get("text", ""), 520)
            tools = list(pending_tools) + list(ev.get("tools") or [])
            start_ts = pending_tool_ts if (pending_tool_ts and (not ts or pending_tool_ts < ts)) else ts
            pending_tools = []
            pending_tool_ts = 0
            if not txt and tools:
                pending_tools = tools
                pending_tool_ts = start_ts
                continue
            if not txt:
                continue
            kind = "asked" if looks_like_question(full or txt) else "reply"
            # Merge consecutive agent text messages within the same turn (no user msg between)
            if turns and turns[-1]["role"] == "agent":
                prev = turns[-1]
                prev["text"] = txt
                prev["fullText"] = full
                prev["kind"] = kind
                prev["endTs"] = max(prev["endTs"], ts)
                if tools:
                    prev["tools"].extend(tools)
                    prev["toolsCount"] = len(prev["tools"])
            else:
                turns.append({
                    "role": "agent",
                    "kind": kind,
                    "ts": start_ts or ts,
                    "endTs": ts or start_ts,
                    "text": txt,
                    "fullText": full,
                    "tools": tools,
                    "toolsCount": len(tools),
                })

    if pending_tools:
        now_ms = int(time.time() * 1000)
        if turns and turns[-1]["role"] == "agent":
            turns[-1]["tools"].extend(pending_tools)
            turns[-1]["toolsCount"] = len(turns[-1]["tools"])
            turns[-1]["endTs"] = max(turns[-1]["endTs"], pending_tool_ts or now_ms)
        else:
            turns.append({
                "role": "agent",
                "kind": "reply",
                "ts": pending_tool_ts or now_ms,
                "endTs": pending_tool_ts or now_ms,
                "text": f"执行了 {len(pending_tools)} 项操作",
                "fullText": "",
                "tools": list(pending_tools),
                "toolsCount": len(pending_tools),
            })

    # Trim tool list per turn to 8 most recent entries to keep wire payload tiny
    for i, t in enumerate(turns):
        t["id"] = f"t-{i}-{t['ts']}"
        t["durationSec"] = max(0, int((t["endTs"] - t["ts"]) / 1000)) if t["ts"] and t["endTs"] >= t["ts"] else 0
        if len(t["tools"]) > 8:
            t["tools"] = t["tools"][-8:]
    return turns[-max_turns:]


# ---------------- Adapters ----------------

def find_antigravity_session(cwd: str, title: str, tab_name: str):
    root = os.path.expanduser("~/.gemini/antigravity-cli")
    brain_root = os.path.join(root, "brain")
    if not os.path.isdir(brain_root):
        return None
    norm_cwd = os.path.realpath(cwd) if cwd and os.path.exists(cwd) else (cwd or "").rstrip("/")
    hints = [h.strip().lower() for h in (title, tab_name) if h and h.strip()]
    # Strip common Herdr/Antigravity prefixes like "Herdr - ", "Antigravity"
    clean_hints = []
    for h in hints:
        h2 = re.sub(r"^(?:herdr\s*[-·]\s*|antigravity\s*[-·]?\s*)", "", h).strip()
        if h2 and h2 != "antigravity" and len(h2) >= 2:
            clean_hints.append(h2)

    candidates = []
    db_path = os.path.join(root, "conversation_summaries.db")
    if os.path.isfile(db_path):
        try:
            conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=1.5)
            rows = conn.execute(
                "SELECT conversation_id, title, preview, last_modified_time, workspace_uris "
                "FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT 80"
            ).fetchall()
            conn.close()
            for cid, ctitle, preview, mod_t, uris in rows:
                tpath = os.path.join(brain_root, cid, ".system_generated", "logs", "transcript.jsonl")
                if not os.path.isfile(tpath):
                    continue
                score = 0
                uris_str = str(uris or "")
                if norm_cwd and f"file://{norm_cwd}" in uris_str:
                    score += 50
                elif norm_cwd and os.path.basename(norm_cwd) and os.path.basename(norm_cwd) in uris_str:
                    score += 15
                low_t = str(ctitle or "").strip().lower()
                low_p = str(preview or "").strip().lower()
                compact_t = re.sub(r"[\s\-_·/]+", "", low_t)
                for h in clean_hints:
                    compact_h = re.sub(r"[\s\-_·/]+", "", h)
                    if low_t and (h == low_t or (compact_h and compact_h == compact_t)):
                        score += 120
                    elif low_t and (h in low_t or low_t in h or (compact_h and compact_t and (compact_h in compact_t or compact_t in compact_h))):
                        score += 75
                    elif any(tok in low_t or tok in low_p for tok in re.split(r"[\s\-_/·]+", h) if len(tok) >= 2):
                        score += 35
                mtime = os.path.getmtime(tpath)
                candidates.append((score, mtime, cid, ctitle or "", tpath))
        except Exception:
            pass

    if not candidates:
        for tpath in glob.glob(os.path.join(brain_root, "*", ".system_generated", "logs", "transcript.jsonl")):
            cid = os.path.basename(os.path.dirname(os.path.dirname(os.path.dirname(tpath))))
            candidates.append((0, os.path.getmtime(tpath), cid, "", tpath))

    if not candidates:
        return None
    candidates.sort(key=lambda x: (x[0], x[1]), reverse=True)
    _, _, cid, ctitle, tpath = candidates[0]
    return {"id": cid, "title": ctitle, "path": tpath}


def parse_antigravity(cwd: str, title: str, tab_name: str, max_turns: int):
    hit = find_antigravity_session(cwd, title, tab_name)
    if not hit:
        return None
    head_lines, tail_lines = read_head_and_tail_lines(hit["path"])

    def extract_user_text(raw: str) -> str:
        if not raw:
            return ""
        # Handle multiple <USER_REQUEST> tags or filter pure <hc> pings
        reqs = re.findall(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", raw, re.DOTALL)
        chosen = []
        for r in (reqs or [raw]):
            s = r.strip()
            if not s:
                continue
            if re.fullmatch(r"<hc[\s>].*</hc>", s, re.DOTALL):
                continue
            chosen.append(s)
        return "\n".join(chosen).strip()

    first_goal = ""
    started_at = 0
    for ln in head_lines:
        try:
            o = json.loads(ln)
        except Exception:
            continue
        ts = parse_iso_ms(o.get("created_at"))
        if ts and not started_at:
            started_at = ts
        if o.get("type") == "USER_INPUT" and not first_goal:
            ut = extract_user_text(o.get("content") or "")
            cleaned = clean_text(ut, 140)
            if cleaned and not cleaned.startswith("/name "):
                first_goal = cleaned
                break

    events = []
    raw_texts = []
    model = ""
    updated_at = 0
    for ln in tail_lines:
        try:
            o = json.loads(ln)
        except Exception:
            continue
        ts = parse_iso_ms(o.get("created_at"))
        if ts > updated_at:
            updated_at = ts
        if o.get("model"):
            model = str(o.get("model"))
        typ = o.get("type")
        if typ == "USER_INPUT":
            ut = extract_user_text(o.get("content") or "")
            if ut:
                raw_texts.append(ut)
                events.append({"role": "user", "ts": ts, "text": ut})
        elif typ == "PLANNER_RESPONSE":
            tcs = o.get("tool_calls") or []
            for tc in tcs:
                if isinstance(tc, dict):
                    events.append({"role": "tool", "ts": ts, "tool": summarize_tool(tc.get("name"), tc.get("arguments"))})
            content = o.get("content") or ""
            if isinstance(content, str) and content.strip():
                raw_texts.append(content)
                events.append({"role": "agent", "ts": ts, "text": content})

    turns = collapse_turns(events, max_turns)
    return {
        "source": "antigravity",
        "sessionId": hit["id"],
        "sessionTitle": hit["title"],
        "model": model,
        "startedAt": started_at or (turns[0]["ts"] if turns else 0),
        "updatedAt": updated_at or int(os.path.getmtime(hit["path"]) * 1000),
        "firstGoal": first_goal or hit["title"],
        "turns": turns,
        "entities": extract_entities(raw_texts),
    }


def extract_content_parts(content):
    texts = []
    tools = []
    if isinstance(content, str):
        if content.strip():
            texts.append(content)
    elif isinstance(content, list):
        for blk in content:
            if not isinstance(blk, dict):
                continue
            bt = blk.get("type")
            if bt == "text" and isinstance(blk.get("text"), str) and blk["text"].strip():
                texts.append(blk["text"])
            elif bt in ("toolCall", "tool_use"):
                tools.append(summarize_tool(blk.get("name"), blk.get("arguments") or blk.get("input")))
    return "\n".join(texts).strip(), tools


def find_pi_session(cwd: str):
    sess_root = os.path.expanduser("~/.pi/agent/sessions")
    if not os.path.isdir(sess_root):
        return None
    norm = (cwd or "").rstrip("/")
    encoded = "--" + norm.lstrip("/").replace("/", "-") + "--" if norm else ""
    dirs = []
    if encoded and os.path.isdir(os.path.join(sess_root, encoded)):
        dirs.append(os.path.join(sess_root, encoded))
    else:
        # Match by sanitized basename or cwd header fallback
        for d in glob.glob(os.path.join(sess_root, "*")):
            if os.path.isdir(d):
                dirs.append(d)
    files = []
    for d in dirs:
        for f in glob.glob(os.path.join(d, "*.jsonl")):
            files.append((os.path.getmtime(f), f))
    if not files:
        return None
    files.sort(reverse=True)
    # Verify cwd if we fell back to scanning all dirs
    if norm and (not encoded or not os.path.isdir(os.path.join(sess_root, encoded))):
        for _, f in files[:25]:
            try:
                with open(f, "r", encoding="utf-8", errors="replace") as fp:
                    hdr = json.loads(fp.readline() or "{}")
                if str(hdr.get("cwd") or "").rstrip("/") == norm:
                    return f
            except Exception:
                continue
        return None
    return files[0][1]


def parse_pi(cwd: str, max_turns: int):
    path = find_pi_session(cwd)
    if not path:
        return None
    head_lines, tail_lines = read_head_and_tail_lines(path)
    session_id = os.path.basename(path).replace(".jsonl", "")
    started_at = 0
    first_goal = ""
    model = ""

    for ln in head_lines:
        try:
            o = json.loads(ln)
        except Exception:
            continue
        ts = parse_iso_ms(o.get("timestamp"))
        if o.get("type") == "session":
            session_id = str(o.get("id") or session_id)
            if ts:
                started_at = ts
        elif o.get("type") == "model_change" and o.get("modelId"):
            model = str(o.get("modelId"))
        elif o.get("type") == "message" and not first_goal:
            msg = o.get("message") or {}
            if msg.get("role") == "user":
                txt, _ = extract_content_parts(msg.get("content"))
                c = clean_text(txt, 140)
                if c:
                    first_goal = c
                    break

    events = []
    raw_texts = []
    updated_at = 0
    for ln in tail_lines:
        try:
            o = json.loads(ln)
        except Exception:
            continue
        ts = parse_iso_ms(o.get("timestamp"))
        if ts > updated_at:
            updated_at = ts
        if o.get("type") == "model_change" and o.get("modelId"):
            model = str(o.get("modelId"))
        if o.get("type") != "message":
            continue
        msg = o.get("message") or {}
        role = msg.get("role")
        if role == "user":
            txt, _ = extract_content_parts(msg.get("content"))
            if txt:
                raw_texts.append(txt)
                events.append({"role": "user", "ts": ts, "text": txt})
        elif role == "assistant":
            txt, tools = extract_content_parts(msg.get("content"))
            for t in tools:
                events.append({"role": "tool", "ts": ts, "tool": t})
            if txt:
                raw_texts.append(txt)
                events.append({"role": "agent", "ts": ts, "text": txt})

    turns = collapse_turns(events, max_turns)
    return {
        "source": "pi",
        "sessionId": session_id,
        "sessionTitle": "",
        "model": model,
        "startedAt": started_at or (turns[0]["ts"] if turns else 0),
        "updatedAt": updated_at or int(os.path.getmtime(path) * 1000),
        "firstGoal": first_goal,
        "turns": turns,
        "entities": extract_entities(raw_texts),
    }


def find_claude_session(cwd: str):
    proj_root = os.path.expanduser("~/.claude/projects")
    if not os.path.isdir(proj_root) or not cwd:
        return None
    norm = cwd.rstrip("/")
    enc1 = norm.replace("/", "-")
    enc2 = re.sub(r"[/_. ]", "-", norm)
    cand_dirs = []
    for enc in (enc1, enc2):
        d = os.path.join(proj_root, enc)
        if os.path.isdir(d) and d not in cand_dirs:
            cand_dirs.append(d)
    if not cand_dirs:
        return None
    files = []
    for d in cand_dirs:
        for f in glob.glob(os.path.join(d, "*.jsonl")):
            if os.path.basename(f).startswith("agent-"):
                continue
            files.append((os.path.getmtime(f), f))
    if not files:
        return None
    files.sort(reverse=True)
    return files[0][1]


def parse_claude(cwd: str, max_turns: int):
    path = find_claude_session(cwd)
    if not path:
        return None
    head_lines, tail_lines = read_head_and_tail_lines(path)
    session_id = os.path.basename(path).replace(".jsonl", "")
    started_at = 0
    first_goal = ""
    model = ""

    def is_claude_cmd_noise(txt: str) -> bool:
        s = (txt or "").strip()
        return s.startswith("<command-name>") or s.startswith("<local-command-stdout>") or s.startswith("<local-command-caveat>")

    for ln in head_lines:
        try:
            o = json.loads(ln)
        except Exception:
            continue
        ts = parse_iso_ms(o.get("timestamp"))
        if ts and not started_at:
            started_at = ts
        if o.get("type") == "user" and not o.get("isMeta") and not first_goal:
            msg = o.get("message") or {}
            txt, _ = extract_content_parts(msg.get("content"))
            if is_claude_cmd_noise(txt):
                continue
            c = clean_text(txt, 140)
            if c:
                first_goal = c
                break

    events = []
    raw_texts = []
    updated_at = 0
    for ln in tail_lines:
        try:
            o = json.loads(ln)
        except Exception:
            continue
        ts = parse_iso_ms(o.get("timestamp"))
        if ts > updated_at:
            updated_at = ts
        t = o.get("type")
        if t == "user" and not o.get("isMeta"):
            msg = o.get("message") or {}
            content = msg.get("content")
            # Skip pure tool_result user frames
            if isinstance(content, list) and all(isinstance(x, dict) and x.get("type") == "tool_result" for x in content):
                continue
            txt, _ = extract_content_parts(content)
            if txt and not is_claude_cmd_noise(txt):
                raw_texts.append(txt)
                events.append({"role": "user", "ts": ts, "text": txt})
        elif t == "assistant":
            msg = o.get("message") or {}
            if msg.get("model"):
                model = str(msg.get("model"))
            txt, tools = extract_content_parts(msg.get("content"))
            for tl in tools:
                events.append({"role": "tool", "ts": ts, "tool": tl})
            if txt:
                raw_texts.append(txt)
                events.append({"role": "agent", "ts": ts, "text": txt})

    turns = collapse_turns(events, max_turns)
    return {
        "source": "claude",
        "sessionId": session_id,
        "sessionTitle": "",
        "model": model,
        "startedAt": started_at or (turns[0]["ts"] if turns else 0),
        "updatedAt": updated_at or int(os.path.getmtime(path) * 1000),
        "firstGoal": first_goal,
        "turns": turns,
        "entities": extract_entities(raw_texts),
    }


def build_brief(data: dict, status: str, status_msg: str) -> dict:
    turns = data.get("turns") or []
    first_goal = (data.get("firstGoal") or "").strip()
    if not first_goal:
        first_user = next((t for t in turns if t["role"] == "user"), None)
        first_goal = clean_text(first_user["text"], 120) if first_user else (data.get("sessionTitle") or "当前会话")
    elif len(first_goal) > 120:
        first_goal = first_goal[:119] + "…"

    last_agent = next((t for t in reversed(turns) if t["role"] == "agent" and t.get("fullText")), None)
    last_any_agent = next((t for t in reversed(turns) if t["role"] == "agent"), None)
    last_user = next((t for t in reversed(turns) if t["role"] == "user"), None)

    now_text = ""
    if status == "working" and last_any_agent and not last_any_agent.get("fullText") and last_any_agent.get("toolsCount"):
        now_text = f"执行中 · 已调用 {last_any_agent['toolsCount']} 项工具"
    elif last_agent:
        now_text = clean_text(last_agent["text"], 135)
    elif last_any_agent:
        now_text = clean_text(last_any_agent["text"], 135)
    elif status_msg:
        now_text = clean_text(status_msg, 135)
    else:
        now_text = "会话已就绪，等待下一步输出"

    next_text = ""
    next_urgent = False
    if status == "blocked":
        next_urgent = True
        if status_msg and status_msg.strip():
            next_text = clean_text(status_msg, 135)
        elif last_agent and last_agent.get("kind") == "asked":
            next_text = clean_text(last_agent["text"], 135)
        else:
            next_text = "等待你的确认或输入"
    elif status == "working":
        if last_user and (not last_agent or last_user["ts"] >= last_agent["ts"]):
            next_text = f"正在处理：{clean_text(last_user['text'], 110)}"
        else:
            next_text = "Agent 正在持续执行中…"
    elif last_agent and last_agent.get("kind") == "asked":
        next_urgent = True
        # Pull the question sentence from the end of the last agent message
        ft = last_agent.get("fullText") or last_agent.get("text") or ""
        q_lines = [ln.strip() for ln in ft.splitlines() if "?" in ln or "？" in ln]
        next_text = clean_text(q_lines[-1] if q_lines else last_agent["text"], 135)
    else:
        next_text = "当前阶段已收敛，可继续下达新指令"

    return {
        "goal": first_goal,
        "now": now_text,
        "next": next_text,
        "urgent": next_urgent,
    }


def detect_order(program: str):
    p = (program or "").lower()
    if any(k in p for k in ("antigravity", "agy", "gemini")):
        return ["antigravity", "claude", "pi"]
    if any(k in p for k in ("claude",)):
        return ["claude", "pi", "antigravity"]
    if p == "pi" or "pi" in p.split() or "π" in p:
        return ["pi", "claude", "antigravity"]
    return ["pi", "claude", "antigravity"]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cwd", default="")
    ap.add_argument("--program", default="")
    ap.add_argument("--title", default="")
    ap.add_argument("--tab-name", default="")
    ap.add_argument("--status", default="idle")
    ap.add_argument("--status-msg", default="")
    ap.add_argument("--max-turns", type=int, default=22)
    args = ap.parse_args()

    cwd = os.path.expanduser(args.cwd) if args.cwd else ""
    order = detect_order(args.program)

    best = None
    for adapter in order:
        try:
            if adapter == "antigravity":
                res = parse_antigravity(cwd, args.title, args.tab_name, args.max_turns)
            elif adapter == "pi":
                res = parse_pi(cwd, args.max_turns)
            elif adapter == "claude":
                res = parse_claude(cwd, args.max_turns)
            else:
                res = None
        except Exception:
            res = None
        if res and (res.get("turns") or res.get("firstGoal")):
            # If user is in a shell or unmatched program, only accept adapter if recently updated or exact program match
            best = res
            break

    if not best:
        best = {
            "source": "screen",
            "sessionId": "",
            "sessionTitle": args.title or args.tab_name or "",
            "model": "",
            "startedAt": 0,
            "updatedAt": int(time.time() * 1000),
            "firstGoal": "",
            "turns": [],
            "entities": [],
        }

    brief = build_brief(best, args.status, args.status_msg)
    out = {
        "ok": True,
        "source": best["source"],
        "sessionId": best["sessionId"],
        "sessionTitle": best["sessionTitle"],
        "model": best["model"],
        "startedAt": best["startedAt"],
        "updatedAt": best["updatedAt"],
        "brief": brief,
        "turns": best["turns"],
        "entities": best["entities"],
    }
    sys.stdout.write(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    main()
