import { OFFICIAL_HOLIDAYS, SKILL_LEVEL_LABELS, SPECIALIZED_PROCESS_CATEGORIES } from '../constants';
import {
  DailyProcessMap,
  Personnel,
  PublishedRange,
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
  personnelDirectorySummary: string;
  workerStatsSummary: string;
  conflictsSummary: string;
  allConflictsSummary: string;
  scheduleSummary: string;
  allMonthsScheduleSummary: string;
  processesSummary: string;
  allProcessesSummary: string;
  swapRequestsSummary: string;
  existingMonthsSummary: string;
  settingsSummary: string;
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

function formatCompactScheduleLine(e: ShiftEntry): string {
  const dayAll = [
    e.dayShiftPerson || 'نامشخص',
    ...(e.extraDayPersons || []).filter(isRealPerson),
  ].join('+');
  const nightAll = [
    e.nightShiftPerson || 'نامشخص',
    ...(e.extraNightPersons || []).filter(isRealPerson),
  ].join('+');
  const hol = e.isHoliday ? ' [تعطیل]' : '';
  return `${e.date} (${e.dayName}${hol}) | ر: ${dayAll} | ش: ${nightAll} | آ: ${e.onCallPerson || 'نامشخص'}`;
}

/**
 * Builds a complete, accurate live read snapshot of the entire ShiftFlow workspace
 * (all scheduled months, active/inactive personnel, conflicts, processes, swap requests, and settings)
 * to ground Gemini responses and read/write actions in real factory data.
 */
export function buildLiveScheduleContext(params: {
  schedule: ShiftEntry[];
  personnelList: Personnel[];
  currentYear: number;
  currentMonthCode: string;
  currentMonthName: string;
  dailyProcesses?: DailyProcessMap;
  swapRequests?: ShiftSwapRequest[];
  unlockedMonths?: string[];
  publishedRange?: PublishedRange | null;
}): LiveScheduleContextSnapshot {
  const {
    schedule: rawSchedule,
    personnelList: rawPersonnelList,
    currentYear,
    currentMonthCode,
    currentMonthName,
    dailyProcesses,
    swapRequests,
    unlockedMonths,
    publishedRange,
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

  const personnelDirectorySummary =
    personnelList.length > 0
      ? personnelList
          .map((p) => {
            const roleLabels = p.roles
              .map((r) => (r === 'Shift' ? 'کارشناس شیفت' : 'سرپرست آنکال'))
              .join(' + ');
            const skillTag = p.roles.includes('Shift')
              ? ` | سطح مهارت: ${SKILL_LEVEL_LABELS[p.skillLevel || 'specialist']}`
              : '';
            return `- ${p.name} | نقش: ${roleLabels || 'نامشخص'}${skillTag} | وضعیت: ${
              p.isActive ? 'فعال' : 'غیرفعال'
            }`;
          })
          .join('\n')
      : 'پرسنلی ثبت نشده است.';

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

  // 2. Conflicts & fatigue alerts across current month AND full schedule
  const monthDates = monthEntries.map((e) => normalizeDateKey(e.date));
  const monthDateSet = new Set(monthDates);
  const allDates = schedule
    .map((e) => normalizeDateKey(e.date))
    .filter(Boolean);
  const allConflicts =
    allDates.length > 0 ? detectShiftConflictsAroundDates(schedule, allDates) : [];
  const allMonthConflicts =
    monthDates.length > 0
      ? allConflicts.filter((issue) => issue.dates.some((d) => monthDateSet.has(d)))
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

  const allConflictsSummary =
    allConflicts.length > 0
      ? allConflicts
          .slice(0, 45)
          .map(
            (c) =>
              `- [${c.severity === 'critical' ? 'بحرانی' : 'هشدار خستگی'}] ${c.title}: ${c.description}`
          )
          .join('\n')
      : 'هیچ تداخل یا هشدار خستگی در کل جدول ثبت نشده است.';

  // 3. Compact full day-by-day schedule for current month AND all other scheduled months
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

  const allSortedSchedule = [...schedule].sort((a, b) =>
    normalizeDateKey(a.date).localeCompare(normalizeDateKey(b.date))
  );
  const entriesByYm = new Map<string, ShiftEntry[]>();
  const monthCountsMap = new Map<string, number>();

  for (const entry of allSortedSchedule) {
    const norm = normalizeDateKey(entry.date);
    const parts = norm.split('/');
    if (parts.length === 3) {
      const ym = `${parts[0]}/${parts[1]}`;
      monthCountsMap.set(ym, (monthCountsMap.get(ym) || 0) + 1);
      const arr = entriesByYm.get(ym) || [];
      arr.push(entry);
      entriesByYm.set(ym, arr);
    }
  }

  const activeYm = `${yearStr}/${monthPadded}`;
  const sortedMonthKeys = Array.from(monthCountsMap.keys()).sort();
  const otherMonthBlocks: string[] = [];
  let totalOtherLines = 0;
  for (const ym of sortedMonthKeys) {
    if (ym === activeYm) continue;
    const [y, m] = ym.split('/');
    const mName = PERSIAN_MONTH_MAP.find((item) => item.code === m)?.name || m;
    const list = entriesByYm.get(ym) || [];
    if (totalOtherLines + list.length <= 260) {
      otherMonthBlocks.push(
        `### ${mName} ${y} (${ym} · ${list.length} روز)\n${list
          .map(formatCompactScheduleLine)
          .join('\n')}`
      );
      totalOtherLines += list.length;
    } else {
      otherMonthBlocks.push(
        `### ${mName} ${y} (${ym} · ${list.length} روز) — شروع: ${list[0]?.date} تا ${list[list.length - 1]?.date}`
      );
    }
  }
  const allMonthsScheduleSummary =
    otherMonthBlocks.length > 0
      ? otherMonthBlocks.join('\n\n')
      : 'به جز ماه جاری، ماه دیگری در جدول ثبت نشده است.';

  // 4. Bioprocess tasks in current month AND across all months
  const processLines: string[] = [];
  const allProcessLines: string[] = [];
  let processesCount = 0;
  if (dailyProcesses) {
    const allDatesWithProcess = Object.keys(dailyProcesses).sort((a, b) =>
      normalizeDateKey(a).localeCompare(normalizeDateKey(b))
    );

    for (const dateKey of allDatesWithProcess) {
      const isCurrentMonth = normalizeDateKey(dateKey).startsWith(monthPrefix);
      const tasks = dailyProcesses[dateKey] || [];
      for (const task of tasks) {
        const metaParts: string[] = [];
        if (task.category) metaParts.push(PROCESS_CATEGORY_FA[task.category] || task.category);
        if (task.category && SPECIALIZED_PROCESS_CATEGORIES.includes(task.category)) {
          metaParts.push('عملیات تخصصی — نیازمند کارشناس متخصص');
        }
        if (task.vessel) metaParts.push(`مخزن: ${task.vessel}`);
        if (task.strain) metaParts.push(`سویه: ${task.strain}`);
        if (task.phase) metaParts.push(`فاز: ${task.phase}`);
        if (task.status) metaParts.push(`وضعیت: ${PROCESS_STATUS_FA[task.status] || task.status}`);
        if (task.assignedStaff?.length) metaParts.push(`مسئول: ${task.assignedStaff.join('، ')}`);
        const detailsNote = task.details ? ` | توضیح: ${task.details.slice(0, 80)}` : '';
        const formattedLine = `- ${dateKey} [id:${task.id}]: ${task.title}${
          metaParts.length ? ` (${metaParts.join(' • ')})` : ''
        }${detailsNote}`;

        if (allProcessLines.length < 100) {
          allProcessLines.push(formattedLine);
        }
        if (isCurrentMonth) {
          processesCount += 1;
          if (processLines.length < 40) {
            processLines.push(formattedLine);
          }
        }
      }
    }
  }
  const processesSummary =
    processLines.length > 0
      ? processLines.join('\n')
      : 'پروسه تولیدی برای ماه جاری ثبت نشده است.';
  const allProcessesSummary =
    allProcessLines.length > 0
      ? allProcessLines.join('\n')
      : 'هیچ پروسه تولیدی در سامانه ثبت نشده است.';

  // 5. Shift swap requests summary (with IDs for approve/reject)
  const allSwaps = Array.isArray(swapRequests) ? swapRequests : [];
  const pendingSwaps = allSwaps.filter((s) => s.status === 'pending');
  const recentSwaps = allSwaps.slice(0, 20);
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
            return `- [id:${s.id}] [${swapStatusFa[s.status] || s.status}] ${typeLabel}: ${s.requesterName} (${srcShift} ${s.sourceDate})${dstPart}${s.reason ? ` — دلیل: ${s.reason}` : ''}`;
          })
          .join('\n')
      : 'هیچ درخواست جابه‌جایی شیفتی ثبت نشده است.';

  const todayJalali = toPersianDigits(getTodayPersianDateStr());

  // 6. Existing scheduled months, recommended next month & boundary continuity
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

  // 7. Workspace lock & published range summary
  const unlockedList = Array.isArray(unlockedMonths) ? unlockedMonths : [];
  const unlockedStr =
    unlockedList.length > 0 ? unlockedList.join('، ') : 'همه ماه‌ها در حالت قفل پیش‌فرض';
  const pubStr = publishedRange?.isActive
    ? `فعال از ${publishedRange.from.year}/${publishedRange.from.month}/${publishedRange.from.day} تا ${publishedRange.to.year}/${publishedRange.to.month}/${publishedRange.to.day}`
    : 'غیرفعال (تمام ماه‌های ثبت‌شده قابل مشاهده است)';
  const settingsSummary = `ماه‌های بازشده برای ویرایش: ${unlockedStr} | محدوده انتشار عمومی: ${pubStr}`;

  // 8. Fairness overview for the active viewed month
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
    personnelDirectorySummary,
    workerStatsSummary,
    conflictsSummary,
    allConflictsSummary,
    scheduleSummary,
    allMonthsScheduleSummary,
    processesSummary,
    allProcessesSummary,
    swapRequestsSummary,
    existingMonthsSummary,
    settingsSummary,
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
