import { createHash, timingSafeEqual } from "node:crypto";
import { getStore } from "@netlify/blobs";

const STORE_PREFIX = "clockiflow-sync";
const BLOB_KEY = "workspace-v1";
const BACKUP_BLOB_KEY = "workspace-v1-pre-replace";
const MAX_PAYLOAD_BYTES = 5_000_000;
const MAX_SESSIONS = 20_000;
const MAX_PROJECTS = 500;
const MAX_TASKS = 5_000;
const MAX_SESSION_SEC = 604_800; // 7 days
const DEFAULT_QUOTE = "Protect your focus; every meaningful craft compounds from attention.";
const DEFAULT_SETTINGS = {
  focusMin: 25,
  soundEnabled: true,
  notificationsEnabled: false,
  dailyTargetHours: 4,
  weeklyTargetHours: 20,
  clearNoteOnLog: false,
  quoteText: DEFAULT_QUOTE,
  defaultProjectId: ""
};
const SETTINGS_KEYS = Object.keys(DEFAULT_SETTINGS);

const hasOwn = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);
const numOr = (v, fb) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fb;
};
const clamp = (v, min, max) => Math.min(max, Math.max(min, numOr(v, min)));

function stableHash(str) {
  let h = 2166136261;
  const s = String(str ?? "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function keysMatch(a, b) {
  const ha = createHash("sha256").update(String(a)).digest();
  const hb = createHash("sha256").update(String(b)).digest();
  return timingSafeEqual(ha, hb);
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders
    }
  });
}

function normalizeEpochFields(raw) {
  const rawEpoch = Math.max(0, Math.floor(numOr(raw && raw.replaceEpoch, 0)));
  const rawAt = Math.max(0, Math.floor(numOr(raw && raw.replaceAt, 0)));
  if (rawEpoch > 1_000_000_000 && rawAt === 0) {
    return { replaceEpoch: rawEpoch, replaceAt: rawEpoch };
  }
  return { replaceEpoch: rawEpoch, replaceAt: rawAt };
}

function sanitizeSettingsFieldAt(raw) {
  const out = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const k of SETTINGS_KEYS) {
      const n = Number(raw[k]);
      if (Number.isFinite(n) && n > 0) out[k] = n;
    }
  }
  return out;
}

function sanitizeSettings(rs, fallbackQuote) {
  const src = rs && typeof rs === "object" && !Array.isArray(rs) ? rs : {};
  return {
    focusMin: clamp(Number(src.focusMin) || DEFAULT_SETTINGS.focusMin, 1, 180),
    soundEnabled: src.soundEnabled !== undefined ? Boolean(src.soundEnabled) : DEFAULT_SETTINGS.soundEnabled,
    notificationsEnabled:
      src.notificationsEnabled !== undefined ? Boolean(src.notificationsEnabled) : DEFAULT_SETTINGS.notificationsEnabled,
    dailyTargetHours: clamp(Number(src.dailyTargetHours) || DEFAULT_SETTINGS.dailyTargetHours, 0.5, 24),
    weeklyTargetHours: clamp(Number(src.weeklyTargetHours) || DEFAULT_SETTINGS.weeklyTargetHours, 1, 168),
    clearNoteOnLog: Boolean(src.clearNoteOnLog),
    quoteText:
      typeof src.quoteText === "string"
        ? src.quoteText.slice(0, 1000)
        : typeof fallbackQuote === "string"
          ? fallbackQuote.slice(0, 1000)
          : DEFAULT_SETTINGS.quoteText,
    defaultProjectId: typeof src.defaultProjectId === "string" ? src.defaultProjectId.slice(0, 128) : ""
  };
}

function normalizeProject(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const name = String(raw.name || "").trim().slice(0, 120);
  if (!name) return null;
  const color =
    typeof raw.color === "string" && /^#[0-9a-fA-F]{6}$/.test(raw.color) ? raw.color : "#e25a5a";
  const rawUpdated = Number(raw.updatedAt);
  return {
    id: String(raw.id || "proj_leg_" + stableHash(name.toLowerCase())).slice(0, 128),
    name,
    color,
    updatedAt: raw.updatedAt !== undefined && raw.updatedAt !== null && Number.isFinite(rawUpdated) ? rawUpdated : 0
  };
}

function normalizeSession(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const dur = clamp(Math.round(numOr(raw.durationSec, 1500)), 1, MAX_SESSION_SEC);
  const ot = clamp(Math.round(numOr(raw.overtimeSec, 0)), 0, dur);
  const rawUpdated = Number(raw.updatedAt);
  const date = typeof raw.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.date) ? raw.date : "1970-01-01";
  const startTime = typeof raw.startTime === "string" ? raw.startTime.slice(0, 64) : "";
  const timestamp = typeof raw.timestamp === "string" ? raw.timestamp.slice(0, 64) : "";
  const projectId =
    typeof raw.projectId === "string" && raw.projectId !== "none" ? raw.projectId.slice(0, 128) : "";
  const task = (typeof raw.task === "string" ? raw.task : "Focused work").slice(0, 2000);
  const mode = raw.mode === "stopwatch" ? "stopwatch" : "focus";
  const id = String(
    raw.id || "ses_leg_" + stableHash([startTime || timestamp || date, dur, projectId, task, mode].join("|"))
  ).slice(0, 128);
  return {
    id,
    date,
    startTime,
    timestamp,
    projectId,
    task,
    durationSec: dur,
    overtimeSec: ot,
    mode,
    updatedAt: raw.updatedAt !== undefined && raw.updatedAt !== null && Number.isFinite(rawUpdated) ? rawUpdated : 0
  };
}

function normalizeTask(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !raw.id) return null;
  return { ...raw, id: String(raw.id).slice(0, 128), updatedAt: numOr(raw.updatedAt, 0) };
}

function sortSessionsDesc(list) {
  return list.sort((a, b) => {
    const sa = a.startTime || a.timestamp || a.date || "";
    const sb = b.startTime || b.timestamp || b.date || "";
    return sb > sa ? 1 : sb < sa ? -1 : 0;
  });
}

function pruneOldTombstones(deleted) {
  const keys = Object.keys(deleted);
  if (keys.length <= 500) return deleted;
  const cutoff = Date.now() - 365 * 24 * 60 * 60 * 1000;
  for (const k of keys) {
    if (numOr(deleted[k], 0) < cutoff) delete deleted[k];
  }
  return deleted;
}

function filterStaleEpochData(ws, cutoffAt, targetEpoch) {
  const keepAfter = (item) => numOr(item && item.updatedAt, 0) > cutoffAt;
  const rawSettings = ws && ws.settings && typeof ws.settings === "object" ? ws.settings : {};
  const fieldAt = sanitizeSettingsFieldAt(ws && ws.settingsFieldAt);
  const hasPerField = Object.keys(fieldAt).length > 0;
  const fallbackTs = hasPerField ? 0 : numOr(ws && ws.settingsAt, 0);
  const filteredSettings = {};
  const filteredFieldAt = {};
  for (const k of SETTINGS_KEYS) {
    if (!hasOwn(rawSettings, k)) continue;
    const ts = hasOwn(fieldAt, k) ? numOr(fieldAt[k], 0) : fallbackTs;
    if (ts > cutoffAt) {
      filteredSettings[k] = rawSettings[k];
      filteredFieldAt[k] = ts;
    }
  }
  const filteredDeleted = {};
  for (const [id, ts] of Object.entries((ws && ws.deleted) || {})) {
    if (id === "__proto__" || id === "constructor" || id === "prototype") continue;
    const t = numOr(ts, 0);
    if (t > cutoffAt) filteredDeleted[id] = t;
  }
  const rawSettingsAt = numOr(ws && ws.settingsAt, 0);
  return {
    projects: (Array.isArray(ws && ws.projects) ? ws.projects : []).filter(keepAfter),
    tasks: (Array.isArray(ws && ws.tasks) ? ws.tasks : []).filter(keepAfter),
    sessions: (Array.isArray(ws && ws.sessions) ? ws.sessions : []).filter(keepAfter),
    settings: filteredSettings,
    settingsAt: rawSettingsAt > cutoffAt ? rawSettingsAt : 0,
    settingsFieldAt: filteredFieldAt,
    deleted: filteredDeleted,
    replaceEpoch: targetEpoch,
    replaceAt: cutoffAt
  };
}

function finalizeWorkspace(ws) {
  if (!Array.isArray(ws.projects)) ws.projects = [];
  if (ws.projects.length === 0) {
    const fallbackId = "p_general";
    if (ws.deleted && hasOwn(ws.deleted, fallbackId)) delete ws.deleted[fallbackId];
    ws.projects.push({ id: fallbackId, name: "General", color: "#e25a5a", updatedAt: 1 });
  }
  // Sort alphabetically BEFORE capping so truncation is deterministic
  ws.projects.sort((a, b) =>
    String(a.name || "").localeCompare(String(b.name || ""), undefined, { sensitivity: "base", numeric: true })
  );
  ws.projects = ws.projects.slice(0, MAX_PROJECTS);

  const survivingProjIds = new Set(ws.projects.map((p) => p.id));
  ws.settings = sanitizeSettings(ws.settings);
  if (!ws.settings.defaultProjectId || !survivingProjIds.has(ws.settings.defaultProjectId)) {
    ws.settings.defaultProjectId = survivingProjIds.has("p_design") ? "p_design" : ws.projects[0].id;
  }
  const fallbackProjId = ws.settings.defaultProjectId;
  for (const s of ws.sessions) {
    if (s.projectId && !survivingProjIds.has(s.projectId) && ws.deleted && hasOwn(ws.deleted, s.projectId)) {
      s.projectId = fallbackProjId;
    }
  }
  // Sort newest-first BEFORE capping so oldest sessions beyond 20,000 are trimmed first
  sortSessionsDesc(ws.sessions);
  ws.sessions = ws.sessions.slice(0, MAX_SESSIONS);
  ws.tasks = (Array.isArray(ws.tasks) ? ws.tasks : []).slice(0, MAX_TASKS);
  ws.deleted = pruneOldTombstones(ws.deleted || {});
  const ep = normalizeEpochFields(ws);
  ws.replaceEpoch = ep.replaceEpoch;
  ws.replaceAt = ep.replaceAt;
  return ws;
}

function sanitizeFreshWorkspace(raw, forcedEpoch, forcedReplaceAt) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const deleted = {};
  if (src.deleted && typeof src.deleted === "object" && !Array.isArray(src.deleted)) {
    for (const [id, ts] of Object.entries(src.deleted)) {
      if (id === "__proto__" || id === "constructor" || id === "prototype") continue;
      const t = numOr(ts, 0);
      if (t > 0) deleted[id] = t;
    }
  }
  const isGone = (item) =>
    Boolean(item && hasOwn(deleted, item.id) && deleted[item.id] >= numOr(item.updatedAt, 0));

  const projects = (Array.isArray(src.projects) ? src.projects : [])
    .map(normalizeProject)
    .filter((p) => p && !isGone(p));
  const tasks = (Array.isArray(src.tasks) ? src.tasks : [])
    .map(normalizeTask)
    .filter((t) => t && !isGone(t));
  const rawSessions = Array.isArray(src.sessions) ? src.sessions : Array.isArray(src.logs) ? src.logs : [];
  const sessions = rawSessions
    .map(normalizeSession)
    .filter((s) => s && !isGone(s));

  const ep = normalizeEpochFields(src);
  const ws = {
    projects,
    tasks,
    sessions,
    settings: sanitizeSettings(src.settings),
    settingsAt: Math.max(0, numOr(src.settingsAt, 0)),
    settingsFieldAt: sanitizeSettingsFieldAt(src.settingsFieldAt),
    deleted,
    replaceEpoch: forcedEpoch !== undefined ? Math.max(0, Math.floor(numOr(forcedEpoch, 0))) : ep.replaceEpoch,
    replaceAt: forcedReplaceAt !== undefined ? Math.max(0, Math.floor(numOr(forcedReplaceAt, 0))) : ep.replaceAt
  };
  return finalizeWorkspace(ws);
}

function mergeWorkspace(baseRaw, incRaw) {
  const base = baseRaw && typeof baseRaw === "object" ? baseRaw : {};
  const inc = incRaw && typeof incRaw === "object" ? incRaw : {};

  const baseEp = normalizeEpochFields(base);
  const incEp = normalizeEpochFields(inc);

  // Epoch-aware merge: never resurrect pre-replace items from a device that hasn't seen a newer replaceEpoch
  if (incEp.replaceEpoch > baseEp.replaceEpoch) {
    // Bound cutoff to server Date.now() so a fast client clock cannot poison replaceAt into the future
    const safeCutoffAt = incEp.replaceAt > 0 ? Math.min(incEp.replaceAt, Date.now()) : Date.now();
    const cleanInc = sanitizeFreshWorkspace(inc, incEp.replaceEpoch, safeCutoffAt);
    const freshBaseDelta = filterStaleEpochData(base, safeCutoffAt, incEp.replaceEpoch);
    return mergeWorkspace(cleanInc, freshBaseDelta);
  }
  const effectiveInc =
    baseEp.replaceEpoch > incEp.replaceEpoch
      ? filterStaleEpochData(inc, baseEp.replaceAt, baseEp.replaceEpoch)
      : inc;

  // 1. Merge deletion tombstones
  const deleted = {};
  for (const src of [base.deleted, effectiveInc.deleted]) {
    if (!src || typeof src !== "object" || Array.isArray(src)) continue;
    for (const [id, ts] of Object.entries(src)) {
      if (id === "__proto__" || id === "constructor" || id === "prototype") continue;
      const t = numOr(ts, 0);
      if (t > 0) deleted[id] = Math.max(hasOwn(deleted, id) ? deleted[id] : 0, t);
    }
  }
  const isGone = (item) =>
    Boolean(item && hasOwn(deleted, item.id) && deleted[item.id] >= numOr(item.updatedAt, 0));

  // 2. Alias duplicate project names created independently on two devices
  const baseProjects = (Array.isArray(base.projects) ? base.projects : [])
    .map(normalizeProject)
    .filter((p) => p && !isGone(p));
  const incProjects = (Array.isArray(effectiveInc.projects) ? effectiveInc.projects : [])
    .map(normalizeProject)
    .filter((p) => p && !isGone(p));
  const baseRawSessions = Array.isArray(base.sessions) ? base.sessions : Array.isArray(base.logs) ? base.logs : [];
  const incRawSessions = Array.isArray(effectiveInc.sessions)
    ? effectiveInc.sessions
    : Array.isArray(effectiveInc.logs)
      ? effectiveInc.logs
      : [];
  const baseSessions = baseRawSessions.map(normalizeSession).filter(Boolean);
  const incSessions = incRawSessions.map(normalizeSession).filter(Boolean);
  const baseTasks = (Array.isArray(base.tasks) ? base.tasks : []).map(normalizeTask).filter(Boolean);
  const incTasks = (Array.isArray(effectiveInc.tasks) ? effectiveInc.tasks : []).map(normalizeTask).filter(Boolean);

  const norm = (p) => String(p.name || "").trim().toLowerCase();
  const byId = new Map(baseProjects.map((p) => [p.id, { ...p }]));
  for (const p of incProjects) {
    const prev = byId.get(p.id);
    if (prev && numOr(p.updatedAt, 0) > numOr(prev.updatedAt, 0)) {
      byId.set(p.id, { ...prev, ...p });
    }
  }
  const nameToId = new Map();
  byId.forEach((p) => nameToId.set(norm(p), p.id));

  const alias = new Map();
  for (const p of incProjects) {
    if (byId.has(p.id)) continue;
    const match = nameToId.get(norm(p));
    if (match) {
      alias.set(p.id, match);
      p.id = match;
    } else {
      nameToId.set(norm(p), p.id);
    }
  }
  for (const s of incSessions) {
    if (alias.has(s.projectId)) s.projectId = alias.get(s.projectId);
  }
  for (const t of incTasks) {
    if (alias.has(t.projectId)) t.projectId = alias.get(t.projectId);
  }

  // 3. Merge collections by ID & newest updatedAt (sorting & capping happen in finalizeWorkspace)
  const mergeList = (localList, remoteList) => {
    const map = new Map(localList.map((x) => [x.id, { ...x }]));
    for (const item of remoteList) {
      if (isGone(item)) continue;
      const prev = map.get(item.id);
      if (!prev || numOr(item.updatedAt, 0) > numOr(prev.updatedAt, 0)) {
        map.set(item.id, prev ? { ...prev, ...item } : item);
      }
    }
    return Array.from(map.values()).filter((x) => !isGone(x));
  };

  const projects = mergeList(baseProjects, incProjects);
  const tasks = mergeList(baseTasks, incTasks);
  const sessions = mergeList(baseSessions, incSessions);

  // 4. Per-field settings merge (only fall back to settingsAt for legacy states with empty settingsFieldAt)
  const settings = { ...sanitizeSettings(base.settings) };
  const incSettings =
    effectiveInc.settings && typeof effectiveInc.settings === "object" && !Array.isArray(effectiveInc.settings)
      ? { ...effectiveInc.settings }
      : {};
  if (typeof incSettings.defaultProjectId === "string" && alias.has(incSettings.defaultProjectId)) {
    incSettings.defaultProjectId = alias.get(incSettings.defaultProjectId);
  }
  const baseFA = sanitizeSettingsFieldAt(base.settingsFieldAt);
  const incFA = sanitizeSettingsFieldAt(effectiveInc.settingsFieldAt);
  const baseHasPerField = Object.keys(baseFA).length > 0;
  const incHasPerField = Object.keys(incFA).length > 0;
  const baseTs = baseHasPerField ? 0 : numOr(base.settingsAt, 0);
  const incTs = incHasPerField ? 0 : numOr(effectiveInc.settingsAt, 0);
  const settingsFieldAt = { ...baseFA };
  let settingsAt = Math.max(numOr(base.settingsAt, 0), numOr(effectiveInc.settingsAt, 0));

  for (const k of SETTINGS_KEYS) {
    if (!hasOwn(incSettings, k)) continue;
    const lt = hasOwn(baseFA, k) ? numOr(baseFA[k], 0) : baseTs;
    const rt = hasOwn(incFA, k) ? numOr(incFA[k], 0) : incTs;
    const isLegacyCustom = lt === 0 && rt === 0 && incSettings[k] !== DEFAULT_SETTINGS[k];
    if (rt > lt || isLegacyCustom || !hasOwn(settings, k)) {
      settings[k] = incSettings[k];
      if (rt > 0) {
        settingsFieldAt[k] = rt;
        if (rt > settingsAt) settingsAt = rt;
      }
    }
  }

  return finalizeWorkspace({
    projects,
    tasks,
    sessions,
    settings,
    settingsAt,
    settingsFieldAt,
    deleted,
    replaceEpoch: Math.max(baseEp.replaceEpoch, incEp.replaceEpoch),
    replaceAt:
      baseEp.replaceEpoch > incEp.replaceEpoch
        ? baseEp.replaceAt
        : baseEp.replaceEpoch === incEp.replaceEpoch && baseEp.replaceAt > 0
          ? baseEp.replaceAt
          : Math.max(baseEp.replaceAt, Math.min(incEp.replaceAt, Date.now()))
  });
}

function resolveStoreName(context) {
  const rawCtx = String(
    context?.deploy?.context ||
      globalThis.Netlify?.env?.get("CONTEXT") ||
      process.env.CONTEXT ||
      "production"
  )
    .trim()
    .toLowerCase();
  if (!rawCtx || rawCtx === "production") {
    return { storeName: STORE_PREFIX, deployContext: "production" };
  }
  const safeSuffix = rawCtx.replace(/[^a-z0-9-]/g, "-").slice(0, 32) || "preview";
  return { storeName: `${STORE_PREFIX}-${safeSuffix}`, deployContext: safeSuffix };
}

function extractProvidedKey(req) {
  const raw = (req.headers.get("x-clockiflow-key") || "").trim();
  if (!raw) return "";
  if ((req.headers.get("x-clockiflow-key-encoding") || "").toLowerCase() === "uri") {
    try {
      return decodeURIComponent(raw).trim();
    } catch {
      return "";
    }
  }
  return raw;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default async (req, context) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  const requiredKey = (globalThis.Netlify?.env?.get("SYNC_KEY") ?? process.env.SYNC_KEY ?? "").trim();
  const allowPublic = (globalThis.Netlify?.env?.get("ALLOW_PUBLIC_SYNC") ?? process.env.ALLOW_PUBLIC_SYNC ?? "")
    .trim()
    .toLowerCase();
  const authProtected = Boolean(requiredKey);

  // Fail closed unless SYNC_KEY is configured or ALLOW_PUBLIC_SYNC=true is explicitly set
  if (!authProtected && allowPublic !== "true") {
    return jsonResponse(
      {
        error:
          "SYNC_KEY environment variable is not set. Add SYNC_KEY in Netlify Project configuration -> Environment variables (or set ALLOW_PUBLIC_SYNC=true to opt into keyless sync).",
        setupRequired: true
      },
      503
    );
  }

  if (authProtected) {
    const provided = extractProvidedKey(req);
    if (!provided || !keysMatch(provided, requiredKey)) {
      return jsonResponse({ error: "Sync key required", authRequired: true }, 401);
    }
  }

  const { storeName, deployContext } = resolveStoreName(context);
  let store;
  try {
    store = getStore({ name: storeName, consistency: "strong" });
  } catch (err) {
    return jsonResponse({ error: "Netlify Blobs unavailable: " + (err?.message || "unknown error") }, 500);
  }

  if (req.method === "GET") {
    try {
      const clientEtag = req.headers.get("if-none-match") || undefined;
      const entry = await store.getWithMetadata(BLOB_KEY, {
        type: "json",
        consistency: "strong",
        etag: clientEtag
      });

      if (entry === null) {
        return jsonResponse({ exists: false, state: null, etag: null, authProtected, deployContext });
      }
      if (entry.data === null && entry.etag) {
        return new Response(null, {
          status: 304,
          headers: { ETag: entry.etag, "Cache-Control": "no-store" }
        });
      }
      return jsonResponse(
        {
          exists: true,
          state: entry.data,
          etag: entry.etag,
          updatedAt: entry.metadata?.updatedAt || null,
          authProtected,
          deployContext
        },
        200,
        entry.etag ? { ETag: entry.etag } : {}
      );
    } catch (err) {
      return jsonResponse({ error: "Failed to read cloud state: " + (err?.message || "storage error") }, 500);
    }
  }

  if (req.method === "POST") {
    let rawBody;
    try {
      rawBody = await req.text();
    } catch {
      return jsonResponse({ error: "Failed to read request body" }, 400);
    }
    if (Buffer.byteLength(rawBody, "utf8") > MAX_PAYLOAD_BYTES) {
      return jsonResponse({ error: "Workspace payload exceeds 5 MB limit" }, 413);
    }

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400);
    }
    if (!payload || !payload.state || typeof payload.state !== "object" || Array.isArray(payload.state)) {
      return jsonResponse({ error: "Missing workspace state" }, 400);
    }

    try {
      let backupSaved = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        const current = await store.getWithMetadata(BLOB_KEY, {
          type: "json",
          consistency: "strong"
        });

        const serverNow = Date.now();
        const curEp = normalizeEpochFields(current?.data);
        const incEp = normalizeEpochFields(payload.state);
        const isDestructiveReplace =
          Boolean(payload.replace) || (Boolean(current?.data) && incEp.replaceEpoch > curEp.replaceEpoch);

        // Save a rolling safety snapshot once before any destructive replace
        if (isDestructiveReplace && current?.data && !backupSaved) {
          try {
            await store.setJSON(BACKUP_BLOB_KEY, current.data, {
              metadata: {
                savedAt: new Date(serverNow).toISOString(),
                previousEtag: current.etag || "",
                previousEpoch: String(curEp.replaceEpoch)
              }
            });
            backupSaved = true;
          } catch {
            // Non-fatal: proceed with primary write
          }
        }

        let merged;
        if (!current || !current.data) {
          const initialEpoch = payload.replace ? Math.max(1, incEp.replaceEpoch) : incEp.replaceEpoch;
          const initialReplaceAt = payload.replace || initialEpoch > 0 ? serverNow : 0;
          merged = sanitizeFreshWorkspace(payload.state, initialEpoch, initialReplaceAt);
        } else if (payload.replace) {
          // Stamp replaceAt using authoritative server clock so client clock skew cannot poison future merges
          const nextEpoch = Math.max(curEp.replaceEpoch + 1, Math.min(incEp.replaceEpoch, curEp.replaceEpoch + 1000));
          merged = sanitizeFreshWorkspace(payload.state, nextEpoch, serverNow);
        } else {
          merged = mergeWorkspace(current.data, payload.state);
        }

        const updatedAt = new Date(serverNow).toISOString();
        const writeOpts = { metadata: { updatedAt, replaceEpoch: String(merged.replaceEpoch || 0) } };
        if (current?.etag) writeOpts.onlyIfMatch = current.etag;
        else writeOpts.onlyIfNew = true;

        const result = await store.setJSON(BLOB_KEY, merged, writeOpts);
        if (result && result.modified) {
          return jsonResponse(
            { ok: true, state: merged, etag: result.etag, updatedAt, authProtected, deployContext },
            200,
            result.etag ? { ETag: result.etag } : {}
          );
        }

        await sleep(25 + Math.floor(Math.random() * 60));
      }

      return jsonResponse({ error: "Concurrent update conflict — retry shortly" }, 409);
    } catch (err) {
      return jsonResponse({ error: "Failed to save cloud state: " + (err?.message || "storage error") }, 500);
    }
  }

  return jsonResponse({ error: "Method not allowed" }, 405);
};

export const config = {
  path: "/api/sync"
};
