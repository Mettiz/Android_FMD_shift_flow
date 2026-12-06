import { OFFICIAL_HOLIDAYS } from '../constants';
import {
  DailyProcessMap,
  Personnel,
  SHIFT_WEIGHTS,
  ShiftEntry,
  ShiftSwapRequest,
} from '../types';
import { computeFairnessReport, formatDecimalPersian } from './fairnessAnalytics';
import {
  getDayNameForJalali,
  getNextJalaliDate,
  getTodayPersianDateStr,
  toEnglishDigits,
  toPersianDigits,
} from './persianDate';
import { getDaysInPersianMonth, PERSIAN_MONTH_MAP } from './scheduler';
import { detectShiftConflictsAroundDates } from './shiftConflictGuard';

export interface LiveContextStats {
  monthDaysCount: number;
  conflictsCount: number;
  criticalConflictsCount: number;
  processesCount: number;
  pendingSwapsCount: number;
}

export interface NextMonthSuggestionContext {
  year: number;
  monthCode: string;
  monthName: string;
  daysInMonth: number;
  firstDayWeekday: string;
  officialHolidays: string[];
}

export interface LiveScheduleContextSnapshot {
  currentYear: number;
  currentMonthCode: string;
  currentMonthName: string;
  todayJalali: string;
  shiftWorkers: string[];
  supervisors: string[];
  workerStatsSummary: string;
  conflictsSummary: string;
  scheduleSummary: string;
  processesSummary: string;
  swapRequestsSummary: string;
  existingMonthsSummary: string;
  fairnessOverview: string;
  recommendedNextMonth: NextMonthSuggestionContext;
  tailBoundarySummary: string;
  stats: LiveContextStats;
}

function normalizeDateKey(dateStr: string): string {
  const parts = toEnglishDigits(dateStr || '').trim().split('/');
  if (parts.length !== 3) return toEnglishDigits(dateStr || '').trim();
  return `${parts[0].padStart(4, '0')}/${parts[1].padStart(2, '0')}/${parts[2].padStart(2, '0')}`;
}

function isRealPerson(name?: string): boolean {
  const n = (name || '').trim();
  return Boolean(n && n !== 'نامشخص' && n !== '-' && n !== '—');
}

const PROCESS_CATEGORY_FA: Record<string, string> = {
  CellCulture: 'کشت سلول',
  VesselPrep: 'آماده‌سازی مخزن',
  VirusInoculation: 'تلقیح ویروس',
  Inactivation: 'این‌اکتیویشن',
  Downstream: 'فرمولاسیون/پایین‌دستی',
  Monitoring: 'پایش و کنترل کیفی',
  MediaPrep: 'آماده‌سازی محیط کشت',
  Other: 'سایر',
};

const PROCESS_STATUS_FA: Record<string, string> = {
  planned: 'برنامه‌ریزی‌شده',
  in_progress: 'در حال اجرا',
  completed: 'تکمیل‌شده',
};

/**
 * Builds a concise, accurate live snapshot of the current Jalali month's
 * shifts, fairness scores, conflict/fatigue alerts, swap requests, and bioprocesses
 * to ground Gemini responses in real factory data.
 */
export function buildLiveScheduleContext(params: {
  schedule: ShiftEntry[];
  personnelList: Personnel[];
  currentYear: number;
  currentMonthCode: string;
  currentMonthName: string;
  dailyProcesses?: DailyProcessMap;
  swapRequests?: ShiftSwapRequest[];
}): LiveScheduleContextSnapshot {
  const {
    schedule: rawSchedule,
    personnelList: rawPersonnelList,
    currentYear,
    currentMonthCode,
    currentMonthName,
    dailyProcesses,
    swapRequests,
  } = params;

  const schedule = Array.isArray(rawSchedule) ? rawSchedule : [];
  const personnelList = Array.isArray(rawPersonnelList) ? rawPersonnelList : [];

  const yearStr = String(currentYear);
  const monthPadded = currentMonthCode.padStart(2, '0');
  const monthPrefix = `${yearStr}/${monthPadded}/`;

  const monthEntries = schedule
    .filter((entry) => normalizeDateKey(entry.date).startsWith(monthPrefix))
    .sort((a, b) => normalizeDateKey(a.date).localeCompare(normalizeDateKey(b.date)));

  const activeShiftWorkers = personnelList
    .filter((p) => p.isActive && p.roles.includes('Shift'))
    .map((p) => p.name);

  const activeSupervisors = personnelList
    .filter((p) => p.isActive && p.roles.includes('Supervisor'))
    .map((p) => p.name);

  // 1. Worker fairness & shift workload stats for the current month
  const workerMap = new Map<
    string,
    { day: number; night: number; holidayShifts: number; totalHours: number; weightedScore: number }
  >();

  for (const name of activeShiftWorkers) {
    workerMap.set(name, { day: 0, night: 0, holidayShifts: 0, totalHours: 0, weightedScore: 0 });
  }

  const addWorkerShift = (name: string | undefined, kind: 'day' | 'night', isHoliday: boolean) => {
    if (!isRealPerson(name)) return;
    const trimmed = name!.trim();
    const cur = workerMap.get(trimmed) || {
      day: 0,
      night: 0,
      holidayShifts: 0,
      totalHours: 0,
      weightedScore: 0,
    };
    if (kind === 'day') {
      cur.day += 1;
      cur.totalHours += SHIFT_WEIGHTS.dayHours;
      cur.weightedScore += SHIFT_WEIGHTS.dayHours;
    } else {
      cur.night += 1;
      cur.totalHours += SHIFT_WEIGHTS.nightHours;
      cur.weightedScore += SHIFT_WEIGHTS.nightHours * SHIFT_WEIGHTS.nightMultiplier;
    }
    if (isHoliday) cur.holidayShifts += 1;
    workerMap.set(trimmed, cur);
  };

  for (const entry of monthEntries) {
    addWorkerShift(entry.dayShiftPerson, 'day', entry.isHoliday);
    entry.extraDayPersons?.forEach((p) => addWorkerShift(p, 'day', entry.isHoliday));
    addWorkerShift(entry.nightShiftPerson, 'night', entry.isHoliday);
    entry.extraNightPersons?.forEach((p) => addWorkerShift(p, 'night', entry.isHoliday));
  }

  const sortedStats = Array.from(workerMap.entries()).sort(
    (a, b) => b[1].weightedScore - a[1].weightedScore
  );

  const workerStatsSummary =
    sortedStats.length > 0
      ? sortedStats
          .map(
            ([name, s]) =>
              `- ${name}: ${s.day} روزکار، ${s.night} شب‌کار، مجموع ${s.totalHours} ساعت، امتیاز وزنی ${s.weightedScore.toFixed(1)} (${s.holidayShifts} شیفت تعطیل)`
          )
          .join('\n')
      : 'آماری برای ماه جاری ثبت نشده است.';

  // 2. Conflicts & fatigue alerts across the current month
  const monthDates = monthEntries.map((e) => normalizeDateKey(e.date));
  const monthDateSet = new Set(monthDates);
  const allMonthConflicts =
    monthDates.length > 0
      ? detectShiftConflictsAroundDates(schedule, monthDates).filter((issue) =>
          issue.dates.some((d) => monthDateSet.has(d))
        )
      : [];

  const criticalConflictsCount = allMonthConflicts.filter((c) => c.severity === 'critical').length;
  const conflictsSummary =
    allMonthConflicts.length > 0
      ? allMonthConflicts
          .slice(0, 25)
          .map(
            (c) =>
              `- [${c.severity === 'critical' ? 'بحرانی' : 'هشدار خستگی'}] ${c.title}: ${c.description}`
          )
          .join('\n')
      : 'هیچ تداخل یا هشدار خستگی شیفتی در ماه جاری وجود ندارد.';

  // 3. Compact full day-by-day schedule for current month
  const scheduleSummary =
    monthEntries.length > 0
      ? monthEntries
          .map((e) => {
            const dayAll = [
              e.dayShiftPerson || 'نامشخص',
              ...(e.extraDayPersons || []).filter(isRealPerson),
            ].join(' + ');
            const nightAll = [
              e.nightShiftPerson || 'نامشخص',
              ...(e.extraNightPersons || []).filter(isRealPerson),
            ].join(' + ');
            const hol = e.isHoliday ? ' [تعطیل]' : '';
            return `${e.date} (${e.dayName}${hol}) | روز: ${dayAll} | شب: ${nightAll} | آنکال: ${e.onCallPerson || 'نامشخص'}`;
          })
          .join('\n')
      : 'برنامه‌ای برای ماه جاری در جدول وجود ندارد.';

  // 4. Bioprocess tasks in current month
  const processLines: string[] = [];
  let processesCount = 0;
  if (dailyProcesses) {
    const matchingDates = Object.keys(dailyProcesses)
      .filter((k) => normalizeDateKey(k).startsWith(monthPrefix))
      .sort((a, b) => normalizeDateKey(a).localeCompare(normalizeDateKey(b)));

    for (const dateKey of matchingDates) {
      const tasks = dailyProcesses[dateKey] || [];
      for (const task of tasks) {
        processesCount += 1;
        if (processLines.length < 40) {
          const metaParts: string[] = [];
          if (task.category) metaParts.push(PROCESS_CATEGORY_FA[task.category] || task.category);
          if (task.vessel) metaParts.push(`مخزن: ${task.vessel}`);
          if (task.strain) metaParts.push(`سویه: ${task.strain}`);
          if (task.phase) metaParts.push(`فاز: ${task.phase}`);
          if (task.status) metaParts.push(`وضعیت: ${PROCESS_STATUS_FA[task.status] || task.status}`);
          if (task.assignedStaff?.length) metaParts.push(`مسئول: ${task.assignedStaff.join('، ')}`);
          const detailsNote = task.details ? ` | توضیح: ${task.details.slice(0, 80)}` : '';
          processLines.push(
            `- ${dateKey}: ${task.title}${metaParts.length ? ` (${metaParts.join(' • ')})` : ''}${detailsNote}`
          );
        }
      }
    }
  }
  const processesSummary =
    processLines.length > 0
      ? processLines.join('\n')
      : 'پروسه تولیدی برای ماه جاری ثبت نشده است.';

  // 5. Shift swap requests summary
  const allSwaps = Array.isArray(swapRequests) ? swapRequests : [];
  const pendingSwaps = allSwaps.filter((s) => s.status === 'pending');
  const recentSwaps = allSwaps.slice(0, 12);
  const swapStatusFa: Record<string, string> = {
    pending: 'در انتظار تأیید مدیر',
    approved: 'تأییدشده',
    rejected: 'ردشده',
    cancelled: 'لغوشده',
  };

  const swapRequestsSummary =
    recentSwaps.length > 0
      ? recentSwaps
          .map((s) => {
            const typeLabel = s.requestType === 'mutual_swap' ? 'تعویض دوطرفه' : 'واگذاری شیفت';
            const srcShift = s.sourceShiftType === 'Day' ? 'روز' : 'شب';
            const dstPart =
              s.requestType === 'mutual_swap' && s.targetDate
                ? ` با شیفت ${s.targetShiftType === 'Day' ? 'روز' : 'شب'} ${s.targetDate} (${s.targetPersonName})`
                : ` به ${s.targetPersonName}`;
            return `- [${swapStatusFa[s.status] || s.status}] ${typeLabel}: ${s.requesterName} (${srcShift} ${s.sourceDate})${dstPart}${s.reason ? ` — دلیل: ${s.reason}` : ''}`;
          })
          .join('\n')
      : 'هیچ درخواست جابه‌جایی شیفتی ثبت نشده است.';

  const todayJalali = toPersianDigits(getTodayPersianDateStr());

  // 6. Existing scheduled months, recommended next month & boundary continuity
  const monthCountsMap = new Map<string, number>();
  const allSortedSchedule = [...schedule].sort((a, b) =>
    normalizeDateKey(a.date).localeCompare(normalizeDateKey(b.date))
  );
  for (const entry of allSortedSchedule) {
    const norm = normalizeDateKey(entry.date);
    const parts = norm.split('/');
    if (parts.length === 3) {
      const ym = `${parts[0]}/${parts[1]}`;
      monthCountsMap.set(ym, (monthCountsMap.get(ym) || 0) + 1);
    }
  }

  const sortedMonthKeys = Array.from(monthCountsMap.keys()).sort();
  const existingMonthsSummary =
    sortedMonthKeys.length > 0
      ? sortedMonthKeys
          .map((ym) => {
            const [y, m] = ym.split('/');
            const mName = PERSIAN_MONTH_MAP.find((item) => item.code === m)?.name || m;
            return `${mName} ${y} (${ym} · ${monthCountsMap.get(ym)} روز)`;
          })
          .join('، ')
      : 'هنوز ماهی در جدول ثبت نشده است.';

  const latestYm =
    sortedMonthKeys.length > 0
      ? sortedMonthKeys[sortedMonthKeys.length - 1]
      : `${yearStr}/${monthPadded}`;
  const [latestYStr, latestMStr] = latestYm.split('/');
  let nextYear = parseInt(latestYStr, 10) || currentYear;
  let nextMonthNum = (parseInt(latestMStr, 10) || parseInt(monthPadded, 10)) + 1;
  if (nextMonthNum > 12) {
    nextMonthNum = 1;
    nextYear += 1;
  }
  const nextMonthCode = String(nextMonthNum).padStart(2, '0');
  const nextMonthName =
    PERSIAN_MONTH_MAP.find((item) => item.code === nextMonthCode)?.name || nextMonthCode;
  const isNextLeap =
    nextMonthCode === '12' &&
    getNextJalaliDate(`${nextYear}/12/29`, 1) === `${nextYear}/12/30`;
  const nextDaysInMonth = getDaysInPersianMonth(nextMonthCode, isNextLeap);
  const nextFirstDayWeekday = getDayNameForJalali(nextYear, nextMonthNum, 1);
  const nextOfficialHolidays = OFFICIAL_HOLIDAYS.filter((d) =>
    normalizeDateKey(d).startsWith(`${nextYear}/${nextMonthCode}/`)
  );

  const tailEntries = allSortedSchedule
    .filter((e) => normalizeDateKey(e.date) < `${nextYear}/${nextMonthCode}/01`)
    .slice(-2);
  const tailBoundarySummary =
    tailEntries.length > 0
      ? tailEntries
          .map(
            (e) =>
              `${e.date} (${e.dayName}) | روز: ${e.dayShiftPerson} | شب: ${e.nightShiftPerson} | آنکال: ${e.onCallPerson}`
          )
          .join('\n')
      : 'داده مرزی از ماه قبل ثبت نشده است.';

  // 7. Fairness overview for the active viewed month
  const fairnessReport =
    monthEntries.length > 0
      ? computeFairnessReport({
          entries: monthEntries,
          shiftWorkers: activeShiftWorkers,
          personnelList,
          metricMode: 'weighted',
          timeframeLabel: `${currentMonthName} ${toPersianDigits(currentYear)}`,
        })
      : null;
  const fairnessOverview = fairnessReport
    ? `شاخص عدالت: ${fairnessReport.fairnessScore}٪ | میانگین وزنی: ${formatDecimalPersian(
        fairnessReport.meanWeightedHours
      )} ساعت | شکاف بیشترین و کمترین بار: ${formatDecimalPersian(
        fairnessReport.rangeGap
      )} ساعت | موارد خستگی: ${fairnessReport.fatigueCount} نفر${
        fairnessReport.balancingSuggestion ? ` | ${fairnessReport.balancingSuggestion}` : ''
      }`
    : 'برنامه‌ای برای محاسبه عدالت ماه جاری ثبت نشده است.';

  return {
    currentYear,
    currentMonthCode,
    currentMonthName,
    todayJalali,
    shiftWorkers: activeShiftWorkers,
    supervisors: activeSupervisors,
    workerStatsSummary,
    conflictsSummary,
    scheduleSummary,
    processesSummary,
    swapRequestsSummary,
    existingMonthsSummary,
    fairnessOverview,
    recommendedNextMonth: {
      year: nextYear,
      monthCode: nextMonthCode,
      monthName: nextMonthName,
      daysInMonth: nextDaysInMonth,
      firstDayWeekday: nextFirstDayWeekday,
      officialHolidays: nextOfficialHolidays,
    },
    tailBoundarySummary,
    stats: {
      monthDaysCount: monthEntries.length,
      conflictsCount: allMonthConflicts.length,
      criticalConflictsCount,
      processesCount,
      pendingSwapsCount: pendingSwaps.length,
    },
  };
}
