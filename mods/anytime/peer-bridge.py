#!/usr/bin/env python3
"""
Anytime — Native HC Reverse & Cross-Node Peer Bridge Engine.

Enables ANY node X in A's SSH/HC reachability tree to natively discover and use ANY
other node Y as a full-capability temporary HC machine (`hc machine add --temp --via ...`),
even when intermediate firewalls completely block inbound connections from X to B or A:
  - B -> A (e.g. `company` natively discovers `This Mac`)
  - C -> A (e.g. `cloud-dev` behind `company` natively discovers `This Mac`)
  - C -> B / B -> C / C1 -> C2 (cross-node peering orchestrated through Hub A)

Key invariants:
1. Full native HC functionality on X (`hc ls`, `hc read`, `hc send`, `hc run`, `hc exec`,
   `hc file read/write`) via byte-transparent bridging to `hc connect` on Y.
2. Zero SSH keys copied to X, zero firewall edits, zero pathname `.sock` residue
   (uses kernel-allocated `127.0.0.1` loopback TCP ports).
3. Automatic device removal on disconnect / TTL / unexpected drop:
   - Normal disconnect immediately closes bridge sockets, removes the temporary machine
     from X (`hc machine rm <alias>`), and terminates sidecar SSH processes.
   - An inline watchdog on X (tied to the reverse SSH channel's stdin EOF + optional TTL)
     automatically runs `hc machine rm <alias>` on X even if A loses Wi-Fi or crashes.
4. Hardened local Hub Daemon on A:
   - Inode-verified `fcntl.flock` singleton (`hub.lock` + `hub.start.lock`), `0600` PID,
     `lstat`-before-`chmod`, zero leftover artifacts on shutdown, 60s idle auto-exit.
   - Per-link 256-bit `ANYTIME_HC_AUTH` handshake verified with constant-time `hmac.compare_digest`
     before spawning `hc connect` on Y (blocks unauthorized local processes on X/B).
   - Pre-thread connection budget + atomic cancellation barrier (`revoke_epoch` + `_setup_done`
     + `_teardown_lock` + `_server_running`) preventing split-brain, orphan listeners, or
     `socketserver.shutdown()` deadlocks.
"""

import argparse
import base64
import fcntl
import hmac
import json
import os
import re
import secrets
import select
import shlex
import shutil
import signal
import socket
import socketserver
import stat
import subprocess
import sys
import tempfile
import threading
import time


STATE_DIR = os.environ.get("ANYTIME_PEER_STATE_DIR") or os.path.join(
    os.environ.get("XDG_RUNTIME_DIR") or os.path.join(os.path.expanduser("~"), ".cache"),
    "anytime-peers",
)
CONTROL_SOCK = os.path.join(STATE_DIR, "hub.sock")
PID_FILE = os.path.join(STATE_DIR, "hub.pid")

MAX_TTL_SEC = 28800  # up to 8 hours when timed; 0/None = stay until manually disconnected
MIN_TTL_SEC = 30
MAX_CONCURRENT_SESSIONS = 8
MAX_AUTH_FAILURES = 10
MAX_RPC_BYTES = 512 * 1024
HANDSHAKE_TIMEOUT_SEC = 8.0
DAEMON_IDLE_EXIT_SEC = 60
SSH_ALLOC_TIMEOUT_SEC = 18

HC_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_.-]{0,31}$")
TERM_ID_RE = re.compile(r"^t[0-9a-z]+$")
SSH_TARGET_RE = re.compile(
    r"^(ssh://)?([A-Za-z0-9._-]+@)?(\[[0-9A-Fa-f:]+\]|[A-Za-z0-9._-]+)(:[0-9]{1,5})?$"
)
ALLOC_PORT_RE = re.compile(r"Allocated port (\d+) for remote forward", re.IGNORECASE)


REDACT_AUTH_RE = re.compile(r"ANYTIME_HC_AUTH\s+\S+")
REDACT_VIA_TOKEN_RE = re.compile(
    r"(base64\.b64decode\([^)]*\)\)?[\"']?\s+\d+\s+)(['\"]?)[A-Za-z0-9_-]{16,}\2"
)


def redact_secrets(text, tokens=()):
    if text is None:
        return None
    out = str(text)
    for tok in tokens:
        if tok and isinstance(tok, str):
            out = out.replace(tok, "[REDACTED]")
    out = REDACT_AUTH_RE.sub("ANYTIME_HC_AUTH [REDACTED]", out)
    out = REDACT_VIA_TOKEN_RE.sub(r"\1[REDACTED]", out)
    return out


def write_all(fd: int, data: bytes) -> int:
    view = memoryview(data)
    written = 0
    total = len(view)
    while written < total:
        n = os.write(fd, view[written:])
        if n <= 0:
            raise OSError("short zero-byte write")
        written += n
    return written


def ensure_private_dir(path: str) -> None:
    """Validate before mutating: never follow or chmod a symlinked state directory."""
    if os.path.lexists(path):
        st = os.lstat(path)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            raise RuntimeError(f"Unsafe state directory (symlink or non-dir): {path}")
        if hasattr(os, "getuid") and st.st_uid != os.getuid():
            raise RuntimeError(f"State directory not owned by current user: {path}")
        os.chmod(path, 0o700)
        return

    parent = os.path.dirname(os.path.abspath(path))
    if parent and parent != path and not os.path.lexists(parent):
        os.makedirs(parent, mode=0o700, exist_ok=True)
    if parent and os.path.lexists(parent):
        pst = os.lstat(parent)
        if stat.S_ISLNK(pst.st_mode) or not stat.S_ISDIR(pst.st_mode):
            raise RuntimeError(f"Unsafe parent for state directory: {parent}")

    try:
        os.mkdir(path, 0o700)
    except FileExistsError:
        pass

    st = os.lstat(path)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        raise RuntimeError(f"Unsafe state directory after creation: {path}")
    if hasattr(os, "getuid") and st.st_uid != os.getuid():
        raise RuntimeError(f"State directory ownership mismatch: {path}")
    os.chmod(path, 0o700)


def open_private_file(path: str, flags: int, mode: int = 0o600) -> int:
    no_follow = getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(path, flags | no_follow, mode)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise RuntimeError(f"Expected regular file: {path}")
        os.fchmod(fd, mode)
        return fd
    except Exception:
        os.close(fd)
        raise


def acquire_flock_safe(lock_path: str, nonblocking: bool = False) -> int:
    flags = fcntl.LOCK_EX | (fcntl.LOCK_NB if nonblocking else 0)
    while True:
        fd = open_private_file(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(fd, flags)
            st_fd = os.fstat(fd)
            try:
                st_path = os.lstat(lock_path)
            except FileNotFoundError:
                os.close(fd)
                continue
            if st_fd.st_dev == st_path.st_dev and st_fd.st_ino == st_path.st_ino:
                return fd
            os.close(fd)
        except Exception:
            os.close(fd)
            raise


def release_flock_and_unlink(fd: int, lock_path: str) -> None:
    try:
        st_fd = os.fstat(fd)
        try:
            st_path = os.lstat(lock_path)
            if st_fd.st_dev == st_path.st_dev and st_fd.st_ino == st_path.st_ino:
                os.unlink(lock_path)
        except OSError:
            pass
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError:
            pass
        try:
            os.close(fd)
        except OSError:
            pass


def atomic_write_private_file(path: str, content: bytes, mode: int = 0o600) -> None:
    parent = os.path.dirname(path) or "."
    fd, tmp_path = tempfile.mkstemp(prefix=".anytime-tmp-", dir=parent)
    committed = False
    try:
        os.fchmod(fd, mode)
        write_all(fd, content)
        os.fsync(fd)
        os.close(fd)
        fd = -1
        os.replace(tmp_path, path)
        committed = True
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        if not committed:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def is_valid_hc_name(name: str) -> bool:
    if not isinstance(name, str) or not HC_NAME_RE.match(name):
        return False
    if TERM_ID_RE.match(name):
        return False
    return True


def normalize_alias(raw: str) -> str:
    s = re.sub(r"[^a-z0-9_.-]+", "-", str(raw or "").lower())
    s = re.sub(r"^[^a-z0-9]+", "", s)
    s = re.sub(r"-+", "-", s).strip("-_.")
    s = s[:32]
    if not is_valid_hc_name(s):
        return ""
    return s


def find_hc_bin() -> str:
    env_path = os.environ.get("PATH", "")
    extra = [os.path.expanduser("~/.local/bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]
    search_path = os.pathsep.join([p for p in [env_path, *extra] if p])
    found = shutil.which("hc", path=search_path)
    if found:
        return found
    fallback = os.path.expanduser("~/.local/bin/hc")
    if os.path.isfile(fallback) and os.access(fallback, os.X_OK):
        return fallback
    raise RuntimeError("hc binary not found on PATH or ~/.local/bin/hc")


def parse_ssh_target(raw: str):
    if not isinstance(raw, str):
        raise ValueError("SSH target must be a string")
    s = raw.strip()
    if not s or len(s) > 256 or s.startswith("-"):
        raise ValueError(f"Invalid SSH target: {raw!r}")
    if not SSH_TARGET_RE.match(s):
        raise ValueError(f"Disallowed characters in SSH target: {raw!r}")
    if s.startswith("ssh://"):
        rest = s[6:]
        if not rest or rest.startswith("-") or "/" in rest:
            raise ValueError(f"Malformed ssh:// target: {raw!r}")
        return s, None
    if "/" in s:
        raise ValueError(f"Slash not allowed outside ssh:// URI: {raw!r}")

    user_part = ""
    host_port = s
    if "@" in s:
        user_part, host_port = s.split("@", 1)
        user_part += "@"
        if not host_port or "@" in host_port:
            raise ValueError(f"Malformed user@host target: {raw!r}")

    port = None
    if host_port.startswith("["):
        if "]:" in host_port:
            host_only, port_str = host_port.split("]:", 1)
            host_only = host_only[1:]
            port = port_str
        elif host_port.endswith("]"):
            host_only = host_port[1:-1]
        else:
            raise ValueError(f"Malformed IPv6 target: {raw!r}")
    elif host_port.count(":") == 1:
        host_only, port = host_port.split(":", 1)
    else:
        host_only = host_port

    if not host_only or host_only.startswith("-"):
        raise ValueError(f"Invalid hostname in target: {raw!r}")

    port_num = None
    if port is not None:
        if not port.isdigit():
            raise ValueError(f"Non-numeric port in target: {raw!r}")
        port_num = int(port)
        if port_num < 1 or port_num > 65535:
            raise ValueError(f"Port out of range in target: {raw!r}")

    return f"{user_part}{host_only}", port_num


def parse_relay_via_target(target: str):
    if not isinstance(target, str):
        return None
    trimmed = target.strip()
    m = re.match(
        r"^(?:(?:~/\.local\/bin\/)?anytime-via)\s+([A-Za-z0-9._-]+)\s+([A-Za-z0-9._:@/\[\]-]+)$",
        trimmed,
    )
    if m:
        return {"jumpHint": m.group(1), "destTarget": m.group(2)}
    if "relay-ssh.sh" in trimmed:
        m2 = re.match(r"^'([^']*relay-ssh\.sh)'\s+'([^']+)'\s+'([^']+)'$", trimmed)
        if m2:
            return {"jumpHint": m2.group(2), "destTarget": m2.group(3)}
    return None


def list_hc_machines():
    hc_bin = find_hc_bin()
    res = subprocess.run([hc_bin, "machine", "ls", "--json"], capture_output=True, text=True, timeout=8)
    if res.returncode != 0:
        raise RuntimeError(f"hc machine ls failed: {(res.stderr or res.stdout).strip()[:200]}")
    return json.loads(res.stdout or "{}").get("machines") or []


def read_local_core_id():
    hc_bin = find_hc_bin()
    res = subprocess.run([hc_bin, "server", "status", "--json"], capture_output=True, text=True, timeout=8)
    if res.returncode != 0:
        return None
    try:
        return json.loads(res.stdout or "{}").get("core", {}).get("id")
    except Exception:
        return None


def resolve_node_route(machine_name, machines=None, transport_pref="auto"):
    if machine_name is None or str(machine_name).strip() in ("", "local", "this-computer"):
        return {
            "kind": "local",
            "name": "local",
            "state": "connected",
            "coreId": None,
            "session": None,
            "trustDisclosure": "local",
        }

    name = str(machine_name).strip()
    if not is_valid_hc_name(name):
        raise ValueError(f"Invalid machine name: {name!r}")

    if machines is None:
        machines = list_hc_machines()

    by_name = {m.get("name"): m for m in machines if isinstance(m, dict) and m.get("name")}
    m = by_name.get(name)
    if not m:
        raise ValueError(f"Unknown hc machine: {name}")

    state = m.get("state") or "unknown"
    core_id = m.get("id")
    session = m.get("session") or None

    if not m.get("via"):
        raw_target = (m.get("target") or "").strip()
        host, port = parse_ssh_target(raw_target)
        return {
            "kind": "direct",
            "name": name,
            "state": state,
            "coreId": core_id,
            "session": session,
            "target": raw_target,
            "host": host,
            "port": port,
            "trustDisclosure": "direct-ssh",
        }

    parsed = parse_relay_via_target(m.get("target") or "")
    if not parsed:
        raise ValueError(f"Unsupported custom --via route on machine {name!r}")

    jump_hint = parsed["jumpHint"]
    dest_target = parsed["destTarget"]
    dest_host, dest_port = parse_ssh_target(dest_target)

    jump_machine = None
    for cand in machines:
        if not isinstance(cand, dict) or cand.get("via"):
            continue
        if cand.get("name") == jump_hint or (cand.get("target") or "").strip() == jump_hint:
            jump_machine = cand
            break

    if jump_machine:
        jump_name = jump_machine["name"]
        jump_target = (jump_machine.get("target") or "").strip()
        jump_core_id = jump_machine.get("id")
    else:
        jump_name = jump_hint
        jump_target = jump_hint
        jump_core_id = None

    jump_host, jump_port = parse_ssh_target(jump_target)
    kind = "proxyjump" if transport_pref == "proxyjump" else "nested"
    return {
        "kind": kind,
        "name": name,
        "state": state,
        "coreId": core_id,
        "session": session,
        "jumpName": jump_name,
        "jumpCoreId": jump_core_id,
        "jumpTarget": jump_target,
        "jumpHost": jump_host,
        "jumpPort": jump_port,
        "destTarget": dest_target,
        "destHost": dest_host,
        "destPort": dest_port,
        "trustDisclosure": "end-to-end-proxyjump" if kind == "proxyjump" else "nested-via-jump",
    }


def ssh_base_args(*, no_cmd: bool = False, port=None, exit_on_forward_failure: bool = False, extra_opts=None):
    args = [
        "ssh",
        "-T",
        "-e",
        "none",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=10",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "ForwardAgent=no",
        "-o",
        "ForwardX11=no",
        "-o",
        "ControlMaster=no",
        "-o",
        "ControlPath=none",
        "-o",
        "ClearAllForwardings=no",
        "-o",
        "UpdateHostKeys=no",
    ]
    if exit_on_forward_failure:
        args.extend(["-o", "ExitOnForwardFailure=yes"])
    if no_cmd:
        args.append("-N")
    if port:
        args.extend(["-p", str(port)])
    if extra_opts:
        args.extend(extra_opts)
    return args


def build_agent_probe_sh() -> str:
    return (
        'if [ -z "${SSH_AUTH_SOCK:-}" ] || ! ssh-add -l >/dev/null 2>&1; then '
        'for _s in /var/run/com.apple.launchd.*/Listeners /private/tmp/com.apple.launchd.*/Listeners '
        '"${XDG_RUNTIME_DIR:-/nonexistent}/ssh-agent.socket" /tmp/ssh-*/agent.*; do '
        'if [ -S "$_s" ] && SSH_AUTH_SOCK="$_s" ssh-add -l >/dev/null 2>&1; then '
        'export SSH_AUTH_SOCK="$_s"; break; fi; done; fi'
    )


def build_provider_hc_connect_argv(route: dict):
    """Build local subprocess argv that speaks `hc connect` directly over stdin/stdout on provider Y."""
    kind = route["kind"]
    sess_args = f" --session {shlex.quote(route['session'])}" if route.get("session") else ""
    remote_connect = (
        'p=$(command -v hc 2>/dev/null) || p="$HOME/.local/bin/hc"; '
        '[ -x "$p" ] || { echo "hc not found" >&2; exit 127; }; '
        f'exec "$p" connect{sess_args}'
    )
    if kind == "local":
        argv = [find_hc_bin(), "connect"]
        if route.get("session"):
            argv.extend(["--session", route["session"]])
        return argv

    if kind == "direct":
        args = ssh_base_args(port=route["port"])
        args.extend(["--", route["host"], f"exec /bin/sh -c {shlex.quote(remote_connect)}"])
        return args

    if kind == "proxyjump":
        jump_spec = f"{route['jumpHost']}:{route['jumpPort']}" if route["jumpPort"] else route["jumpHost"]
        args = ssh_base_args(port=route["destPort"], extra_opts=["-J", jump_spec])
        args.extend(["--", route["destHost"], f"exec /bin/sh -c {shlex.quote(remote_connect)}"])
        return args

    if kind == "nested":
        dest_port_arg = f"-p {route['destPort']} " if route["destPort"] else ""
        inner_ssh = (
            f"exec ssh -T -e none -o BatchMode=yes -o ConnectTimeout=10 "
            f"-o ServerAliveInterval=15 -o ServerAliveCountMax=3 "
            f"-o ForwardAgent=no -o ForwardX11=no -o ControlMaster=no -o ControlPath=none "
            f"-o UpdateHostKeys=no {dest_port_arg}-- "
            f"{shlex.quote(route['destHost'])} {shlex.quote('exec /bin/sh -c ' + shlex.quote(remote_connect))}"
        )
        outer_cmd = f"exec /bin/sh -c {shlex.quote(build_agent_probe_sh() + '; ' + inner_ssh)}"
        args = ssh_base_args(port=route["jumpPort"])
        args.extend(["--", route["jumpHost"], outer_cmd])
        return args

    raise ValueError(f"Unsupported provider route kind: {kind}")


# ---------------------------------------------------------------------------
# Inline Remote Helpers (zero files written on B or C!)
# ---------------------------------------------------------------------------

# Executed by X's `hc` whenever X dials our temporary reverse peer machine (`--via`).
# Connects to X's loopback reverse port, sends the per-link 256-bit auth line, verifies OK,
# then passes raw stdin/stdout bytes untouched in both directions.
REMOTE_VIA_BRIDGE_PY = r"""
import os, socket, sys, threading
port = int(sys.argv[1])
token = sys.argv[2]
s = socket.create_connection(("127.0.0.1", port), timeout=10)
s.settimeout(10)
s.sendall(f"ANYTIME_HC_AUTH {token}\n".encode("ascii"))
ack = b""
while len(ack) < 3:
    c = s.recv(3 - len(ack))
    if not c:
        sys.exit(1)
    ack += c
if ack != b"OK\n":
    sys.exit(1)
s.settimeout(None)
in_fd = sys.stdin.fileno()
out_fd = sys.stdout.fileno()
def pump_in():
    try:
        while True:
            data = os.read(in_fd, 65536)
            if not data:
                break
            s.sendall(data)
    except OSError:
        pass
    finally:
        try:
            s.shutdown(socket.SHUT_WR)
        except OSError:
            pass
t = threading.Thread(target=pump_in, daemon=True)
t.start()
try:
    while True:
        data = s.recv(65536)
        if not data:
            break
        view = memoryview(data)
        done = 0
        while done < len(view):
            n = os.write(out_fd, view[done:])
            if n <= 0:
                raise OSError("short stdout write")
            done += n
except OSError:
    pass
finally:
    try:
        s.close()
    except OSError:
        pass
"""

# Inline watchdog running on X (direct 1-hop) or C (inner leg of 2-hop).
# Stays alive while stdin from A remains open (and before optional deadline_sec).
# Receives `ARM <alias> [owner_tag]` on stdin right before `hc machine add` registers <alias>;
# on stdin EOF / SIGTERM / TTL expiry, verifies ownership (when owner_tag is set) and runs
# `hc machine rm <alias>` on X once!
CONSUMER_WATCHDOG_PY = r"""
import json, os, select, shutil, signal, subprocess, sys, time

deadline_sec = int(sys.argv[1]) if len(sys.argv) > 1 else 0
deadline = (time.monotonic() + deadline_sec) if deadline_sec > 0 else None
armed_alias = None
armed_owner = None
patrol_enabled = False
next_patrol = None
PATROL_INTERVAL_SEC = 10.0
cleaned_once = False

def find_hc():
    p = shutil.which("hc")
    if p:
        return p
    fb = os.path.expanduser("~/.local/bin/hc")
    return fb if os.path.isfile(fb) and os.access(fb, os.X_OK) else None

def is_owned(entry, owner_tag):
    if not isinstance(entry, dict):
        return False
    if entry.get("via") is False:
        return False
    target = str(entry.get("target") or "")
    return bool(owner_tag) and (owner_tag in target)

def check_alias_removed():
    if not armed_alias or not armed_owner:
        return False
    hc_bin = find_hc()
    if not hc_bin:
        return False
    try:
        ls_res = subprocess.run(
            [hc_bin, "machine", "ls", "--json"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=6,
        )
        if ls_res.returncode != 0:
            return False
        items = json.loads(ls_res.stdout or "{}").get("machines") or []
        entry = next((m for m in items if isinstance(m, dict) and m.get("name") == armed_alias), None)
        if entry is None:
            return True
        return not is_owned(entry, armed_owner)
    except Exception:
        return False

def cleanup_alias():
    global cleaned_once
    if cleaned_once:
        return None
    cleaned_once = True
    if not armed_alias:
        return True
    hc_bin = find_hc()
    if not hc_bin:
        return False
    if armed_owner:
        try:
            ls_res = subprocess.run(
                [hc_bin, "machine", "ls", "--json"],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=8,
            )
            if ls_res.returncode != 0:
                return False
            items = json.loads(ls_res.stdout or "{}").get("machines") or []
            entry = next((m for m in items if isinstance(m, dict) and m.get("name") == armed_alias), None)
            if entry is None:
                return True
            if not is_owned(entry, armed_owner):
                return True
        except Exception:
            return False
    try:
        res = subprocess.run(
            [hc_bin, "machine", "rm", armed_alias, "--json"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=8,
        )
        return res.returncode == 0
    except Exception:
        return False

def on_sig(_s, _f):
    raise SystemExit(0)

signal.signal(signal.SIGTERM, on_sig)
signal.signal(signal.SIGINT, on_sig)
signal.signal(signal.SIGHUP, on_sig)

sys.stdout.write("ANYTIME_WATCHDOG_READY=1\n")
sys.stdout.flush()

stdin_fd = sys.stdin.fileno()
buf = b""
try:
    while True:
        now = time.monotonic()
        wait_to = 0.5
        if deadline is not None:
            rem = deadline - now
            if rem <= 0:
                break
            wait_to = min(wait_to, rem)
        if patrol_enabled and next_patrol is not None:
            if now >= next_patrol:
                next_patrol = now + PATROL_INTERVAL_SEC
                if check_alias_removed():
                    armed_alias = None
                    armed_owner = None
                    patrol_enabled = False
                    cleaned_once = True
                    sys.stdout.write("ANYTIME_WATCHDOG_PEER_GONE=1\n")
                    sys.stdout.flush()
                    break
            else:
                wait_to = min(wait_to, next_patrol - now)
        ready, _, _ = select.select([stdin_fd], [], [], max(0.05, wait_to))
        if stdin_fd in ready:
            chunk = os.read(stdin_fd, 4096)
            if not chunk:
                break
            buf += chunk
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                txt = line.decode("utf-8", errors="replace").strip()
                if txt.startswith("ARM "):
                    parts = txt[4:].strip().split(None, 1)
                    if parts and parts[0]:
                        armed_alias = parts[0]
                        armed_owner = parts[1].strip() if len(parts) > 1 else None
                        patrol_enabled = False
                        next_patrol = None
                        sys.stdout.write(f"ANYTIME_ARMED={armed_alias}\n")
                        sys.stdout.flush()
                elif txt == "COMMIT":
                    if armed_alias and armed_owner:
                        patrol_enabled = True
                        next_patrol = time.monotonic() + PATROL_INTERVAL_SEC
                elif txt == "DISARM":
                    armed_alias = None
                    armed_owner = None
                    patrol_enabled = False
                    next_patrol = None
                elif txt == "STOP":
                    raise SystemExit(0)
except SystemExit:
    pass
finally:
    rm_ok = cleanup_alias()
    if rm_ok is not None:
        sys.stdout.write(f"ANYTIME_WATCHDOG_CLEANED={1 if rm_ok else 0}\n")
        sys.stdout.flush()
"""

# Inline 2-hop supervisor on jump host B:
# Launches `ssh -R 127.0.0.1:0:127.0.0.1:<mid_port> C <CONSUMER_WATCHDOG_PY>`,
# relays `ANYTIME_REMOTE_PORT=<P_c>` and `ARM <alias>` straight between A and C,
# and tears down cleanly on stdin EOF or deadline so C's watchdog removes the machine!
NESTED_SUPERVISOR_PY = r"""
import os, re, select, shlex, signal, subprocess, sys, time

dest_host = sys.argv[1]
dest_port = sys.argv[2]
mid_port = int(sys.argv[3])
deadline_sec = int(sys.argv[4])
watchdog_code = sys.argv[5]

remote_cmd = f"exec python3 -u -c {shlex.quote(watchdog_code)} {shlex.quote(str(deadline_sec))}"
cmd = [
    "ssh", "-T", "-e", "none",
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=10",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-o", "ForwardAgent=no",
    "-o", "ForwardX11=no",
    "-o", "ControlMaster=no",
    "-o", "ControlPath=none",
    "-o", "ClearAllForwardings=no",
    "-o", "UpdateHostKeys=no",
    "-R", f"127.0.0.1:0:127.0.0.1:{mid_port}",
]
if dest_port:
    cmd.extend(["-p", dest_port])
cmd.extend(["--", dest_host, remote_cmd])

proc = subprocess.Popen(
    cmd,
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    start_new_session=True,
)

def finish_child():
    if proc.poll() is None:
        try:
            if proc.stdin and not proc.stdin.closed:
                proc.stdin.close()
        except OSError:
            pass
        # Give C's watchdog up to 9s to finish `hc machine rm` cleanly on EOF (weak-network resilient)
        # while forwarding any trailing stdout markers (e.g. ANYTIME_WATCHDOG_CLEANED=1) back to A.
        end_w = time.monotonic() + 9.0
        p_out = proc.stdout.fileno() if proc.stdout is not None else None
        tail_buf = b""
        while proc.poll() is None and time.monotonic() < end_w:
            if p_out is not None:
                try:
                    ready, _, _ = select.select([p_out], [], [], 0.1)
                except Exception:
                    ready = []
                if p_out in ready:
                    try:
                        chunk = os.read(p_out, 4096)
                    except OSError:
                        chunk = b""
                    if not chunk:
                        p_out = None
                    else:
                        tail_buf += chunk
                        while b"\n" in tail_buf:
                            ln, tail_buf = tail_buf.split(b"\n", 1)
                            sys.stdout.write(ln.decode("utf-8", errors="replace") + "\n")
                            sys.stdout.flush()
            else:
                time.sleep(0.05)
        if p_out is not None:
            try:
                rem = os.read(p_out, 8192)
                if rem:
                    tail_buf += rem
            except OSError:
                pass
        if tail_buf:
            for ln in tail_buf.decode("utf-8", errors="replace").splitlines():
                sys.stdout.write(ln + "\n")
            sys.stdout.flush()
        if proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except OSError:
                pass
            end_w2 = time.monotonic() + 1.5
            while proc.poll() is None and time.monotonic() < end_w2:
                time.sleep(0.05)
        if proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                pass
            try:
                proc.wait(timeout=1.0)
            except Exception:
                pass

def on_sig(_s, _f):
    finish_child()
    sys.stdout.write("ANYTIME_INNER_CLEANED=1\n")
    sys.stdout.flush()
    sys.exit(0)

signal.signal(signal.SIGTERM, on_sig)
signal.signal(signal.SIGINT, on_sig)
signal.signal(signal.SIGHUP, on_sig)

alloc_re = re.compile(r"Allocated port (\d+) for remote forward", re.IGNORECASE)
stdin_fd = sys.stdin.fileno()
out_fd = proc.stdout.fileno()
err_fd = proc.stderr.fileno()
err_buf = b""
out_buf = b""
allocated = None
deadline = (time.monotonic() + deadline_sec + 15) if deadline_sec > 0 else None
alloc_deadline = time.monotonic() + 16.0

try:
    while True:
        now = time.monotonic()
        if deadline is not None and now >= deadline:
            break
        if allocated is None and now >= alloc_deadline:
            break
        if proc.poll() is not None:
            break
        rlist = [stdin_fd]
        if out_fd is not None:
            rlist.append(out_fd)
        if err_fd is not None:
            rlist.append(err_fd)
        ready, _, _ = select.select(rlist, [], [], 0.25)
        if stdin_fd in ready:
            data = os.read(stdin_fd, 4096)
            if not data:
                break
            try:
                if proc.stdin and not proc.stdin.closed:
                    proc.stdin.write(data)
                    proc.stdin.flush()
            except OSError:
                break
        if err_fd is not None and err_fd in ready:
            chunk = os.read(err_fd, 4096)
            if not chunk:
                err_fd = None
            else:
                err_buf += chunk
                while b"\n" in err_buf:
                    line, err_buf = err_buf.split(b"\n", 1)
                    txt = line.decode("utf-8", errors="replace").strip()
                    m = alloc_re.search(txt)
                    if m and allocated is None:
                        allocated = int(m.group(1))
                        sys.stdout.write(f"ANYTIME_REMOTE_PORT={allocated}\n")
                        sys.stdout.flush()
                    elif txt:
                        sys.stderr.write(txt + "\n")
                        sys.stderr.flush()
        if out_fd is not None and out_fd in ready:
            chunk = os.read(out_fd, 4096)
            if not chunk:
                out_fd = None
            else:
                out_buf += chunk
                while b"\n" in out_buf:
                    line, out_buf = out_buf.split(b"\n", 1)
                    sys.stdout.write(line.decode("utf-8", errors="replace") + "\n")
                    sys.stdout.flush()
finally:
    finish_child()
    sys.stdout.write("ANYTIME_INNER_CLEANED=1\n")
    sys.stdout.flush()
"""


def wait_for_pattern(
    proc: subprocess.Popen,
    streams,
    pattern: re.Pattern,
    timeout_sec: float,
    label: str = "SSH reverse port allocation",
    cancel_check=None,
):
    """Wait across one or more pipes for `pattern` match; returns (match, diag_lines)."""
    deadline = time.monotonic() + timeout_sec
    fds = {s.fileno(): b"" for s in streams if s is not None}
    diag = []
    while time.monotonic() < deadline:
        if cancel_check is not None and cancel_check():
            raise RuntimeError(f"Cancelled while waiting for {label}")
        if proc.poll() is not None:
            for fd in list(fds.keys()):
                try:
                    rem = os.read(fd, 8192)
                    if rem:
                        fds[fd] += rem
                except OSError:
                    pass
                for ln in fds[fd].decode("utf-8", errors="replace").splitlines():
                    m = pattern.search(ln)
                    if m:
                        return m, diag
                    if ln.strip():
                        diag.append(ln.strip())
            raise RuntimeError(f"SSH sidecar exited early (code {proc.returncode}): {' | '.join(diag[-3:])}")
        rem_t = max(0.05, min(0.25, deadline - time.monotonic()))
        ready, _, _ = select.select(list(fds.keys()), [], [], rem_t)
        for fd in ready:
            chunk = os.read(fd, 4096)
            if not chunk:
                continue
            fds[fd] += chunk
            while b"\n" in fds[fd]:
                line, fds[fd] = fds[fd].split(b"\n", 1)
                txt = line.decode("utf-8", errors="replace").strip()
                m = pattern.search(txt)
                if m:
                    return m, diag
                if txt:
                    diag.append(txt)
    raise TimeoutError(f"Timed out waiting for {label}: {' | '.join(diag[-3:])}")


def terminate_proc_group(proc: subprocess.Popen, grace_sec: float = 2.0) -> bool:
    if proc is None or proc.poll() is not None:
        return True
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except OSError:
        try:
            proc.terminate()
        except OSError:
            pass
    end_t = time.monotonic() + grace_sec
    while proc.poll() is None and time.monotonic() < end_t:
        time.sleep(0.05)
    if proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            try:
                proc.kill()
            except OSError:
                pass
        try:
            proc.wait(timeout=1.0)
        except Exception:
            pass
    return proc.poll() is not None


# ---------------------------------------------------------------------------
# Local Loopback TCP -> `hc connect` Bridge Server on Hub A
# ---------------------------------------------------------------------------

class PeerBridgeTCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, link_record):
        self.link_record = link_record
        super().__init__(("127.0.0.1", 0), PeerBridgeHandler, bind_and_activate=False)
        with link_record._lock:
            if link_record._cancelled:
                try:
                    self.server_close()
                except Exception:
                    pass
                raise RuntimeError("peer link cancelled before bind")
            try:
                self.server_bind()
                self.server_activate()
            except Exception:
                try:
                    self.server_close()
                except Exception:
                    pass
                raise
            link_record.server = self
            link_record.hub_port = self.server_address[1]

    def process_request(self, request, client_address):
        rec = self.link_record
        try:
            request.settimeout(HANDSHAKE_TIMEOUT_SEC)
        except OSError:
            pass
        if not rec.register_session_socket(request):
            try:
                request.sendall(b"BUSY\n")
            except OSError:
                pass
            self.shutdown_request(request)
            return
        super().process_request(request, client_address)

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.link_record.unregister_session_socket(request)


class PeerBridgeHandler(socketserver.BaseRequestHandler):
    def handle(self):
        rec = self.server.link_record
        sock = self.request

        # 1. Read bounded single-line auth handshake under an absolute monotonic deadline
        deadline = time.monotonic() + HANDSHAKE_TIMEOUT_SEC
        buf = b""
        timed_out = False
        try:
            while b"\n" not in buf and len(buf) < 256:
                rem = deadline - time.monotonic()
                if rem <= 0:
                    timed_out = True
                    break
                sock.settimeout(rem)
                chunk = sock.recv(256 - len(buf))
                if not chunk:
                    break
                buf += chunk
        except socket.timeout:
            timed_out = True
        except OSError:
            return

        if timed_out or b"\n" not in buf:
            if timed_out or buf:
                auto_revoked = rec.record_auth_failure()
                if not timed_out and len(buf) >= 256:
                    try:
                        sock.sendall(b"NO\n")
                    except OSError:
                        pass
                if auto_revoked:
                    threading.Thread(target=rec.teardown, args=("disconnected",), daemon=True).start()
            return

        line_bytes, extra = buf.split(b"\n", 1)
        ok_auth = False
        try:
            line_str = line_bytes.decode("ascii")
            if line_str.startswith("ANYTIME_HC_AUTH "):
                cand = line_str[16:].strip().encode("ascii")
                want = rec.token.encode("ascii")
                ok_auth = hmac.compare_digest(cand, want)
        except UnicodeDecodeError:
            ok_auth = False

        if not ok_auth:
            auto_revoked = rec.record_auth_failure()
            try:
                sock.sendall(b"NO\n")
            except OSError:
                pass
            if auto_revoked:
                threading.Thread(target=rec.teardown, args=("disconnected",), daemon=True).start()
            return

        # 2. Spawn `hc connect` on provider Y under `_spawn_lock` barrier and acknowledge `OK\n`
        proc = None
        try:
            argv = build_provider_hc_connect_argv(rec.provider_route)
            with rec._spawn_lock:
                if not rec.is_admitting():
                    try:
                        sock.sendall(b"NO\n")
                    except OSError:
                        pass
                    return
                proc = subprocess.Popen(
                    argv,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    start_new_session=True,
                )
                with rec._lock:
                    if rec._cancelled:
                        cancelled_now = True
                    else:
                        rec._active_procs.add(proc)
                        cancelled_now = False
            if cancelled_now:
                terminate_proc_group(proc, grace_sec=0.3)
                try:
                    sock.sendall(b"NO\n")
                except OSError:
                    pass
                return
        except Exception:
            if proc is not None:
                terminate_proc_group(proc, grace_sec=0.3)
            try:
                sock.sendall(b"NO\n")
            except OSError:
                pass
            return

        try:
            sock.settimeout(None)
            sock.sendall(b"OK\n")
            assert proc.stdin is not None and proc.stdout is not None
            in_fd = proc.stdin.fileno()
            out_fd = proc.stdout.fileno()

            def pump_sock_to_child():
                try:
                    if extra:
                        write_all(in_fd, extra)
                        rec.add_bytes(len(extra))
                    while rec.is_admitting():
                        data = sock.recv(65536)
                        if not data:
                            break
                        write_all(in_fd, data)
                        rec.add_bytes(len(data))
                except (BrokenPipeError, ConnectionResetError, OSError):
                    pass
                finally:
                    try:
                        proc.stdin.close()
                    except OSError:
                        pass

            t_up = threading.Thread(target=pump_sock_to_child, daemon=True)
            t_up.start()

            while rec.is_admitting():
                data = os.read(out_fd, 65536)
                if not data:
                    break
                sock.sendall(data)
                rec.add_bytes(len(data))

            try:
                sock.shutdown(socket.SHUT_WR)
            except OSError:
                pass
            t_up.join(timeout=1.0)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            rec.unregister_session_proc(proc)
            terminate_proc_group(proc, grace_sec=0.8)


class PeerLinkRecord:
    def __init__(self, *, link_id: str, consumer_route: dict, provider_route: dict, alias: str, ttl_sec: int):
        self.link_id = link_id
        self.consumer_route = consumer_route
        self.provider_route = provider_route
        self.alias = alias
        self.token = secrets.token_urlsafe(32)  # Hub RAM-only; redacted from all public diagnostics

        self.created_at = time.time()
        self.created_mono = time.monotonic()
        self.ttl_sec = ttl_sec  # 0 = stay until manually disconnected
        self.expires_at_wall = (self.created_at + ttl_sec) if ttl_sec > 0 else None
        self.expires_at_mono = (self.created_mono + ttl_sec) if ttl_sec > 0 else None

        self.state = "connecting"  # connecting | active | disconnected | expired | failed
        self.cleanup_state = "pending"  # pending | cleaning | removed | unknown
        self.ended_at = None
        self.error = None

        self.sessions_total = 0
        self.bytes_relayed = 0
        self.auth_failures = 0

        self.server = None
        self.server_thread = None
        self._server_running = False
        self.hub_port = None
        self.remote_port = None
        self.mid_port = None
        self.remote_needs_cleanup = False
        self.watchdog_armed = False
        self.owner_tag = f"ANYTIME_PEER_ID={link_id}"

        self.watchdog_proc = None  # direct SSH (with -R + watchdog) OR nested B supervisor
        self.outer_proc = None  # outer A -> B `-R` when nested
        self._add_proc = None  # in-flight `hc exec ... machine add` subprocess

        self._spawn_lock = threading.Lock()
        self._lock = threading.Lock()
        self._teardown_lock = threading.Lock()
        self._active_sockets = set()
        self._active_procs = set()
        self._cancelled = False
        self._setup_done = False

    def is_expired_locked(self) -> bool:
        if self.ttl_sec <= 0:
            return False
        return time.time() >= self.expires_at_wall or time.monotonic() >= self.expires_at_mono

    def needs_teardown(self) -> bool:
        with self._lock:
            if not self._setup_done:
                return False
            return (
                self.server is not None
                or self.watchdog_proc is not None
                or self.outer_proc is not None
                or self._add_proc is not None
                or self.remote_needs_cleanup
                or self.cleanup_state == "pending"
            )

    def is_admitting(self) -> bool:
        trigger_teardown = False
        with self._lock:
            if self._cancelled or self.state not in ("connecting", "active"):
                return False
            if self.is_expired_locked():
                self.state = "expired"
                if self.ended_at is None:
                    self.ended_at = time.time()
                trigger_teardown = True
                admitted = False
            else:
                admitted = True
        if trigger_teardown:
            threading.Thread(target=self.teardown, args=("expired",), daemon=True).start()
        return admitted

    def register_session_socket(self, sock) -> bool:
        trigger_teardown = False
        with self._lock:
            if self._cancelled or self.state not in ("connecting", "active"):
                return False
            if self.is_expired_locked():
                self.state = "expired"
                if self.ended_at is None:
                    self.ended_at = time.time()
                trigger_teardown = True
                admitted = False
            elif len(self._active_sockets) >= MAX_CONCURRENT_SESSIONS:
                admitted = False
            else:
                self._active_sockets.add(sock)
                self.sessions_total += 1
                admitted = True
        if trigger_teardown:
            threading.Thread(target=self.teardown, args=("expired",), daemon=True).start()
        return admitted

    def unregister_session_socket(self, sock) -> None:
        with self._lock:
            self._active_sockets.discard(sock)

    def register_session_proc(self, proc) -> None:
        with self._lock:
            self._active_procs.add(proc)

    def unregister_session_proc(self, proc) -> None:
        with self._lock:
            self._active_procs.discard(proc)

    def add_bytes(self, n: int) -> None:
        with self._lock:
            self.bytes_relayed += n

    def record_auth_failure(self) -> bool:
        with self._lock:
            self.auth_failures += 1
            if self.auth_failures >= MAX_AUTH_FAILURES and self.state == "active":
                self.state = "disconnected"
                self._cancelled = True
                self.error = "auto-disconnected after repeated invalid handshakes"
                self.ended_at = time.time()
                return True
            return False

    def mark_cancelled_and_abort(self, final_state: str = "disconnected") -> None:
        # Lock order: mark `_cancelled` first, then acquire `_spawn_lock` as a barrier
        # so any in-progress `Popen` finishes attaching its child before revoke returns.
        with self._lock:
            self._cancelled = True
            if self.state in ("connecting", "active"):
                self.state = final_state
            if self.ended_at is None:
                self.ended_at = time.time()
        with self._spawn_lock:
            with self._lock:
                socks = list(self._active_sockets)
                procs = list(self._active_procs)
                add_proc = self._add_proc
        for s in socks:
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                s.close()
            except OSError:
                pass
        if add_proc is not None:
            terminate_proc_group(add_proc, grace_sec=0.3)
        for p in procs:
            terminate_proc_group(p, grace_sec=0.5)

    def _is_owned_machine_entry(self, entry) -> bool:
        if not isinstance(entry, dict):
            return False
        target = str(entry.get("target") or "")
        if self.owner_tag in target:
            return True
        if target:
            return False
        return False

    def _inspect_alias_on_consumer(self) -> str:
        """Return 'absent' | 'owned' | 'foreign' | 'unreachable' for `self.alias` on consumer."""
        try:
            hc_bin = find_hc_bin()
            ls_sh = (
                'p=$(command -v hc 2>/dev/null) || p="$HOME/.local/bin/hc"; '
                '[ -x "$p" ] || exit 127; '
                '"$p" machine ls --json'
            )
            res = subprocess.run(
                [hc_bin, "exec", "--on", self.consumer_route["name"], "--timeout", "10", "/bin/sh", "-c", ls_sh],
                capture_output=True,
                text=True,
                timeout=14,
            )
            if res.returncode != 0:
                return "unreachable"
            items = json.loads(res.stdout or "{}").get("machines") or []
            entry = next((m for m in items if isinstance(m, dict) and m.get("name") == self.alias), None)
            if entry is None:
                return "absent"
            return "owned" if self._is_owned_machine_entry(entry) else "foreign"
        except Exception:
            return "unreachable"

    def teardown(self, final_state: str = "disconnected") -> None:
        self.mark_cancelled_and_abort(final_state)
        with self._teardown_lock:
            with self._lock:
                has_res = (
                    self.server is not None
                    or self.watchdog_proc is not None
                    or self.outer_proc is not None
                    or self._add_proc is not None
                    or self.remote_needs_cleanup
                )
                if self.cleanup_state == "removed" and self._setup_done and not has_res:
                    return
                self.cleanup_state = "cleaning"

            # 1. Close local TCP bridge server (never hang shutdown() on an unstarted server!)
            with self._lock:
                srv = self.server
                srv_running = self._server_running
                srv_thread = self.server_thread
                self.server = None
                self._server_running = False
                self.server_thread = None
            if srv is not None:
                if srv_running and srv_thread is not None and srv_thread.is_alive():
                    try:
                        srv.shutdown()
                    except Exception:
                        pass
                    try:
                        srv_thread.join(timeout=2.0)
                    except Exception:
                        pass
                try:
                    srv.server_close()
                except Exception:
                    pass

            # 1b. Ensure any in-flight `hc machine add` subprocess is stopped before running rm
            with self._lock:
                add_proc = self._add_proc
                self._add_proc = None
            if add_proc is not None:
                terminate_proc_group(add_proc, grace_sec=0.5)

            # 2. Ownership-guarded explicit removal on consumer X: NEVER delete a foreign alias!
            with self._lock:
                need_remote_rm = self.remote_needs_cleanup and self.consumer_route["kind"] != "local"
            explicit_rm_ok = False
            disarm_watchdog = False
            if need_remote_rm:
                pre_status = self._inspect_alias_on_consumer()
                if pre_status in ("absent", "foreign"):
                    explicit_rm_ok = True
                    disarm_watchdog = True
                    with self._lock:
                        self.remote_needs_cleanup = False
                elif pre_status == "owned":
                    try:
                        hc_bin = find_hc_bin()
                        rm_sh = (
                            'p=$(command -v hc 2>/dev/null) || p="$HOME/.local/bin/hc"; '
                            '[ -x "$p" ] || exit 127; '
                            f'"$p" machine rm {shlex.quote(self.alias)} --json'
                        )
                        res = subprocess.run(
                            [hc_bin, "exec", "--on", self.consumer_route["name"], "--timeout", "10", "/bin/sh", "-c", rm_sh],
                            capture_output=True,
                            text=True,
                            timeout=14,
                        )
                        if res.returncode == 0:
                            explicit_rm_ok = True
                            disarm_watchdog = True
                            with self._lock:
                                self.remote_needs_cleanup = False
                    except Exception:
                        pass

            # 3. Signal watchdog on X/B via stdin EOF (triggers ownership-guarded backup cleanup) & reap sidecars
            watchdog_ok = True
            watchdog_rm_ok = False
            with self._lock:
                w_proc = self.watchdog_proc
                self.watchdog_proc = None
                was_armed = self.watchdog_armed and not disarm_watchdog
            if w_proc is not None:
                try:
                    if w_proc.stdin and not w_proc.stdin.closed:
                        if disarm_watchdog:
                            w_proc.stdin.write(b"DISARM\n")
                            w_proc.stdin.flush()
                        w_proc.stdin.close()
                except OSError:
                    pass
                if was_armed and w_proc.stdout is not None:
                    end_w = time.monotonic() + 9.0
                    buf = b""
                    fd = w_proc.stdout.fileno()
                    while time.monotonic() < end_w:
                        if w_proc.poll() is not None:
                            try:
                                buf += os.read(fd, 4096)
                            except OSError:
                                pass
                            break
                        ready, _, _ = select.select([fd], [], [], 0.15)
                        if fd in ready:
                            c = os.read(fd, 4096)
                            if not c:
                                break
                            buf += c
                            if b"ANYTIME_WATCHDOG_CLEANED=1" in buf:
                                watchdog_rm_ok = True
                                break
                            if b"ANYTIME_WATCHDOG_CLEANED=0" in buf:
                                break
                    if b"ANYTIME_WATCHDOG_CLEANED=1" in buf:
                        watchdog_rm_ok = True
                if not terminate_proc_group(w_proc, grace_sec=1.5 if was_armed else 0.5):
                    watchdog_ok = False

            outer_ok = True
            with self._lock:
                op = self.outer_proc
                self.outer_proc = None
            if op is not None:
                outer_ok = terminate_proc_group(op, grace_sec=1.5)

            # 4. Authoritatively verify OUR entry is absent on consumer before reporting `removed`
            rm_confirmed = True
            if need_remote_rm and self.remote_needs_cleanup:
                post_status = self._inspect_alias_on_consumer()
                if post_status in ("absent", "foreign"):
                    rm_confirmed = True
                    with self._lock:
                        self.remote_needs_cleanup = False
                elif post_status == "owned":
                    rm_confirmed = False
                else:
                    # Consumer unreachable to verify via `ls`: trust only explicit rc==0 or verified watchdog rm rc==0
                    rm_confirmed = explicit_rm_ok or watchdog_rm_ok
                    if rm_confirmed:
                        with self._lock:
                            self.remote_needs_cleanup = False

            with self._lock:
                if not self._setup_done:
                    self.cleanup_state = "cleaning"
                elif rm_confirmed and watchdog_ok and outer_ok and not self.remote_needs_cleanup:
                    self.cleanup_state = "removed"
                else:
                    self.cleanup_state = "unknown"

    def to_public_dict(self) -> dict:
        with self._lock:
            rem = None
            if self.ttl_sec > 0 and self.state == "active" and not self._cancelled:
                rem = max(0, int(min(self.expires_at_wall - time.time(), self.expires_at_mono - time.monotonic())))
            return {
                "linkId": self.link_id,
                "alias": self.alias,
                "consumer": {
                    "machine": self.consumer_route["name"],
                    "routeKind": self.consumer_route["kind"],
                    "jumpName": self.consumer_route.get("jumpName"),
                    "trustDisclosure": self.consumer_route["trustDisclosure"],
                },
                "provider": {
                    "machine": self.provider_route["name"],
                    "routeKind": self.provider_route["kind"],
                    "jumpName": self.provider_route.get("jumpName"),
                    "trustDisclosure": self.provider_route["trustDisclosure"],
                },
                "state": self.state,
                "cleanupState": self.cleanup_state,
                "createdAt": int(self.created_at * 1000),
                "expiresAt": int(self.expires_at_wall * 1000) if self.expires_at_wall else None,
                "endedAt": int(self.ended_at * 1000) if self.ended_at else None,
                "ttlSec": self.ttl_sec,
                "remainingSec": rem,
                "remotePort": self.remote_port,
                "activeSessions": len(self._active_sockets),
                "sessionsTotal": self.sessions_total,
                "bytesRelayed": self.bytes_relayed,
                "error": redact_secrets(self.error, (self.token,)),
            }


class PeerHubDaemon:
    def __init__(self):
        self.links = {}  # link_id -> PeerLinkRecord
        self.lock = threading.Lock()
        self.revoke_epoch = 0
        self.last_activity = time.monotonic()
        self.running = True
        self._shutting_down = False
        self._connect_threads = set()
        self._reserved_aliases = set()  # (consumer_name, alias)
        self._wake_r, self._wake_w = os.pipe()
        os.set_blocking(self._wake_r, False)
        os.set_blocking(self._wake_w, False)

    def _all_tokens(self):
        with self.lock:
            return tuple(r.token for r in self.links.values() if getattr(r, "token", None))

    def _wake(self):
        try:
            os.write(self._wake_w, b"\x01")
        except OSError:
            pass

    def _close_wake_pipe(self):
        for fd in (self._wake_r, self._wake_w):
            try:
                os.close(fd)
            except OSError:
                pass

    def touch(self):
        self.last_activity = time.monotonic()

    def _pick_alias_on_consumer(
        self,
        consumer_name: str,
        provider_name: str,
        requested_alias: str,
        expected_provider_id=None,
    ) -> str:
        hc_bin = find_hc_bin()
        ls_sh = (
            'p=$(command -v hc 2>/dev/null) || p="$HOME/.local/bin/hc"; '
            '[ -x "$p" ] || { echo "hc not found on consumer" >&2; exit 127; }; '
            '"$p" machine ls --json'
        )
        res = subprocess.run(
            [hc_bin, "exec", "--on", consumer_name, "--timeout", "10", "/bin/sh", "-c", ls_sh],
            capture_output=True,
            text=True,
            timeout=14,
        )
        if res.returncode != 0:
            raise RuntimeError(f"Failed to query hc on {consumer_name}: {(res.stderr or res.stdout).strip()[:200]}")
        machines_on_c = [
            m for m in (json.loads(res.stdout or "{}").get("machines") or []) if isinstance(m, dict)
        ]
        if expected_provider_id:
            for m in machines_on_c:
                if m.get("id") == expected_provider_id:
                    raise ValueError(
                        f"{consumer_name} 已存在该设备（{m.get('name')}，状态 {m.get('state') or 'unknown'}），无需重复挂载"
                    )
        existing = {m.get("name") for m in machines_on_c if m.get("name")}
        with self.lock:
            existing |= {al for (cn, al) in self._reserved_aliases if cn == consumer_name}

            if requested_alias:
                clean = normalize_alias(requested_alias)
                if not clean:
                    raise ValueError(f"Invalid alias: {requested_alias!r}")
                if clean in existing:
                    raise ValueError(f"Machine name {clean!r} already exists on {consumer_name}")
                self._reserved_aliases.add((consumer_name, clean))
                return clean

            base_cand = normalize_alias("mac" if provider_name == "local" else provider_name) or "peer"
            if base_cand not in existing:
                self._reserved_aliases.add((consumer_name, base_cand))
                return base_cand
            for i in range(2, 50):
                cand = f"{base_cand[:28]}-{i}"
                if cand not in existing:
                    self._reserved_aliases.add((consumer_name, cand))
                    return cand
        raise RuntimeError(f"Could not allocate unique peer alias on {consumer_name}")

    def _spawn_link_proc(self, rec: PeerLinkRecord, attr: str, argv, *, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE):
        with rec._spawn_lock:
            with rec._lock:
                if rec._cancelled:
                    raise RuntimeError("peer link cancelled before launching subprocess")
            proc = subprocess.Popen(
                argv,
                stdin=stdin,
                stdout=stdout,
                stderr=stderr,
                start_new_session=True,
            )
            with rec._lock:
                if rec._cancelled:
                    cancelled_now = True
                else:
                    setattr(rec, attr, proc)
                    cancelled_now = False
        if cancelled_now:
            terminate_proc_group(proc, grace_sec=0.3)
            raise RuntimeError("peer link cancelled during subprocess launch")
        return proc

    def _start_reverse_tunnel_and_watchdog(self, rec: PeerLinkRecord) -> int:
        if rec._cancelled:
            raise RuntimeError("peer link cancelled before SSH tunnel launch")
        route = rec.consumer_route
        deadline_sec = rec.ttl_sec if rec.ttl_sec > 0 else 0

        if route["kind"] == "direct":
            remote_cmd = f"exec python3 -u -c {shlex.quote(CONSUMER_WATCHDOG_PY)} {shlex.quote(str(deadline_sec))}"
            argv = ssh_base_args(
                no_cmd=False,
                port=route["port"],
                exit_on_forward_failure=True,
                extra_opts=["-R", f"127.0.0.1:0:127.0.0.1:{rec.hub_port}"],
            )
            argv.extend(["--", route["host"], remote_cmd])
            proc = self._spawn_link_proc(rec, "watchdog_proc", argv)
            m, _ = wait_for_pattern(proc, [proc.stderr], ALLOC_PORT_RE, SSH_ALLOC_TIMEOUT_SEC)
            return int(m.group(1))

        if route["kind"] == "proxyjump":
            jump_spec = f"{route['jumpHost']}:{route['jumpPort']}" if route["jumpPort"] else route["jumpHost"]
            remote_cmd = f"exec python3 -u -c {shlex.quote(CONSUMER_WATCHDOG_PY)} {shlex.quote(str(deadline_sec))}"
            argv = ssh_base_args(
                no_cmd=False,
                port=route["destPort"],
                exit_on_forward_failure=True,
                extra_opts=["-J", jump_spec, "-R", f"127.0.0.1:0:127.0.0.1:{rec.hub_port}"],
            )
            argv.extend(["--", route["destHost"], remote_cmd])
            proc = self._spawn_link_proc(rec, "watchdog_proc", argv)
            m, _ = wait_for_pattern(proc, [proc.stderr], ALLOC_PORT_RE, SSH_ALLOC_TIMEOUT_SEC)
            return int(m.group(1))

        if route["kind"] == "nested":
            # Leg 1: A -> B reverse loopback port
            outer_argv = ssh_base_args(
                no_cmd=True,
                port=route["jumpPort"],
                exit_on_forward_failure=True,
                extra_opts=["-R", f"127.0.0.1:0:127.0.0.1:{rec.hub_port}"],
            )
            outer_argv.extend(["--", route["jumpHost"]])
            outer_proc = self._spawn_link_proc(
                rec, "outer_proc", outer_argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE
            )
            m_mid, _ = wait_for_pattern(outer_proc, [outer_proc.stderr], ALLOC_PORT_RE, SSH_ALLOC_TIMEOUT_SEC)
            mid_port = int(m_mid.group(1))
            rec.mid_port = mid_port

            # Leg 2: B -> C reverse loopback port + inline cleanup watchdog on C
            if rec._cancelled:
                raise RuntimeError("peer link cancelled before nested inner leg")
            dest_port_str = str(route["destPort"]) if route["destPort"] else ""
            inner_cmd = (
                f"exec python3 -u -c {shlex.quote(NESTED_SUPERVISOR_PY)} "
                f"{shlex.quote(route['destHost'])} {shlex.quote(dest_port_str)} "
                f"{shlex.quote(str(mid_port))} {shlex.quote(str(deadline_sec))} "
                f"{shlex.quote(CONSUMER_WATCHDOG_PY)}"
            )
            wrap_sh = f"exec /bin/sh -c {shlex.quote(build_agent_probe_sh() + '; ' + inner_cmd)}"
            sup_argv = ssh_base_args(port=route["jumpPort"])
            sup_argv.extend(["--", route["jumpHost"], wrap_sh])
            sup_proc = self._spawn_link_proc(rec, "watchdog_proc", sup_argv)
            port_re = re.compile(r"ANYTIME_REMOTE_PORT=(\d+)")
            m_rem, _ = wait_for_pattern(sup_proc, [sup_proc.stdout, sup_proc.stderr], port_re, SSH_ALLOC_TIMEOUT_SEC)
            return int(m_rem.group(1))

        raise ValueError("Cannot reverse-peer onto local consumer (already reachable locally)")

    def _register_hc_peer_on_consumer(self, rec: PeerLinkRecord, expected_provider_id):
        if rec._cancelled:
            raise RuntimeError("peer link cancelled before remote registration")
        hc_bin = find_hc_bin()
        # Single-line `--via` command (no embedded newlines) so `hc` stores & invokes it cleanly:
        # `sh -c '<via_cmd> "$1"' sh <remote-line>` passes `<port>` as argv[1], `<token>` as argv[2].
        b64_bridge = base64.b64encode(REMOTE_VIA_BRIDGE_PY.strip().encode("utf-8")).decode("ascii")
        raw_hub = re.sub(r"[^A-Za-z0-9._-]", "", str(read_local_core_id() or ""))[:64]
        hub_part = f"ANYTIME_PEER_HUB={raw_hub} " if raw_hub else ""
        # Record the immediate transit hop Core ID seen by consumer (e.g. jump host B in A -> B -> C)
        # so consumer's topology & sidebar place the reverse node behind its real transit path instead of direct.
        raw_via_id = rec.consumer_route.get("jumpCoreId") or ""
        raw_via = re.sub(r"[^A-Za-z0-9._-]", "", str(raw_via_id))[:64]
        via_part = f"ANYTIME_PEER_VIA={raw_via} " if raw_via else ""
        exp_tag = int(rec.expires_at_wall) if rec.expires_at_wall else 0
        via_cmd = (
            f"{rec.owner_tag} {hub_part}{via_part}ANYTIME_PEER_EXP={exp_tag} "
            f'PATH="$PATH:/opt/homebrew/bin:/usr/local/bin" '
            f'python3 -u -c "import base64;exec(base64.b64decode(\'{b64_bridge}\'))" '
            f"{rec.remote_port} {shlex.quote(rec.token)}"
        )
        # Omit `--temp` so Herdr GUI natively syncs existing spaces and supports `space.new` on consumer X.
        # Lifecycle, ownership verification, UI reverse badge, and auto-removal rely strictly on `ANYTIME_PEER_ID=`.
        add_sh = (
            'p=$(command -v hc 2>/dev/null) || p="$HOME/.local/bin/hc"; '
            '[ -x "$p" ] || { echo "hc not found" >&2; exit 127; }; '
            f'"$p" machine add --name {shlex.quote(rec.alias)} --via {shlex.quote(via_cmd)} --json'
        )

        # Arm remote watchdog (with unique owner tag!) and wait for `ANYTIME_ARMED=` ack BEFORE invoking
        # `hc machine add` so uncertain/aborted adds clean up OUR entry without ever touching a foreign alias.
        with rec._lock:
            if rec._cancelled:
                raise RuntimeError("peer link cancelled before remote registration")
            rec.remote_needs_cleanup = True
            w_proc = rec.watchdog_proc
        if w_proc and w_proc.stdin and not w_proc.stdin.closed:
            try:
                w_proc.stdin.write(f"ARM {rec.alias} {rec.owner_tag}\n".encode("utf-8"))
                w_proc.stdin.flush()
                if w_proc.stdout is not None:
                    wait_for_pattern(
                        w_proc,
                        [w_proc.stdout],
                        re.compile(r"ANYTIME_ARMED="),
                        6.0,
                        label="remote watchdog ARM ack",
                        cancel_check=lambda: rec._cancelled,
                    )
                with rec._lock:
                    rec.watchdog_armed = True
            except OSError:
                pass

        add_argv = [hc_bin, "exec", "--on", rec.consumer_route["name"], "--timeout", "18", "/bin/sh", "-c", add_sh]
        add_proc = self._spawn_link_proc(rec, "_add_proc", add_argv, stdin=subprocess.DEVNULL)
        try:
            out_b, err_b = add_proc.communicate(timeout=22)
        except subprocess.TimeoutExpired:
            terminate_proc_group(add_proc, grace_sec=0.5)
            raise RuntimeError(f"hc machine add on {rec.consumer_route['name']} timed out")
        finally:
            with rec._lock:
                if rec._add_proc is add_proc:
                    rec._add_proc = None

        if rec._cancelled:
            raise RuntimeError("peer link cancelled during remote registration")
        if add_proc.returncode != 0:
            raw_err = (err_b or out_b or b"").decode("utf-8", errors="replace").strip()[:240]
            raise RuntimeError(
                f"hc machine add on {rec.consumer_route['name']} failed: {redact_secrets(raw_err, (rec.token,))}"
            )

        # Post-add verification: `hc machine add` registers and dials the persistent `--via`
        # session asynchronously, so poll until `state == "connected"` (bounded & cancellable).
        verify_sh = (
            'p=$(command -v hc 2>/dev/null) || p="$HOME/.local/bin/hc"; '
            '"$p" machine ls --json'
        )
        deadline = time.monotonic() + 9.0
        added = None
        while True:
            if rec._cancelled:
                raise RuntimeError("peer link cancelled during verification")
            vres = subprocess.run(
                [hc_bin, "exec", "--on", rec.consumer_route["name"], "--timeout", "10", "/bin/sh", "-c", verify_sh],
                capture_output=True,
                text=True,
                timeout=14,
            )
            if vres.returncode != 0:
                raw_verr = (vres.stderr or vres.stdout or "").strip()[:200]
                raise RuntimeError(
                    f"Failed to verify newly registered peer on {rec.consumer_route['name']}: "
                    f"{redact_secrets(raw_verr, (rec.token,))}"
                )
            items = json.loads(vres.stdout or "{}").get("machines") or []
            added = next((m for m in items if isinstance(m, dict) and m.get("name") == rec.alias), None)
            state = (added or {}).get("state")
            if added and state == "connected":
                break
            if not added or state not in ("connecting", "reconnecting", None, "") or time.monotonic() >= deadline:
                raw_detail = added.get("error") if (added and added.get("error")) else ""
                detail = f" ({redact_secrets(raw_detail, (rec.token,))})" if raw_detail else ""
                raise RuntimeError(
                    f"Peer {rec.alias} registered on {rec.consumer_route['name']} but state is "
                    f"{state if added else 'missing'}{detail}"
                )
            time.sleep(0.3)

        if expected_provider_id and added.get("id") and added.get("id") != expected_provider_id:
            raise RuntimeError("Peer core ID mismatch after registration; automatically removed")

        # Enable remote watchdog's lightweight local ownership patrol now that the alias is live on consumer X,
        # so out-of-band removal by another Anytime client cleanly collapses our reverse SSH tunnel & UI state.
        if w_proc and w_proc.stdin and not w_proc.stdin.closed:
            try:
                w_proc.stdin.write(b"COMMIT\n")
                w_proc.stdin.flush()
            except OSError:
                pass

    def connect_peer(self, payload: dict) -> dict:
        self.touch()
        ensure_private_dir(STATE_DIR)

        cur_thread = threading.current_thread()
        with self.lock:
            if not self.running or self._shutting_down:
                raise RuntimeError("peer bridge hub is shutting down")
            open_epoch = self.revoke_epoch
            self._connect_threads.add(cur_thread)

        reserved_key = None
        rec = None
        try:
            ttl_raw = payload.get("ttlSec")
            if ttl_raw is None:
                ttl_sec = 0
            else:
                if isinstance(ttl_raw, bool) or not isinstance(ttl_raw, int):
                    raise ValueError("ttlSec must be an integer (0 for manual, or 30..28800)")
                if ttl_raw == 0:
                    ttl_sec = 0
                elif ttl_raw < MIN_TTL_SEC or ttl_raw > MAX_TTL_SEC:
                    raise ValueError(f"ttlSec must be 0 or between {MIN_TTL_SEC} and {MAX_TTL_SEC}")
                else:
                    ttl_sec = ttl_raw

            machines = list_hc_machines()
            consumer_route = resolve_node_route(
                payload.get("consumer"), machines, payload.get("consumerTransport") or "auto"
            )
            provider_route = resolve_node_route(
                payload.get("provider"), machines, payload.get("providerTransport") or "auto"
            )

            if consumer_route["name"] == provider_route["name"]:
                raise ValueError("Consumer and provider must be different machines")
            if consumer_route["kind"] == "local":
                raise ValueError("This computer already connects directly to machines via hc; drag from a remote node to connect it back")
            if consumer_route.get("state") != "connected":
                raise RuntimeError(f"Consumer machine {consumer_route['name']} is not connected")
            if provider_route["kind"] != "local" and provider_route.get("state") != "connected":
                raise RuntimeError(f"Provider machine {provider_route['name']} is not connected")

            expected_provider_id = (
                read_local_core_id() if provider_route["kind"] == "local" else provider_route.get("coreId")
            )
            alias = self._pick_alias_on_consumer(
                consumer_route["name"],
                provider_route["name"],
                (payload.get("alias") or "").strip(),
                expected_provider_id=expected_provider_id,
            )
            reserved_key = (consumer_route["name"], alias)

            link_id = f"p-{secrets.token_hex(6)}"
            rec = PeerLinkRecord(
                link_id=link_id,
                consumer_route=consumer_route,
                provider_route=provider_route,
                alias=alias,
                ttl_sec=ttl_sec,
            )

            with self.lock:
                if self.revoke_epoch != open_epoch or not self.running or self._shutting_down:
                    raise RuntimeError("peer link cancelled during preflight")
                self.links[link_id] = rec

            def check_not_cancelled():
                with self.lock:
                    if self.revoke_epoch != open_epoch or rec._cancelled or not self.running or self._shutting_down:
                        raise RuntimeError("peer link cancelled before activation")

            try:
                check_not_cancelled()
                srv = PeerBridgeTCPServer(rec)
                check_not_cancelled()

                started_evt = threading.Event()

                def run_srv():
                    with rec._lock:
                        if rec._cancelled or rec.server is not srv:
                            started_evt.set()
                            return
                        rec._server_running = True
                    started_evt.set()
                    try:
                        srv.serve_forever(poll_interval=0.2)
                    except OSError:
                        pass
                    finally:
                        with rec._lock:
                            rec._server_running = False

                t_srv = threading.Thread(target=run_srv, daemon=True)
                with rec._lock:
                    if rec._cancelled or rec.server is not srv:
                        raise RuntimeError("peer link cancelled before bridge start")
                    rec.server_thread = t_srv
                t_srv.start()
                started_evt.wait(timeout=2.0)
                check_not_cancelled()

                rec.remote_port = self._start_reverse_tunnel_and_watchdog(rec)
                check_not_cancelled()

                self._register_hc_peer_on_consumer(rec, expected_provider_id)

                with self.lock:
                    if self.revoke_epoch != open_epoch or rec._cancelled or not self.running or self._shutting_down:
                        raise RuntimeError("peer link cancelled during registration")
                    rec._setup_done = True
                    rec.state = "active"
                    rec.cleanup_state = "pending"

                return {"ok": True, "link": rec.to_public_dict()}
            except Exception as e:
                rec.error = redact_secrets(str(e), (rec.token,))
                with rec._lock:
                    rec._setup_done = True
                rec.teardown("disconnected" if rec._cancelled else "failed")
                raise RuntimeError(rec.error)
        finally:
            with self.lock:
                self._connect_threads.discard(cur_thread)
                if reserved_key is not None:
                    self._reserved_aliases.discard(reserved_key)

    def disconnect_peer(self, link_id: str) -> dict:
        self.touch()
        with self.lock:
            rec = self.links.get(link_id)
        if not rec:
            return {"ok": False, "error": f"Unknown linkId: {link_id}"}
        rec.teardown("disconnected")
        return {"ok": True, "link": rec.to_public_dict()}

    def disconnect_all(self) -> dict:
        self.touch()
        with self.lock:
            self.revoke_epoch += 1
            recs = list(self.links.values())
        targets = []
        for rec in recs:
            if (
                rec.state in ("connecting", "active")
                or rec.cleanup_state in ("pending", "cleaning")
                or rec.needs_teardown()
            ):
                rec.mark_cancelled_and_abort("disconnected")
                targets.append(rec)
        for rec in targets:
            rec.teardown("disconnected")
        return {"ok": True, "links": [r.to_public_dict() for r in recs]}

    def list_peers(self) -> dict:
        self.touch()
        with self.lock:
            recs = list(self.links.values())
        recs.sort(key=lambda r: r.created_at, reverse=True)
        return {
            "ok": True,
            "daemonPid": os.getpid(),
            "links": [r.to_public_dict() for r in recs],
        }

    def _shutdown_graceful(self, stop_loop: bool = True):
        with self.lock:
            self._shutting_down = True
            if stop_loop:
                self.running = False
            self.revoke_epoch += 1
            wait_threads = [t for t in self._connect_threads if t is not threading.current_thread()]
        self.disconnect_all()
        deadline = time.monotonic() + 5.0
        for t in wait_threads:
            rem = deadline - time.monotonic()
            if rem <= 0:
                break
            t.join(timeout=rem)
        self.disconnect_all()
        if stop_loop:
            self._wake()

    def sweeper_loop(self):
        while self.running:
            time.sleep(1.0)
            with self.lock:
                recs = list(self.links.values())
            active_count = 0
            for rec in recs:
                if rec.state == "connecting":
                    active_count += 1
                    continue
                if rec.state == "active":
                    expired = rec.ttl_sec > 0 and (
                        time.time() >= rec.expires_at_wall or time.monotonic() >= rec.expires_at_mono
                    )
                    dead_sidecar = (rec.watchdog_proc is not None and rec.watchdog_proc.poll() is not None) or (
                        rec.outer_proc is not None and rec.outer_proc.poll() is not None
                    )
                    if expired:
                        rec.teardown("expired")
                    elif dead_sidecar:
                        rec.error = "reverse SSH tunnel dropped"
                        rec.teardown("disconnected")
                    else:
                        active_count += 1
                elif rec.state in ("expired", "disconnected", "failed") and rec.needs_teardown():
                    rec.teardown(rec.state)

            cutoff = time.time() - 1800
            with self.lock:
                for lid in list(self.links.keys()):
                    r = self.links[lid]
                    if r.state not in ("connecting", "active") and r.ended_at and r.ended_at < cutoff:
                        del self.links[lid]

            if active_count == 0 and (time.monotonic() - self.last_activity) >= DAEMON_IDLE_EXIT_SEC:
                self.running = False
                self._wake()
                break

    def handle_rpc(self, req: dict) -> dict:
        op = req.get("op")
        try:
            if op == "ping":
                self.touch()
                return {"ok": True, "pid": os.getpid()}
            if op == "list":
                return self.list_peers()
            if op == "connect":
                return self.connect_peer(req.get("payload") or {})
            if op == "disconnect":
                return self.disconnect_peer(req.get("linkId") or "")
            if op == "disconnect-all":
                return self.disconnect_all()
            if op == "shutdown":
                self._shutdown_graceful(stop_loop=False)
                return {"ok": True}
            return {"ok": False, "error": f"Unknown op: {op!r}"}
        except Exception as e:
            return {"ok": False, "error": redact_secrets(str(e), self._all_tokens())}

    def serve_forever(self):
        ensure_private_dir(STATE_DIR)
        lock_path = os.path.join(STATE_DIR, "hub.lock")
        try:
            lock_fd = acquire_flock_safe(lock_path, nonblocking=True)
        except BlockingIOError:
            self._close_wake_pipe()
            return

        bound_sock_id = None
        srv = None
        try:
            if os.path.lexists(CONTROL_SOCK):
                st_old = os.lstat(CONTROL_SOCK)
                if stat.S_ISSOCK(st_old.st_mode):
                    os.unlink(CONTROL_SOCK)
                else:
                    raise RuntimeError(f"Refusing to remove non-socket control path: {CONTROL_SOCK}")

            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            old_umask = os.umask(0o177)
            try:
                srv.bind(CONTROL_SOCK)
                os.chmod(CONTROL_SOCK, 0o600)
            finally:
                os.umask(old_umask)

            st_bound = os.lstat(CONTROL_SOCK)
            bound_sock_id = (st_bound.st_dev, st_bound.st_ino)
            srv.listen(32)
            srv.setblocking(False)

            atomic_write_private_file(PID_FILE, f"{os.getpid()}\n".encode("ascii"), mode=0o600)

            def on_term(_sig, _frame):
                self.running = False
                self._wake()

            if threading.current_thread() is threading.main_thread():
                signal.signal(signal.SIGTERM, on_term)
                signal.signal(signal.SIGINT, on_term)

            threading.Thread(target=self.sweeper_loop, daemon=True).start()

            srv_fd = srv.fileno()
            while self.running:
                try:
                    ready, _, _ = select.select([srv_fd, self._wake_r], [], [], 0.5)
                except InterruptedError:
                    continue
                if self._wake_r in ready:
                    try:
                        os.read(self._wake_r, 64)
                    except OSError:
                        pass
                    if not self.running:
                        break
                if srv_fd in ready:
                    try:
                        conn, _ = srv.accept()
                    except BlockingIOError:
                        continue
                    except OSError:
                        break
                    conn.setblocking(True)
                    threading.Thread(target=self._serve_client, args=(conn,), daemon=True).start()
        finally:
            self._shutdown_graceful(stop_loop=True)
            if srv is not None:
                try:
                    srv.close()
                except OSError:
                    pass
            if bound_sock_id is not None and os.path.lexists(CONTROL_SOCK):
                try:
                    st_cur = os.lstat(CONTROL_SOCK)
                    if (st_cur.st_dev, st_cur.st_ino) == bound_sock_id:
                        os.unlink(CONTROL_SOCK)
                except OSError:
                    pass
            try:
                os.unlink(PID_FILE)
            except OSError:
                pass
            release_flock_and_unlink(lock_fd, lock_path)
            self._close_wake_pipe()

    def _serve_client(self, conn: socket.socket):
        try:
            conn.settimeout(30.0)
            chunks = []
            total = 0
            while True:
                data = conn.recv(65536)
                if not data:
                    break
                total += len(data)
                if total > MAX_RPC_BYTES:
                    conn.sendall(b'{"ok": false, "error": "RPC payload exceeds limit"}\n')
                    return
                chunks.append(data)
                if b"\n" in data:
                    break
            raw = b"".join(chunks).decode("utf-8", errors="replace").strip()
            if not raw:
                return
            req = json.loads(raw)
            is_shutdown = req.get("op") == "shutdown"
            resp = self.handle_rpc(req)
            conn.sendall((json.dumps(resp, ensure_ascii=False) + "\n").encode("utf-8"))
            if is_shutdown and resp.get("ok"):
                self.running = False
                self._wake()
        except Exception as e:
            try:
                conn.sendall((json.dumps({"ok": False, "error": str(e)}) + "\n").encode("utf-8"))
            except OSError:
                pass
        finally:
            try:
                conn.close()
            except OSError:
                pass


def rpc_call(req: dict, auto_start: bool = False, timeout: float = 45.0) -> dict:
    def try_once():
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(timeout)
        try:
            s.connect(CONTROL_SOCK)
            s.sendall((json.dumps(req, ensure_ascii=False) + "\n").encode("utf-8"))
            s.shutdown(socket.SHUT_WR)
            chunks = []
            while True:
                d = s.recv(65536)
                if not d:
                    break
                chunks.append(d)
            return json.loads(b"".join(chunks).decode("utf-8"))
        finally:
            s.close()

    try:
        return try_once()
    except (socket.timeout, TimeoutError):
        # NEVER auto-retry a timed-out RPC (especially `connect`) — the hub daemon may still be settling it!
        return {"ok": False, "error": f"peer bridge RPC timed out after {int(timeout)}s"}
    except (FileNotFoundError, ConnectionRefusedError):
        if not auto_start:
            if req.get("op") == "list":
                return {"ok": True, "daemonPid": None, "links": []}
            return {"ok": False, "error": "peer bridge hub daemon is not running"}
    except OSError as e:
        return {"ok": False, "error": f"control socket error: {e}"}

    ensure_private_dir(STATE_DIR)
    start_lock_path = os.path.join(STATE_DIR, "hub.start.lock")
    start_fd = acquire_flock_safe(start_lock_path, nonblocking=False)
    try:
        try:
            return try_once()
        except (socket.timeout, TimeoutError):
            return {"ok": False, "error": f"peer bridge RPC timed out after {int(timeout)}s"}
        except (FileNotFoundError, ConnectionRefusedError):
            pass
        except OSError as e:
            return {"ok": False, "error": f"control socket error: {e}"}

        subprocess.Popen(
            [sys.executable, os.path.abspath(__file__), "_serve"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            close_fds=True,
        )
        deadline = time.monotonic() + 6.0
        while time.monotonic() < deadline:
            try:
                return try_once()
            except (FileNotFoundError, ConnectionRefusedError, OSError):
                time.sleep(0.05)
        raise RuntimeError("Failed to start local Anytime peer bridge hub daemon")
    finally:
        release_flock_and_unlink(start_fd, start_lock_path)


def main():
    parser = argparse.ArgumentParser(description="Anytime native HC reverse-peer bridge engine")
    sub = parser.add_subparsers(dest="cmd", required=True)

    sub.add_parser("_serve")
    sub.add_parser("list")
    sub.add_parser("disconnect-all")
    sub.add_parser("shutdown")

    p_conn = sub.add_parser("connect")
    p_conn.add_argument("--payload", help="JSON payload string (otherwise read from stdin)")

    p_disc = sub.add_parser("disconnect")
    p_disc.add_argument("link_id")

    p_route = sub.add_parser("resolve-route")
    p_route.add_argument("machine", nargs="?", default="local")
    p_route.add_argument("--transport", default="auto")

    args = parser.parse_args()

    try:
        if args.cmd == "_serve":
            PeerHubDaemon().serve_forever()
            return

        if args.cmd == "resolve-route":
            route = resolve_node_route(args.machine, transport_pref=args.transport)
            print(json.dumps({"ok": True, "route": route}, ensure_ascii=False))
            return

        if args.cmd == "connect":
            raw = args.payload if args.payload is not None else sys.stdin.read()
            payload = json.loads(raw or "{}")
            resp = rpc_call({"op": "connect", "payload": payload}, auto_start=True, timeout=55.0)
            print(json.dumps(resp, ensure_ascii=False))
            if not resp.get("ok"):
                sys.exit(1)
            return

        if args.cmd == "list":
            resp = rpc_call({"op": "list"}, auto_start=False)
            print(json.dumps(resp, ensure_ascii=False))
            return

        if args.cmd == "disconnect":
            resp = rpc_call({"op": "disconnect", "linkId": args.link_id}, auto_start=False)
            print(json.dumps(resp, ensure_ascii=False))
            if not resp.get("ok"):
                sys.exit(1)
            return

        if args.cmd == "disconnect-all":
            resp = rpc_call({"op": "disconnect-all"}, auto_start=False)
            print(json.dumps(resp, ensure_ascii=False))
            if not resp.get("ok"):
                sys.exit(1)
            return

        if args.cmd == "shutdown":
            resp = rpc_call({"op": "shutdown"}, auto_start=False)
            if resp.get("ok"):
                lock_path = os.path.join(STATE_DIR, "hub.lock")
                deadline = time.monotonic() + 3.0
                while time.monotonic() < deadline:
                    if not (
                        os.path.lexists(CONTROL_SOCK)
                        or os.path.lexists(PID_FILE)
                        or os.path.lexists(lock_path)
                    ):
                        break
                    time.sleep(0.02)
            print(json.dumps(resp, ensure_ascii=False))
            return
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()
