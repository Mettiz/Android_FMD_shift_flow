import {
  FairnessBalancingAction,
  Personnel,
  SHIFT_WEIGHTS,
  ShiftEntry,
  SkillLevel,
} from '../types';
import {
  getPayrollMonthKeyForDate,
  getPayrollMonthRange,
  jalaliToGregorian,
  toEnglishDigits,
  toPersianDigits,
} from './persianDate';
import { SKILL_LEVEL_LABELS } from '../constants';
import { getPersonColor as resolveCanonicalPersonColor } from './personnelColors';
import { checkAssignmentConflicts, normalizeJalaliDateKey } from './shiftConflicts';
import { isSamePersonName } from './shiftNotifications';

export type FairnessMetricMode = 'weighted' | 'raw' | 'shifts' | 'holidays';
export type FairnessTimeframe = 'current_month' | 'payroll_month' | 'last_3_months' | 'full_year';
export type FatigueLevel = 'healthy' | 'caution' | 'high';

export const PERSIAN_MONTH_NAMES: Record<string, string> = {
  '01': 'فروردین',
  '02': 'اردیبهشت',
  '03': 'خرداد',
  '04': 'تیر',
  '05': 'مرداد',
  '06': 'شهریور',
  '07': 'مهر',
  '08': 'آبان',
  '09': 'آذر',
  '10': 'دی',
  '11': 'بهمن',
  '12': 'اسفند',
};

export interface EmployeeFairnessMetric {
  name: string;
  shortName: string;
  dayCount: number;
  nightCount: number;
  totalShifts: number;
  holidayCount: number;
  holidayDayCount: number;
  holidayNightCount: number;
  rawHours: number;
  dayRawHours: number;
  nightRawHours: number;
  weightedScore: number;
  dayWeightedHours: number;
  nightWeightedHours: number;
  consecutiveNightsMax: number;
  everyOtherNightCount: number;
  maxConsecutiveWorkDays: number;
  nightToDayTransitions: number;
  minRestHours: number | null;
  avgRestHours: number | null;
  fatigueLevel: FatigueLevel;
  fatigueReasons: string[];
  hasFatigueRisk: boolean;
  deviationPercent: number;
  diffFromMean: number;
  sharePercent: number;
  status: 'optimal' | 'slight_high' | 'slight_low' | 'overload' | 'underload';
  color: string;
  skillLevel: SkillLevel;
}

export interface MonthlyTrendPoint {
  monthKey: string;
  monthLabel: string;
  shortLabel: string;
  teamMean: number;
  [workerKey: string]: string | number;
}

export interface FairnessReport {
  metrics: EmployeeFairnessMetric[];
  meanWeightedHours: number;
  meanRawHours: number;
  meanShiftsCount: number;
  meanHolidayCount: number;
  totalWeightedHours: number;
  totalRawHours: number;
  totalShiftsCount: number;
  totalHolidayCount: number;
  activeMean: number;
  activeTotal: number;
  stdDev: number;
  gini: number;
  fairnessScore: number;
  rangeGap: number;
  overloadedCount: number;
  underloadedCount: number;
  fatigueCount: number;
  totalImbalances: number;
  teamAvgRestHours: number | null;
  teamMinRestHours: number | null;
  teamNightToDayCount: number;
  balancingSuggestion: string | null;
  maxMetricValue: number;
  maxAbsDeviationPct: number;
  maxAbsDiff: number;
  analyzedDaysCount: number;
  timeframeLabel: string;
}

export function formatDecimalPersian(num: number): string {
  const rounded = Math.round(num * 10) / 10;
  const str = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1).replace('.', '٫');
  return toPersianDigits(str);
}

export function extractShiftParticipants(primary?: string, extras?: string[]): string[] {
  const base = String(primary || '')
    .split(/[\/،,\-\+]+/)
    .map((s) => s.trim())
    .filter((s) => s && s !== 'نامشخص' && s !== '---' && s !== '-');
  const ext = Array.isArray(extras)
    ? extras
        .map((s) => String(s || '').trim())
        .filter((s) => s && s !== 'نامشخص' && s !== '---' && s !== '-')
    : [];
  const combined: string[] = [];
  for (const person of [...base, ...ext]) {
    if (!combined.some((existing) => isSamePersonName(existing, person))) {
      combined.push(person);
    }
  }
  return combined;
}

export function isPersonInShiftSlot(
  workerName: string,
  primary?: string,
  extras?: string[]
): boolean {
  if (!workerName) return false;
  const participants = extractShiftParticipants(primary, extras);
  return participants.some((p) => isSamePersonName(p, workerName));
}

function jalaliDateToEpochDay(jalaliDate: string): number | null {
  const parts = toEnglishDigits(jalaliDate || '').trim().split('/').map(Number);
  if (parts.length !== 3 || parts.some((n) => isNaN(n))) return null;
  const g = jalaliToGregorian(parts[0], parts[1], parts[2]);
  return Math.floor(Date.UTC(g.gy, g.gm - 1, g.gd) / 86400000);
}

export function parseJalaliYearMonth(dateStr: string): { year: number; month: number; key: string } | null {
  const norm = toEnglishDigits(dateStr || '').trim();
  const parts = norm.split('/');
  if (parts.length !== 3) return null;
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  if (!y || !m || m < 1 || m > 12) return null;
  const mm = String(m).padStart(2, '0');
  return { year: y, month: m, key: `${y}/${mm}` };
}

export function getEntriesForTimeframe(
  timeframe: FairnessTimeframe,
  currentMonthEntries: ShiftEntry[],
  fullSchedule: ShiftEntry[],
  activeYear?: number,
  activeMonthCode?: string
): { entries: ShiftEntry[]; label: string; monthKeys: string[] } {
  const currentSorted = [...(currentMonthEntries || [])].sort((a, b) =>
    normalizeJalaliDateKey(a.date).localeCompare(normalizeJalaliDateKey(b.date))
  );

  // Determine anchor year/month
  const sampleParsed = currentSorted[0] ? parseJalaliYearMonth(currentSorted[0].date) : null;
  const year = sampleParsed?.year ?? activeYear ?? 1405;
  const monthNum = sampleParsed?.month ?? (Number(toEnglishDigits(activeMonthCode || '1')) || 1);

  const sourceFull = (fullSchedule && fullSchedule.length > 0 ? fullSchedule : currentSorted) || [];

  if (timeframe === 'current_month') {
    const key = `${year}/${String(monthNum).padStart(2, '0')}`;
    const mName = PERSIAN_MONTH_NAMES[String(monthNum).padStart(2, '0')] || '';
    return {
      entries: currentSorted,
      label: `${mName} ${toPersianDigits(year)}`.trim(),
      monthKeys: [key],
    };
  }

  if (timeframe === 'payroll_month') {
    const targetYear = activeYear ?? year;
    const targetMonthCode = String(
      activeMonthCode ? Number(toEnglishDigits(activeMonthCode)) || monthNum : monthNum
    ).padStart(2, '0');
    const payrollInfo = getPayrollMonthRange(targetYear, targetMonthCode);
    const filteredPayroll = sourceFull
      .filter((entry) => {
        const normDate = normalizeJalaliDateKey(entry.date);
        return normDate >= payrollInfo.startDate && normDate <= payrollInfo.endDate;
      })
      .sort((a, b) => normalizeJalaliDateKey(a.date).localeCompare(normalizeJalaliDateKey(b.date)));

    return {
      entries: filteredPayroll,
      label: payrollInfo.label,
      monthKeys: [payrollInfo.key],
    };
  }

  if (timeframe === 'last_3_months') {
    const targetKeys: string[] = [];
    for (let offset = 2; offset >= 0; offset--) {
      let m = monthNum - offset;
      let y = year;
      while (m <= 0) {
        m += 12;
        y -= 1;
      }
      targetKeys.push(`${y}/${String(m).padStart(2, '0')}`);
    }
    const keySet = new Set(targetKeys);
    const filtered = sourceFull
      .filter((entry) => {
        const parsed = parseJalaliYearMonth(entry.date);
        return parsed ? keySet.has(parsed.key) : false;
      })
      .sort((a, b) => normalizeJalaliDateKey(a.date).localeCompare(normalizeJalaliDateKey(b.date)));

    const presentKeys = Array.from(
      new Set(filtered.map((e) => parseJalaliYearMonth(e.date)?.key).filter(Boolean) as string[])
    ).sort();
    const monthNames = (presentKeys.length ? presentKeys : targetKeys).map((k) => {
      const mm = k.split('/')[1];
      return PERSIAN_MONTH_NAMES[mm] || mm;
    });

    return {
      entries: filtered.length > 0 ? filtered : currentSorted,
      label: `۳ ماهه (${monthNames.join('، ')})`,
      monthKeys: presentKeys.length ? presentKeys : targetKeys,
    };
  }

  // full_year
  const filteredYear = sourceFull
    .filter((entry) => {
      const parsed = parseJalaliYearMonth(entry.date);
      return parsed ? parsed.year === year : false;
    })
    .sort((a, b) => normalizeJalaliDateKey(a.date).localeCompare(normalizeJalaliDateKey(b.date)));

  const yearMonthKeys = Array.from(
    new Set(filteredYear.map((e) => parseJalaliYearMonth(e.date)?.key).filter(Boolean) as string[])
  ).sort();

  return {
    entries: filteredYear.length > 0 ? filteredYear : currentSorted,
    label: `کل سال ${toPersianDigits(year)} (${toPersianDigits(yearMonthKeys.length || 1)} ماه)`,
    monthKeys: yearMonthKeys,
  };
}

export function getMetricValueFromItem(
  item: EmployeeFairnessMetric,
  mode: FairnessMetricMode
): number {
  switch (mode) {
    case 'raw':
      return item.rawHours;
    case 'shifts':
      return item.totalShifts;
    case 'holidays':
      return item.holidayCount;
    case 'weighted':
    default:
      return item.weightedScore;
  }
}

export function computeFairnessReport(params: {
  entries: ShiftEntry[];
  shiftWorkers: string[];
  personnelList?: Personnel[];
  metricMode: FairnessMetricMode;
  includeHolidayWeight?: boolean;
  timeframeLabel?: string;
}): FairnessReport | null {
  const {
    entries,
    shiftWorkers,
    personnelList = [],
    metricMode,
    includeHolidayWeight = false,
    timeframeLabel = '',
  } = params;

  if (!entries || entries.length === 0) return null;

  const sortedSchedule = [...entries].sort((a, b) =>
    normalizeJalaliDateKey(a.date).localeCompare(normalizeJalaliDateKey(b.date))
  );

  const canonicalWorkers: string[] = [];
  const addWorkerIfUnique = (candidate: string) => {
    const clean = String(candidate || '').trim();
    if (!clean || clean === 'نامشخص' || clean === '---' || clean === '-') return;
    if (!canonicalWorkers.some((w) => isSamePersonName(w, clean))) {
      canonicalWorkers.push(clean);
    }
  };

  shiftWorkers.forEach(addWorkerIfUnique);
  sortedSchedule.forEach((entry) => {
    extractShiftParticipants(entry.dayShiftPerson, entry.extraDayPersons).forEach(addWorkerIfUnique);
    extractShiftParticipants(entry.nightShiftPerson, entry.extraNightPersons).forEach(addWorkerIfUnique);
  });

  if (canonicalWorkers.length === 0) return null;

  const holidayFactor = includeHolidayWeight ? 1.25 : 1;

  const employeeMetrics: EmployeeFairnessMetric[] = canonicalWorkers.map((worker) => {
    let dayCount = 0;
    let nightCount = 0;
    let holidayDayCount = 0;
    let holidayNightCount = 0;
    let dayWeightedSum = 0;
    let nightWeightedSum = 0;

    let currentConsecutiveNights = 0;
    let maxConsecutiveNights = 0;
    let everyOtherNightCount = 0;
    let prevNightDayIdx: number | null = null;

    const shiftTimeline: Array<{ startHr: number; endHr: number; type: 'Day' | 'Night' }> = [];
    const workedDayIndices = new Set<number>();

    sortedSchedule.forEach((entry, seqIdx) => {
      const isDay = isPersonInShiftSlot(worker, entry.dayShiftPerson, entry.extraDayPersons);
      const isNight = isPersonInShiftSlot(worker, entry.nightShiftPerson, entry.extraNightPersons);
      const isHolidayOrFriday = Boolean(entry.isHoliday || entry.dayName === 'جمعه');
      const dayIdx = jalaliDateToEpochDay(entry.date) ?? seqIdx;

      if (isDay || isNight) {
        workedDayIndices.add(dayIdx);
      }

      if (isDay) {
        dayCount++;
        const factor = isHolidayOrFriday ? holidayFactor : 1;
        dayWeightedSum += SHIFT_WEIGHTS.dayHours * factor;
        if (isHolidayOrFriday) holidayDayCount++;
        shiftTimeline.push({
          startHr: dayIdx * 24 + 8,
          endHr: dayIdx * 24 + 19,
          type: 'Day',
        });
      }

      if (isNight) {
        nightCount++;
        const factor = isHolidayOrFriday ? holidayFactor : 1;
        nightWeightedSum += SHIFT_WEIGHTS.nightHours * SHIFT_WEIGHTS.nightMultiplier * factor;
        if (isHolidayOrFriday) holidayNightCount++;
        shiftTimeline.push({
          startHr: dayIdx * 24 + 19,
          endHr: dayIdx * 24 + 32,
          type: 'Night',
        });

        if (prevNightDayIdx !== null && dayIdx === prevNightDayIdx + 1) {
          currentConsecutiveNights++;
        } else {
          if (prevNightDayIdx !== null && dayIdx === prevNightDayIdx + 2) {
            everyOtherNightCount++;
          }
          currentConsecutiveNights = 1;
        }
        prevNightDayIdx = dayIdx;
        if (currentConsecutiveNights > maxConsecutiveNights) {
          maxConsecutiveNights = currentConsecutiveNights;
        }
      }
    });

    // Calculate deep rest & consecutive work-day telemetry
    shiftTimeline.sort((a, b) => a.startHr - b.startHr);
    let minRestHours: number | null = null;
    let totalRestHours = 0;
    let restIntervals = 0;
    let nightToDayTransitions = 0;

    for (let i = 1; i < shiftTimeline.length; i++) {
      const prevShift = shiftTimeline[i - 1];
      const nextShift = shiftTimeline[i];
      const gap = Math.max(0, nextShift.startHr - prevShift.endHr);
      totalRestHours += gap;
      restIntervals++;
      if (minRestHours === null || gap < minRestHours) {
        minRestHours = gap;
      }
      if (gap <= 1) {
        nightToDayTransitions++;
      }
    }

    const avgRestHours =
      restIntervals > 0 ? Math.round((totalRestHours / restIntervals) * 10) / 10 : null;

    const sortedDays = Array.from(workedDayIndices).sort((a, b) => a - b);
    let maxConsecutiveWorkDays = sortedDays.length > 0 ? 1 : 0;
    let curWorkStreak = sortedDays.length > 0 ? 1 : 0;
    for (let i = 1; i < sortedDays.length; i++) {
      if (sortedDays[i] === sortedDays[i - 1] + 1) {
        curWorkStreak++;
        if (curWorkStreak > maxConsecutiveWorkDays) {
          maxConsecutiveWorkDays = curWorkStreak;
        }
      } else {
        curWorkStreak = 1;
      }
    }

    const dayRawHours = dayCount * SHIFT_WEIGHTS.dayHours;
    const nightRawHours = nightCount * SHIFT_WEIGHTS.nightHours;
    const rawHours = dayRawHours + nightRawHours;
    const dayWeightedHours = Math.round(dayWeightedSum * 10) / 10;
    const nightWeightedHours = Math.round(nightWeightedSum * 10) / 10;
    const weightedScore = Math.round((dayWeightedHours + nightWeightedHours) * 10) / 10;
    const totalShifts = dayCount + nightCount;
    const holidayCount = holidayDayCount + holidayNightCount;

    const fatigueReasons: string[] = [];
    if (nightToDayTransitions > 0) {
      fatigueReasons.push(`${toPersianDigits(nightToDayTransitions)} مورد کار ۲۴ ساعته بدون استراحت`);
    }
    if (maxConsecutiveNights >= 2) {
      fatigueReasons.push(`${toPersianDigits(maxConsecutiveNights)} شب متوالی`);
    }
    if (everyOtherNightCount > 0) {
      fatigueReasons.push(`${toPersianDigits(everyOtherNightCount)} مورد شیفت شب یک‌شب‌درمیان`);
    }
    if (maxConsecutiveWorkDays >= 3) {
      fatigueReasons.push(`${toPersianDigits(maxConsecutiveWorkDays)} روز کاری پیاپی`);
    }
    if (nightCount >= 5 && nightCount / (totalShifts || 1) > 0.62) {
      fatigueReasons.push('تراکم بالای شیفت شب');
    }

    let fatigueLevel: FatigueLevel = 'healthy';
    if (
      nightToDayTransitions > 0 ||
      maxConsecutiveNights >= 3 ||
      maxConsecutiveWorkDays >= 5 ||
      (maxConsecutiveNights >= 2 && minRestHours !== null && minRestHours <= 11)
    ) {
      fatigueLevel = 'high';
    } else if (fatigueReasons.length > 0 || (avgRestHours !== null && avgRestHours < 36 && totalShifts >= 6)) {
      fatigueLevel = 'caution';
      if (fatigueReasons.length === 0 && avgRestHours !== null) {
        fatigueReasons.push(`میانگین استراحت ${formatDecimalPersian(avgRestHours)} ساعت`);
      }
    }

    const hasFatigueRisk = fatigueLevel !== 'healthy';
    const shortName = worker.replace(/^(مهندس|آقای|اقای|خانم|دکتر)\s+/g, '').trim();
    const matchedStaff = personnelList.find((p) => isSamePersonName(p.name, worker));
    const skillLevel: SkillLevel = matchedStaff?.skillLevel || 'specialist';

    return {
      name: worker,
      shortName,
      dayCount,
      nightCount,
      totalShifts,
      holidayCount,
      holidayDayCount,
      holidayNightCount,
      rawHours,
      dayRawHours,
      nightRawHours,
      weightedScore,
      dayWeightedHours,
      nightWeightedHours,
      consecutiveNightsMax: maxConsecutiveNights,
      everyOtherNightCount,
      maxConsecutiveWorkDays,
      nightToDayTransitions,
      minRestHours,
      avgRestHours,
      fatigueLevel,
      fatigueReasons,
      hasFatigueRisk,
      deviationPercent: 0,
      diffFromMean: 0,
      sharePercent: 0,
      status: 'optimal',
      color: resolveCanonicalPersonColor(worker, personnelList),
      skillLevel,
    };
  });

  const n = employeeMetrics.length;
  const totalWeightedHours = employeeMetrics.reduce((acc, m) => acc + m.weightedScore, 0);
  const meanWeightedHours = n > 0 ? totalWeightedHours / n : 0;

  const totalRawHours = employeeMetrics.reduce((acc, m) => acc + m.rawHours, 0);
  const meanRawHours = n > 0 ? totalRawHours / n : 0;

  const totalShiftsCount = employeeMetrics.reduce((acc, m) => acc + m.totalShifts, 0);
  const meanShiftsCount = n > 0 ? totalShiftsCount / n : 0;

  const totalHolidayCount = employeeMetrics.reduce((acc, m) => acc + m.holidayCount, 0);
  const meanHolidayCount = n > 0 ? totalHolidayCount / n : 0;

  const activeTotal = employeeMetrics.reduce(
    (acc, m) => acc + getMetricValueFromItem(m, metricMode),
    0
  );
  const activeMean = n > 0 ? activeTotal / n : 0;

  const variance =
    employeeMetrics.reduce(
      (acc, m) => acc + Math.pow(getMetricValueFromItem(m, metricMode) - activeMean, 2),
      0
    ) / (n || 1);
  const stdDev = Math.sqrt(variance);
  const coefficientOfVariation = activeMean > 0 ? (stdDev / activeMean) * 100 : 0;

  const sortedValues = employeeMetrics
    .map((m) => getMetricValueFromItem(m, metricMode))
    .sort((a, b) => a - b);
  let gini = 0;
  if (n > 1 && activeTotal > 0) {
    let cumulativeSum = 0;
    for (let i = 0; i < n; i++) {
      cumulativeSum += (2 * (i + 1) - n - 1) * sortedValues[i];
    }
    gini = Math.max(0, cumulativeSum / (n * activeTotal));
  }

  const fairnessScore =
    activeTotal === 0
      ? 100
      : Math.max(15, Math.min(100, Math.round(100 - coefficientOfVariation * 1.35)));

  employeeMetrics.forEach((m) => {
    const val = getMetricValueFromItem(m, metricMode);
    const diff = val - activeMean;
    const pct = activeMean > 0 ? (diff / activeMean) * 100 : 0;
    m.diffFromMean = Math.round(diff * 10) / 10;
    m.deviationPercent = Math.round(pct * 10) / 10;
    m.sharePercent = activeTotal > 0 ? Math.round((val / activeTotal) * 1000) / 10 : 0;

    if (activeMean <= 0) {
      m.status = 'optimal';
    } else if (metricMode === 'holidays') {
      if (diff >= 1.5) m.status = 'overload';
      else if (diff >= 0.8) m.status = 'slight_high';
      else if (diff <= -1.5) m.status = 'underload';
      else if (diff <= -0.8) m.status = 'slight_low';
      else m.status = 'optimal';
    } else {
      if (pct >= 18) m.status = 'overload';
      else if (pct >= 9) m.status = 'slight_high';
      else if (pct <= -18) m.status = 'underload';
      else if (pct <= -9) m.status = 'slight_low';
      else m.status = 'optimal';
    }
  });

  const sortedMetrics = [...employeeMetrics].sort(
    (a, b) => getMetricValueFromItem(b, metricMode) - getMetricValueFromItem(a, metricMode)
  );

  const overloadedCount = sortedMetrics.filter(
    (m) => m.status === 'overload' || m.status === 'slight_high'
  ).length;
  const underloadedCount = sortedMetrics.filter(
    (m) => m.status === 'underload' || m.status === 'slight_low'
  ).length;
  const fatigueCount = sortedMetrics.filter((m) => m.hasFatigueRisk).length;
  const totalImbalances = sortedMetrics.filter((m) => m.status !== 'optimal').length;

  const restAvgs = sortedMetrics
    .map((m) => m.avgRestHours)
    .filter((v): v is number => v !== null);
  const teamAvgRestHours =
    restAvgs.length > 0
      ? Math.round((restAvgs.reduce((a, b) => a + b, 0) / restAvgs.length) * 10) / 10
      : null;
  const restMins = sortedMetrics
    .map((m) => m.minRestHours)
    .filter((v): v is number => v !== null);
  const teamMinRestHours = restMins.length > 0 ? Math.min(...restMins) : null;
  const teamNightToDayCount = sortedMetrics.reduce(
    (acc, m) => acc + m.nightToDayTransitions,
    0
  );

  const highestLoad = sortedMetrics[0];
  const lowestLoad = sortedMetrics[sortedMetrics.length - 1];
  const rangeGap =
    highestLoad && lowestLoad
      ? Math.round(
          (getMetricValueFromItem(highestLoad, metricMode) -
            getMetricValueFromItem(lowestLoad, metricMode)) *
            10
        ) / 10
      : 0;

  let balancingSuggestion: string | null = null;
  if (highestLoad && lowestLoad && highestLoad.name !== lowestLoad.name) {
    if (metricMode === 'holidays') {
      const holGap = highestLoad.holidayCount - lowestLoad.holidayCount;
      if (holGap >= 2) {
        balancingSuggestion = `تفاوت شیفت‌های تعطیل و جمعه بین «${highestLoad.shortName}» (${toPersianDigits(
          highestLoad.holidayCount
        )} نوبت) و «${lowestLoad.shortName}» (${toPersianDigits(
          lowestLoad.holidayCount
        )} نوبت) برابر ${toPersianDigits(holGap)} نوبت است.`;
      }
    } else {
      const weightGap = highestLoad.weightedScore - lowestLoad.weightedScore;
      if (weightGap >= 30) {
        const shiftsToMove = Math.max(1, Math.round(weightGap / 39));
        balancingSuggestion = `پیشنهاد متعادل‌سازی: جابجایی ${toPersianDigits(
          shiftsToMove
        )} شیفت از «${highestLoad.shortName}» (${formatDecimalPersian(
          highestLoad.weightedScore
        )} ساعت وزنی) به «${lowestLoad.shortName}» (${formatDecimalPersian(
          lowestLoad.weightedScore
        )} ساعت وزنی) اختلاف بار کاری را به حداقل می‌رساند.`;
      } else if (weightGap >= 19) {
        balancingSuggestion = `پیشنهاد متعادل‌سازی: انتقال ۱ شیفت از «${highestLoad.shortName}» به «${lowestLoad.shortName}» توزیع ساعات را به میانگین تیم (${formatDecimalPersian(
          meanWeightedHours
        )} ساعت وزنی) نزدیک می‌کند.`;
      }
    }
  }

  const maxVal = Math.max(
    ...sortedMetrics.map((m) => getMetricValueFromItem(m, metricMode)),
    activeMean * 1.15,
    1
  );
  const maxAbsDeviationPct = Math.max(
    15,
    ...sortedMetrics.map((m) => Math.abs(m.deviationPercent))
  );
  const maxAbsDiff = Math.max(
    1,
    ...sortedMetrics.map((m) => Math.abs(m.diffFromMean))
  );

  return {
    metrics: sortedMetrics,
    meanWeightedHours,
    meanRawHours,
    meanShiftsCount,
    meanHolidayCount,
    totalWeightedHours,
    totalRawHours,
    totalShiftsCount,
    totalHolidayCount,
    activeMean,
    activeTotal,
    stdDev,
    gini,
    fairnessScore,
    rangeGap,
    overloadedCount,
    underloadedCount,
    fatigueCount,
    totalImbalances,
    teamAvgRestHours,
    teamMinRestHours,
    teamNightToDayCount,
    balancingSuggestion,
    maxMetricValue: maxVal,
    maxAbsDeviationPct,
    maxAbsDiff,
    analyzedDaysCount: sortedSchedule.length,
    timeframeLabel,
  };
}

/**
 * Computes up to 3 conflict-free exact-date transfers or 1-to-1 mutual swaps
 * within the current month schedule that reduce workload imbalance.
 */
export function findConflictFreeBalancingSuggestions(params: {
  monthEntries: ShiftEntry[];
  fullSchedule: ShiftEntry[];
  metrics: EmployeeFairnessMetric[];
  includeHolidayWeight?: boolean;
  todayPersianDate?: string;
}): FairnessBalancingAction[] {
  const {
    monthEntries,
    fullSchedule,
    metrics,
    includeHolidayWeight = false,
    todayPersianDate,
  } = params;

  if (!monthEntries || monthEntries.length === 0 || metrics.length < 2) return [];

  // Rank workers by weightedScore descending
  const ranked = [...metrics].sort((a, b) => b.weightedScore - a.weightedScore);
  const maxWorker = ranked[0];
  const minWorker = ranked[ranked.length - 1];
  const initialGap = Math.round((maxWorker.weightedScore - minWorker.weightedScore) * 10) / 10;

  if (initialGap < 15) return [];

  const holidayFactor = includeHolidayWeight ? 1.25 : 1;
  const getSlotWeight = (entry: ShiftEntry, shiftType: 'Day' | 'Night'): number => {
    const isHol = Boolean(entry.isHoliday || entry.dayName === 'جمعه');
    const factor = isHol ? holidayFactor : 1;
    const base =
      shiftType === 'Day'
        ? SHIFT_WEIGHTS.dayHours
        : SHIFT_WEIGHTS.nightHours * SHIFT_WEIGHTS.nightMultiplier;
    return Math.round(base * factor * 10) / 10;
  };

  const highPool = ranked.slice(0, Math.min(2, ranked.length));
  const lowPool = ranked.slice(-Math.min(2, ranked.length)).reverse();

  const scoreMap = new Map<string, number>();
  ranked.forEach((m) => scoreMap.set(m.name, m.weightedScore));

  const computeNewTeamGap = (
    fromName: string,
    toName: string,
    deltaFrom: number,
    deltaTo: number
  ): number => {
    let hi = -Infinity;
    let lo = Infinity;
    ranked.forEach((m) => {
      let s = m.weightedScore;
      if (m.name === fromName) s += deltaFrom;
      if (m.name === toName) s += deltaTo;
      if (s > hi) hi = s;
      if (s < lo) lo = s;
    });
    return Math.round((hi - lo) * 10) / 10;
  };

  const candidates: Array<FairnessBalancingAction & { _rankScore: number }> = [];
  const normToday = todayPersianDate ? normalizeJalaliDateKey(todayPersianDate) : '';

  // 1. Evaluate 1-to-1 mutual swaps (e.g., Night/Holiday of heavy worker <-> Day/non-Holiday of light worker)
  for (const heavy of highPool) {
    for (const light of lowPool) {
      if (isSamePersonName(heavy.name, light.name)) continue;
      if (heavy.weightedScore - light.weightedScore < 14) continue;

      const heavyNightEntries = monthEntries.filter((e) =>
        isSamePersonName(e.nightShiftPerson, heavy.name)
      );
      const lightDayEntries = monthEntries.filter((e) =>
        isSamePersonName(e.dayShiftPerson, light.name)
      );

      for (const src of heavyNightEntries) {
        for (const tgt of lightDayEntries) {
          if (src.id === tgt.id) continue;
          const wHeavyShift = getSlotWeight(src, 'Night');
          const wLightShift = getSlotWeight(tgt, 'Day');
          const diffTransfer = Math.round((wHeavyShift - wLightShift) * 10) / 10;
          if (diffTransfer <= 2) continue;

          const newGap = computeNewTeamGap(heavy.name, light.name, -diffTransfer, diffTransfer);
          if (newGap >= initialGap - 1) continue;

          // Simulate mutual swap without src/tgt persons occupying each other's slot
          const simulated = fullSchedule.map((item) => {
            if (item.id === src.id) return { ...item, nightShiftPerson: light.name };
            if (item.id === tgt.id) return { ...item, dayShiftPerson: heavy.name };
            return item;
          });

          const conflictsForLight = checkAssignmentConflicts(
            simulated,
            src.date,
            'Night',
            light.name,
            { checkAutoRotation: false }
          );
          if (conflictsForLight.length > 0) continue;

          const conflictsForHeavy = checkAssignmentConflicts(
            simulated,
            tgt.date,
            'Day',
            heavy.name,
            { checkAutoRotation: false }
          );
          if (conflictsForHeavy.length > 0) continue;

          const isUpcoming = normToday && normalizeJalaliDateKey(src.date) >= normToday && normalizeJalaliDateKey(tgt.date) >= normToday;
          const improvement = initialGap - newGap;
          const rankScore = improvement * 10 + (isUpcoming ? 25 : 0);

          candidates.push({
            id: `swap-${src.id}-${tgt.id}-${heavy.shortName}-${light.shortName}`,
            kind: 'mutual_swap',
            fromPerson: heavy.name,
            toPerson: light.name,
            sourceEntryId: src.id,
            sourceDate: src.date,
            sourceDayName: src.dayName,
            sourceShiftType: 'Night',
            targetEntryId: tgt.id,
            targetDate: tgt.date,
            targetDayName: tgt.dayName,
            targetShiftType: 'Day',
            impactWeightedHours: diffTransfer,
            gapBefore: initialGap,
            gapAfter: newGap,
            summary: `تعویض شب ${src.dayName} ${toPersianDigits(src.date)} (${heavy.shortName}) با روز ${tgt.dayName} ${toPersianDigits(tgt.date)} (${light.shortName})`,
            _rankScore: rankScore,
          });
        }
      }
    }
  }

  // 2. Evaluate direct 1-shift transfers (when total shift count is uneven)
  for (const heavy of highPool) {
    for (const light of lowPool) {
      if (isSamePersonName(heavy.name, light.name)) continue;
      if (heavy.weightedScore - light.weightedScore < 16) continue;

      for (const entry of monthEntries) {
        const slots: Array<'Day' | 'Night'> = [];
        if (isSamePersonName(entry.nightShiftPerson, heavy.name)) slots.push('Night');
        if (isSamePersonName(entry.dayShiftPerson, heavy.name)) slots.push('Day');

        for (const shiftType of slots) {
          const wShift = getSlotWeight(entry, shiftType);
          const newGap = computeNewTeamGap(heavy.name, light.name, -wShift, wShift);
          if (newGap >= initialGap - 1) continue;

          const simulated = fullSchedule.map((item) => {
            if (item.id !== entry.id) return item;
            return shiftType === 'Day'
              ? { ...item, dayShiftPerson: light.name }
              : { ...item, nightShiftPerson: light.name };
          });

          const conflicts = checkAssignmentConflicts(
            simulated,
            entry.date,
            shiftType,
            light.name,
            { checkAutoRotation: false }
          );
          if (conflicts.length > 0) continue;

          const isUpcoming = normToday && normalizeJalaliDateKey(entry.date) >= normToday;
          const improvement = initialGap - newGap;
          const rankScore = improvement * 10 + (isUpcoming ? 25 : 0);

          candidates.push({
            id: `transfer-${entry.id}-${shiftType}-${heavy.shortName}-${light.shortName}`,
            kind: 'transfer',
            fromPerson: heavy.name,
            toPerson: light.name,
            sourceEntryId: entry.id,
            sourceDate: entry.date,
            sourceDayName: entry.dayName,
            sourceShiftType: shiftType,
            impactWeightedHours: wShift,
            gapBefore: initialGap,
            gapAfter: newGap,
            summary: `انتقال شیفت ${shiftType === 'Night' ? 'شب' : 'روز'} ${entry.dayName} ${toPersianDigits(entry.date)} از «${heavy.shortName}» به «${light.shortName}»`,
            _rankScore: rankScore,
          });
        }
      }
    }
  }

  // Sort by highest improvement & pick up to 3 diverse suggestions
  candidates.sort((a, b) => b._rankScore - a._rankScore);
  const selected: FairnessBalancingAction[] = [];
  const usedDates = new Set<string>();

  for (const c of candidates) {
    if (selected.length >= 3) break;
    const key = `${c.kind}:${c.sourceDate}:${c.targetDate || ''}`;
    if (usedDates.has(key)) continue;
    usedDates.add(key);
    const { _rankScore: _omit, ...clean } = c;
    selected.push(clean);
  }

  return selected;
}

/**
 * Builds month-over-month trajectory data for all months present in `fullSchedule`
 * (scoped to `activeYear` when available, otherwise chronological across all stored months).
 */
export function buildMonthlyTrendData(params: {
  fullSchedule: ShiftEntry[];
  workers: string[];
  metricMode: FairnessMetricMode;
  includeHolidayWeight?: boolean;
  activeYear?: number;
  usePayrollCycle?: boolean;
}): { points: MonthlyTrendPoint[]; activeWorkers: string[] } {
  const {
    fullSchedule,
    workers,
    metricMode,
    includeHolidayWeight = false,
    activeYear,
    usePayrollCycle = false,
  } = params;

  if (!fullSchedule || fullSchedule.length === 0 || workers.length === 0) {
    return { points: [], activeWorkers: [] };
  }

  const byMonth = new Map<string, ShiftEntry[]>();
  const resolveKey = (entry: ShiftEntry): string | null => {
    if (usePayrollCycle) {
      return getPayrollMonthKeyForDate(entry.date);
    }
    return parseJalaliYearMonth(entry.date)?.key || null;
  };

  for (const entry of fullSchedule) {
    const key = resolveKey(entry);
    if (!key) continue;
    const y = Number(key.split('/')[0]);
    if (activeYear && y !== activeYear) continue;
    if (!byMonth.has(key)) byMonth.set(key, []);
    byMonth.get(key)!.push(entry);
  }

  // If filtering by activeYear yielded <= 1 month, fall back to all months in fullSchedule
  if (byMonth.size <= 1) {
    byMonth.clear();
    for (const entry of fullSchedule) {
      const key = resolveKey(entry);
      if (!key) continue;
      if (!byMonth.has(key)) byMonth.set(key, []);
      byMonth.get(key)!.push(entry);
    }
  }

  const monthKeys = Array.from(byMonth.keys()).sort();
  if (monthKeys.length === 0) return { points: [], activeWorkers: [] };

  const holidayFactor = includeHolidayWeight ? 1.25 : 1;

  const points: MonthlyTrendPoint[] = monthKeys.map((key) => {
    const entries = byMonth.get(key) || [];
    const [yStr, mStr] = key.split('/');
    const mName = PERSIAN_MONTH_NAMES[mStr] || mStr;

    const point: MonthlyTrendPoint = {
      monthKey: key,
      monthLabel: usePayrollCycle
        ? `مالی ${mName} ${toPersianDigits(yStr)}`
        : `${mName} ${toPersianDigits(yStr)}`,
      shortLabel: usePayrollCycle ? `مالی ${mName}` : mName,
      teamMean: 0,
    };

    let sum = 0;
    for (const worker of workers) {
      let val = 0;
      for (const entry of entries) {
        const isDay = isPersonInShiftSlot(worker, entry.dayShiftPerson, entry.extraDayPersons);
        const isNight = isPersonInShiftSlot(worker, entry.nightShiftPerson, entry.extraNightPersons);
        const isHol = Boolean(entry.isHoliday || entry.dayName === 'جمعه');
        const hFactor = isHol ? holidayFactor : 1;

        if (metricMode === 'raw') {
          if (isDay) val += SHIFT_WEIGHTS.dayHours;
          if (isNight) val += SHIFT_WEIGHTS.nightHours;
        } else if (metricMode === 'shifts') {
          if (isDay) val += 1;
          if (isNight) val += 1;
        } else if (metricMode === 'holidays') {
          if (isDay && isHol) val += 1;
          if (isNight && isHol) val += 1;
        } else {
          if (isDay) val += SHIFT_WEIGHTS.dayHours * hFactor;
          if (isNight) val += SHIFT_WEIGHTS.nightHours * SHIFT_WEIGHTS.nightMultiplier * hFactor;
        }
      }
      const rounded = Math.round(val * 10) / 10;
      point[worker] = rounded;
      sum += rounded;
    }

    point.teamMean = workers.length > 0 ? Math.round((sum / workers.length) * 10) / 10 : 0;
    return point;
  });

  return { points, activeWorkers: workers };
}

/**
 * Generates a structured Persian prompt encapsulating the exact live fairness analytics
 * for instant multi-turn Gemini AI consultation.
 */
export function buildFairnessAIPrompt(
  report: FairnessReport,
  metricMode: FairnessMetricMode,
  suggestions: FairnessBalancingAction[]
): string {
  const modeTitle =
    metricMode === 'weighted'
      ? 'ساعات وزنی (ضریب ۱٫۵ شب)'
      : metricMode === 'raw'
        ? 'ساعات خام واقعی'
        : metricMode === 'holidays'
          ? 'عدالت تعطیلات و جمعه‌ها'
          : 'تعداد کل شیفت';

  const lines = report.metrics.map((m) => {
    const restStr =
      m.avgRestHours !== null
        ? `میانگین استراحت ${formatDecimalPersian(m.avgRestHours)}س`
        : 'بدون داده استراحت';
    const fatigueStr =
      m.fatigueReasons.length > 0 ? ` | هشدار خستگی: ${m.fatigueReasons.join('، ')}` : '';
    return `- ${m.name}: ${toPersianDigits(m.dayCount)} روز + ${toPersianDigits(m.nightCount)} شب (${toPersianDigits(m.holidayCount)} تعطیل) | وزنی ${formatDecimalPersian(m.weightedScore)}س | انحراف ${m.deviationPercent > 0 ? '+' : ''}${formatDecimalPersian(m.deviationPercent)}٪ | ${restStr}${fatigueStr}`;
  });

  const sugLines =
    suggestions.length > 0
      ? `\n\nپیشنهادهای بدون تداخل شناسایی‌شده در جدول:\n${suggestions
          .map((s, i) => `${toPersianDigits(i + 1)}. ${s.summary} (کاهش شکاف از ${formatDecimalPersian(s.gapBefore)} به ${formatDecimalPersian(s.gapAfter)})`)
          .join('\n')}`
      : '';

  return `تحلیل عمیق داشبورد عدالت و خستگی شیفت را برای بازه «${report.timeframeLabel}» و معیار «${modeTitle}» انجام بده.
شاخص عدالت فعلی: ${toPersianDigits(report.fairnessScore)}٪ (ضریب جینی ${toPersianDigits(report.gini.toFixed(2))})
میانگین تیم: ${formatDecimalPersian(report.activeMean)} | شکاف بیشترین تا کمترین: ${formatDecimalPersian(report.rangeGap)}
هشدارهای خستگی: ${toPersianDigits(report.fatigueCount)} نفر

آمار تفکیکی کارشناسان:
${lines.join('\n')}${sugLines}

لطفاً:
۱) علت اصلی عدم تعادل یا خستگی را دقیق مشخص کن.
۲) اولویت‌بندی اصلاحات (و تأیید یا بهبود پیشنهادهای جابه‌جایی بدون تداخل) را به شکل عملیاتی بیان کن.`;
}

export interface AdminPayrollSummaryRow {
  name: string;
  roleLabel: string;
  dayShifts: number;
  nightShifts: number;
  holidayShifts: number;
  fridayShifts: number;
  totalShifts: number;
  onCallDays: number;
  rawHours: number;
  weightedHours: number;
}

/**
 * Computes per-person HR / payroll shift counts & hours for any filtered schedule window (e.g. 26th-25th).
 */
export function computeAdminPayrollSummary(
  entries: ShiftEntry[],
  personnelList: Personnel[] = []
): AdminPayrollSummaryRow[] {
  const rowMap = new Map<string, AdminPayrollSummaryRow>();

  const findPersonnelMeta = (name: string): Personnel | undefined =>
    personnelList.find((p) => isSamePersonName(p.name, name));

  const ensureRow = (name: string): AdminPayrollSummaryRow => {
    const existingEntry = Array.from(rowMap.entries()).find(([k]) => isSamePersonName(k, name));
    if (existingEntry) return existingEntry[1];

    const pMeta = findPersonnelMeta(name);
    const hasSup = pMeta?.roles.includes('Supervisor');
    const hasShift = pMeta?.roles.includes('Shift');
    const skillText = pMeta?.skillLevel ? SKILL_LEVEL_LABELS[pMeta.skillLevel] : 'کارشناس متخصص';
    const roleLabel = hasSup && !hasShift
      ? 'سرپرست آنکال'
      : hasSup && hasShift
        ? `${skillText} / آنکال`
        : skillText;

    const row: AdminPayrollSummaryRow = {
      name: pMeta?.name || name,
      roleLabel,
      dayShifts: 0,
      nightShifts: 0,
      holidayShifts: 0,
      fridayShifts: 0,
      totalShifts: 0,
      onCallDays: 0,
      rawHours: 0,
      weightedHours: 0,
    };
    rowMap.set(row.name, row);
    return row;
  };

  for (const entry of entries || []) {
    const isFriday = entry.dayName === 'جمعه';
    const isHolidayOrFriday = Boolean(entry.isHoliday || isFriday);

    const dayPeople = extractShiftParticipants(entry.dayShiftPerson, entry.extraDayPersons);
    for (const person of dayPeople) {
      const r = ensureRow(person);
      r.dayShifts += 1;
      r.totalShifts += 1;
      r.rawHours += SHIFT_WEIGHTS.dayHours;
      r.weightedHours += SHIFT_WEIGHTS.dayHours;
      if (isHolidayOrFriday) r.holidayShifts += 1;
      if (isFriday) r.fridayShifts += 1;
    }

    const nightPeople = extractShiftParticipants(entry.nightShiftPerson, entry.extraNightPersons);
    for (const person of nightPeople) {
      const r = ensureRow(person);
      r.nightShifts += 1;
      r.totalShifts += 1;
      r.rawHours += SHIFT_WEIGHTS.nightHours;
      r.weightedHours += SHIFT_WEIGHTS.nightHours * SHIFT_WEIGHTS.nightMultiplier;
      if (isHolidayOrFriday) r.holidayShifts += 1;
      if (isFriday) r.fridayShifts += 1;
    }

    const onCall = String(entry.onCallPerson || '').trim();
    if (onCall && onCall !== 'نامشخص' && onCall !== '---' && onCall !== '-') {
      const r = ensureRow(onCall);
      r.onCallDays += 1;
    }
  }

  return Array.from(rowMap.values()).sort((a, b) => {
    if (b.totalShifts !== a.totalShifts) return b.totalShifts - a.totalShifts;
    if (b.onCallDays !== a.onCallDays) return b.onCallDays - a.onCallDays;
    return a.name.localeCompare(b.name, 'fa');
  });
}

