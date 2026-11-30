import { ShiftEntry, DailyProcessMap, Personnel, ShiftSwapRequest } from '../types';
import { getTodayPersianParts, getNextJalaliDate, toPersianDigits, toEnglishDigits, jalaliToGregorian } from './persianDate';

export interface ShiftNotificationItem {
  id: string;
  timestamp: string; // ISO string
  persianTime: string;
  personName: string;
  type: 'swap_removed' | 'swap_added' | 'coworker_changed' | 'tomorrow_reminder' | 'today_reminder' | 'bioprocess_alert';
  title: string;
  message: string;
  shiftDate: string;
  shiftDayName: string;
  shiftKind: 'Day' | 'Night' | 'OnCall' | 'ExtraDay' | 'ExtraNight' | 'Off';
  read: boolean;
}

export interface UserAndroidSettings {
  selectedPerson: string;
  notifyOnShiftChange: boolean;
  notifyTomorrowShift: boolean;
  notifyTodayShift: boolean;
  notifyCoWorkerChange: boolean;
  notifyBioprocessOnShift: boolean;
  reminderHour: string; // e.g., "20:00"
  hapticEnabled: boolean;
  soundEnabled: boolean;
  wakeLockEnabled: boolean;
  highContrastMode: boolean;
  backgroundActiveEnabled: boolean;
}

export const DEFAULT_USER_ANDROID_SETTINGS: UserAndroidSettings = {
  selectedPerson: '',
  notifyOnShiftChange: true,
  notifyTomorrowShift: true,
  notifyTodayShift: true,
  notifyCoWorkerChange: true,
  notifyBioprocessOnShift: true,
  reminderHour: '20:00',
  hapticEnabled: true,
  soundEnabled: true,
  wakeLockEnabled: false,
  highContrastMode: false,
  backgroundActiveEnabled: true,
};

export const USER_SETTINGS_STORAGE_KEY = 'shiftflow_user_android_settings_v1';
export const USER_NOTIF_HISTORY_KEY = 'shiftflow_user_notif_history_v1';
export const USER_NOTIF_LAST_MONTH_KEY = 'shiftflow_user_notif_last_month_v1';
export const USER_DISMISSED_NOTIF_KEYS_KEY = 'shiftflow_user_dismissed_notifs_v1';
export const USER_LAST_SCHEDULE_SNAPSHOT_KEY = 'shiftflow_user_last_sched_snapshot_v1';
export const USER_LAST_DAILY_REMINDER_KEY = 'shiftflow_user_last_daily_reminder_v1';

/**
 * Returns current Iranian (Jalali) year/month key in normalized YYYY/MM format (e.g. "1405/09")
 */
export function getCurrentPersianYearMonth(date: Date = new Date()): string {
  const { year, month } = getTodayPersianParts(date);
  return `${year}/${month}`;
}

/**
 * Extracts normalized YYYY/MM from a Jalali date string (supports ASCII and Persian digits)
 */
export function extractYearMonthFromJalaliDate(jalaliDate: string | null | undefined): string | null {
  if (!jalaliDate) return null;
  const clean = toEnglishDigits(jalaliDate).trim();
  const parts = clean.split('/');
  if (parts.length < 2) return null;
  const y = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  if (!y || !m || m < 1 || m > 12) return null;
  return `${String(y).padStart(4, '0')}/${String(m).padStart(2, '0')}`;
}

/**
 * Deterministic fingerprint for a notification so cleared items never reappear in the same browser/app
 */
export function getNotificationFingerprint(
  item: Pick<ShiftNotificationItem, 'personName' | 'shiftDate' | 'shiftKind' | 'type' | 'message'>
): string {
  const personKey = normalizePersonNameKey(item.personName || '');
  const dateKey = toEnglishDigits(item.shiftDate || '').trim();
  return `${personKey}|${dateKey}|${item.shiftKind}|${item.type}|${(item.message || '').trim()}`;
}

/**
 * Automatically wipes notification history and old dismissed keys when a new Persian month starts
 */
export function pruneMonthlyNotificationsIfNeeded(now: Date = new Date()): string {
  const currentYM = getCurrentPersianYearMonth(now);
  if (typeof localStorage === 'undefined') return currentYM;
  try {
    const storedYM = localStorage.getItem(USER_NOTIF_LAST_MONTH_KEY);
    if (storedYM && storedYM !== currentYM) {
      // Previous Persian month ended -> clear previous month's notification history cleanly
      localStorage.setItem(USER_NOTIF_HISTORY_KEY, JSON.stringify([]));
      localStorage.removeItem(USER_DISMISSED_NOTIF_KEYS_KEY);
    }
    if (storedYM !== currentYM) {
      localStorage.setItem(USER_NOTIF_LAST_MONTH_KEY, currentYM);
    }
  } catch {}
  return currentYM;
}

export function loadDismissedNotificationKeys(): Set<string> {
  pruneMonthlyNotificationsIfNeeded();
  if (typeof localStorage === 'undefined') return new Set();
  try {
    const raw = localStorage.getItem(USER_DISMISSED_NOTIF_KEYS_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((k) => typeof k === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

export function dismissNotificationsPermanently(items: ShiftNotificationItem[]): void {
  if (typeof localStorage === 'undefined' || !items.length) return;
  try {
    const existing = loadDismissedNotificationKeys();
    for (const item of items) {
      existing.add(getNotificationFingerprint(item));
      if (item.type === 'tomorrow_reminder' || item.type === 'today_reminder') {
        existing.add(`${normalizePersonNameKey(item.personName)}|${toEnglishDigits(item.shiftDate)}|${item.type}`);
      }
    }
    const capped = Array.from(existing).slice(-500);
    localStorage.setItem(USER_DISMISSED_NOTIF_KEYS_KEY, JSON.stringify(capped));
  } catch {}
}

export function isNotificationDismissed(item: ShiftNotificationItem): boolean {
  const dismissed = loadDismissedNotificationKeys();
  if (dismissed.size === 0) return false;
  if (dismissed.has(getNotificationFingerprint(item))) return true;
  if (item.type === 'tomorrow_reminder' || item.type === 'today_reminder') {
    const remKey = `${normalizePersonNameKey(item.personName)}|${toEnglishDigits(item.shiftDate)}|${item.type}`;
    if (dismissed.has(remKey)) return true;
  }
  return false;
}

export function isNotificationFromPreviousMonth(item: ShiftNotificationItem, currentYM: string): boolean {
  const shiftYM = extractYearMonthFromJalaliDate(item.shiftDate);
  if (shiftYM && shiftYM < currentYM) {
    return true;
  }
  if (item.timestamp) {
    const tsDate = new Date(item.timestamp);
    if (!isNaN(tsDate.getTime())) {
      const tsYM = getCurrentPersianYearMonth(tsDate);
      if (tsYM < currentYM) return true;
    }
  }
  return false;
}

export function loadUserAndroidSettings(): UserAndroidSettings {
  try {
    const raw = localStorage.getItem(USER_SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_USER_ANDROID_SETTINGS;
    return { ...DEFAULT_USER_ANDROID_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return DEFAULT_USER_ANDROID_SETTINGS;
  }
}

export function saveUserAndroidSettings(settings: UserAndroidSettings): void {
  try {
    localStorage.setItem(USER_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch (e) {
    console.error('Failed to save user android settings:', e);
  }
}

export function loadNotificationHistory(): ShiftNotificationItem[] {
  const currentYM = pruneMonthlyNotificationsIfNeeded();
  try {
    const raw = localStorage.getItem(USER_NOTIF_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const dismissed = loadDismissedNotificationKeys();
    const cleaned = parsed.filter((item: ShiftNotificationItem) => {
      if (!item || typeof item !== 'object') return false;
      if (isNotificationFromPreviousMonth(item, currentYM)) return false;
      if (dismissed.has(getNotificationFingerprint(item))) return false;
      return true;
    });
    if (cleaned.length !== parsed.length) {
      localStorage.setItem(USER_NOTIF_HISTORY_KEY, JSON.stringify(cleaned.slice(0, 60)));
    }
    return cleaned;
  } catch {
    return [];
  }
}

export function saveNotificationHistory(items: ShiftNotificationItem[]): void {
  const currentYM = pruneMonthlyNotificationsIfNeeded();
  try {
    const dismissed = loadDismissedNotificationKeys();
    const cleaned = items
      .filter((item) => item && !isNotificationFromPreviousMonth(item, currentYM) && !dismissed.has(getNotificationFingerprint(item)))
      .slice(0, 60);
    localStorage.setItem(USER_NOTIF_HISTORY_KEY, JSON.stringify(cleaned));
  } catch (e) {
    console.error('Failed to save notification history:', e);
  }
}

export const MANAGER_NOTIF_OWNER_LABEL = 'مدیر سیستم';

/**
 * Checks whether the current user is logged in as Manager (مدیر) OR has selected a Supervisor (سرپرست).
 * Managers and Supervisors receive notifications for ALL shift changes (current & future months).
 * Regular shift workers only receive notifications for shifts they are directly involved in.
 */
export function isManagerOrSupervisorUser(
  selectedPerson?: string,
  personnelList?: Personnel[],
  schedule?: ShiftEntry[],
  isOwnerOverride?: boolean
): boolean {
  let isOwner = Boolean(isOwnerOverride);
  if (isOwnerOverride === undefined && typeof localStorage !== 'undefined') {
    try {
      isOwner = localStorage.getItem('shiftflow_is_owner_authenticated') === 'true';
    } catch {}
  }
  if (isOwner) return true;

  const cleanPerson = (selectedPerson || '').trim();
  if (!cleanPerson) return false;

  let staff: Personnel[] = Array.isArray(personnelList) ? personnelList : [];
  if (staff.length === 0 && typeof localStorage !== 'undefined') {
    try {
      const savedPersonnel = localStorage.getItem('shiftflow_personnel_v2');
      if (savedPersonnel) {
        const parsed = JSON.parse(savedPersonnel);
        if (Array.isArray(parsed)) staff = parsed;
      }
    } catch {}
  }

  if (
    staff.some(
      (p) =>
        p &&
        Array.isArray(p.roles) &&
        p.roles.includes('Supervisor') &&
        isSamePersonName(p.name, cleanPerson)
    )
  ) {
    return true;
  }

  if (
    Array.isArray(schedule) &&
    schedule.some((s) => s && s.onCallPerson && isSamePersonName(s.onCallPerson, cleanPerson))
  ) {
    return true;
  }

  return false;
}

/**
 * Permanently clears notification history for the active user (or all if none selected),
 * records dismissed fingerprints so cleared alerts never return, and syncs the schedule baseline.
 */
export function clearNotificationHistoryForPerson(
  personName: string,
  currentSchedule?: ShiftEntry[],
  includeManagerAlerts = false
): ShiftNotificationItem[] {
  const existing = loadNotificationHistory();
  const cleanPerson = (personName || '').trim();
  const matchesTarget = (n: ShiftNotificationItem) => {
    if (!cleanPerson) return true;
    if (isSamePersonName(n.personName, cleanPerson)) return true;
    if (includeManagerAlerts && n.personName === MANAGER_NOTIF_OWNER_LABEL) return true;
    return false;
  };
  const toClear = existing.filter(matchesTarget);
  const remaining = existing.filter((n) => !matchesTarget(n));

  if (toClear.length > 0) {
    dismissNotificationsPermanently(toClear);
  }
  saveNotificationHistory(remaining);

  if (currentSchedule && currentSchedule.length > 0 && typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(USER_LAST_SCHEDULE_SNAPSHOT_KEY, JSON.stringify(currentSchedule));
    } catch {}
  }

  return remaining;
}

/**
 * Normalizes a Persian person name so minor differences in spacing, ZWNJ, Arabic/Persian Yeh/Kaf,
 * or honorific prefixes ("مهندس", "آقای", etc.) never prevent matching a person in a shift swap.
 */
export function normalizePersonNameKey(name: string): string {
  if (!name) return '';
  return name
    .trim()
    .replace(/ي/g, 'ی')
    .replace(/ك/g, 'ک')
    .replace(/ة/g, 'ه')
    .replace(/[آأإ]/g, 'ا')
    .replace(/^(مهندس|اقای|آقای|خانم|دکتر|جناب\s*آقای|جناب)\s+/g, '')
    .replace(/[\s\u200B-\u200D\uFEFF\u00A0\-\_\.]+/g, '');
}

export function isSamePersonName(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a.trim() === b.trim()) return true;
  const ka = normalizePersonNameKey(a);
  const kb = normalizePersonNameKey(b);
  return Boolean(ka && kb && ka === kb);
}

/**
 * Splits a shift person string (e.g., "حیدری / دهقان") and combines with extraPersons array
 */
export function getDayParticipants(entry: ShiftEntry): string[] {
  const base = (entry.dayShiftPerson || '')
    .split(/[\/،,\-\+]+/)
    .map((s) => s.trim())
    .filter((s) => s && s !== 'نامشخص' && s !== '---');
  const extras = (entry.extraDayPersons || []).map((s) => s.trim()).filter(Boolean);
  return Array.from(new Set([...base, ...extras]));
}

export function getNightParticipants(entry: ShiftEntry): string[] {
  const base = (entry.nightShiftPerson || '')
    .split(/[\/،,\-\+]+/)
    .map((s) => s.trim())
    .filter((s) => s && s !== 'نامشخص' && s !== '---');
  const extras = (entry.extraNightPersons || []).map((s) => s.trim()).filter(Boolean);
  return Array.from(new Set([...base, ...extras]));
}

export function getPersonRolesInShift(
  entry: ShiftEntry,
  personName: string
): {
  isDay: boolean;
  isNight: boolean;
  isOnCall: boolean;
  dayCoWorkers: string[];
  nightCoWorkers: string[];
} {
  if (!personName) {
    return { isDay: false, isNight: false, isOnCall: false, dayCoWorkers: [], nightCoWorkers: [] };
  }
  const dayAll = getDayParticipants(entry);
  const nightAll = getNightParticipants(entry);
  const isDay = dayAll.some((p) => isSamePersonName(p, personName));
  const isNight = nightAll.some((p) => isSamePersonName(p, personName));
  const isOnCall = isSamePersonName(entry.onCallPerson || '', personName);

  return {
    isDay,
    isNight,
    isOnCall,
    dayCoWorkers: dayAll.filter((p) => !isSamePersonName(p, personName)),
    nightCoWorkers: nightAll.filter((p) => !isSamePersonName(p, personName)),
  };
}

/**
 * Play a pleasant dual-tone notification chime using Web Audio API
 */
export function playNotificationChime(enabled = true): void {
  if (!enabled || typeof window === 'undefined') return;
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;

    const osc1 = ctx.createOscillator();
    const gain1 = ctx.createGain();
    osc1.type = 'sine';
    osc1.frequency.setValueAtTime(587.33, now); // D5
    osc1.frequency.setValueAtTime(880, now + 0.14); // A5

    gain1.gain.setValueAtTime(0.001, now);
    gain1.gain.exponentialRampToValueAtTime(0.18, now + 0.03);
    gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.42);

    osc1.connect(gain1);
    gain1.connect(ctx.destination);
    osc1.start(now);
    osc1.stop(now + 0.45);
  } catch {
    // Ignore audio context restrictions
  }
}

/**
 * Trigger Android Haptic Vibration
 */
export function triggerAndroidHaptic(pattern: number | number[] = [50, 40, 70], enabled = true): void {
  if (!enabled || typeof navigator === 'undefined') return;
  try {
    if ('vibrate' in navigator) {
      navigator.vibrate(pattern);
    }
  } catch {
    // Ignore vibration errors
  }
}

interface NativeAndroidBridge {
  showNotification?: (title: string, message: string) => void;
  requestNotificationPermission?: () => void;
  hasNotificationPermission?: () => boolean;
  setBackgroundActive?: (enabled: boolean, personName: string) => void;
}

/**
 * Requests OS-level notification permission on both Native Android 13+ and Web/PWA
 */
export async function requestSystemNotificationPermission(): Promise<string> {
  if (typeof window === 'undefined') return 'unsupported';

  const win = window as unknown as { AndroidBridge?: NativeAndroidBridge };
  if (win.AndroidBridge) {
    try {
      if (typeof win.AndroidBridge.requestNotificationPermission === 'function') {
        win.AndroidBridge.requestNotificationPermission();
      }
      return 'granted';
    } catch {}
  }

  if ('serviceWorker' in navigator) {
    try {
      const existing = await navigator.serviceWorker.getRegistration();
      if (!existing) {
        await navigator.serviceWorker.register('./sw.js');
      }
    } catch {}
  }

  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission === 'granted') return 'granted';

  try {
    const perm = await Notification.requestPermission();
    return perm;
  } catch {
    return Notification.permission;
  }
}

/**
 * Syncs the selected user & schedule snapshot with the Service Worker and Native Android background monitor
 */
export async function syncBackgroundServiceWorkerState(
  settings: UserAndroidSettings,
  schedule: ShiftEntry[],
  options?: {
    receiveAllShiftChanges?: boolean;
    personnelList?: Personnel[];
    isOwner?: boolean;
    swapRequests?: ShiftSwapRequest[];
  }
): Promise<void> {
  if (typeof window === 'undefined') return;

  const isOwnerFlag =
    options?.isOwner !== undefined
      ? Boolean(options.isOwner)
      : (() => {
          try {
            return localStorage.getItem('shiftflow_is_owner_authenticated') === 'true';
          } catch {
            return false;
          }
        })();

  const receiveAllShiftChanges =
    options?.receiveAllShiftChanges !== undefined
      ? options.receiveAllShiftChanges
      : isManagerOrSupervisorUser(settings.selectedPerson, options?.personnelList, schedule, isOwnerFlag);

  const shouldWatchInBg = Boolean(
    settings.backgroundActiveEnabled && (settings.selectedPerson?.trim() || receiveAllShiftChanges || isOwnerFlag)
  );

  const win = window as unknown as { AndroidBridge?: NativeAndroidBridge };
  if (win.AndroidBridge && typeof win.AndroidBridge.setBackgroundActive === 'function') {
    try {
      win.AndroidBridge.setBackgroundActive(
        shouldWatchInBg,
        settings.selectedPerson || (receiveAllShiftChanges || isOwnerFlag ? MANAGER_NOTIF_OWNER_LABEL : '')
      );
    } catch {}
  }

  if ('serviceWorker' in navigator) {
    try {
      let reg = await navigator.serviceWorker.getRegistration();
      if (!reg) {
        reg = await navigator.serviceWorker.register('./sw.js');
      }
      const target = reg?.active || navigator.serviceWorker.controller;
      if (target) {
        target.postMessage({
          type: 'CONFIGURE_BG_WATCHER',
          selectedPerson: settings.selectedPerson,
          receiveAllShiftChanges,
          isOwner: isOwnerFlag,
          notifyOnShiftChange: settings.notifyOnShiftChange,
          backgroundActiveEnabled: settings.backgroundActiveEnabled,
          scheduleJson: JSON.stringify(schedule || []),
          ...(options?.swapRequests !== undefined
            ? { swapRequestsJson: JSON.stringify(options.swapRequests || []) }
            : {}),
        });
      }
    } catch {}
  }
}

/**
 * Dispatch native Android Notification (via AndroidBridge, ServiceWorker, or Notification API)
 * Appears directly in the phone's main OS notification drawer (نوتیفیکیشن‌های اصلی گوشی)
 */
export async function sendNativeAndroidNotification(
  title: string,
  body: string,
  tag = 'shiftflow-alert'
): Promise<boolean> {
  if (typeof window === 'undefined') return false;

  let dispatched = false;

  // 1. Check Native Android WebView Bridge first (Standalone APK)
  const win = window as unknown as { AndroidBridge?: NativeAndroidBridge };
  if (win.AndroidBridge && typeof win.AndroidBridge.showNotification === 'function') {
    try {
      if (typeof win.AndroidBridge.requestNotificationPermission === 'function') {
        win.AndroidBridge.requestNotificationPermission();
      }
      win.AndroidBridge.showNotification(title, body);
      dispatched = true;
    } catch {
      // Fallback to Web Notification
    }
  }

  // 2. Standard Web / Mobile Chrome / PWA OS Notification API (only if AndroidBridge didn't already dispatch)
  if (!dispatched && typeof Notification !== 'undefined') {
    let perm = Notification.permission;
    if (perm === 'default') {
      try {
        perm = await Notification.requestPermission();
      } catch {}
    }

    if (perm === 'granted') {
      const uniqueTag = `${tag}-${Date.now()}`;
      const notifOptions: NotificationOptions & { renotify?: boolean; vibrate?: number[] } = {
        body,
        icon: './pwa-192x192.png',
        badge: './pwa-192x192.png',
        dir: 'rtl',
        lang: 'fa',
        tag: uniqueTag,
        renotify: true,
        vibrate: [200, 100, 250, 100, 300],
      };

      if ('serviceWorker' in navigator) {
        try {
          let reg = await navigator.serviceWorker.getRegistration();
          if (!reg) {
            reg = await navigator.serviceWorker.register('./sw.js');
          }
          if (reg && 'showNotification' in reg) {
            await reg.showNotification(title, notifOptions);
            dispatched = true;
          } else if (reg && reg.active) {
            reg.active.postMessage({
              type: 'SHOW_OS_NOTIFICATION',
              title,
              body,
              tag: uniqueTag,
            });
            dispatched = true;
          }
        } catch {}
      }

      if (!dispatched) {
        try {
          new Notification(title, notifOptions);
          dispatched = true;
        } catch {}
      }
    }
  }

  return dispatched;
}

function getNowPersianTimeStr(): string {
  try {
    return new Date().toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

/**
 * Compares previous schedule and updated schedule to detect any changes affecting `selectedPerson`
 */
export function detectScheduleChangesForPerson(
  oldSchedule: ShiftEntry[],
  newSchedule: ShiftEntry[],
  selectedPerson: string,
  settings: UserAndroidSettings
): ShiftNotificationItem[] {
  if (!selectedPerson || !oldSchedule.length || !newSchedule.length) return [];

  const oldMap = new Map<string, ShiftEntry>();
  for (const item of oldSchedule) {
    oldMap.set(item.date, item);
  }

  const notifications: ShiftNotificationItem[] = [];
  const nowIso = new Date().toISOString();
  const persianTime = getNowPersianTimeStr();
  const currentYM = getCurrentPersianYearMonth();

  for (const newEntry of newSchedule) {
    const entryYM = extractYearMonthFromJalaliDate(newEntry.date);
    // Ignore historical shifts from previous Persian months
    if (entryYM && entryYM < currentYM) continue;

    const oldEntry = oldMap.get(newEntry.date);
    if (!oldEntry) continue;

    const oldRoles = getPersonRolesInShift(oldEntry, selectedPerson);
    const newRoles = getPersonRolesInShift(newEntry, selectedPerson);
    const dateFa = toPersianDigits(newEntry.date);

    // 1. Day Shift Removed or Swapped Out
    if (settings.notifyOnShiftChange && oldRoles.isDay && !newRoles.isDay) {
      const newDayNames = getDayParticipants(newEntry).join(' و ') || 'نامشخص';
      notifications.push({
        id: `chg-day-rem-${newEntry.date}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: nowIso,
        persianTime,
        personName: selectedPerson,
        type: 'swap_removed',
        title: `جابجایی/حذف از شیفت روز (${newEntry.dayName} ${dateFa})`,
        message: `${selectedPerson} عزیز، شما از شیفت روزِ ${newEntry.dayName} مورخ ${dateFa} برداشته شدید (جایگزین فعلی: ${newDayNames}).`,
        shiftDate: newEntry.date,
        shiftDayName: newEntry.dayName,
        shiftKind: 'Day',
        read: false,
      });
    }

    // 2. Day Shift Added or Assigned
    if (settings.notifyOnShiftChange && !oldRoles.isDay && newRoles.isDay) {
      const prevDayNames = getDayParticipants(oldEntry).join(' و ');
      const coWorkerText =
        newRoles.dayCoWorkers.length > 0
          ? ` (شیفت دو نفره به همراه ${newRoles.dayCoWorkers.join(' و ')})`
          : prevDayNames
          ? ` (جایگزین ${prevDayNames})`
          : '';
      notifications.push({
        id: `chg-day-add-${newEntry.date}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: nowIso,
        persianTime,
        personName: selectedPerson,
        type: 'swap_added',
        title: `ثبت شیفت روز جدید (${newEntry.dayName} ${dateFa})`,
        message: `${selectedPerson} عزیز، شما برای «شیفت روز» ${newEntry.dayName} مورخ ${dateFa} ثبت شدید${coWorkerText}.`,
        shiftDate: newEntry.date,
        shiftDayName: newEntry.dayName,
        shiftKind: 'Day',
        read: false,
      });
    }

    // 3. Night Shift Removed or Swapped Out
    if (settings.notifyOnShiftChange && oldRoles.isNight && !newRoles.isNight) {
      const newNightNames = getNightParticipants(newEntry).join(' و ') || 'نامشخص';
      notifications.push({
        id: `chg-night-rem-${newEntry.date}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: nowIso,
        persianTime,
        personName: selectedPerson,
        type: 'swap_removed',
        title: `جابجایی/حذف از شیفت شب (${newEntry.dayName} ${dateFa})`,
        message: `${selectedPerson} عزیز، شما از شیفت شبِ ${newEntry.dayName} مورخ ${dateFa} برداشته شدید (جایگزین فعلی: ${newNightNames}).`,
        shiftDate: newEntry.date,
        shiftDayName: newEntry.dayName,
        shiftKind: 'Night',
        read: false,
      });
    }

    // 4. Night Shift Added or Assigned
    if (settings.notifyOnShiftChange && !oldRoles.isNight && newRoles.isNight) {
      const prevNightNames = getNightParticipants(oldEntry).join(' و ');
      const coWorkerText =
        newRoles.nightCoWorkers.length > 0
          ? ` (شیفت دو نفره به همراه ${newRoles.nightCoWorkers.join(' و ')})`
          : prevNightNames
          ? ` (جایگزین ${prevNightNames})`
          : '';
      notifications.push({
        id: `chg-night-add-${newEntry.date}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: nowIso,
        persianTime,
        personName: selectedPerson,
        type: 'swap_added',
        title: `ثبت شیفت شب جدید (${newEntry.dayName} ${dateFa})`,
        message: `${selectedPerson} عزیز، شما برای «شیفت شب» ${newEntry.dayName} مورخ ${dateFa} ثبت شدید${coWorkerText}.`,
        shiftDate: newEntry.date,
        shiftDayName: newEntry.dayName,
        shiftKind: 'Night',
        read: false,
      });
    }

    // 5. Co-worker changed while user remains in Day shift
    if (
      settings.notifyCoWorkerChange &&
      oldRoles.isDay &&
      newRoles.isDay &&
      oldRoles.dayCoWorkers.join(',') !== newRoles.dayCoWorkers.join(',')
    ) {
      const coText =
        newRoles.dayCoWorkers.length > 0
          ? `هم‌شیفتی شما در شیفت روز ${dateFa}: ${newRoles.dayCoWorkers.join(' و ')}`
          : `شیفت روز ${dateFa} شما به حالت تک‌نفره تغییر یافت.`;
      notifications.push({
        id: `chg-day-cowork-${newEntry.date}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: nowIso,
        persianTime,
        personName: selectedPerson,
        type: 'coworker_changed',
        title: `تغییر هم‌شیفتی روز (${newEntry.dayName} ${dateFa})`,
        message: coText,
        shiftDate: newEntry.date,
        shiftDayName: newEntry.dayName,
        shiftKind: 'Day',
        read: false,
      });
    }

    // 6. Co-worker changed while user remains in Night shift
    if (
      settings.notifyCoWorkerChange &&
      oldRoles.isNight &&
      newRoles.isNight &&
      oldRoles.nightCoWorkers.join(',') !== newRoles.nightCoWorkers.join(',')
    ) {
      const coText =
        newRoles.nightCoWorkers.length > 0
          ? `هم‌شیفتی شما در شیفت شب ${dateFa}: ${newRoles.nightCoWorkers.join(' و ')}`
          : `شیفت شب ${dateFa} شما به حالت تک‌نفره تغییر یافت.`;
      notifications.push({
        id: `chg-night-cowork-${newEntry.date}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: nowIso,
        persianTime,
        personName: selectedPerson,
        type: 'coworker_changed',
        title: `تغییر هم‌شیفتی شب (${newEntry.dayName} ${dateFa})`,
        message: coText,
        shiftDate: newEntry.date,
        shiftDayName: newEntry.dayName,
        shiftKind: 'Night',
        read: false,
      });
    }

    // 7. Supervisor On-Call Changed
    if (settings.notifyOnShiftChange && !oldRoles.isOnCall && newRoles.isOnCall) {
      notifications.push({
        id: `chg-sup-add-${newEntry.date}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: nowIso,
        persianTime,
        personName: selectedPerson,
        type: 'swap_added',
        title: `ثبت کشیک سرپرستی (${newEntry.dayName} ${dateFa})`,
        message: `${selectedPerson} عزیز، شما به عنوان سرپرست آنکال در تاریخ ${dateFa} (${newEntry.dayName}) تعیین شدید.`,
        shiftDate: newEntry.date,
        shiftDayName: newEntry.dayName,
        shiftKind: 'OnCall',
        read: false,
      });
    } else if (settings.notifyOnShiftChange && oldRoles.isOnCall && !newRoles.isOnCall) {
      notifications.push({
        id: `chg-sup-rem-${newEntry.date}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: nowIso,
        persianTime,
        personName: selectedPerson,
        type: 'swap_removed',
        title: `تغییر سرپرست کشیک (${newEntry.dayName} ${dateFa})`,
        message: `سرپرست کشیک تاریخ ${dateFa} (${newEntry.dayName}) به ${newEntry.onCallPerson || 'نامشخص'} تغییر یافت.`,
        shiftDate: newEntry.date,
        shiftDayName: newEntry.dayName,
        shiftKind: 'OnCall',
        read: false,
      });
    }
  }

  return notifications;
}

/**
 * Detects shift changes based on user role:
 * - Manager (مدیر) or Supervisor (سرپرست): receives ALL shift changes across current & future months
 *   (with personalized alerts for shifts directly involving them + overview alerts for all other staff swaps).
 * - Regular Shift Worker: receives ONLY changes directly affecting `settings.selectedPerson`.
 * - Unidentified Regular Visitor: receives NO notifications.
 */
export function detectAllInvolvedScheduleChanges(
  oldSchedule: ShiftEntry[],
  newSchedule: ShiftEntry[],
  settings: UserAndroidSettings,
  options?: { receiveAllShiftChanges?: boolean; personnelList?: Personnel[]; isOwner?: boolean }
): ShiftNotificationItem[] {
  if (!oldSchedule.length || !newSchedule.length || !settings.notifyOnShiftChange) {
    return [];
  }

  const selectedPerson = (settings.selectedPerson || '').trim();
  const receiveAll =
    options?.receiveAllShiftChanges !== undefined
      ? options.receiveAllShiftChanges
      : isManagerOrSupervisorUser(selectedPerson, options?.personnelList, newSchedule, options?.isOwner);

  if (!selectedPerson && !receiveAll) {
    return [];
  }

  const personalNotifs = selectedPerson
    ? detectScheduleChangesForPerson(oldSchedule, newSchedule, selectedPerson, settings)
    : [];

  if (!receiveAll) {
    return personalNotifs;
  }

  // Manager / Supervisor: also include all other shift changes in current & future months
  const coveredKeys = new Set(personalNotifs.map((n) => `${n.shiftDate}_${n.shiftKind}`));
  const oldMap = new Map<string, ShiftEntry>();
  for (const item of oldSchedule) {
    oldMap.set(item.date, item);
  }

  const globalNotifs: ShiftNotificationItem[] = [];
  const nowIso = new Date().toISOString();
  const persianTime = getNowPersianTimeStr();
  const currentYM = getCurrentPersianYearMonth();
  const ownerLabel = selectedPerson || MANAGER_NOTIF_OWNER_LABEL;

  for (const newEntry of newSchedule) {
    const entryYM = extractYearMonthFromJalaliDate(newEntry.date);
    if (entryYM && entryYM < currentYM) continue;

    const oldEntry = oldMap.get(newEntry.date);
    if (!oldEntry) continue;

    const dateFa = toPersianDigits(newEntry.date);

    // 1. Day Shift Changes
    if (!coveredKeys.has(`${newEntry.date}_Day`)) {
      const oldDay = getDayParticipants(oldEntry);
      const newDay = getDayParticipants(newEntry);
      const removedDay = oldDay.filter((p) => !newDay.some((np) => isSamePersonName(np, p)));
      const addedDay = newDay.filter((p) => !oldDay.some((op) => isSamePersonName(op, p)));

      if (removedDay.length > 0 || addedDay.length > 0) {
        const parts: string[] = [];
        if (removedDay.length > 0 && addedDay.length > 0) {
          parts.push(`${removedDay.join(' و ')} (برداشته شد) ⇄ ${addedDay.join(' و ')} (جایگزین شد)`);
        } else if (addedDay.length > 0) {
          parts.push(`${addedDay.join(' و ')} به شیفت روز اضافه شد`);
        } else if (removedDay.length > 0) {
          parts.push(`${removedDay.join(' و ')} از شیفت روز حذف شد`);
        }

        globalNotifs.push({
          id: `mgr-day-${newEntry.date}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          timestamp: nowIso,
          persianTime,
          personName: ownerLabel,
          type: addedDay.length > 0 ? 'swap_added' : 'swap_removed',
          title: `جابجایی شیفت روز (${newEntry.dayName} ${dateFa})`,
          message: `تغییر در شیفت روز ${newEntry.dayName} مورخ ${dateFa} — ${parts.join(' | ')}`,
          shiftDate: newEntry.date,
          shiftDayName: newEntry.dayName,
          shiftKind: 'Day',
          read: false,
        });
      }
    }

    // 2. Night Shift Changes
    if (!coveredKeys.has(`${newEntry.date}_Night`)) {
      const oldNight = getNightParticipants(oldEntry);
      const newNight = getNightParticipants(newEntry);
      const removedNight = oldNight.filter((p) => !newNight.some((np) => isSamePersonName(np, p)));
      const addedNight = newNight.filter((p) => !oldNight.some((op) => isSamePersonName(op, p)));

      if (removedNight.length > 0 || addedNight.length > 0) {
        const parts: string[] = [];
        if (removedNight.length > 0 && addedNight.length > 0) {
          parts.push(`${removedNight.join(' و ')} (برداشته شد) ⇄ ${addedNight.join(' و ')} (جایگزین شد)`);
        } else if (addedNight.length > 0) {
          parts.push(`${addedNight.join(' و ')} به شیفت شب اضافه شد`);
        } else if (removedNight.length > 0) {
          parts.push(`${removedNight.join(' و ')} از شیفت شب حذف شد`);
        }

        globalNotifs.push({
          id: `mgr-night-${newEntry.date}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          timestamp: nowIso,
          persianTime,
          personName: ownerLabel,
          type: addedNight.length > 0 ? 'swap_added' : 'swap_removed',
          title: `جابجایی شیفت شب (${newEntry.dayName} ${dateFa})`,
          message: `تغییر در شیفت شب ${newEntry.dayName} مورخ ${dateFa} — ${parts.join(' | ')}`,
          shiftDate: newEntry.date,
          shiftDayName: newEntry.dayName,
          shiftKind: 'Night',
          read: false,
        });
      }
    }

    // 3. Supervisor On-Call Changes
    if (!coveredKeys.has(`${newEntry.date}_OnCall`)) {
      const oldSup = (oldEntry.onCallPerson || '').trim();
      const newSup = (newEntry.onCallPerson || '').trim();
      if (oldSup && newSup && !isSamePersonName(oldSup, newSup)) {
        globalNotifs.push({
          id: `mgr-sup-${newEntry.date}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          timestamp: nowIso,
          persianTime,
          personName: ownerLabel,
          type: 'swap_added',
          title: `تغییر سرپرست کشیک (${newEntry.dayName} ${dateFa})`,
          message: `سرپرست کشیک ${newEntry.dayName} مورخ ${dateFa} از ${oldSup} به ${newSup} تغییر یافت.`,
          shiftDate: newEntry.date,
          shiftDayName: newEntry.dayName,
          shiftKind: 'OnCall',
          read: false,
        });
      }
    }
  }

  return [...personalNotifs, ...globalNotifs];
}

const recentDispatchFingerprints = new Map<string, number>();

/**
 * Directly evaluates and dispatches OS + In-App notifications:
 * - Manager (مدیر) & Supervisor (سرپرست): notified for ALL shift changes.
 * - Regular Shift Workers: notified ONLY when their own name is selected and directly involved.
 * Includes a 3.5-second deduplication window and permanent dismissed-key filtering.
 */
export function dispatchScheduleChangeNotifications(
  oldSchedule: ShiftEntry[] | null | undefined,
  newSchedule: ShiftEntry[] | null | undefined,
  options?: { personnelList?: Personnel[]; isOwner?: boolean; skipShiftKeys?: Set<string> }
): ShiftNotificationItem[] {
  if (!oldSchedule || !newSchedule || oldSchedule.length === 0 || newSchedule.length === 0) {
    return [];
  }
  if (oldSchedule === newSchedule) return [];

  const settings = loadUserAndroidSettings();
  if (!settings.notifyOnShiftChange) {
    return [];
  }

  const detected = detectAllInvolvedScheduleChanges(oldSchedule, newSchedule, settings, options);
  if (detected.length === 0) return [];

  const nowMs = Date.now();
  // Clean up expired deduplication entries
  for (const [k, ts] of recentDispatchFingerprints.entries()) {
    if (nowMs - ts > 3500) {
      recentDispatchFingerprints.delete(k);
    }
  }

  const currentHistory = loadNotificationHistory();
  const existingHistoryFps = new Set(currentHistory.map((item) => getNotificationFingerprint(item)));
  const dismissedKeys = loadDismissedNotificationKeys();

  const freshItems = detected.filter((item) => {
    if (options?.skipShiftKeys && options.skipShiftKeys.has(`${toEnglishDigits(item.shiftDate)}_${item.shiftKind}`)) {
      return false;
    }
    const permanentFp = getNotificationFingerprint(item);
    if (dismissedKeys.has(permanentFp) || existingHistoryFps.has(permanentFp)) {
      return false;
    }
    const fp = `${item.shiftDate}_${item.shiftKind}_${item.type}_${item.message}`;
    if (recentDispatchFingerprints.has(fp)) {
      return false;
    }
    recentDispatchFingerprints.set(fp, nowMs);
    return true;
  });

  if (freshItems.length === 0) return [];

  // 1. Persist to notification history in localStorage
  const updatedHistory = [...freshItems, ...currentHistory].slice(0, 60);
  saveNotificationHistory(updatedHistory);

  try {
    localStorage.setItem(USER_LAST_SCHEDULE_SNAPSHOT_KEY, JSON.stringify(newSchedule));
  } catch {}

  // 2. Play sound & haptic vibration
  playNotificationChime(settings.soundEnabled);
  triggerAndroidHaptic([80, 50, 130], settings.hapticEnabled);

  // 3. Fire OS / Native Android notifications (staggered by 80ms so Android never coalesces rapid notifications)
  freshItems.slice(0, 4).forEach((item, idx) => {
    if (idx === 0) {
      sendNativeAndroidNotification(item.title, item.message, item.id);
    } else {
      setTimeout(() => {
        sendNativeAndroidNotification(item.title, item.message, item.id);
      }, idx * 80);
    }
  });

  // 4. Broadcast custom DOM event so UserSettingsButton immediately updates its badge, history, and live floating banner
  if (typeof window !== 'undefined') {
    try {
      window.dispatchEvent(
        new CustomEvent('shiftflow-notifications-updated', {
          detail: {
            added: freshItems,
            history: updatedHistory,
            latest: freshItems[0],
          },
        })
      );
    } catch {}
  }

  return freshItems;
}

/**
 * Returns shift keys ("YYYY/MM/DD_Day" | "YYYY/MM/DD_Night") covered by swap requests
 * that just transitioned to approved for the active user, preventing duplicate alerts
 * when schedule + swapRequests arrive in the same cloud sync payload.
 */
export function getCoveredShiftKeysFromApprovedSwaps(
  prevRequests: ShiftSwapRequest[],
  nextRequests: ShiftSwapRequest[],
  selectedPerson?: string
): Set<string> {
  const keys = new Set<string>();
  const selectedKey = normalizePersonNameKey(selectedPerson || loadUserAndroidSettings().selectedPerson || '');
  if (!selectedKey || !Array.isArray(nextRequests)) return keys;

  const prevMap = new Map<string, ShiftSwapRequest>();
  for (const r of prevRequests || []) {
    if (r?.id) prevMap.set(r.id, r);
  }

  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  const nowMs = Date.now();

  for (const req of nextRequests) {
    if (!req?.id || req.status !== 'approved') continue;
    const prev = prevMap.get(req.id);
    const transitioned = prev ? prev.status === 'pending' : Boolean(req.reviewedAt && nowMs - Date.parse(req.reviewedAt) <= sevenDaysMs);
    if (!transitioned) continue;

    const isInvolved =
      selectedKey === normalizePersonNameKey(req.requesterName) ||
      selectedKey === normalizePersonNameKey(req.targetPersonName);
    if (!isInvolved) continue;

    keys.add(`${toEnglishDigits(req.sourceDate)}_${req.sourceShiftType}`);
    if (req.requestType === 'mutual_swap' && req.targetDate && req.targetShiftType) {
      keys.add(`${toEnglishDigits(req.targetDate)}_${req.targetShiftType}`);
    }
  }

  return keys;
}

/**
 * Dispatches real-time in-app & OS notifications when Shift Swap Requests are created, approved, or rejected.
 * - New pending request: notifies Manager (`isOwner`) immediately (and target coworker).
 * - Approved / Rejected request: notifies BOTH the requester AND the target coworker
 *   (including catch-up on reopen if approved while the app was closed, deduplicated via fingerprints).
 */
export function dispatchSwapRequestNotifications(
  prevRequests: ShiftSwapRequest[],
  nextRequests: ShiftSwapRequest[],
  options?: { personnelList?: Personnel[]; schedule?: ShiftEntry[]; isOwner?: boolean }
): ShiftNotificationItem[] {
  if (!Array.isArray(nextRequests) || nextRequests.length === 0) return [];
  const settings = loadUserAndroidSettings();
  if (!settings.notifyOnShiftChange) return [];

  const selectedPerson = (settings.selectedPerson || '').trim();
  const selectedKey = normalizePersonNameKey(selectedPerson);
  const isOwnerFlag =
    options?.isOwner !== undefined
      ? Boolean(options.isOwner)
      : (() => {
          try {
            return localStorage.getItem('shiftflow_is_owner_authenticated') === 'true';
          } catch {
            return false;
          }
        })();

  if (!selectedKey && !isOwnerFlag) return [];

  const prevMap = new Map<string, ShiftSwapRequest>();
  for (const r of prevRequests || []) {
    if (r?.id) prevMap.set(r.id, r);
  }

  const nowMs = Date.now();
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  const nowIso = new Date().toISOString();
  const persianTime = getNowPersianTimeStr();
  const generated: ShiftNotificationItem[] = [];

  for (const req of nextRequests) {
    if (!req?.id) continue;
    const prev = prevMap.get(req.id);
    const reqKey = normalizePersonNameKey(req.requesterName);
    const targetKey = normalizePersonNameKey(req.targetPersonName);
    const isRequester = Boolean(selectedKey && selectedKey === reqKey);
    const isTarget = Boolean(selectedKey && selectedKey === targetKey);

    const srcShiftLabel = req.sourceShiftType === 'Day' ? 'شیفت روز' : 'شیفت شب';
    const srcDateFa = toPersianDigits(req.sourceDate);
    const swapSummary =
      req.requestType === 'mutual_swap' && req.targetDate && req.targetShiftType
        ? `تعویض ${srcShiftLabel} ${srcDateFa} (${req.requesterName}) با ${req.targetShiftType === 'Day' ? 'شیفت روز' : 'شیفت شب'} ${toPersianDigits(req.targetDate)} (${req.targetPersonName})`
        : `واگذاری ${srcShiftLabel} ${srcDateFa} از ${req.requesterName} به ${req.targetPersonName}`;

    // Case 1: New pending request -> Alert Manager (isOwner) and target coworker
    if (!prev && req.status === 'pending') {
      if (isOwnerFlag) {
        const ownerLabel = selectedPerson || MANAGER_NOTIF_OWNER_LABEL;
        generated.push({
          id: `swap-req-new-mgr-${req.id}`,
          timestamp: nowIso,
          persianTime,
          personName: ownerLabel,
          type: 'swap_added',
          title: `درخواست جدید جابه‌جایی شیفت (${req.sourceDayName} ${srcDateFa})`,
          message: `${swapSummary} ثبت شد و منتظر تأیید شماست.${req.reason ? ` توضیح: ${req.reason}` : ''}`,
          shiftDate: req.sourceDate,
          shiftDayName: req.sourceDayName,
          shiftKind: req.sourceShiftType,
          read: false,
        });
      } else if (isTarget) {
        generated.push({
          id: `swap-req-new-tgt-${req.id}`,
          timestamp: nowIso,
          persianTime,
          personName: selectedPerson,
          type: 'swap_added',
          title: `پیشنهاد جابه‌جایی شیفت از ${req.requesterName}`,
          message: `${req.requesterName} درخواست ${swapSummary} را ثبت کرد (در انتظار تأیید مدیر).`,
          shiftDate: req.sourceDate,
          shiftDayName: req.sourceDayName,
          shiftKind: req.sourceShiftType,
          read: false,
        });
      }
    }

    // Case 2: Request approved or rejected -> Notify BOTH requester and target coworker
    const isResolvedStatus = req.status === 'approved' || req.status === 'rejected';
    const justResolved =
      isResolvedStatus &&
      ((prev && prev.status === 'pending') ||
        (!prev && Boolean(req.reviewedAt && nowMs - Date.parse(req.reviewedAt) <= sevenDaysMs)));

    if (justResolved && (isRequester || isTarget)) {
      const isApproved = req.status === 'approved';
      generated.push({
        id: `swap-req-${req.status}-${req.id}`,
        timestamp: nowIso,
        persianTime,
        personName: selectedPerson,
        type: isApproved ? 'swap_added' : 'swap_removed',
        title: isApproved
          ? `تأیید جابه‌جایی شیفت (${req.sourceDayName} ${srcDateFa})`
          : `رد درخواست جابه‌جایی شیفت (${req.sourceDayName} ${srcDateFa})`,
        message: isApproved
          ? `درخواست ${swapSummary} توسط ${req.reviewedBy || 'مدیر سیستم'} تأیید شد و جدول شیفت به‌طور خودکار به‌روزرسانی گردید.`
          : `درخواست ${swapSummary} توسط ${req.reviewedBy || 'مدیر سیستم'} رد شد.${req.reviewNote ? ` توضیح: ${req.reviewNote}` : ''}`,
        shiftDate: req.sourceDate,
        shiftDayName: req.sourceDayName,
        shiftKind: req.sourceShiftType,
        read: false,
      });
    }
  }

  if (generated.length === 0) return [];

  const currentHistory = loadNotificationHistory();
  const existingFps = new Set(currentHistory.map((item) => getNotificationFingerprint(item)));
  const dismissedKeys = loadDismissedNotificationKeys();

  const freshItems = generated.filter((item) => {
    const fp = getNotificationFingerprint(item);
    return !dismissedKeys.has(fp) && !existingFps.has(fp);
  });

  if (freshItems.length === 0) return [];

  const updatedHistory = [...freshItems, ...currentHistory].slice(0, 60);
  saveNotificationHistory(updatedHistory);
  playNotificationChime(settings.soundEnabled);
  triggerAndroidHaptic([80, 50, 120], settings.hapticEnabled);

  freshItems.slice(0, 3).forEach((item, idx) => {
    if (idx === 0) {
      sendNativeAndroidNotification(item.title, item.message, item.id);
    } else {
      setTimeout(() => {
        sendNativeAndroidNotification(item.title, item.message, item.id);
      }, idx * 80);
    }
  });

  if (typeof window !== 'undefined') {
    try {
      window.dispatchEvent(
        new CustomEvent('shiftflow-notifications-updated', {
          detail: {
            added: freshItems,
            history: updatedHistory,
            latest: freshItems[0],
          },
        })
      );
    } catch {}
  }

  return freshItems;
}

/**
 * Generates a rich Tomorrow / Today Shift Reminder notification for `selectedPerson`
 */
export function buildDailyShiftReminder(
  schedule: ShiftEntry[],
  selectedPerson: string,
  dailyProcesses?: DailyProcessMap,
  includeBioprocess = true
): {
  todayEntry: ShiftEntry | null;
  tomorrowEntry: ShiftEntry | null;
  nextUpcomingShift: { entry: ShiftEntry; roleLabel: string; daysUntil: number } | null;
  notification: ShiftNotificationItem | null;
} {
  if (!selectedPerson || !schedule.length) {
    return { todayEntry: null, tomorrowEntry: null, nextUpcomingShift: null, notification: null };
  }

  const todayParts = getTodayPersianParts();
  const norm = (d: string) => d.split('/').map((p) => p.padStart(2, '0')).join('/');
  let todayStr = `${todayParts.year}/${todayParts.month}/${todayParts.day}`;

  // If todayStr is not inside schedule (e.g. testing outside the 4-month window), fallback to a representative active date in Aban 1405
  const hasToday = schedule.some((s) => norm(s.date) === norm(todayStr));
  if (!hasToday) {
    const abanFirst = schedule.find((s) => s.date.startsWith('1405/08'));
    todayStr = abanFirst ? abanFirst.date : schedule[0].date;
  }

  const tomorrowStr = getNextJalaliDate(todayStr, 1);
  const todayEntry = schedule.find((s) => norm(s.date) === norm(todayStr)) || null;
  const tomorrowEntry = schedule.find((s) => norm(s.date) === norm(tomorrowStr)) || null;

  // Find next upcoming shift starting from today
  const sorted = [...schedule].sort((a, b) => norm(a.date).localeCompare(norm(b.date)));
  const startIdx = Math.max(0, sorted.findIndex((s) => norm(s.date) >= norm(todayStr)));
  let nextUpcomingShift: { entry: ShiftEntry; roleLabel: string; daysUntil: number } | null = null;

  for (let i = startIdx; i < sorted.length; i++) {
    const item = sorted[i];
    const r = getPersonRolesInShift(item, selectedPerson);
    if (r.isDay || r.isNight || r.isOnCall) {
      const labels: string[] = [];
      if (r.isDay) {
        labels.push(
          r.dayCoWorkers.length > 0
            ? `شیفت روز (دو نفره با ${r.dayCoWorkers.join(' و ')})`
            : 'شیفت روز'
        );
      }
      if (r.isNight) {
        labels.push(
          r.nightCoWorkers.length > 0
            ? `شیفت شب (دو نفره با ${r.nightCoWorkers.join(' و ')})`
            : 'شیفت شب'
        );
      }
      if (r.isOnCall && !r.isDay && !r.isNight) {
        labels.push('سرپرست آنکال');
      }
      nextUpcomingShift = {
        entry: item,
        roleLabel: labels.join(' + '),
        daysUntil: i - startIdx,
      };
      break;
    }
  }

  const nowIso = new Date().toISOString();
  const persianTime = getNowPersianTimeStr();

  if (tomorrowEntry) {
    const tomRoles = getPersonRolesInShift(tomorrowEntry, selectedPerson);
    const tomDateFa = toPersianDigits(tomorrowEntry.date);
    const tasks = includeBioprocess && dailyProcesses ? dailyProcesses[tomorrowEntry.date] || [] : [];
    const taskSummary =
      tasks.length > 0
        ? ` | پروسه‌های فردا: ${tasks.map((t) => t.title).slice(0, 2).join('، ')}`
        : '';

    if (tomRoles.isDay || tomRoles.isNight) {
      const shiftTypeStr =
        tomRoles.isDay && tomRoles.isNight
          ? 'شیفت روز و شب'
          : tomRoles.isDay
          ? 'شیفت روز'
          : 'شیفت شب';
      const coWorkers = tomRoles.isDay ? tomRoles.dayCoWorkers : tomRoles.nightCoWorkers;
      const coText = coWorkers.length > 0 ? ` (به همراه ${coWorkers.join(' و ')})` : '';

      return {
        todayEntry,
        tomorrowEntry,
        nextUpcomingShift,
        notification: {
          id: `rem-tom-${tomorrowEntry.date}-${Date.now()}`,
          timestamp: nowIso,
          persianTime,
          personName: selectedPerson,
          type: 'tomorrow_reminder',
          title: `یادآور شیفت فردا (${tomorrowEntry.dayName} ${tomDateFa})`,
          message: `${selectedPerson} عزیز، فردا (${tomorrowEntry.dayName} ${tomDateFa}) شما «${shiftTypeStr}» هستید${coText}${taskSummary}.`,
          shiftDate: tomorrowEntry.date,
          shiftDayName: tomorrowEntry.dayName,
          shiftKind: tomRoles.isDay ? 'Day' : 'Night',
          read: false,
        },
      };
    } else {
      const nextText = nextUpcomingShift
        ? ` اولین شیفت بعدی شما: ${nextUpcomingShift.entry.dayName} ${toPersianDigits(nextUpcomingShift.entry.date)} (${nextUpcomingShift.roleLabel}).`
        : '';
      return {
        todayEntry,
        tomorrowEntry,
        nextUpcomingShift,
        notification: {
          id: `rem-off-${tomorrowEntry.date}-${Date.now()}`,
          timestamp: nowIso,
          persianTime,
          personName: selectedPerson,
          type: 'tomorrow_reminder',
          title: `وضعیت شیفت فردا (${tomorrowEntry.dayName} ${tomDateFa})`,
          message: `${selectedPerson} عزیز، فردا (${tomorrowEntry.dayName} ${tomDateFa}) شما شیفت ندارید (استراحت / OFF).${nextText}`,
          shiftDate: tomorrowEntry.date,
          shiftDayName: tomorrowEntry.dayName,
          shiftKind: 'Off',
          read: false,
        },
      };
    }
  }

  return { todayEntry, tomorrowEntry, nextUpcomingShift, notification: null };
}

/**
 * Generates an Android-compatible .ics Calendar file for all shifts of `selectedPerson` in a given month/schedule
 */
export function generatePersonalShiftICS(
  schedule: ShiftEntry[],
  selectedPerson: string,
  dailyProcesses?: DailyProcessMap
): string {
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//ShiftFlow FMD//Persian Shift Calendar//FA',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:شیفت‌های ${selectedPerson} - ShiftFlow FMD`,
    'X-WR-TIMEZONE:Asia/Tehran',
  ];

  const pad2 = (n: number) => String(n).padStart(2, '0');
  const formatIcsDate = (y: number, m: number, d: number, hr: number, min: number) =>
    `${y}${pad2(m)}${pad2(d)}T${pad2(hr)}${pad2(min)}00`;

  for (const entry of schedule) {
    const roles = getPersonRolesInShift(entry, selectedPerson);
    if (!roles.isDay && !roles.isNight) continue;

    const parts = entry.date.split('/').map((n) => parseInt(n, 10));
    if (parts.length !== 3 || parts.some(isNaN)) continue;

    const [jy, jm, jd] = parts;
    const { gy, gm, gd } = jalaliToGregorian(jy, jm, jd);
    const tasks = dailyProcesses ? dailyProcesses[entry.date] || [] : [];
    const taskDesc =
      tasks.length > 0
        ? `\\nپروسه‌های تولید: ${tasks.map((t) => t.title).join('، ')}`
        : '';

    if (roles.isDay) {
      const co = roles.dayCoWorkers.length > 0 ? ` (همراه: ${roles.dayCoWorkers.join('، ')})` : '';
      lines.push(
        'BEGIN:VEVENT',
        `UID:shiftflow-day-${entry.date.replace(/\//g, '')}-${selectedPerson}@fmd.ir`,
        `DTSTART:${formatIcsDate(gy, gm, gd, 7, 30)}`,
        `DTEND:${formatIcsDate(gy, gm, gd, 18, 30)}`,
        `SUMMARY:☀️ شیفت روز تولید FMD — ${selectedPerson}${co}`,
        `DESCRIPTION:تاریخ شمسی: ${entry.dayName} ${toPersianDigits(entry.date)}\\nسرپرست: ${entry.onCallPerson || '---'}${taskDesc}`,
        'BEGIN:VALARM',
        'TRIGGER:-PT12H',
        'ACTION:DISPLAY',
        `DESCRIPTION:یادآوری: فردا شیفت روز هستید (${entry.dayName} ${toPersianDigits(entry.date)})`,
        'END:VALARM',
        'BEGIN:VALARM',
        'TRIGGER:-PT90M',
        'ACTION:DISPLAY',
        `DESCRIPTION:شروع شیفت روز تا ۹۰ دقیقه دیگر (${selectedPerson})`,
        'END:VALARM',
        'END:VEVENT'
      );
    }

    if (roles.isNight) {
      const co = roles.nightCoWorkers.length > 0 ? ` (همراه: ${roles.nightCoWorkers.join('، ')})` : '';
      lines.push(
        'BEGIN:VEVENT',
        `UID:shiftflow-night-${entry.date.replace(/\//g, '')}-${selectedPerson}@fmd.ir`,
        `DTSTART:${formatIcsDate(gy, gm, gd, 18, 30)}`,
        `DTEND:${formatIcsDate(gy, gm, gd, 23, 59)}`,
        `SUMMARY:🌙 شیفت شب تولید FMD — ${selectedPerson}${co}`,
        `DESCRIPTION:تاریخ شمسی: ${entry.dayName} ${toPersianDigits(entry.date)}\\nسرپرست: ${entry.onCallPerson || '---'}${taskDesc}`,
        'BEGIN:VALARM',
        'TRIGGER:-PT8H',
        'ACTION:DISPLAY',
        `DESCRIPTION:یادآوری: امشب شیفت شب هستید (${entry.dayName} ${toPersianDigits(entry.date)})`,
        'END:VALARM',
        'END:VEVENT'
      );
    }
  }

  lines.push('END:VCALENDAR');
  return lines.join('\r\n');
}
