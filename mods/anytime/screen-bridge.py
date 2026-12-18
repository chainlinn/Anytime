#!/usr/bin/env python3
"""Native macOS Screen Sharing launcher & auto-cleaning SSH tunnel supervisor for Anytime.

Routing strategy (zero config):
  1. 1-hop direct machine without SSH ProxyCommand/ProxyJump:
     Fast 350ms TCP probe to `<resolvedHost>:5900`.
     - Reachable -> direct `open vnc://<resolvedHost>` (full Apple High Performance, zero daemon).
  2. Otherwise (proxied via 7890, firewalled 5900, or 2-hop `anytime-via` bridged machine):
     - Starts a lightweight detached supervisor daemon owning a deterministic fixed local port
       (`15900..16799`, so macOS Keychain remembers the Screen Sharing password permanently).
     - Supervisor spawns child `ssh -N -L 127.0.0.1:<ephemeral>:127.0.0.1:5900` in its own
       process group (`start_new_session=True`), forwarding local VNC connections with exact
       socket reference counting (`active_conns`).
     - Strict automatic teardown:
         * Initial grace window (45s): if Screen Sharing never connects, tears down automatically.
         * Disconnect teardown: once Screen Sharing closes (`active_conns == 0` for 8s),
           immediately terminates the SSH process group, closes the port, and removes state.
         * Transport drop: if child SSH dies (sleep/offline), immediately drops client sockets,
           reaps child SSH, and exits cleanly.
         * Explicit `--stop <name>` / `--stop-all`: terminates supervisor + SSH group & verifies
           port release.
"""
import argparse
import atexit
import json
import os
import re
import shlex
import signal
import socket
import subprocess
import sys
import threading
import time
from typing import Optional
import zlib

STATE_DIR = f"/tmp/anytime-screen-{os.getuid()}"
PORT_BASE = 15900
PORT_SPAN = 900
DIRECT_PROBE_TIMEOUT_SEC = 0.35
PROXY_PORT = 7890
INITIAL_GRACE_SEC = 45.0
IDLE_AFTER_CLOSE_SEC = 8.0
SSH_READY_TIMEOUT_SEC = 12.0


def safe_name(name: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", name.strip())[:64] or "node"


def deterministic_port(machine_name: str) -> int:
    return PORT_BASE + (zlib.crc32(machine_name.encode("utf-8")) % PORT_SPAN)


def ensure_state_dir() -> None:
    os.makedirs(STATE_DIR, mode=0o700, exist_ok=True)
    try:
        os.chmod(STATE_DIR, 0o700)
    except OSError:
        pass


def state_path(machine_name: str) -> str:
    return os.path.join(STATE_DIR, f"{safe_name(machine_name)}.json")


def is_pid_alive(pid: Optional[int]) -> bool:
    if not pid or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def pid_matches_screen_bridge(pid: int) -> bool:
    if not is_pid_alive(pid):
        return False
    try:
        res = subprocess.run(
            ["ps", "-p", str(pid), "-o", "command="],
            capture_output=True,
            text=True,
            timeout=2,
        )
        cmd = (res.stdout or "").strip()
        return "screen-bridge.py" in cmd or "ssh" in cmd
    except Exception:
        return True


def kill_pid_or_pgid(pid: Optional[int], wait_sec: float = 2.0, as_group: bool = False) -> None:
    if not pid or pid <= 0 or not is_pid_alive(pid):
        return
    if not pid_matches_screen_bridge(pid):
        return
    try:
        if as_group:
            os.killpg(pid, signal.SIGTERM)
        else:
            os.kill(pid, signal.SIGTERM)
    except OSError:
        pass
    deadline = time.monotonic() + wait_sec
    while time.monotonic() < deadline:
        if not is_pid_alive(pid):
            return
        time.sleep(0.08)
    try:
        if as_group:
            os.killpg(pid, signal.SIGKILL)
        else:
            os.kill(pid, signal.SIGKILL)
    except OSError:
        pass


def tcp_probe(host: str, port: int, timeout: float = 0.35) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def pick_free_ephemeral_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def pick_listen_port(machine_name: str) -> int:
    preferred = deterministic_port(machine_name)
    for offset in range(25):
        cand = PORT_BASE + ((preferred - PORT_BASE + offset) % PORT_SPAN)
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
                s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                s.bind(("127.0.0.1", cand))
                return cand
        except OSError:
            continue
    return pick_free_ephemeral_port()


def read_state(path: str) -> Optional[dict]:
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def write_state_atomic(path: str, data: dict) -> None:
    ensure_state_dir()
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    os.replace(tmp, path)


def remove_state_file(path: str) -> None:
    try:
        os.unlink(path)
    except OSError:
        pass


def cleanup_stale_record(path: str) -> Optional[dict]:
    """Return live state dict if daemon + child SSH are genuinely alive (zero socket probes)."""
    rec = read_state(path)
    if not rec:
        remove_state_file(path)
        return None
    if rec.get("status") != "ready":
        # Allow a freshly starting record (<20s) to finish; reap truly stale failed/partial files
        started = int(rec.get("startedAt") or 0)
        if rec.get("status") == "failed" or (started and (int(time.time() * 1000) - started) > 20000):
            remove_state_file(path)
        return None
    dpid = rec.get("pid")
    spid = rec.get("sshPid")
    port = rec.get("port")
    if (
        isinstance(port, int)
        and is_pid_alive(dpid)
        and pid_matches_screen_bridge(dpid)
        and is_pid_alive(spid)
    ):
        return rec
    # Stale/crashed daemon: reap any orphan ssh child group and remove state
    if spid and is_pid_alive(spid):
        kill_pid_or_pgid(spid, wait_sec=1.0, as_group=True)
    if dpid and is_pid_alive(dpid):
        kill_pid_or_pgid(dpid, wait_sec=1.0, as_group=False)
    remove_state_file(path)
    return None


def find_hc_bin() -> str:
    for cand in ("hc", os.path.expanduser("~/.local/bin/hc"), "/usr/local/bin/hc", "/opt/homebrew/bin/hc"):
        if cand == "hc":
            try:
                r = subprocess.run(["/bin/sh", "-c", "command -v hc"], capture_output=True, text=True, timeout=2)
                if r.returncode == 0 and r.stdout.strip():
                    return r.stdout.strip()
            except Exception:
                pass
        elif os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return "hc"


def list_hc_machines() -> list:
    try:
        res = subprocess.run([find_hc_bin(), "machine", "ls", "--json"], capture_output=True, text=True, timeout=5)
        if res.returncode != 0:
            return []
        return json.loads(res.stdout).get("machines") or []
    except Exception:
        return []


def parse_ssh_target(raw: str):
    s = (raw or "").strip()
    if s.startswith("ssh://"):
        s = s[6:]
    # Strip trailing slash if any
    s = s.rstrip("/")
    m = re.match(r"^(?:([^@\s]+)@)?(\[[0-9A-Fa-f:]+\]|[^:\s]+)(?::([0-9]{1,5}))?$", s)
    if not m:
        return s, None
    user, host, port_str = m.group(1), m.group(2), m.group(3)
    host_full = f"{user}@{host}" if user else host
    port = int(port_str) if port_str else None
    return host_full, port


def parse_relay_via_target(target: str) -> Optional[dict]:
    s = (target or "").strip()
    short = re.match(
        r"^(?:(?:~/\.local/bin/)?anytime-via)\s+([A-Za-z0-9._-]+)\s+([A-Za-z0-9._:@/\[\]-]+)$",
        s,
    )
    if short:
        return {"jumpHint": short.group(1), "destTarget": short.group(2)}
    if "relay-ssh.sh" in s:
        legacy = re.match(r"^'[^']*relay-ssh\.sh'\s+'([^']+)'\s+'([^']+)'$", s)
        if legacy:
            return {"jumpHint": legacy.group(1), "destTarget": legacy.group(2)}
    return None


def resolve_ssh_effective(host_spec: str, port: Optional[int] = None) -> dict:
    cmd = ["ssh", "-G"]
    if port:
        cmd.extend(["-p", str(port)])
    cmd.extend(["--", host_spec])
    out = {"hostname": host_spec.split("@")[-1].strip("[]"), "proxycommand": "none", "proxyjump": "none"}
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=3)
        if res.returncode == 0:
            for ln in res.stdout.splitlines():
                parts = ln.strip().split(None, 1)
                if len(parts) == 2 and parts[0].lower() in out:
                    out[parts[0].lower()] = parts[1].strip()
    except Exception:
        pass
    return out


def resolve_machine_route(machine_name: str, raw_target_override: Optional[str] = None) -> dict:
    machines = list_hc_machines()
    by_name = {m.get("name"): m for m in machines if isinstance(m, dict) and m.get("name")}
    m = by_name.get(machine_name)

    if not m:
        if raw_target_override:
            host, port = parse_ssh_target(raw_target_override)
            return {"kind": "direct", "name": machine_name, "host": host, "port": port}
        raise ValueError(f"未在 hc 中找到设备 {machine_name}")

    if not m.get("via"):
        host, port = parse_ssh_target(m.get("target") or "")
        return {"kind": "direct", "name": machine_name, "host": host, "port": port}

    parsed = parse_relay_via_target(m.get("target") or "")
    if not parsed:
        raise ValueError(f"设备 {machine_name} 为自定义/反向通道，暂不支持自动 SSH 屏幕转发")

    jump_hint = parsed["jumpHint"]
    dest_host, dest_port = parse_ssh_target(parsed["destTarget"])
    jump_m = next(
        (c for c in machines if isinstance(c, dict) and not c.get("via") and (c.get("name") == jump_hint or (c.get("target") or "").strip() == jump_hint)),
        None,
    )
    jump_raw = (jump_m.get("target") or jump_hint) if jump_m else jump_hint
    jump_host, jump_port = parse_ssh_target(jump_raw)
    return {
        "kind": "bridged",
        "name": machine_name,
        "jumpHost": jump_host,
        "jumpPort": jump_port,
        "destHost": dest_host,
        "destPort": dest_port,
    }


def build_ssh_tunnel_argv(route: dict, local_port: int, use_http_proxy: bool = False) -> list:
    argv = [
        "ssh",
        "-N",
        "-T",
        "-o", "BatchMode=yes",
        "-o", "ExitOnForwardFailure=yes",
        "-o", "ConnectTimeout=10",
        "-o", "ServerAliveInterval=10",
        "-o", "ServerAliveCountMax=3",
        "-o", "ControlMaster=no",
        "-o", "ControlPath=none",
        "-o", "ForwardAgent=no",
        "-o", "ForwardX11=no",
        "-L", f"127.0.0.1:{local_port}:127.0.0.1:5900",
    ]
    if route["kind"] == "direct":
        if use_http_proxy:
            argv.extend(["-o", f"ProxyCommand=nc -X connect -x 127.0.0.1:{PROXY_PORT} %h %p"])
        if route.get("port"):
            argv.extend(["-p", str(route["port"])])
        argv.extend(["--", route["host"]])
        return argv

    if route["kind"] == "bridged":
        jump_spec = f"{route['jumpHost']}:{route['jumpPort']}" if route.get("jumpPort") else route["jumpHost"]
        argv.extend(["-J", jump_spec])
        if route.get("destPort"):
            argv.extend(["-p", str(route["destPort"])])
        argv.extend(["--", route["destHost"]])
        return argv

    raise ValueError(f"Unsupported route kind: {route['kind']}")


def launch_vnc_url(url: str) -> None:
    subprocess.Popen(
        ["open", url],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )


def run_daemon(
    machine_name: str,
    listen_port: int,
    ssh_port: int,
    ssh_argv: list,
    grace_sec: float = INITIAL_GRACE_SEC,
    idle_sec: float = IDLE_AFTER_CLOSE_SEC,
) -> int:
    """Detached supervisor: owns `listen_port` + child `ssh` process group with exact conn tracking."""
    spath = state_path(machine_name)
    stop_event = threading.Event()
    lock = threading.Lock()
    active_conns = 0
    ever_connected = False
    started_mono = time.monotonic()
    last_activity_mono = started_mono
    open_sockets = set()
    ssh_proc = None
    server_sock = None

    def update_state_locked():
        if not ssh_proc:
            return
        write_state_atomic(
            spath,
            {
                "status": "ready",
                "machine": machine_name,
                "port": listen_port,
                "sshPort": ssh_port,
                "pid": os.getpid(),
                "sshPid": ssh_proc.pid,
                "activeConns": active_conns,
                "everConnected": ever_connected,
                "startedAt": int(time.time() * 1000),
            },
        )

    def cleanup_all():
        stop_event.set()
        if server_sock is not None:
            try:
                server_sock.close()
            except OSError:
                pass
        with lock:
            socks = list(open_sockets)
            open_sockets.clear()
        for sk in socks:
            try:
                sk.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                sk.close()
            except OSError:
                pass
        if ssh_proc is not None:
            try:
                os.killpg(ssh_proc.pid, signal.SIGTERM)
            except OSError:
                pass
            if ssh_proc.poll() is None:
                try:
                    ssh_proc.wait(timeout=2.0)
                except subprocess.TimeoutExpired:
                    try:
                        os.killpg(ssh_proc.pid, signal.SIGKILL)
                    except OSError:
                        pass
                    try:
                        ssh_proc.wait(timeout=1.0)
                    except Exception:
                        pass
        # Only remove state file if it still belongs to our PID (never clobber a newer daemon)
        cur = read_state(spath)
        if cur is None or cur.get("pid") == os.getpid():
            remove_state_file(spath)

    def on_signal(_signum, _frame):
        stop_event.set()

    def on_poke(_signum, _frame):
        nonlocal last_activity_mono
        with lock:
            last_activity_mono = time.monotonic()

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)
    signal.signal(signal.SIGHUP, on_signal)
    if hasattr(signal, "SIGUSR1"):
        signal.signal(signal.SIGUSR1, on_poke)
    atexit.register(cleanup_all)

    try:
        # 1. Spawn child SSH in its own process group so teardown kills any ProxyCommand children too
        ssh_proc = subprocess.Popen(
            ssh_argv,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )

        # Wait for SSH forward on `ssh_port` to become ready
        ready_deadline = time.monotonic() + SSH_READY_TIMEOUT_SEC
        ready = False
        while time.monotonic() < ready_deadline and not stop_event.is_set():
            if ssh_proc.poll() is not None:
                break
            if tcp_probe("127.0.0.1", ssh_port, timeout=0.2):
                ready = True
                break
            time.sleep(0.12)

        if not ready:
            err_text = ""
            try:
                if ssh_proc.poll() is None:
                    kill_pid_or_pgid(ssh_proc.pid, wait_sec=1.0, as_group=True)
                _, err_b = ssh_proc.communicate(timeout=1.5)
                err_text = (err_b or b"").decode("utf-8", errors="replace").strip()
            except Exception:
                pass
            write_state_atomic(
                spath,
                {
                    "machine": machine_name,
                    "status": "failed",
                    "pid": os.getpid(),
                    "startedAt": int(time.time() * 1000),
                    "error": err_text.splitlines()[-1] if err_text else "SSH 隧道建立超时",
                },
            )
            return 1

        # 2. Bind owned fixed local port for Screen Sharing.app
        server_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        server_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server_sock.bind(("127.0.0.1", listen_port))
        server_sock.listen(16)
        server_sock.settimeout(0.5)

        with lock:
            update_state_locked()

        def splice(src: socket.socket, dst: socket.socket):
            try:
                while not stop_event.is_set():
                    data = src.recv(65536)
                    if not data:
                        break
                    dst.sendall(data)
            except OSError:
                pass
            finally:
                try:
                    dst.shutdown(socket.SHUT_WR)
                except OSError:
                    pass

        def handle_client(client_sock: socket.socket):
            nonlocal active_conns, ever_connected, last_activity_mono
            upstream = None
            try:
                upstream = socket.create_connection(("127.0.0.1", ssh_port), timeout=5.0)
            except OSError:
                try:
                    client_sock.close()
                except OSError:
                    pass
                return

            with lock:
                active_conns += 1
                ever_connected = True
                last_activity_mono = time.monotonic()
                open_sockets.add(client_sock)
                open_sockets.add(upstream)
                update_state_locked()

            t1 = threading.Thread(target=splice, args=(client_sock, upstream), daemon=True)
            t2 = threading.Thread(target=splice, args=(upstream, client_sock), daemon=True)
            t1.start()
            t2.start()
            t1.join()
            t2.join()

            for sk in (client_sock, upstream):
                try:
                    sk.close()
                except OSError:
                    pass

            with lock:
                open_sockets.discard(client_sock)
                open_sockets.discard(upstream)
                active_conns = max(0, active_conns - 1)
                last_activity_mono = time.monotonic()
                update_state_locked()

        # 3. Main supervisor loop: accept connections + enforce strict teardown conditions
        while not stop_event.is_set():
            if ssh_proc.poll() is not None:
                # Transport dropped -> tear down immediately!
                break

            now = time.monotonic()
            with lock:
                conns = active_conns
                seen = ever_connected
                idle_for = now - last_activity_mono

            if conns == 0:
                if seen and idle_for >= idle_sec:
                    # Screen Sharing closed -> clean teardown!
                    break
                if not seen and idle_for >= grace_sec:
                    # User cancelled password prompt / never connected -> clean teardown!
                    break

            try:
                client_sock, _ = server_sock.accept()
            except socket.timeout:
                continue
            except OSError:
                break

            threading.Thread(target=handle_client, args=(client_sock,), daemon=True).start()

        return 0
    finally:
        cleanup_all()


def spawn_supervisor(machine_name: str, route: dict, use_http_proxy: bool) -> dict:
    listen_port = pick_listen_port(machine_name)
    ssh_port = pick_free_ephemeral_port()
    ssh_argv = build_ssh_tunnel_argv(route, ssh_port, use_http_proxy=use_http_proxy)
    spath = state_path(machine_name)
    remove_state_file(spath)

    daemon_argv = [
        sys.executable,
        os.path.abspath(__file__),
        "--daemon",
        "--machine", machine_name,
        "--listen-port", str(listen_port),
        "--ssh-port", str(ssh_port),
        "--ssh-argv-json", json.dumps(ssh_argv),
    ]
    subprocess.Popen(
        daemon_argv,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )

    deadline = time.monotonic() + SSH_READY_TIMEOUT_SEC + 1.5
    while time.monotonic() < deadline:
        rec = read_state(spath)
        if rec:
            if rec.get("status") == "failed":
                err = rec.get("error") or "SSH 隧道建立失败"
                remove_state_file(spath)
                return {"ok": False, "error": err}
            if rec.get("status") == "ready" and is_pid_alive(rec.get("pid")) and is_pid_alive(rec.get("sshPid")):
                return {"ok": True, "mode": "tunnel", "port": listen_port, "pid": rec["pid"], "viaProxy": use_http_proxy}
        time.sleep(0.12)

    cleanup_stale_record(spath)
    return {"ok": False, "error": "SSH 隧道建立超时"}


def cmd_open(machine_name: str, raw_target: Optional[str] = None, no_launch: bool = False) -> dict:
    ensure_state_dir()
    spath = state_path(machine_name)

    # 1. Reuse live tunnel if already running
    live = cleanup_stale_record(spath)
    if live:
        try:
            if hasattr(signal, "SIGUSR1"):
                os.kill(live["pid"], signal.SIGUSR1)
        except OSError:
            pass
        url = f"vnc://127.0.0.1:{live['port']}"
        if not no_launch:
            launch_vnc_url(url)
        return {"ok": True, "mode": "tunnel", "reused": True, "port": live["port"], "pid": live["pid"], "url": url}

    # 2. Resolve route from hc
    try:
        route = resolve_machine_route(machine_name, raw_target)
    except Exception as e:
        return {"ok": False, "error": str(e)}

    # 3. For 1-hop direct machines without custom SSH proxy, test fast direct 5900 first
    if route["kind"] == "direct":
        eff = resolve_ssh_effective(route["host"], route.get("port"))
        has_ssh_proxy = eff["proxycommand"].lower() != "none" or eff["proxyjump"].lower() != "none"
        resolved_host = eff["hostname"]
        if not has_ssh_proxy and resolved_host and tcp_probe(resolved_host, 5900, timeout=DIRECT_PROBE_TIMEOUT_SEC):
            url = f"vnc://{resolved_host}"
            if not no_launch:
                launch_vnc_url(url)
            return {"ok": True, "mode": "direct", "host": resolved_host, "url": url}

        # Try standard SSH tunnel first (inherits ~/.ssh/config)
        res = spawn_supervisor(machine_name, route, use_http_proxy=False)
        if not res["ok"] and not has_ssh_proxy and tcp_probe("127.0.0.1", PROXY_PORT, timeout=0.2):
            # Fallback through local 127.0.0.1:7890 HTTP CONNECT proxy
            res = spawn_supervisor(machine_name, route, use_http_proxy=True)
    else:
        res = spawn_supervisor(machine_name, route, use_http_proxy=False)

    if not res["ok"]:
        return res

    url = f"vnc://127.0.0.1:{res['port']}"
    if not no_launch:
        launch_vnc_url(url)
    res["url"] = url
    return res


def cmd_stop(machine_name: str) -> dict:
    spath = state_path(machine_name)
    rec = read_state(spath)
    if not rec:
        return {"ok": True, "stopped": False}
    dpid = rec.get("pid")
    spid = rec.get("sshPid")
    if dpid and is_pid_alive(dpid):
        kill_pid_or_pgid(dpid, wait_sec=2.0, as_group=False)
    if spid and is_pid_alive(spid):
        kill_pid_or_pgid(spid, wait_sec=1.5, as_group=True)
    remove_state_file(spath)
    return {"ok": True, "stopped": True, "machine": machine_name}


def cmd_stop_all() -> dict:
    stopped = []
    if os.path.isdir(STATE_DIR):
        for fn in os.listdir(STATE_DIR):
            if not fn.endswith(".json"):
                continue
            p = os.path.join(STATE_DIR, fn)
            rec = read_state(p)
            if rec:
                if rec.get("pid"):
                    kill_pid_or_pgid(rec["pid"], wait_sec=1.5, as_group=False)
                if rec.get("sshPid"):
                    kill_pid_or_pgid(rec["sshPid"], wait_sec=1.5, as_group=True)
                stopped.append(rec.get("machine") or fn[:-5])
            remove_state_file(p)
    return {"ok": True, "stopped": stopped}


def cmd_status() -> dict:
    tunnels = []
    if os.path.isdir(STATE_DIR):
        for fn in sorted(os.listdir(STATE_DIR)):
            if not fn.endswith(".json"):
                continue
            p = os.path.join(STATE_DIR, fn)
            live = cleanup_stale_record(p)
            if live:
                tunnels.append({
                    "machine": live.get("machine"),
                    "port": live.get("port"),
                    "pid": live.get("pid"),
                    "activeConns": live.get("activeConns", 0),
                    "startedAt": live.get("startedAt", 0),
                })
    return {"ok": True, "tunnels": tunnels}


def main():
    parser = argparse.ArgumentParser(description="Anytime native Screen Sharing bridge")
    parser.add_argument("--open", dest="open_machine", help="Open native Screen Sharing for machine")
    parser.add_argument("--target", dest="raw_target", help="Optional SSH target override")
    parser.add_argument("--no-launch", action="store_true", help="Do not run `open vnc://` (testing)")
    parser.add_argument("--stop", dest="stop_machine", help="Stop screen tunnel for machine")
    parser.add_argument("--stop-all", action="store_true", help="Stop all active screen tunnels")
    parser.add_argument("--status", action="store_true", help="List live screen tunnels")
    # Internal daemon flags
    parser.add_argument("--daemon", action="store_true")
    parser.add_argument("--machine")
    parser.add_argument("--listen-port", type=int)
    parser.add_argument("--ssh-port", type=int)
    parser.add_argument("--ssh-argv-json")
    parser.add_argument("--grace-sec", type=float, default=INITIAL_GRACE_SEC)
    parser.add_argument("--idle-sec", type=float, default=IDLE_AFTER_CLOSE_SEC)
    args = parser.parse_args()

    if args.daemon:
        ssh_argv = json.loads(args.ssh_argv_json or "[]")
        code = run_daemon(
            args.machine,
            args.listen_port,
            args.ssh_port,
            ssh_argv,
            grace_sec=args.grace_sec,
            idle_sec=args.idle_sec,
        )
        sys.exit(code)

    if args.open_machine:
        out = cmd_open(args.open_machine, raw_target=args.raw_target, no_launch=args.no_launch)
    elif args.stop_machine:
        out = cmd_stop(args.stop_machine)
    elif args.stop_all:
        out = cmd_stop_all()
    else:
        out = cmd_status()
    print(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    main()
