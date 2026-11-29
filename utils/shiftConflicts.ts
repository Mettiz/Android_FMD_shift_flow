import { ShiftEntry } from '../types';
import { getNextJalaliDate, toEnglishDigits, toPersianDigits } from './persianDate';

export type ShiftConflictCode =
  | 'SAME_DAY_DOUBLE'
  | 'PREV_NIGHT_TO_DAY'
  | 'NIGHT_TO_NEXT_DAY'
  | 'CONSECUTIVE_NIGHTS'
  | 'AUTO_ROTATION_DOUBLE_D2';

export interface ShiftConflict {
  code: ShiftConflictCode;
  severity: 'critical' | 'warning';
  personName: string;
  date: string;
  shiftType: 'Day' | 'Night';
  relatedDate: string;
  relatedShiftType: 'Day' | 'Night';
  shortLabel: string;
  message: string;
}

export const normalizeJalaliDateKey = (dateStr: string): string => {
  const parts = toEnglishDigits(dateStr || '').trim().split('/');
  if (parts.length !== 3) return (dateStr || '').trim();
  return `${parts[0]}/${parts[1].padStart(2, '0')}/${parts[2].padStart(2, '0')}`;
};

const isRealPerson = (name?: string | null): name is string => {
  const clean = (name || '').trim();
  return Boolean(clean && clean !== 'نامشخص' && clean !== '-');
};

const getDayPersons = (entry?: ShiftEntry): string[] => {
  if (!entry) return [];
  return [entry.dayShiftPerson, ...(entry.extraDayPersons || [])].filter(isRealPerson);
};

const getNightPersons = (entry?: ShiftEntry): string[] => {
  if (!entry) return [];
  return [entry.nightShiftPerson, ...(entry.extraNightPersons || [])].filter(isRealPerson);
};

const buildScheduleDateMap = (schedule: ShiftEntry[]): Map<string, ShiftEntry> => {
  const map = new Map<string, ShiftEntry>();
  for (const entry of schedule) {
    if (entry?.date) {
      map.set(normalizeJalaliDateKey(entry.date), entry);
    }
  }
  return map;
};

/**
 * Checks if assigning `personName` to `(targetDate, shiftType)` causes any consecutive-shift
 * or fatigue conflict against the full schedule (including cross-month boundaries and optional
 * automatic Night -> +2 Day rotation side effects).
 */
export function checkAssignmentConflicts(
  fullSchedule: ShiftEntry[],
  targetDate: string,
  shiftType: 'Day' | 'Night',
  personName: string,
  options?: { checkAutoRotation?: boolean }
): ShiftConflict[] {
  if (!isRealPerson(personName) || !targetDate) return [];

  const checkAutoRotation = options?.checkAutoRotation ?? true;
  const dateMap = buildScheduleDateMap(fullSchedule);
  const normDate = normalizeJalaliDateKey(targetDate);
  const prevDate = normalizeJalaliDateKey(getNextJalaliDate(normDate, -1));
  const nextDate = normalizeJalaliDateKey(getNextJalaliDate(normDate, 1));
  const twoDaysLaterDate = normalizeJalaliDateKey(getNextJalaliDate(normDate, 2));

  const currentEntry = dateMap.get(normDate);
  const prevEntry = dateMap.get(prevDate);
  const nextEntry = dateMap.get(nextDate);
  const twoDaysLaterEntry = dateMap.get(twoDaysLaterDate);

  const conflicts: ShiftConflict[] = [];
  const pDate = toPersianDigits(normDate);
  const pPrevDate = toPersianDigits(prevDate);
  const pNextDate = toPersianDigits(nextDate);
  const pTwoDaysDate = toPersianDigits(twoDaysLaterDate);

  if (shiftType === 'Day') {
    if (getNightPersons(currentEntry).includes(personName)) {
      conflicts.push({
        code: 'SAME_DAY_DOUBLE',
        severity: 'critical',
        personName,
        date: normDate,
        shiftType: 'Day',
        relatedDate: normDate,
        relatedShiftType: 'Night',
        shortLabel: 'تداخل ۲۴ ساعته',
        message: `«${personName}» در همین روز (${pDate}) شیفت شب هم دارد (۲۴ ساعت شیفت پیوسته).`,
      });
    }

    if (getNightPersons(prevEntry).includes(personName)) {
      conflicts.push({
        code: 'PREV_NIGHT_TO_DAY',
        severity: 'critical',
        personName,
        date: normDate,
        shiftType: 'Day',
        relatedDate: prevDate,
        relatedShiftType: 'Night',
        shortLabel: 'شب‌کار دیشب',
        message: `«${personName}» شب قبل (${pPrevDate}) شب‌کار بوده و تا ۰۸:۰۰ سر شیفت است؛ چیدن بلافاصله در شیفت روز (${pDate}) باعث ۲۴ ساعت کار پیوسته می‌شود.`,
      });
    }
  } else {
    if (getDayPersons(currentEntry).includes(personName)) {
      conflicts.push({
        code: 'SAME_DAY_DOUBLE',
        severity: 'critical',
        personName,
        date: normDate,
        shiftType: 'Night',
        relatedDate: normDate,
        relatedShiftType: 'Day',
        shortLabel: 'تداخل ۲۴ ساعته',
        message: `«${personName}» در همین روز (${pDate}) شیفت روز هم دارد (۲۴ ساعت شیفت پیوسته).`,
      });
    }

    if (getDayPersons(nextEntry).includes(personName)) {
      conflicts.push({
        code: 'NIGHT_TO_NEXT_DAY',
        severity: 'critical',
        personName,
        date: normDate,
        shiftType: 'Night',
        relatedDate: nextDate,
        relatedShiftType: 'Day',
        shortLabel: 'روزکار فردا',
        message: `«${personName}» فردا (${pNextDate}) بلافاصله شیفت روز دارد؛ با شیفت شب امشب (${pDate})، ۲۴ ساعت متوالی بدون استراحت خواهد شد.`,
      });
    }

    if (getNightPersons(prevEntry).includes(personName)) {
      conflicts.push({
        code: 'CONSECUTIVE_NIGHTS',
        severity: 'warning',
        personName,
        date: normDate,
        shiftType: 'Night',
        relatedDate: prevDate,
        relatedShiftType: 'Night',
        shortLabel: 'دو شب متوالی',
        message: `«${personName}» شب قبل (${pPrevDate}) نیز شیفت شب بوده است (۲ شیفت شب پشت‌سرهم و خستگی بالا).`,
      });
    }

    if (getNightPersons(nextEntry).includes(personName)) {
      conflicts.push({
        code: 'CONSECUTIVE_NIGHTS',
        severity: 'warning',
        personName,
        date: normDate,
        shiftType: 'Night',
        relatedDate: nextDate,
        relatedShiftType: 'Night',
        shortLabel: 'دو شب متوالی',
        message: `«${personName}» شب بعد (${pNextDate}) نیز شیفت شب دارد (۲ شیفت شب پشت‌سرهم و خستگی بالا).`,
      });
    }

    if (checkAutoRotation && twoDaysLaterEntry && getNightPersons(twoDaysLaterEntry).includes(personName)) {
      conflicts.push({
        code: 'AUTO_ROTATION_DOUBLE_D2',
        severity: 'critical',
        personName,
        date: normDate,
        shiftType: 'Night',
        relatedDate: twoDaysLaterDate,
        relatedShiftType: 'Night',
        shortLabel: 'تداخل ۲ روز بعد',
        message: `با چرخش خودکار، «${personName}» در تاریخ ${pTwoDaysDate} به شیفت روز می‌رود اما در همان روز شیفت شب هم دارد (تداخل ۲۴ ساعته در ۲ روز بعد).`,
      });
    }
  }

  return conflicts;
}

export const getConflictCellKey = (date: string, shiftType: 'Day' | 'Night'): string =>
  `${normalizeJalaliDateKey(date)}::${shiftType}`;

/**
 * Scans `scopeEntries` (or the whole schedule) against `fullSchedule` to detect all existing
 * consecutive-shift and fatigue conflicts, returning both a deduplicated list and a per-cell lookup map.
 */
export function scanScheduleConflicts(
  fullSchedule: ShiftEntry[],
  scopeEntries?: ShiftEntry[]
): {
  conflicts: ShiftConflict[];
  cellMap: Record<string, ShiftConflict[]>;
} {
  const targetEntries = scopeEntries ?? fullSchedule;
  const dateMap = buildScheduleDateMap(fullSchedule);
  const seenPairs = new Set<string>();
  const conflicts: ShiftConflict[] = [];
  const cellMap: Record<string, ShiftConflict[]> = {};

  const pushToCell = (date: string, shiftType: 'Day' | 'Night', conflict: ShiftConflict) => {
    const key = getConflictCellKey(date, shiftType);
    if (!cellMap[key]) cellMap[key] = [];
    const exists = cellMap[key].some(
      (c) =>
        c.code === conflict.code &&
        c.personName === conflict.personName &&
        c.relatedDate === conflict.relatedDate
    );
    if (!exists) cellMap[key].push(conflict);
  };

  for (const entry of targetEntries) {
    if (!entry?.date) continue;
    const normDate = normalizeJalaliDateKey(entry.date);
    const nextDate = normalizeJalaliDateKey(getNextJalaliDate(normDate, 1));
    const prevDate = normalizeJalaliDateKey(getNextJalaliDate(normDate, -1));
    const nextEntry = dateMap.get(nextDate);
    const prevEntry = dateMap.get(prevDate);

    const dayPersons = getDayPersons(entry);
    const nightPersons = getNightPersons(entry);
    const nextDayPersons = getDayPersons(nextEntry);
    const nextNightPersons = getNightPersons(nextEntry);
    const prevNightPersons = getNightPersons(prevEntry);

    const pDate = toPersianDigits(normDate);
    const pNextDate = toPersianDigits(nextDate);
    const pPrevDate = toPersianDigits(prevDate);

    // 1. Same-day Day + Night
    for (const person of dayPersons) {
      if (nightPersons.includes(person)) {
        const pairKey = `SAME::${normDate}::${person}`;
        const conflict: ShiftConflict = {
          code: 'SAME_DAY_DOUBLE',
          severity: 'critical',
          personName: person,
          date: normDate,
          shiftType: 'Day',
          relatedDate: normDate,
          relatedShiftType: 'Night',
          shortLabel: 'تداخل ۲۴ ساعته',
          message: `«${person}» در تاریخ ${pDate} هم شیفت روز و هم شیفت شب دارد (۲۴ ساعت پیوسته).`,
        };
        if (!seenPairs.has(pairKey)) {
          seenPairs.add(pairKey);
          conflicts.push(conflict);
        }
        pushToCell(normDate, 'Day', conflict);
        pushToCell(normDate, 'Night', { ...conflict, shiftType: 'Night', relatedShiftType: 'Day' });
      }
    }

    // 2. Previous Night -> Today Day (catches cross-month start of month too)
    for (const person of dayPersons) {
      if (prevNightPersons.includes(person)) {
        const pairKey = `N2D::${prevDate}::${normDate}::${person}`;
        const conflict: ShiftConflict = {
          code: 'PREV_NIGHT_TO_DAY',
          severity: 'critical',
          personName: person,
          date: normDate,
          shiftType: 'Day',
          relatedDate: prevDate,
          relatedShiftType: 'Night',
          shortLabel: 'شب‌کار دیشب',
          message: `«${person}» شب ${pPrevDate} شب‌کار بوده و بلافاصله صبح ${pDate} شیفت روز دارد (۲۴ ساعت پیوسته).`,
        };
        if (!seenPairs.has(pairKey)) {
          seenPairs.add(pairKey);
          conflicts.push(conflict);
        }
        pushToCell(normDate, 'Day', conflict);
        pushToCell(prevDate, 'Night', {
          ...conflict,
          code: 'NIGHT_TO_NEXT_DAY',
          date: prevDate,
          shiftType: 'Night',
          relatedDate: normDate,
          relatedShiftType: 'Day',
          shortLabel: 'روزکار فردا',
        });
      }
    }

    // 3. Today Night -> Next Day
    for (const person of nightPersons) {
      if (nextDayPersons.includes(person)) {
        const pairKey = `N2D::${normDate}::${nextDate}::${person}`;
        const conflict: ShiftConflict = {
          code: 'NIGHT_TO_NEXT_DAY',
          severity: 'critical',
          personName: person,
          date: normDate,
          shiftType: 'Night',
          relatedDate: nextDate,
          relatedShiftType: 'Day',
          shortLabel: 'روزکار فردا',
          message: `«${person}» شب ${pDate} شب‌کار و بلافاصله صبح ${pNextDate} شیفت روز دارد (۲۴ ساعت پیوسته).`,
        };
        if (!seenPairs.has(pairKey)) {
          seenPairs.add(pairKey);
          conflicts.push(conflict);
        }
        pushToCell(normDate, 'Night', conflict);
        pushToCell(nextDate, 'Day', {
          ...conflict,
          code: 'PREV_NIGHT_TO_DAY',
          date: nextDate,
          shiftType: 'Day',
          relatedDate: normDate,
          relatedShiftType: 'Night',
          shortLabel: 'شب‌کار دیشب',
        });
      }

      // 4. Consecutive Nights (D Night -> D+1 Night)
      if (nextNightPersons.includes(person)) {
        const pairKey = `N2N::${normDate}::${nextDate}::${person}`;
        const conflict: ShiftConflict = {
          code: 'CONSECUTIVE_NIGHTS',
          severity: 'warning',
          personName: person,
          date: normDate,
          shiftType: 'Night',
          relatedDate: nextDate,
          relatedShiftType: 'Night',
          shortLabel: 'دو شب متوالی',
          message: `«${person}» دو شب متوالی (${pDate} و ${pNextDate}) شیفت شب دارد.`,
        };
        if (!seenPairs.has(pairKey)) {
          seenPairs.add(pairKey);
          conflicts.push(conflict);
        }
        pushToCell(normDate, 'Night', conflict);
        pushToCell(nextDate, 'Night', {
          ...conflict,
          date: nextDate,
          relatedDate: normDate,
        });
      }

      // 5. Cross-month Consecutive Nights (D-1 Night -> D Night)
      if (prevNightPersons.includes(person)) {
        const pairKey = `N2N::${prevDate}::${normDate}::${person}`;
        const conflict: ShiftConflict = {
          code: 'CONSECUTIVE_NIGHTS',
          severity: 'warning',
          personName: person,
          date: normDate,
          shiftType: 'Night',
          relatedDate: prevDate,
          relatedShiftType: 'Night',
          shortLabel: 'دو شب متوالی',
          message: `«${person}» دو شب متوالی (${pPrevDate} و ${pDate}) شیفت شب دارد.`,
        };
        if (!seenPairs.has(pairKey)) {
          seenPairs.add(pairKey);
          conflicts.push(conflict);
        }
        pushToCell(normDate, 'Night', conflict);
        pushToCell(prevDate, 'Night', {
          ...conflict,
          date: prevDate,
          relatedDate: normDate,
        });
      }
    }
  }

  return { conflicts, cellMap };
}
