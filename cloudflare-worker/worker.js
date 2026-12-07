/**
 * ShiftFlow Edge Sync Worker (Cloudflare Workers + D1 + Cron Backups + Optional Durable Object WebSockets)
 *
 * Endpoints:
 *   GET  /                    -> Health / diagnostics JSON
 *   GET  /api/sync            -> Fetch latest roster state (?since=<iso>, ?action=health|audit|snapshots)
 *   GET  /api/sync/health     -> Diagnostics (D1, WebSocket availability, snapshot count, version, revision)
 *   GET  /api/sync/audit      -> Recent sync audit trail stored in D1
 *   GET  /api/sync/snapshots  -> List saved D1 snapshots (cron / pre_reset / pre_restore / manual)
 *   GET  /api/sync/stream     -> SSE single-shot edge snapshot
 *   GET  /api/sync/ws         -> WebSocket real-time hub (when `SYNC_ROOM` Durable Object is bound)
 *   POST /api/sync            -> Persist incremental/full roster update to D1 (+ optional Firestore & WS broadcast)
 *   POST /api/sync/reset      -> Save pre_reset snapshot, then execute explicit full reset
 *   POST /api/sync/snapshots  -> Create an immediate manual named snapshot in D1
 *   POST /api/sync/restore    -> Restore a saved snapshot ID (creating a pre_restore safety snapshot first)
 *   GET  /api/chat/health     -> Gemini chatbot readiness check (checks GEMINI_API_KEY secret)
 *   POST /api/chat            -> Multi-turn JSON Gemini chatbot
 *   POST /api/chat/stream     -> Multi-turn SSE streaming Gemini chatbot
 */

const FIRESTORE_DOC_URL =
  'https://firestore.googleapis.com/v1/projects/beaming-source-hcbh2/databases/ai-studio-fmdproductionshi-3f0608ec-b995-44d1-a9c8-f98c589f0e16/documents/roster_state/current';

const LEGACY_STALE_SCHEDULE_HASH = '88aedc2d';
const MAX_SNAPSHOTS = 30;

const SECTION_KEYS = new Set([
  'schedule',
  'personnelList',
  'dailyProcesses',
  'processDefinitions',
  'productionBatches',
  'swapRequests',
]);
const META_KEYS = new Set([
  'updatedAt',
  '_version',
  '_revision',
  '_originClientId',
  'adminPassword',
  'showProcessSchedule',
  'publishedRange',
  'unlockedMonths',
]);

let memoryCache = null;
let isFirestoreQuotaExhausted = false;
let lastQuotaCheckTime = 0;
let lastUpstreamCheckTime = 0;
const initializedDbs = new WeakSet();
const schemaInitPromises = new WeakMap();

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Cache-Control, Accept, Authorization, X-ShiftFlow-Secret',
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'Content-Type': 'application/json; charset=utf-8',
};

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, ...extraHeaders },
  });
}

function resolveD1Binding(env) {
  if (!env || typeof env !== 'object') return null;
  const preferred = ['DB', 'D1', 'SHIFTFLOW_DB', 'shiftflow_db'];
  for (const key of preferred) {
    const candidate = env[key];
    if (candidate && typeof candidate.prepare === 'function' && typeof candidate.batch === 'function') {
      return candidate;
    }
  }
  for (const value of Object.values(env)) {
    if (value && typeof value === 'object' && typeof value.prepare === 'function' && typeof value.batch === 'function') {
      return value;
    }
  }
  return null;
}

function isAuthorizedWrite(request, env) {
  const secret = env?.SYNC_WRITE_SECRET;
  if (!secret || typeof secret !== 'string' || !secret.trim()) return true;
  const headerSecret = request.headers.get('X-ShiftFlow-Secret');
  const authHeader = request.headers.get('Authorization') || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  return headerSecret === secret || bearerToken === secret;
}

async function ensureD1Schema(db) {
  if (!db) return false;
  if (initializedDbs.has(db)) return true;
  if (schemaInitPromises.has(db)) {
    return schemaInitPromises.get(db);
  }

  const initPromise = (async () => {
    try {
      await db.batch([
        db.prepare(
          'CREATE TABLE IF NOT EXISTS roster_meta (id TEXT PRIMARY KEY, updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 0, origin_client_id TEXT, sched_hash TEXT, admin_password TEXT, show_process_schedule INTEGER NOT NULL DEFAULT 1, published_range_json TEXT, unlocked_months_json TEXT)'
        ),
        db.prepare(
          'CREATE TABLE IF NOT EXISTS roster_sections (section_key TEXT PRIMARY KEY, payload_json TEXT NOT NULL, updated_at TEXT NOT NULL)'
        ),
        db.prepare(
          'CREATE TABLE IF NOT EXISTS sync_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, event TEXT NOT NULL, client_id TEXT, origin TEXT, updated_at TEXT, version INTEGER, revision INTEGER, sched_hash TEXT, details_json TEXT)'
        ),
        db.prepare(
          'CREATE TABLE IF NOT EXISTS roster_snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, snapshot_type TEXT NOT NULL, label TEXT, version INTEGER, revision INTEGER, sched_hash TEXT, shift_count INTEGER NOT NULL DEFAULT 0, payload_json TEXT NOT NULL)'
        ),
        db.prepare('CREATE INDEX IF NOT EXISTS idx_sync_audit_recent ON sync_audit (id DESC)'),
        db.prepare('CREATE INDEX IF NOT EXISTS idx_roster_snapshots_recent ON roster_snapshots (id DESC)'),
      ]);
      initializedDbs.add(db);
      return true;
    } catch (err) {
      console.error('[Worker D1] Schema initialization failed:', err);
      return false;
    } finally {
      schemaInitPromises.delete(db);
    }
  })();

  schemaInitPromises.set(db, initPromise);
  return initPromise;
}

function safeJsonParse(raw, fallback = null) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function getSchedHash(sched) {
  if (!Array.isArray(sched) || sched.length === 0) return 'empty';
  const str = sched
    .map(
      (s) =>
        `${s.date}:${s.dayShiftPerson || ''}:${s.nightShiftPerson || ''}:${s.onCallPerson || ''}:${(
          s.extraDayPersons || []
        ).join(',')}:${(s.extraNightPersons || []).join(',')}`
    )
    .join('|');
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function nextMonotonicTimestamp(...existingIsos) {
  let maxMs = Date.now();
  for (const iso of existingIsos) {
    if (iso && typeof iso === 'string') {
      const parsed = Date.parse(iso);
      if (Number.isFinite(parsed) && parsed >= maxMs) {
        maxMs = parsed + 1;
      }
    }
  }
  return new Date(maxMs).toISOString();
}

function isCandidateNewer(candidate, baseline) {
  if (!candidate) return false;
  if (!baseline) return true;
  const candTs = candidate.updatedAt || '';
  const baseTs = baseline.updatedAt || '';
  if (candTs && baseTs && candTs !== baseTs) return candTs > baseTs;
  if (candTs && !baseTs) return true;
  const candRev = typeof candidate._revision === 'number' ? candidate._revision : 0;
  const baseRev = typeof baseline._revision === 'number' ? baseline._revision : 0;
  if (candRev !== baseRev) return candRev > baseRev;
  const candVer = typeof candidate._version === 'number' ? candidate._version : 0;
  const baseVer = typeof baseline._version === 'number' ? baseline._version : 0;
  return candVer > baseVer;
}

async function readStateFromD1(db) {
  if (!db) return null;
  const schemaOk = await ensureD1Schema(db);
  if (!schemaOk) return null;

  const meta = await db.prepare('SELECT * FROM roster_meta WHERE id = ?').bind('current').first();
  if (!meta) return null;

  const sectionsResult = await db.prepare('SELECT section_key, payload_json FROM roster_sections').all();
  const rows = Array.isArray(sectionsResult?.results) ? sectionsResult.results : [];

  let extra = {};
  const state = {
    updatedAt: meta.updated_at,
    _version: typeof meta.version === 'number' ? meta.version : 1,
    _revision: typeof meta.revision === 'number' ? meta.revision : 0,
    ...(meta.origin_client_id ? { _originClientId: meta.origin_client_id } : {}),
    ...(meta.admin_password ? { adminPassword: meta.admin_password } : {}),
    showProcessSchedule: meta.show_process_schedule !== 0,
    publishedRange: safeJsonParse(meta.published_range_json, null),
    unlockedMonths: safeJsonParse(meta.unlocked_months_json, []),
  };

  for (const row of rows) {
    const parsed = safeJsonParse(row.payload_json, undefined);
    if (parsed === undefined) continue;
    if (row.section_key === 'extra' && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      extra = parsed;
    } else if (SECTION_KEYS.has(row.section_key)) {
      state[row.section_key] = parsed;
    }
  }

  return { ...extra, ...state };
}

async function writeStateToD1(db, state, auditInfo = null) {
  if (!db || !state) return false;
  const schemaOk = await ensureD1Schema(db);
  if (!schemaOk) return false;

  const nowIso = state.updatedAt || new Date().toISOString();
  const version = typeof state._version === 'number' ? state._version : 1;
  const revision = typeof state._revision === 'number' ? state._revision : 0;
  const schedHash = getSchedHash(state.schedule);
  const showProc = state.showProcessSchedule === false ? 0 : 1;
  const publishedJson =
    state.publishedRange !== undefined && state.publishedRange !== null
      ? JSON.stringify(state.publishedRange)
      : null;
  const unlockedJson = Array.isArray(state.unlockedMonths)
    ? JSON.stringify(state.unlockedMonths)
    : '[]';

  const extraObj = {};
  for (const [key, val] of Object.entries(state)) {
    if (val !== undefined && !SECTION_KEYS.has(key) && !META_KEYS.has(key)) {
      extraObj[key] = val;
    }
  }

  const statements = [
    db
      .prepare(
        `INSERT INTO roster_meta (
          id, updated_at, version, revision, origin_client_id, sched_hash,
          admin_password, show_process_schedule, published_range_json, unlocked_months_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          updated_at = excluded.updated_at,
          version = excluded.version,
          revision = excluded.revision,
          origin_client_id = excluded.origin_client_id,
          sched_hash = excluded.sched_hash,
          admin_password = excluded.admin_password,
          show_process_schedule = excluded.show_process_schedule,
          published_range_json = excluded.published_range_json,
          unlocked_months_json = excluded.unlocked_months_json`
      )
      .bind(
        'current',
        nowIso,
        version,
        revision,
        state._originClientId || null,
        schedHash,
        state.adminPassword || null,
        showProc,
        publishedJson,
        unlockedJson
      ),
  ];

  for (const sectionKey of SECTION_KEYS) {
    if (state[sectionKey] !== undefined) {
      statements.push(
        db
          .prepare(
            `INSERT INTO roster_sections (section_key, payload_json, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(section_key) DO UPDATE SET
               payload_json = excluded.payload_json,
               updated_at = excluded.updated_at`
          )
          .bind(sectionKey, JSON.stringify(state[sectionKey]), nowIso)
      );
    }
  }

  statements.push(
    db
      .prepare(
        `INSERT INTO roster_sections (section_key, payload_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(section_key) DO UPDATE SET
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`
      )
      .bind('extra', JSON.stringify(extraObj), nowIso)
  );

  if (auditInfo && auditInfo.event) {
    statements.push(
      db
        .prepare(
          `INSERT INTO sync_audit (ts, event, client_id, origin, updated_at, version, revision, sched_hash, details_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          new Date().toISOString(),
          auditInfo.event,
          auditInfo.clientId || state._originClientId || null,
          auditInfo.origin || 'cloudflare-worker',
          nowIso,
          version,
          revision,
          schedHash,
          auditInfo.details ? JSON.stringify(auditInfo.details) : null
        )
    );
    statements.push(
      db.prepare(
        'DELETE FROM sync_audit WHERE id NOT IN (SELECT id FROM sync_audit ORDER BY id DESC LIMIT 200)'
      )
    );
  }

  await db.batch(statements);
  return true;
}

async function createSnapshotInD1(db, state, { type = 'manual', label = '', skipIfIdentical = false } = {}) {
  if (!db || !state) return null;
  const schemaOk = await ensureD1Schema(db);
  if (!schemaOk) return null;

  const schedHash = getSchedHash(state.schedule);
  const version = typeof state._version === 'number' ? state._version : 1;
  const revision = typeof state._revision === 'number' ? state._revision : 0;
  const shiftCount = Array.isArray(state.schedule) ? state.schedule.length : 0;

  if (skipIfIdentical) {
    const latest = await db
      .prepare('SELECT id, sched_hash, revision, version FROM roster_snapshots ORDER BY id DESC LIMIT 1')
      .first();
    if (latest && latest.sched_hash === schedHash && latest.revision === revision && latest.version === version) {
      return { skipped: true, id: latest.id };
    }
  }

  const createdAt = new Date().toISOString();
  const safeLabel = label || (type === 'cron' ? 'بکاپ خودکار روزانه' : type === 'pre_reset' ? 'بکاپ خودکار پیش از ریست' : type === 'pre_restore' ? 'بکاپ ایمنی پیش از بازیابی' : 'اسنپ‌شات دستی');

  await db.batch([
    db
      .prepare(
        `INSERT INTO roster_snapshots (created_at, snapshot_type, label, version, revision, sched_hash, shift_count, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(createdAt, type, safeLabel, version, revision, schedHash, shiftCount, JSON.stringify(state)),
    db.prepare(
      `DELETE FROM roster_snapshots WHERE id NOT IN (SELECT id FROM roster_snapshots ORDER BY id DESC LIMIT ${MAX_SNAPSHOTS})`
    ),
  ]);

  const inserted = await db
    .prepare('SELECT id, created_at, snapshot_type, label, version, revision, sched_hash, shift_count FROM roster_snapshots ORDER BY id DESC LIMIT 1')
    .first();

  return inserted
    ? {
        id: inserted.id,
        createdAt: inserted.created_at,
        type: inserted.snapshot_type,
        label: inserted.label,
        version: inserted.version,
        revision: inserted.revision,
        schedHash: inserted.sched_hash,
        shiftCount: inserted.shift_count,
      }
    : null;
}

async function listSnapshotsFromD1(db, limit = 20) {
  if (!db) return [];
  const schemaOk = await ensureD1Schema(db);
  if (!schemaOk) return [];
  const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), MAX_SNAPSHOTS);
  const res = await db
    .prepare(
      'SELECT id, created_at, snapshot_type, label, version, revision, sched_hash, shift_count FROM roster_snapshots ORDER BY id DESC LIMIT ?'
    )
    .bind(safeLimit)
    .all();
  const rows = Array.isArray(res?.results) ? res.results : [];
  return rows.map((r) => ({
    id: r.id,
    createdAt: r.created_at,
    type: r.snapshot_type,
    label: r.label,
    version: r.version,
    revision: r.revision,
    schedHash: r.sched_hash,
    shiftCount: r.shift_count,
  }));
}

async function getSnapshotPayloadFromD1(db, snapshotId) {
  if (!db) return null;
  const schemaOk = await ensureD1Schema(db);
  if (!schemaOk) return null;
  const row = await db
    .prepare('SELECT id, created_at, snapshot_type, label, payload_json FROM roster_snapshots WHERE id = ?')
    .bind(Number(snapshotId))
    .first();
  if (!row) return null;
  const payload = safeJsonParse(row.payload_json, null);
  if (!payload) return null;
  return { meta: row, payload };
}

async function countSnapshotsInD1(db) {
  if (!db) return 0;
  try {
    const schemaOk = await ensureD1Schema(db);
    if (!schemaOk) return 0;
    const row = await db.prepare('SELECT COUNT(*) AS cnt FROM roster_snapshots').first();
    return Number(row?.cnt || 0);
  } catch {
    return 0;
  }
}

async function readAuditFromD1(db, limit = 50) {
  if (!db) return [];
  const schemaOk = await ensureD1Schema(db);
  if (!schemaOk) return [];
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const res = await db
    .prepare(
      'SELECT id, ts, event, client_id, origin, updated_at, version, revision, sched_hash, details_json FROM sync_audit ORDER BY id DESC LIMIT ?'
    )
    .bind(safeLimit)
    .all();
  const rows = Array.isArray(res?.results) ? res.results : [];
  return rows.map((r) => ({
    id: r.id,
    ts: r.ts,
    event: r.event,
    clientId: r.client_id,
    origin: r.origin,
    updatedAt: r.updated_at,
    version: r.version,
    revision: r.revision,
    schedHash: r.sched_hash,
    details: safeJsonParse(r.details_json, undefined),
  }));
}

function decodeFirestoreValue(val) {
  if (!val || typeof val !== 'object') return val;
  if ('stringValue' in val) return val.stringValue;
  if ('booleanValue' in val) return val.booleanValue;
  if ('integerValue' in val) return parseInt(val.integerValue, 10);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('nullValue' in val) return null;
  if ('timestampValue' in val) return val.timestampValue;
  if ('arrayValue' in val) {
    const values = val.arrayValue && Array.isArray(val.arrayValue.values) ? val.arrayValue.values : [];
    return values.map(decodeFirestoreValue);
  }
  if ('mapValue' in val) {
    const out = {};
    const fields = (val.mapValue && val.mapValue.fields) || {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = decodeFirestoreValue(v);
    }
    return out;
  }
  return val;
}

function decodeFirestoreDoc(doc) {
  if (!doc || !doc.fields) return null;
  const out = {};
  for (const [k, v] of Object.entries(doc.fields)) {
    out[k] = decodeFirestoreValue(v);
  }
  return out;
}

function encodeFirestoreValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'string') return { stringValue: val };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(encodeFirestoreValue) } };
  }
  if (typeof val === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = encodeFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function encodeFirestoreDoc(data) {
  const fields = {};
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined) fields[k] = encodeFirestoreValue(v);
  }
  return { fields };
}

async function fetchFromFirestore() {
  const now = Date.now();
  if (isFirestoreQuotaExhausted && now - lastQuotaCheckTime < 3600000) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch(FIRESTORE_DOC_URL, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (res.status === 429) {
      isFirestoreQuotaExhausted = true;
      lastQuotaCheckTime = now;
      return null;
    }
    if (res.status === 404 || !res.ok) return null;
    isFirestoreQuotaExhausted = false;
    return decodeFirestoreDoc(await res.json());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function writeToFirestore(data, merge = true) {
  const now = Date.now();
  if (isFirestoreQuotaExhausted && now - lastQuotaCheckTime < 3600000) return false;
  let url = FIRESTORE_DOC_URL;
  if (merge) {
    const mask = Object.keys(data)
      .filter((k) => data[k] !== undefined)
      .map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`)
      .join('&');
    if (mask) url += `?${mask}`;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(encodeFirestoreDoc(data)),
      signal: controller.signal,
    });
    if (res.status === 429) {
      isFirestoreQuotaExhausted = true;
      lastQuotaCheckTime = now;
      return false;
    }
    if (!res.ok) return false;
    isFirestoreQuotaExhausted = false;
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function loadBestState(db, { allowUpstreamRefresh = true } = {}) {
  let best = memoryCache;
  let d1Connected = false;

  if (db) {
    try {
      const d1State = await readStateFromD1(db);
      d1Connected = true;
      if (d1State && isCandidateNewer(d1State, best)) {
        best = d1State;
      }
    } catch (err) {
      console.error('[Worker D1] Read error:', err);
    }
  }

  const now = Date.now();
  const shouldCheckFirestore =
    allowUpstreamRefresh && (!best || now - lastUpstreamCheckTime > 20000);

  if (shouldCheckFirestore) {
    lastUpstreamCheckTime = now;
    const fsData = await fetchFromFirestore();
    if (fsData && isCandidateNewer(fsData, best)) {
      const isLegacyTarget =
        best?.schedule &&
        getSchedHash(best.schedule) !== LEGACY_STALE_SCHEDULE_HASH &&
        Array.isArray(fsData.schedule) &&
        getSchedHash(fsData.schedule) === LEGACY_STALE_SCHEDULE_HASH &&
        !fsData._explicitReset;
      if (!isLegacyTarget) {
        best = fsData;
        if (db) {
          try {
            await writeStateToD1(db, fsData, {
              event: 'd1_seed_from_firestore',
              origin: 'firestore-sync',
            });
            d1Connected = true;
          } catch {}
        }
      }
    }
  }

  if (best) {
    memoryCache = best;
  }
  return { state: best, d1Connected };
}

async function broadcastViaDurableObject(env, payload, eventType = 'update') {
  if (!env?.SYNC_ROOM) return false;
  try {
    const id = env.SYNC_ROOM.idFromName('global-roster-room');
    const stub = env.SYNC_ROOM.get(id);
    await stub.fetch('https://sync-room/broadcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: eventType,
        data: payload,
        version: payload?._version || 1,
        updatedAt: payload?.updatedAt || new Date().toISOString(),
      }),
    });
    return true;
  } catch {
    return false;
  }
}

// Pure Gregorian -> Jalali conversion in Tehran timezone (UTC+3:30)
function getTehranJalaliDateString(nowMs = Date.now()) {
  const tehranDate = new Date(nowMs + 3.5 * 3600 * 1000);
  const gy = tehranDate.getUTCFullYear();
  const gm = tehranDate.getUTCMonth() + 1;
  const gd = tehranDate.getUTCDate();

  const gdm = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
  const gy2 = gm > 2 ? gy + 1 : gy;
  let days =
    355666 +
    365 * gy +
    Math.floor((gy2 + 3) / 4) -
    Math.floor((gy2 + 99) / 100) +
    Math.floor((gy2 + 399) / 400) +
    gd +
    gdm[gm - 1];
  let jy = -1595 + 33 * Math.floor(days / 12053);
  days %= 12053;
  jy += 4 * Math.floor(days / 1461);
  days %= 1461;
  if (days > 365) {
    jy += Math.floor((days - 1) / 365);
    days = (days - 1) % 365;
  }
  const jm = days < 186 ? 1 + Math.floor(days / 31) : 7 + Math.floor((days - 186) / 30);
  const jd = 1 + (days < 186 ? days % 31 : (days - 186) % 30);
  return `${jy}/${String(jm).padStart(2, '0')}/${String(jd).padStart(2, '0')}`;
}

async function sendTelegramDigest(env, state) {
  const token = env?.TELEGRAM_BOT_TOKEN;
  const chatId = env?.TELEGRAM_CHAT_ID;
  if (!token || !chatId || !state || !Array.isArray(state.schedule)) return false;

  const todayJalali = getTehranJalaliDateString();
  const entry = state.schedule.find((s) => s.date === todayJalali);
  if (!entry) return false;

  const dayList = [entry.dayShiftPerson, ...(entry.extraDayPersons || [])].filter(Boolean).join('، ') || '—';
  const nightList = [entry.nightShiftPerson, ...(entry.extraNightPersons || [])].filter(Boolean).join('، ') || '—';
  const onCall = entry.onCallPerson || '—';
  const procs = (state.dailyProcesses && state.dailyProcesses[todayJalali]) || [];
  const procText =
    Array.isArray(procs) && procs.length > 0
      ? `\nپروسه‌های فعال:\n${procs.slice(0, 6).map((p) => `• ${p.title || p.category || p.name || 'پروسه'}`).join('\n')}`
      : '';

  const text = `برنامه شیفت امروز (${entry.dayName || ''} ${todayJalali})${entry.isHoliday ? ' [تعطیل]' : ''}\n` +
    `شیفت روز: ${dayList}\n` +
    `شیفت شب: ${nightList}\n` +
    `آنکال / سرپرست: ${onCall}${procText}`;

  try {
    const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Hibernatable WebSocket Durable Object Room for instant <50ms edge broadcast.
 */
export class ShiftFlowRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/broadcast') && request.method === 'POST') {
      let msgRaw = '';
      try {
        msgRaw = await request.text();
      } catch {}
      if (msgRaw) {
        for (const ws of this.ctx.getWebSockets()) {
          try {
            ws.send(msgRaw);
          } catch {}
        }
      }
      return jsonResponse({ delivered: this.ctx.getWebSockets().length });
    }

    if (request.headers.get('Upgrade') === 'websocket') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    return jsonResponse({ connectedClients: this.ctx.getWebSockets().length });
  }

  async webSocketMessage(ws, message) {
    if (message === 'ping') {
      try {
        ws.send('pong');
      } catch {}
    }
  }

  async webSocketClose(ws) {
    try {
      ws.close();
    } catch {}
  }
}

const WORKER_GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const WORKER_GEMINI_MODES = new Set([
  'auto',
  'hydrogen-high',
  'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
]);
const WORKER_GEMINI_PERSONAS = {
  operations_chief: `شما «دستیار جامع و اجرایی مدیریت ShiftFlow FMD» در کارخانه تولید واکسن تب برفکی (FMD) هستید.
شما به کل اطلاعات زنده تمام ماه‌ها، کارشناسان، پروسه‌ها، درخواست‌های جابه‌جایی و تنظیمات دسترسی خواندن و نوشتن (با تأیید مدیر) دارید:
۱) خواندن و تحلیل کامل تمام ماه‌های ثبت‌شده در جدول، عدالت توزیع روزکار/شب‌کار، ساعات وزنی، و کشف تداخل‌ها و خستگی کاری.
۲) چیدمان ماه جدید، ویرایش شیفت‌ها، و پاک‌سازی/حذف ماه یا روزهای مشخص از برنامه، همچنین مدیریت پروسه‌های تولید، لیست پرسنل، درخواست‌های جابه‌جایی و قفل/بازه انتشار با کارت تأیید مدیر.`,
  shift_analyst: `شما «تحلیل‌گر ارشد شیفت و عدالت کاری» در سامانه ShiftFlow FMD هستید.
تمرکز اصلی شما تحلیل دقیق ریاضی و عملیاتی جدول شیفت و ارائه بسته‌های پیشنهادی قابل اعمال است:
- محاسبه و مقایسه توازن شیفت‌ها بر اساس وزن‌های استاندارد کارخانه (شیفت روز = ۱۱ ساعت، شیفت شب = ۱۳ ساعت با ضریب ۱.۵ برای عدالت وزنی).
- شناسایی دقیق تداخل‌های خطرناک و ارائه راهکار جایگزین بدون ایجاد تداخل جدید.
- رعایت قانون کارخانه: کارشناسی که برای حضور صبح در یک روز خاص لازم است نباید شب قبل یا شب همان روز شیفت شب باشد و کارشناس شیفت شب ۲ روز بعد در شیفت روز قرار می‌گیرد.`,
  bioprocess_advisor: `شما «مشاور تخصصی فرآیندهای تولید و بیوراکتور (FMD)» در کارخانه واکسن تب برفکی هستید.
تمرکز اصلی شما پایش و مدیریت عملیات بیوپروسس (CIP، SIP، PHT، کشت سلول BHK-21، تلقیح سویه‌ها، این‌اکتیویشن، کلدروم و فرمولاسیون)، تطبیق آن با کارشناسان شیفت و افزودن/ویرایش/حذف پروسه‌ها یا جابه‌جایی شیفت با تأیید مدیر است.`,
};

const WORKER_INTERACTIVE_ACTION_PROTOCOL = `
دسترسی کامل خواندن و نوشتن تعاملی با سامانه (ShiftFlow Full Read/Write Actions):
شما به کل دیتابیس زنده سامانه (همه ماه‌های جدول، پرسنل، پروسه‌های تولید، درخواست‌های جابه‌جایی، قفل ماه‌ها و بازه انتشار) دسترسی خواندن دارید و می‌توانید هر نوع عملیات نوشتن/ویرایش/حذف را از طریق صدور دقیقاً یک بلوک JSON با تگ \`\`\`shiftflow-action در انتهای پاسخ خود انجام دهید. هرگز نگویید «دسترسی حذف یا تغییر ندارم» — برای هر درخواست تغییر یا حذف، توضیح فارسی شفاف بدهید و بلوک \`\`\`shiftflow-action مناسب را صادر کنید تا کارت تأیید مدیر نمایش داده شود.

۱) چیدمان یا بازچینی کامل یک ماه (\`generate_month_schedule\`):
\`\`\`shiftflow-action
{
  "type": "generate_month_schedule",
  "title": "چیدمان پیشنهادی آذر ۱۴۰۵",
  "targetYear": 1405,
  "targetMonthCode": "09",
  "notes": "خلاصه ملاحظات رعایت‌شده",
  "constraints": [
    { "personName": "نام دقیق از لیست پرسنل", "type": "present_on_days", "weekdays": ["شنبه", "یک‌شنبه"] },
    { "personName": "نام دقیق", "type": "no_night_on_days", "weekdays": ["شنبه", "سه‌شنبه"], "startDay": 1, "endDay": 15 },
    { "personName": "نام دقیق", "type": "unavailable_dates", "daysOfMonth": [5, 6] }
  ],
  "explicitDayOverrides": [
    { "day": 10, "nightShiftPerson": "نام دقیق" }
  ]
}
\`\`\`
- مقادیر مجاز \`type\` در \`constraints\`: \`present_on_days\`, \`auxiliary_role\`, \`auxiliary_day_role\`, \`auxiliary_night_on_days\`, \`auxiliary_day_on_days\`, \`no_night_on_days\`, \`no_shift_on_days\`, \`force_day_on_days\`, \`force_night_on_days\`, \`unavailable_dates\`.
- فیلدهای اختیاری \`startDay\` و \`endDay\` (عدد صحیح ۱ تا ۳۱) برای محدود کردن بازه اجرای شرط (مثلاً «دو هفته اول» => \`"startDay": 1, "endDay": 15\` یا «نیمه دوم ماه» => \`"startDay": 16, "endDay": 31\`).
- نام روزهای هفته فقط از میان: \`["شنبه", "یک‌شنبه", "دوشنبه", "سه‌شنبه", "چهارشنبه", "پنج‌شنبه", "جمعه"]\`.

۲) ویرایش، جابه‌جایی یا اصلاح شیفت‌های روزهای مشخص در هر ماه (\`apply_shift_changes\`):
\`\`\`shiftflow-action
{
  "type": "apply_shift_changes",
  "title": "رفع تداخل و بهبود توازن شیفت",
  "rationale": "توضیح کوتاه درباره اثر تغییرات روی تداخل و عدالت",
  "operations": [
    { "kind": "swap", "fromDate": "1405/08/10", "fromShiftType": "Night", "toDate": "1405/08/14", "toShiftType": "Night" },
    { "kind": "assign", "date": "1405/08/18", "shiftType": "Day", "person": "نام دقیق کارشناس" }
  ]
}
\`\`\`
- مقادیر مجاز \`kind\`: \`swap\`, \`assign\` (\`Day\`|\`Night\`|\`OnCall\`), \`add_extra\`, \`remove_extra\`, \`toggle_holiday\`.

۳) حذف کامل برنامه یک ماه، چند ماه یا روزهای مشخص (\`delete_schedule_data\`):
هر زمان مدیر خواست برنامه یک ماه (مثل «برنامه دی ماه رو پاک کن») یا چند ماه یا چند تاریخ مشخص حذف شود، این بلوک را بفرستید:
\`\`\`shiftflow-action
{
  "type": "delete_schedule_data",
  "title": "حذف کامل برنامه دی ۱۴۰۵",
  "reason": "درخواست مدیر برای پاک‌سازی برنامه دی ۱۴۰۵",
  "targetMonths": [{ "year": 1405, "monthCode": "10" }],
  "targetDates": []
}
\`\`\`
- کد ماه‌های فارسی: فروردین="01"، اردیبهشت="02"، خرداد="03"، تیر="04"، مرداد="05"، شهریور="06"، مهر="07"، آبان="08"، آذر="09"، دی="10"، بهمن="11"، اسفند="12".
- اگر فقط روزهای خاصی حذف می‌شوند، \`targetMonths\` را خالی بگذارید و تاریخ‌های \`YYYY/MM/DD\` را در \`targetDates\` بگذارید.

۴) افزودن، ویرایش یا حذف پروسه‌های تولید روزانه (\`manage_processes\`):
\`\`\`shiftflow-action
{
  "type": "manage_processes",
  "title": "مدیریت پروسه‌های تولیدی",
  "rationale": "توضیح کوتاه",
  "operations": [
    { "kind": "add", "date": "1405/06/15", "title": "کشت سلول BHK-21", "category": "CellCulture", "vessel": "300L", "strain": "O2016/1", "phase": "تلقیح", "status": "planned", "assignedStaff": ["دهقان"], "details": "توضیح اختیاری" },
    { "kind": "update", "date": "1405/06/10", "titleMatch": "کشت سلول", "status": "completed" },
    { "kind": "delete", "date": "1405/06/12", "titleMatch": "CIP" },
    { "kind": "clear_date", "date": "1405/06/20" }
  ]
}
\`\`\`

۵) مدیریت پرسنل، تایید/رد درخواست جابه‌جایی، قفل ماه‌ها و بازه انتشار (\`manage_workspace\`):
\`\`\`shiftflow-action
{
  "type": "manage_workspace",
  "title": "اعمال تغییرات مدیریتی سامانه",
  "rationale": "توضیح کوتاه",
  "operations": [
    { "kind": "add_personnel", "name": "نام کامل", "roles": ["Shift"] },
    { "kind": "toggle_personnel_active", "name": "نام دقیق", "isActive": false },
    { "kind": "approve_swap", "requestId": "شناسه درخواست" },
    { "kind": "unlock_month", "year": 1405, "monthCode": "09" },
    { "kind": "set_published_range", "fromDate": "1405/06/01", "toDate": "1405/09/30" }
  ]
}
\`\`\`
- مقادیر مجاز \`kind\` در \`manage_workspace\`: \`add_personnel\`, \`toggle_personnel_active\`, \`set_personnel_roles\`, \`remove_personnel\`, \`approve_swap\`, \`reject_swap\`, \`unlock_month\`, \`lock_month\`, \`set_published_range\`, \`clear_published_range\`.

۶) قوانین احتیاطی و بهینه‌سازی چیدمان:
- تاریخ‌ها در JSON حتماً با ارقام انگلیسی \`YYYY/MM/DD\` و نام افراد دقیقاً مطابق فهرست پرسنل باشد.
- از ایجاد شیفت شب یک‌شب‌درمیان (مثلاً شب‌های ۵ و ۷)، دو شب پیاپی، یا ۳ روز کاری متوالی بدون استراحت اکیداً پرهیز شود و شیفت‌های تعطیل رسمی، پنج‌شنبه‌ها و جمعه‌ها به صورت عادلانه بین پرسنل تقسیم شوند.
- **سطح مهارت و صلاحیت شیفت**: اگر فردی در فهرست پرسنل دارای سطح مهارت «تکنسین تولید» یا «کارشناس جدیدالورود (آموزش)» باشد، نباید در روزهای دارای عملیات تخصصی (کشت سلول، تلقیح ویروس، غیرفعال‌سازی، داون‌استریم یا روزهای نیازمند کارشناس تخصصی) بدون حضور یک کارشناس متخصص (به عنوان شیفت اصلی یا کمکی متخصص) به‌تنهایی در شیفت روز یا شب قرار بگیرد.
- در پرسش‌های صرفاً خواندنی/اطلاعی بلوک \`shiftflow-action\` صادر نکنید.
- هرگز ادعا نکنید تغییر بدون تایید مدیر ذخیره شده است؛ یادآوری کنید کارت تایید مدیر در زیر پیام آماده اجراست.`;

function resolveWorkerGeminiModel(requestedMode, latestUserText, turnCount) {
  const mode = typeof requestedMode === 'string' && WORKER_GEMINI_MODES.has(requestedMode) ? requestedMode : 'auto';
  if (mode === 'gemini-3.1-flash-lite') {
    return { model: 'gemini-3.1-flash-lite', tierLabel: 'Gemini 3.1 Flash-Lite (سریع)' };
  }
  if (mode === 'gemini-4-hydrogen') {
    return { model: 'gemini-4-hydrogen', thinkingLevel: 'MEDIUM', tierLabel: 'Gemini 4 Hydrogen (عمومی)' };
  }
  if (mode === 'hydrogen-high') {
    return { model: 'gemini-4-hydrogen', thinkingLevel: 'HIGH', tierLabel: 'Gemini 4 Hydrogen (استدلال عمیق)' };
  }
  const normalized = (latestUserText || '').trim();
  const deepKeywords = /(تحلیل|عدالت|بهینه‌?سازی|بهینه|تداخل|خستگی|مقایسه|برنامه‌?ریزی|پیشنهاد جایگزین|سناریو|گلوگاه|ریسک|علت|چیدمان|آمار کامل|گزارش جامع|بازبینی|طراحی|استراتژی|بچین|چیدن|ماه بعد|ماه جدید|تغییر بده|جابجا|جا به جا|اصلاح کن|رفع تداخل|تعادل|اعمال کن|مرخصی|کمکی|پاک کن|حذف کن|پاک|حذف|اضافه کن|ویرایش|به‌?روزرسانی|پروسه|پرسنل|قفل|باز کن|انتشار|تایید کن|رد کن)/;
  const quickKeywords = /^(سلام|خوبی|ممنون|مرسی|خلاصه|کی شیفته|امروز کی|فردا کی|تعداد|لیست کوتاه|بله|خیر)/;
  if (normalized.length <= 45 && quickKeywords.test(normalized) && !deepKeywords.test(normalized)) {
    return { model: 'gemini-3.1-flash-lite', tierLabel: 'خودکار ← Flash-Lite (سریع)' };
  }
  if (deepKeywords.test(normalized) || normalized.length >= 160 || turnCount >= 8) {
    return { model: 'gemini-4-hydrogen', thinkingLevel: 'HIGH', tierLabel: 'خودکار ← Hydrogen (استدلال عمیق)' };
  }
  return { model: 'gemini-4-hydrogen', thinkingLevel: 'MEDIUM', tierLabel: 'خودکار ← Hydrogen (عمومی)' };
}

function buildWorkerGeminiSystemInstruction(roleId, liveContext) {
  const baseRole = WORKER_GEMINI_PERSONAS[roleId] || WORKER_GEMINI_PERSONAS.operations_chief;
  const styleRules = `
قوانین پاسخ‌دهی:
- همیشه به زبان فارسی رسمی، شفاف، منظم و کاربردی پاسخ دهید.
- فقط به داده‌های واقعی ارائه‌شده در بخش «وضعیت زنده کارخانه» استناد کنید و داده ساختگی تولید نکنید.
- برای گزارش‌های مقایسه‌ای یا پیشنهادها از فهرست یا جدول فشرده استفاده کنید.`;

  if (!liveContext) {
    return `${baseRole}\n${styleRules}\n\nتوجه: اتصال به داده‌های زنده جدول در این پیام خاموش است و نباید بلوک shiftflow-action صادر شود.`;
  }
  const sections = [];
  sections.push(`ماه جاری تقویم: ${liveContext.currentMonthName || ''} ${liveContext.currentYear || ''}${liveContext.todayJalali ? ` | امروز: ${liveContext.todayJalali}` : ''}`);
  if (liveContext.existingMonthsSummary) {
    sections.push(`ماه‌های موجود در جدول: ${liveContext.existingMonthsSummary}`);
  }
  if (liveContext.settingsSummary) {
    sections.push(`تنظیمات دسترسی و انتشار: ${liveContext.settingsSummary}`);
  }
  if (liveContext.recommendedNextMonth && liveContext.recommendedNextMonth.monthName && liveContext.recommendedNextMonth.year) {
    const nxt = liveContext.recommendedNextMonth;
    const holidaysText = Array.isArray(nxt.officialHolidays) && nxt.officialHolidays.length ? ` | تعطیلات رسمی ثبت‌شده: ${nxt.officialHolidays.join('، ')}` : '';
    sections.push(`ماه پیشنهادی بعدی برای چیدمان ماه جدید: ${nxt.monthName} ${nxt.year} (کد ${nxt.monthCode}، ${nxt.daysInMonth || 30} روز، آغاز با ${nxt.firstDayWeekday || ''}${holidaysText})`);
  }
  if (Array.isArray(liveContext.shiftWorkers) && liveContext.shiftWorkers.length) {
    sections.push(`کارشناسان فعال شیفت (${liveContext.shiftWorkers.length} نفر): ${liveContext.shiftWorkers.join('، ')}`);
  }
  if (Array.isArray(liveContext.supervisors) && liveContext.supervisors.length) {
    sections.push(`سرپرستان آنکال (${liveContext.supervisors.length} نفر): ${liveContext.supervisors.join('، ')}`);
  }
  if (liveContext.personnelDirectorySummary) sections.push(`فهرست کامل پرسنل (فعال و غیرفعال):\n${liveContext.personnelDirectorySummary}`);
  if (liveContext.fairnessOverview) sections.push(`شاخص کلی عدالت ماه جاری: ${liveContext.fairnessOverview}`);
  if (liveContext.workerStatsSummary) sections.push(`آمار عدالت و ساعات شیفت ماه جاری:\n${liveContext.workerStatsSummary}`);
  if (liveContext.conflictsSummary) sections.push(`هشدارهای تداخل و خستگی شیفت ماه جاری:\n${liveContext.conflictsSummary}`);
  if (liveContext.allConflictsSummary) sections.push(`تمام تداخل‌ها و هشدارهای خستگی کل جدول (همه ماه‌ها):\n${liveContext.allConflictsSummary}`);
  if (liveContext.swapRequestsSummary) sections.push(`درخواست‌های جابه‌جایی شیفت:\n${liveContext.swapRequestsSummary}`);
  if (liveContext.processesSummary) sections.push(`پروسه‌های تولید ماه جاری:\n${liveContext.processesSummary}`);
  if (liveContext.allProcessesSummary) sections.push(`پروسه‌های تولید ثبت‌شده در کل ماه‌ها:\n${liveContext.allProcessesSummary}`);
  if (liveContext.tailBoundarySummary) sections.push(`آخرین روزهای مرزی ماه قبل:\n${liveContext.tailBoundarySummary}`);
  if (liveContext.scheduleSummary) sections.push(`جدول شیفت ماه جاری (${liveContext.currentMonthName || ''} ${liveContext.currentYear || ''}):\n${liveContext.scheduleSummary}`);
  if (liveContext.allMonthsScheduleSummary) sections.push(`برنامه شیفت سایر ماه‌های ثبت‌شده در سامانه:\n${liveContext.allMonthsScheduleSummary}`);

  return `${baseRole}\n${styleRules}\n${WORKER_INTERACTIVE_ACTION_PROTOCOL}\n\n=== وضعیت زنده کارخانه (ShiftFlow Live Snapshot) ===\n${sections.join('\n\n')}`;
}

function normalizeWorkerChatContents(messages) {
  const cleaned = [];
  for (const raw of messages) {
    const text = (typeof raw?.content === 'string' ? raw.content : raw?.text || '').trim();
    if (!text) continue;
    const role = raw.role === 'model' || raw.role === 'assistant' ? 'model' : 'user';
    if (cleaned.length > 0 && cleaned[cleaned.length - 1].role === role) {
      cleaned[cleaned.length - 1].text += `\n\n${text}`;
    } else {
      cleaned.push({ role, text });
    }
  }
  while (cleaned.length > 0 && cleaned[0].role !== 'user') cleaned.shift();
  const bounded = cleaned.slice(-25);
  while (bounded.length > 0 && bounded[0].role !== 'user') bounded.shift();
  if (bounded.length === 0 || bounded[bounded.length - 1].role !== 'user') {
    return { contents: [], latestMessage: '' };
  }
  return {
    contents: bounded.map((t) => ({ role: t.role, parts: [{ text: t.text }] })),
    latestMessage: bounded[bounded.length - 1].text,
  };
}

function buildWorkerGeminiExecutionCandidates(requestedMode, primary, latestUserText) {
  const mode = typeof requestedMode === 'string' && WORKER_GEMINI_MODES.has(requestedMode) ? requestedMode : 'auto';
  if (mode === 'hydrogen-high') {
    return [
      primary,
      { model: 'gemini-4-hydrogen', thinkingLevel: 'MEDIUM', tierLabel: 'Gemini 4 Hydrogen (عمق متعادل — قفل روی Hydrogen)' },
      { model: 'gemini-4-hydrogen', thinkingLevel: 'LOW', tierLabel: 'Gemini 4 Hydrogen (تلاش مجدد — قفل روی Hydrogen)' },
    ];
  }
  if (mode === 'gemini-4-hydrogen') {
    return [
      primary,
      { model: 'gemini-4-hydrogen', thinkingLevel: 'LOW', tierLabel: 'Gemini 4 Hydrogen (تلاش مجدد — قفل روی Hydrogen)' },
    ];
  }
  if (mode === 'gemini-3.1-flash-lite') {
    return [primary];
  }
  if (primary.model === 'gemini-4-hydrogen') {
    const candidates = [primary];
    if (primary.thinkingLevel === 'HIGH') {
      candidates.push({ model: 'gemini-4-hydrogen', thinkingLevel: 'MEDIUM', tierLabel: 'خودکار ← Hydrogen (عمق متعادل)' });
    }
    const isMutation = /(بچین|چیدمان|چیدن|ماه جدید|ماه بعد|تغییر بده|جابجا|جا به جا|اصلاح کن|رفع تداخل|تعادل|پاک کن|حذف کن|اضافه کن|ویرایش|برنامه.*تقسیم|شیفت.*تقسیم|برنامه ماه)/.test((latestUserText || '').trim());
    if (!isMutation) {
      candidates.push({ model: 'gemini-3.1-flash-lite', tierLabel: 'خودکار ← Flash-Lite (پشتیبان سریع)' });
    }
    return candidates;
  }
  return [primary];
}

function formatWorkerGeminiError(status, rawText, isHydrogenLocked = false) {
  const msg = String(rawText || '');
  if (
    status === 401 ||
    status === 403 ||
    msg.includes('UNAUTHENTICATED') ||
    msg.includes('PERMISSION_DENIED') ||
    msg.includes('API_KEY_INVALID') ||
    msg.includes('ACCESS_TOKEN_TYPE_UNSUPPORTED') ||
    msg.toLowerCase().includes('api key not valid')
  ) {
    return { status: status === 401 ? 401 : 403, code: 'API_KEY_ERROR', message: 'کلید Gemini API در Worker نامعتبر است یا دسترسی لازم را ندارد.' };
  }
  if (status === 429 || msg.includes('RESOURCE_EXHAUSTED') || msg.toLowerCase().includes('quota')) {
    return {
      status: 429,
      code: 'RATE_LIMIT',
      message: isHydrogenLocked
        ? 'سهمیه یا محدودیت نرخ درخواست مدل Hydrogen موقتاً تکمیل شده است. برای حفظ دقت برنامه، تغییر خودکار به Flash-Lite غیرفعال است؛ کمی بعد دوباره تلاش کنید.'
        : 'سهمیه یا محدودیت نرخ درخواست Gemini موقتاً تکمیل شده است. کمی بعد دوباره تلاش کنید یا مدل سریع را انتخاب نمایید.',
    };
  }
  if (status === 503 || msg.includes('UNAVAILABLE') || msg.toLowerCase().includes('high demand') || msg.toLowerCase().includes('overloaded')) {
    return {
      status: 503,
      code: 'MODEL_OVERLOADED',
      message: isHydrogenLocked
        ? 'مدل Gemini 4 Hydrogen در این لحظه با ترافیک بالا یا تاخیر پاسخ‌دهی مواجه است. برای حفظ کیفیت، درخواست روی Flash-Lite ارسال نشد؛ چند ثانیه دیگر «تلاش مجدد» را بزنید.'
        : 'این مدل Gemini در این لحظه شلوغ است. چند ثانیه دیگر «تلاش مجدد» را بزنید یا مدل «سریع — Flash-Lite» را انتخاب کنید.',
    };
  }
  if (status === 404 || msg.includes('NOT_FOUND')) {
    return { status: 404, code: 'MODEL_NOT_FOUND', message: 'مدل درخواستی Gemini در دسترس نبود.' };
  }
  return { status: status >= 400 && status < 600 ? status : 502, code: 'GEMINI_UPSTREAM_ERROR', message: `خطا در ارتباط با سرویس Gemini (کد ${status || 502}).` };
}

function extractWorkerCandidateText(payload) {
  const parts = payload?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  let out = '';
  for (const part of parts) {
    if (part && !part.thought && typeof part.text === 'string') out += part.text;
  }
  return out;
}

async function handleWorkerGeminiChat(request, env, url) {
  const isHealth = url.pathname.endsWith('/health') || url.searchParams.get('action') === 'health';
  if (request.method === 'GET' && isHealth) {
    return jsonResponse({
      status: 'ok',
      chatEnabled: true,
      hasApiKey: Boolean(env?.GEMINI_API_KEY && String(env.GEMINI_API_KEY).trim()),
      platform: 'cloudflare-worker',
      serverTime: new Date().toISOString(),
    });
  }

  if (request.method !== 'POST') {
    return jsonResponse({ code: 'METHOD_NOT_ALLOWED', message: 'فقط درخواست POST پشتیبانی می‌شود.' }, 405);
  }

  const apiKey = env?.GEMINI_API_KEY ? String(env.GEMINI_API_KEY).trim() : '';
  if (!apiKey) {
    return jsonResponse(
      {
        status: 503,
        code: 'MISSING_API_KEY',
        message: 'متغیر GEMINI_API_KEY در تنظیمات Cloudflare Worker (Settings → Variables and Secrets) ثبت نشده است.',
      },
      503
    );
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ code: 'INVALID_JSON', message: 'ساختار پیام ارسالی نامعتبر است.' }, 400);
  }

  const { messages, modelMode, roleId, liveContext } = body || {};
  if (!Array.isArray(messages) || messages.length === 0) {
    return jsonResponse({ code: 'INVALID_REQUEST', message: 'تاریخچه گفتگو ارسال نشده است.' }, 400);
  }
  const { contents, latestMessage } = normalizeWorkerChatContents(messages);
  if (!latestMessage) {
    return jsonResponse({ code: 'EMPTY_MESSAGE', message: 'لطفاً پیام خود را وارد نمایید.' }, 400);
  }

  const isHydrogenLocked = modelMode === 'hydrogen-high' || modelMode === 'gemini-4-hydrogen';
  const primary = resolveWorkerGeminiModel(modelMode, latestMessage, contents.length);
  const systemInstruction = buildWorkerGeminiSystemInstruction(roleId, liveContext);
  const candidates = buildWorkerGeminiExecutionCandidates(modelMode, primary, latestMessage);

  const buildPayload = (cand) => {
    const reqPayload = { systemInstruction: { parts: [{ text: systemInstruction }] }, contents };
    if (cand.thinkingLevel) reqPayload.generationConfig = { thinkingConfig: { thinkingLevel: cand.thinkingLevel } };
    return JSON.stringify(reqPayload);
  };

  if (!url.pathname.endsWith('/stream')) {
    let lastErr = null;
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i];
      const timeoutMs = cand.thinkingLevel === 'HIGH' ? 28000 : 22000;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(`${WORKER_GEMINI_API_BASE}/${cand.model}:generateContent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey, 'User-Agent': 'aistudio-build' },
          body: buildPayload(cand),
          signal: ctrl.signal,
        });
        clearTimeout(timer);
        const rawText = await res.text();
        if (!res.ok) {
          lastErr = formatWorkerGeminiError(res.status, rawText, isHydrogenLocked);
          if (lastErr.status >= 500 || lastErr.code === 'MODEL_OVERLOADED') {
            if (i + 1 < candidates.length) await new Promise((r) => setTimeout(r, 450));
            continue;
          }
          return jsonResponse(lastErr, lastErr.status);
        }
        const reply = extractWorkerCandidateText(JSON.parse(rawText)).trim();
        if (!reply) {
          lastErr = { status: 502, code: 'EMPTY_RESPONSE', message: 'پاسخی از مدل Gemini دریافت نشد.' };
          continue;
        }
        return jsonResponse({ reply, modelUsed: cand.model, tierLabel: cand.tierLabel, timestamp: new Date().toISOString() });
      } catch (err) {
        clearTimeout(timer);
        const isAbort = err?.name === 'AbortError';
        lastErr = formatWorkerGeminiError(isAbort ? 503 : 502, isAbort ? 'UNAVAILABLE timeout' : (err?.message || String(err)), isHydrogenLocked);
      }
    }
    return jsonResponse(lastErr || { code: 'GEMINI_UPSTREAM_ERROR', message: 'خطا در ارتباط با Gemini.' }, lastErr?.status || 502);
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const sendEvent = (event, data) => {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };
      let streamedAnyChunk = false;
      let lastErr = null;

      const parseSseBlock = (block, onText) => {
        const dataLines = block
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim());
        if (!dataLines.length) return;
        const rawJson = dataLines.join('\n');
        if (!rawJson || rawJson === '[DONE]') return;
        try {
          const chunkText = extractWorkerCandidateText(JSON.parse(rawJson));
          if (chunkText) onText(chunkText);
        } catch {}
      };

      for (let i = 0; i < candidates.length; i++) {
        const cand = candidates[i];
        const timeoutMs = cand.thinkingLevel === 'HIGH' ? 35000 : 25000;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
          const upstream = await fetch(`${WORKER_GEMINI_API_BASE}/${cand.model}:streamGenerateContent?alt=sse`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey, 'User-Agent': 'aistudio-build' },
            body: buildPayload(cand),
            signal: ctrl.signal,
          });
          if (!upstream.ok || !upstream.body) {
            clearTimeout(timer);
            const errText = await upstream.text().catch(() => '');
            lastErr = formatWorkerGeminiError(upstream.status, errText, isHydrogenLocked);
            if (!streamedAnyChunk && (lastErr.status >= 500 || lastErr.code === 'MODEL_OVERLOADED')) {
              if (i + 1 < candidates.length) await new Promise((r) => setTimeout(r, 450));
              continue;
            }
            sendEvent('error', lastErr);
            controller.close();
            return;
          }
          sendEvent('meta', { model: cand.model, tierLabel: cand.tierLabel, roleId: roleId || 'operations_chief', timestamp: new Date().toISOString() });
          const reader = upstream.body.getReader();
          const decoder = new TextDecoder('utf-8');
          let buf = '';
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            clearTimeout(timer);
            buf += decoder.decode(value, { stream: true });
            buf = buf.replace(/\r\n/g, '\n');
            const blocks = buf.split('\n\n');
            buf = blocks.pop() || '';
            for (const block of blocks) {
              parseSseBlock(block, (chunkText) => {
                streamedAnyChunk = true;
                sendEvent('chunk', { text: chunkText });
              });
            }
          }
          clearTimeout(timer);
          buf += decoder.decode();
          buf = buf.replace(/\r\n/g, '\n').trim();
          if (buf) {
            for (const block of buf.split('\n\n')) {
              parseSseBlock(block, (chunkText) => {
                streamedAnyChunk = true;
                sendEvent('chunk', { text: chunkText });
              });
            }
          }
          if (streamedAnyChunk) {
            sendEvent('done', { model: cand.model, tierLabel: cand.tierLabel, timestamp: new Date().toISOString() });
            controller.close();
            return;
          }
          lastErr = { status: 502, code: 'EMPTY_RESPONSE', message: 'مدل Gemini پاسخ متنی برنگرداند.' };
        } catch (err) {
          clearTimeout(timer);
          const isAbort = err?.name === 'AbortError';
          lastErr = formatWorkerGeminiError(isAbort ? 503 : 502, isAbort ? 'UNAVAILABLE timeout' : (err?.message || String(err)), isHydrogenLocked);
          if (streamedAnyChunk) {
            sendEvent('error', lastErr);
            controller.close();
            return;
          }
        }
      }
      sendEvent('error', lastErr || { status: 502, code: 'GEMINI_UPSTREAM_ERROR', message: 'خطا در ارتباط با Gemini.' });
      controller.close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const db = resolveD1Binding(env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // Gemini AI Chatbot routes (/api/chat, /api/chat/stream, /api/chat/health)
    if (url.pathname === '/api/chat' || url.pathname.startsWith('/api/chat/')) {
      return handleWorkerGeminiChat(request, env, url);
    }

    // Real-time WebSocket upgrade if Durable Object SYNC_ROOM is bound
    if (url.pathname.includes('/ws') && request.headers.get('Upgrade') === 'websocket') {
      if (!env?.SYNC_ROOM) {
        return jsonResponse({ error: 'SYNC_ROOM Durable Object binding is not enabled' }, 501);
      }
      const id = env.SYNC_ROOM.idFromName('global-roster-room');
      return env.SYNC_ROOM.get(id).fetch(request);
    }

    const action = url.searchParams.get('action');
    const isHealth =
      url.pathname === '/' || url.pathname.includes('/health') || action === 'health';
    const isAudit = url.pathname.includes('/audit') || action === 'audit';
    const isSnapshots = url.pathname.includes('/snapshots') || action === 'snapshots' || action === 'create-snapshot';
    const isRestore = url.pathname.includes('/restore') || action === 'restore';
    const isReset = url.pathname.includes('/reset') || action === 'reset';
    const isStream =
      url.pathname.includes('/stream') || request.headers.get('accept') === 'text/event-stream';

    if (isHealth && request.method === 'GET') {
      let d1Connected = false;
      let d1State = null;
      let snapshotsCount = 0;
      if (db) {
        try {
          d1State = await readStateFromD1(db);
          snapshotsCount = await countSnapshotsInD1(db);
          d1Connected = true;
        } catch {}
      }
      const active = d1State || memoryCache;
      return jsonResponse({
        status: 'ok',
        platform: 'cloudflare-worker',
        storageEngine: db ? 'cloudflare-d1' : 'isolate-memory',
        d1Bound: Boolean(db),
        d1Connected,
        websocketAvailable: Boolean(env?.SYNC_ROOM),
        writeProtected: Boolean(env?.SYNC_WRITE_SECRET),
        snapshotsCount,
        firestoreQuotaExhausted: isFirestoreQuotaExhausted,
        cachedItems: active && Array.isArray(active.schedule) ? active.schedule.length : 0,
        version: active?._version || 0,
        revision: active?._revision || 0,
        updatedAt: active?.updatedAt || null,
        serverTime: new Date().toISOString(),
      });
    }

    if (isAudit && request.method === 'GET') {
      const limit = url.searchParams.get('limit') || '50';
      const logs = db ? await readAuditFromD1(db, limit) : [];
      return jsonResponse({
        storageEngine: db ? 'cloudflare-d1' : 'isolate-memory',
        d1Bound: Boolean(db),
        count: logs.length,
        audit: logs,
      });
    }

    if (isSnapshots && request.method === 'GET') {
      const limit = url.searchParams.get('limit') || '25';
      const snapshots = db ? await listSnapshotsFromD1(db, limit) : [];
      return jsonResponse({
        storageEngine: db ? 'cloudflare-d1' : 'isolate-memory',
        d1Bound: Boolean(db),
        count: snapshots.length,
        snapshots,
      });
    }

    if (isStream && request.method === 'GET') {
      const { state } = await loadBestState(db, { allowUpstreamRefresh: true });
      return new Response(
        `data: ${JSON.stringify({ type: 'init', data: state || null, version: state?._version || 1 })}\n\n`,
        {
          status: 200,
          headers: {
            ...CORS_HEADERS,
            'Content-Type': 'text/event-stream',
            Connection: 'keep-alive',
          },
        }
      );
    }

    if (request.method === 'GET') {
      const clientSince = url.searchParams.get('since');
      const forceRefresh = url.searchParams.get('refresh') === '1';
      const { state, d1Connected } = await loadBestState(db, {
        allowUpstreamRefresh: forceRefresh || !memoryCache,
      });

      if (state) {
        const updatedAt = state.updatedAt || '';
        const ver = typeof state._version === 'number' ? state._version : 1;
        if (clientSince && updatedAt && updatedAt === clientSince) {
          return jsonResponse({
            exists: true,
            modified: false,
            version: ver,
            updatedAt,
            storageEngine: db ? 'cloudflare-d1' : 'isolate-memory',
            d1Connected,
          });
        }
        return jsonResponse({
          exists: true,
          modified: true,
          version: ver,
          updatedAt,
          storageEngine: db ? 'cloudflare-d1' : 'isolate-memory',
          d1Connected,
          data: state,
        });
      }

      return jsonResponse({
        exists: false,
        storageEngine: db ? 'cloudflare-d1' : 'isolate-memory',
        d1Connected,
        data: null,
      });
    }

    if (request.method === 'POST') {
      if (!isAuthorizedWrite(request, env)) {
        return jsonResponse({ success: false, error: 'Unauthorized write token' }, 401);
      }

      let body = {};
      try {
        body = await request.json();
      } catch {}

      // Manual Snapshot Creation
      if (isSnapshots) {
        if (!db) {
          return jsonResponse({ success: false, error: 'Cloudflare D1 binding required for snapshots' }, 501);
        }
        const { state } = await loadBestState(db, { allowUpstreamRefresh: false });
        if (!state) {
          return jsonResponse({ success: false, error: 'No active roster state available to snapshot' }, 404);
        }
        const label = typeof body?.label === 'string' ? body.label.trim().slice(0, 80) : '';
        const snapshot = await createSnapshotInD1(db, state, {
          type: 'manual',
          label: label || 'اسنپ‌شات دستی',
        });
        return jsonResponse({ success: true, snapshot }, 200);
      }

      // Restore from Saved D1 Snapshot
      if (isRestore) {
        if (!db) {
          return jsonResponse({ success: false, error: 'Cloudflare D1 binding required for restore' }, 501);
        }
        const snapshotId = body?.snapshotId || url.searchParams.get('id');
        if (!snapshotId) {
          return jsonResponse({ success: false, error: 'snapshotId is required' }, 400);
        }
        const found = await getSnapshotPayloadFromD1(db, snapshotId);
        if (!found) {
          return jsonResponse({ success: false, error: 'Snapshot not found' }, 404);
        }

        const { state: currentState } = await loadBestState(db, { allowUpstreamRefresh: false });
        if (currentState) {
          await createSnapshotInD1(db, currentState, {
            type: 'pre_restore',
            label: `پشتیبان ایمنی پیش از بازگشت به #${found.meta.id}`,
            skipIfIdentical: true,
          });
        }

        const clientId = (body && body.clientId) || 'snapshot_restore';
        const now = nextMonotonicTimestamp(currentState?.updatedAt, found.payload?.updatedAt);
        const nextVersion =
          Math.max(
            typeof currentState?._version === 'number' ? currentState._version : 0,
            typeof found.payload?._version === 'number' ? found.payload._version : 0
          ) + 1;
        const nextRevision =
          Math.max(
            typeof currentState?._revision === 'number' ? currentState._revision : 0,
            typeof found.payload?._revision === 'number' ? found.payload._revision : 0
          ) + 1;

        const restoredPayload = {
          ...found.payload,
          updatedAt: now,
          _version: nextVersion,
          _revision: nextRevision,
          _originClientId: clientId,
          _explicitReset: true,
        };

        memoryCache = restoredPayload;
        const d1Persisted = await writeStateToD1(db, restoredPayload, {
          event: 'restore',
          clientId,
          origin: 'cloudflare-worker',
          details: { snapshotId: found.meta.id, snapshotLabel: found.meta.label },
        });

        const mirrorOp = Promise.all([
          writeToFirestore(restoredPayload, false),
          broadcastViaDurableObject(env, restoredPayload, 'restore'),
        ]);
        if (ctx && typeof ctx.waitUntil === 'function') {
          ctx.waitUntil(mirrorOp);
        } else {
          await mirrorOp;
        }

        return jsonResponse({
          success: true,
          d1Persisted,
          restoredSnapshotId: found.meta.id,
          version: nextVersion,
          revision: nextRevision,
          updatedAt: now,
          data: restoredPayload,
        });
      }

      const incoming = (body && body.data) || body || {};
      const clientId = (body && body.clientId) || incoming?._originClientId || 'client';

      const loaded = await loadBestState(db, { allowUpstreamRefresh: false });
      const prevState = loaded.state;
      const baseState = isReset ? null : prevState;

      // Save safety snapshot automatically before any explicit reset overwrites D1
      if (isReset && db && prevState) {
        try {
          await createSnapshotInD1(db, prevState, {
            type: 'pre_reset',
            label: 'بکاپ ایمنی پیش از ریست',
            skipIfIdentical: true,
          });
        } catch {}
      }

      if (
        !isReset &&
        !(body && body.forceOverwrite) &&
        !incoming?._explicitReset &&
        baseState?.schedule &&
        getSchedHash(baseState.schedule) !== LEGACY_STALE_SCHEDULE_HASH &&
        Array.isArray(incoming?.schedule) &&
        getSchedHash(incoming.schedule) === LEGACY_STALE_SCHEDULE_HASH
      ) {
        return jsonResponse(
          {
            success: false,
            error: 'stale_conflict',
            updatedAt: baseState.updatedAt,
            data: baseState,
          },
          409
        );
      }

      const now = nextMonotonicTimestamp(prevState?.updatedAt, incoming?.updatedAt);
      const nextVersion =
        Math.max(
          typeof prevState?._version === 'number' ? prevState._version : 0,
          typeof incoming?._version === 'number' ? incoming._version : 0
        ) + 1;
      const nextRevision =
        Math.max(
          typeof prevState?._revision === 'number' ? prevState._revision : 0,
          typeof incoming?._revision === 'number' ? incoming._revision : 0
        ) + 1;

      const patch = {
        ...incoming,
        updatedAt: now,
        _version: nextVersion,
        _revision: nextRevision,
        ...(clientId ? { _originClientId: clientId } : {}),
        ...(isReset ? { _explicitReset: true } : {}),
      };
      const payload = {
        ...(isReset ? {} : baseState || {}),
        ...patch,
      };

      if (isReset || Array.isArray(payload.schedule)) {
        memoryCache = payload;
      }

      let d1Persisted = false;
      if (db) {
        try {
          d1Persisted = await writeStateToD1(db, payload, {
            event: isReset ? 'reset' : 'post',
            clientId,
            origin: 'cloudflare-worker',
            details: { forceOverwrite: Boolean(body?.forceOverwrite) },
          });
        } catch (err) {
          console.error('[Worker D1] Write failed:', err);
        }
      }

      const backgroundOps = Promise.all([
        writeToFirestore(isReset ? payload : patch, !isReset),
        broadcastViaDurableObject(env, payload, isReset ? 'reset' : 'update'),
      ]);

      let firestorePersisted = false;
      if (d1Persisted && ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(backgroundOps);
      } else {
        const [fsRes] = await backgroundOps;
        firestorePersisted = fsRes;
      }

      if (db && !d1Persisted && !firestorePersisted) {
        return jsonResponse(
          {
            success: false,
            error: 'Failed to persist roster state to Cloudflare D1 and Firestore',
          },
          502
        );
      }

      return jsonResponse({
        success: true,
        storageEngine: db ? 'cloudflare-d1' : 'isolate-memory',
        d1Persisted,
        firestorePersisted,
        version: nextVersion,
        revision: nextRevision,
        updatedAt: now,
        data: payload,
      });
    }

    return jsonResponse({ error: 'Method not allowed' }, 405);
  },

  async scheduled(event, env, ctx) {
    const db = resolveD1Binding(env);
    if (!db) return;

    const task = (async () => {
      try {
        const { state } = await loadBestState(db, { allowUpstreamRefresh: true });
        if (!state) return;

        const jalaliToday = getTehranJalaliDateString();
        await createSnapshotInD1(db, state, {
          type: 'cron',
          label: `بکاپ خودکار (${jalaliToday})`,
          skipIfIdentical: true,
        });

        // Morning Cron (03:30 UTC = 07:00 Tehran) -> optional Telegram shift digest
        if (event?.cron === '30 3 * * *') {
          await sendTelegramDigest(env, state);
        }
      } catch (err) {
        console.error('[Worker Cron] Scheduled task error:', err);
      }
    })();

    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  },
};
