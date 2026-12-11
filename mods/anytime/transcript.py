#!/usr/bin/env python3
"""Anytime — Exact Multi-Agent Transcript & Episode Extractor (Pi / Claude Code / Antigravity).

Runs locally or remotely via `python3 -B -c <src> --fingerprint-json <json>`.
Zero third-party dependencies; compatible with Python 3.9+.
"""

import argparse
import glob
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
import urllib.parse
from datetime import datetime, timezone

TAIL_CHUNK = 512 * 1024
MAX_BACK_BYTES = 2 * 1024 * 1024
EPISODE_GAP_MS = 2 * 3600 * 1000
RECENT_FOCUS_WINDOW_MS = 75 * 60 * 1000
RECENT_FOCUS_TURNS = 10

ISO_FRAC_RE = re.compile(r"(\.\d+)([+-]\d\d:\d\d|Z)?$")
MD_LINK_RE = re.compile(r"\[([^\]]+)\]\((?:file://|https?://)[^)]+\)")
HC_BLOCK_RE = re.compile(r"<hc\b[^>]*>[\s\S]*?</hc>", re.IGNORECASE)
TAG_STRIP_RE = re.compile(
    r"</?(?:USER_REQUEST|ADDITIONAL_METADATA|CONTEXT_SUMMARY|SYSTEM_MESSAGE|system-reminder|command-name|local-command-stdout|local-command-caveat)[^>]*>",
    re.IGNORECASE,
)
CLAUDE_CMD_BLOCK_RE = re.compile(
    r"<(?:command-name|command-message|command-args|local-command-stdout|local-command-caveat|system-reminder)[^>]*>[\s\S]*?</(?:command-name|command-message|command-args|local-command-stdout|local-command-caveat|system-reminder)>",
    re.IGNORECASE,
)
COMMIT_OUT_RE = re.compile(r"\[[^\]]+\s+([0-9a-f]{7,10})\]")
URL_RE = re.compile(r"(?:https?://[^\s<>'\"`)\]}]+|\blocalhost:\d{2,5}(?:/[^\s<>'\"`)\]}]*)?|\b127\.0\.0\.1:\d{2,5}(?:/[^\s<>'\"`)\]}]*)?)")
AGY_EXIT_RE = re.compile(r"Command exited with code\s+(-?\d+)")
UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")

READ_TOOLS = {
    "read", "read_file", "view_file", "view_file_outline", "view_code_item",
    "grep", "grep_search", "glob", "find_by_name", "list_dir", "ls",
    "search_web", "websearch", "webfetch", "read_url_content",
}
EDIT_TOOLS = {
    "edit", "edit_file", "write", "write_file", "write_to_file", "multiedit",
    "notebookedit", "replace_file_content", "multi_replace_file_content",
}
EXEC_TOOLS = {"bash", "run_command", "shell", "command_status"}


def parse_iso_ms(val) -> int:
    if isinstance(val, (int, float)):
        v = int(val)
        return v * 1000 if 0 < v < 10_000_000_000 else v
    if not isinstance(val, str):
        return 0
    s = val.strip()
    if not s:
        return 0
    m = ISO_FRAC_RE.search(s)
    if m:
        frac = m.group(1)[1:]
        tz = m.group(2) or ""
        frac6 = (frac[:6]).ljust(6, "0")
        s = s[: m.start()] + "." + frac6 + tz
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp() * 1000)
    except Exception:
        return 0


def norm_path(p: str) -> str:
    if not p:
        return ""
    exp = os.path.expanduser(str(p).strip())
    try:
        return os.path.realpath(exp).rstrip("/")
    except Exception:
        return exp.rstrip("/")


def rel_path(p: str, cwd: str) -> str:
    if not p:
        return ""
    s = str(p).strip()
    nc = norm_path(cwd)
    ns = norm_path(s) if s.startswith(("/", "~")) else s
    if nc and ns.startswith(nc + "/"):
        return ns[len(nc) + 1 :]
    if s.startswith(os.path.expanduser("~") + "/"):
        return "~/" + s[len(os.path.expanduser("~")) + 1 :]
    return s


def clean_text(raw: str, max_len: int = 220) -> str:
    if not raw:
        return ""
    s = str(raw)
    if "<USER_REQUEST>" in s and "</USER_REQUEST>" in s:
        reqs = re.findall(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", s, re.DOTALL)
        if reqs:
            s = "\n".join(reqs)
    s = HC_BLOCK_RE.sub("", s)
    s = CLAUDE_CMD_BLOCK_RE.sub("", s)
    s = TAG_STRIP_RE.sub("", s)
    s = MD_LINK_RE.sub(r"\1", s)
    s = re.sub(r"```[\s\S]*?```", " [code] ", s)
    s = re.sub(r"`([^`]+)`", r"\1", s)
    s = re.sub(r"\*\*([^*]+)\*\*", r"\1", s)
    s = re.sub(r"^#{1,6}\s+", "", s, flags=re.MULTILINE)
    lines = [ln.strip() for ln in s.splitlines() if ln.strip()]
    filtered = [
        ln for ln in lines
        if not ln.startswith("The user has uploaded")
        and not ln.startswith("- /Users/")
        and not ln.startswith("The current local time is:")
    ]
    joined = re.sub(r"\s+", " ", " ".join(filtered or lines)).strip()
    if max_len > 0 and len(joined) > max_len:
        return joined[: max_len - 1].rstrip() + "…"
    return joined


def clean_multiline(raw: str, max_len: int = 720) -> str:
    if not raw:
        return ""
    s = str(raw)
    if "<USER_REQUEST>" in s and "</USER_REQUEST>" in s:
        reqs = re.findall(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", s, re.DOTALL)
        if reqs:
            s = "\n".join(reqs)
    s = HC_BLOCK_RE.sub("", s)
    s = CLAUDE_CMD_BLOCK_RE.sub("", s)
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


def detect_adapter(fp: dict) -> str:
    app = str(fp.get("app") or "").strip().lower()
    prog = str(fp.get("program") or "").strip().lower()
    fg = str(fp.get("fgName") or "").strip().lower()
    argv = [str(x) for x in (fp.get("argv") or []) if x]
    labels = fp.get("labels") if isinstance(fp.get("labels"), dict) else {}

    if app in ("claude", "claude-code") or "claude" in prog or fg == "claude":
        return "claude"
    if app in ("antigravity", "agy") or "antigravity" in prog or prog == "agy" or fg in ("antigravity", "agy"):
        return "antigravity"
    if app == "pi" or prog in ("pi", "π") or fg == "pi":
        return "pi"

    # Check argv basenames (handles `node .../claude`, `node .../pi`, `agy ...`)
    for tok in argv[:3]:
        b = os.path.basename(tok).lower()
        if b in ("claude", "claude-code") or "/claude-code/" in tok.lower():
            return "claude"
        if b in ("antigravity", "agy") or "/antigravity" in tok.lower():
            return "antigravity"
        if b == "pi" or "/@mariozechner/pi" in tok.lower() or "/pi-coding-agent/" in tok.lower():
            return "pi"
    return ""


def parse_argv_value(argv: list, flags: tuple) -> str:
    for i, tok in enumerate(argv):
        for fl in flags:
            if tok == fl and i + 1 < len(argv):
                nxt = str(argv[i + 1]).strip()
                if nxt and not nxt.startswith("-"):
                    return nxt
            elif tok.startswith(fl + "="):
                val = tok.split("=", 1)[1].strip()
                if val:
                    return val
    return ""


def file_identity(path: str):
    st = os.stat(path)
    return {
        "path": path,
        "dev": int(st.st_dev),
        "ino": int(st.st_ino),
        "size": int(st.st_size),
        "mtimeNs": int(st.st_mtime_ns),
    }


def is_unchanged(ident: dict, fp: dict) -> bool:
    return (
        fp.get("prevPath") == ident["path"]
        and fp.get("prevDev") == ident["dev"]
        and fp.get("prevIno") == ident["ino"]
        and fp.get("prevSize") == ident["size"]
        and fp.get("prevMtimeNs") == ident["mtimeNs"]
    )


def read_jsonl_window(path: str, max_bytes: int):
    """Read tail up to max_bytes using raw LF framing; returns (objs, hit_bof, ident)."""
    with open(path, "rb") as f:
        st = os.fstat(f.fileno())
        ident = {
            "path": path,
            "dev": int(st.st_dev),
            "ino": int(st.st_ino),
            "size": int(st.st_size),
            "mtimeNs": int(st.st_mtime_ns),
        }
        size = st.st_size
        offset = max(0, size - max_bytes)
        hit_bof = offset == 0
        if offset > 0:
            f.seek(offset)
        raw = f.read(size - offset)

    chunks = raw.split(b"\n")
    if offset > 0 and len(chunks) > 1:
        chunks = chunks[1:]
    objs = []
    for idx, ch in enumerate(chunks):
        if not ch or not ch.strip():
            continue
        try:
            objs.append(json.loads(ch.decode("utf-8", errors="replace")))
        except Exception:
            # Safely ignore partial trailing line mid-write
            if idx == len(chunks) - 1:
                continue
    return objs, hit_bof, ident


def read_first_json(path: str):
    try:
        with open(path, "rb") as f:
            line = f.readline(65536)
        if not line:
            return None
        return json.loads(line.decode("utf-8", errors="replace"))
    except Exception:
        return None


def open_fd_paths(pids: list) -> list:
    """Zero-intrusion open file descriptor inspection (Linux /proc/<pid>/fd, macOS lsof)."""
    clean_pids = []
    for p in pids:
        try:
            pi = int(p)
            if pi > 1 and pi not in clean_pids:
                clean_pids.append(pi)
        except Exception:
            pass
    if not clean_pids:
        return []

    paths = []
    if sys.platform.startswith("linux"):
        for pid in clean_pids:
            fd_dir = f"/proc/{pid}/fd"
            if not os.path.isdir(fd_dir):
                continue
            try:
                for name in os.listdir(fd_dir):
                    try:
                        paths.append(os.readlink(os.path.join(fd_dir, name)))
                    except Exception:
                        pass
            except Exception:
                pass
        return paths

    try:
        r = subprocess.run(
            ["lsof", "-n", "-P", "-F", "n", "-p", ",".join(str(x) for x in clean_pids)],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=1.6,
        )
        if r.returncode == 0 and r.stdout:
            for ln in r.stdout.splitlines():
                if ln.startswith("n/"):
                    paths.append(ln[1:])
    except Exception:
        pass
    return paths


def process_start_ms(pid) -> int:
    """Return process launch epoch in ms (0 if unavailable). Locale-safe on Linux & macOS."""
    try:
        pi = int(pid)
        if pi <= 1:
            return 0
    except Exception:
        return 0
    if sys.platform.startswith("linux"):
        try:
            st = os.stat(f"/proc/{pi}")
            return int(st.st_ctime * 1000)
        except Exception:
            pass
    try:
        env = dict(os.environ, LC_ALL="C", LANG="C")
        r = subprocess.run(
            ["ps", "-o", "lstart=", "-p", str(pi)],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            env=env,
            timeout=1.0,
        )
        s = (r.stdout or "").strip()
        if s:
            dt = datetime.strptime(s, "%a %b %d %H:%M:%S %Y")
            return int(dt.timestamp() * 1000)
    except Exception:
        pass
    return 0


def parent_pid_of(pid: int) -> int:
    if pid <= 1:
        return 0
    if sys.platform.startswith("linux"):
        try:
            stat = open(f"/proc/{pid}/stat", "r", encoding="utf-8", errors="replace").read()
            rp = stat.rfind(")")
            if rp > 0:
                parts = stat[rp + 2 :].split()
                if len(parts) >= 2 and parts[1].isdigit():
                    return int(parts[1])
        except Exception:
            pass
    try:
        r = subprocess.run(
            ["ps", "-o", "ppid=", "-p", str(pid)],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=0.8,
        )
        s = (r.stdout or "").strip()
        if s.isdigit():
            return int(s)
    except Exception:
        pass
    return 0


def child_pids_of(pid) -> list:
    try:
        pi = int(pid)
        if pi <= 1:
            return []
        r = subprocess.run(
            ["pgrep", "-P", str(pi)],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=0.8,
        )
        if r.returncode == 0 and r.stdout:
            return [int(x) for x in r.stdout.split() if x.strip().isdigit()][:6]
    except Exception:
        pass
    return []


def process_tree_pids(pid, root_pid) -> list:
    """Collect fg pid, ancestors up to root_pid, and direct children of pid/root_pid (handles subcommands)."""
    out = []

    def add(v):
        try:
            iv = int(v)
            if iv > 1 and iv not in out:
                out.append(iv)
        except Exception:
            pass

    add(pid)
    # Walk up parent chain from fg pid toward root_pid (max 4 hops) so agent PID is found even during bash subcommands
    cur = out[0] if out else 0
    r_int = int(root_pid) if str(root_pid or "").isdigit() else 0
    for _ in range(4):
        if cur <= 1 or (r_int and cur == r_int):
            break
        pp = parent_pid_of(cur)
        if pp <= 1 or pp in out:
            break
        add(pp)
        cur = pp
    add(root_pid)
    for base_p in list(out[:3]):
        for cp in child_pids_of(base_p):
            add(cp)
            if len(out) >= 10:
                return out
    return out[:10]


def verify_pinned_path(fp: dict, allowed_root: str):
    pp = str(fp.get("pinnedPath") or "").strip()
    if not pp:
        return None
    nr = norm_path(allowed_root)
    np = norm_path(pp)
    if nr and np.startswith(nr + "/") and os.path.isfile(np):
        return np
    return None


def preview_first_user(path: str, adapter: str) -> str:
    """Quick bounded preview from head/tail for unbound candidate picker."""
    try:
        objs, _, _ = read_jsonl_window(path, 48 * 1024)
        for o in reversed(objs):
            if not isinstance(o, dict):
                continue
            if adapter == "pi" and o.get("type") == "message":
                m = o.get("message") or {}
                if m.get("role") == "user":
                    txt = clean_text(extract_text_from_result(m.get("content")), 48)
                    if txt:
                        return txt
            elif adapter == "claude" and o.get("type") == "user" and not o.get("isMeta") and not o.get("isSidechain"):
                m = o.get("message") or {}
                txt = clean_text(extract_text_from_result(m.get("content")), 48)
                if txt:
                    return txt
            elif adapter == "antigravity" and o.get("type") == "USER_INPUT":
                txt = clean_text(o.get("content") or "", 48)
                if txt and not txt.startswith("/name "):
                    return txt
    except Exception:
        pass
    return ""


# ---------------- Binding ----------------

def bind_claude(fp: dict):
    pid = fp.get("pid")
    root_pid = fp.get("rootPid")
    argv = [str(x) for x in (fp.get("argv") or [])]
    cwd = norm_path(fp.get("cwd") or "")
    status_ms = int(fp.get("statusMs") or 0)
    created_ms = int(fp.get("createdMs") or 0)
    proj_root = os.path.expanduser("~/.claude/projects")

    def locate_by_id(sid: str, hint_cwd: str = ""):
        if not sid or not os.path.isdir(proj_root):
            return None
        for c in (hint_cwd, cwd):
            if not c:
                continue
            for enc in (c.replace("/", "-"), re.sub(r"[/_. ]", "-", c)):
                p = os.path.join(proj_root, enc, f"{sid}.jsonl")
                if os.path.isfile(p):
                    return p
        hits = glob.glob(os.path.join(proj_root, "*", f"{sid}.jsonl"))
        return hits[0] if hits else None

    def locate_by_prefix(prefix: str):
        if not prefix or len(prefix) < 7 or not re.match(r"^[0-9a-fA-F-]+$", prefix) or not os.path.isdir(proj_root):
            return None
        hits = []
        if cwd:
            for enc in (cwd.replace("/", "-"), re.sub(r"[/_. ]", "-", cwd)):
                hits.extend(glob.glob(os.path.join(proj_root, enc, f"{prefix}*.jsonl")))
        if not hits:
            hits = glob.glob(os.path.join(proj_root, "*", f"{prefix}*.jsonl"))
        hits = [h for h in dict.fromkeys(hits) if not os.path.basename(h).startswith("agent-")]
        return hits[0] if len(hits) == 1 else None

    def follow_continuation(path: str, sid: str, hint_cwd: str = ""):
        seen = {sid}
        cur_p, cur_sid = path, sid
        for _ in range(12):
            next_sid = ""
            try:
                with open(cur_p, "rb") as f:
                    sz = os.fstat(f.fileno()).st_size
                    f.seek(max(0, sz - 16384))
                    tail = f.read(16384)
                if b"continued-in" not in tail:
                    break
                for ch in reversed(tail.split(b"\n")):
                    if b"continued-in" not in ch:
                        continue
                    try:
                        obj = json.loads(ch.decode("utf-8", errors="replace"))
                        if obj.get("type") == "continued-in" and obj.get("continuedInSessionId"):
                            next_sid = str(obj["continuedInSessionId"]).strip()
                            break
                    except Exception:
                        continue
            except Exception:
                break
            if not next_sid or next_sid in seen:
                break
            seen.add(next_sid)
            cand = os.path.join(os.path.dirname(cur_p), f"{next_sid}.jsonl")
            if not os.path.isfile(cand):
                cand = locate_by_id(next_sid, hint_cwd)
            if not cand or not os.path.isfile(cand):
                break
            cur_p, cur_sid = cand, next_sid
        return cur_p, cur_sid

    # 0. Local-only manual pin (if user clicked a candidate for this terminal incarnation)
    pinned = verify_pinned_path(fp, proj_root)
    if pinned:
        sid = os.path.basename(pinned)[:-6]
        pinned, sid = follow_continuation(pinned, sid, cwd)
        return {"path": pinned, "sessionId": sid, "sessionTitle": "", "binding": "verified", "reason": "local_pin"}

    # 1. Exact PID session registry (~/.claude/sessions/<pid>.json across full fg/ancestor/root-child tree)
    for cpid in process_tree_pids(pid, root_pid):
        reg_path = os.path.expanduser(f"~/.claude/sessions/{cpid}.json")
        if os.path.isfile(reg_path):
            try:
                with open(reg_path, "r", encoding="utf-8", errors="replace") as f:
                    rec = json.load(f)
                sid = str(rec.get("sessionId") or "").strip()
                rcwd = norm_path(rec.get("cwd") or "")
                if sid:
                    p = locate_by_id(sid, rcwd)
                    if p:
                        p, sid = follow_continuation(p, sid, rcwd)
                        return {
                            "path": p,
                            "sessionId": sid,
                            "sessionTitle": str(rec.get("name") or "").strip(),
                            "binding": "verified",
                            "reason": "claude_pid_registry",
                        }
            except Exception:
                pass

    # 2. Explicit argv session ID (`--session-id`, `--resume`, or `claude attach <id-prefix>`)
    arg_sid = parse_argv_value(argv, ("--session-id", "--resume", "-r"))
    if arg_sid and (UUID_RE.match(arg_sid) or len(arg_sid) >= 16):
        p = locate_by_id(arg_sid, cwd)
        if p:
            p, arg_sid = follow_continuation(p, arg_sid, cwd)
            return {"path": p, "sessionId": arg_sid, "sessionTitle": "", "binding": "verified", "reason": "claude_argv_id"}
    for i, tok in enumerate(argv[:-1]):
        if tok == "attach":
            pref = str(argv[i + 1]).strip()
            p = locate_by_id(pref, cwd) or locate_by_prefix(pref)
            if p:
                sid = os.path.basename(p)[:-6]
                p, sid = follow_continuation(p, sid, cwd)
                return {"path": p, "sessionId": sid, "sessionTitle": "", "binding": "verified", "reason": "claude_argv_attach"}

    # 3. Conservative heuristic in exact encoded cwd directory
    if not cwd or not os.path.isdir(proj_root):
        return {"path": None, "binding": "unbound", "reason": "claude_no_cwd"}
    cand_dirs = []
    for enc in (cwd.replace("/", "-"), re.sub(r"[/_. ]", "-", cwd)):
        d = os.path.join(proj_root, enc)
        if os.path.isdir(d) and d not in cand_dirs:
            cand_dirs.append(d)
    files = []
    for d in cand_dirs:
        for p in glob.glob(os.path.join(d, "*.jsonl")):
            if os.path.basename(p).startswith("agent-"):
                continue
            try:
                mt = int(os.path.getmtime(p) * 1000)
                files.append((mt, p))
            except Exception:
                pass
    if not files:
        return {"path": None, "binding": "unbound", "reason": "claude_no_files"}
    files.sort(reverse=True)
    if len(files) == 1:
        p = files[0][1]
        return {"path": p, "sessionId": os.path.basename(p)[:-6], "sessionTitle": "", "binding": "tentative", "reason": "claude_sole_cwd"}
    # Require clear recency gap (>= 120s) or strong status_ms match without tie
    top_mt, top_p = files[0]
    sec_mt = files[1][0]
    if status_ms > 0:
        d0 = abs(top_mt - status_ms)
        d1 = abs(sec_mt - status_ms)
        if d0 <= 60_000 and d1 > d0 + 90_000:
            return {"path": top_p, "sessionId": os.path.basename(top_p)[:-6], "sessionTitle": "", "binding": "tentative", "reason": "claude_status_time"}
    if top_mt - sec_mt >= 120_000 and (created_ms <= 0 or top_mt >= created_ms - 300_000):
        return {"path": top_p, "sessionId": os.path.basename(top_p)[:-6], "sessionTitle": "", "binding": "tentative", "reason": "claude_recent_unique"}
    cands = [
        {"sessionId": os.path.basename(p)[:-6], "path": p, "label": preview_first_user(p, "claude") or os.path.basename(p)[:-6][:12], "updatedAt": mt}
        for mt, p in files[:5]
    ]
    return {"path": None, "binding": "unbound", "reason": "claude_ambiguous", "candidates": cands}


def read_pi_session_name(path: str) -> str:
    """Quick tail scan (last 16 KiB) for latest Pi `session_info.name`."""
    try:
        with open(path, "rb") as f:
            sz = os.fstat(f.fileno()).st_size
            f.seek(max(0, sz - 16384))
            tail = f.read(16384)
        if b"session_info" not in tail:
            return ""
        for ch in reversed(tail.split(b"\n")):
            if b"session_info" not in ch:
                continue
            try:
                o = json.loads(ch.decode("utf-8", errors="replace"))
                if o.get("type") == "session_info" and o.get("name"):
                    return str(o["name"]).strip()
            except Exception:
                continue
    except Exception:
        pass
    return ""


def bind_pi(fp: dict):
    argv = [str(x) for x in (fp.get("argv") or [])]
    if "--no-session" in argv:
        return {"path": None, "binding": "unbound", "reason": "pi_no_session"}
    cwd = norm_path(fp.get("cwd") or "")
    status_ms = int(fp.get("statusMs") or 0)
    pid = fp.get("pid")
    sess_root = os.path.expanduser("~/.pi/agent/sessions")
    if not os.path.isdir(sess_root):
        return {"path": None, "binding": "unbound", "reason": "pi_no_root"}

    def find_by_uuid(uid: str):
        if not uid:
            return None
        for p in glob.glob(os.path.join(sess_root, "*", f"*{uid}*.jsonl")):
            hdr = read_first_json(p)
            if hdr and hdr.get("type") == "session" and str(hdr.get("id") or "") == uid:
                return p
        return None

    # 0. Local-only manual pin (zero remote intrusion)
    pinned = verify_pinned_path(fp, sess_root)
    if pinned:
        hdr = read_first_json(pinned) or {}
        return {"path": pinned, "sessionId": str(hdr.get("id") or os.path.basename(pinned)[:-6]), "sessionTitle": "", "binding": "verified", "reason": "local_pin"}

    # 1. Explicit `--session` / `--session-id` (NEVER `--resume` or `--fork` as direct path!)
    arg_s = parse_argv_value(argv, ("--session", "--session-id"))
    if arg_s:
        exp = os.path.expanduser(arg_s)
        if os.path.isfile(exp):
            hdr = read_first_json(exp) or {}
            return {"path": exp, "sessionId": str(hdr.get("id") or os.path.basename(exp)[:-6]), "sessionTitle": "", "binding": "verified", "reason": "pi_argv_path"}
        p = find_by_uuid(arg_s)
        if p:
            return {"path": p, "sessionId": arg_s, "sessionTitle": "", "binding": "verified", "reason": "pi_argv_id"}

    # 2. CWD-verified candidates (must verify header.cwd literally!)
    if not cwd:
        return {"path": None, "binding": "unbound", "reason": "pi_no_cwd"}
    encoded = "--" + cwd.lstrip("/").replace("/", "-") + "--"
    enc_dir = os.path.join(sess_root, encoded)
    search_dirs = [enc_dir] if os.path.isdir(enc_dir) else [d for d in glob.glob(os.path.join(sess_root, "*")) if os.path.isdir(d)]
    raw_files = []
    for d in search_dirs:
        for p in glob.glob(os.path.join(d, "*.jsonl")):
            try:
                raw_files.append((int(os.path.getmtime(p) * 1000), p))
            except Exception:
                pass
    raw_files.sort(reverse=True)
    matched = []
    for mt, p in raw_files[:35]:
        hdr = read_first_json(p)
        if not hdr or hdr.get("type") != "session":
            continue
        if norm_path(hdr.get("cwd") or "") == cwd:
            cts = parse_iso_ms(hdr.get("timestamp"))
            parent_sess = norm_path(hdr.get("parentSession") or "")
            matched.append((mt, cts, p, str(hdr.get("id") or os.path.basename(p)[:-6]), parent_sess))
    if not matched:
        return {"path": None, "binding": "unbound", "reason": "pi_no_cwd_match"}
    if len(matched) == 1:
        _, _, p, sid, _ = matched[0]
        return {"path": p, "sessionId": sid, "sessionTitle": "", "binding": "tentative", "reason": "pi_sole_cwd"}

    # 2b. Zero-intrusion `--fork <source>` parentSession header match!
    fork_src = norm_path(parse_argv_value(argv, ("--fork",)))
    if fork_src:
        fork_hits = [(mt, p, sid) for mt, _, p, sid, ps in matched if ps and ps == fork_src]
        if len(fork_hits) == 1:
            return {"path": fork_hits[0][1], "sessionId": fork_hits[0][2], "sessionTitle": "", "binding": "verified", "reason": "pi_fork_parent"}

    # 3. Zero-intrusion process launch time match (header.timestamp ≈ pi process start ±15s)
    pstart = process_start_ms(pid)
    if pstart > 0:
        near = sorted([(abs(cts - pstart), p, sid) for _, cts, p, sid, _ in matched if cts > 0], key=lambda x: x[0])
        if near and near[0][0] <= 15_000 and (len(near) == 1 or near[1][0] >= near[0][0] + 45_000):
            return {"path": near[0][1], "sessionId": near[0][2], "sessionTitle": "", "binding": "tentative", "reason": "pi_proc_start"}

    # 4. Session name match (`--name` / tabName / title vs `session_info.name`)
    arg_name = parse_argv_value(argv, ("--name",))
    name_hints = []
    for raw_h in (arg_name, str(fp.get("tabName") or ""), str(fp.get("title") or "")):
        h = re.sub(r"^(?:π\s*[-·]\s*|pi\s*[-·]\s*)", "", raw_h.strip().lower()).strip()
        if h and len(h) >= 2 and h not in ("pi", "π", "terminal", "shell") and not h.startswith(("/", "~")):
            if h not in name_hints:
                name_hints.append(h)
    if name_hints:
        name_hits = []
        for mt, _, p, sid, _ in matched[:15]:
            sname = read_pi_session_name(p).lower()
            if not sname:
                continue
            if any(h == sname or h in sname or sname in h for h in name_hints):
                name_hits.append((mt, p, sid, sname))
        if len(name_hits) == 1:
            return {"path": name_hits[0][1], "sessionId": name_hits[0][2], "sessionTitle": name_hits[0][3], "binding": "tentative", "reason": "pi_session_name"}

    # 5. Status recency / clear active winner
    top_mt, _, top_p, top_sid, _ = matched[0]
    sec_mt = matched[1][0]
    if status_ms > 0 and abs(top_mt - status_ms) <= 60_000 and abs(sec_mt - status_ms) > abs(top_mt - status_ms) + 90_000:
        return {"path": top_p, "sessionId": top_sid, "sessionTitle": "", "binding": "tentative", "reason": "pi_status_time"}
    if top_mt - sec_mt >= 120_000:
        return {"path": top_p, "sessionId": top_sid, "sessionTitle": "", "binding": "tentative", "reason": "pi_recent_unique"}
    cands = [
        {
            "sessionId": sid,
            "path": p,
            "label": read_pi_session_name(p) or preview_first_user(p, "pi") or sid[:12],
            "updatedAt": mt,
        }
        for mt, _, p, sid, _ in matched[:5]
    ]
    return {"path": None, "binding": "unbound", "reason": "pi_ambiguous", "candidates": cands}


def decode_file_uri(uri: str) -> str:
    if not uri:
        return ""
    u = str(uri).strip()
    if u.startswith("file://"):
        parsed = urllib.parse.urlparse(u)
        return norm_path(urllib.parse.unquote(parsed.path))
    return norm_path(u)


def bind_antigravity(fp: dict):
    root = os.path.expanduser("~/.gemini/antigravity-cli")
    brain_root = os.path.join(root, "brain")
    if not os.path.isdir(brain_root):
        return {"path": None, "binding": "unbound", "reason": "agy_no_root"}
    argv = [str(x) for x in (fp.get("argv") or [])]
    labels = fp.get("labels") if isinstance(fp.get("labels"), dict) else {}
    cwd = norm_path(fp.get("cwd") or "")
    status_ms = int(fp.get("statusMs") or 0)
    pid = fp.get("pid")
    root_pid = fp.get("rootPid")

    def resolve_agy_uuid(uid: str):
        if not uid or not UUID_RE.match(uid):
            return None
        tp = os.path.join(brain_root, uid, ".system_generated", "logs", "transcript.jsonl")
        return tp if os.path.isfile(tp) else None

    # 0. Local-only manual pin (zero remote intrusion)
    pinned = verify_pinned_path(fp, brain_root)
    if pinned:
        cid = os.path.basename(os.path.dirname(os.path.dirname(os.path.dirname(pinned))))
        return {"path": pinned, "sessionId": cid, "sessionTitle": "", "binding": "verified", "reason": "local_pin"}

    # 1. Zero-intrusion live process FD inspection across full fg/ancestor/root-child tree: `presence/<uuid>.lock`
    fd_paths = open_fd_paths(process_tree_pids(pid, root_pid))
    lock_ids = []
    db_ids = []
    for fdp in fd_paths:
        m = re.search(r"/presence/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.lock$", fdp)
        if m and m.group(1) not in lock_ids:
            lock_ids.append(m.group(1))
        m2 = re.search(r"/conversations/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.db", fdp)
        if m2 and m2.group(1) not in db_ids:
            db_ids.append(m2.group(1))
    if len(lock_ids) == 1:
        tp = resolve_agy_uuid(lock_ids[0])
        if tp:
            return {"path": tp, "sessionId": lock_ids[0], "sessionTitle": "", "binding": "verified", "reason": "agy_presence_lock"}
    if len(db_ids) == 1:
        tp = resolve_agy_uuid(db_ids[0])
        if tp:
            return {"path": tp, "sessionId": db_ids[0], "sessionTitle": "", "binding": "verified", "reason": "agy_conv_db_fd"}

    # 2. Explicit `--conversation=<uuid>` / `--conversation <uuid>` or bare UUID in argv/labels
    arg_cid = parse_argv_value(argv, ("--conversation", "--conversation-id", "-c"))
    if arg_cid:
        tp = resolve_agy_uuid(arg_cid)
        if tp:
            return {"path": tp, "sessionId": arg_cid, "sessionTitle": "", "binding": "verified", "reason": "agy_argv_conv"}
    for tok in argv + list(labels.values()):
        s = str(tok or "").strip()
        tp = resolve_agy_uuid(s)
        if tp:
            return {"path": tp, "sessionId": s, "sessionTitle": "", "binding": "verified", "reason": "agy_explicit_id"}

    # 2. Read-only SQLite query strictly scoped to workspace_uris matching cwd
    db_path = os.path.join(root, "conversation_summaries.db")
    if not os.path.isfile(db_path):
        return {"path": None, "binding": "unbound", "reason": "agy_no_db"}

    rows = []
    for uri_q in (f"file:{db_path}?mode=ro", f"file:{db_path}?mode=ro&immutable=1"):
        try:
            conn = sqlite3.connect(uri_q, uri=True, timeout=0.6)
            rows = conn.execute(
                "SELECT conversation_id, title, last_modified_time, workspace_uris "
                "FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT 120"
            ).fetchall()
            conn.close()
            break
        except Exception:
            rows = []

    raw_hints = [str(fp.get("title") or ""), str(fp.get("tabName") or "")]
    hints = []
    for h in raw_hints:
        h2 = re.sub(r"^(?:herdr\s*[-·]\s*|antigravity\s*[-·]?\s*|agy\s*[-·]?\s*)", "", h.strip().lower()).strip()
        if not h2 or len(h2) < 2 or h2 in ("antigravity", "agy", "terminal", "shell") or h2.startswith(("/", "~")):
            continue
        if h2 not in hints:
            hints.append(h2)

    exact_cands = []
    parent_cands = []
    for cid, ctitle, _mod_t, uris in rows:
        tp = os.path.join(brain_root, str(cid), ".system_generated", "logs", "transcript.jsonl")
        if not os.path.isfile(tp):
            continue
        try:
            uri_list = json.loads(uris) if isinstance(uris, str) and uris.strip().startswith("[") else [uris]
        except Exception:
            uri_list = [uris]
        ws_paths = [decode_file_uri(u) for u in (uri_list or []) if u]
        is_exact = bool(cwd and any(wp == cwd for wp in ws_paths))
        is_rel = bool(cwd and not is_exact and any(wp and (cwd.startswith(wp + "/") or wp.startswith(cwd + "/")) for wp in ws_paths))
        if cwd and not is_exact and not is_rel:
            continue

        low_t = str(ctitle or "").strip().lower()
        comp_t = re.sub(r"[\s\-_·/]+", "", low_t)
        score = 0
        for h in hints:
            comp_h = re.sub(r"[\s\-_·/]+", "", h)
            if low_t and (h == low_t or (comp_h and comp_h == comp_t)):
                score = max(score, 120)
            elif low_t and (h in low_t or low_t in h or (comp_h and comp_t and (comp_h in comp_t or comp_t in comp_h))):
                score = max(score, 80)
        mt = int(os.path.getmtime(tp) * 1000)
        item = (score, mt, str(cid), str(ctitle or "").strip(), tp)
        if is_exact or not cwd:
            exact_cands.append(item)
        else:
            parent_cands.append(item)

    cands = exact_cands if exact_cands else parent_cands
    if not cands:
        return {"path": None, "binding": "unbound", "reason": "agy_no_workspace_match"}

    cands.sort(key=lambda x: (x[0], x[1]), reverse=True)
    top = cands[0]
    if len(cands) == 1:
        return {"path": top[4], "sessionId": top[2], "sessionTitle": top[3], "binding": "tentative", "reason": "agy_sole_workspace"}
    sec = cands[1]
    # Strong title winner
    if top[0] >= 80 and top[0] >= sec[0] + 30:
        return {"path": top[4], "sessionId": top[2], "sessionTitle": top[3], "binding": "tentative", "reason": "agy_title_match"}
    # If the window has a specific non-generic title hint that matched NOTHING, never hijack another titled session
    if hints and top[0] == 0 and top[3]:
        pick = [{"sessionId": x[2], "path": x[4], "label": x[3] or preview_first_user(x[4], "antigravity") or x[2][:12], "updatedAt": x[1]} for x in cands[:5]]
        return {"path": None, "binding": "unbound", "reason": "agy_title_mismatch", "candidates": pick}
    # Clear recency winner matched to status_ms
    if top[0] == sec[0] and status_ms > 0 and abs(top[1] - status_ms) <= 120_000 and abs(sec[1] - status_ms) > abs(top[1] - status_ms) + 120_000:
        return {"path": top[4], "sessionId": top[2], "sessionTitle": top[3], "binding": "tentative", "reason": "agy_status_time"}
    if top[0] == sec[0] and top[1] - sec[1] >= 180_000:
        return {"path": top[4], "sessionId": top[2], "sessionTitle": top[3], "binding": "tentative", "reason": "agy_recent_unique"}
    pick = [{"sessionId": x[2], "path": x[4], "label": x[3] or preview_first_user(x[4], "antigravity") or x[2][:12], "updatedAt": x[1]} for x in cands[:5]]
    return {"path": None, "binding": "unbound", "reason": "agy_ambiguous", "candidates": pick}


# ---------------- Canonical Tool + Event Parsing ----------------

def tool_category(name: str) -> str:
    n = (name or "").strip().lower()
    if n in READ_TOOLS:
        return "read"
    if n in EDIT_TOOLS:
        return "edit"
    if n in EXEC_TOOLS:
        return "exec"
    return "other"


def unwrap_arg_str(v) -> str:
    if not isinstance(v, str):
        return ""
    s = v.strip()
    # AGY transcript exports JSON-quoted string values inside `args` dicts (e.g. '"/path/to/file"')
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        try:
            u = json.loads(s)
            if isinstance(u, str):
                s = u.strip()
        except Exception:
            s = s[1:-1].strip()
    return s


def extract_tool_path(args) -> str:
    if not isinstance(args, dict):
        return ""
    for k in ("Path", "path", "file_path", "TargetFile", "target_file", "notebook_path"):
        v = unwrap_arg_str(args.get(k))
        if v:
            return v
    return ""


def summarize_tool_call(name: str, args, cwd: str) -> dict:
    nm = str(name or "tool").strip()
    cat = tool_category(nm)
    fpath = extract_tool_path(args)
    cmd = ""
    summary = ""
    if isinstance(args, dict):
        for k in ("CommandLine", "command", "cmd"):
            v = unwrap_arg_str(args.get(k))
            if v:
                cmd = v.splitlines()[0]
                break
        if fpath:
            summary = rel_path(fpath, cwd)
        elif cmd:
            summary = cmd
        else:
            for k in ("query", "Query", "url", "Url", "Pattern", "pattern", "Description", "toolSummary"):
                v = unwrap_arg_str(args.get(k))
                if v:
                    summary = v.splitlines()[0]
                    break
    elif isinstance(args, str) and args.strip():
        summary = unwrap_arg_str(args).splitlines()[0]
    if len(summary) > 58:
        summary = summary[:57] + "…"
    return {
        "name": nm,
        "cat": cat,
        "path": fpath,
        "cmd": cmd,
        "summary": summary,
        "status": "pending",  # ok | error | pending | unpaired
        "pairing": "exact",   # exact | inferred | unpaired
        "errorText": "",
        "output": "",
        "gitCommit": "",
    }


def extract_text_from_result(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for b in content:
            if isinstance(b, dict) and isinstance(b.get("text"), str):
                parts.append(b["text"])
            elif isinstance(b, str):
                parts.append(b)
        return "\n".join(parts)
    if isinstance(content, dict):
        for k in ("stdout", "output", "text", "content"):
            if isinstance(content.get(k), str):
                return content[k]
    return ""


def parse_claude_objs(objs: list, cwd: str):
    events = []
    model = ""
    seen_assistant_blocks = {}  # msg_id -> set of block keys
    tool_by_id = {}

    for o in objs:
        if not isinstance(o, dict):
            continue
        if o.get("isMeta") or o.get("isSidechain"):
            continue
        ts = parse_iso_ms(o.get("timestamp"))
        typ = o.get("type")

        if typ == "assistant":
            msg = o.get("message") or {}
            if msg.get("model"):
                model = str(msg.get("model"))
            mid = str(msg.get("id") or o.get("uuid") or "")
            seen = seen_assistant_blocks.setdefault(mid, set()) if mid else set()
            content = msg.get("content")
            texts = []
            if isinstance(content, str) and content.strip():
                if "str" not in seen:
                    seen.add("str")
                    texts.append(content)
            elif isinstance(content, list):
                for idx, blk in enumerate(content):
                    if not isinstance(blk, dict):
                        continue
                    bt = blk.get("type")
                    if bt == "tool_use":
                        tid = str(blk.get("id") or f"idx:{idx}")
                        key = f"tu:{tid}"
                        if key in seen:
                            continue
                        seen.add(key)
                        tl = summarize_tool_call(blk.get("name"), blk.get("input"), cwd)
                        tl["id"] = tid
                        tl["ts"] = ts
                        tool_by_id[tid] = tl
                        events.append({"role": "tool", "ts": ts, "tool": tl})
                    elif bt == "text" and isinstance(blk.get("text"), str) and blk["text"].strip():
                        txt = blk["text"].strip()
                        key = f"tx:{idx}:{hash(txt[:120])}"
                        if key in seen:
                            continue
                        seen.add(key)
                        texts.append(txt)
            if texts:
                events.append({"role": "agent", "ts": ts, "text": "\n".join(texts)})

        elif typ == "user":
            msg = o.get("message") or {}
            content = msg.get("content")
            tur = o.get("toolUseResult")
            git_commit = ""
            if isinstance(tur, dict):
                gop = tur.get("gitOperation")
                if isinstance(gop, dict):
                    csha = str(gop.get("commit") or gop.get("hash") or "").strip()
                    if re.match(r"^[0-9a-f]{7,40}$", csha):
                        git_commit = csha[:7]

            user_texts = []
            if isinstance(content, str):
                cleaned = CLAUDE_CMD_BLOCK_RE.sub("", content).strip()
                if cleaned:
                    user_texts.append(cleaned)
            elif isinstance(content, list):
                for blk in content:
                    if not isinstance(blk, dict):
                        continue
                    bt = blk.get("type")
                    if bt == "tool_result":
                        tid = str(blk.get("tool_use_id") or "")
                        tl = tool_by_id.get(tid)
                        if tl:
                            out = extract_text_from_result(blk.get("content"))
                            is_err = bool(blk.get("is_error"))
                            tl["status"] = "error" if is_err else "ok"
                            tl["output"] = out[:1200]
                            if is_err:
                                tl["errorText"] = clean_text(out, 90)
                            if git_commit and not is_err:
                                tl["gitCommit"] = git_commit
                    elif bt == "text" and isinstance(blk.get("text"), str):
                        cleaned = CLAUDE_CMD_BLOCK_RE.sub("", blk["text"]).strip()
                        if cleaned:
                            user_texts.append(cleaned)
            if user_texts:
                events.append({"role": "user", "ts": ts, "text": "\n".join(user_texts)})

    return events, model, ""


def parse_pi_objs(objs: list, cwd: str):
    # Reconstruct active branch via parentId tree when ids exist
    by_id = {}
    last_node = None
    session_title = ""
    model = ""
    for o in objs:
        if not isinstance(o, dict):
            continue
        if o.get("type") == "session_info" and o.get("name"):
            session_title = str(o.get("name")).strip()
        if o.get("type") == "model_change" and o.get("modelId"):
            model = str(o.get("modelId"))
        oid = o.get("id")
        if oid:
            by_id[oid] = o
            last_node = o

    if last_node and len(by_id) >= 2:
        chain = []
        cur = last_node
        seen = set()
        while cur and cur.get("id") not in seen:
            seen.add(cur.get("id"))
            chain.append(cur)
            pid = cur.get("parentId")
            cur = by_id.get(pid) if pid else None
        chain.reverse()
        ordered = chain
    else:
        ordered = objs

    events = []
    tool_by_id = {}
    for o in ordered:
        if not isinstance(o, dict):
            continue
        if o.get("type") == "model_change" and o.get("modelId"):
            model = str(o.get("modelId"))
        if o.get("type") != "message":
            continue
        ts = parse_iso_ms(o.get("timestamp"))
        msg = o.get("message") or {}
        role = msg.get("role")
        content = msg.get("content")

        if role == "user":
            txt = extract_text_from_result(content).strip()
            if txt:
                events.append({"role": "user", "ts": ts, "text": txt})
        elif role == "assistant":
            texts = []
            if isinstance(content, str) and content.strip():
                texts.append(content)
            elif isinstance(content, list):
                for blk in content:
                    if not isinstance(blk, dict):
                        continue
                    bt = blk.get("type")
                    if bt == "toolCall":
                        tid = str(blk.get("id") or "")
                        tl = summarize_tool_call(blk.get("name"), blk.get("arguments"), cwd)
                        tl["id"] = tid
                        tl["ts"] = ts
                        if tid:
                            tool_by_id[tid] = tl
                        events.append({"role": "tool", "ts": ts, "tool": tl})
                    elif bt == "text" and isinstance(blk.get("text"), str) and blk["text"].strip():
                        texts.append(blk["text"])
            if texts:
                events.append({"role": "agent", "ts": ts, "text": "\n".join(texts)})
        elif role == "toolResult":
            tid = str(msg.get("toolCallId") or "")
            tl = tool_by_id.get(tid)
            if tl:
                out = extract_text_from_result(content)
                is_err = bool(msg.get("isError"))
                tl["status"] = "error" if is_err else "ok"
                tl["output"] = out[:1200]
                if is_err:
                    tl["errorText"] = clean_text(out, 90)

    return events, model, session_title


def parse_antigravity_objs(objs: list, cwd: str):
    events = []
    model = ""
    pending_batch = []
    generic_buf = []

    def settle_batch():
        nonlocal pending_batch, generic_buf
        if not pending_batch:
            generic_buf = []
            return
        # Only infer 1-to-1 ordered pairing when batch counts match cleanly
        if len(generic_buf) == len(pending_batch):
            for tl, g in zip(pending_batch, generic_buf):
                st = str(g.get("status") or "").upper()
                g_err = g.get("error")
                content = str(g.get("content") or "")
                is_err = st in ("ERROR", "CANCELED", "FAILED") or bool(g_err)
                # Catch `run_command` nonzero exit even when AGY status == DONE
                if not is_err and tl["cat"] == "exec":
                    m = AGY_EXIT_RE.search(content)
                    if m and int(m.group(1)) != 0:
                        is_err = True
                tl["pairing"] = "inferred"
                tl["output"] = content[:1200]
                if st == "RUNNING":
                    tl["status"] = "pending"
                elif is_err:
                    tl["status"] = "error"
                    tl["errorText"] = clean_text(str(g_err or content), 90)
                else:
                    tl["status"] = "ok"
        else:
            for tl in pending_batch:
                if tl["status"] == "pending":
                    tl["pairing"] = "unpaired"
                    tl["status"] = "unpaired"
        pending_batch = []
        generic_buf = []

    def extract_agy_user(raw: str) -> str:
        if not raw:
            return ""
        reqs = re.findall(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", raw, re.DOTALL)
        parts = reqs if reqs else [raw]
        out = []
        for p in parts:
            # Strip <hc ...>...</hc> while preserving any user text beside it
            s = HC_BLOCK_RE.sub("", p).strip()
            if s:
                out.append(s)
        return "\n".join(out).strip()

    for o in objs:
        if not isinstance(o, dict):
            continue
        ts = parse_iso_ms(o.get("created_at"))
        if o.get("model"):
            model = str(o.get("model"))
        typ = o.get("type")

        if typ == "USER_INPUT":
            settle_batch()
            ut = extract_agy_user(o.get("content") or "")
            if ut and not ut.startswith("/name "):
                events.append({"role": "user", "ts": ts, "text": ut})
        elif typ == "PLANNER_RESPONSE":
            tcs = o.get("tool_calls") or []
            if tcs:
                settle_batch()
                batch = []
                for tc in tcs:
                    if not isinstance(tc, dict):
                        continue
                    # Critical: AGY exports `args`, NOT `arguments`!
                    t_args = tc.get("args") if "args" in tc else tc.get("arguments")
                    tl = summarize_tool_call(tc.get("name"), t_args, cwd)
                    tl["ts"] = ts
                    batch.append(tl)
                    events.append({"role": "tool", "ts": ts, "tool": tl})
                pending_batch = batch
                generic_buf = []
            content = o.get("content") or ""
            if isinstance(content, str) and content.strip():
                if not tcs:
                    settle_batch()
                events.append({"role": "agent", "ts": ts, "text": content})
        elif typ == "GENERIC":
            if pending_batch:
                generic_buf.append(o)

    # Settle final batch ONLY if complete; otherwise keep single in-flight tool as `pending`
    if pending_batch and len(generic_buf) == len(pending_batch):
        settle_batch()
    elif pending_batch and len(generic_buf) > 0:
        for tl in pending_batch:
            tl["pairing"] = "unpaired"
            tl["status"] = "unpaired"

    return events, model, ""


# ---------------- Turn Collapse, Tool Grouping, Episode & Artifacts ----------------

def group_tools_for_ui(tools: list) -> list:
    grouped = []
    for tl in tools:
        is_read_ok = tl.get("cat") == "read" and tl.get("status") != "error"
        if is_read_ok and grouped and grouped[-1].get("kind") == "read_group":
            g = grouped[-1]
            g["count"] += 1
            if tl.get("summary") and len(g["_items"]) < 3 and tl["summary"] not in g["_items"]:
                g["_items"].append(tl["summary"])
            g["summary"] = ", ".join(g["_items"])
            continue
        if is_read_ok:
            s = tl.get("summary") or ""
            grouped.append({
                "kind": "read_group",
                "name": "read/search",
                "count": 1,
                "status": "ok",
                "summary": s,
                "_items": [s] if s else [],
            })
        else:
            grouped.append({
                "kind": tl.get("cat") or "other",
                "name": tl.get("name") or "tool",
                "count": 1,
                "status": tl.get("status") or "ok",
                "pairing": tl.get("pairing") or "exact",
                "summary": tl.get("summary") or "",
                "errorText": tl.get("errorText") or "",
            })
    for g in grouped:
        g.pop("_items", None)
    # Keep errors + most recent items within 12-item UI budget
    if len(grouped) > 12:
        errs = [g for g in grouped[:-10] if g.get("status") == "error"][:2]
        grouped = errs + grouped[-(12 - len(errs)) :]
    return grouped


def collapse_turns(raw_events: list):
    turns = []
    pending_tools = []
    pending_ts = 0

    def flush_orphan(ref_ts: int):
        nonlocal pending_tools, pending_ts
        if not pending_tools:
            return
        if turns and turns[-1]["role"] == "agent":
            turns[-1]["_rawTools"].extend(pending_tools)
            if ref_ts and ref_ts > turns[-1]["endTs"]:
                turns[-1]["endTs"] = ref_ts
        else:
            turns.append({
                "role": "agent",
                "kind": "reply",
                "ts": pending_ts or ref_ts,
                "endTs": ref_ts or pending_ts,
                "text": f"执行了 {len(pending_tools)} 项操作",
                "fullText": "",
                "_rawTools": list(pending_tools),
            })
        pending_tools = []
        pending_ts = 0

    for ev in raw_events:
        role = ev.get("role")
        ts = ev.get("ts") or 0
        if role == "tool":
            if not pending_ts and ts:
                pending_ts = ts
            pending_tools.append(ev["tool"])
            continue
        if role == "user":
            flush_orphan(ts)
            txt = clean_text(ev.get("text", ""), 180)
            full = clean_multiline(ev.get("text", ""), 520)
            if not txt:
                continue
            turns.append({
                "role": "user",
                "kind": "user",
                "ts": ts,
                "endTs": ts,
                "text": txt,
                "fullText": full,
                "_rawTools": [],
            })
            continue
        if role == "agent":
            txt = clean_text(ev.get("text", ""), 190)
            full = clean_multiline(ev.get("text", ""), 560)
            tools = list(pending_tools)
            start_ts = pending_ts if (pending_ts and (not ts or pending_ts < ts)) else ts
            pending_tools = []
            pending_ts = 0
            if not txt and tools:
                pending_tools = tools
                pending_ts = start_ts
                continue
            if not txt:
                continue
            kind = "asked" if looks_like_question(full or txt) else "reply"
            if turns and turns[-1]["role"] == "agent":
                prev = turns[-1]
                prev["text"] = txt
                prev["fullText"] = full
                prev["kind"] = kind
                prev["endTs"] = max(prev["endTs"], ts)
                prev["_rawTools"].extend(tools)
            else:
                turns.append({
                    "role": "agent",
                    "kind": kind,
                    "ts": start_ts or ts,
                    "endTs": ts or start_ts,
                    "text": txt,
                    "fullText": full,
                    "_rawTools": tools,
                })

    if pending_tools:
        last_tool_ts = max((t.get("ts") or 0 for t in pending_tools), default=0)
        flush_orphan(last_tool_ts or pending_ts)

    return turns


def find_episode_start(turns: list, hit_bof: bool):
    if not turns:
        return 0, hit_bof
    ep_idx = 0
    found_gap = False
    for i in range(len(turns) - 1, 0, -1):
        cur_ts = turns[i].get("ts") or 0
        prev_ts = turns[i - 1].get("endTs") or turns[i - 1].get("ts") or 0
        if cur_ts > 0 and prev_ts > 0 and (cur_ts - prev_ts) >= EPISODE_GAP_MS:
            ep_idx = i
            found_gap = True
            break
    return ep_idx, (found_gap or hit_bof)


def extract_verified_artifacts(episode_turns: list, cwd: str) -> list:
    files = []
    seen_files = set()
    commits = []
    seen_commits = set()
    urls = []
    seen_urls = set()

    # Scan newest-first across current episode paired successful tools ONLY
    for t in reversed(episode_turns):
        for tl in reversed(t.get("_rawTools") or []):
            if tl.get("status") != "ok":
                continue
            cat = tl.get("cat")
            if cat == "edit" and tl.get("path"):
                rp = rel_path(tl["path"], cwd)
                if rp and rp not in seen_files:
                    seen_files.add(rp)
                    files.append({"kind": "file", "label": os.path.basename(rp) or rp, "detail": rp, "value": rp})
            if tl.get("gitCommit") and tl["gitCommit"] not in seen_commits:
                sha = tl["gitCommit"]
                seen_commits.add(sha)
                commits.append({"kind": "commit", "label": sha, "value": sha})
            if cat == "exec":
                cmd = tl.get("cmd") or ""
                out = tl.get("output") or ""
                if "git commit" in cmd:
                    m = COMMIT_OUT_RE.search(out)
                    if m:
                        sha = m.group(1)[:7]
                        if sha not in seen_commits:
                            seen_commits.add(sha)
                            commits.append({"kind": "commit", "label": sha, "value": sha})
                for m in URL_RE.finditer(out):
                    u = m.group(0).rstrip(".,;:!?`\"'）】>》")
                    if len(u) < 10 or "file://" in u or "127.0.0.1:0" in u or "example.com" in u or u.endswith(".git"):
                        continue
                    # Ignore bare low-port host:port noise (e.g. 127.0.0.1:25)
                    pm = re.search(r"^(?:https?://)?(?:localhost|127\.0\.0\.1):(\d+)", u)
                    if pm and int(pm.group(1)) < 80:
                        continue
                    norm_u = u if u.startswith("http") else f"http://{u}"
                    if norm_u not in seen_urls:
                        seen_urls.add(norm_u)
                        lbl = re.sub(r"^https?://", "", norm_u)
                        if len(lbl) > 30:
                            lbl = lbl[:29] + "…"
                        urls.append({"kind": "url", "label": lbl, "value": norm_u})

    # Top 3 modified files + up to 2 commits + up to 2 URLs
    return files[:3] + commits[:2] + urls[:2]


def compact_snippet(raw: str, max_len: int) -> str:
    s = clean_text(raw, max_len * 2)
    # Strip markdown table separators/cells and decorative dashes for crisp brief drafts
    s = re.sub(r"\|[-:\s|]+\|", " ", s)
    s = re.sub(r"\s*\|\s*", " · ", s)
    s = re.sub(r"\s+", " ", s).strip(" ·-")
    if len(s) > max_len:
        return s[: max_len - 1].rstrip() + "…"
    return s


def pick_focus_slice(episode_turns: list) -> list:
    """Keep the brief anchored on recent active work when a continuous chat runs for hours."""
    if len(episode_turns) <= RECENT_FOCUS_TURNS:
        return episode_turns
    last_ts = episode_turns[-1].get("endTs") or episode_turns[-1].get("ts") or 0
    first_ts = episode_turns[0].get("ts") or 0
    if not last_ts or (last_ts - first_ts) <= RECENT_FOCUS_WINDOW_MS:
        return episode_turns
    cutoff = last_ts - RECENT_FOCUS_WINDOW_MS
    start = len(episode_turns) - RECENT_FOCUS_TURNS
    for i in range(len(episode_turns) - 1, -1, -1):
        ts = episode_turns[i].get("ts") or 0
        if ts and ts < cutoff and (len(episode_turns) - i) >= 6:
            start = i + 1
            break
    # Prefer starting on a user turn within the recent window
    for j in range(start, len(episode_turns)):
        if episode_turns[j].get("role") == "user":
            return episode_turns[j:]
    return episode_turns[start:]


def build_brief(episode_turns: list, episode_start_known: bool, active_tool, fp: dict, session_title: str) -> dict:
    status = str(fp.get("status") or "idle")
    status_msg = str(fp.get("statusMsg") or "").strip()
    block_kind = str(fp.get("blockKind") or "").strip()

    focus_turns = pick_focus_slice(episode_turns)
    first_user = next((t for t in focus_turns if t["role"] == "user"), None) or next((t for t in episode_turns if t["role"] == "user"), None)
    goal = compact_snippet(first_user["text"], 56) if first_user else compact_snippet(session_title or str(fp.get("tabName") or fp.get("title") or "当前会话"), 56)

    last_agent = next((t for t in reversed(focus_turns) if t["role"] == "agent" and t.get("fullText")), None)
    last_any_agent = next((t for t in reversed(focus_turns) if t["role"] == "agent"), None)
    last_user = next((t for t in reversed(focus_turns) if t["role"] == "user"), None)

    if status == "working" and active_tool:
        asum = f" · {active_tool['summary']}" if active_tool.get("summary") else ""
        now_text = compact_snippet(f"执行中：{active_tool['name']}{asum}", 68)
    elif status == "working" and last_any_agent and not last_any_agent.get("fullText") and last_any_agent.get("toolsCount"):
        now_text = f"执行中 · 已调用 {last_any_agent['toolsCount']} 项工具"
    elif last_agent:
        now_text = compact_snippet(last_agent["text"], 68)
    elif last_any_agent:
        now_text = compact_snippet(last_any_agent["text"], 68)
    elif status_msg:
        now_text = compact_snippet(status_msg, 68)
    else:
        now_text = "会话已就绪，等待下一步输出"

    next_urgent = False
    if status in ("blocked", "error"):
        next_urgent = True
        if block_kind == "permission" and active_tool:
            asum = f" {active_tool['summary']}" if active_tool.get("summary") else ""
            next_text = compact_snippet(f"待批准：{active_tool['name']}{asum}", 62)
        elif status_msg:
            next_text = compact_snippet(status_msg, 62)
        elif last_agent and last_agent.get("kind") == "asked":
            next_text = compact_snippet(last_agent["text"], 62)
        else:
            next_text = "等待你的确认或处理"
    elif status == "working":
        if last_user and (not last_agent or (last_user.get("ts") or 0) >= (last_agent.get("ts") or 0)):
            next_text = compact_snippet(f"正在处理：{last_user['text']}", 62)
        else:
            next_text = "Agent 正在持续执行中…"
    elif last_agent and last_agent.get("kind") == "asked":
        next_urgent = True
        ft = last_agent.get("fullText") or last_agent.get("text") or ""
        q_lines = [ln.strip() for ln in ft.splitlines() if "?" in ln or "？" in ln]
        next_text = compact_snippet(q_lines[-1] if q_lines else last_agent["text"], 62)
    else:
        next_text = "当前阶段已收敛，可继续下达新指令"

    ep_ts = focus_turns[0].get("ts") or 0 if focus_turns else 0
    return {
        "goal": goal,
        "now": now_text,
        "next": next_text,
        "urgent": next_urgent,
        "episodeStartTs": ep_ts,
        "episodeStartKnown": episode_start_known if len(focus_turns) == len(episode_turns) else True,
        "focusSliced": len(focus_turns) < len(episode_turns),
    }


def load_and_parse(adapter: str, path: str, cwd: str, max_turns: int, fp: dict, bound: dict):
    ident = file_identity(path)
    if is_unchanged(ident, fp):
        return {
            "ok": True,
            "unchanged": True,
            "source": adapter,
            "binding": bound["binding"],
            "bindingReason": bound["reason"],
            "sessionId": bound.get("sessionId") or "",
            "fileIdentity": ident,
        }

    # Bounded backwards expansion up to 2 MiB to locate the 2-hour Episode boundary
    win = TAIL_CHUNK
    objs = []
    hit_bof = False
    turns = []
    ep_idx = 0
    ep_known = False
    model = ""
    stitle = bound.get("sessionTitle") or ""

    while True:
        objs, hit_bof, ident = read_jsonl_window(path, win)
        if adapter == "claude":
            events, model, t2 = parse_claude_objs(objs, cwd)
        elif adapter == "pi":
            events, model, t2 = parse_pi_objs(objs, cwd)
        else:
            events, model, t2 = parse_antigravity_objs(objs, cwd)
        if t2:
            stitle = t2
        turns = collapse_turns(events)
        ep_idx, ep_known = find_episode_start(turns, hit_bof)
        if ep_known or win >= MAX_BACK_BYTES or hit_bof:
            break
        win = min(MAX_BACK_BYTES, win * 2)

    ep_turns = turns[ep_idx:] if turns else []
    artifacts = extract_verified_artifacts(ep_turns, cwd)

    # Detect latest unambiguous unclosed tool for live working/permission display
    active_tool = None
    if turns and turns[-1]["role"] == "agent":
        raw_t = turns[-1].get("_rawTools") or []
        pend = [x for x in raw_t if x.get("status") == "pending"]
        if len(pend) == 1:
            active_tool = {"name": pend[0]["name"], "summary": pend[0]["summary"]}

    # Finalize counts BEFORE UI capping
    final_turns = []
    for i, t in enumerate(turns[-max_turns:]):
        raw_tools = t.pop("_rawTools", [])
        errors_count = sum(1 for x in raw_tools if x.get("status") == "error")
        ts = t.get("ts") or 0
        end_ts = t.get("endTs") or ts
        t["id"] = f"t-{i}-{ts}"
        t["durationSec"] = max(0, int((end_ts - ts) / 1000)) if ts and end_ts >= ts else 0
        t["toolsCount"] = len(raw_tools)
        t["errorsCount"] = errors_count
        t["tools"] = group_tools_for_ui(raw_tools)
        final_turns.append(t)

    # Re-slice episode_turns after pop? We already computed artifacts; build_brief doesn't need _rawTools
    brief = build_brief(ep_turns, ep_known, active_tool, fp, stitle)
    updated_at = max((t.get("endTs") or t.get("ts") or 0 for t in final_turns), default=int(ident["mtimeNs"] // 1_000_000))
    started_at = brief.get("episodeStartTs") or (final_turns[0]["ts"] if final_turns else 0)

    return {
        "ok": True,
        "unchanged": False,
        "source": adapter,
        "binding": bound["binding"],
        "bindingReason": bound["reason"],
        "sessionId": bound.get("sessionId") or "",
        "sessionTitle": stitle,
        "model": model,
        "startedAt": started_at,
        "updatedAt": updated_at,
        "fileIdentity": ident,
        "activeTool": active_tool,
        "brief": brief,
        "turns": final_turns,
        "artifacts": artifacts,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--fingerprint-json", default="{}")
    ap.add_argument("--max-turns", type=int, default=24)
    args = ap.parse_args()

    try:
        fp = json.loads(args.fingerprint_json or "{}")
        if not isinstance(fp, dict):
            fp = {}
    except Exception:
        fp = {}

    adapter = detect_adapter(fp)
    if not adapter:
        print(json.dumps({
            "ok": True,
            "unchanged": False,
            "source": "shell",
            "binding": "unsupported",
            "bindingReason": "plain_shell",
            "sessionId": "",
            "turns": [],
            "artifacts": [],
            "brief": None,
        }, ensure_ascii=False))
        return

    if adapter == "claude":
        bound = bind_claude(fp)
    elif adapter == "pi":
        bound = bind_pi(fp)
    else:
        bound = bind_antigravity(fp)

    if not bound.get("path"):
        print(json.dumps({
            "ok": True,
            "unchanged": False,
            "source": adapter,
            "binding": "unbound",
            "bindingReason": bound.get("reason") or "not_found",
            "sessionId": "",
            "turns": [],
            "artifacts": [],
            "candidates": bound.get("candidates") or [],
            "brief": None,
        }, ensure_ascii=False))
        return

    cwd = norm_path(fp.get("cwd") or "")
    out = load_and_parse(adapter, bound["path"], cwd, args.max_turns, fp, bound)
    print(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        sys.exit(1)
