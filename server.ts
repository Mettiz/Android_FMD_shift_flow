import express from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { FALLBACK_ROSTER_STATE } from './utils/fallbackRoster.ts';
import {
  buildShiftFlowSystemInstruction,
  createGeminiClient,
  formatGeminiError,
  isValidGeminiApiKeyFormat,
  normalizeConversation,
  resolveGeminiModel,
} from './utils/geminiServer.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const isProd = process.env.NODE_ENV === 'production';
const PORT = isProd ? parseInt(process.env.PORT || '3000', 10) : 3000;

// Load Firebase configuration
const firebaseConfigPath = path.resolve(__dirname, 'firebase-applet-config.json');
let firebaseConfig: any = null;
try {
  if (fs.existsSync(firebaseConfigPath)) {
    firebaseConfig = JSON.parse(fs.readFileSync(firebaseConfigPath, 'utf-8'));
  }
} catch (e) {
  console.warn('[SyncServer] Could not load firebase-applet-config.json:', e);
}

// Clean data before writing to Firestore
function sanitizeForFirestore<T>(obj: T): T {
  return JSON.parse(
    JSON.stringify(obj, (_key, value) => {
      if (value === undefined) {
        return undefined;
      }
      return value;
    })
  );
}

function nextMonotonicIsoTimestamp(...existingIsos: Array<string | undefined | null>): string {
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

function decodeFirestoreRestValue(val: any): any {
  if (!val || typeof val !== 'object') return val;
  if ('stringValue' in val) return val.stringValue;
  if ('booleanValue' in val) return val.booleanValue;
  if ('integerValue' in val) return parseInt(val.integerValue, 10);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('nullValue' in val) return null;
  if ('timestampValue' in val) return val.timestampValue;
  if ('arrayValue' in val) {
    const list = val.arrayValue?.values || [];
    return list.map(decodeFirestoreRestValue);
  }
  if ('mapValue' in val) {
    const res: any = {};
    const fields = val.mapValue?.fields || {};
    for (const [k, v] of Object.entries(fields)) {
      res[k] = decodeFirestoreRestValue(v);
    }
    return res;
  }
  return val;
}

function encodeFirestoreRestValue(val: any): any {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'string') return { stringValue: val };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    if (Number.isInteger(val)) return { integerValue: String(val) };
    return { doubleValue: val };
  }
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(encodeFirestoreRestValue) } };
  }
  if (typeof val === 'object') {
    const fields: any = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) {
        fields[k] = encodeFirestoreRestValue(v);
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

async function startServer() {
  const app = express();

  // Basic middleware
  app.use(cors());
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ extended: true, limit: '50mb' }));

  // Ensure persistent data directory exists
  const dataDir = path.resolve(__dirname, 'data');
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
  const dataFilePath = path.join(dataDir, 'roster-state.json');
  const auditLogPath = path.join(dataDir, 'sync-audit.log');
  const snapshotsFilePath = path.join(dataDir, 'snapshots.json');

  const LEGACY_STALE_SCHEDULE_HASH = '88aedc2d';
  const WORKER_RELAY_BASE = 'https://fmd-shift-flow.mehdi8705-68c.workers.dev';
  const WORKER_RELAY_SYNC_URL = `${WORKER_RELAY_BASE}/api/sync`;
  const WORKER_RELAY_RESET_URL = `${WORKER_RELAY_BASE}/api/sync/reset`;

  interface SnapshotRecord {
    id: number;
    createdAt: string;
    type: 'manual' | 'cron' | 'pre_reset' | 'pre_restore';
    label: string;
    version: number;
    revision: number;
    schedHash: string;
    shiftCount: number;
    data: any;
  }

  let snapshotsCache: SnapshotRecord[] = [];
  let nextSnapshotId = 1;
  try {
    if (fs.existsSync(snapshotsFilePath)) {
      const parsed = JSON.parse(fs.readFileSync(snapshotsFilePath, 'utf-8'));
      if (Array.isArray(parsed)) {
        snapshotsCache = parsed;
        nextSnapshotId = snapshotsCache.reduce((m, s) => Math.max(m, Number(s?.id) || 0), 0) + 1;
      }
    }
  } catch {}

  function createLocalSnapshot(state: any, type: SnapshotRecord['type'] = 'manual', label = '', skipIfIdentical = false) {
    if (!state) return null;
    const schedHash = getSchedHash(state.schedule);
    const version = typeof state._version === 'number' ? state._version : 1;
    const revision = typeof state._revision === 'number' ? state._revision : 0;
    const shiftCount = Array.isArray(state.schedule) ? state.schedule.length : 0;

    if (skipIfIdentical && snapshotsCache.length > 0) {
      const latest = snapshotsCache[0];
      if (latest.schedHash === schedHash && latest.version === version && latest.revision === revision) {
        return null;
      }
    }

    const record: SnapshotRecord = {
      id: nextSnapshotId++,
      createdAt: new Date().toISOString(),
      type,
      label:
        label ||
        (type === 'pre_reset'
          ? 'بکاپ ایمنی پیش از ریست'
          : type === 'pre_restore'
          ? 'بکاپ ایمنی پیش از بازیابی'
          : 'اسنپ‌شات دستی'),
      version,
      revision,
      schedHash,
      shiftCount,
      data: JSON.parse(JSON.stringify(state)),
    };

    snapshotsCache = [record, ...snapshotsCache].slice(0, 30);
    fs.promises.writeFile(snapshotsFilePath, JSON.stringify(snapshotsCache), 'utf-8').catch(() => {});
    return record;
  }

  function getSchedHash(sched: any): string {
    if (!Array.isArray(sched) || sched.length === 0) return 'empty';
    const str = sched
      .map((s: any) => `${s.date}:${s.dayShiftPerson || ''}:${s.nightShiftPerson || ''}:${s.onCallPerson || ''}:${(s.extraDayPersons || []).join(',')}:${(s.extraNightPersons || []).join(',')}`)
      .join('|');
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  function getMetaFingerprint(state: any): string {
    if (!state) return '';
    try {
      return JSON.stringify({
        dp: state.dailyProcesses || {},
        pd: (state.processDefinitions || []).map((x: any) => `${x.id}:${x.name}:${x.category || ''}:${x.description || ''}:${x.defaultVessel || ''}:${x.defaultMedium || ''}:${x.durationDays || 0}`),
        u: state.unlockedMonths || [],
        p: state.publishedRange || null,
        s: state.showProcessSchedule,
        ap: state.adminPassword || '',
        h: Array.isArray(state.schedule) ? state.schedule.filter((x: any) => x.isHoliday).map((x: any) => x.date) : [],
        pl: (state.personnelList || []).map((x: any) => `${x.name}:${x.color}:${x.isActive}:${(x.roles || []).join(',')}`),
        sr: (state.swapRequests || []).map((r: any) => `${r.id}:${r.status}:${r.reviewedAt || ''}`),
      });
    } catch {
      return '';
    }
  }

  async function mirrorToWorkerRelay(stateToMirror: any, isReset = false): Promise<boolean> {
    if (!stateToMirror) return false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const targetUrl = isReset ? WORKER_RELAY_RESET_URL : WORKER_RELAY_SYNC_URL;
      const sanitized = sanitizeForFirestore(stateToMirror);
      if (isReset && sanitized && typeof sanitized === 'object') {
        sanitized._explicitReset = true;
      }
      const res = await fetch(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          data: sanitized,
          clientId: stateToMirror._originClientId || 'server_healer',
          forceOverwrite: true,
        }),
        signal: controller.signal,
      });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  let syncAuditHistory: any[] = [];
  try {
    if (fs.existsSync(auditLogPath)) {
      const lines = fs.readFileSync(auditLogPath, 'utf-8').trim().split('\n').filter(Boolean);
      syncAuditHistory = lines.slice(-100).map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      }).filter(Boolean);
    }
  } catch {}

  function recordSyncAudit(entry: Record<string, any>) {
    const rec = { ts: new Date().toISOString(), ...entry };
    syncAuditHistory.push(rec);
    if (syncAuditHistory.length > 100) {
      syncAuditHistory = syncAuditHistory.slice(-100);
    }
    try {
      const payload = syncAuditHistory.map((x) => JSON.stringify(x)).join('\n') + '\n';
      fs.promises.writeFile(auditLogPath, payload, 'utf-8').catch(() => {});
    } catch {}
  }

  // In-memory state and SSE connection pool
  let currentState: any = null;
  let stateVersion = 1;
  let stateRevision = 0;
  let sseClients: express.Response[] = [];
  let isFirestoreConnected = Boolean(firebaseConfig?.projectId && firebaseConfig?.firestoreDatabaseId);

  // 1. Try to load initial state from local persistent file cache (or seed from FALLBACK_ROSTER_STATE)
  try {
    if (fs.existsSync(dataFilePath)) {
      const raw = fs.readFileSync(dataFilePath, 'utf-8');
      currentState = JSON.parse(raw);
      stateVersion = currentState._version || 1;
      stateRevision = typeof currentState._revision === 'number' ? currentState._revision : 0;

      // Upgrade local disk cache once if it predates Aban 1405 v32 base schedule
      if (stateVersion < 32 && Array.isArray(currentState.schedule) && Array.isArray(FALLBACK_ROSTER_STATE?.schedule)) {
        const abanPatchDates = new Set(['1405/08/23', '1405/08/26', '1405/08/27', '1405/08/28', '1405/08/29']);
        const fallbackByDate = new Map(FALLBACK_ROSTER_STATE.schedule.map((s: any) => [s.date, s]));
        currentState.schedule = currentState.schedule.map((entry: any) => {
          if (abanPatchDates.has(entry.date) && fallbackByDate.has(entry.date)) {
            const baseEntry = fallbackByDate.get(entry.date)!;
            return {
              ...entry,
              dayShiftPerson: baseEntry.dayShiftPerson,
              nightShiftPerson: baseEntry.nightShiftPerson,
              onCallPerson: baseEntry.onCallPerson,
            };
          }
          return entry;
        });
        stateVersion = 32;
        stateRevision = Math.max(stateRevision, 10);
        currentState._version = stateVersion;
        currentState._revision = stateRevision;
        currentState.updatedAt = nextMonotonicIsoTimestamp(currentState.updatedAt, (FALLBACK_ROSTER_STATE as any).updatedAt);
        fs.writeFileSync(dataFilePath, JSON.stringify(currentState, null, 2), 'utf-8');
        console.log(`[SyncServer] Upgraded cached roster to Aban v32 (rev ${stateRevision}, updatedAt ${currentState.updatedAt})`);
      } else {
        console.log(`[SyncServer] Loaded local roster state cache (version ${stateVersion}, rev ${stateRevision}, updatedAt ${currentState.updatedAt})`);
      }
    } else if (FALLBACK_ROSTER_STATE) {
      currentState = {
        ...FALLBACK_ROSTER_STATE,
        updatedAt: (FALLBACK_ROSTER_STATE as any).updatedAt || (FALLBACK_ROSTER_STATE as any)._baseUpdatedAt || new Date().toISOString(),
      };
      stateVersion = currentState._version || 32;
      stateRevision = typeof currentState._revision === 'number' ? currentState._revision : 10;
      fs.writeFileSync(dataFilePath, JSON.stringify(currentState, null, 2), 'utf-8');
      console.log(`[SyncServer] Initialized local roster state from FALLBACK_ROSTER_STATE (version ${stateVersion}, rev ${stateRevision})`);
    }
  } catch (err) {
    console.error('[SyncServer] Could not read local roster state file:', err);
  }

  // Broadcast update to all connected SSE clients
  function broadcast(eventPayload: any) {
    const rawData = `data: ${JSON.stringify(eventPayload)}\n\n`;
    sseClients.forEach((client) => {
      try {
        client.write(rawData);
      } catch {
        // Client might have dropped
      }
    });
  }

  // Helper to persist state to local file sequentially without out-of-order overwrites
  let diskWriteQueue = Promise.resolve();
  function persistToDisk(data: any) {
    const serialized = JSON.stringify(data, null, 2);
    diskWriteQueue = diskWriteQueue
      .then(() => fs.promises.writeFile(dataFilePath, serialized, 'utf-8'))
      .catch((err) => {
        console.error('[SyncServer] Error writing to data file:', err);
      });
  }

  const quotaFilePath = path.resolve(dataDir, 'firestore-quota.json');
  let isFirestoreQuotaExhausted = false;
  try {
    if (fs.existsSync(quotaFilePath)) {
      const qData = JSON.parse(fs.readFileSync(quotaFilePath, 'utf-8'));
      const today = new Date().toISOString().slice(0, 10);
      if (qData.exhaustedDate === today) {
        isFirestoreQuotaExhausted = true;
        console.log('[SyncServer] Loaded Firestore quota status: Daily limit reached for today. Running on server disk & memory.');
      }
    }
  } catch (e) {
    // ignore
  }

  function markQuotaExhausted() {
    isFirestoreQuotaExhausted = true;
    isFirestoreConnected = false;
    try {
      const today = new Date().toISOString().slice(0, 10);
      fs.writeFileSync(quotaFilePath, JSON.stringify({ exhaustedDate: today, reason: 'RESOURCE_EXHAUSTED' }, null, 2));
    } catch {}
  }

  function getFirestoreRestUrl(): string | null {
    if (!firebaseConfig?.projectId || !firebaseConfig?.firestoreDatabaseId) return null;
    const apiKey = firebaseConfig.apiKey ? `?key=${encodeURIComponent(firebaseConfig.apiKey)}` : '';
    return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(firebaseConfig.projectId)}/databases/${encodeURIComponent(firebaseConfig.firestoreDatabaseId)}/documents/roster_state/current${apiKey}`;
  }

  async function fetchFirestoreViaREST(): Promise<any | null> {
    if (isFirestoreQuotaExhausted) return null;
    const baseUrl = getFirestoreRestUrl();
    if (!baseUrl) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const res = await fetch(baseUrl, { headers: { Accept: 'application/json' }, cache: 'no-store', signal: controller.signal });
      if (res.status === 429) {
        markQuotaExhausted();
        return null;
      }
      if (!res.ok) return null;
      const docJson: any = await res.json();
      if (!docJson?.fields) return null;
      const out: any = {};
      for (const [k, v] of Object.entries(docJson.fields)) {
        out[k] = decodeFirestoreRestValue(v);
      }
      isFirestoreConnected = true;
      return out;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function writeFirestoreViaREST(cleanData: Record<string, any>, merge = true): Promise<boolean> {
    if (isFirestoreQuotaExhausted) return false;
    const baseUrl = getFirestoreRestUrl();
    if (!baseUrl) return false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const fields: Record<string, any> = {};
      for (const [k, v] of Object.entries(cleanData)) {
        if (v !== undefined) fields[k] = encodeFirestoreRestValue(v);
      }
      let url = baseUrl;
      if (merge) {
        const sep = url.includes('?') ? '&' : '?';
        const mask = Object.keys(fields).map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');
        if (mask) url += `${sep}${mask}`;
      }
      const res = await fetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields }),
        signal: controller.signal,
      });
      if (res.status === 429) {
        markQuotaExhausted();
        return false;
      }
      if (!res.ok) return false;
      isFirestoreConnected = true;
      return true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  // Helper to write to Firestore via HTTPS REST API (avoids Node.js gRPC idle stream disconnects)
  async function persistToFirestore(data: any, merge = true): Promise<boolean> {
    if (isFirestoreQuotaExhausted) return false;
    const cleanData = sanitizeForFirestore(data);
    return await writeFirestoreViaREST(cleanData, merge);
  }

  // Helper to reconcile incoming cloud data with local server state (only block legacy 88aedc2d fallback)
  function reconcileCloudState(remoteData: any, eventSourceLabel: string) {
    if (!remoteData) return;
    isFirestoreConnected = true;
    const remoteUpdated = remoteData.updatedAt || '';
    const localUpdated = currentState?.updatedAt || '';

    if (!currentState || (remoteUpdated && localUpdated ? remoteUpdated > localUpdated : Boolean(remoteUpdated))) {
      const prevHash = getSchedHash(currentState?.schedule);
      const nextHash = getSchedHash(remoteData.schedule);
      const prevMeta = getMetaFingerprint(currentState);
      const nextMeta = getMetaFingerprint(remoteData);
      const remoteRevision = typeof remoteData._revision === 'number' ? remoteData._revision : 0;

      const isUnauthorizedLegacyRevert =
        currentState &&
        prevHash !== 'empty' &&
        prevHash !== LEGACY_STALE_SCHEDULE_HASH &&
        nextHash === LEGACY_STALE_SCHEDULE_HASH &&
        !remoteData._explicitReset;

      if (isUnauthorizedLegacyRevert) {
        const healedNow = nextMonotonicIsoTimestamp(currentState.updatedAt, remoteUpdated);
        stateVersion += 1;
        stateRevision = Math.max(stateRevision, remoteRevision) + 1;
        currentState = {
          ...currentState,
          updatedAt: healedNow,
          _version: stateVersion,
          _revision: stateRevision,
        };
        persistToDisk(currentState);
        recordSyncAudit({
          event: 'auto_healed_legacy_revert',
          offendingClientId: remoteData._originClientId || 'unknown',
          offendingUpdatedAt: remoteUpdated,
          offendingHash: nextHash,
          restoredHash: prevHash,
          healedUpdatedAt: healedNow,
        });
        persistToFirestore(currentState, true).catch(() => {});
        mirrorToWorkerRelay(currentState).catch(() => {});
        broadcast({
          type: 'update',
          data: currentState,
          version: stateVersion,
          updatedAt: healedNow,
        });
        return;
      }

      stateVersion = Math.max(stateVersion, typeof remoteData._version === 'number' ? remoteData._version : 0) + 1;
      stateRevision = Math.max(stateRevision, remoteRevision);
      currentState = {
        ...remoteData,
        _version: stateVersion,
        _revision: stateRevision,
      };
      persistToDisk(currentState);
      if (prevHash !== nextHash || prevMeta !== nextMeta) {
        recordSyncAudit({
          event: eventSourceLabel,
          clientId: remoteData._originClientId || 'unknown',
          clientBuild: remoteData._clientBuild || 'legacy',
          updatedAt: remoteUpdated,
          prevUpdatedAt: localUpdated,
          revision: stateRevision,
          schedHash: nextHash,
          prevHash,
        });
      }
      broadcast({
        type: 'update',
        data: currentState,
        version: stateVersion,
        updatedAt: remoteUpdated,
      });
    }
  }

  // Bidirectional sync with Cloudflare Worker relay (never blindly overwrites newer client edits!)
  let lastWorkerSyncTime = 0;
  async function syncWithWorkerRelay(): Promise<void> {
    lastWorkerSyncTime = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(`${WORKER_RELAY_SYNC_URL}?_t=${Date.now()}`, {
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!res.ok) return;
      const json: any = await res.json();
      if (json?.exists === false) {
        if (currentState) {
          await mirrorToWorkerRelay(currentState);
        }
        return;
      }
      if (json?.exists === true && json?.data) {
        const remote = json.data;
        const remoteUpdated = json.updatedAt || remote.updatedAt || '';
        const localUpdated = currentState?.updatedAt || '';
        const remoteRev = typeof remote._revision === 'number' ? remote._revision : 0;
        const localRev = typeof currentState?._revision === 'number' ? currentState._revision : 0;
        const sameContent =
          currentState &&
          getSchedHash(remote.schedule) === getSchedHash(currentState.schedule) &&
          getMetaFingerprint(remote) === getMetaFingerprint(currentState);

        const isRemoteNewer =
          !currentState ||
          (remoteUpdated && localUpdated && remoteUpdated > localUpdated) ||
          (remoteUpdated === localUpdated && remoteRev > localRev);

        if (isRemoteNewer && !sameContent) {
          reconcileCloudState(remote, 'worker_relay_sync');
        } else if (currentState && !sameContent && (!remoteUpdated || (localUpdated && localUpdated > remoteUpdated))) {
          await mirrorToWorkerRelay(currentState);
        }
      }
    } catch {
      // Ignore transient network errors
    } finally {
      clearTimeout(timer);
    }
  }

  // 2. Initial sync with Worker relay & Firestore REST on startup
  syncWithWorkerRelay().catch(() => {});
  setInterval(() => {
    syncWithWorkerRelay().catch(() => {});
  }, 15000);
  if (firebaseConfig?.projectId && firebaseConfig?.firestoreDatabaseId) {
    fetchFirestoreViaREST()
      .then((restData) => {
        if (restData) {
          reconcileCloudState(restData, 'firestore_init');
        }
      })
      .catch(() => {});
  }

  // --- API & Android Package Endpoints ---

  // Digital Asset Links for Android TWA / Fullscreen Verification
  app.get('/.well-known/assetlinks.json', (_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.json([
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: 'ir.fmd.shiftflow.app',
          sha256_cert_fingerprints: [
            '26:D3:18:69:9D:99:B3:27:59:47:1D:64:AD:F4:18:6C:05:D7:BE:07:4A:23:42:C3:C2:40:B8:83:FB:FE:30:C3'
          ]
        }
      }
    ]);
  });

  // Direct Signed Android APK Download (ShiftFlow-FMD.apk)
  app.get(['/api/download-apk', '/ShiftFlow-FMD.apk'], (_req, res) => {
    const apkPath = path.resolve(__dirname, 'public', 'ShiftFlow-FMD.apk');
    if (!fs.existsSync(apkPath)) {
      return res.status(404).json({ error: 'فایل APK یافت نشد.' });
    }
    const stat = fs.statSync(apkPath);
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.setHeader('Content-Disposition', 'attachment; filename="ShiftFlow-FMD.apk"');
    res.setHeader('Content-Length', String(stat.size));
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(apkPath);
  });

  // Full Android Release Bundle ZIP (APK + AAB + Keystore + AssetLinks)
  app.get(['/api/download-android-bundle', '/ShiftFlow-FMD-Android-Package.zip'], (_req, res) => {
    const zipPath = path.resolve(__dirname, 'public', 'ShiftFlow-FMD-Android-Package.zip');
    if (!fs.existsSync(zipPath)) {
      return res.status(404).json({ error: 'فایل پکیج اندروید یافت نشد.' });
    }
    const stat = fs.statSync(zipPath);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="ShiftFlow-FMD-Android-Package.zip"');
    res.setHeader('Content-Length', String(stat.size));
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(zipPath);
  });

  // Always serve public/ static files (PWA icons, manifest, APK)
  app.use(express.static(path.resolve(__dirname, 'public')));

  // Health check
  app.get('/api/sync/health', (_req, res) => {
    res.json({
      status: 'ok',
      hasData: Boolean(currentState),
      version: stateVersion,
      revision: stateRevision,
      firestoreConnected: isFirestoreConnected,
      serverTime: new Date().toISOString(),
      activeClients: sseClients.length
    });
  });

  // Read-only sync audit history (last 100 events) for diagnosing multi-tab/multi-host overwrites
  app.get('/api/sync/audit', (_req, res) => {
    res.json({
      currentUpdatedAt: currentState?.updatedAt || null,
      currentVersion: stateVersion,
      currentRevision: stateRevision,
      currentSchedHash: getSchedHash(currentState?.schedule),
      events: syncAuditHistory.slice(-50)
    });
  });

  let lastFirestoreFetchTime = 0;

  // Server-Sent Events (SSE) Stream
  app.get('/api/sync/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('X-Accel-Buffering', 'no'); // Disable buffering on reverse proxies & Cloud Run
    res.flushHeaders?.();

    sseClients.push(res);
    console.log(`[SyncServer] SSE client connected. Active: ${sseClients.length}`);

    // If we have existing data, immediately send it to the newly connected client
    if (currentState) {
      res.write(`data: ${JSON.stringify({ type: 'init', data: currentState, version: stateVersion })}\n\n`);
    }

    // Keep-alive ping every 15 seconds to prevent mobile cellular carrier drops
    const pingInterval = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(pingInterval);
      }
    }, 15000);

    req.on('close', () => {
      clearInterval(pingInterval);
      sseClients = sseClients.filter((c) => c !== res);
      console.log(`[SyncServer] SSE client disconnected. Active: ${sseClients.length}`);
    });
  });

  // GET roster state
  app.get('/api/sync', async (req, res) => {
    const clientSince = req.query.since as string | undefined;
    const nowMs = Date.now();

    // Refresh from Worker Relay periodically (bounded to 1.5s) so edits from Pages/Workers/other hosts propagate quickly
    if (!currentState || nowMs - lastWorkerSyncTime > 8000) {
      try {
        await Promise.race([
          syncWithWorkerRelay(),
          new Promise<void>((resolve) => setTimeout(resolve, 1500)),
        ]);
      } catch {}
    }

    // Check Firestore on-demand if memory state is empty OR every 60 seconds to conserve daily read quota
    if (!isFirestoreQuotaExhausted && (!currentState || nowMs - lastFirestoreFetchTime > 60000)) {
      try {
        lastFirestoreFetchTime = nowMs;
        const cloudData = await fetchFirestoreViaREST();
        if (cloudData) {
          reconcileCloudState(cloudData, 'firestore_poll');
        }
      } catch (e) {
        console.warn('[SyncServer] Periodic Firestore check notice:', e);
      }
    }

    if (!currentState) {
      return res.json({
        exists: false,
        version: 0,
        updatedAt: null,
        data: null
      });
    }

    if (clientSince && currentState.updatedAt === clientSince) {
      return res.json({
        exists: true,
        modified: false,
        version: stateVersion,
        updatedAt: currentState.updatedAt
      });
    }

    res.json({
      exists: true,
      modified: true,
      version: stateVersion,
      updatedAt: currentState.updatedAt,
      data: currentState
    });
  });

  // POST / update roster state
  app.post('/api/sync', async (req, res) => {
    try {
      const incoming = req.body;
      const dataToMerge = incoming.data || incoming;
      const clientId = incoming.clientId || incoming.data?.clientId || dataToMerge?._originClientId;
      const clientBuild = dataToMerge?._clientBuild || 'legacy';
      const baseUpdatedAt = dataToMerge?._baseUpdatedAt;
      const prevHash = getSchedHash(currentState?.schedule);
      const nextHash = Array.isArray(dataToMerge?.schedule) ? getSchedHash(dataToMerge.schedule) : prevHash;
      const incomingRev = typeof dataToMerge?._revision === 'number' ? dataToMerge._revision : 0;

      // Reject any attempt to revert schedule back to legacy 88aedc2d fallback without _explicitReset
      if (
        currentState &&
        prevHash !== 'empty' &&
        prevHash !== LEGACY_STALE_SCHEDULE_HASH &&
        nextHash === LEGACY_STALE_SCHEDULE_HASH &&
        !dataToMerge?._explicitReset &&
        !incoming.forceOverwrite
      ) {
        recordSyncAudit({
          event: 'rejected_legacy_fallback',
          clientId,
          clientBuild,
          origin: req.headers.origin || req.headers.referer || '',
          schedHash: nextHash,
          prevHash,
        });
        return res.status(409).json({
          success: false,
          error: 'stale_conflict',
          updatedAt: currentState.updatedAt,
          data: currentState,
        });
      }

      const now = nextMonotonicIsoTimestamp(currentState?.updatedAt, dataToMerge?.updatedAt);
      stateVersion = Math.max(stateVersion, typeof dataToMerge?._version === 'number' ? dataToMerge._version : 0) + 1;
      stateRevision = Math.max(stateRevision, incomingRev) + 1;

      const prevUpdatedAt = currentState?.updatedAt || null;
      currentState = {
        ...(currentState || {}),
        ...dataToMerge,
        updatedAt: now,
        _version: stateVersion,
        _revision: stateRevision,
        ...(clientId ? { _originClientId: clientId } : {})
      };

      // 1. Persist to local disk
      persistToDisk(currentState);

      // 2. Broadcast immediately to all active SSE clients
      broadcast({
        type: 'update',
        data: currentState,
        version: stateVersion,
        updatedAt: now
      });

      // 3. Await Firestore & Worker Relay writes in parallel before returning 200 so a new browser opening immediately gets the latest state
      const [firestorePersisted, workerPersisted] = await Promise.all([
        persistToFirestore(currentState, true),
        mirrorToWorkerRelay(currentState, false),
      ]);

      recordSyncAudit({
        event: 'post',
        clientId: clientId || 'unknown',
        clientBuild,
        origin: req.headers.origin || req.headers.referer || '',
        updatedAt: now,
        prevUpdatedAt,
        version: stateVersion,
        revision: stateRevision,
        schedHash: nextHash,
        prevHash,
        firestorePersisted,
        workerPersisted,
      });

      res.json({
        success: true,
        version: stateVersion,
        updatedAt: now,
        firestorePersisted,
        workerPersisted,
        data: currentState
      });
    } catch (err: any) {
      console.error('[SyncServer] Error updating state:', err);
      res.status(500).json({ success: false, error: err?.message || 'Server error' });
    }
  });

  // GET /api/sync/snapshots
  app.get('/api/sync/snapshots', async (_req, res) => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const upstream = await fetch(`${WORKER_RELAY_BASE}/api/sync/snapshots?_t=${Date.now()}`, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (upstream.ok) {
        const json: any = await upstream.json();
        if (json && Array.isArray(json.snapshots)) {
          return res.json(json);
        }
      }
    } catch {}
    return res.json({
      storageEngine: 'local-disk',
      d1Bound: false,
      count: snapshotsCache.length,
      snapshots: snapshotsCache.map(({ data: _data, ...meta }) => meta),
    });
  });

  // POST /api/sync/snapshots (manual snapshot)
  app.post('/api/sync/snapshots', async (req, res) => {
    const label = typeof req.body?.label === 'string' ? req.body.label.trim().slice(0, 80) : '';
    const clientId = req.body?.clientId || 'server_manual';

    let localCreated: SnapshotRecord | null = null;
    if (currentState) {
      localCreated = createLocalSnapshot(currentState, 'manual', label || 'اسنپ‌شات دستی');
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      const writeSecret = process.env.SYNC_WRITE_SECRET || process.env.VITE_SYNC_WRITE_SECRET;
      if (writeSecret) headers['X-ShiftFlow-Secret'] = writeSecret;

      const upstream = await fetch(`${WORKER_RELAY_BASE}/api/sync/snapshots`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ label: label || 'اسنپ‌شات دستی', clientId }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (upstream.ok) {
        const json: any = await upstream.json();
        if (json?.snapshot) {
          return res.json(json);
        }
      }
    } catch {}

    if (!currentState || !localCreated) {
      return res.status(404).json({ success: false, error: 'هیچ داده‌ای برای اسنپ‌شات موجود نیست.' });
    }
    const { data: _omit, ...meta } = localCreated;
    return res.json({ success: true, snapshot: meta });
  });

  // POST /api/sync/restore
  app.post('/api/sync/restore', async (req, res) => {
    try {
      const snapshotId = Number(req.body?.snapshotId);
      const clientId = req.body?.clientId || 'snapshot_restore';

      // Prefer restoring directly from Cloudflare Worker D1 snapshot when available
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 7000);
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        const writeSecret = process.env.SYNC_WRITE_SECRET || process.env.VITE_SYNC_WRITE_SECRET;
        if (writeSecret) headers['X-ShiftFlow-Secret'] = writeSecret;

        const upstream = await fetch(`${WORKER_RELAY_BASE}/api/sync/restore`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ snapshotId, clientId }),
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (upstream.ok) {
          const json: any = await upstream.json();
          if (json?.success && json?.data) {
            if (currentState) {
              createLocalSnapshot(currentState, 'pre_restore', `بکاپ ایمنی پیش از بازگشت به #${snapshotId}`, true);
            }
            currentState = json.data;
            stateVersion = typeof currentState._version === 'number' ? currentState._version : stateVersion + 1;
            stateRevision = typeof currentState._revision === 'number' ? currentState._revision : stateRevision + 1;
            persistToDisk(currentState);
            broadcast({ type: 'restore', data: currentState, version: stateVersion, updatedAt: currentState.updatedAt });
            persistToFirestore(currentState, false).catch(() => {});
            return res.json(json);
          }
        }
      } catch {}

      const found = snapshotsCache.find((s) => s.id === snapshotId);
      if (!found || !found.data) {
        return res.status(404).json({ success: false, error: 'اسنپ‌شات مورد نظر یافت نشد.' });
      }
      if (currentState) {
        createLocalSnapshot(currentState, 'pre_restore', `بکاپ ایمنی پیش از بازگشت به #${found.id}`, true);
      }

      const now = nextMonotonicIsoTimestamp(currentState?.updatedAt, found.data?.updatedAt);
      stateVersion = Math.max(stateVersion, typeof found.data?._version === 'number' ? found.data._version : 0) + 1;
      stateRevision = Math.max(stateRevision, typeof found.data?._revision === 'number' ? found.data._revision : 0) + 1;

      currentState = {
        ...found.data,
        updatedAt: now,
        _version: stateVersion,
        _revision: stateRevision,
        _originClientId: clientId,
        _explicitReset: true,
      };

      persistToDisk(currentState);
      broadcast({ type: 'restore', data: currentState, version: stateVersion, updatedAt: now });

      const [firestorePersisted, workerPersisted] = await Promise.all([
        persistToFirestore(currentState, false),
        mirrorToWorkerRelay(currentState, true),
      ]);

      recordSyncAudit({
        event: 'restore',
        clientId,
        snapshotId: found.id,
        updatedAt: now,
        version: stateVersion,
        revision: stateRevision,
        firestorePersisted,
        workerPersisted,
      });

      return res.json({
        success: true,
        restoredSnapshotId: found.id,
        version: stateVersion,
        revision: stateRevision,
        updatedAt: now,
        data: currentState,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Restore failed' });
    }
  });

  // POST /api/sync/reset
  app.post('/api/sync/reset', async (req, res) => {
    try {
      const incoming = req.body;
      const fullData = incoming.data || incoming;

      if (currentState) {
        createLocalSnapshot(currentState, 'pre_reset', 'بکاپ ایمنی پیش از ریست', true);
      }

      const prevUpdatedAt = currentState?.updatedAt || null;
      const prevHash = getSchedHash(currentState?.schedule);
      const now = nextMonotonicIsoTimestamp(currentState?.updatedAt, fullData?.updatedAt);
      stateVersion = Math.max(stateVersion, typeof fullData?._version === 'number' ? fullData._version : 0) + 1;
      stateRevision = Math.max(stateRevision, typeof fullData?._revision === 'number' ? fullData._revision : 0) + 1;

      currentState = {
        ...fullData,
        updatedAt: now,
        _version: stateVersion,
        _revision: stateRevision,
        _explicitReset: true,
      };

      persistToDisk(currentState);

      broadcast({
        type: 'reset',
        data: currentState,
        version: stateVersion,
        updatedAt: now
      });

      const [firestorePersisted, workerPersisted] = await Promise.all([
        persistToFirestore(currentState, false),
        mirrorToWorkerRelay(currentState, true),
      ]);

      recordSyncAudit({
        event: 'reset',
        clientId: fullData?._originClientId || 'unknown',
        origin: req.headers.origin || req.headers.referer || '',
        updatedAt: now,
        prevUpdatedAt,
        version: stateVersion,
        revision: stateRevision,
        schedHash: getSchedHash(currentState.schedule),
        prevHash,
        firestorePersisted,
        workerPersisted,
      });

      res.json({
        success: true,
        version: stateVersion,
        updatedAt: now,
        firestorePersisted,
        workerPersisted,
        data: currentState,
      });
    } catch (err: any) {
      console.error('[SyncServer] Error resetting state:', err);
      res.status(500).json({ success: false, error: err?.message || 'Server error' });
    }
  });

  // POST /api/parse-pdf - Reliable PDF schedule parser endpoint
  app.post('/api/parse-pdf', async (req, res) => {
    try {
      const { pdfBase64, knownPersonnel } = req.body;
      if (!pdfBase64) {
        return res.status(400).json({ error: 'pdfBase64 is required' });
      }
      const buffer = Buffer.from(pdfBase64, 'base64');
      const { parsePdfBuffer } = await import('./utils/pdfParser.ts');
      const result = await parsePdfBuffer(buffer, knownPersonnel || []);
      return res.status(200).json({ success: true, data: result });
    } catch (err: any) {
      console.error('[SyncServer] PDF Parse API error:', err);
      return res.status(500).json({ error: 'Failed to parse PDF', message: err?.message || String(err) });
    }
  });

  // GET /api/chat/health - Readiness check for Gemini chatbot endpoint
  app.get('/api/chat/health', (_req, res) => {
    return res.status(200).json({
      status: 'ok',
      chatEnabled: true,
      hasApiKey: isValidGeminiApiKeyFormat(process.env.GEMINI_API_KEY),
      platform: 'express',
      serverTime: new Date().toISOString(),
    });
  });

  // POST /api/chat/stream - Multi-turn SSE streaming chatbot powered by Gemini
  app.post('/api/chat/stream', async (req, res) => {
    const { messages, modelMode, roleId, liveContext } = req.body || {};

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({
        code: 'INVALID_REQUEST',
        message: 'تاریخچه گفتگو ارسال نشده است.',
      });
    }

    const { history, latestMessage } = normalizeConversation(messages);
    if (!latestMessage) {
      return res.status(400).json({
        code: 'EMPTY_MESSAGE',
        message: 'لطفاً پیام خود را وارد نمایید.',
      });
    }

    let ai;
    try {
      ai = createGeminiClient();
    } catch (err) {
      const formatted = formatGeminiError(err);
      return res.status(formatted.status).json(formatted);
    }

    const primaryResolved = resolveGeminiModel(modelMode, latestMessage, history.length);
    const systemInstruction = buildShiftFlowSystemInstruction(roleId, liveContext);

    let sseStarted = false;
    let clientDisconnected = false;
    let keepAliveTimer: ReturnType<typeof setInterval> | null = null;

    const ensureSseStarted = () => {
      if (sseStarted) return;
      sseStarted = true;
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      if (typeof (res as any).flushHeaders === 'function') {
        (res as any).flushHeaders();
      }
      res.on('close', () => {
        if (!res.writableEnded) {
          clientDisconnected = true;
        }
      });
      keepAliveTimer = setInterval(() => {
        if (!clientDisconnected && !res.writableEnded) {
          res.write(': keepalive\n\n');
        }
      }, 8000);
    };

    const writeEvent = (event: string, data: Record<string, unknown>) => {
      if (clientDisconnected || res.writableEnded) return;
      ensureSseStarted();
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const cleanup = () => {
      if (keepAliveTimer) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
      }
      if (sseStarted && !res.writableEnded) {
        res.end();
      }
    };

    // If gemini-4-hydrogen is transiently overloaded (503) or returns empty text, fail over to real gemini-3.1-flash-lite
    const executionCandidates = [primaryResolved];
    if (primaryResolved.model === 'gemini-4-hydrogen') {
      executionCandidates.push({
        model: 'gemini-3.1-flash-lite',
        tierLabel:
          !modelMode || modelMode === 'auto'
            ? 'خودکار ← Flash-Lite (پشتیبان سریع)'
            : 'Gemini 3.1 Flash-Lite (پشتیبان خودکار)',
      });
    }

    let streamedAnyChunk = false;
    let lastError: any = null;

    for (const candidate of executionCandidates) {
      if (clientDisconnected) break;

      const maxAttempts = 2;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const chat = ai.chats.create({
            model: candidate.model,
            history,
            config: {
              systemInstruction,
              ...(candidate.thinkingLevel
                ? { thinkingConfig: { thinkingLevel: candidate.thinkingLevel } }
                : {}),
            },
          });

          const streamResponse = await chat.sendMessageStream({
            message: latestMessage,
          });

          writeEvent('meta', {
            model: candidate.model,
            tierLabel: candidate.tierLabel,
            roleId: roleId || 'operations_chief',
            timestamp: new Date().toISOString(),
          });

          for await (const chunk of streamResponse) {
            if (clientDisconnected) break;
            const textPart = chunk?.text;
            if (typeof textPart === 'string' && textPart.length > 0) {
              streamedAnyChunk = true;
              writeEvent('chunk', { text: textPart });
            }
          }

          if (!clientDisconnected) {
            if (!streamedAnyChunk) {
              lastError = {
                status: 502,
                code: 'EMPTY_RESPONSE',
                message: 'مدل Gemini پاسخ متنی برنگرداند. لطفاً دوباره تلاش کنید.',
              };
              break;
            }
            writeEvent('done', {
              model: candidate.model,
              tierLabel: candidate.tierLabel,
              timestamp: new Date().toISOString(),
            });
          }
          cleanup();
          return;
        } catch (err: any) {
          lastError = err;
          const formatted = formatGeminiError(err);
          const isAuthIssue =
            formatted.code === 'API_KEY_ERROR' || formatted.code === 'MISSING_API_KEY';
          const isTransient =
            !isAuthIssue && (formatted.status >= 500 || formatted.code === 'MODEL_OVERLOADED');
          if (!streamedAnyChunk && isTransient && attempt < maxAttempts && !clientDisconnected) {
            await new Promise((resolve) => setTimeout(resolve, 600 * attempt));
            continue;
          }
          if (isAuthIssue) {
            console.warn(`[Gemini Stream API] Auth unavailable (${candidate.model}): ${formatted.code}`);
          } else {
            console.error(`[Gemini Stream API] Error (${candidate.model}):`, err?.message || err);
          }
          if (streamedAnyChunk || !isTransient) {
            if (!sseStarted) {
              cleanup();
              return res.status(formatted.status).json(formatted);
            }
            if (!clientDisconnected) {
              writeEvent('error', {
                status: formatted.status,
                code: formatted.code,
                message: formatted.message,
              });
            }
            cleanup();
            return;
          }
          // Break inner retry loop to try next real Gemini candidate
          break;
        }
      }
    }

    if (!clientDisconnected && lastError) {
      const formatted = lastError?.code === 'EMPTY_RESPONSE' ? lastError : formatGeminiError(lastError);
      if (!sseStarted) {
        cleanup();
        return res.status(formatted.status).json(formatted);
      }
      writeEvent('error', {
        status: formatted.status,
        code: formatted.code,
        message: formatted.message,
      });
    }
    cleanup();
  });

  // POST /api/chat - Multi-turn JSON chatbot endpoint powered by Gemini
  app.post('/api/chat', async (req, res) => {
    try {
      const { messages, modelMode, roleId, liveContext } = req.body || {};
      if (!Array.isArray(messages) || messages.length === 0) {
        return res.status(400).json({
          code: 'INVALID_REQUEST',
          message: 'تاریخچه گفتگو ارسال نشده است.',
        });
      }

      const { history, latestMessage } = normalizeConversation(messages);
      if (!latestMessage) {
        return res.status(400).json({
          code: 'EMPTY_MESSAGE',
          message: 'لطفاً پیام خود را وارد نمایید.',
        });
      }

      const ai = createGeminiClient();
      const primaryResolved = resolveGeminiModel(modelMode, latestMessage, history.length);
      const systemInstruction = buildShiftFlowSystemInstruction(roleId, liveContext);

      const candidates = [primaryResolved];
      if (primaryResolved.model === 'gemini-4-hydrogen') {
        candidates.push({
          model: 'gemini-3.1-flash-lite',
          tierLabel:
            !modelMode || modelMode === 'auto'
              ? 'خودکار ← Flash-Lite (پشتیبان سریع)'
              : 'Gemini 3.1 Flash-Lite (پشتیبان خودکار)',
        });
      }

      let lastErr: any = null;
      for (const candidate of candidates) {
        try {
          const chat = ai.chats.create({
            model: candidate.model,
            history,
            config: {
              systemInstruction,
              ...(candidate.thinkingLevel
                ? { thinkingConfig: { thinkingLevel: candidate.thinkingLevel } }
                : {}),
            },
          });

          const response = await chat.sendMessage({
            message: latestMessage,
          });

          const replyText = (response?.text || '').trim();
          if (!replyText) {
            return res.status(502).json({
              code: 'EMPTY_RESPONSE',
              message: 'پاسخی از مدل Gemini دریافت نشد. لطفاً دوباره تلاش کنید.',
            });
          }

          return res.status(200).json({
            reply: replyText,
            modelUsed: candidate.model,
            tierLabel: candidate.tierLabel,
            timestamp: new Date().toISOString(),
          });
        } catch (err: any) {
          lastErr = err;
          const formatted = formatGeminiError(err);
          if (!(formatted.status >= 500 || formatted.code === 'MODEL_OVERLOADED')) {
            throw err;
          }
        }
      }

      throw lastErr || new Error('Gemini request failed');
    } catch (err: any) {
      const formatted = formatGeminiError(err);
      if (formatted.code === 'API_KEY_ERROR' || formatted.code === 'MISSING_API_KEY') {
        console.warn(`[Gemini Chat API] Auth unavailable: ${formatted.code}`);
      } else {
        console.error('[Gemini Chat API] Error:', err?.message || err);
      }
      return res.status(formatted.status).json(formatted);
    }
  });

  // Serve Frontend
  const distPath = path.resolve(__dirname, 'dist');
  const distIndexHtml = path.resolve(distPath, 'index.html');
  const hasBuiltDist = fs.existsSync(distIndexHtml);

  if (isProd && hasBuiltDist) {
    // Production static hosting with built assets
    app.use(express.static(distPath));
    app.use((_req, res, next) => {
      res.sendFile(distIndexHtml, (err) => {
        if (err) {
          next(err);
        }
      });
    });
  } else {
    // Development mode or fallback to Vite middleware when dist/index.html is not yet built
    if (isProd && !hasBuiltDist) {
      console.warn('[ShiftFlow] Production mode active but dist/index.html not found; smoothly falling back to Vite middleware.');
    }
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  }

  // Global error handler
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('[ShiftFlow] Unhandled server error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Internal Server Error', message: err?.message || String(err) });
    }
  });

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[ShiftFlow] Server listening on http://0.0.0.0:${PORT} (${isProd ? 'production' : 'development'})`);
  });
}

startServer().catch((err) => {
  console.error('[ShiftFlow] Failed to start server:', err);
  process.exit(1);
});
