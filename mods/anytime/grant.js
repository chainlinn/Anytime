// Anytime — Zero-Intrusion Ephemeral Capability Grant & Verified Push Controller.
//
// Bridges Anytime UI modules (`spaces.js`, `chat.js`, `menus.js`, `main.js`) to the
// local Python 3 stdlib Hub Engine (`mods/anytime/grant-daemon.py`):
// - Zero remote installation, zero firewall changes, zero `hc machine add` pollution on C,
//   zero pathname `.sock` residue on remote hosts (uses kernel-allocated `127.0.0.1` ports).
// - Strict secret hygiene: bearer tokens stay solely in the Hub Daemon's RAM and are
//   never persisted into `shared()` or `localStorage`.
// - Dual honest lifecycle states: `authState` (instant authoritative decision at A) vs
//   `transportState` (`connecting` | `ready` | `cleaning` | `cleaned` | `unknown`).

import { appHome, exec, machines as liveMachines, setShared, shared } from "herdr";
import { isValidHcName, resolveRelayRoute } from "./relay.js";

const MOD = "anytime";
const GRANT_STATE_KEY = "grant.state";
const PUSH_HISTORY_KEY = "grant.pushHistory";
const MAX_PUSH_HISTORY = 20;

export const DEFAULT_GRANT_TTL_SEC = 600;
export const DEFAULT_GRANT_MAX_USES = 32;
export const DEFAULT_GRANT_MAX_BYTES = 64 * 1024 * 1024;

export function grantScriptPath() {
  return `${appHome()}/mods/${MOD}/grant-daemon.py`;
}

export function grantState() {
  const s = shared(GRANT_STATE_KEY);
  if (s && typeof s === "object" && !Array.isArray(s)) return s;
  return { daemonPid: null, grants: [], updatedAt: 0 };
}

export function activeGrants() {
  const list = grantState().grants;
  if (!Array.isArray(list)) return [];
  const now = Date.now();
  return list.filter((g) => {
    if (!g) return false;
    const transportLive = g.transportState === "connecting" || g.transportState === "ready" || g.transportState === "cleaning";
    if (g.authState === "starting") return true;
    if (g.authState === "active") return !g.expiresAt || g.expiresAt > now;
    // Keep exhausted/cleaning grants visible until transport teardown completes so operators can revoke!
    if (g.authState === "exhausted" && transportLive) return true;
    return false;
  });
}

export function allGrants() {
  const list = grantState().grants;
  return Array.isArray(list) ? list : [];
}

export function pushHistory() {
  const h = shared(PUSH_HISTORY_KEY);
  return Array.isArray(h) ? h : [];
}

function publishGrantList(grants, daemonPid = null) {
  // Never store raw tokens inside `shared()`
  const safeGrants = Array.isArray(grants)
    ? grants.map((g) => {
      if (!g || typeof g !== "object") return g;
      const { token: _drop, authHeaderLine: _drop2, ...rest } = g;
      return rest;
    })
    : [];
  setShared(GRANT_STATE_KEY, {
    daemonPid: daemonPid ?? null,
    grants: safeGrants,
    updatedAt: Date.now(),
  });
}

function recordPushEntry(entry) {
  const next = [entry, ...pushHistory()].slice(0, MAX_PUSH_HISTORY);
  setShared(PUSH_HISTORY_KEY, next);
}

// Synchronous route & trust disclosure preview using Anytime's live `machines()` + `relay.js`
export function inspectGrantRoute(machineName, allMachinesList = null) {
  const normalized = typeof machineName === "string" ? machineName.trim() : "";
  if (!normalized || normalized === "local" || normalized === "this-computer") {
    return {
      machine: "local",
      kind: "local",
      jumpName: null,
      connected: true,
      trustDisclosure: "local",
      trustLabel: "本机直达",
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
  return {
    machine: m.name,
    kind: "direct",
    jumpName: null,
    connected: isConnected,
    trustDisclosure: "direct-ssh",
    trustLabel: "直连 SSH",
  };
}

export function describeGrantTopology(consumerMachine, providerMachine = "local", allMachinesList = null) {
  const c = inspectGrantRoute(consumerMachine, allMachinesList);
  const p = inspectGrantRoute(providerMachine, allMachinesList);
  let pattern = "local";
  if (c.kind === "local" && p.kind === "local") pattern = "local";
  else if (p.kind === "local" && c.kind === "direct") pattern = "reverse-direct";
  else if (p.kind === "local" && c.kind === "nested") pattern = "reverse-nested";
  else if (p.kind !== "local" && c.kind !== "local") pattern = "star-via-hub";
  else pattern = "hub-relay";

  const hops = [];
  if (c.machine !== "local") hops.push(c.machine);
  if (c.jumpName) hops.push(c.jumpName);
  hops.push("This Mac");
  if (p.jumpName && p.jumpName !== c.jumpName) hops.push(p.jumpName);
  if (p.machine !== "local") hops.push(p.machine);

  const viaJump = c.jumpName || p.jumpName || null;
  return {
    pattern,
    consumer: c,
    provider: p,
    pathLabel: hops.join(" → "),
    trustNote: viaJump
      ? `由本机门卫控权；流量经跳板 ${viaJump} 中转（需信任该跳板）`
      : "由本机门卫直接控权，端到端直连无中间跳板",
  };
}

async function runDaemon(args, timeout = 35000) {
  const script = grantScriptPath();
  let res;
  try {
    res = await exec("python3", [script, ...args], { timeout });
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err ?? "grant-daemon exec failed") };
  }
  const raw = (res.stdout || "").trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {}
  }
  const errText = (res.stderr || raw || `grant-daemon exited (${res.code})`).trim();
  return { ok: false, error: errText.slice(0, 260) };
}

function normalizeMachineArg(name) {
  if (name == null) return "local";
  const s = String(name).trim();
  if (!s || s === "local" || s === "this-computer") return "local";
  if (!isValidHcName(s)) throw new Error(`无效的设备名: ${s}`);
  return s;
}

// Tier 1: Safe verified cross-node streaming push (stages on A, verifies SHA-256, atomic commit)
export async function pushTransfer({
  source,
  dest,
  maxBytes = DEFAULT_GRANT_MAX_BYTES,
  overwrite = false,
  sourceTransport = "auto",
  destTransport = "auto",
}) {
  if (!source || typeof source !== "object") return { ok: false, error: "缺少 source 参数" };
  if (!dest || typeof dest !== "object" || !dest.path) return { ok: false, error: "缺少目标路径 dest.path" };

  let srcMachine;
  let dstMachine;
  try {
    srcMachine = normalizeMachineArg(source.machine);
    dstMachine = normalizeMachineArg(dest.machine);
  } catch (err) {
    return { ok: false, error: err.message };
  }

  const payload = {
    source: { ...source, machine: srcMachine },
    dest: { ...dest, machine: dstMachine },
    maxBytes,
    overwrite: Boolean(overwrite),
    sourceTransport,
    destTransport,
  };
  const resp = await runDaemon(["push", "--payload", JSON.stringify(payload)], 90000);
  if (resp.ok) {
    recordPushEntry({
      id: `push-${Date.now()}`,
      at: Date.now(),
      source: resp.source,
      dest: resp.dest,
      bytes: resp.bytes,
      sha256: resp.sha256,
      durationMs: resp.durationMs,
    });
  }
  return resp;
}

// Tier 2: Open an ephemeral pickup window (`artifact` | `snapshot` | `service`)
export async function openGrant({
  consumer,
  provider = "local",
  kind = "artifact",
  path = null,
  pane = null,
  lines = 120,
  text = null,
  filename = null,
  servicePort = null,
  allowedMethods = ["GET"],
  allowedPaths = null,
  ttlSec = DEFAULT_GRANT_TTL_SEC,
  maxUses = DEFAULT_GRANT_MAX_USES,
  maxBytes = DEFAULT_GRANT_MAX_BYTES,
  label = "",
  consumerTransport = "auto",
  providerTransport = "auto",
  skipReadinessProbe = false,
}) {
  let consumerMachine;
  let providerMachine;
  try {
    consumerMachine = normalizeMachineArg(consumer);
    providerMachine = normalizeMachineArg(provider);
  } catch (err) {
    return { ok: false, error: err.message };
  }

  const payload = {
    consumer: consumerMachine,
    provider: providerMachine,
    kind,
    path,
    pane,
    lines,
    text,
    filename,
    servicePort,
    allowedMethods,
    allowedPaths,
    ttlSec,
    maxUses,
    maxBytes,
    label,
    consumerTransport,
    providerTransport,
    skipReadinessProbe: Boolean(skipReadinessProbe),
  };

  const resp = await runDaemon(["open", "--payload", JSON.stringify(payload)], 50000);
  if (resp.ok && resp.grant) {
    const prev = allGrants().filter((g) => g?.grantId !== resp.grant.grantId);
    publishGrantList([resp.grant, ...prev], grantState().daemonPid);
  }
  return resp;
}

// Non-auto-starting list sync: does not spawn daemon when idle
export async function refreshGrants() {
  const resp = await runDaemon(["list"], 8000);
  if (resp.ok) {
    publishGrantList(resp.grants ?? [], resp.daemonPid ?? null);
  }
  return resp;
}

// On-demand RAM token fetch for safe clipboard copy (never persisted to shared/localStorage)
export async function fetchGrantToken(grantId) {
  if (!grantId) return { ok: false, error: "缺少 grantId" };
  return runDaemon(["token", String(grantId)], 8000);
}

// Instant authoritative revoke at A + honest transport teardown state
export async function revokeGrant(grantId) {
  if (!grantId) return { ok: false, error: "缺少 grantId" };
  const resp = await runDaemon(["revoke", String(grantId)], 15000);
  if (resp.ok && resp.grant) {
    const next = allGrants().map((g) => (g?.grantId === resp.grant.grantId ? resp.grant : g));
    publishGrantList(next, grantState().daemonPid);
  }
  return resp;
}

export async function revokeAllGrants() {
  const resp = await runDaemon(["revoke-all"], 20000);
  if (resp.ok && Array.isArray(resp.grants)) {
    publishGrantList(resp.grants, grantState().daemonPid);
  }
  return resp;
}

// Build a clean copy-ready consumer snippet passing the Bearer token over stdin (`curl -K -`)
// so the secret never appears in URL query params or remote argv!
export function formatSafeConsumerSnippet(bundle, outputFile = null) {
  if (!bundle?.curlCommand || !bundle?.authHeaderLine) return "";
  const outArg = outputFile ? ` -o ${JSON.stringify(outputFile)}` : "";
  return `cat <<'EOF' | ${bundle.curlCommand}${outArg}\n${bundle.authHeaderLine}\nEOF`;
}
