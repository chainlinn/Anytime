// Anytime — Safe 1-hop remote HC downstream discovery, provenance tracking & auto-bridging.
//
// Mental model:
// - Bottom-left Scope Switcher acts as a 1st-person device perspective filter:
//     * null ("This computer"): local machine + directly registered HC machines.
//     * "<machine>" (e.g. "company" / "cloud-dev"): that machine + all of its 1st-hop HC peers.
// - All bridged routes run through local `mods/anytime/relay-ssh.sh` with strict allowlist validation,
//   core.id cycle deduplication, post-add core.id verification, and staggered sequential connect.

import { appHome, exec, hc, setShared, shared } from "herdr";

const MOD = "anytime";
const SPLIT_MARK = "__ANYTIME_SPLIT__";
const NO_HC_MARK = "__ANYTIME_NO_HC__";
const ROUTES_LS_KEY = "anytime.relay.routes.v1";
const AUTO_DISCOVER_LS_KEY = "anytime.relay.autoDiscover.v1";
const HIDDEN_MACHINES_LS_KEY = "anytime.machines.hidden.v1";

const HC_NAME_RE = /^[a-z0-9][a-z0-9_.-]{0,31}$/;
const TERM_ID_RE = /^t[0-9a-z]+$/;
const SSH_TARGET_RE = /^(ssh:\/\/)?([A-Za-z0-9._-]+@)?(\[[0-9A-Fa-f:]+\]|[A-Za-z0-9._-]+)(:[0-9]{1,5})?$/;

export const DISCOVERY_TTL_MS = 30000;
export const AUTO_CONNECT_FAIL_COOLDOWN_MS = 60000;

export function relayScope() {
  const s = shared("relay.scope");
  return typeof s === "string" && s.length > 0 ? s : null;
}

export function setRelayScope(scope) {
  const next = typeof scope === "string" && scope.length > 0 ? scope : null;
  if (relayScope() === next) return;
  setShared("relay.scope", next);
}

export function relayAutoDiscover() {
  const s = shared("relay.autoDiscover");
  if (typeof s === "boolean") return s;
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(AUTO_DISCOVER_LS_KEY) : null;
    if (raw === "false") return false;
  } catch {}
  return true;
}

export function setRelayAutoDiscover(enabled, persist = true) {
  const prev = relayAutoDiscover();
  const next = Boolean(enabled);
  setShared("relay.autoDiscover", next);
  if (persist) {
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem(AUTO_DISCOVER_LS_KEY, String(next));
    } catch {}
  }
  if (next) {
    setShared("relay.rescan", Math.max(Date.now(), Number(shared("relay.rescan") ?? 0) + 1));
  } else if (persist && prev !== false) {
    setShared("relay.cleanup", Math.max(Date.now(), Number(shared("relay.cleanup") ?? 0) + 1));
  }
}

function readStoredRoutes() {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(ROUTES_LS_KEY) : null;
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    }
  } catch {}
  return {};
}

export function relayRoutes() {
  const s = shared("relay.routes");
  if (s && typeof s === "object" && !Array.isArray(s)) return s;
  return readStoredRoutes();
}

export function saveRelayRoutes(next, persist = true) {
  const clean = next && typeof next === "object" && !Array.isArray(next) ? { ...next } : {};
  setShared("relay.routes", clean);
  if (persist) {
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem(ROUTES_LS_KEY, JSON.stringify(clean));
    } catch {}
  }
}

export function setRelayRoute(localName, route, persist = true) {
  if (!localName) return;
  const all = { ...relayRoutes() };
  if (route == null) delete all[localName];
  else all[localName] = route;
  saveRelayRoutes(all, persist);
}

export function relayDiscoveryState() {
  const d = shared("relay.discovery");
  return d && typeof d === "object" && !Array.isArray(d) ? d : {};
}

export function setParentDiscoveryState(parentName, patch) {
  if (!parentName) return;
  const all = { ...relayDiscoveryState() };
  if (patch == null) delete all[parentName];
  else all[parentName] = { ...(all[parentName] ?? {}), ...patch };
  setShared("relay.discovery", all);
}

export function dismissedRelayIds() {
  const d = shared("relay.dismissed");
  return d && typeof d === "object" && !Array.isArray(d) ? d : {};
}

export function setRelayIdDismissed(coreId, dismissed) {
  if (!coreId) return;
  const all = { ...dismissedRelayIds() };
  if (dismissed) all[coreId] = Date.now();
  else delete all[coreId];
  setShared("relay.dismissed", all);
}

function readStoredHiddenMachines() {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(HIDDEN_MACHINES_LS_KEY) : null;
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    }
  } catch {}
  return {};
}

export function hiddenMachinesMap() {
  const s = shared("machines.hidden");
  if (s && typeof s === "object" && !Array.isArray(s)) return s;
  return readStoredHiddenMachines();
}

export function isMachineHidden(name) {
  return Boolean(typeof name === "string" && name.length > 0 && hiddenMachinesMap()[name]);
}

export function hiddenMachinesCount() {
  return Object.keys(hiddenMachinesMap()).length;
}

export function showHiddenMachines() {
  return Boolean(shared("machines.showHidden"));
}

export function setShowHiddenMachines(show) {
  setShared("machines.showHidden", Boolean(show));
}

export function isMachineEffectivelyHidden(name) {
  return Boolean(typeof name === "string" && name.length > 0 && !showHiddenMachines() && isMachineHidden(name));
}

export function hydrateHiddenMachines() {
  if (shared("machines.hidden") && typeof shared("machines.hidden") === "object") return;
  const stored = readStoredHiddenMachines();
  setShared("machines.hidden", stored);
}

export function setMachineHidden(name, hidden, persist = true) {
  if (typeof name !== "string" || !name.trim()) return;
  const key = name.trim();
  const next = { ...hiddenMachinesMap() };
  if (hidden) next[key] = Date.now();
  else delete next[key];
  setShared("machines.hidden", next);
  if (persist) {
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem(HIDDEN_MACHINES_LS_KEY, JSON.stringify(next));
    } catch {}
  }
  if (hidden && relayScope() === key && !showHiddenMachines()) {
    setRelayScope(null);
  }
  if (!hidden && Object.keys(next).length === 0 && showHiddenMachines()) {
    setShowHiddenMachines(false);
  }
}

export function isValidHcName(name) {
  if (typeof name !== "string" || !HC_NAME_RE.test(name)) return false;
  if (TERM_ID_RE.test(name)) return false;
  return true;
}

export function isValidSession(session) {
  if (session == null || session === "") return true;
  return isValidHcName(session);
}

export function isValidSshTarget(raw) {
  if (typeof raw !== "string") return false;
  const s = raw.trim();
  if (!s || s.length > 256 || s.startsWith("-")) return false;
  if (!SSH_TARGET_RE.test(s)) return false;
  if (s.startsWith("ssh://")) {
    const rest = s.slice(6);
    if (!rest || rest.startsWith("-") || rest.includes("/")) return false;
  } else if (s.includes("/")) {
    return false;
  }
  const portMatch = /(?:\]|:)([0-9]{1,5})$/.exec(s);
  if (portMatch && !/^[0-9A-Fa-f:]+$/.test(s.replace(/^[^@]+@/, ""))) {
    const port = Number(portMatch[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return true;
}

function shellSingleQuote(str) {
  return `'${String(str).replace(/'/g, "'\\''")}'`;
}

export function relayAdapterPath() {
  return `${appHome()}/mods/${MOD}/relay-ssh.sh`;
}

let cachedShortViaAvailable = null;

async function isShortViaAvailable() {
  if (cachedShortViaAvailable === true) return true;
  try {
    const res = await exec("/bin/sh", ["-c", "command -v anytime-via >/dev/null 2>&1"], { timeout: 2000 });
    if (res.code === 0) {
      cachedShortViaAvailable = true;
      return true;
    }
  } catch {}
  cachedShortViaAvailable = false;
  return false;
}

export function buildRelayViaCommand(jumpTarget, destTarget, parentName = null, useShort = false) {
  if (!isValidSshTarget(destTarget)) return null;
  if (useShort && isValidHcName(parentName)) {
    return `anytime-via ${parentName} ${destTarget.trim()}`;
  }
  if (!isValidSshTarget(jumpTarget)) return null;
  const adapter = relayAdapterPath();
  return `${shellSingleQuote(adapter)} ${shellSingleQuote(jumpTarget.trim())} ${shellSingleQuote(destTarget.trim())}`;
}

// Extract non-secret Anytime reverse-peer signature metadata from a remote `--via` target.
// Raw `--via` command strings are NEVER persisted in shared discovery state (prevents token leakage).
export function parseAnytimePeerSignature(target) {
  if (typeof target !== "string" || !target.includes("ANYTIME_PEER_ID=")) return null;
  const idMatch = /\bANYTIME_PEER_ID=([A-Za-z0-9._-]{2,64})\b/.exec(target);
  if (!idMatch) return null;
  const hubMatch = /\bANYTIME_PEER_HUB=([A-Za-z0-9._-]{1,64})\b/.exec(target);
  const viaMatch = /\bANYTIME_PEER_VIA=([A-Za-z0-9._-]{1,64})\b/.exec(target);
  const expMatch = /\bANYTIME_PEER_EXP=([0-9]{1,12})\b/.exec(target);
  const expSec = expMatch ? Number(expMatch[1]) : 0;
  return {
    peerId: idMatch[1],
    peerHub: hubMatch ? hubMatch[1] : null,
    peerVia: viaMatch ? viaMatch[1] : null,
    peerExpMs: Number.isFinite(expSec) && expSec > 0 ? expSec * 1000 : null,
  };
}

// Resolve which local transit node on This Mac an inbound reverse HC peer physically came through:
// 1. Explicit `ANYTIME_PEER_VIA` jump host (e.g. `company` in `mmm -> company -> home`)
// 2. Otherwise `ANYTIME_PEER_HUB` if the orchestrating hub is a separate known node (cross-node relay)
// 3. Otherwise `null` (1-hop direct reverse or unknown intermediate -> hangs off This Mac directly)
export function resolveInboundReverseAnchor(peerSig, selfCoreId, machineId, byCoreId) {
  if (!peerSig || !byCoreId) return null;
  const pick = (cid) => {
    if (!cid || cid === "local") return null;
    if (selfCoreId && cid === selfCoreId) return null;
    if (machineId && cid === machineId) return null;
    const matched = byCoreId.get(cid) ?? null;
    return matched && matched !== "local" ? matched : null;
  };
  return pick(peerSig.peerVia) || pick(peerSig.peerHub) || null;
}

// Inbound reverse-mounted Anytime HC peer on This Mac (`hc machine add --name ... --via ...` with `ANYTIME_PEER_ID=`,
// plus backward compatibility with legacy `--temp --via` entries).
// Always strips raw `--via` target commands so bearer tokens NEVER reach UI, logs, or shared state.
export function isInboundReverseMachine(m) {
  if (!m || typeof m !== "object" || !m.name) return false;
  if (!m.via) return false;
  if (m.isInboundReversePeer) return true;
  const sig = m.peerSig !== undefined ? m.peerSig : parseAnytimePeerSignature(m.target);
  return Boolean(sig?.peerId || m.temporary);
}

export function isLiveInboundReverseMachine(m, nowMs = Date.now()) {
  if (!isInboundReverseMachine(m)) return false;
  if (m.state && m.state !== "connected" && m.state !== "connecting") return false;
  const sig = m.peerSig !== undefined ? m.peerSig : parseAnytimePeerSignature(m.target);
  if (sig?.peerExpMs && sig.peerExpMs <= nowMs) return false;
  return true;
}

export function sanitizeInboundMachine(m) {
  if (!m || typeof m !== "object") return m;
  if (!isInboundReverseMachine(m) && !m.temporary) return m;
  const peerSig = m.peerSig !== undefined ? m.peerSig : (m.via ? parseAnytimePeerSignature(m.target) : null);
  return {
    ...m,
    target: m.via ? "" : (m.target ?? ""),
    peerSig,
    isInboundReversePeer: Boolean(m.via && (peerSig?.peerId || m.temporary || m.isInboundReversePeer)),
  };
}

// Self-healing fallback: reconstruct parent/endpoint from either the clean short
// `anytime-via <jump> <dest>` format or legacy quoted absolute `relay-ssh.sh` format.
export function parseRelayViaTarget(target) {
  if (typeof target !== "string") return null;
  const trimmed = target.trim();
  const shortMatch = /^(?:(?:~\/\.local\/bin\/)?anytime-via)\s+([A-Za-z0-9._-]+)\s+([A-Za-z0-9._:@/\[\]-]+)$/.exec(trimmed);
  if (shortMatch) {
    return { adapterPath: "anytime-via", parentHint: shortMatch[1], parentTarget: shortMatch[1], displayEndpoint: shortMatch[2], isShort: true };
  }
  if (!trimmed.includes("relay-ssh.sh")) return null;
  const legacyMatch = /^'([^']*relay-ssh\.sh)'\s+'([^']+)'\s+'([^']+)'$/.exec(trimmed);
  if (!legacyMatch) return null;
  return { adapterPath: legacyMatch[1], parentHint: legacyMatch[2], parentTarget: legacyMatch[2], displayEndpoint: legacyMatch[3], isShort: false };
}

export function resolveRelayRoute(machineName, machine, allMachines = []) {
  if (!machineName) return null;
  const stored = relayRoutes()[machineName] ?? null;
  if (stored && stored.parentName) {
    // Guard against alias reuse for a totally different core ID
    if (machine?.id && stored.expectedCoreId && machine.id !== stored.expectedCoreId) return null;
    if (machine?.via && machine.target && stored.viaTarget !== machine.target) {
      return { ...stored, viaTarget: machine.target };
    }
    return stored;
  }
  if (!machine?.via) return null;
  const parsed = parseRelayViaTarget(machine.target);
  if (!parsed) return null;
  const parent = allMachines.find((k) => !k.via && (k.name === parsed.parentHint || k.target === parsed.parentHint)) ?? null;
  return {
    parentName: parent?.name ?? parsed.parentHint,
    parentId: parent?.id ?? null,
    parentTarget: parent?.target ?? parsed.parentTarget,
    expectedCoreId: machine.id ?? null,
    remoteName: machineName,
    displayEndpoint: parsed.displayEndpoint,
    remoteHost: machine.host ?? null,
    remoteSession: machine.session ?? null,
    transport: "nested-ssh",
    viaTarget: machine.target,
    revision: 1,
    managed: true,
    inferred: true,
  };
}

export function isBridgedMachine(machineName, machine, allMachines = []) {
  return Boolean(resolveRelayRoute(machineName, machine, allMachines));
}

export function directScopeRoots(allMachines = [], allSpaces = []) {
  const byName = new Map(allMachines.map((m) => [m.name, m]));
  const names = new Set();
  for (const m of allMachines) {
    if (!m?.name || m.temporary || isInboundReverseMachine(m)) continue;
    if (isBridgedMachine(m.name, m, allMachines)) continue;
    names.add(m.name);
  }
  for (const s of allSpaces) {
    if (!s?.machine) continue;
    const m = byName.get(s.machine) ?? null;
    if (m?.temporary || isInboundReverseMachine(m)) continue;
    if (isBridgedMachine(s.machine, m, allMachines)) continue;
    names.add(s.machine);
  }
  return [...names].sort();
}

// All selectable device perspectives in the bottom-left Scope Switcher (direct hosts + bridged hosts).
export function allScopeTargets(allMachines = [], allSpaces = []) {
  const direct = directScopeRoots(allMachines, allSpaces);
  const directSet = new Set(direct);
  const directRank = new Map(direct.map((n, i) => [n, i]));
  const bridgedMap = new Map();

  for (const m of allMachines ?? []) {
    if (!m?.name || m.temporary || isInboundReverseMachine(m) || directSet.has(m.name)) continue;
    const route = resolveRelayRoute(m.name, m, allMachines);
    bridgedMap.set(m.name, { name: m.name, parentName: route?.parentName ?? null });
  }
  for (const s of allSpaces ?? []) {
    if (!s?.machine || directSet.has(s.machine) || bridgedMap.has(s.machine)) continue;
    const m = (allMachines ?? []).find((x) => x?.name === s.machine) ?? null;
    if (m?.temporary || isInboundReverseMachine(m)) continue;
    const route = resolveRelayRoute(s.machine, m, allMachines);
    bridgedMap.set(s.machine, { name: s.machine, parentName: route?.parentName ?? null });
  }

  const bridged = [...bridgedMap.values()].sort((a, b) => {
    const pa = directRank.get(a.parentName) ?? 99;
    const pb = directRank.get(b.parentName) ?? 99;
    if (pa !== pb) return pa - pb;
    return a.name.localeCompare(b.name);
  });
  return {
    direct,
    bridged,
    all: [...direct, ...bridged.map((b) => b.name)],
  };
}

// Resolve all 1st-hop neighbors of `scope` into:
// - `knownPeers`: Map<machineKey (null for This Mac | string), meta> for entities already on This Mac
// - `unregistered`: 1st-hop neighbors on `scope` not registered on This Mac yet
export function resolveScopeNeighborMap(scope, allLocalMachines = [], localCoreId = null, discState = null, livePeers = []) {
  const knownPeers = new Map();
  const unregistered = [];
  if (!scope) return { knownPeers, unregistered };

  const localById = new Map();
  const localByName = new Map();
  for (const lm of allLocalMachines ?? []) {
    if (!lm?.name || lm.temporary || isInboundReverseMachine(lm)) continue;
    localByName.set(lm.name, lm);
    if (lm.id) localById.set(lm.id, lm);
  }

  // 1. Managed bridged children directly parented by `scope`
  for (const lm of allLocalMachines ?? []) {
    if (!lm?.name || lm.temporary || isInboundReverseMachine(lm) || lm.name === scope) continue;
    const route = resolveRelayRoute(lm.name, lm, allLocalMachines);
    if (route && route.parentName === scope) {
      knownPeers.set(lm.name, {
        remoteName: route.remoteName || lm.name,
        temporary: false,
        via: Boolean(lm.via),
        remoteState: lm.state ?? "connected",
        isManagedChild: true,
        isReversePeer: false,
      });
    }
  }

  // 2. Read-only 1st-hop address book probed from `scope`'s own `hc machine ls --json`
  const disc = (discState ?? relayDiscoveryState())?.[scope] ?? null;
  const rawNeighbors = Array.isArray(disc?.neighbors) ? disc.neighbors : [];
  const seenUnreg = new Set();
  const nowMs = Date.now();
  for (const n of rawNeighbors) {
    if (!n || typeof n !== "object") continue;
    const isRevPeer = Boolean(n.isReversePeer || n.temporary || (n.via && n.peerSig?.peerId));
    // Scope view shows ONLY real 1st-hop direct machines (+ live reverse HC peers), never 2-hop `via` relays!
    if (n.via && !isRevPeer) continue;
    if (isRevPeer && n.peerSig?.peerExpMs && n.peerSig.peerExpMs <= nowMs) continue;
    // Herdr shared state can store an unmatched localKey as null. Match self by core identity.
    let localKey;
    if (n.isLocalSelf || (localCoreId && n.id && n.id === localCoreId)) {
      localKey = null;
    } else if (n.id && localById.has(n.id)) {
      localKey = localById.get(n.id).name;
    } else if (typeof n.localKey === "string" && localByName.has(n.localKey)) {
      localKey = n.localKey;
    } else {
      localKey = undefined;
    }

    if (localKey === scope) continue;
    if (localKey !== undefined) {
      const existing = knownPeers.get(localKey);
      if (existing?.isManagedChild) {
        if (n.remoteName) existing.remoteName = n.remoteName;
        continue;
      }
      if (n.remoteState && n.remoteState !== "connected" && n.remoteState !== "connecting") continue;
      knownPeers.set(localKey, {
        remoteName: n.remoteName || (localKey ?? "mac"),
        temporary: Boolean(n.temporary),
        via: Boolean(n.via),
        remoteState: n.remoteState ?? "connected",
        isManagedChild: false,
        isReversePeer: isRevPeer,
        peerSig: n.peerSig ?? null,
      });
    } else if (!isRevPeer) {
      const uk = n.id || `${scope}:${n.remoteName}`;
      if (!seenUnreg.has(uk)) {
        seenUnreg.add(uk);
        unregistered.push(n);
      }
    }
  }

  // 3. Active reverse-mounted HC peer links orchestrated by local Anytime Hub (instant 0ms sync)
  for (const link of livePeers ?? []) {
    if (!link || link.consumer?.machine !== scope) continue;
    if (link.state !== "active" && link.state !== "connecting") continue;
    const prov = link.provider?.machine;
    const localKey = !prov || prov === "local" ? null : (localByName.has(prov) ? prov : undefined);
    if (localKey === undefined || localKey === scope) continue;
    if (knownPeers.get(localKey)?.isManagedChild) continue;
    knownPeers.set(localKey, {
      remoteName: link.alias || (localKey ?? "mac"),
      temporary: true,
      via: true,
      remoteState: link.state === "active" ? "connected" : "connecting",
      isManagedChild: false,
      isReversePeer: true,
    });
  }

  return { knownPeers, unregistered };
}

export function normalizeAliasSegment(raw) {
  return String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+/g, "-")
    .replace(/[-_.]+$/, "");
}

export function pickLocalRelayAlias(remoteName, parentName, usedNames) {
  const taken = new Set(usedNames);
  const direct = normalizeAliasSegment(remoteName).slice(0, 32);
  if (isValidHcName(direct) && !taken.has(direct)) return direct;

  const pSeg = normalizeAliasSegment(parentName).slice(0, 12) || "via";
  const rSeg = direct || "node";
  const combined = normalizeAliasSegment(`${pSeg}-${rSeg}`).slice(0, 32);
  if (isValidHcName(combined) && !taken.has(combined)) return combined;

  for (let i = 2; i <= 99; i++) {
    const suffix = `-${i}`;
    const candidate = `${combined.slice(0, 32 - suffix.length)}${suffix}`;
    if (isValidHcName(candidate) && !taken.has(candidate)) return candidate;
  }
  return null;
}

function parseHcErr(res) {
  const raw = (res?.stderr || res?.stdout || "").trim();
  if (!raw) return `hc exited (${res?.code ?? "?"})`;
  try {
    const body = JSON.parse(raw);
    const err = body?.error;
    if (err?.message) return err.message;
  } catch {}
  return raw.split("\n")[0].slice(0, 160);
}

export async function readLocalCoreId() {
  const res = await hc(["server", "status", "--json"]);
  if (res.code !== 0) return null;
  try {
    return JSON.parse(res.stdout)?.core?.id ?? null;
  } catch {
    return null;
  }
}

export async function readAllLocalMachines() {
  const res = await hc(["machine", "ls", "--json"]);
  if (res.code !== 0) return null;
  try {
    return JSON.parse(res.stdout)?.machines ?? [];
  } catch {
    return null;
  }
}

// Single bounded read-only discovery probe over the existing HC link to `parentMachine`.
// Uses non-login POSIX PATH lookup + `$HOME/.local/bin/hc` fallback (verified on macOS + Linux/PVE).
// Returns:
// - `items`: auto-bridgeable / managed downstream entries (always empty when `parentMachine.via` to prevent recursive bridging)
// - `neighbors`: full truthful 1st-hop address book of `parentMachine` (read-only visibility, including known peers & temp links)
export async function probeParentDownstream(parentMachine, localCoreId, allLocalMachines, { allowViaReadOnly = false } = {}) {
  const parentName = parentMachine?.name;
  if (!parentName || parentMachine.state !== "connected") {
    return { status: "error", error: "跳板机当前离线", items: [], neighbors: [], parentId: parentMachine?.id ?? null };
  }
  if (parentMachine.via && !allowViaReadOnly) {
    return { status: "error", error: "当前跳板为自定义通道，暂不支持自动发现", items: [], neighbors: [], parentId: parentMachine.id ?? null };
  }
  if (!isValidSession(parentMachine.session)) {
    return { status: "error", error: "跳板机 session 名称无效", items: [], neighbors: [], parentId: parentMachine.id ?? null };
  }

  const sessPrefix = parentMachine.session ? `HC_SESSION=${shellSingleQuote(parentMachine.session)} ` : "";
  const probeScript = [
    'p=$(command -v hc 2>/dev/null) || p="$HOME/.local/bin/hc"',
    `[ -x "$p" ] || { echo "${NO_HC_MARK}" >&2; exit 127; }`,
    `${sessPrefix}"$p" server status --json`,
    `printf "\\n${SPLIT_MARK}\\n"`,
    `${sessPrefix}"$p" machine ls --json`,
  ].join("; ");

  const res = await exec("/bin/sh", ["-c", probeScript], { on: parentName, timeout: 8000 });
  if (res.code !== 0) {
    if ((res.stderr || "").includes(NO_HC_MARK)) {
      return { status: "error", error: "远端未检测到 hc", items: [], neighbors: [], parentId: parentMachine.id ?? null };
    }
    return { status: "error", error: parseHcErr(res), items: [], neighbors: [], parentId: parentMachine.id ?? null };
  }

  const parts = (res.stdout || "").split(SPLIT_MARK);
  if (parts.length < 2) {
    return { status: "error", error: "远端返回格式异常", items: [], neighbors: [], parentId: parentMachine.id ?? null };
  }

  let statusDoc = null;
  let lsDoc = null;
  try {
    statusDoc = JSON.parse(parts[0].trim());
    lsDoc = JSON.parse(parts[1].trim());
  } catch {
    return { status: "error", error: "远端 JSON 解析失败", items: [], neighbors: [], parentId: parentMachine.id ?? null };
  }

  const observedParentId = statusDoc?.core?.id ?? null;
  if (parentMachine.id && observedParentId && observedParentId !== parentMachine.id) {
    return { status: "error", error: "远端核心身份与当前连接不一致", items: [], neighbors: [], parentId: observedParentId };
  }

  const localById = new Map();
  for (const lm of allLocalMachines ?? []) {
    if (lm?.id && !lm.temporary && !isInboundReverseMachine(lm)) localById.set(lm.id, lm);
  }

  const rawMachines = Array.isArray(lsDoc?.machines) ? lsDoc.machines : [];
  const items = [];
  const neighbors = [];
  const seenIds = new Set();
  const seenNeighbors = new Set();

  for (const d of rawMachines) {
    if (!d || typeof d !== "object") continue;
    const dId = typeof d.id === "string" && d.id ? d.id : null;
    if (observedParentId && dId && dId === observedParentId) continue;

    // 1. Always capture truthful 1st-hop neighbor visibility (read-only, cycles allowed!)
    // Security: parse non-secret Anytime peer signature from `--via` targets and NEVER persist raw `--via` commands.
    const nKey = dId ? `id:${dId}` : `name:${d.name || d.host || ""}`;
    if (!seenNeighbors.has(nKey)) {
      seenNeighbors.add(nKey);
      const isLocalSelf = Boolean(localCoreId && dId && dId === localCoreId);
      const localMatch = (!isLocalSelf && dId) ? (localById.get(dId) ?? null) : null;
      const peerSig = d.via ? parseAnytimePeerSignature(d.target) : null;
      const isRevPeer = Boolean(d.via && (d.temporary || peerSig?.peerId));
      neighbors.push({
        remoteName: d.name || d.host || "node",
        id: dId,
        host: d.host ?? null,
        target: d.via ? "" : (d.target ?? ""),
        session: d.session ?? null,
        via: Boolean(d.via),
        temporary: Boolean(d.temporary),
        isReversePeer: isRevPeer,
        remoteState: d.state ?? "unknown",
        isLocalSelf,
        localKey: isLocalSelf ? null : (localMatch ? localMatch.name : undefined),
        peerSig,
      });
    }

    // 2. Strict auto-bridge candidate list (ONLY for direct jump hosts; skips temporary, reverse peer, self, via, already-direct)
    if (parentMachine.via) continue;
    if (d.temporary || (d.via && parseAnytimePeerSignature(d.target)?.peerId) || !dId) continue;
    if (localCoreId && dId === localCoreId) continue; // Eliminate cycles pointing back to This Mac
    if (seenIds.has(dId)) continue;
    seenIds.add(dId);

    const existing = localById.get(dId) ?? null;
    if (existing) {
      const route = resolveRelayRoute(existing.name, existing, allLocalMachines);
      if (!route) {
        // Already registered directly on this computer — never duplicate as a bridged entry
        continue;
      }
      if (route.parentName === parentName || (observedParentId && route.parentId === observedParentId)) {
        // Refresh stored provenance endpoint/host if still matching the same core.id
        if (route.inferred || route.displayEndpoint !== d.target || route.remoteHost !== d.host) {
          setRelayRoute(existing.name, {
            ...route,
            parentName,
            parentId: observedParentId ?? parentMachine.id ?? route.parentId ?? null,
            parentTarget: parentMachine.target ?? route.parentTarget,
            expectedCoreId: dId,
            remoteName: d.name || route.remoteName,
            displayEndpoint: d.via ? (d.host || d.name || route.displayEndpoint) : (d.target || route.displayEndpoint),
            remoteHost: d.host ?? route.remoteHost ?? null,
            remoteSession: d.session ?? null,
            inferred: false,
          });
        }
        items.push({
          remoteName: d.name,
          id: dId,
          host: d.host ?? null,
          target: d.target ?? "",
          session: d.session ?? null,
          via: Boolean(d.via),
          remoteState: d.state ?? "unknown",
          localName: existing.name,
          eligibility: "registered",
        });
      }
      continue;
    }

    let eligibility = "connectable";
    if (d.via) eligibility = "unsupported";
    else if (d.state !== "connected") eligibility = "offline_remote";
    else if (!isValidSshTarget(parentMachine.target) || !isValidSshTarget(d.target) || !isValidSession(d.session)) {
      eligibility = "invalid_target";
    }

    items.push({
      remoteName: d.name,
      id: dId,
      host: d.host ?? null,
      target: d.target ?? "",
      session: d.session ?? null,
      via: Boolean(d.via),
      remoteState: d.state ?? "unknown",
      localName: null,
      eligibility,
    });
  }

  return {
    status: "ok",
    error: null,
    parentId: observedParentId ?? parentMachine.id ?? null,
    items,
    neighbors,
  };
}

// Register a validated downstream machine via local `relay-ssh.sh`, then verify returned core.id.
export async function registerRelayMachine(parentMachine, item, allLocalMachines) {
  if (!parentMachine || !item) return { ok: false, error: "参数无效" };
  if (item.via) return { ok: false, error: "不支持自动重放远端自定义通道" };
  if (!isValidSshTarget(parentMachine.target) || !isValidSshTarget(item.target) || !isValidSession(item.session)) {
    return { ok: false, error: "目标地址或会话名未通过安全校验" };
  }

  const useShort = await isShortViaAvailable();
  const viaCmd = buildRelayViaCommand(parentMachine.target, item.target, parentMachine.name, useShort);
  if (!viaCmd) return { ok: false, error: "无法构建安全借道命令" };

  const usedNames = (allLocalMachines ?? []).map((m) => m.name).filter(Boolean);
  const localName = pickLocalRelayAlias(item.remoteName, parentMachine.name, usedNames);
  if (!localName) return { ok: false, error: "无法分配合法本地别名" };

  const args = ["machine", "add", "--via", viaCmd, "--name", localName];
  if (item.session) args.push("--session", item.session);
  args.push("--json");

  const res = await hc(args);
  if (res.code !== 0) {
    return { ok: false, error: parseHcErr(res) };
  }

  // Post-add identity verification (prevents misrouted core from staying registered)
  const after = await readAllLocalMachines();
  const added = after?.find((m) => m.name === localName) ?? null;
  if (!added) {
    return { ok: false, error: "注册后未能确认新机器状态" };
  }
  if (item.id && added.id && added.id !== item.id) {
    await hc(["machine", "rm", localName, "--json"]);
    return { ok: false, error: "目标核心 ID 与预期不符，已自动撤销" };
  }

  const route = {
    parentName: parentMachine.name,
    parentId: parentMachine.id ?? null,
    parentTarget: parentMachine.target,
    expectedCoreId: item.id ?? added.id ?? null,
    remoteName: item.remoteName || localName,
    displayEndpoint: item.target,
    remoteHost: item.host ?? added.host ?? null,
    remoteSession: item.session ?? null,
    transport: "nested-ssh",
    viaTarget: viaCmd,
    revision: Date.now(),
    managed: true,
    addedAt: Date.now(),
  };
  setRelayRoute(localName, route);
  setRelayIdDismissed(route.expectedCoreId, false);
  return { ok: true, localName, machine: added, route };
}

export function isManagedBridgedMachine(machine) {
  if (!machine?.name) return false;
  if (machine.temporary || isInboundReverseMachine(machine)) return false;
  return Boolean(machine.via && parseRelayViaTarget(machine.target));
}

export async function cleanupBridgedMachines() {
  const allLocal = await readAllLocalMachines();
  if (!allLocal) return { ok: false, removed: [], failed: [], aborted: false, error: "无法读取本机主机列表" };

  const targets = allLocal.filter((m) => isManagedBridgedMachine(m));
  const removed = [];
  const failed = [];
  let aborted = false;

  for (const m of targets) {
    if (relayAutoDiscover()) {
      aborted = true;
      break;
    }
    const res = await hc(["machine", "rm", m.name, "--json"]);
    if (res.code === 0) {
      removed.push(m.name);
    } else {
      failed.push({ name: m.name, error: parseHcErr(res) });
    }
  }

  // Re-verify any failed removals in case they disappeared concurrently
  if (failed.length > 0) {
    const after = await readAllLocalMachines();
    if (after) {
      const stillPresent = new Set(after.map((m) => m?.name).filter(Boolean));
      for (let i = failed.length - 1; i >= 0; i--) {
        if (!stillPresent.has(failed[i].name)) {
          removed.push(failed[i].name);
          failed.splice(i, 1);
        }
      }
    }
  }

  // Reconcile stored relay routes (remove cleaned & stale entries without touching dismissedRelayIds)
  const removedSet = new Set(removed);
  const remainingNames = new Set(
    allLocal
      .map((m) => m?.name)
      .filter((n) => n && !removedSet.has(n)),
  );
  const routes = { ...relayRoutes() };
  let routesChanged = false;
  for (const key of Object.keys(routes)) {
    if (removedSet.has(key) || !remainingNames.has(key)) {
      delete routes[key];
      routesChanged = true;
    }
  }
  if (routesChanged) saveRelayRoutes(routes);

  // Clear auto-bridge items for removed bridged machines (preserving read-only `neighbors` for known peers)
  if (removedSet.size > 0) {
    const disc = relayDiscoveryState();
    let discChanged = false;
    const nextDisc = { ...disc };
    for (const [parentName, entry] of Object.entries(disc)) {
      if (!entry || !Array.isArray(entry.items) || entry.items.length === 0) continue;
      const nextItems = entry.items.filter((item) => !item?.localName || !removedSet.has(item.localName));
      if (nextItems.length !== entry.items.length) {
        nextDisc[parentName] = { ...entry, items: nextItems };
        discChanged = true;
      }
    }
    if (discChanged) setShared("relay.discovery", nextDisc);
  }

  return { ok: failed.length === 0, removed, failed, aborted };
}

export async function disconnectRelayMachine(localName, expectedCoreId = null) {
  if (!localName) return { ok: false, error: "缺少机器名" };
  const route = relayRoutes()[localName] ?? null;
  const idToDismiss = expectedCoreId || route?.expectedCoreId || null;
  const res = await hc(["machine", "rm", localName, "--json"]);
  if (res.code !== 0) return { ok: false, error: parseHcErr(res) };
  setRelayRoute(localName, null);
  if (idToDismiss) setRelayIdDismissed(idToDismiss, true);
  return { ok: true };
}

export async function safeReconnectRelayMachine(machine, route) {
  const name = machine?.name;
  if (!name || !route) return { ok: false, error: "缺少借道路由信息" };
  const useShort = await isShortViaAvailable();
  const preferred = route.parentName && route.displayEndpoint
    ? buildRelayViaCommand(route.parentTarget || "", route.displayEndpoint, route.parentName, useShort)
    : null;
  const viaCmd = preferred || machine.target || route.viaTarget;
  if (!viaCmd) return { ok: false, error: "缺少借道命令" };

  const rmRes = await hc(["machine", "rm", name, "--json"]);
  if (rmRes.code !== 0) return { ok: false, error: parseHcErr(rmRes) };

  const args = ["machine", "add", "--via", viaCmd, "--name", name];
  if (machine.session) args.push("--session", machine.session);
  args.push("--json");
  const addRes = await hc(args);
  if (addRes.code !== 0) return { ok: false, error: parseHcErr(addRes) };

  const after = await readAllLocalMachines();
  const added = after?.find((m) => m.name === name) ?? null;
  if (route.expectedCoreId && added?.id && added.id !== route.expectedCoreId) {
    await hc(["machine", "rm", name, "--json"]);
    return { ok: false, error: "远端核心已重建或身份变化，已中止自动重连" };
  }
  setRelayRoute(name, { ...route, revision: Date.now() });
  return { ok: true, machine: added };
}
