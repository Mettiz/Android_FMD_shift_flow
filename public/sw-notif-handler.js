// ShiftFlow FMD - OS Notification & Background Schedule Sync Handler for Service Worker
const BG_STATE = {
  selectedPerson: '',
  receiveAllShiftChanges: false,
  lastUpdatedAt: '',
  lastScheduleJson: '',
  notifyOnShiftChange: true,
  pollingTimer: null,
};

function normalizePersonKey(name) {
  if (!name) return '';
  return String(name)
    .trim()
    .replace(/ي/g, 'ی')
    .replace(/ك/g, 'ک')
    .replace(/ة/g, 'ه')
    .replace(/[آأإ]/g, 'ا')
    .replace(/^(مهندس|اقای|آقای|خانم|دکتر|جناب\s*آقای|جناب)\s+/g, '')
    .replace(/[\s\u200B-\u200D\uFEFF\u00A0\-\_\.]+/g, '');
}

function isSamePerson(a, b) {
  if (!a || !b) return false;
  if (String(a).trim() === String(b).trim()) return true;
  const ka = normalizePersonKey(a);
  const kb = normalizePersonKey(b);
  return Boolean(ka && kb && ka === kb);
}

function splitParticipants(raw, extras) {
  const base = String(raw || '')
    .split(/[\/،,\-\+]+/)
    .map((s) => s.trim())
    .filter((s) => s && s !== 'نامشخص' && s !== '---');
  const ext = Array.isArray(extras) ? extras.map((s) => String(s || '').trim()).filter(Boolean) : [];
  return Array.from(new Set([...base, ...ext]));
}

function getRoles(entry, personName) {
  if (!entry || !personName) return { isDay: false, isNight: false, isOnCall: false };
  const dayAll = splitParticipants(entry.dayShiftPerson, entry.extraDayPersons);
  const nightAll = splitParticipants(entry.nightShiftPerson, entry.extraNightPersons);
  return {
    isDay: dayAll.some((p) => isSamePerson(p, personName)),
    isNight: nightAll.some((p) => isSamePerson(p, personName)),
    isOnCall: isSamePerson(entry.onCallPerson || '', personName),
    dayAll,
    nightAll,
  };
}

// Purge any stale Workbox precaches immediately so new app versions load fresh
if (typeof caches !== 'undefined') {
  caches
    .keys()
    .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
    .catch(() => {});
}

const CLOUDFLARE_RELAY_URL = 'https://fmd-shift-flow.mehdi8705-68c.workers.dev';
const FIRESTORE_REST_URL =
  'https://firestore.googleapis.com/v1/projects/beaming-source-hcbh2/databases/ai-studio-fmdproductionshi-3f0608ec-b995-44d1-a9c8-f98c589f0e16/documents/roster_state/current';

function decodeSwFirestoreVal(val) {
  if (!val || typeof val !== 'object') return val;
  if ('stringValue' in val) return val.stringValue;
  if ('booleanValue' in val) return val.booleanValue;
  if ('integerValue' in val) return parseInt(val.integerValue, 10);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('nullValue' in val) return null;
  if ('arrayValue' in val) return (val.arrayValue && val.arrayValue.values ? val.arrayValue.values : []).map(decodeSwFirestoreVal);
  if ('mapValue' in val) {
    const out = {};
    const fields = (val.mapValue && val.mapValue.fields) || {};
    for (const k of Object.keys(fields)) out[k] = decodeSwFirestoreVal(fields[k]);
    return out;
  }
  return val;
}

let isLocalApiDead = false;

async function fetchSyncPayload() {
  const isStaticHost =
    typeof self !== 'undefined' &&
    self.location &&
    /(github\.io|netlify\.app)$/i.test(self.location.hostname || '');

  if (!isStaticHost && !isLocalApiDead) {
    try {
      const res = await fetch('./api/sync?_t=' + Date.now(), { cache: 'no-store' });
      if (res && res.ok && (res.headers.get('content-type') || '').includes('application/json')) {
        const json = await res.json();
        if (json && json.exists && json.data && Array.isArray(json.data.schedule)) {
          return json;
        }
      } else if (res && (res.status === 404 || res.status === 402)) {
        isLocalApiDead = true;
      }
    } catch {}
  }

  try {
    const res = await fetch(CLOUDFLARE_RELAY_URL + '/api/sync?_t=' + Date.now(), { cache: 'no-store' });
    if (res && res.ok && (res.headers.get('content-type') || '').includes('application/json')) {
      const json = await res.json();
      if (json && json.exists && json.data && Array.isArray(json.data.schedule)) {
        return json;
      }
    }
  } catch {}

  try {
    const res = await fetch(FIRESTORE_REST_URL, { cache: 'no-store' });
    if (res && res.ok) {
      const doc = await res.json();
      if (doc && doc.fields) {
        const data = {};
        for (const k of Object.keys(doc.fields)) {
          data[k] = decodeSwFirestoreVal(doc.fields[k]);
        }
        if (Array.isArray(data.schedule)) {
          return { exists: true, data };
        }
      }
    }
  } catch {}

  return null;
}

function getCurrentSwPersianYearMonth() {
  const tehran = new Date(Date.now() + 3.5 * 60 * 60 * 1000);
  const gy = tehran.getUTCFullYear();
  const gm = tehran.getUTCMonth() + 1;
  const gd = tehran.getUTCDate();
  const g_d_m = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
  const gy2 = gm > 2 ? gy + 1 : gy;
  let days =
    355666 +
    365 * gy +
    Math.floor((gy2 + 3) / 4) -
    Math.floor((gy2 + 99) / 100) +
    Math.floor((gy2 + 399) / 400) +
    gd +
    g_d_m[gm - 1];
  let jy = -1595 + 33 * Math.floor(days / 12053);
  days %= 12053;
  jy += 4 * Math.floor(days / 1461);
  days %= 1461;
  if (days > 365) {
    jy += Math.floor((days - 1) / 365);
    days = (days - 1) % 365;
  }
  const jm = days < 186 ? 1 + Math.floor(days / 31) : 7 + Math.floor((days - 186) / 30);
  return `${String(jy).padStart(4, '0')}/${String(jm).padStart(2, '0')}`;
}

function extractSwYearMonth(dateStr) {
  if (!dateStr) return null;
  const parts = String(dateStr)
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 1776))
    .split('/');
  if (parts.length < 2) return null;
  const y = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  if (!y || !m) return null;
  return `${String(y).padStart(4, '0')}/${String(m).padStart(2, '0')}`;
}

async function checkServerScheduleInBackground(forceCheck = false) {
  const person = (BG_STATE.selectedPerson || '').trim();
  const receiveAll = Boolean(BG_STATE.receiveAllShiftChanges);
  if (!BG_STATE.notifyOnShiftChange || (!person && !receiveAll)) return;
  try {
    const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const hasVisibleClient = clientList.some((c) => c.visibilityState === 'visible');
    // Skip background SW polling when a visible window is open (main app handles realtime sync)
    if (hasVisibleClient && !forceCheck) return;

    const json = await fetchSyncPayload();
    if (!json || !json.exists || !json.data || !Array.isArray(json.data.schedule)) return;

    const newUpdatedAt = json.data.updatedAt || '';
    const newSchedule = json.data.schedule;
    const newScheduleJson = JSON.stringify(newSchedule);

    if (!BG_STATE.lastScheduleJson) {
      BG_STATE.lastScheduleJson = newScheduleJson;
      BG_STATE.lastUpdatedAt = newUpdatedAt;
      return;
    }

    if (newScheduleJson === BG_STATE.lastScheduleJson) return;

    const oldSchedule = JSON.parse(BG_STATE.lastScheduleJson);
    BG_STATE.lastScheduleJson = newScheduleJson;
    BG_STATE.lastUpdatedAt = newUpdatedAt;

    if (hasVisibleClient) return;

    const oldMap = new Map();
    for (const item of oldSchedule) {
      if (item && item.date) oldMap.set(item.date, item);
    }

    const currentYM = getCurrentSwPersianYearMonth();

    for (const newEntry of newSchedule) {
      if (!newEntry || !newEntry.date) continue;
      const entryYM = extractSwYearMonth(newEntry.date);
      if (entryYM && entryYM < currentYM) continue;
      const oldEntry = oldMap.get(newEntry.date);
      if (!oldEntry) continue;

      let notifiedDay = false;
      let notifiedNight = false;
      let notifiedOnCall = false;

      if (person) {
        const oldR = getRoles(oldEntry, person);
        const newR = getRoles(newEntry, person);
        const newDay = newR.dayAll || [];
        const newNight = newR.nightAll || [];

        if (oldR.isDay && !newR.isDay) {
          notifiedDay = true;
          await self.registration.showNotification(
            `جابجایی/حذف از شیفت روز (${newEntry.dayName} ${newEntry.date})`,
            {
              body: `${person} عزیز، شما از شیفت روز ${newEntry.dayName} (${newEntry.date}) برداشته شدید (جایگزین: ${newDay.join(' و ') || 'نامشخص'}).`,
              icon: './pwa-192x192.png',
              badge: './pwa-192x192.png',
              dir: 'rtl',
              lang: 'fa',
              vibrate: [200, 100, 250, 100, 300],
              tag: `sw-day-rem-${newEntry.date}-${Date.now()}`,
              renotify: true,
              requireInteraction: true,
            }
          );
        } else if (!oldR.isDay && newR.isDay) {
          notifiedDay = true;
          await self.registration.showNotification(
            `ثبت شیفت روز جدید (${newEntry.dayName} ${newEntry.date})`,
            {
              body: `${person} عزیز، شما برای شیفت روز ${newEntry.dayName} (${newEntry.date}) ثبت شدید.`,
              icon: './pwa-192x192.png',
              badge: './pwa-192x192.png',
              dir: 'rtl',
              lang: 'fa',
              vibrate: [200, 100, 250, 100, 300],
              tag: `sw-day-add-${newEntry.date}-${Date.now()}`,
              renotify: true,
              requireInteraction: true,
            }
          );
        }

        if (oldR.isNight && !newR.isNight) {
          notifiedNight = true;
          await self.registration.showNotification(
            `جابجایی/حذف از شیفت شب (${newEntry.dayName} ${newEntry.date})`,
            {
              body: `${person} عزیز، شما از شیفت شب ${newEntry.dayName} (${newEntry.date}) برداشته شدید (جایگزین: ${newNight.join(' و ') || 'نامشخص'}).`,
              icon: './pwa-192x192.png',
              badge: './pwa-192x192.png',
              dir: 'rtl',
              lang: 'fa',
              vibrate: [200, 100, 250, 100, 300],
              tag: `sw-night-rem-${newEntry.date}-${Date.now()}`,
              renotify: true,
              requireInteraction: true,
            }
          );
        } else if (!oldR.isNight && newR.isNight) {
          notifiedNight = true;
          await self.registration.showNotification(
            `ثبت شیفت شب جدید (${newEntry.dayName} ${newEntry.date})`,
            {
              body: `${person} عزیز، شما برای شیفت شب ${newEntry.dayName} (${newEntry.date}) ثبت شدید.`,
              icon: './pwa-192x192.png',
              badge: './pwa-192x192.png',
              dir: 'rtl',
              lang: 'fa',
              vibrate: [200, 100, 250, 100, 300],
              tag: `sw-night-add-${newEntry.date}-${Date.now()}`,
              renotify: true,
              requireInteraction: true,
            }
          );
        }

        if (!oldR.isOnCall && newR.isOnCall) {
          notifiedOnCall = true;
          await self.registration.showNotification(
            `ثبت کشیک سرپرستی (${newEntry.dayName} ${newEntry.date})`,
            {
              body: `${person} عزیز، شما به عنوان سرپرست آنکال در تاریخ ${newEntry.date} (${newEntry.dayName}) تعیین شدید.`,
              icon: './pwa-192x192.png',
              badge: './pwa-192x192.png',
              dir: 'rtl',
              lang: 'fa',
              vibrate: [200, 100, 250, 100, 300],
              tag: `sw-sup-add-${newEntry.date}-${Date.now()}`,
              renotify: true,
              requireInteraction: true,
            }
          );
        } else if (oldR.isOnCall && !newR.isOnCall) {
          notifiedOnCall = true;
          await self.registration.showNotification(
            `تغییر سرپرست کشیک (${newEntry.dayName} ${newEntry.date})`,
            {
              body: `سرپرست کشیک تاریخ ${newEntry.date} (${newEntry.dayName}) به ${newEntry.onCallPerson || 'نامشخص'} تغییر یافت.`,
              icon: './pwa-192x192.png',
              badge: './pwa-192x192.png',
              dir: 'rtl',
              lang: 'fa',
              vibrate: [200, 100, 250, 100, 300],
              tag: `sw-sup-rem-${newEntry.date}-${Date.now()}`,
              renotify: true,
              requireInteraction: true,
            }
          );
        }
      }

      // Manager / Supervisor: also notify for ALL other shift changes across the roster
      if (receiveAll) {
        if (!notifiedDay) {
          const oldDay = splitParticipants(oldEntry.dayShiftPerson, oldEntry.extraDayPersons);
          const newDay = splitParticipants(newEntry.dayShiftPerson, newEntry.extraDayPersons);
          const removedDay = oldDay.filter((p) => !newDay.some((np) => isSamePerson(np, p)));
          const addedDay = newDay.filter((p) => !oldDay.some((op) => isSamePerson(op, p)));
          if (removedDay.length > 0 || addedDay.length > 0) {
            await self.registration.showNotification(
              `جابجایی شیفت روز (${newEntry.dayName} ${newEntry.date})`,
              {
                body: `تغییر در شیفت روز ${newEntry.dayName} (${newEntry.date}) — ${removedDay.join(' و ') || '---'} ⇄ ${addedDay.join(' و ') || '---'}`,
                icon: './pwa-192x192.png',
                badge: './pwa-192x192.png',
                dir: 'rtl',
                lang: 'fa',
                vibrate: [200, 100, 250, 100, 300],
                tag: `sw-mgr-day-${newEntry.date}-${Date.now()}`,
                renotify: true,
              }
            );
          }
        }

        if (!notifiedNight) {
          const oldNight = splitParticipants(oldEntry.nightShiftPerson, oldEntry.extraNightPersons);
          const newNight = splitParticipants(newEntry.nightShiftPerson, newEntry.extraNightPersons);
          const removedNight = oldNight.filter((p) => !newNight.some((np) => isSamePerson(np, p)));
          const addedNight = newNight.filter((p) => !oldNight.some((op) => isSamePerson(op, p)));
          if (removedNight.length > 0 || addedNight.length > 0) {
            await self.registration.showNotification(
              `جابجایی شیفت شب (${newEntry.dayName} ${newEntry.date})`,
              {
                body: `تغییر در شیفت شب ${newEntry.dayName} (${newEntry.date}) — ${removedNight.join(' و ') || '---'} ⇄ ${addedNight.join(' و ') || '---'}`,
                icon: './pwa-192x192.png',
                badge: './pwa-192x192.png',
                dir: 'rtl',
                lang: 'fa',
                vibrate: [200, 100, 250, 100, 300],
                tag: `sw-mgr-night-${newEntry.date}-${Date.now()}`,
                renotify: true,
              }
            );
          }
        }

        if (!notifiedOnCall) {
          const oldSup = String(oldEntry.onCallPerson || '').trim();
          const newSup = String(newEntry.onCallPerson || '').trim();
          if (oldSup && newSup && !isSamePerson(oldSup, newSup)) {
            await self.registration.showNotification(
              `تغییر سرپرست کشیک (${newEntry.dayName} ${newEntry.date})`,
              {
                body: `سرپرست کشیک ${newEntry.dayName} (${newEntry.date}) از ${oldSup} به ${newSup} تغییر یافت.`,
                icon: './pwa-192x192.png',
                badge: './pwa-192x192.png',
                dir: 'rtl',
                lang: 'fa',
                vibrate: [200, 100, 250, 100, 300],
                tag: `sw-mgr-sup-${newEntry.date}-${Date.now()}`,
                renotify: true,
              }
            );
          }
        }
      }
    }
  } catch (e) {
    // Ignore transient network errors in background
  }
}

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;

  if (data.type === 'SHOW_OS_NOTIFICATION') {
    const title = data.title || 'ShiftFlow FMD';
    const options = {
      body: data.body || '',
      icon: './pwa-192x192.png',
      badge: './pwa-192x192.png',
      dir: 'rtl',
      lang: 'fa',
      vibrate: [200, 100, 250, 100, 300],
      tag: data.tag || 'shiftflow-os-notif-' + Date.now(),
      renotify: true,
      requireInteraction: false,
      data: { url: './' },
    };
    event.waitUntil(self.registration.showNotification(title, options));
  } else if (data.type === 'CONFIGURE_BG_WATCHER') {
    BG_STATE.selectedPerson = (data.selectedPerson || '').trim();
    BG_STATE.receiveAllShiftChanges = Boolean(data.receiveAllShiftChanges);
    BG_STATE.notifyOnShiftChange = data.notifyOnShiftChange !== false;
    if (data.scheduleJson) {
      BG_STATE.lastScheduleJson = data.scheduleJson;
    }
    if (BG_STATE.pollingTimer) {
      clearInterval(BG_STATE.pollingTimer);
      BG_STATE.pollingTimer = null;
    }
    if (data.backgroundActiveEnabled !== false && (BG_STATE.selectedPerson || BG_STATE.receiveAllShiftChanges)) {
      const isStaticHost =
        typeof self !== 'undefined' &&
        self.location &&
        /(github\.io|netlify\.app)$/i.test(self.location.hostname || '');
      BG_STATE.pollingTimer = setInterval(checkServerScheduleInBackground, isStaticHost ? 12000 : 8000);
    }
  } else if (data.type === 'BG_HEARTBEAT_PING') {
    event.waitUntil(checkServerScheduleInBackground());
  }
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow('./');
      }
    })
  );
});
