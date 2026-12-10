#!/usr/bin/env python3
"""
Anytime — Zero-Intrusion Ephemeral Capability Grant & Verified Push Engine.

Hardened invariants (verified against OpenSSH 10.x, herdr-core 0.1.23, and adversarial audit):
1. Singleton & zero residue on A:
   - Holds an exclusive `fcntl.flock` on `hub.lock` for the daemon's entire lifetime;
     concurrent cold-starts serialize cleanly behind `hub.start.lock` and converge on ONE PID.
   - Ownership-checked socket unlink via `(st_dev, st_ino)`; `0600` atomic PID write;
     validates `lstat` before any `chmod`; removes `staging/`, `hub.sock`, `hub.pid`, and lock files on clean shutdown.
2. Tier 1 (`push`): Atomic verified cross-node streaming push:
   - Opens regular non-symlink sources with `O_NOFOLLOW | O_NONBLOCK` + `fstat` regular check.
   - Complete `write_all` loop + post-fsync disk re-hash verification before commit.
   - Atomic `os.link` no-clobber when `overwrite=false`; strict regular-file-only destination gate
     (rejects symlinks, directories, FIFOs, sockets, and devices even when `overwrite=true`).
3. Tier 2 (`open`/`revoke`/`revoke-all`/`list`/`token`):
   - Pre-header connection budget enforced BEFORE thread creation in `process_request` + socket deadlines.
   - Atomic cancellation barrier (`revoke_epoch` + pre-registration before staging/SSH):
     `revoke-all` cancels in-progress opens AND active/final-use streaming grants immediately.
   - Strict HTTP validation: origin-form paths only, single `Authorization` header, UTF-8-safe
     constant-time Bearer check, rejects query tokens, `Origin`, `CONNECT`, `Upgrade`,
     `Transfer-Encoding` on GET/HEAD/artifact, duplicate `Content-Length`, traversal/backslash/NUL.
   - Service mode strips both static and `Connection`-nominated hop-by-hop headers in both directions
     and buffers/validates bounded upstream responses BEFORE emitting a single HTTP status line.
"""

import argparse
import errno
import fcntl
import hashlib
import hmac
import http.client
import json
import os
import posixpath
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
import urllib.parse
from http.server import BaseHTTPRequestHandler


STATE_DIR = os.environ.get("ANYTIME_GRANT_STATE_DIR") or os.path.join(
    os.environ.get("XDG_RUNTIME_DIR") or os.path.join(os.path.expanduser("~"), ".cache"),
    "anytime-grants",
)
CONTROL_SOCK = os.path.join(STATE_DIR, "hub.sock")
PID_FILE = os.path.join(STATE_DIR, "hub.pid")
DAEMON_LOCK_FILE = os.path.join(STATE_DIR, "hub.lock")
START_LOCK_FILE = os.path.join(STATE_DIR, "hub.start.lock")
STAGING_DIR = os.path.join(STATE_DIR, "staging")

DEFAULT_TTL_SEC = 600
MAX_TTL_SEC = 3600
MIN_TTL_SEC = 15
DEFAULT_MAX_BYTES = 64 * 1024 * 1024
HARD_MAX_BYTES = 256 * 1024 * 1024
DEFAULT_MAX_USES = 32
MAX_CONCURRENT_CONNS = 4
MAX_AUTH_FAILURES = 10
MAX_RPC_BYTES = 1024 * 1024
SOCKET_HEADER_TIMEOUT_SEC = 5.0
DAEMON_IDLE_EXIT_SEC = 60
READINESS_TIMEOUT_SEC = 6
SSH_ALLOC_TIMEOUT_SEC = 18

HC_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_.-]{0,31}$")
SSH_TARGET_RE = re.compile(
    r"^(ssh://)?([A-Za-z0-9._-]+@)?(\[[0-9A-Fa-f:]+\]|[A-Za-z0-9._-]+)(:[0-9]{1,5})?$"
)
ALLOC_PORT_RE = re.compile(r"Allocated port (\d+) for remote forward", re.IGNORECASE)

HOP_BY_HOP_HEADERS = frozenset(
    {
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "proxy-connection",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
        "forwarded",
        "x-forwarded-for",
        "x-forwarded-host",
        "x-forwarded-proto",
        "x-http-method-override",
        "x-original-url",
        "x-rewrite-url",
        "origin",
        "cookie",
        "authorization",
        "host",
    }
)


def write_all(fd: int, data: bytes) -> int:
    """Write every byte in `data` to `fd`, handling partial short writes."""
    view = memoryview(data)
    written = 0
    total = len(view)
    while written < total:
        n = os.write(fd, view[written:])
        if n <= 0:
            raise OSError("short zero-byte write")
        written += n
    return written


def hash_fd_from_start(fd: int):
    """Rewind `fd` and compute independent byte count + SHA-256 of what is actually on disk."""
    os.lseek(fd, 0, os.SEEK_SET)
    h = hashlib.sha256()
    total = 0
    while True:
        chunk = os.read(fd, 65536)
        if not chunk:
            break
        total += len(chunk)
        h.update(chunk)
    return total, h.hexdigest()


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
    """
    POSIX-safe flock acquisition immune to concurrent unlink-on-exit races:
    verifies that the locked fd still points to the current inode at `lock_path`.
    """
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


def parse_strict_bool(val, default: bool = False) -> bool:
    if val is None:
        return default
    if isinstance(val, bool):
        return val
    raise ValueError(f"Expected boolean, got {type(val).__name__}")


def parse_strict_int(val, name: str, default: int, min_val: int, max_val: int) -> int:
    if val is None:
        return default
    if isinstance(val, bool) or not isinstance(val, int):
        raise ValueError(f"{name} must be an integer")
    if val < min_val or val > max_val:
        raise ValueError(f"{name} must be between {min_val} and {max_val}")
    return val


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
        r"^(?:(?:~/\.local/bin/)?anytime-via)\s+([A-Za-z0-9._-]+)\s+([A-Za-z0-9._:@/\[\]-]+)$",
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
    res = subprocess.run(
        [hc_bin, "machine", "ls", "--json"],
        capture_output=True,
        text=True,
        timeout=8,
    )
    if res.returncode != 0:
        raise RuntimeError(f"hc machine ls failed: {(res.stderr or res.stdout).strip()[:200]}")
    data = json.loads(res.stdout or "{}")
    return data.get("machines") or []


def resolve_node_route(machine_name, machines=None, transport_pref="auto"):
    if machine_name is None or str(machine_name).strip() in ("", "local", "this-computer"):
        return {
            "kind": "local",
            "name": "local",
            "state": "connected",
            "trustDisclosure": "local",
        }

    name = str(machine_name).strip()
    if not HC_NAME_RE.match(name):
        raise ValueError(f"Invalid machine name: {name!r}")

    if machines is None:
        machines = list_hc_machines()

    by_name = {m.get("name"): m for m in machines if isinstance(m, dict) and m.get("name")}
    m = by_name.get(name)
    if not m:
        raise ValueError(f"Unknown hc machine: {name}")

    state = m.get("state") or "unknown"
    if not m.get("via"):
        raw_target = (m.get("target") or "").strip()
        host, port = parse_ssh_target(raw_target)
        return {
            "kind": "direct",
            "name": name,
            "state": state,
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
    else:
        jump_name = jump_hint
        jump_target = jump_hint

    jump_host, jump_port = parse_ssh_target(jump_target)
    kind = "proxyjump" if transport_pref == "proxyjump" else "nested"
    return {
        "kind": kind,
        "name": name,
        "state": state,
        "jumpName": jump_name,
        "jumpTarget": jump_target,
        "jumpHost": jump_host,
        "jumpPort": jump_port,
        "destTarget": dest_target,
        "destHost": dest_host,
        "destPort": dest_port,
        "trustDisclosure": "end-to-end-proxyjump" if kind == "proxyjump" else "nested-via-jump",
    }


def ssh_base_args(
    *,
    no_cmd: bool = False,
    port=None,
    exit_on_forward_failure: bool = False,
    extra_opts=None,
):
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


def build_remote_exec_argv(route: dict, remote_cmd: str):
    kind = route["kind"]
    if kind == "direct":
        args = ssh_base_args(port=route["port"])
        args.extend(["--", route["host"], remote_cmd])
        return args

    if kind == "proxyjump":
        jump_spec = f"{route['jumpHost']}:{route['jumpPort']}" if route["jumpPort"] else route["jumpHost"]
        args = ssh_base_args(port=route["destPort"], extra_opts=["-J", jump_spec])
        args.extend(["--", route["destHost"], remote_cmd])
        return args

    if kind == "nested":
        dest_port_arg = f"-p {route['destPort']} " if route["destPort"] else ""
        inner_ssh = (
            f"exec ssh -T -e none -o BatchMode=yes -o ConnectTimeout=10 "
            f"-o ServerAliveInterval=15 -o ServerAliveCountMax=3 "
            f"-o ForwardAgent=no -o ForwardX11=no -o ControlMaster=no -o ControlPath=none "
            f"-o UpdateHostKeys=no {dest_port_arg}-- "
            f"{shlex.quote(route['destHost'])} {shlex.quote(remote_cmd)}"
        )
        outer_cmd = f"exec /bin/sh -c {shlex.quote(build_agent_probe_sh() + '; ' + inner_ssh)}"
        args = ssh_base_args(port=route["jumpPort"])
        args.extend(["--", route["jumpHost"], outer_cmd])
        return args

    raise ValueError(f"Cannot build SSH exec argv for route kind: {kind}")


def validate_safe_remote_path(path: str) -> str:
    if not isinstance(path, str) or not path.strip():
        raise ValueError("Path must be non-empty")
    p = path.strip()
    if "\x00" in p or "\n" in p or "\r" in p:
        raise ValueError("Path contains disallowed control characters")
    if len(p) > 2048:
        raise ValueError("Path too long")
    return p


# ---------------------------------------------------------------------------
# Tier 1: Safe Verified Cross-Node Push (atomic no-clobber, full write_all,
# post-fsync disk re-hash, regular-file-only source & destination)
# ---------------------------------------------------------------------------

REMOTE_READ_FILE_PY = r"""
import fcntl, os, stat, sys
path = os.path.expanduser(sys.argv[1])
max_bytes = int(sys.argv[2])
try:
    st = os.lstat(path)
except OSError as e:
    sys.stderr.write(f"stat failed: {e}\n")
    sys.exit(2)
if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
    sys.stderr.write("source must be a regular non-symlink file\n")
    sys.exit(3)
if st.st_size > max_bytes:
    sys.stderr.write(f"source exceeds limit ({st.st_size} > {max_bytes})\n")
    sys.exit(4)
flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
fd = os.open(path, flags)
try:
    st2 = os.fstat(fd)
    if not stat.S_ISREG(st2.st_mode) or st2.st_size > max_bytes:
        sys.stderr.write("source changed or not regular\n")
        sys.exit(5)
    if hasattr(os, "O_NONBLOCK"):
        cur = fcntl.fcntl(fd, fcntl.F_GETFL)
        fcntl.fcntl(fd, fcntl.F_SETFL, cur & ~os.O_NONBLOCK)
    total = 0
    out = sys.stdout.buffer
    while True:
        chunk = os.read(fd, 65536)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            sys.stderr.write("source grew beyond max_bytes\n")
            sys.exit(6)
        out.write(chunk)
    out.flush()
finally:
    os.close(fd)
"""

REMOTE_WRITE_FILE_PY = r"""
import hashlib, os, stat, sys, tempfile
dest = os.path.expanduser(sys.argv[1])
expected_bytes = int(sys.argv[2])
expected_sha = sys.argv[3]
overwrite = sys.argv[4] == "1"

def write_all(fd, data):
    view = memoryview(data)
    done = 0
    while done < len(view):
        n = os.write(fd, view[done:])
        if n <= 0:
            raise OSError("short zero-byte write")
        done += n

parent = os.path.dirname(dest) or "."
if not os.path.lexists(parent):
    sys.stderr.write("destination parent directory does not exist\n")
    sys.exit(10)
pst = os.lstat(parent)
if stat.S_ISLNK(pst.st_mode) or not stat.S_ISDIR(pst.st_mode):
    sys.stderr.write("destination parent must be a real non-symlink directory\n")
    sys.exit(10)

if os.path.lexists(dest):
    st = os.lstat(dest)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        sys.stderr.write("destination must be a regular non-symlink file\n")
        sys.exit(11)
    if not overwrite:
        sys.stderr.write("destination already exists (set overwrite=true to replace)\n")
        sys.exit(13)

fd, tmp_path = tempfile.mkstemp(prefix=".anytime-push-", dir=parent)
received = 0
committed = False
try:
    os.fchmod(fd, 0o600)
    inp = sys.stdin.buffer
    while True:
        chunk = inp.read(65536)
        if not chunk:
            break
        received += len(chunk)
        if received > expected_bytes:
            sys.stderr.write("received more bytes than expected\n")
            sys.exit(14)
        write_all(fd, chunk)
    os.fsync(fd)
    # Re-read and hash the actual bytes persisted in temp fd before commit
    os.lseek(fd, 0, os.SEEK_SET)
    h = hashlib.sha256()
    disk_bytes = 0
    while True:
        c = os.read(fd, 65536)
        if not c:
            break
        disk_bytes += len(c)
        h.update(c)
    os.close(fd)
    fd = -1
    digest = h.hexdigest()
    if disk_bytes != expected_bytes or digest != expected_sha:
        sys.stderr.write(
            f"integrity mismatch: got {disk_bytes}B/{digest}, want {expected_bytes}B/{expected_sha}\n"
        )
        sys.exit(15)
    if not overwrite:
        # Kernel-atomic no-clobber: fails with FileExistsError if dest appeared concurrently
        try:
            os.link(tmp_path, dest)
        except FileExistsError:
            sys.stderr.write("destination appeared before commit (overwrite=false)\n")
            sys.exit(17)
        os.unlink(tmp_path)
        committed = True
    else:
        if os.path.lexists(dest):
            st = os.lstat(dest)
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                sys.stderr.write("destination is not a regular file\n")
                sys.exit(16)
        os.replace(tmp_path, dest)
        committed = True
    sys.stdout.write(f"ANYTIME_PUSH_OK {disk_bytes} {digest}\n")
    sys.stdout.flush()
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
"""


def stage_source_to_file(source_spec: dict, route: dict, max_bytes: int, stage_path: str):
    kind = source_spec.get("kind") or "file"
    total = 0

    if kind == "snapshot":
        if "text" in source_spec and source_spec["text"] is not None:
            raw = str(source_spec["text"]).encode("utf-8")
            filename = source_spec.get("filename") or "snapshot.txt"
        elif source_spec.get("pane"):
            pane_addr = str(source_spec["pane"]).strip()
            lines = parse_strict_int(source_spec.get("lines"), "lines", 120, 1, 2000)
            hc_bin = find_hc_bin()
            res = subprocess.run(
                [hc_bin, "read", "--lines", str(lines), pane_addr],
                capture_output=True,
                timeout=15,
            )
            if res.returncode != 0:
                err = (res.stderr or res.stdout or b"").decode("utf-8", errors="replace").strip()
                raise RuntimeError(f"hc read failed for {pane_addr}: {err[:200]}")
            raw = res.stdout
            safe_slug = re.sub(r"[^A-Za-z0-9_.-]+", "_", pane_addr)
            filename = f"pane-{safe_slug}.txt"
        else:
            raise ValueError("snapshot source requires `text` or `pane`")

        if len(raw) > max_bytes:
            raise ValueError(f"snapshot exceeds max_bytes ({len(raw)} > {max_bytes})")
        fd = open_private_file(stage_path, os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            write_all(fd, raw)
            os.fsync(fd)
            disk_bytes, digest = hash_fd_from_start(fd)
        finally:
            os.close(fd)
        return {
            "bytes": disk_bytes,
            "sha256": digest,
            "contentType": "text/plain; charset=utf-8",
            "filename": filename,
        }

    if kind != "file":
        raise ValueError(f"Unsupported source kind: {kind!r}")

    src_path = validate_safe_remote_path(source_spec.get("path") or "")
    filename = posixpath.basename(src_path.rstrip("/")) or "artifact.bin"

    if route["kind"] == "local":
        expanded = os.path.expanduser(src_path)
        st = os.lstat(expanded)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            raise ValueError("Local source must be a regular non-symlink file")
        if st.st_size > max_bytes:
            raise ValueError(f"Source file exceeds max_bytes ({st.st_size} > {max_bytes})")
        in_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        in_fd = os.open(expanded, in_flags)
        out_fd = open_private_file(stage_path, os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            st2 = os.fstat(in_fd)
            if not stat.S_ISREG(st2.st_mode) or st2.st_size > max_bytes:
                raise ValueError("Local source changed or not a regular file")
            if hasattr(os, "O_NONBLOCK"):
                cur = fcntl.fcntl(in_fd, fcntl.F_GETFL)
                fcntl.fcntl(in_fd, fcntl.F_SETFL, cur & ~os.O_NONBLOCK)
            while True:
                chunk = os.read(in_fd, 65536)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise ValueError("Local source grew beyond max_bytes")
                write_all(out_fd, chunk)
            os.fsync(out_fd)
            disk_bytes, digest = hash_fd_from_start(out_fd)
            if disk_bytes != total:
                raise RuntimeError(f"Staged size mismatch ({disk_bytes} != {total})")
        finally:
            os.close(in_fd)
            os.close(out_fd)
    else:
        remote_cmd = (
            f"python3 -c {shlex.quote(REMOTE_READ_FILE_PY)} "
            f"{shlex.quote(src_path)} {shlex.quote(str(max_bytes))}"
        )
        argv = build_remote_exec_argv(route, remote_cmd)
        proc = subprocess.Popen(
            argv,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        out_fd = open_private_file(stage_path, os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o600)
        stderr_chunks = []
        try:
            assert proc.stdout is not None and proc.stderr is not None
            while True:
                chunk = proc.stdout.read(65536)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    proc.kill()
                    raise ValueError(f"Remote source exceeded max_bytes ({max_bytes})")
                write_all(out_fd, chunk)
            stderr_data = proc.stderr.read()
            if stderr_data:
                stderr_chunks.append(stderr_data)
            rc = proc.wait(timeout=30)
            if rc != 0:
                err_txt = b"".join(stderr_chunks).decode("utf-8", errors="replace").strip()
                raise RuntimeError(f"Remote read failed (exit {rc}): {err_txt[:240]}")
            os.fsync(out_fd)
            disk_bytes, digest = hash_fd_from_start(out_fd)
            if disk_bytes != total:
                raise RuntimeError(f"Staged size mismatch ({disk_bytes} != {total})")
        finally:
            os.close(out_fd)
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)

    return {
        "bytes": disk_bytes,
        "sha256": digest,
        "contentType": "application/octet-stream",
        "filename": filename,
    }


def commit_staged_file_to_dest(
    stage_path: str,
    expected_bytes: int,
    expected_sha: str,
    dest_path: str,
    dest_route: dict,
    overwrite: bool = False,
):
    dest_clean = validate_safe_remote_path(dest_path)

    if dest_route["kind"] == "local":
        expanded = os.path.expanduser(dest_clean)
        parent = os.path.dirname(expanded) or "."
        if not os.path.lexists(parent):
            raise ValueError("Local destination parent directory does not exist")
        pst = os.lstat(parent)
        if stat.S_ISLNK(pst.st_mode) or not stat.S_ISDIR(pst.st_mode):
            raise ValueError("Local destination parent must be a real non-symlink directory")
        if os.path.lexists(expanded):
            st = os.lstat(expanded)
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                raise ValueError("Destination must be a regular non-symlink file")
            if not overwrite:
                raise ValueError("Destination already exists (set overwrite=true to replace)")

        fd, tmp_path = tempfile.mkstemp(prefix=".anytime-push-", dir=parent)
        committed = False
        try:
            os.fchmod(fd, 0o600)
            with open(stage_path, "rb") as src_f:
                while True:
                    chunk = src_f.read(65536)
                    if not chunk:
                        break
                    write_all(fd, chunk)
            os.fsync(fd)
            disk_bytes, digest = hash_fd_from_start(fd)
            os.close(fd)
            fd = -1
            if disk_bytes != expected_bytes or digest != expected_sha:
                raise RuntimeError(
                    f"Destination verification mismatch: wrote {disk_bytes}B/{digest}, expected {expected_bytes}B/{expected_sha}"
                )
            if not overwrite:
                # Kernel-atomic no-clobber: cannot overwrite a destination appearing concurrently
                try:
                    os.link(tmp_path, expanded)
                except FileExistsError:
                    raise ValueError("Destination already exists (overwrite=false)")
                os.unlink(tmp_path)
                committed = True
            else:
                if os.path.lexists(expanded):
                    st = os.lstat(expanded)
                    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                        raise ValueError("Destination must be a regular non-symlink file")
                os.replace(tmp_path, expanded)
                committed = True
            return {"bytes": disk_bytes, "sha256": digest, "destPath": expanded}
        finally:
            if fd >= 0:
                os.close(fd)
            if not committed:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass

    remote_cmd = (
        f"python3 -c {shlex.quote(REMOTE_WRITE_FILE_PY)} "
        f"{shlex.quote(dest_clean)} {shlex.quote(str(expected_bytes))} "
        f"{shlex.quote(expected_sha)} {'1' if overwrite else '0'}"
    )
    argv = build_remote_exec_argv(dest_route, remote_cmd)
    proc = subprocess.Popen(
        argv,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        assert proc.stdin is not None and proc.stdout is not None and proc.stderr is not None
        with open(stage_path, "rb") as src_f:
            while True:
                chunk = src_f.read(65536)
                if not chunk:
                    break
                try:
                    proc.stdin.write(chunk)
                except BrokenPipeError:
                    break
        try:
            proc.stdin.close()
        except OSError:
            pass
        out_data = proc.stdout.read().decode("utf-8", errors="replace")
        err_data = proc.stderr.read().decode("utf-8", errors="replace").strip()
        rc = proc.wait(timeout=60)
        if rc != 0 or f"ANYTIME_PUSH_OK {expected_bytes} {expected_sha}" not in out_data:
            raise RuntimeError(f"Remote commit failed (exit {rc}): {err_data or out_data[:200]}")
        return {"bytes": expected_bytes, "sha256": expected_sha, "destPath": dest_clean}
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)


def handle_push(payload: dict) -> dict:
    started = time.time()
    ensure_private_dir(STATE_DIR)
    ensure_private_dir(STAGING_DIR)
    machines = list_hc_machines()

    source = payload.get("source") or {}
    dest = payload.get("dest") or {}
    overwrite = parse_strict_bool(payload.get("overwrite"), default=False)
    max_bytes = parse_strict_int(payload.get("maxBytes"), "maxBytes", DEFAULT_MAX_BYTES, 1, HARD_MAX_BYTES)

    src_route = resolve_node_route(source.get("machine"), machines, payload.get("sourceTransport") or "auto")
    dst_route = resolve_node_route(dest.get("machine"), machines, payload.get("destTransport") or "auto")
    dest_path = validate_safe_remote_path(dest.get("path") or "")

    stage_fd, stage_path = tempfile.mkstemp(prefix="push-stage-", dir=STAGING_DIR)
    os.close(stage_fd)
    try:
        staged = stage_source_to_file(source, src_route, max_bytes, stage_path)
        committed = commit_staged_file_to_dest(
            stage_path,
            staged["bytes"],
            staged["sha256"],
            dest_path,
            dst_route,
            overwrite=overwrite,
        )
        return {
            "ok": True,
            "mode": "push",
            "source": {
                "machine": src_route["name"],
                "kind": source.get("kind") or "file",
                "routeKind": src_route["kind"],
                "trustDisclosure": src_route["trustDisclosure"],
            },
            "dest": {
                "machine": dst_route["name"],
                "path": committed["destPath"],
                "routeKind": dst_route["kind"],
                "trustDisclosure": dst_route["trustDisclosure"],
            },
            "bytes": committed["bytes"],
            "sha256": committed["sha256"],
            "durationMs": int((time.time() - started) * 1000),
        }
    finally:
        try:
            os.unlink(stage_path)
        except OSError:
            pass


# ---------------------------------------------------------------------------
# Tier 2: Hardened Ephemeral Gatekeeper HTTP Server + Sidecar SSH Orchestrator
# ---------------------------------------------------------------------------

INNER_SUPERVISOR_PY = r"""
import os, re, select, signal, subprocess, sys, time

dest_host = sys.argv[1]
dest_port = sys.argv[2]
mid_port = int(sys.argv[3])
deadline_sec = max(15, int(sys.argv[4]))

cmd = [
    "ssh", "-T", "-e", "none", "-N",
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
cmd.extend(["--", dest_host])

proc = subprocess.Popen(
    cmd,
    stdin=subprocess.DEVNULL,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.PIPE,
    start_new_session=True,
)

def kill_child():
    if proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except OSError:
            try:
                proc.terminate()
            except OSError:
                pass
        end_wait = time.monotonic() + 2.0
        while proc.poll() is None and time.monotonic() < end_wait:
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

def on_sig(_sig, _frame):
    kill_child()
    sys.stdout.write("ANYTIME_INNER_CLEANED=1\n")
    sys.stdout.flush()
    sys.exit(0)

signal.signal(signal.SIGTERM, on_sig)
signal.signal(signal.SIGINT, on_sig)
signal.signal(signal.SIGHUP, on_sig)

alloc_re = re.compile(r"Allocated port (\d+) for remote forward", re.IGNORECASE)
stderr_fd = proc.stderr.fileno()
stdin_fd = sys.stdin.fileno()
buf = b""
allocated = None
deadline = time.monotonic() + deadline_sec
alloc_deadline = time.monotonic() + 15.0

try:
    while True:
        now = time.monotonic()
        if now >= deadline:
            break
        if allocated is None and now >= alloc_deadline:
            sys.stderr.write("ANYTIME_INNER_ERR=alloc_timeout\n")
            sys.stderr.flush()
            break
        if proc.poll() is not None:
            break

        wait_to = min(deadline - now, 0.5)
        rlist = [stdin_fd]
        if stderr_fd is not None:
            rlist.append(stderr_fd)
        ready, _, _ = select.select(rlist, [], [], max(0.05, wait_to))

        if stdin_fd in ready:
            data = os.read(stdin_fd, 1024)
            if not data:
                break

        if stderr_fd is not None and stderr_fd in ready:
            chunk = os.read(stderr_fd, 4096)
            if not chunk:
                stderr_fd = None
            else:
                buf += chunk
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    txt = line.decode("utf-8", errors="replace").strip()
                    m = alloc_re.search(txt)
                    if m and allocated is None:
                        allocated = int(m.group(1))
                        sys.stdout.write(f"ANYTIME_REMOTE_PORT={allocated}\n")
                        sys.stdout.flush()
                    elif txt:
                        sys.stderr.write(txt + "\n")
                        sys.stderr.flush()
finally:
    kill_child()
    sys.stdout.write("ANYTIME_INNER_CLEANED=1\n")
    sys.stdout.flush()
"""


def wait_for_allocated_port(proc: subprocess.Popen, stream, pattern: re.Pattern, timeout_sec: float):
    deadline = time.monotonic() + timeout_sec
    fd = stream.fileno()
    buf = b""
    diag_lines = []
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            try:
                rem = os.read(fd, 8192)
                if rem:
                    buf += rem
            except OSError:
                pass
            for ln in buf.decode("utf-8", errors="replace").splitlines():
                m = pattern.search(ln)
                if m:
                    return int(m.group(1)), diag_lines
                if ln.strip():
                    diag_lines.append(ln.strip())
            raise RuntimeError(
                f"SSH exited early (code {proc.returncode}): {' | '.join(diag_lines[-3:])}"
            )
        rem_t = max(0.05, min(0.25, deadline - time.monotonic()))
        ready, _, _ = select.select([fd], [], [], rem_t)
        if fd in ready:
            chunk = os.read(fd, 4096)
            if not chunk:
                continue
            buf += chunk
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                txt = line.decode("utf-8", errors="replace").strip()
                m = pattern.search(txt)
                if m:
                    return int(m.group(1)), diag_lines
                if txt:
                    diag_lines.append(txt)
    raise TimeoutError(
        f"Timed out waiting for SSH remote port allocation: {' | '.join(diag_lines[-3:])}"
    )


def terminate_proc_group(proc: subprocess.Popen, grace_sec: float = 2.0) -> bool:
    if proc is None:
        return True
    if proc.poll() is not None:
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


def extract_connection_nominated_headers(headers) -> set:
    """Collect any header names nominated via `Connection:` (RFC 9110 §7.6.1) to prevent hop-by-hop smuggling."""
    nominated = set()
    if hasattr(headers, "get_all"):
        vals = headers.get_all("Connection") or []
    else:
        vals = [v for k, v in headers if k.lower() == "connection"]
    for raw in vals:
        for tok in str(raw).split(","):
            name = tok.strip().lower()
            if name:
                nominated.add(name)
    return nominated


class ThreadingLoopbackHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, grant_record):
        self.grant_record = grant_record
        super().__init__(("127.0.0.1", 0), GrantHTTPHandler)

    def process_request(self, request, client_address):
        """
        Enforce connection budget + socket deadline BEFORE spawning a worker thread,
        closing slowloris/pre-header stalls without thread exhaustion.
        """
        rec = self.grant_record
        try:
            request.settimeout(SOCKET_HEADER_TIMEOUT_SEC)
        except OSError:
            pass
        if not rec.register_active_socket(request):
            try:
                body = b'{"error":"too many concurrent connections or grant closed"}'
                resp = (
                    b"HTTP/1.1 429 Too Many Requests\r\n"
                    b"Content-Type: application/json; charset=utf-8\r\n"
                    + f"Content-Length: {len(body)}\r\n".encode("ascii")
                    + b"Cache-Control: no-store\r\nConnection: close\r\n\r\n"
                    + body
                )
                request.sendall(resp)
            except OSError:
                pass
            self.shutdown_request(request)
            return
        super().process_request(request, client_address)

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.grant_record.unregister_active_socket(request)


class GrantHTTPHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        return

    def _send_json(self, code: int, obj: dict):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass

    def _reject_ambiguous_request(self, method: str) -> bool:
        # Strict origin-form URI only (catches HTTP://, https://, *, authority-form, etc.)
        if not self.path.startswith("/"):
            self._send_json(400, {"error": "only origin-form request paths starting with '/' are allowed"})
            return True
        if self.headers.get("Upgrade") or self.headers.get("Proxy-Connection"):
            self._send_json(400, {"error": "upgrade/proxy headers disallowed"})
            return True
        cl_vals = self.headers.get_all("Content-Length") or []
        te_vals = self.headers.get_all("Transfer-Encoding") or []
        if len(cl_vals) > 1 or (cl_vals and te_vals):
            self._send_json(400, {"error": "ambiguous framing headers"})
            return True
        if te_vals and method in ("GET", "HEAD"):
            self._send_json(400, {"error": "Transfer-Encoding disallowed on GET/HEAD"})
            return True
        auth_vals = self.headers.get_all("Authorization") or []
        if len(auth_vals) > 1:
            self._send_json(400, {"error": "duplicate Authorization header disallowed"})
            return True
        if self.headers.get("Origin"):
            self._send_json(403, {"error": "cross-origin browser requests disallowed"})
            return True
        unq1 = urllib.parse.unquote(self.path)
        unq2 = urllib.parse.unquote(unq1)
        if "\x00" in unq2 or "\\" in unq2 or ".." in unq2:
            self._send_json(400, {"error": "invalid path"})
            return True
        return False

    def _handle(self, method: str):
        rec = self.server.grant_record
        if self._reject_ambiguous_request(method):
            return

        parsed = urllib.parse.urlsplit(self.path)
        clean_path = parsed.path

        # Unauthenticated, zero-secret, non-quota readiness probe
        if method == "GET" and clean_path == "/_health":
            if parsed.query:
                self._send_json(400, {"error": "query not allowed on /_health"})
                return
            if not rec.is_admitting():
                self._send_json(410, {"ok": False, "state": rec.auth_state})
                return
            self._send_json(200, {"ok": True, "grantId": rec.grant_id})
            return

        # Reject query-string tokens explicitly to avoid secret leaks in URLs/logs
        if "token=" in parsed.query.lower() or "auth=" in parsed.query.lower():
            self._send_json(400, {"error": "pass bearer token via Authorization header only"})
            return

        # Strict UTF-8-safe constant-time Bearer token authentication
        auth_header = self.headers.get("Authorization") or ""
        ok_auth = False
        if auth_header.startswith("Bearer "):
            candidate = auth_header[7:].strip()
            try:
                cand_bytes = candidate.encode("ascii")
                tok_bytes = rec.token.encode("ascii")
                ok_auth = hmac.compare_digest(cand_bytes, tok_bytes)
            except UnicodeEncodeError:
                ok_auth = False

        if not ok_auth:
            auto_revoked = rec.record_auth_failure()
            code = 410 if auto_revoked else 401
            msg = "grant revoked due to repeated auth failures" if auto_revoked else "unauthorized"
            self._send_json(code, {"error": msg})
            if auto_revoked:
                threading.Thread(target=rec.teardown, args=("revoked",), daemon=True).start()
            return

        # Validate method & route allowlist BEFORE consuming request quota
        if rec.kind in ("artifact", "snapshot"):
            if self.headers.get("Transfer-Encoding"):
                self._send_json(400, {"error": "Transfer-Encoding disallowed on artifact grants"})
                return
            if method not in ("GET", "HEAD"):
                self._send_json(405, {"error": "method not allowed (GET/HEAD only)"})
                return
            if clean_path != "/grant" or parsed.query:
                self._send_json(404, {"error": "only /grant is exposed"})
                return
            ok_admit, reason = rec.admit_request()
            if not ok_admit:
                self._send_json(410, {"error": reason, "state": rec.auth_state})
                return
            self._serve_frozen_artifact(rec, head_only=(method == "HEAD"))
            return

        if rec.kind == "service":
            if method not in rec.allowed_methods:
                self._send_json(405, {"error": f"method {method} not in grant allowlist"})
                return
            norm_path = posixpath.normpath(clean_path)
            if not norm_path.startswith("/") or ".." in norm_path.split("/"):
                self._send_json(400, {"error": "invalid normalized path"})
                return
            allowed = False
            for p in rec.allowed_paths:
                np = posixpath.normpath(p)
                if (
                    norm_path == np
                    or (np == "/" and norm_path.startswith("/"))
                    or norm_path.startswith(np.rstrip("/") + "/")
                ):
                    allowed = True
                    break
            if not allowed:
                self._send_json(403, {"error": "path outside grant allowlist"})
                return
            ok_admit, reason = rec.admit_request()
            if not ok_admit:
                self._send_json(410, {"error": reason, "state": rec.auth_state})
                return
            self._serve_pinned_service(rec, method, norm_path, parsed.query)
            return

        self._send_json(500, {"error": "unknown grant kind"})

    def _serve_frozen_artifact(self, rec, head_only: bool):
        size = rec.artifact_bytes
        try:
            self.send_response(200)
            self.send_header("Content-Type", rec.content_type)
            self.send_header("Content-Length", str(size))
            self.send_header("X-Grant-SHA256", rec.artifact_sha256)
            self.send_header("Content-Disposition", f'attachment; filename="{rec.safe_filename}"')
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Connection", "close")
            self.end_headers()
            if head_only:
                return
            with open(rec.stage_path, "rb") as f:
                while True:
                    if not rec.is_streaming_allowed():
                        try:
                            self.connection.shutdown(socket.SHUT_RDWR)
                        except OSError:
                            pass
                        return
                    chunk = f.read(65536)
                    if not chunk:
                        break
                    if not rec.account_bytes(len(chunk)):
                        try:
                            self.connection.shutdown(socket.SHUT_RDWR)
                        except OSError:
                            pass
                        return
                    self.wfile.write(chunk)
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass

    def _serve_pinned_service(self, rec, method: str, norm_path: str, query: str):
        body = None
        cl_raw = self.headers.get("Content-Length")
        if cl_raw is not None:
            try:
                cl = int(cl_raw)
            except ValueError:
                self._send_json(400, {"error": "invalid Content-Length"})
                return
            if cl < 0 or cl > rec.max_request_bytes:
                self._send_json(413, {"error": "request body exceeds grant limit"})
                return
            body = self.rfile.read(cl) if cl > 0 else b""
        elif self.headers.get("Transfer-Encoding"):
            self._send_json(411, {"error": "chunked request body not supported; supply Content-Length"})
            return

        # Strip static hop-by-hop headers AND every Connection-nominated header
        req_strip = HOP_BY_HOP_HEADERS | extract_connection_nominated_headers(self.headers)
        fwd_headers = {}
        for k, v in self.headers.items():
            if k.lower() in req_strip:
                continue
            fwd_headers[k] = v
        fwd_headers["Host"] = f"127.0.0.1:{rec.upstream_port}"
        fwd_headers["Connection"] = "close"

        upstream_target = norm_path + (f"?{query}" if query else "")
        conn = http.client.HTTPConnection("127.0.0.1", rec.upstream_port, timeout=15)
        rec.register_upstream(conn)
        try:
            conn.request(method, upstream_target, body=body, headers=fwd_headers)
            resp = conn.getresponse()
            resp_headers_raw = resp.getheaders()
            resp_strip = (
                HOP_BY_HOP_HEADERS
                | extract_connection_nominated_headers(resp_headers_raw)
                | {"content-length", "set-cookie", "cache-control", "pragma", "expires"}
            )

            # Buffer & validate bounded response BEFORE writing ANY HTTP status line
            chunks = []
            resp_total = 0
            while True:
                if not rec.is_streaming_allowed():
                    conn.close()
                    return
                c = resp.read(65536)
                if not c:
                    break
                resp_total += len(c)
                if resp_total > rec.max_bytes or not rec.account_bytes(len(c)):
                    conn.close()
                    self._send_json(502, {"error": "upstream response exceeded grant byte quota"})
                    return
                chunks.append(c)
            payload = b"".join(chunks)

            # Emit ONE clean HTTP status line + filtered headers after full validation
            self.send_response(resp.status, resp.reason)
            for k, v in resp_headers_raw:
                if k.lower() in resp_strip:
                    continue
                self.send_header(k, v)
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Connection", "close")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            if method != "HEAD":
                self.wfile.write(payload)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        except Exception as e:
            self._send_json(502, {"error": f"upstream service error: {str(e)[:160]}"})
        finally:
            rec.unregister_upstream(conn)
            try:
                conn.close()
            except Exception:
                pass

    def do_GET(self):
        self._handle("GET")

    def do_HEAD(self):
        self._handle("HEAD")

    def do_POST(self):
        self._handle("POST")

    def do_PUT(self):
        self._handle("PUT")

    def do_DELETE(self):
        self._handle("DELETE")

    def do_PATCH(self):
        self._handle("PATCH")

    def do_OPTIONS(self):
        self._send_json(405, {"error": "OPTIONS disabled"})

    def do_CONNECT(self):
        self._send_json(405, {"error": "CONNECT tunneling disallowed"})


class GrantRecord:
    def __init__(
        self,
        *,
        grant_id: str,
        kind: str,
        consumer_route: dict,
        provider_route: dict,
        ttl_sec: int,
        max_uses: int,
        max_bytes: int,
        label: str,
    ):
        self.grant_id = grant_id
        self.kind = kind
        self.consumer_route = consumer_route
        self.provider_route = provider_route
        self.label = label
        self.token = secrets.token_urlsafe(32)  # 256 bits, RAM-only

        self.created_at = time.time()
        self.created_mono = time.monotonic()
        self.ttl_sec = ttl_sec
        self.expires_at_wall = self.created_at + ttl_sec
        self.expires_at_mono = self.created_mono + ttl_sec

        self.max_uses = max_uses
        self.max_bytes = max_bytes
        self.max_request_bytes = min(max_bytes, 16 * 1024 * 1024)

        self.hits = 0
        self.bytes_served = 0
        self.auth_failures = 0

        self.auth_state = "starting"  # starting | active | revoked | expired | exhausted | failed
        self.transport_state = "connecting"  # connecting | ready | cleaning | cleaned | unknown
        self.ended_at = None
        self.error = None

        self.stage_path = None
        self.artifact_bytes = 0
        self.artifact_sha256 = ""
        self.content_type = "application/octet-stream"
        self.safe_filename = "artifact.bin"

        self.service_target_port = None
        self.upstream_port = None
        self.allowed_methods = ("GET",)
        self.allowed_paths = ("/",)

        self.server = None
        self.server_thread = None
        self._server_running = False
        self.hub_port = None
        self.remote_port = None
        self.mid_port = None
        self.procs = []
        self.inner_supervisor_proc = None

        self._lock = threading.Lock()
        self._teardown_lock = threading.Lock()
        self._active_sockets = set()
        self._active_upstreams = set()
        self._cancelled = False
        self._setup_done = False

    def is_expired_locked(self) -> bool:
        return time.time() >= self.expires_at_wall or time.monotonic() >= self.expires_at_mono

    def is_admitting(self) -> bool:
        with self._lock:
            if self._cancelled or self.auth_state != "active":
                return False
            if self.is_expired_locked():
                self.auth_state = "expired"
                self.ended_at = time.time()
                return False
            if self.max_uses > 0 and self.hits >= self.max_uses:
                self.auth_state = "exhausted"
                self.ended_at = time.time()
                return False
            return True

    def is_streaming_allowed(self) -> bool:
        with self._lock:
            if self._cancelled or self.auth_state not in ("active", "exhausted"):
                return False
            if self.is_expired_locked():
                self.auth_state = "expired"
                self.ended_at = time.time()
                return False
            return True

    def register_active_socket(self, sock) -> bool:
        with self._lock:
            if self._cancelled or self.auth_state not in ("starting", "active") or self.is_expired_locked():
                return False
            if len(self._active_sockets) >= MAX_CONCURRENT_CONNS:
                return False
            self._active_sockets.add(sock)
            return True

    def has_active_sockets(self) -> bool:
        with self._lock:
            return len(self._active_sockets) > 0

    def unregister_active_socket(self, sock) -> None:
        with self._lock:
            self._active_sockets.discard(sock)

    def register_upstream(self, conn) -> None:
        with self._lock:
            self._active_upstreams.add(conn)

    def unregister_upstream(self, conn) -> None:
        with self._lock:
            self._active_upstreams.discard(conn)

    def record_auth_failure(self) -> bool:
        with self._lock:
            self.auth_failures += 1
            if self.auth_failures >= MAX_AUTH_FAILURES and self.auth_state == "active":
                self.auth_state = "revoked"
                self._cancelled = True
                self.error = "auto-revoked after repeated authentication failures"
                self.ended_at = time.time()
                return True
            return False

    def admit_request(self):
        with self._lock:
            if self._cancelled or self.auth_state != "active":
                return False, f"grant is {self.auth_state}"
            if self.is_expired_locked():
                self.auth_state = "expired"
                self.ended_at = time.time()
                threading.Thread(target=self.teardown, args=("expired",), daemon=True).start()
                return False, "grant expired"
            if self.max_uses > 0 and self.hits >= self.max_uses:
                self.auth_state = "exhausted"
                self.ended_at = time.time()
                return False, "grant quota exhausted"
            self.hits += 1
            if self.max_uses > 0 and self.hits >= self.max_uses:
                self.auth_state = "exhausted"
                self.ended_at = time.time()
            return True, None

    def account_bytes(self, n: int) -> bool:
        with self._lock:
            if self._cancelled:
                return False
            if self.bytes_served + n > self.max_bytes:
                self.auth_state = "exhausted"
                self.ended_at = time.time()
                return False
            self.bytes_served += n
            return True

    def mark_cancelled_and_abort(self, final_auth_state: str = "revoked") -> None:
        """Atomic barrier: immediately close admission & abort all active downstream + upstream sockets."""
        with self._lock:
            self._cancelled = True
            if self.auth_state in ("starting", "active", "exhausted"):
                self.auth_state = final_auth_state
            if self.ended_at is None:
                self.ended_at = time.time()
            socks = list(self._active_sockets)
            upstreams = list(self._active_upstreams)
        for s in socks:
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                s.close()
            except OSError:
                pass
        for u in upstreams:
            try:
                u.close()
            except Exception:
                pass

    def teardown(self, final_auth_state: str = "revoked") -> None:
        self.mark_cancelled_and_abort(final_auth_state)
        with self._teardown_lock:
            with self._lock:
                has_resources = (
                    self.server is not None
                    or self.inner_supervisor_proc is not None
                    or len(self.procs) > 0
                    or self.stage_path is not None
                )
                if self.transport_state == "cleaned" and self._setup_done and not has_resources:
                    return
                self.transport_state = "cleaning"

            if self.server is not None:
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

            all_confirmed = True
            if self.inner_supervisor_proc is not None:
                p = self.inner_supervisor_proc
                self.inner_supervisor_proc = None
                inner_cleaned = False
                try:
                    if p.stdin and not p.stdin.closed:
                        p.stdin.close()
                except OSError:
                    pass
                end_wait = time.monotonic() + 3.0
                if p.stdout is not None:
                    fd = p.stdout.fileno()
                    buf = b""
                    while time.monotonic() < end_wait:
                        if p.poll() is not None:
                            try:
                                buf += os.read(fd, 4096)
                            except OSError:
                                pass
                            break
                        ready, _, _ = select.select([fd], [], [], 0.15)
                        if fd in ready:
                            chunk = os.read(fd, 4096)
                            if not chunk:
                                break
                            buf += chunk
                            if b"ANYTIME_INNER_CLEANED=1" in buf:
                                inner_cleaned = True
                                break
                    if b"ANYTIME_INNER_CLEANED=1" in buf:
                        inner_cleaned = True
                terminated = terminate_proc_group(p, grace_sec=1.5)
                if not (inner_cleaned and terminated):
                    all_confirmed = False

            for _role, p in list(self.procs):
                if not terminate_proc_group(p, grace_sec=1.5):
                    all_confirmed = False
            self.procs.clear()

            if self.stage_path:
                sp = self.stage_path
                self.stage_path = None
                try:
                    os.unlink(sp)
                except OSError:
                    pass

            with self._lock:
                # Never report `cleaned` while open_grant setup is still unwinding
                if not self._setup_done:
                    self.transport_state = "cleaning"
                else:
                    self.transport_state = "cleaned" if all_confirmed else "unknown"

    def safe_curl_command(self) -> str:
        port = self.remote_port or self.hub_port
        path = "/grant" if self.kind in ("artifact", "snapshot") else (self.allowed_paths[0] if self.allowed_paths else "/")
        url = f"http://127.0.0.1:{port}{path}"
        return f"curl --noproxy '*' -fsS -K - {shlex.quote(url)}"

    def to_public_dict(self) -> dict:
        with self._lock:
            now_wall = time.time()
            now_mono = time.monotonic()
            rem = 0
            if self.auth_state == "active" and not self._cancelled:
                rem = max(
                    0,
                    int(min(self.expires_at_wall - now_wall, self.expires_at_mono - now_mono)),
                )
            return {
                "grantId": self.grant_id,
                "kind": self.kind,
                "label": self.label,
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
                "authState": self.auth_state,
                "transportState": self.transport_state,
                "createdAt": int(self.created_at * 1000),
                "expiresAt": int(self.expires_at_wall * 1000),
                "endedAt": int(self.ended_at * 1000) if self.ended_at else None,
                "ttlSec": self.ttl_sec,
                "remainingSec": rem,
                "hits": self.hits,
                "maxUses": self.max_uses,
                "bytesServed": self.bytes_served,
                "maxBytes": self.max_bytes,
                "artifactBytes": self.artifact_bytes if self.kind in ("artifact", "snapshot") else None,
                "sha256": self.artifact_sha256 or None,
                "filename": self.safe_filename if self.kind in ("artifact", "snapshot") else None,
                "service": (
                    {
                        "targetPort": self.service_target_port,
                        "allowedMethods": list(self.allowed_methods),
                        "allowedPaths": list(self.allowed_paths),
                    }
                    if self.kind == "service"
                    else None
                ),
                "remoteEndpoint": f"127.0.0.1:{self.remote_port}" if self.remote_port else None,
                "remotePort": self.remote_port,
                "error": self.error,
            }


class HubDaemon:
    def __init__(self):
        self.grants = {}  # grant_id -> GrantRecord (includes starting + active + recent)
        self.lock = threading.Lock()
        self.revoke_epoch = 0
        self.last_activity = time.monotonic()
        self.running = True

    def touch(self):
        self.last_activity = time.monotonic()

    def _open_provider_pull_leg(self, rec: GrantRecord, target_port: int) -> int:
        route = rec.provider_route
        if route["kind"] == "local":
            return target_port

        probe_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        probe_sock.bind(("127.0.0.1", 0))
        local_pull_port = probe_sock.getsockname()[1]
        probe_sock.close()

        if route["kind"] == "direct":
            argv = ssh_base_args(
                no_cmd=True,
                port=route["port"],
                exit_on_forward_failure=True,
                extra_opts=["-L", f"127.0.0.1:{local_pull_port}:127.0.0.1:{target_port}"],
            )
            argv.extend(["--", route["host"]])
            proc = subprocess.Popen(
                argv,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                start_new_session=True,
            )
            rec.procs.append(("provider-pull", proc))
        elif route["kind"] == "proxyjump":
            jump_spec = f"{route['jumpHost']}:{route['jumpPort']}" if route["jumpPort"] else route["jumpHost"]
            argv = ssh_base_args(
                no_cmd=True,
                port=route["destPort"],
                exit_on_forward_failure=True,
                extra_opts=[
                    "-J",
                    jump_spec,
                    "-L",
                    f"127.0.0.1:{local_pull_port}:127.0.0.1:{target_port}",
                ],
            )
            argv.extend(["--", route["destHost"]])
            proc = subprocess.Popen(
                argv,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                start_new_session=True,
            )
            rec.procs.append(("provider-pull", proc))
        elif route["kind"] == "nested":
            raise ValueError(
                "Nested 2-hop remote service provider pull is not enabled in v1; use direct provider or artifact/snapshot grant"
            )
        else:
            raise ValueError(f"Unsupported provider route kind: {route['kind']}")

        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                err = (proc.stderr.read() if proc.stderr else b"").decode("utf-8", errors="replace").strip()
                raise RuntimeError(f"Provider pull tunnel failed: {err[:220]}")
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            s.settimeout(0.25)
            try:
                s.connect(("127.0.0.1", local_pull_port))
                s.close()
                return local_pull_port
            except OSError:
                s.close()
                time.sleep(0.1)
        raise TimeoutError("Timed out waiting for provider pull listener on A")

    def _open_consumer_reverse_leg(self, rec: GrantRecord) -> int:
        route = rec.consumer_route
        if route["kind"] == "local":
            return rec.hub_port

        if route["kind"] == "direct":
            argv = ssh_base_args(
                no_cmd=True,
                port=route["port"],
                exit_on_forward_failure=True,
                extra_opts=["-R", f"127.0.0.1:0:127.0.0.1:{rec.hub_port}"],
            )
            argv.extend(["--", route["host"]])
            proc = subprocess.Popen(
                argv,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                start_new_session=True,
            )
            rec.procs.append(("consumer-reverse", proc))
            port, _ = wait_for_allocated_port(proc, proc.stderr, ALLOC_PORT_RE, SSH_ALLOC_TIMEOUT_SEC)
            return port

        if route["kind"] == "proxyjump":
            jump_spec = f"{route['jumpHost']}:{route['jumpPort']}" if route["jumpPort"] else route["jumpHost"]
            argv = ssh_base_args(
                no_cmd=True,
                port=route["destPort"],
                exit_on_forward_failure=True,
                extra_opts=[
                    "-J",
                    jump_spec,
                    "-R",
                    f"127.0.0.1:0:127.0.0.1:{rec.hub_port}",
                ],
            )
            argv.extend(["--", route["destHost"]])
            proc = subprocess.Popen(
                argv,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                start_new_session=True,
            )
            rec.procs.append(("consumer-reverse", proc))
            port, _ = wait_for_allocated_port(proc, proc.stderr, ALLOC_PORT_RE, SSH_ALLOC_TIMEOUT_SEC)
            return port

        if route["kind"] == "nested":
            outer_argv = ssh_base_args(
                no_cmd=True,
                port=route["jumpPort"],
                exit_on_forward_failure=True,
                extra_opts=["-R", f"127.0.0.1:0:127.0.0.1:{rec.hub_port}"],
            )
            outer_argv.extend(["--", route["jumpHost"]])
            outer_proc = subprocess.Popen(
                outer_argv,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                start_new_session=True,
            )
            rec.procs.append(("nested-outer", outer_proc))
            mid_port, _ = wait_for_allocated_port(
                outer_proc, outer_proc.stderr, ALLOC_PORT_RE, SSH_ALLOC_TIMEOUT_SEC
            )
            rec.mid_port = mid_port

            sup_deadline = rec.ttl_sec + 15
            dest_port_str = str(route["destPort"]) if route["destPort"] else ""
            inner_cmd = (
                f"exec python3 -u -c {shlex.quote(INNER_SUPERVISOR_PY)} "
                f"{shlex.quote(route['destHost'])} {shlex.quote(dest_port_str)} "
                f"{shlex.quote(str(mid_port))} {shlex.quote(str(sup_deadline))}"
            )
            wrap_sh = f"exec /bin/sh -c {shlex.quote(build_agent_probe_sh() + '; ' + inner_cmd)}"
            sup_argv = ssh_base_args(port=route["jumpPort"])
            sup_argv.extend(["--", route["jumpHost"], wrap_sh])
            sup_proc = subprocess.Popen(
                sup_argv,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                start_new_session=True,
            )
            rec.inner_supervisor_proc = sup_proc
            port_re = re.compile(r"ANYTIME_REMOTE_PORT=(\d+)")
            remote_port, _ = wait_for_allocated_port(sup_proc, sup_proc.stdout, port_re, SSH_ALLOC_TIMEOUT_SEC)
            return remote_port

        raise ValueError(f"Unsupported consumer route kind: {route['kind']}")

    def _verify_readiness(self, rec: GrantRecord) -> None:
        url = f"http://127.0.0.1:{rec.remote_port}/_health"
        if rec.consumer_route["kind"] == "local":
            conn = http.client.HTTPConnection("127.0.0.1", rec.remote_port, timeout=READINESS_TIMEOUT_SEC)
            try:
                conn.request("GET", "/_health")
                resp = conn.getresponse()
                body = json.loads(resp.read().decode("utf-8"))
                if resp.status != 200 or not body.get("ok") or body.get("grantId") != rec.grant_id:
                    raise RuntimeError(f"Local readiness failed: HTTP {resp.status}")
            finally:
                conn.close()
            return

        hc_bin = find_hc_bin()
        probe_sh = f"curl --noproxy '*' -fsS --max-time {READINESS_TIMEOUT_SEC} {shlex.quote(url)} 2>&1"
        res = subprocess.run(
            [
                hc_bin,
                "exec",
                "--on",
                rec.consumer_route["name"],
                "--timeout",
                str(READINESS_TIMEOUT_SEC + 4),
                "/bin/sh",
                "-c",
                probe_sh,
            ],
            capture_output=True,
            text=True,
            timeout=READINESS_TIMEOUT_SEC + 8,
        )
        if res.returncode != 0:
            raise RuntimeError(
                f"End-to-end readiness probe on {rec.consumer_route['name']} failed: "
                f"{(res.stderr or res.stdout).strip()[:220]}"
            )
        try:
            doc = json.loads(res.stdout.strip())
        except Exception:
            raise RuntimeError(f"Readiness probe returned non-JSON: {res.stdout.strip()[:140]}")
        if not doc.get("ok") or doc.get("grantId") != rec.grant_id:
            raise RuntimeError("Readiness probe returned mismatched grant identity")

    def open_grant(self, payload: dict) -> dict:
        self.touch()
        ensure_private_dir(STATE_DIR)
        ensure_private_dir(STAGING_DIR)

        kind = (payload.get("kind") or "artifact").strip()
        if kind not in ("artifact", "snapshot", "service"):
            raise ValueError(f"Unsupported grant kind: {kind!r}")

        ttl_sec = parse_strict_int(payload.get("ttlSec"), "ttlSec", DEFAULT_TTL_SEC, MIN_TTL_SEC, MAX_TTL_SEC)
        max_uses = parse_strict_int(payload.get("maxUses"), "maxUses", DEFAULT_MAX_USES, 1, 1000)
        max_bytes = parse_strict_int(payload.get("maxBytes"), "maxBytes", DEFAULT_MAX_BYTES, 1, HARD_MAX_BYTES)
        skip_probe = parse_strict_bool(payload.get("skipReadinessProbe"), default=False)

        machines = list_hc_machines()
        consumer_route = resolve_node_route(
            payload.get("consumer"), machines, payload.get("consumerTransport") or "auto"
        )
        provider_route = resolve_node_route(
            payload.get("provider"), machines, payload.get("providerTransport") or "auto"
        )
        if consumer_route["kind"] != "local" and consumer_route.get("state") != "connected":
            raise RuntimeError(f"Consumer machine {consumer_route['name']} is not connected")
        if provider_route["kind"] != "local" and provider_route.get("state") != "connected":
            raise RuntimeError(f"Provider machine {provider_route['name']} is not connected")

        grant_id = f"g-{secrets.token_hex(6)}"
        label = (payload.get("label") or "").strip()

        rec = GrantRecord(
            grant_id=grant_id,
            kind=kind,
            consumer_route=consumer_route,
            provider_route=provider_route,
            ttl_sec=ttl_sec,
            max_uses=max_uses,
            max_bytes=max_bytes,
            label=label,
        )

        # Pre-register BEFORE staging/SSH so revoke-all atomically cancels in-progress opens!
        with self.lock:
            open_epoch = self.revoke_epoch
            self.grants[grant_id] = rec

        def check_not_cancelled():
            with self.lock:
                if self.revoke_epoch != open_epoch or rec._cancelled or not self.running:
                    raise RuntimeError("grant cancelled by revoke-all before activation")

        local_stage_path = None
        try:
            if kind in ("artifact", "snapshot"):
                stage_fd, stage_path = tempfile.mkstemp(prefix=f"{grant_id}-", dir=STAGING_DIR)
                os.close(stage_fd)
                local_stage_path = stage_path
                rec.stage_path = stage_path
                src_spec = {
                    "kind": "file" if kind == "artifact" else "snapshot",
                    "path": payload.get("path"),
                    "pane": payload.get("pane"),
                    "lines": payload.get("lines"),
                    "text": payload.get("text"),
                    "filename": payload.get("filename"),
                }
                staged = stage_source_to_file(src_spec, provider_route, max_bytes, stage_path)
                rec.artifact_bytes = staged["bytes"]
                rec.artifact_sha256 = staged["sha256"]
                rec.content_type = staged["contentType"]
                rec.safe_filename = re.sub(r"[^A-Za-z0-9._-]+", "_", staged["filename"])[:96] or "artifact.bin"
                if not rec.label:
                    rec.label = rec.safe_filename
                check_not_cancelled()
            elif kind == "service":
                port = parse_strict_int(payload.get("servicePort"), "servicePort", 0, 1, 65535)
                methods = payload.get("allowedMethods") or ["GET"]
                clean_methods = tuple(
                    m.strip().upper()
                    for m in methods
                    if isinstance(m, str) and m.strip().upper() in ("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE")
                )
                if not clean_methods:
                    raise ValueError("service grant requires at least one valid allowedMethod")
                paths = payload.get("allowedPaths") or []
                clean_paths = tuple(
                    p.strip()
                    for p in paths
                    if isinstance(p, str) and p.strip().startswith("/") and ".." not in p and "\x00" not in p
                )
                if not clean_paths:
                    raise ValueError("service grant requires explicit allowedPaths starting with '/'")
                rec.service_target_port = port
                rec.allowed_methods = clean_methods
                rec.allowed_paths = clean_paths
                if not rec.label:
                    rec.label = f"{provider_route['name']}:{port} ({clean_paths[0]})"
                check_not_cancelled()
                rec.upstream_port = self._open_provider_pull_leg(rec, port)

            check_not_cancelled()

            srv = ThreadingLoopbackHTTPServer(rec)
            with rec._lock:
                rec.server = srv
                rec.hub_port = srv.server_address[1]
            check_not_cancelled()
            srv_started_evt = threading.Event()

            def run_srv():
                with rec._lock:
                    rec._server_running = True
                srv_started_evt.set()
                try:
                    srv.serve_forever(poll_interval=0.2)
                finally:
                    with rec._lock:
                        rec._server_running = False

            t_srv = threading.Thread(target=run_srv, daemon=True)
            with rec._lock:
                rec.server_thread = t_srv
            t_srv.start()
            srv_started_evt.wait(timeout=2.0)

            rec.remote_port = self._open_consumer_reverse_leg(rec)

            # Atomic activation barrier: re-check cancellation right before setting active
            with self.lock:
                if self.revoke_epoch != open_epoch or rec._cancelled or not self.running:
                    raise RuntimeError("grant cancelled by revoke-all before activation")
                rec.auth_state = "active"

            if not skip_probe:
                self._verify_readiness(rec)

            # Re-verify cancellation after readiness probe before publishing ready
            with self.lock:
                if self.revoke_epoch != open_epoch or rec._cancelled or not self.running:
                    raise RuntimeError("grant cancelled by revoke-all during readiness probe")
                rec._setup_done = True
                rec.transport_state = "ready"

            pub = rec.to_public_dict()
            return {
                "ok": True,
                "grant": pub,
                "token": rec.token,
                "curlCommand": rec.safe_curl_command(),
                "authHeaderLine": f'header = "Authorization: Bearer {rec.token}"',
            }
        except Exception as e:
            rec.error = str(e)
            with rec._lock:
                rec._setup_done = True
                if local_stage_path and not rec.stage_path:
                    rec.stage_path = local_stage_path
            rec.teardown("revoked" if rec._cancelled else "failed")
            raise

    def revoke_grant(self, grant_id: str) -> dict:
        self.touch()
        with self.lock:
            rec = self.grants.get(grant_id)
        if not rec:
            return {"ok": False, "error": f"Unknown grantId: {grant_id}"}
        rec.teardown("revoked")
        return {"ok": True, "grant": rec.to_public_dict()}

    def revoke_all(self) -> dict:
        """
        Authoritative global cancellation barrier:
        1. Increment `revoke_epoch` so any in-progress `open_grant` fails closed before activation.
        2. Immediately mark ALL starting/active/exhausted/still-open grants cancelled and abort
           every active downstream + upstream socket BEFORE waiting on transport teardown.
        3. Tear down all remaining transports.
        """
        self.touch()
        with self.lock:
            self.revoke_epoch += 1
            recs = list(self.grants.values())

        targets = []
        for rec in recs:
            if (
                rec.auth_state in ("starting", "active", "exhausted")
                or rec.transport_state in ("connecting", "ready")
                or rec.has_active_sockets()
            ):
                rec.mark_cancelled_and_abort("revoked")
                targets.append(rec)

        for rec in targets:
            rec.teardown("revoked")
        return {"ok": True, "grants": [r.to_public_dict() for r in recs]}

    def get_token_bundle(self, grant_id: str) -> dict:
        self.touch()
        with self.lock:
            rec = self.grants.get(grant_id)
        if not rec:
            return {"ok": False, "error": f"Unknown grantId: {grant_id}"}
        if not rec.is_admitting():
            return {"ok": False, "error": f"Grant is no longer active ({rec.auth_state})"}
        return {
            "ok": True,
            "grantId": rec.grant_id,
            "token": rec.token,
            "remoteEndpoint": f"127.0.0.1:{rec.remote_port}",
            "curlCommand": rec.safe_curl_command(),
            "authHeaderLine": f'header = "Authorization: Bearer {rec.token}"',
        }

    def list_grants(self) -> dict:
        self.touch()
        with self.lock:
            recs = list(self.grants.values())
        recs.sort(key=lambda r: r.created_at, reverse=True)
        return {
            "ok": True,
            "daemonPid": os.getpid(),
            "grants": [r.to_public_dict() for r in recs],
        }

    def sweeper_loop(self):
        while self.running:
            time.sleep(0.5)
            with self.lock:
                recs = list(self.grants.values())
            active_count = 0
            for rec in recs:
                if rec.auth_state == "starting":
                    active_count += 1
                    continue
                if rec.auth_state == "active":
                    expired = time.time() >= rec.expires_at_wall or time.monotonic() >= rec.expires_at_mono
                    proc_dead = any(p.poll() is not None for _r, p in rec.procs) or (
                        rec.inner_supervisor_proc is not None and rec.inner_supervisor_proc.poll() is not None
                    )
                    if expired:
                        rec.teardown("expired")
                    elif proc_dead:
                        rec.error = "sidecar SSH transport closed unexpectedly"
                        rec.teardown("revoked")
                    else:
                        active_count += 1
                elif rec.auth_state == "exhausted" and rec.transport_state == "ready":
                    expired = time.time() >= rec.expires_at_wall or time.monotonic() >= rec.expires_at_mono
                    if expired:
                        rec.teardown("expired")
                    elif not rec.has_active_sockets():
                        rec.teardown("exhausted")
                    else:
                        active_count += 1
                elif rec.auth_state in ("expired", "revoked", "failed") and rec.transport_state == "ready":
                    rec.teardown(rec.auth_state)

            cutoff = time.time() - 1800
            with self.lock:
                for gid in list(self.grants.keys()):
                    r = self.grants[gid]
                    if r.auth_state not in ("starting", "active") and r.transport_state in ("cleaned", "unknown") and r.ended_at and r.ended_at < cutoff:
                        del self.grants[gid]

            if active_count == 0 and (time.monotonic() - self.last_activity) >= DAEMON_IDLE_EXIT_SEC:
                self.running = False
                break

    def handle_rpc(self, req: dict) -> dict:
        op = req.get("op")
        try:
            if op == "ping":
                self.touch()
                return {"ok": True, "pid": os.getpid()}
            if op == "list":
                return self.list_grants()
            if op == "open":
                return self.open_grant(req.get("payload") or {})
            if op == "revoke":
                return self.revoke_grant(req.get("grantId") or "")
            if op == "revoke-all":
                return self.revoke_all()
            if op == "token":
                return self.get_token_bundle(req.get("grantId") or "")
            if op == "shutdown":
                self.revoke_all()
                self.running = False
                return {"ok": True}
            return {"ok": False, "error": f"Unknown op: {op!r}"}
        except Exception as e:
            return {"ok": False, "error": str(e)}

    def serve_forever(self):
        ensure_private_dir(STATE_DIR)

        # Hold singleton flock for the ENTIRE daemon lifetime — eliminates cold-start split-brain!
        lock_path = os.path.join(STATE_DIR, "hub.lock")
        try:
            lock_fd = acquire_flock_safe(lock_path, nonblocking=True)
        except BlockingIOError:
            # Another singleton hub daemon already owns STATE_DIR — exit quietly without touching its socket!
            return

        ensure_private_dir(STAGING_DIR)
        bound_sock_id = None
        srv = None

        try:
            # Safe stale socket cleanup ONLY while holding exclusive singleton lock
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
            srv.settimeout(0.5)

            # Publish PID file atomically with strict 0600 permissions ONLY after listening
            atomic_write_private_file(PID_FILE, f"{os.getpid()}\n".encode("ascii"), mode=0o600)

            def on_term(_sig, _frame):
                self.running = False

            if threading.current_thread() is threading.main_thread():
                signal.signal(signal.SIGTERM, on_term)
                signal.signal(signal.SIGINT, on_term)

            sweeper = threading.Thread(target=self.sweeper_loop, daemon=True)
            sweeper.start()

            while self.running:
                try:
                    conn, _ = srv.accept()
                except socket.timeout:
                    continue
                except OSError:
                    break
                threading.Thread(target=self._serve_client, args=(conn,), daemon=True).start()
        finally:
            self.revoke_all()
            if srv is not None:
                try:
                    srv.close()
                except OSError:
                    pass
            # Ownership-verified unlink of our exact bound socket inode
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
            # Purge empty staging dir so clean shutdown leaves zero leftover artifacts
            try:
                if os.path.isdir(STAGING_DIR) and not os.path.islink(STAGING_DIR):
                    for fn in os.listdir(STAGING_DIR):
                        fp = os.path.join(STAGING_DIR, fn)
                        if os.path.isfile(fp) and not os.path.islink(fp):
                            os.unlink(fp)
                    os.rmdir(STAGING_DIR)
            except OSError:
                pass
            release_flock_and_unlink(lock_fd, lock_path)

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
                    err = (json.dumps({"ok": False, "error": "RPC payload exceeds limit"}) + "\n").encode("utf-8")
                    conn.sendall(err)
                    return
                chunks.append(data)
                if b"\n" in data:
                    break
            raw = b"".join(chunks).decode("utf-8", errors="replace").strip()
            if not raw:
                return
            req = json.loads(raw)
            resp = self.handle_rpc(req)
            out = (json.dumps(resp, ensure_ascii=False) + "\n").encode("utf-8")
            conn.sendall(out)
        except Exception as e:
            try:
                err = (json.dumps({"ok": False, "error": str(e)}) + "\n").encode("utf-8")
                conn.sendall(err)
            except OSError:
                pass
        finally:
            try:
                conn.close()
            except OSError:
                pass


def rpc_call(req: dict, auto_start: bool = False, timeout: float = 35.0) -> dict:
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
    except (FileNotFoundError, ConnectionRefusedError):
        if not auto_start:
            if req.get("op") == "list":
                return {"ok": True, "daemonPid": None, "grants": []}
            return {"ok": False, "error": "grant hub daemon is not running"}
    except OSError as e:
        if not auto_start:
            return {"ok": False, "error": f"control socket error: {e}"}

    # Serialized singleton cold-start behind `hub.start.lock`
    ensure_private_dir(STATE_DIR)
    start_lock_path = os.path.join(STATE_DIR, "hub.start.lock")
    start_fd = acquire_flock_safe(start_lock_path, nonblocking=False)
    try:
        # Re-check after winning start lock: a peer may have just booted the singleton daemon
        try:
            return try_once()
        except (FileNotFoundError, ConnectionRefusedError, OSError):
            pass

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
        raise RuntimeError("Failed to start local Anytime grant hub daemon")
    finally:
        release_flock_and_unlink(start_fd, start_lock_path)


def main():
    parser = argparse.ArgumentParser(description="Anytime zero-intrusion grant & push engine")
    sub = parser.add_subparsers(dest="cmd", required=True)

    sub.add_parser("_serve")
    sub.add_parser("list")
    sub.add_parser("revoke-all")
    sub.add_parser("shutdown")

    p_open = sub.add_parser("open")
    p_open.add_argument("--payload", help="JSON payload string (otherwise read from stdin)")
    p_open.add_argument("--payload-file", help="Path to JSON payload file")

    p_push = sub.add_parser("push")
    p_push.add_argument("--payload", help="JSON payload string (otherwise read from stdin)")
    p_push.add_argument("--payload-file", help="Path to JSON payload file")

    p_rev = sub.add_parser("revoke")
    p_rev.add_argument("grant_id")

    p_tok = sub.add_parser("token")
    p_tok.add_argument("grant_id")

    p_route = sub.add_parser("resolve-route")
    p_route.add_argument("machine", nargs="?", default="local")
    p_route.add_argument("--transport", default="auto")

    args = parser.parse_args()

    try:
        if args.cmd == "_serve":
            HubDaemon().serve_forever()
            return

        if args.cmd == "resolve-route":
            route = resolve_node_route(args.machine, transport_pref=args.transport)
            print(json.dumps({"ok": True, "route": route}, ensure_ascii=False))
            return

        if args.cmd == "push":
            if args.payload_file:
                with open(args.payload_file, "r", encoding="utf-8") as f:
                    raw = f.read()
            else:
                raw = args.payload if args.payload is not None else sys.stdin.read()
            payload = json.loads(raw or "{}")
            print(json.dumps(handle_push(payload), ensure_ascii=False))
            return

        if args.cmd == "open":
            if args.payload_file:
                with open(args.payload_file, "r", encoding="utf-8") as f:
                    raw = f.read()
            else:
                raw = args.payload if args.payload is not None else sys.stdin.read()
            payload = json.loads(raw or "{}")
            resp = rpc_call({"op": "open", "payload": payload}, auto_start=True, timeout=45.0)
            print(json.dumps(resp, ensure_ascii=False))
            if not resp.get("ok"):
                sys.exit(1)
            return

        if args.cmd == "list":
            resp = rpc_call({"op": "list"}, auto_start=False)
            print(json.dumps(resp, ensure_ascii=False))
            return

        if args.cmd == "revoke":
            resp = rpc_call({"op": "revoke", "grantId": args.grant_id}, auto_start=False)
            print(json.dumps(resp, ensure_ascii=False))
            if not resp.get("ok"):
                sys.exit(1)
            return

        if args.cmd == "revoke-all":
            resp = rpc_call({"op": "revoke-all"}, auto_start=False)
            print(json.dumps(resp, ensure_ascii=False))
            if not resp.get("ok"):
                sys.exit(1)
            return

        if args.cmd == "token":
            resp = rpc_call({"op": "token", "grantId": args.grant_id}, auto_start=False)
            print(json.dumps(resp, ensure_ascii=False))
            if not resp.get("ok"):
                sys.exit(1)
            return

        if args.cmd == "shutdown":
            resp = rpc_call({"op": "shutdown"}, auto_start=False)
            print(json.dumps(resp, ensure_ascii=False))
            return
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()
