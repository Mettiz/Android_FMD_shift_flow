import { ShiftEntry, ShiftSwapRequest } from '../types';
import { getNextJalaliDate, toEnglishDigits, toPersianDigits } from './persianDate';

export type ShiftConflictSeverity = 'critical' | 'warning';

export type ShiftConflictCode =
  | 'SAME_DAY_DOUBLE'          // شیفت روز و شب هم‌زمان در یک روز (۲۴ ساعت پیوسته)
  | 'NIGHT_TO_NEXT_DAY'        // شیفت شب و بلافاصله شیفت روز فردا (بدون استراحت - ۲۴ ساعت)
  | 'CONSECUTIVE_NIGHTS'       // دو شیفت شب پشت‌سرهم (خستگی شدید)
  | 'EVERY_OTHER_NIGHT'        // شیفت شب یک‌شب‌درمیان (خستگی انباشته)
  | 'THREE_CONSECUTIVE_DAYS';  // سه روز متوالی شیفت بدون استراحت

export interface ShiftConflictIssue {
  id: string;
  code: ShiftConflictCode;
  severity: ShiftConflictSeverity;
  personName: string;
  dates: string[]; // Normalized Jalali YYYY/MM/DD
  title: string;
  description: string;
}

function normalizeDateKey(dateStr: string): string {
  const parts = toEnglishDigits(dateStr || '').trim().split('/');
  if (parts.length !== 3) return toEnglishDigits(dateStr || '').trim();
  return `${parts[0].padStart(4, '0')}/${parts[1].padStart(2, '0')}/${parts[2].padStart(2, '0')}`;
}

function normalizePerson(name?: string): string {
  return (name || '')
    .trim()
    .replace(/ي/g, 'ی')
    .replace(/ك/g, 'ک')
    .replace(/\s+/g, ' ');
}

function isRealPerson(name?: string): boolean {
  const n = normalizePerson(name);
  return Boolean(n && n !== 'نامشخص' && n !== '-' && n !== '—');
}

function getDayShiftPeople(entry?: ShiftEntry): string[] {
  if (!entry) return [];
  const list: string[] = [];
  if (isRealPerson(entry.dayShiftPerson)) list.push(entry.dayShiftPerson.trim());
  if (Array.isArray(entry.extraDayPersons)) {
    for (const p of entry.extraDayPersons) {
      if (isRealPerson(p) && !list.some((x) => normalizePerson(x) === normalizePerson(p))) {
        list.push(p.trim());
      }
    }
  }
  return list;
}

function getNightShiftPeople(entry?: ShiftEntry): string[] {
  if (!entry) return [];
  const list: string[] = [];
  if (isRealPerson(entry.nightShiftPerson)) list.push(entry.nightShiftPerson.trim());
  if (Array.isArray(entry.extraNightPersons)) {
    for (const p of entry.extraNightPersons) {
      if (isRealPerson(p) && !list.some((x) => normalizePerson(x) === normalizePerson(p))) {
        list.push(p.trim());
      }
    }
  }
  return list;
}

function hasPersonInList(list: string[], targetNorm: string): boolean {
  return list.some((p) => normalizePerson(p) === targetNorm);
}

/**
 * Checks conflict & fatigue issues across a given set of dates (and their immediate neighbors)
 * for the specified personnel (or all personnel involved on those dates).
 */
export function detectShiftConflictsAroundDates(
  schedule: ShiftEntry[],
  focusDates: string[],
  focusPersons?: string[]
): ShiftConflictIssue[] {
  if (!Array.isArray(schedule) || schedule.length === 0 || focusDates.length === 0) {
    return [];
  }

  const byDate = new Map<string, ShiftEntry>();
  for (const entry of schedule) {
    if (entry?.date) {
      byDate.set(normalizeDateKey(entry.date), entry);
    }
  }

  // Expand dates by -2..+2 to properly catch adjacent night->day, consecutive nights, and 3-day streaks
  const dateWindowSet = new Set<string>();
  for (const raw of focusDates) {
    const norm = normalizeDateKey(raw);
    if (!norm) continue;
    for (let offset = -2; offset <= 2; offset++) {
      dateWindowSet.add(normalizeDateKey(getNextJalaliDate(norm, offset)));
    }
  }

  const personFilterSet =
    focusPersons && focusPersons.length > 0
      ? new Set(focusPersons.filter(isRealPerson).map(normalizePerson))
      : null;

  const issuesMap = new Map<string, ShiftConflictIssue>();

  const addIssue = (issue: ShiftConflictIssue) => {
    if (!issuesMap.has(issue.id)) {
      issuesMap.set(issue.id, issue);
    }
  };

  for (const dateKey of dateWindowSet) {
    const entry = byDate.get(dateKey);
    if (!entry) continue;

    const dayPeople = getDayShiftPeople(entry);
    const nightPeople = getNightShiftPeople(entry);

    const nextDateKey = normalizeDateKey(getNextJalaliDate(dateKey, 1));
    const nextEntry = byDate.get(nextDateKey);
    const nextDayPeople = getDayShiftPeople(nextEntry);
    const nextNightPeople = getNightShiftPeople(nextEntry);

    const next2DateKey = normalizeDateKey(getNextJalaliDate(dateKey, 2));
    const next2Entry = byDate.get(next2DateKey);

    // 1. SAME_DAY_DOUBLE: Same person in both Day & Night shift on the same day
    for (const person of dayPeople) {
      const pNorm = normalizePerson(person);
      if (personFilterSet && !personFilterSet.has(pNorm)) continue;
      if (hasPersonInList(nightPeople, pNorm)) {
        const id = `SAME_DAY_DOUBLE|${pNorm}|${dateKey}`;
        addIssue({
          id,
          code: 'SAME_DAY_DOUBLE',
          severity: 'critical',
          personName: person,
          dates: [dateKey],
          title: 'تداخل شیفت روز و شب در یک روز (۲۴ ساعته)',
          description: `${person} در تاریخ ${toPersianDigits(dateKey)} (${entry.dayName}) هم‌زمان در هر دو شیفت روز و شب قرار گرفته است.`,
        });
      }
    }

    // 2. NIGHT_TO_NEXT_DAY: Night shift on Day D followed immediately by Day shift on Day D+1
    if (nextEntry) {
      for (const person of nightPeople) {
        const pNorm = normalizePerson(person);
        if (personFilterSet && !personFilterSet.has(pNorm)) continue;
        if (hasPersonInList(nextDayPeople, pNorm)) {
          const id = `NIGHT_TO_NEXT_DAY|${pNorm}|${dateKey}|${nextDateKey}`;
          addIssue({
            id,
            code: 'NIGHT_TO_NEXT_DAY',
            severity: 'critical',
            personName: person,
            dates: [dateKey, nextDateKey],
            title: 'شیفت پشت‌سرهم بدون استراحت (شب ← روز فردا)',
            description: `${person} پس از شیفت شب ${toPersianDigits(dateKey)} (${entry.dayName}) بلافاصله در شیفت روز ${toPersianDigits(nextDateKey)} (${nextEntry.dayName}) بدون استراحت چیده شده است.`,
          });
        }
      }

      // 3. CONSECUTIVE_NIGHTS: Night shift on Day D and Night shift on Day D+1
      for (const person of nightPeople) {
        const pNorm = normalizePerson(person);
        if (personFilterSet && !personFilterSet.has(pNorm)) continue;
        if (hasPersonInList(nextNightPeople, pNorm)) {
          const id = `CONSECUTIVE_NIGHTS|${pNorm}|${dateKey}|${nextDateKey}`;
          addIssue({
            id,
            code: 'CONSECUTIVE_NIGHTS',
            severity: 'warning',
            personName: person,
            dates: [dateKey, nextDateKey],
            title: 'دو شیفت شب متوالی (خستگی کاری)',
            description: `${person} دو شب پشت‌سرهم در تاریخ‌های ${toPersianDigits(dateKey)} و ${toPersianDigits(nextDateKey)} شیفت شب دارد.`,
          });
        }
      }
    }

    // 4. EVERY_OTHER_NIGHT: Night shift on Day D and Night shift on Day D+2
    if (next2Entry) {
      const next2NightPeople = getNightShiftPeople(next2Entry);
      for (const person of nightPeople) {
        const pNorm = normalizePerson(person);
        if (personFilterSet && !personFilterSet.has(pNorm)) continue;
        if (hasPersonInList(next2NightPeople, pNorm)) {
          const id = `EVERY_OTHER_NIGHT|${pNorm}|${dateKey}|${next2DateKey}`;
          addIssue({
            id,
            code: 'EVERY_OTHER_NIGHT',
            severity: 'warning',
            personName: person,
            dates: [dateKey, next2DateKey],
            title: 'شیفت شب یک‌شب‌درمیان (خستگی انباشته)',
            description: `${person} در تاریخ‌های ${toPersianDigits(dateKey)} و ${toPersianDigits(next2DateKey)} یک‌شب‌درمیان شیفت شب دارد.`,
          });
        }
      }
    }

    // 5. THREE_CONSECUTIVE_DAYS: Assigned shifts on 3 consecutive days (D, D+1, D+2)
    if (nextEntry && next2Entry) {
      const d0People = [...dayPeople, ...nightPeople];
      const d1People = [...nextDayPeople, ...nextNightPeople];
      const d2People = [...getDayShiftPeople(next2Entry), ...getNightShiftPeople(next2Entry)];
      const seenD0 = new Set<string>();

      for (const person of d0People) {
        const pNorm = normalizePerson(person);
        if (seenD0.has(pNorm)) continue;
        seenD0.add(pNorm);
        if (personFilterSet && !personFilterSet.has(pNorm)) continue;

        if (hasPersonInList(d1People, pNorm) && hasPersonInList(d2People, pNorm)) {
          const id = `THREE_CONSECUTIVE_DAYS|${pNorm}|${dateKey}|${next2DateKey}`;
          addIssue({
            id,
            code: 'THREE_CONSECUTIVE_DAYS',
            severity: 'warning',
            personName: person,
            dates: [dateKey, nextDateKey, next2DateKey],
            title: 'سه روز شیفت متوالی بدون روز استراحت',
            description: `${person} سه روز پیاپی (${toPersianDigits(dateKey)} تا ${toPersianDigits(next2DateKey)}) در برنامه شیفت قرار دارد.`,
          });
        }
      }
    }
  }

  // Sort critical first, then by date
  return Array.from(issuesMap.values()).sort((a, b) => {
    if (a.severity !== b.severity) {
      return a.severity === 'critical' ? -1 : 1;
    }
    return (a.dates[0] || '').localeCompare(b.dates[0] || '');
  });
}

/**
 * Compares prevSchedule vs nextSchedule and returns ONLY the NEW conflicts/fatigue issues
 * introduced by this specific edit (so unrelated pre-existing rows don't block unrelated edits).
 */
export function detectNewConflictsFromChange(
  prevSchedule: ShiftEntry[],
  nextSchedule: ShiftEntry[]
): ShiftConflictIssue[] {
  const prevByDate = new Map<string, ShiftEntry>();
  for (const e of prevSchedule) {
    if (e?.date) prevByDate.set(normalizeDateKey(e.date), e);
  }

  const changedDates: string[] = [];
  const touchedPersons = new Set<string>();

  for (const nextEntry of nextSchedule) {
    if (!nextEntry?.date) continue;
    const key = normalizeDateKey(nextEntry.date);
    const prevEntry = prevByDate.get(key);
    const prevDay = getDayShiftPeople(prevEntry);
    const nextDay = getDayShiftPeople(nextEntry);
    const prevNight = getNightShiftPeople(prevEntry);
    const nextNight = getNightShiftPeople(nextEntry);

    const dayChanged =
      prevDay.length !== nextDay.length ||
      prevDay.some((p, i) => normalizePerson(p) !== normalizePerson(nextDay[i]));
    const nightChanged =
      prevNight.length !== nextNight.length ||
      prevNight.some((p, i) => normalizePerson(p) !== normalizePerson(nextNight[i]));

    if (dayChanged || nightChanged) {
      changedDates.push(key);
      for (const p of [...nextDay, ...nextNight]) {
        if (isRealPerson(p)) touchedPersons.add(p);
      }
    }
  }

  if (changedDates.length === 0 || touchedPersons.size === 0) {
    return [];
  }

  const personList = Array.from(touchedPersons);
  const prevIssues = new Set(
    detectShiftConflictsAroundDates(prevSchedule, changedDates, personList).map((i) => i.id)
  );
  const nextIssues = detectShiftConflictsAroundDates(nextSchedule, changedDates, personList);

  return nextIssues.filter((issue) => !prevIssues.has(issue.id));
}

/**
 * Applies a ShiftSwapRequest cleanly onto a schedule copy (without mutating the input),
 * supporting both primary slots and extraDayPersons / extraNightPersons, while preserving
 * originalDayShiftPerson / originalNightShiftPerson swap history.
 */
export function applySwapRequestToSchedule(
  schedule: ShiftEntry[],
  req: Pick<
    ShiftSwapRequest,
    | 'requestType'
    | 'requesterName'
    | 'targetPersonName'
    | 'sourceDate'
    | 'sourceShiftType'
    | 'targetDate'
    | 'targetShiftType'
  >
): { nextSchedule: ShiftEntry[]; applied: boolean; error?: string } {
  const sourceKey = normalizeDateKey(req.sourceDate);
  const requesterNorm = normalizePerson(req.requesterName);
  const targetNorm = normalizePerson(req.targetPersonName);

  if (!sourceKey || !isRealPerson(req.requesterName) || !isRealPerson(req.targetPersonName)) {
    return { nextSchedule: schedule, applied: false, error: 'اطلاعات درخواست ناقص است.' };
  }
  if (requesterNorm === targetNorm) {
    return { nextSchedule: schedule, applied: false, error: 'کارشناس مبدأ و مقصد نمی‌توانند یکسان باشند.' };
  }

  const replacePersonInSlot = (
    entry: ShiftEntry,
    shiftType: 'Day' | 'Night',
    fromName: string,
    toName: string
  ): { updated: ShiftEntry; found: boolean } => {
    const fromNorm = normalizePerson(fromName);
    const toNorm = normalizePerson(toName);

    if (shiftType === 'Day') {
      if (normalizePerson(entry.dayShiftPerson) === fromNorm) {
        const cleanedExtras = entry.extraDayPersons
          ? entry.extraDayPersons.filter((p) => normalizePerson(p) !== toNorm)
          : undefined;
        return {
          found: true,
          updated: {
            ...entry,
            originalDayShiftPerson: entry.originalDayShiftPerson || entry.dayShiftPerson,
            dayShiftPerson: toName,
            ...(cleanedExtras ? { extraDayPersons: cleanedExtras } : {}),
          },
        };
      }
      if (entry.extraDayPersons?.some((p) => normalizePerson(p) === fromNorm)) {
        const updatedExtras = Array.from(
          new Set(
            entry.extraDayPersons
              .map((p) => (normalizePerson(p) === fromNorm ? toName : p))
              .filter((p) => normalizePerson(p) !== normalizePerson(entry.dayShiftPerson))
          )
        );
        return {
          found: true,
          updated: {
            ...entry,
            extraDayPersons: updatedExtras,
          },
        };
      }
      return { found: false, updated: entry };
    } else {
      if (normalizePerson(entry.nightShiftPerson) === fromNorm) {
        const cleanedExtras = entry.extraNightPersons
          ? entry.extraNightPersons.filter((p) => normalizePerson(p) !== toNorm)
          : undefined;
        return {
          found: true,
          updated: {
            ...entry,
            originalNightShiftPerson: entry.originalNightShiftPerson || entry.nightShiftPerson,
            nightShiftPerson: toName,
            ...(cleanedExtras ? { extraNightPersons: cleanedExtras } : {}),
          },
        };
      }
      if (entry.extraNightPersons?.some((p) => normalizePerson(p) === fromNorm)) {
        const updatedExtras = Array.from(
          new Set(
            entry.extraNightPersons
              .map((p) => (normalizePerson(p) === fromNorm ? toName : p))
              .filter((p) => normalizePerson(p) !== normalizePerson(entry.nightShiftPerson))
          )
        );
        return {
          found: true,
          updated: {
            ...entry,
            extraNightPersons: updatedExtras,
          },
        };
      }
      return { found: false, updated: entry };
    }
  };

  let sourceFound = false;
  let targetFound = req.requestType !== 'mutual_swap';
  const targetKey = req.targetDate ? normalizeDateKey(req.targetDate) : '';

  const nextSchedule = schedule.map((entry) => {
    let working = entry;
    const entryKey = normalizeDateKey(entry.date);

    // Handle mutual swap on the exact same date & different shift types cleanly
    if (
      req.requestType === 'mutual_swap' &&
      targetKey &&
      entryKey === sourceKey &&
      entryKey === targetKey &&
      req.targetShiftType
    ) {
      const r1 = replacePersonInSlot(working, req.sourceShiftType, req.requesterName, req.targetPersonName);
      if (r1.found) {
        sourceFound = true;
        working = r1.updated;
      }
      const r2 = replacePersonInSlot(working, req.targetShiftType, req.targetPersonName, req.requesterName);
      if (r2.found) {
        targetFound = true;
        working = r2.updated;
      }
      return working;
    }

    if (entryKey === sourceKey) {
      const r1 = replacePersonInSlot(working, req.sourceShiftType, req.requesterName, req.targetPersonName);
      if (r1.found) {
        sourceFound = true;
        working = r1.updated;
      }
    }

    if (req.requestType === 'mutual_swap' && targetKey && req.targetShiftType && entryKey === targetKey) {
      const r2 = replacePersonInSlot(working, req.targetShiftType, req.targetPersonName, req.requesterName);
      if (r2.found) {
        targetFound = true;
        working = r2.updated;
      }
    }

    return working;
  });

  if (!sourceFound) {
    return {
      nextSchedule: schedule,
      applied: false,
      error: `شیفت ${req.sourceShiftType === 'Day' ? 'روز' : 'شب'} ${req.requesterName} در تاریخ ${toPersianDigits(req.sourceDate)} در جدول پیدا نشد (ممکن است قبلاً تغییر کرده باشد).`,
    };
  }
  if (!targetFound) {
    return {
      nextSchedule: schedule,
      applied: false,
      error: `شیفت ${req.targetShiftType === 'Day' ? 'روز' : 'شب'} ${req.targetPersonName} در تاریخ ${toPersianDigits(req.targetDate || '')} در جدول پیدا نشد (ممکن است قبلاً تغییر کرده باشد).`,
    };
  }

  return { nextSchedule, applied: true };
}
