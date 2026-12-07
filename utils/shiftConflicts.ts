import { DailyProcessMap, Personnel, ShiftEntry, SkillLevel } from '../types';
import { SPECIALIZED_PROCESS_CATEGORIES } from '../constants';
import { getNextJalaliDate, toEnglishDigits, toPersianDigits } from './persianDate';

export type ShiftConflictCode =
  | 'SAME_DAY_DOUBLE'
  | 'PREV_NIGHT_TO_DAY'
  | 'NIGHT_TO_NEXT_DAY'
  | 'CONSECUTIVE_NIGHTS'
  | 'EVERY_OTHER_NIGHT'
  | 'THREE_CONSECUTIVE_DAYS'
  | 'SPECIALIST_REQUIRED'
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

const normalizePersonKey = (name?: string | null): string =>
  (name || '').trim().replace(/ي/g, 'ی').replace(/ك/g, 'ک').replace(/\s+/g, ' ');

const isRealPerson = (name?: string | null): name is string => {
  const clean = normalizePersonKey(name);
  return Boolean(clean && clean !== 'نامشخص' && clean !== '-' && clean !== '—');
};

const getDayPersons = (entry?: ShiftEntry): string[] => {
  if (!entry) return [];
  return [entry.dayShiftPerson, ...(entry.extraDayPersons || [])].filter(isRealPerson);
};

const getNightPersons = (entry?: ShiftEntry): string[] => {
  if (!entry) return [];
  return [entry.nightShiftPerson, ...(entry.extraNightPersons || [])].filter(isRealPerson);
};

export const getPersonSkillLevel = (
  personName: string,
  personnelList?: Personnel[]
): SkillLevel => {
  if (!personnelList || !personName) return 'specialist';
  const targetNorm = normalizePersonKey(personName);
  const found = personnelList.find((p) => normalizePersonKey(p.name) === targetNorm);
  return found?.skillLevel || 'specialist';
};

export const isDateSpecializedProcessDay = (
  dateStr: string,
  dailyProcesses?: DailyProcessMap,
  specializedDatesSet?: Set<string>
): { specialized: boolean; labels: string[] } => {
  const norm = normalizeJalaliDateKey(dateStr);
  const labels: string[] = [];
  if (specializedDatesSet?.has(norm)) {
    labels.push('عملیات تخصصی علامت‌گذاری‌شده');
  }
  const tasks = dailyProcesses?.[norm] || dailyProcesses?.[dateStr] || [];
  for (const t of tasks) {
    if (SPECIALIZED_PROCESS_CATEGORIES.includes(t.category)) {
      labels.push(t.title);
    }
  }
  return { specialized: labels.length > 0, labels };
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
 * Checks if assigning `personName` to `(targetDate, shiftType)` causes any consecutive-shift,
 * fatigue, or specialist-coverage conflict against the full schedule.
 */
export function checkAssignmentConflicts(
  fullSchedule: ShiftEntry[],
  targetDate: string,
  shiftType: 'Day' | 'Night',
  personName: string,
  options?: {
    checkAutoRotation?: boolean;
    personnelList?: Personnel[];
    dailyProcesses?: DailyProcessMap;
    specializedDates?: string[];
  }
): ShiftConflict[] {
  if (!isRealPerson(personName) || !targetDate) return [];

  const checkAutoRotation = options?.checkAutoRotation ?? true;
  const dateMap = buildScheduleDateMap(fullSchedule);
  const normDate = normalizeJalaliDateKey(targetDate);
  const prevDate = normalizeJalaliDateKey(getNextJalaliDate(normDate, -1));
  const prev2Date = normalizeJalaliDateKey(getNextJalaliDate(normDate, -2));
  const nextDate = normalizeJalaliDateKey(getNextJalaliDate(normDate, 1));
  const twoDaysLaterDate = normalizeJalaliDateKey(getNextJalaliDate(normDate, 2));

  const currentEntry = dateMap.get(normDate);
  const prevEntry = dateMap.get(prevDate);
  const prev2Entry = dateMap.get(prev2Date);
  const nextEntry = dateMap.get(nextDate);
  const twoDaysLaterEntry = dateMap.get(twoDaysLaterDate);

  const conflicts: ShiftConflict[] = [];
  const pDate = toPersianDigits(normDate);
  const pPrevDate = toPersianDigits(prevDate);
  const pPrev2Date = toPersianDigits(prev2Date);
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

    if (getNightPersons(prev2Entry).includes(personName)) {
      conflicts.push({
        code: 'EVERY_OTHER_NIGHT',
        severity: 'warning',
        personName,
        date: normDate,
        shiftType: 'Night',
        relatedDate: prev2Date,
        relatedShiftType: 'Night',
        shortLabel: 'یک‌شب‌درمیان',
        message: `«${personName}» ۲ شب پیش (${pPrev2Date}) نیز شب‌کار بوده است (شیفت شب یک‌شب‌درمیان).`,
      });
    }

    if (twoDaysLaterEntry && getNightPersons(twoDaysLaterEntry).includes(personName)) {
      if (checkAutoRotation) {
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
      } else {
        conflicts.push({
          code: 'EVERY_OTHER_NIGHT',
          severity: 'warning',
          personName,
          date: normDate,
          shiftType: 'Night',
          relatedDate: twoDaysLaterDate,
          relatedShiftType: 'Night',
          shortLabel: 'یک‌شب‌درمیان',
          message: `«${personName}» در تاریخ ${pTwoDaysDate} نیز شب‌کار است (فاصله ۱ روزه بین دو شیفت شب).`,
        });
      }
    }
  }

  // Optional Specialist-Process Check
  if (options?.personnelList && (options?.dailyProcesses || options?.specializedDates)) {
    const skill = getPersonSkillLevel(personName, options.personnelList);
    if (skill !== 'specialist') {
      const specSet = options.specializedDates ? new Set(options.specializedDates.map(normalizeJalaliDateKey)) : undefined;
      const specInfo = isDateSpecializedProcessDay(normDate, options.dailyProcesses, specSet);
      if (specInfo.specialized) {
        const extras = shiftType === 'Day' ? (currentEntry?.extraDayPersons || []) : (currentEntry?.extraNightPersons || []);
        const hasSpecialistHelper = extras.some(
          (p) => p !== personName && getPersonSkillLevel(p, options.personnelList) === 'specialist'
        );
        if (!hasSpecialistHelper) {
          const roleFa = skill === 'trainee' ? 'کارشناس جدیدالورود' : 'تکنسین تولید';
          conflicts.push({
            code: 'SPECIALIST_REQUIRED',
            severity: 'warning',
            personName,
            date: normDate,
            shiftType,
            relatedDate: normDate,
            relatedShiftType: shiftType,
            shortLabel: 'نیاز به متخصص',
            message: `تاریخ ${pDate} دارای عملیات تخصصی (${specInfo.labels[0]}) است و «${personName}» (${roleFa}) بدون همراهی کارشناس متخصص در این شیفت قرار می‌گیرد.`,
          });
        }
      }
    }
  }

  return conflicts;
}

export const getConflictCellKey = (date: string, shiftType: 'Day' | 'Night'): string =>
  `${normalizeJalaliDateKey(date)}::${shiftType}`;

export interface ScanScheduleConflictsOptions {
  personnelList?: Personnel[];
  dailyProcesses?: DailyProcessMap;
  specializedDates?: string[];
  checkEveryOtherNight?: boolean;
  checkConsecutiveDays?: boolean;
  checkSpecialistProcesses?: boolean;
}

/**
 * Scans `scopeEntries` (or the whole schedule) against `fullSchedule` to detect all existing
 * consecutive-shift, fatigue (every-other-night, 3+ consecutive workdays), and specialist-process mismatches.
 */
export function scanScheduleConflicts(
  fullSchedule: ShiftEntry[],
  scopeEntries?: ShiftEntry[],
  options?: ScanScheduleConflictsOptions
): {
  conflicts: ShiftConflict[];
  cellMap: Record<string, ShiftConflict[]>;
} {
  const targetEntries = scopeEntries ?? fullSchedule;
  const dateMap = buildScheduleDateMap(fullSchedule);
  const seenPairs = new Set<string>();
  const conflicts: ShiftConflict[] = [];
  const cellMap: Record<string, ShiftConflict[]> = {};

  const checkEveryOtherNight = options?.checkEveryOtherNight ?? true;
  const checkConsecutiveDays = options?.checkConsecutiveDays ?? true;
  const checkSpecialist =
    (options?.checkSpecialistProcesses ?? true) &&
    Boolean(options?.personnelList && (options?.dailyProcesses || options?.specializedDates));
  const specDateSet = options?.specializedDates
    ? new Set(options.specializedDates.map(normalizeJalaliDateKey))
    : undefined;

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
    const next2Date = normalizeJalaliDateKey(getNextJalaliDate(normDate, 2));
    const prevDate = normalizeJalaliDateKey(getNextJalaliDate(normDate, -1));
    const prev2Date = normalizeJalaliDateKey(getNextJalaliDate(normDate, -2));

    const nextEntry = dateMap.get(nextDate);
    const next2Entry = dateMap.get(next2Date);
    const prevEntry = dateMap.get(prevDate);
    const prev2Entry = dateMap.get(prev2Date);

    const dayPersons = getDayPersons(entry);
    const nightPersons = getNightPersons(entry);
    const nextDayPersons = getDayPersons(nextEntry);
    const nextNightPersons = getNightPersons(nextEntry);
    const next2DayPersons = getDayPersons(next2Entry);
    const next2NightPersons = getNightPersons(next2Entry);
    const prevDayPersons = getDayPersons(prevEntry);
    const prevNightPersons = getNightPersons(prevEntry);
    const prev2DayPersons = getDayPersons(prev2Entry);
    const prev2NightPersons = getNightPersons(prev2Entry);

    const pDate = toPersianDigits(normDate);
    const pNextDate = toPersianDigits(nextDate);
    const pNext2Date = toPersianDigits(next2Date);
    const pPrevDate = toPersianDigits(prevDate);
    const pPrev2Date = toPersianDigits(prev2Date);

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

    // 2. Previous Night -> Today Day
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

    // 3. Today Night -> Next Day & Consecutive Nights & Every-Other-Night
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
        pushToCell(nextDate, 'Night', { ...conflict, date: nextDate, relatedDate: normDate });
      }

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
        pushToCell(prevDate, 'Night', { ...conflict, date: prevDate, relatedDate: normDate });
      }

      if (checkEveryOtherNight) {
        if (next2NightPersons.includes(person)) {
          const pairKey = `EON::${normDate}::${next2Date}::${person}`;
          const conflict: ShiftConflict = {
            code: 'EVERY_OTHER_NIGHT',
            severity: 'warning',
            personName: person,
            date: normDate,
            shiftType: 'Night',
            relatedDate: next2Date,
            relatedShiftType: 'Night',
            shortLabel: 'یک‌شب‌درمیان',
            message: `«${person}» در تاریخ‌های ${pDate} و ${pNext2Date} یک‌شب‌درمیان شیفت شب دارد (خستگی انباشته).`,
          };
          if (!seenPairs.has(pairKey)) {
            seenPairs.add(pairKey);
            conflicts.push(conflict);
          }
          pushToCell(normDate, 'Night', conflict);
          pushToCell(next2Date, 'Night', { ...conflict, date: next2Date, relatedDate: normDate });
        }

        if (prev2NightPersons.includes(person)) {
          const pairKey = `EON::${prev2Date}::${normDate}::${person}`;
          const conflict: ShiftConflict = {
            code: 'EVERY_OTHER_NIGHT',
            severity: 'warning',
            personName: person,
            date: normDate,
            shiftType: 'Night',
            relatedDate: prev2Date,
            relatedShiftType: 'Night',
            shortLabel: 'یک‌شب‌درمیان',
            message: `«${person}» در تاریخ‌های ${pPrev2Date} و ${pDate} یک‌شب‌درمیان شیفت شب دارد (خستگی انباشته).`,
          };
          if (!seenPairs.has(pairKey)) {
            seenPairs.add(pairKey);
            conflicts.push(conflict);
          }
          pushToCell(normDate, 'Night', conflict);
          pushToCell(prev2Date, 'Night', { ...conflict, date: prev2Date, relatedDate: normDate });
        }
      }
    }

    // 4. Three Consecutive Workdays (D-2, D-1, D or D, D+1, D+2)
    if (checkConsecutiveDays) {
      const todayAll = Array.from(new Set([...dayPersons, ...nightPersons]));
      const nextAll = new Set([...nextDayPersons, ...nextNightPersons]);
      const next2All = new Set([...next2DayPersons, ...next2NightPersons]);
      const prevAll = new Set([...prevDayPersons, ...prevNightPersons]);
      const prev2All = new Set([...prev2DayPersons, ...prev2NightPersons]);

      for (const person of todayAll) {
        if (nextAll.has(person) && next2All.has(person)) {
          const pairKey = `C3D::${normDate}::${next2Date}::${person}`;
          const shiftTypeForToday: 'Day' | 'Night' = dayPersons.includes(person) ? 'Day' : 'Night';
          const conflict: ShiftConflict = {
            code: 'THREE_CONSECUTIVE_DAYS',
            severity: 'warning',
            personName: person,
            date: normDate,
            shiftType: shiftTypeForToday,
            relatedDate: next2Date,
            relatedShiftType: next2DayPersons.includes(person) ? 'Day' : 'Night',
            shortLabel: '۳ روز پیاپی',
            message: `«${person}» سه روز متوالی (${pDate} تا ${pNext2Date}) در برنامه شیفت قرار دارد.`,
          };
          if (!seenPairs.has(pairKey)) {
            seenPairs.add(pairKey);
            conflicts.push(conflict);
          }
          pushToCell(normDate, shiftTypeForToday, conflict);
        }

        if (prevAll.has(person) && prev2All.has(person)) {
          const pairKey = `C3D::${prev2Date}::${normDate}::${person}`;
          const shiftTypeForToday: 'Day' | 'Night' = dayPersons.includes(person) ? 'Day' : 'Night';
          const conflict: ShiftConflict = {
            code: 'THREE_CONSECUTIVE_DAYS',
            severity: 'warning',
            personName: person,
            date: normDate,
            shiftType: shiftTypeForToday,
            relatedDate: prev2Date,
            relatedShiftType: prev2DayPersons.includes(person) ? 'Day' : 'Night',
            shortLabel: '۳ روز پیاپی',
            message: `«${person}» سه روز متوالی (${pPrev2Date} تا ${pDate}) در برنامه شیفت قرار دارد.`,
          };
          if (!seenPairs.has(pairKey)) {
            seenPairs.add(pairKey);
            conflicts.push(conflict);
          }
          pushToCell(normDate, shiftTypeForToday, conflict);
        }
      }
    }

    // 5. Specialist Process Coverage Check (technician/trainee solo on specialized days)
    if (checkSpecialist && options?.personnelList) {
      const specInfo = isDateSpecializedProcessDay(normDate, options.dailyProcesses, specDateSet);
      if (specInfo.specialized) {
        for (const [slotType, people] of [
          ['Day', dayPersons],
          ['Night', nightPersons],
        ] as const) {
          if (people.length === 0) continue;
          const hasSpecialist = people.some(
            (p) => getPersonSkillLevel(p, options.personnelList) === 'specialist'
          );
          if (!hasSpecialist) {
            const leadPerson = people[0];
            const skill = getPersonSkillLevel(leadPerson, options.personnelList);
            const roleFa = skill === 'trainee' ? 'کارشناس جدیدالورود' : 'تکنسین تولید';
            const pairKey = `SPEC::${normDate}::${slotType}`;
            const conflict: ShiftConflict = {
              code: 'SPECIALIST_REQUIRED',
              severity: 'warning',
              personName: leadPerson,
              date: normDate,
              shiftType: slotType,
              relatedDate: normDate,
              relatedShiftType: slotType,
              shortLabel: 'نیاز به متخصص',
              message: `تاریخ ${pDate} (${slotType === 'Day' ? 'روز' : 'شب'}) دارای عملیات تخصصی «${specInfo.labels[0]}» است و «${leadPerson}» (${roleFa}) بدون کارشناس متخصص چیده شده است.`,
            };
            if (!seenPairs.has(pairKey)) {
              seenPairs.add(pairKey);
              conflicts.push(conflict);
            }
            pushToCell(normDate, slotType, conflict);
          }
        }
      }
    }
  }

  return { conflicts, cellMap };
}

