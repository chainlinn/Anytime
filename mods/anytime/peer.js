// Anytime — Native HC Reverse & Cross-Node Peer Link Controller.
//
// Bridges Anytime UI modules (`topology.js`, `main.js`) to `mods/anytime/peer-bridge.py`:
// - Allows any node X in A's reachability tree to discover & connect to any other node Y
//   natively inside X's `hc` (`hc machine add --temp --via ...`), granting full HC capabilities
//   (`hc ls`, `hc read`, `hc send`, `hc run`, `hc exec`, `hc file read/write`) without copying
//   SSH keys or requiring inbound firewall access from X to B/A.
// - On disconnect / TTL expiry / drop, removes the temporary machine from X (`hc machine rm`)
//   and tears down the reverse sidecar tunnel cleanly.

import { appHome, exec, machines as liveMachines, setShared, shared } from "herdr";
import { isValidHcName, resolveRelayRoute } from "./relay.js";

const MOD = "anytime";
const PEER_STATE_KEY = "peer.state";

export function peerScriptPath() {
  return `${appHome()}/mods/${MOD}/peer-bridge.py`;
}

export function peerState() {
  const s = shared(PEER_STATE_KEY);
  if (s && typeof s === "object" && !Array.isArray(s)) return s;
  return { daemonPid: null, links: [], updatedAt: 0 };
}

export function allPeers() {
  const list = peerState().links;
  return Array.isArray(list) ? list : [];
}

export function activePeers() {
  const list = allPeers();
  const now = Date.now();
  return list.filter((l) => {
    if (!l) return false;
    if (l.state === "connecting") return true;
    if (l.state === "active") return !l.expiresAt || l.expiresAt > now;
    if (l.cleanupState === "cleaning") return true;
    return false;
  });
}

function sanitizeDiagnostic(text, secretToken = "") {
  if (text == null) return null;
  let out = String(text);
  if (secretToken && typeof secretToken === "string") {
    out = out.split(secretToken).join("[REDACTED]");
  }
  out = out.replace(/ANYTIME_HC_AUTH\s+\S+/g, "ANYTIME_HC_AUTH [REDACTED]");
  out = out.replace(
    /(base64\.b64decode\([^)]*\)\)?["']?\s+\d+\s+)(['"]?)[A-Za-z0-9_-]{16,}\2/g,
    "$1[REDACTED]",
  );
  return out;
}

function sanitizeLink(l) {
  if (!l || typeof l !== "object") return l;
  const { token, ...rest } = l;
  const secret = typeof token === "string" ? token : "";
  if (rest.error != null) {
    rest.error = sanitizeDiagnostic(rest.error, secret);
  }
  return rest;
}

function publishPeerList(links, daemonPid = null) {
  const safeLinks = Array.isArray(links) ? links.map(sanitizeLink) : [];
  setShared(PEER_STATE_KEY, {
    daemonPid: daemonPid ?? null,
    links: safeLinks,
    updatedAt: Date.now(),
  });
}

export function inspectPeerRoute(machineName, allMachinesList = null) {
  const normalized = typeof machineName === "string" ? machineName.trim() : "";
  if (!normalized || normalized === "local" || normalized === "this-computer") {
    return {
      machine: "local",
      kind: "local",
      jumpName: null,
      connected: true,
      trustDisclosure: "local",
      trustLabel: "本机中枢",
    };
  }
  const list = Array.isArray(allMachinesList) ? allMachinesList : (liveMachines() ?? []);
  const m = list.find((x) => x?.name === normalized) ?? null;
  if (!m) {
    return {
      machine: normalized,
      kind: "unknown",
      jumpName: null,
      connected: false,
      trustDisclosure: "unknown",
      trustLabel: "未知设备",
    };
  }
  const isConnected = typeof m.state === "string"
    ? m.state === "connected"
    : (typeof m.connected === "boolean" ? m.connected : m.layout !== "unavailable");
  const relay = resolveRelayRoute(m.name, m, list);
  if (relay && relay.parentName) {
    return {
      machine: m.name,
      kind: "nested",
      jumpName: relay.parentName,
      connected: isConnected,
      trustDisclosure: "nested-via-jump",
      trustLabel: `经 ${relay.parentName} 中转`,
    };
  }
  if (m.via) {
    return {
      machine: m.name,
      kind: "unsupported-via",
      jumpName: null,
      connected: isConnected,
      trustDisclosure: "unsupported-via",
      trustLabel: "自定义通道（暂不支持）",
    };
  }
  return {
    machine: m.name,
    kind: "direct",
    jumpName: null,
    connected: isConnected,
    trustDisclosure: "direct-ssh",
    trustLabel: "直连 SSH",
  };
}

export function describePeerTopology(consumerMachine, providerMachine = "local", allMachinesList = null) {
  const c = inspectPeerRoute(consumerMachine, allMachinesList);
  const p = inspectPeerRoute(providerMachine, allMachinesList);
  const viaJump = c.jumpName || p.jumpName || null;
  return {
    consumer: c,
    provider: p,
    viaJump,
    trustNote: viaJump
      ? `反向 HC 挂载 · 经 ${viaJump} 中转 · 断开自动移除设备`
      : "反向 HC 挂载 · 本机直连中转 · 断开自动移除设备",
  };
}

async function runBridge(args, timeout = 55000) {
  const script = peerScriptPath();
  let res;
  try {
    res = await exec("python3", [script, ...args], { timeout });
  } catch (err) {
    const errMsg = sanitizeDiagnostic(String(err?.message ?? err ?? "peer-bridge exec failed")) || "peer-bridge exec failed";
    return { ok: false, error: errMsg.slice(0, 260) };
  }
  const raw = (res.stdout || "").trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        if (parsed.error != null) parsed.error = sanitizeDiagnostic(parsed.error);
        if (parsed.link) parsed.link = sanitizeLink(parsed.link);
        if (Array.isArray(parsed.links)) parsed.links = parsed.links.map(sanitizeLink);
        return parsed;
      }
    } catch {}
  }
  const errText = sanitizeDiagnostic((res.stderr || raw || `peer-bridge exited (${res.code})`).trim()) || "peer-bridge failed";
  return { ok: false, error: errText.slice(0, 260) };
}

function normalizeMachineArg(name) {
  if (name == null) return "local";
  const s = String(name).trim();
  if (!s || s === "local" || s === "this-computer") return "local";
  if (!isValidHcName(s)) throw new Error(`无效的设备名: ${s}`);
  return s;
}

// Establish a live temporary HC peer machine on `consumer` pointing to `provider`
export async function connectPeer({
  consumer,
  provider = "local",
  alias = "",
  ttlSec = 0,
  consumerTransport = "auto",
  providerTransport = "auto",
}) {
  let cName;
  let pName;
  try {
    cName = normalizeMachineArg(consumer);
    pName = normalizeMachineArg(provider);
  } catch (err) {
    return { ok: false, error: err.message };
  }

  let normalizedTtl = 0;
  if (ttlSec !== undefined && ttlSec !== null) {
    if (typeof ttlSec !== "number" || !Number.isInteger(ttlSec)) {
      return { ok: false, error: "ttlSec 必须为整数（0 表示手动断开，或 30~28800 秒）" };
    }
    if (ttlSec !== 0 && (ttlSec < 30 || ttlSec > 28800)) {
      return { ok: false, error: "ttlSec 必须为 0 或 30~28800 秒" };
    }
    normalizedTtl = ttlSec;
  }

  const payload = {
    consumer: cName,
    provider: pName,
    alias: String(alias || "").trim(),
    ttlSec: normalizedTtl,
    consumerTransport,
    providerTransport,
  };
  const resp = await runBridge(["connect", "--payload", JSON.stringify(payload)], 60000);
  if (resp.ok && resp.link) {
    const prev = allPeers().filter((l) => l?.linkId !== resp.link.linkId);
    publishPeerList([resp.link, ...prev], peerState().daemonPid);
  } else {
    // Sync authoritative hub state in case a slow/timed-out connect is still settling or succeeded in background
    await refreshPeers();
  }
  return resp;
}

// Non-auto-starting sync with local hub daemon
export async function refreshPeers() {
  const resp = await runBridge(["list"], 8000);
  if (resp.ok) {
    publishPeerList(resp.links ?? [], resp.daemonPid ?? null);
  }
  return resp;
}

// Disconnect peer link & remove temporary machine from consumer's hc
export async function disconnectPeer(linkId) {
  if (!linkId) return { ok: false, error: "缺少 linkId" };
  const resp = await runBridge(["disconnect", String(linkId)], 30000);
  if (resp.ok && resp.link) {
    const next = allPeers().map((l) => (l?.linkId === resp.link.linkId ? resp.link : l));
    publishPeerList(next, peerState().daemonPid);
  }
  return resp;
}

export async function disconnectAllPeers() {
  const resp = await runBridge(["disconnect-all"], 35000);
  if (resp.ok && Array.isArray(resp.links)) {
    publishPeerList(resp.links, peerState().daemonPid);
  }
  return resp;
}
