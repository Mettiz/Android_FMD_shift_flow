import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  Check,
  CheckCircle2,
  Lock,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import {
  DailyProcessMap,
  Personnel,
  PinnedShiftSlot,
  ProcessCategory,
  SHIFT_WEIGHTS,
  ShiftEntry,
} from '../types';
import {
  OFFICIAL_HOLIDAYS,
  SKILL_LEVEL_LABELS,
  SPECIALIZED_PROCESS_CATEGORIES,
} from '../constants';
import {
  getDayNameForJalali,
  getPayrollMonthKeyForDate,
  toEnglishDigits,
  toPersianDigits,
} from '../utils/persianDate';
import {
  buildConstraintDescription,
  ConstraintType,
  getDaysInPersianMonth,
  optimizeMonthSchedule,
  OptimizeMonthResult,
  ShiftConstraintRule,
  WEEK_DAYS,
} from '../utils/scheduler';

interface SmartScheduleOptimizerModalProps {
  isOpen: boolean;
  onClose: () => void;
  year: number;
  monthCode: string;
  monthName: string;
  fullSchedule: ShiftEntry[];
  personnelList: Personnel[];
  dailyProcesses?: DailyProcessMap;
  pinnedSlots: PinnedShiftSlot[];
  lockedPayrollMonths?: string[];
  onTogglePinSlot: (date: string, shiftType: 'Day' | 'Night') => void;
  onApplySchedule: (year: number, monthCode: string, entries: ShiftEntry[]) => void;
}

type ModalTab = 'calendar' | 'constraints' | 'results';
type ScopePreset = 'all' | 'first_two_weeks' | 'second_half' | 'week1' | 'week2' | 'custom';

const RULE_TYPE_OPTIONS: { value: ConstraintType; label: string }[] = [
  { value: 'no_night_on_days', label: 'عدم شیفت شب در روزهای هفته' },
  { value: 'present_on_days', label: 'حضور روزانه اداری (بدون شب قبل و همان شب)' },
  { value: 'no_shift_on_days', label: 'عدم هرگونه شیفت (روز و شب)' },
  { value: 'force_day_on_days', label: 'اولویت شیفت روز' },
  { value: 'force_night_on_days', label: 'اولویت شیفت شب' },
  { value: 'auxiliary_night_on_days', label: 'کمکی شیفت شب در روزهای هفته' },
  { value: 'auxiliary_day_on_days', label: 'کمکی شیفت روز در روزهای هفته' },
  { value: 'unavailable_dates', label: 'مرخصی یا عدم حضور در تاریخ‌های خاص ماه' },
];

const SCOPE_PRESET_OPTIONS: { value: ScopePreset; label: string }[] = [
  { value: 'all', label: 'کل ماه' },
  { value: 'first_two_weeks', label: 'دو هفته اول (روز ۱ تا ۱۵)' },
  { value: 'second_half', label: 'نیمه دوم ماه (روز ۱۶ تا پایان)' },
  { value: 'week1', label: 'هفته اول (روز ۱ تا ۷)' },
  { value: 'week2', label: 'هفته دوم (روز ۸ تا ۱۴)' },
  { value: 'custom', label: 'بازه روز دلخواه' },
];

const normalizeDateKey = (d: string): string => {
  const parts = String(d || '').trim().split('/');
  if (parts.length !== 3) return String(d || '').trim();
  return `${parts[0]}/${parts[1].padStart(2, '0')}/${parts[2].padStart(2, '0')}`;
};

export const SmartScheduleOptimizerModal: React.FC<SmartScheduleOptimizerModalProps> = ({
  isOpen,
  onClose,
  year,
  monthCode,
  monthName,
  fullSchedule,
  personnelList,
  dailyProcesses = {},
  pinnedSlots,
  lockedPayrollMonths = [],
  onTogglePinSlot,
  onApplySchedule,
}) => {
  const lockedPayrollSet = useMemo(() => new Set(lockedPayrollMonths), [lockedPayrollMonths]);

  const activeShiftPersonnel = useMemo(
    () => personnelList.filter((p) => p.isActive && p.roles.includes('Shift')),
    [personnelList]
  );

  const monthDaysInfo = useMemo(() => {
    const isLeap = year === 1403 || year === 1408;
    const daysCount = getDaysInPersianMonth(monthCode, isLeap);
    const monthNum = parseInt(monthCode, 10) || 1;
    const prefix = `${year}/${monthCode}`;
    const existingByDate = new Map<string, ShiftEntry>();
    fullSchedule.forEach((e) => {
      const k = normalizeDateKey(e.date);
      if (k.startsWith(`${prefix}/`)) existingByDate.set(k, e);
    });

    return Array.from({ length: daysCount }, (_, idx) => {
      const dayNum = idx + 1;
      const dateStr = `${prefix}/${String(dayNum).padStart(2, '0')}`;
      const dayName = getDayNameForJalali(year, monthNum, dayNum);
      const existing = existingByDate.get(dateStr);
      const tasks = dailyProcesses[dateStr] || dailyProcesses[existing?.date || ''] || [];
      const hasProcessSpecialized = tasks.some((t) =>
        SPECIALIZED_PROCESS_CATEGORIES.includes(t.category as ProcessCategory)
      );
      const defaultHoliday = existing
        ? Boolean(existing.isHoliday || dayName === 'جمعه')
        : dayName === 'جمعه' || OFFICIAL_HOLIDAYS.includes(dateStr);
      const payrollKey = getPayrollMonthKeyForDate(dateStr);
      const isPayrollLocked = Boolean(payrollKey && lockedPayrollSet.has(payrollKey));

      return {
        dayNum,
        dateStr,
        dayName,
        existing,
        tasks,
        hasProcessSpecialized,
        defaultHoliday,
        payrollKey,
        isPayrollLocked,
      };
    });
  }, [year, monthCode, fullSchedule, dailyProcesses, lockedPayrollSet]);

  const [activeTab, setActiveTab] = useState<ModalTab>('results');
  const [holidayDates, setHolidayDates] = useState<string[]>([]);
  const [specializedDates, setSpecializedDates] = useState<string[]>([]);
  const [constraints, setConstraints] = useState<ShiftConstraintRule[]>([]);

  // Optimization switches
  const [avoidEveryOtherNight, setAvoidEveryOtherNight] = useState(true);
  const [avoidConsecutiveDays, setAvoidConsecutiveDays] = useState(true);
  const [balanceHolidaysAndWeekends, setBalanceHolidaysAndWeekends] = useState(true);
  const [enforceSpecialistOnSpecializedDays, setEnforceSpecialistOnSpecializedDays] = useState(true);

  // Rule builder form state
  const [rulePerson, setRulePerson] = useState<string>('');
  const [ruleType, setRuleType] = useState<ConstraintType>('no_night_on_days');
  const [ruleWeekdays, setRuleWeekdays] = useState<string[]>(['شنبه', 'سه‌شنبه']);
  const [ruleScopePreset, setRuleScopePreset] = useState<ScopePreset>('all');
  const [customStartDay, setCustomStartDay] = useState<string>('1');
  const [customEndDay, setCustomEndDay] = useState<string>('15');
  const [unavailableDaysInput, setUnavailableDaysInput] = useState<string>('');
  const [formError, setFormError] = useState<string | null>(null);

  const [showDayPreview, setShowDayPreview] = useState(false);

  // Re-initialize month-specific holidays, specialized days & rule person when opened or month changes
  useEffect(() => {
    if (!isOpen) return;
    setHolidayDates(monthDaysInfo.filter((d) => d.defaultHoliday).map((d) => d.dateStr));
    setSpecializedDates(
      monthDaysInfo.filter((d) => d.hasProcessSpecialized).map((d) => d.dateStr)
    );
    if (!rulePerson && activeShiftPersonnel.length > 0) {
      setRulePerson(activeShiftPersonnel[0].name);
    }
    setFormError(null);
  }, [isOpen, year, monthCode]);

  const holidaySet = useMemo(() => new Set(holidayDates.map(normalizeDateKey)), [holidayDates]);
  const specializedSet = useMemo(
    () => new Set(specializedDates.map(normalizeDateKey)),
    [specializedDates]
  );

  const pinnedInMonth = useMemo(() => {
    const prefix = `${year}/${monthCode}/`;
    return pinnedSlots.filter((p) => normalizeDateKey(p.date).startsWith(prefix));
  }, [pinnedSlots, year, monthCode]);

  const effectivePinnedSlots = useMemo(() => {
    const map = new Map<string, PinnedShiftSlot>();
    pinnedInMonth.forEach((p) => {
      map.set(`${normalizeDateKey(p.date)}|${p.shiftType}`, p);
    });
    monthDaysInfo.forEach((d) => {
      if (d.isPayrollLocked) {
        map.set(`${d.dateStr}|Day`, { date: d.dateStr, shiftType: 'Day' });
        map.set(`${d.dateStr}|Night`, { date: d.dateStr, shiftType: 'Night' });
      }
    });
    return Array.from(map.values());
  }, [pinnedInMonth, monthDaysInfo]);

  const payrollLockedDaysCount = useMemo(
    () => monthDaysInfo.filter((d) => d.isPayrollLocked).length,
    [monthDaysInfo]
  );

  const pinnedSet = useMemo(
    () => new Set(pinnedInMonth.map((p) => `${normalizeDateKey(p.date)}|${p.shiftType}`)),
    [pinnedInMonth]
  );

  // Compute optimization synchronously (fast deterministic SA ~15-25ms)
  const [recalcNonce, setRecalcNonce] = useState(0);
  const optimizationResult: OptimizeMonthResult | null = useMemo(() => {
    if (!isOpen) return null;
    return optimizeMonthSchedule(fullSchedule, year, monthCode, personnelList, constraints, {
      dailyProcesses,
      customHolidayDates: holidayDates,
      customSpecializedDates: specializedDates,
      pinnedSlots: effectivePinnedSlots,
      avoidEveryOtherNight,
      avoidConsecutiveDays,
      balanceHolidaysAndWeekends,
      enforceSpecialistOnSpecializedDays,
    });
  }, [
    isOpen,
    fullSchedule,
    year,
    monthCode,
    personnelList,
    constraints,
    dailyProcesses,
    holidayDates,
    specializedDates,
    effectivePinnedSlots,
    avoidEveryOtherNight,
    avoidConsecutiveDays,
    balanceHolidaysAndWeekends,
    enforceSpecialistOnSpecializedDays,
    recalcNonce,
  ]);

  const existingByDate = useMemo(() => {
    const map = new Map<string, ShiftEntry>();
    monthDaysInfo.forEach((d) => {
      if (d.existing) map.set(d.dateStr, d.existing);
    });
    return map;
  }, [monthDaysInfo]);

  const workerBreakdown = useMemo(() => {
    if (!optimizationResult) return [];
    const holSet = holidaySet;
    return activeShiftPersonnel.map((p) => {
      let dayCount = 0;
      let nightCount = 0;
      let holCount = 0;
      let thuCount = 0;
      let friCount = 0;

      optimizationResult.schedule.forEach((e) => {
        const isHol = Boolean(e.isHoliday || holSet.has(normalizeDateKey(e.date)));
        if (e.dayShiftPerson === p.name) {
          dayCount++;
          if (isHol) holCount++;
          if (e.dayName === 'پنج‌شنبه') thuCount++;
          if (e.dayName === 'جمعه') friCount++;
        }
        if (e.nightShiftPerson === p.name) {
          nightCount++;
          if (isHol) holCount++;
          if (e.dayName === 'پنج‌شنبه') thuCount++;
          if (e.dayName === 'جمعه') friCount++;
        }
      });

      const weighted =
        dayCount * SHIFT_WEIGHTS.dayHours +
        nightCount * SHIFT_WEIGHTS.nightHours * SHIFT_WEIGHTS.nightMultiplier;

      return {
        name: p.name,
        skillLabel: SKILL_LEVEL_LABELS[p.skillLevel || 'specialist'],
        skillLevel: p.skillLevel || 'specialist',
        dayCount,
        nightCount,
        holCount,
        thuCount,
        friCount,
        weighted,
      };
    });
  }, [optimizationResult, activeShiftPersonnel, holidaySet]);

  if (!isOpen) return null;

  const toggleDateInList = (
    dateStr: string,
    setter: React.Dispatch<React.SetStateAction<string[]>>
  ) => {
    const norm = normalizeDateKey(dateStr);
    setter((prev) =>
      prev.some((d) => normalizeDateKey(d) === norm)
        ? prev.filter((d) => normalizeDateKey(d) !== norm)
        : [...prev, norm]
    );
  };

  const toggleWeekday = (wd: string) => {
    setRuleWeekdays((prev) =>
      prev.includes(wd) ? prev.filter((x) => x !== wd) : [...prev, wd]
    );
  };

  const handleAddRule = () => {
    setFormError(null);
    const person = rulePerson || activeShiftPersonnel[0]?.name;
    if (!person) {
      setFormError('همکار فعال برای ثبت شرط یافت نشد.');
      return;
    }

    if (ruleType === 'unavailable_dates') {
      const parsedDays = toEnglishDigits(unavailableDaysInput)
        .split(/[\s،,.-]+/)
        .map((s) => parseInt(s.trim(), 10))
        .filter((n) => Number.isFinite(n) && n >= 1 && n <= monthDaysInfo.length);
      const uniqueDays = Array.from(new Set(parsedDays)).sort((a, b) => a - b);
      if (uniqueDays.length === 0) {
        setFormError('لطفاً شماره روزهای ماه (مثلاً ۵، ۱۲، ۱۸) را وارد کنید.');
        return;
      }
      const base = {
        personName: person,
        type: ruleType,
        daysOfMonth: uniqueDays,
      };
      const newRule: ShiftConstraintRule = {
        ...base,
        id: `opt-rule-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        description: buildConstraintDescription(base),
      };
      setConstraints((prev) => [...prev, newRule]);
      setUnavailableDaysInput('');
      return;
    }

    if (ruleWeekdays.length === 0) {
      setFormError('حداقل یک روز هفته انتخاب کنید.');
      return;
    }

    let startDay: number | undefined;
    let endDay: number | undefined;
    if (ruleScopePreset === 'first_two_weeks') {
      startDay = 1;
      endDay = 15;
    } else if (ruleScopePreset === 'second_half') {
      startDay = 16;
      endDay = monthDaysInfo.length;
    } else if (ruleScopePreset === 'week1') {
      startDay = 1;
      endDay = 7;
    } else if (ruleScopePreset === 'week2') {
      startDay = 8;
      endDay = 14;
    } else if (ruleScopePreset === 'custom') {
      const s = parseInt(toEnglishDigits(customStartDay), 10);
      const e = parseInt(toEnglishDigits(customEndDay), 10);
      if (!Number.isFinite(s) || !Number.isFinite(e) || s < 1 || e > monthDaysInfo.length || s > e) {
        setFormError('بازه روز دلخواه معتبر نیست (روز شروع باید کمتر یا مساوی روز پایان باشد).');
        return;
      }
      startDay = s;
      endDay = e;
    }

    const orderedWeekdays = WEEK_DAYS.filter((wd) => ruleWeekdays.includes(wd));
    const base = {
      personName: person,
      type: ruleType,
      weekdays: orderedWeekdays,
      ...(startDay !== undefined ? { startDay } : {}),
      ...(endDay !== undefined ? { endDay } : {}),
    };
    const newRule: ShiftConstraintRule = {
      ...base,
      id: `opt-rule-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      description: buildConstraintDescription(base),
    };
    setConstraints((prev) => [...prev, newRule]);
  };

  const handleLoadOfficialHolidays = () => {
    setHolidayDates(
      monthDaysInfo
        .filter((d) => d.dayName === 'جمعه' || OFFICIAL_HOLIDAYS.includes(d.dateStr))
        .map((d) => d.dateStr)
    );
  };

  const handleResetSpecializedFromProcesses = () => {
    setSpecializedDates(
      monthDaysInfo.filter((d) => d.hasProcessSpecialized).map((d) => d.dateStr)
    );
  };

  const handleApply = () => {
    if (!optimizationResult) return;
    onApplySchedule(year, monthCode, optimizationResult.schedule);
    onClose();
  };

  const before = optimizationResult?.beforeMetrics;
  const after = optimizationResult?.afterMetrics;

  const metricRows =
    before && after
      ? [
          {
            label: 'تداخل بحرانی (هم‌زمانی یا شب به روز)',
            beforeVal: `${toPersianDigits(before.criticalConflictsCount)} مورد`,
            afterVal: `${toPersianDigits(after.criticalConflictsCount)} مورد`,
            improved: after.criticalConflictsCount < before.criticalConflictsCount,
            zeroGood: after.criticalConflictsCount === 0,
          },
          {
            label: 'شیفت یک‌شب‌درمیان',
            beforeVal: `${toPersianDigits(before.everyOtherNightCount)} مورد`,
            afterVal: `${toPersianDigits(after.everyOtherNightCount)} مورد`,
            improved: after.everyOtherNightCount < before.everyOtherNightCount,
            zeroGood: after.everyOtherNightCount === 0,
          },
          {
            label: '۳ روز کاری متوالی',
            beforeVal: `${toPersianDigits(before.threeConsecutiveDaysCount)} مورد`,
            afterVal: `${toPersianDigits(after.threeConsecutiveDaysCount)} مورد`,
            improved: after.threeConsecutiveDaysCount < before.threeConsecutiveDaysCount,
            zeroGood: after.threeConsecutiveDaysCount === 0,
          },
          {
            label: 'نیاز کارشناس تخصصی در روزهای تولید',
            beforeVal: `${toPersianDigits(before.specialistMismatchCount)} شیفت`,
            afterVal: `${toPersianDigits(after.specialistMismatchCount)} شیفت`,
            improved: after.specialistMismatchCount < before.specialistMismatchCount,
            zeroGood: after.specialistMismatchCount === 0,
          },
          {
            label: 'اختلاف شیفت تعطیلات رسمی بین نفرات',
            beforeVal: `${toPersianDigits(before.holidaySpread)} شیفت`,
            afterVal: `${toPersianDigits(after.holidaySpread)} شیفت`,
            improved: after.holidaySpread < before.holidaySpread,
            zeroGood: after.holidaySpread <= 1,
          },
          {
            label: 'اختلاف جمعه‌ها / پنج‌شنبه‌ها',
            beforeVal: `${toPersianDigits(before.fridaySpread)} / ${toPersianDigits(before.thursdaySpread)}`,
            afterVal: `${toPersianDigits(after.fridaySpread)} / ${toPersianDigits(after.thursdaySpread)}`,
            improved:
              after.fridaySpread + after.thursdaySpread <
              before.fridaySpread + before.thursdaySpread,
            zeroGood: after.fridaySpread <= 1 && after.thursdaySpread <= 1,
          },
          {
            label: 'شکاف ساعات وزنی تیم',
            beforeVal: `${toPersianDigits(before.weightedRangeGap)} ساعت`,
            afterVal: `${toPersianDigits(after.weightedRangeGap)} ساعت`,
            improved: after.weightedRangeGap < before.weightedRangeGap,
            zeroGood: after.weightedRangeGap <= 15,
          },
          {
            label: 'شاخص توازن و عدالت',
            beforeVal: `${toPersianDigits(before.fairnessScore)}٪`,
            afterVal: `${toPersianDigits(after.fairnessScore)}٪`,
            improved: after.fairnessScore > before.fairnessScore,
            zeroGood: after.fairnessScore >= 92,
          },
        ]
      : [];

  const changedCellsCount = useMemo(() => {
    if (!optimizationResult) return 0;
    let changes = 0;
    optimizationResult.schedule.forEach((entry) => {
      const prev = existingByDate.get(normalizeDateKey(entry.date));
      if (!prev) {
        changes += 2;
      } else {
        if (prev.dayShiftPerson !== entry.dayShiftPerson) changes++;
        if (prev.nightShiftPerson !== entry.nightShiftPerson) changes++;
      }
    });
    return changes;
  }, [optimizationResult, existingByDate]);

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-[2px] flex items-center justify-center p-2 sm:p-4 animate-in fade-in duration-150 print:hidden"
      onClick={onClose}
      dir="rtl"
    >
      <div
        className="bg-white border border-slate-200 rounded-2xl shadow-xl w-full max-w-5xl max-h-[92vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Header */}
        <div className="px-4 py-3.5 sm:px-6 border-b border-slate-200 flex items-center justify-between gap-4 bg-white">
          <div className="min-w-0">
            <h2 className="text-base sm:text-lg font-extrabold text-slate-900 truncate">
              بهینه‌ساز هوشمند برنامه شیفت
            </h2>
            <div className="flex items-center gap-2 text-xs text-slate-500 mt-0.5 tabular-nums flex-wrap">
              <span>{monthName} {toPersianDigits(year)}</span>
              <span aria-hidden="true">·</span>
              <span>{toPersianDigits(monthDaysInfo.length)} روز</span>
              <span aria-hidden="true">·</span>
              <span>{toPersianDigits(holidaySet.size)} روز تعطیل</span>
              <span aria-hidden="true">·</span>
              <span>{toPersianDigits(specializedSet.size)} روز تخصصی</span>
              <span aria-hidden="true">·</span>
              <span>{toPersianDigits(pinnedInMonth.length)} سلول قفل‌شده</span>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg text-slate-500 hover:text-slate-900 hover:bg-slate-100 transition cursor-pointer shrink-0"
            aria-label="بستن"
          >
            <X size={18} />
          </button>
        </div>

        {/* Segmented Navigation Tabs */}
        <div className="px-4 py-2.5 sm:px-6 border-b border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-xl overflow-x-auto">
            <button
              type="button"
              onClick={() => setActiveTab('results')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition whitespace-nowrap shrink-0 cursor-pointer ${
                activeTab === 'results'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              نتیجه و مقایسه بهینه‌سازی
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('constraints')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition whitespace-nowrap shrink-0 cursor-pointer ${
                activeTab === 'constraints'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              شروط و بازه‌های نفرات ({toPersianDigits(constraints.length)})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('calendar')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition whitespace-nowrap shrink-0 cursor-pointer ${
                activeTab === 'calendar'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              تعطیلات، روزهای تخصصی و قفل سلول
            </button>
          </div>

          <button
            type="button"
            onClick={() => setRecalcNonce((n) => n + 1)}
            className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-slate-800 text-xs font-bold inline-flex items-center gap-1.5 transition whitespace-nowrap shrink-0 cursor-pointer"
          >
            <RefreshCw size={13} />
            <span>محاسبه مجدد</span>
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-6">
          {payrollLockedDaysCount > 0 && (
            <div className="flex items-start gap-2.5 p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs leading-relaxed">
              <Lock size={15} className="text-amber-700 shrink-0 mt-0.5" />
              <div>
                <span className="font-extrabold">محافظت خودکار از ماه مالی قفل‌شده:</span>{' '}
                <span>
                  {toPersianDigits(payrollLockedDaysCount)} روز از این ماه در بازه مالی قفل‌شده (ارسال‌شده به واحد اداری) قرار دارد و بدون تغییر ثابت نگه داشته می‌شود.
                </span>
              </div>
            </div>
          )}

          {activeTab === 'results' && optimizationResult && (
            <>
              {/* Optimization Objective Switches */}
              <div className="border border-slate-200 rounded-xl p-4 bg-slate-50/60">
                <div className="flex items-center gap-2 mb-3">
                  <SlidersHorizontal size={15} className="text-slate-700 shrink-0" />
                  <h3 className="text-xs sm:text-sm font-bold text-slate-900">
                    اولویت‌های موتور بهینه‌ساز
                  </h3>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                  <label className="flex items-center gap-2.5 p-2.5 rounded-lg bg-white border border-slate-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={avoidEveryOtherNight}
                      onChange={(e) => setAvoidEveryOtherNight(e.target.checked)}
                      className="accent-emerald-600 w-4 h-4 shrink-0"
                    />
                    <span className="font-semibold text-slate-800">
                      حذف شیفت شب یک‌شب‌درمیان
                    </span>
                  </label>

                  <label className="flex items-center gap-2.5 p-2.5 rounded-lg bg-white border border-slate-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={avoidConsecutiveDays}
                      onChange={(e) => setAvoidConsecutiveDays(e.target.checked)}
                      className="accent-emerald-600 w-4 h-4 shrink-0"
                    />
                    <span className="font-semibold text-slate-800">
                      جلوگیری از ۳ روز متوالی و پشت‌سرهم
                    </span>
                  </label>

                  <label className="flex items-center gap-2.5 p-2.5 rounded-lg bg-white border border-slate-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={balanceHolidaysAndWeekends}
                      onChange={(e) => setBalanceHolidaysAndWeekends(e.target.checked)}
                      className="accent-emerald-600 w-4 h-4 shrink-0"
                    />
                    <span className="font-semibold text-slate-800">
                      تقسیم برابر تعطیلات رسمی، پنج‌شنبه‌ها و جمعه‌ها
                    </span>
                  </label>

                  <label className="flex items-center gap-2.5 p-2.5 rounded-lg bg-white border border-slate-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={enforceSpecialistOnSpecializedDays}
                      onChange={(e) => setEnforceSpecialistOnSpecializedDays(e.target.checked)}
                      className="accent-emerald-600 w-4 h-4 shrink-0"
                    />
                    <span className="font-semibold text-slate-800">
                      تخصیص کارشناس متخصص در روزهای دارای عملیات حساس
                    </span>
                  </label>
                </div>
              </div>

              {/* Before vs After Comparison Table */}
              <div className="border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
                  <h3 className="text-xs sm:text-sm font-bold text-slate-900">
                    مقایسه وضعیت فعلی با برنامه بهینه‌شده
                  </h3>
                  <span className="text-xs text-slate-500 tabular-nums">
                    {existingByDate.size > 0
                      ? `${toPersianDigits(changedCellsCount)} سلول تغییر می‌کند`
                      : 'چیدمان کامل ماه جدید'}
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-right text-xs border-collapse tabular-nums">
                    <thead>
                      <tr className="bg-white border-b border-slate-200 text-slate-600">
                        <th className="py-2.5 px-4 font-bold">شاخص کیفیت برنامه</th>
                        <th className="py-2.5 px-4 font-bold text-center">قبل</th>
                        <th className="py-2.5 px-4 font-bold text-center">پس از بهینه‌سازی</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {metricRows.map((row) => (
                        <tr key={row.label} className="hover:bg-slate-50/60">
                          <td className="py-2.5 px-4 font-medium text-slate-800">{row.label}</td>
                          <td className="py-2.5 px-4 text-center text-slate-500">{row.beforeVal}</td>
                          <td
                            className={`py-2.5 px-4 text-center font-bold ${
                              row.zeroGood || row.improved
                                ? 'text-emerald-700'
                                : 'text-slate-800'
                            }`}
                          >
                            {row.afterVal}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Active Constraint Satisfaction Report */}
              {optimizationResult.constraintReports.length > 0 && (
                <div className="border border-slate-200 rounded-xl p-4 space-y-2">
                  <h3 className="text-xs sm:text-sm font-bold text-slate-900">
                    وضعیت رعایت شروط ثبت‌شده
                  </h3>
                  <ul className="space-y-1.5 text-xs">
                    {optimizationResult.constraintReports.map((rep) => (
                      <li
                        key={rep.rule.id}
                        className="flex items-start gap-2 text-slate-700"
                      >
                        {rep.satisfied ? (
                          <CheckCircle2 size={14} className="text-emerald-600 shrink-0 mt-0.5" />
                        ) : (
                          <AlertTriangle size={14} className="text-amber-600 shrink-0 mt-0.5" />
                        )}
                        <span>
                          <strong className="font-bold text-slate-900">
                            {rep.rule.description}
                          </strong>
                          <span className="text-slate-500"> — {rep.details}</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Per-Worker Breakdown */}
              <div className="border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
                  <h3 className="text-xs sm:text-sm font-bold text-slate-900">
                    توزیع نهایی بین پرسنل فعال شیفت
                  </h3>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-right text-xs border-collapse tabular-nums">
                    <thead>
                      <tr className="bg-white border-b border-slate-200 text-slate-600">
                        <th className="py-2.5 px-3 font-bold">همکار</th>
                        <th className="py-2.5 px-3 font-bold">سطح مهارت</th>
                        <th className="py-2.5 px-3 font-bold text-center">روز</th>
                        <th className="py-2.5 px-3 font-bold text-center">شب</th>
                        <th className="py-2.5 px-3 font-bold text-center">تعطیل</th>
                        <th className="py-2.5 px-3 font-bold text-center">پنج‌شنبه</th>
                        <th className="py-2.5 px-3 font-bold text-center">جمعه</th>
                        <th className="py-2.5 px-3 font-bold text-center">ساعت وزنی</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {workerBreakdown.map((w) => (
                        <tr key={w.name} className="hover:bg-slate-50/70">
                          <td className="py-2.5 px-3 font-bold text-slate-900 whitespace-nowrap">
                            {w.name}
                          </td>
                          <td className="py-2.5 px-3 text-slate-600 whitespace-nowrap">
                            {w.skillLabel}
                          </td>
                          <td className="py-2.5 px-3 text-center font-semibold">
                            {toPersianDigits(w.dayCount)}
                          </td>
                          <td className="py-2.5 px-3 text-center font-semibold">
                            {toPersianDigits(w.nightCount)}
                          </td>
                          <td className="py-2.5 px-3 text-center font-semibold">
                            {toPersianDigits(w.holCount)}
                          </td>
                          <td className="py-2.5 px-3 text-center">
                            {toPersianDigits(w.thuCount)}
                          </td>
                          <td className="py-2.5 px-3 text-center">
                            {toPersianDigits(w.friCount)}
                          </td>
                          <td className="py-2.5 px-3 text-center font-bold text-emerald-700">
                            {toPersianDigits(w.weighted.toFixed(1))}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Day-by-Day Preview Toggle */}
              <div className="border border-slate-200 rounded-xl overflow-hidden">
                <button
                  type="button"
                  onClick={() => setShowDayPreview((v) => !v)}
                  className="w-full px-4 py-2.5 bg-slate-50 hover:bg-slate-100 text-right flex items-center justify-between text-xs font-bold text-slate-800 transition cursor-pointer"
                >
                  <span>پیش‌نمایش جدول روزبه‌روز ({toPersianDigits(optimizationResult.schedule.length)} روز)</span>
                  <span className="text-emerald-700">{showDayPreview ? 'بستن' : 'مشاهده جزئیات'}</span>
                </button>
                {showDayPreview && (
                  <div className="max-h-72 overflow-y-auto overflow-x-auto border-t border-slate-200">
                    <table className="w-full text-right text-xs border-collapse tabular-nums">
                      <thead className="sticky top-0 bg-slate-100 text-slate-700 border-b border-slate-200">
                        <tr>
                          <th className="py-2 px-3 font-bold">تاریخ</th>
                          <th className="py-2 px-3 font-bold">روز</th>
                          <th className="py-2 px-3 font-bold">شیفت روز</th>
                          <th className="py-2 px-3 font-bold">شیفت شب</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {optimizationResult.schedule.map((entry) => {
                          const key = normalizeDateKey(entry.date);
                          const prev = existingByDate.get(key);
                          const dayChanged = prev && prev.dayShiftPerson !== entry.dayShiftPerson;
                          const nightChanged =
                            prev && prev.nightShiftPerson !== entry.nightShiftPerson;
                          const dayPinned = pinnedSet.has(`${key}|Day`);
                          const nightPinned = pinnedSet.has(`${key}|Night`);
                          const isSpec = specializedSet.has(key);

                          return (
                            <tr
                              key={entry.date}
                              className={entry.isHoliday ? 'bg-rose-50/40' : ''}
                            >
                              <td className="py-2 px-3 whitespace-nowrap font-semibold">
                                {toPersianDigits(entry.date)}
                              </td>
                              <td className="py-2 px-3 whitespace-nowrap">
                                <span>{entry.dayName}</span>
                                {entry.isHoliday && (
                                  <span className="text-rose-600 text-[11px]"> · تعطیل</span>
                                )}
                                {isSpec && (
                                  <span className="text-indigo-700 text-[11px]"> · تخصصی</span>
                                )}
                              </td>
                              <td
                                className={`py-2 px-3 ${
                                  dayChanged ? 'font-bold text-emerald-700' : 'text-slate-800'
                                }`}
                              >
                                {entry.dayShiftPerson}
                                {dayPinned && (
                                  <span className="text-[11px] text-amber-700"> (قفل)</span>
                                )}
                              </td>
                              <td
                                className={`py-2 px-3 ${
                                  nightChanged ? 'font-bold text-emerald-700' : 'text-slate-800'
                                }`}
                              >
                                {entry.nightShiftPerson}
                                {nightPinned && (
                                  <span className="text-[11px] text-amber-700"> (قفل)</span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </>
          )}

          {activeTab === 'constraints' && (
            <div className="space-y-6">
              {/* Rule Form */}
              <div className="border border-slate-200 rounded-xl p-4 space-y-4 bg-slate-50/50">
                <h3 className="text-xs sm:text-sm font-bold text-slate-900">
                  افزودن شرط و محدودیت جدید
                </h3>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                  <div className="space-y-1.5">
                    <label className="block font-bold text-slate-700">انتخاب همکار</label>
                    <select
                      value={rulePerson}
                      onChange={(e) => setRulePerson(e.target.value)}
                      className="w-full h-10 bg-white border border-slate-200 rounded-lg px-3 font-semibold text-slate-900"
                    >
                      {activeShiftPersonnel.map((p) => (
                        <option key={p.name} value={p.name}>
                          {p.name} — {SKILL_LEVEL_LABELS[p.skillLevel || 'specialist']}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="space-y-1.5">
                    <label className="block font-bold text-slate-700">نوع شرط</label>
                    <select
                      value={ruleType}
                      onChange={(e) => setRuleType(e.target.value as ConstraintType)}
                      className="w-full h-10 bg-white border border-slate-200 rounded-lg px-3 font-semibold text-slate-900"
                    >
                      {RULE_TYPE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {ruleType === 'unavailable_dates' ? (
                  <div className="space-y-1.5 text-xs">
                    <label className="block font-bold text-slate-700">
                      شماره روزهای ماه (با ویرگول یا فاصله جدا کنید، مثلاً: ۵، ۶، ۱۷)
                    </label>
                    <input
                      type="text"
                      value={unavailableDaysInput}
                      onChange={(e) => setUnavailableDaysInput(e.target.value)}
                      placeholder="مثلاً: 5, 12, 19"
                      className="w-full h-10 bg-white border border-slate-200 rounded-lg px-3 font-semibold text-slate-900"
                    />
                  </div>
                ) : (
                  <>
                    <div className="space-y-1.5 text-xs">
                      <label className="block font-bold text-slate-700">روزهای هفته مشمول شرط</label>
                      <div className="flex flex-wrap gap-1.5">
                        {WEEK_DAYS.map((wd) => {
                          const selected = ruleWeekdays.includes(wd);
                          return (
                            <button
                              key={wd}
                              type="button"
                              onClick={() => toggleWeekday(wd)}
                              className={`px-3 py-1.5 rounded-lg border text-xs font-bold transition cursor-pointer ${
                                selected
                                  ? 'bg-slate-900 text-white border-slate-900'
                                  : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                              }`}
                            >
                              {wd}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs items-end">
                      <div className="space-y-1.5">
                        <label className="block font-bold text-slate-700">بازه زمانی در ماه</label>
                        <select
                          value={ruleScopePreset}
                          onChange={(e) => setRuleScopePreset(e.target.value as ScopePreset)}
                          className="w-full h-10 bg-white border border-slate-200 rounded-lg px-3 font-semibold text-slate-900"
                        >
                          {SCOPE_PRESET_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </div>

                      {ruleScopePreset === 'custom' && (
                        <>
                          <div className="space-y-1.5">
                            <label className="block font-bold text-slate-700">از روز</label>
                            <input
                              type="number"
                              min={1}
                              max={monthDaysInfo.length}
                              value={customStartDay}
                              onChange={(e) => setCustomStartDay(e.target.value)}
                              className="w-full h-10 bg-white border border-slate-200 rounded-lg px-3 font-semibold text-slate-900 tabular-nums"
                            />
                          </div>
                          <div className="space-y-1.5">
                            <label className="block font-bold text-slate-700">تا روز</label>
                            <input
                              type="number"
                              min={1}
                              max={monthDaysInfo.length}
                              value={customEndDay}
                              onChange={(e) => setCustomEndDay(e.target.value)}
                              className="w-full h-10 bg-white border border-slate-200 rounded-lg px-3 font-semibold text-slate-900 tabular-nums"
                            />
                          </div>
                        </>
                      )}
                    </div>
                  </>
                )}

                {formError && (
                  <p className="text-xs font-bold text-rose-600">{formError}</p>
                )}

                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={handleAddRule}
                    className="h-9 px-4 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold inline-flex items-center gap-1.5 transition cursor-pointer"
                  >
                    <Plus size={14} />
                    <span>افزودن شرط</span>
                  </button>
                </div>
              </div>

              {/* Active Constraints List */}
              <div className="border border-slate-200 rounded-xl overflow-hidden">
                <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
                  <h3 className="text-xs sm:text-sm font-bold text-slate-900">
                    شروط فعال ({toPersianDigits(constraints.length)})
                  </h3>
                  {constraints.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setConstraints([])}
                      className="text-xs font-bold text-rose-600 hover:text-rose-800 cursor-pointer"
                    >
                      حذف همه
                    </button>
                  )}
                </div>

                {constraints.length === 0 ? (
                  <div className="p-6 text-center text-xs text-slate-500">
                    شرط اختصاصی ثبت نشده است؛ موتور بهینه‌ساز با قوانین استاندارد عدالت، تعطیلات، تخصصی‌بودن روزها و جلوگیری از خستگی کار می‌کند.
                  </div>
                ) : (
                  <ul className="divide-y divide-slate-100">
                    {constraints.map((rule) => (
                      <li
                        key={rule.id}
                        className="px-4 py-3 flex items-center justify-between gap-3 text-xs"
                      >
                        <span className="font-semibold text-slate-800">{rule.description}</span>
                        <button
                          type="button"
                          onClick={() =>
                            setConstraints((prev) => prev.filter((c) => c.id !== rule.id))
                          }
                          className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition cursor-pointer shrink-0"
                          title="حذف شرط"
                        >
                          <Trash2 size={14} />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}

          {activeTab === 'calendar' && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-slate-600">
                  در این بخش می‌توانید روزهای تعطیل، روزهای نیازمند کارشناس تخصصی و سلول‌های قفل‌شده (ثابت) را مشخص کنید.
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleLoadOfficialHolidays}
                    className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-bold inline-flex items-center gap-1.5 transition cursor-pointer"
                  >
                    <Calendar size={13} />
                    <span>تعطیلات رسمی ۱۴۰۵</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleResetSpecializedFromProcesses}
                    className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-bold transition cursor-pointer"
                  >
                    همگام‌سازی روزهای تخصصی از جدول تولید
                  </button>
                </div>
              </div>

              <div className="border border-slate-200 rounded-xl overflow-hidden">
                <div className="max-h-[52vh] overflow-y-auto overflow-x-auto">
                  <table className="w-full text-right text-xs border-collapse tabular-nums">
                    <thead className="sticky top-0 bg-slate-50 text-slate-600 border-b border-slate-200 z-10">
                      <tr>
                        <th className="py-2.5 px-3 font-bold">تاریخ</th>
                        <th className="py-2.5 px-3 font-bold">روز</th>
                        <th className="py-2.5 px-3 font-bold text-center">تعطیل رسمی / جمعه</th>
                        <th className="py-2.5 px-3 font-bold text-center">نیازمند کارشناس تخصصی</th>
                        <th className="py-2.5 px-3 font-bold text-center">قفل شیفت روز</th>
                        <th className="py-2.5 px-3 font-bold text-center">قفل شیفت شب</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {monthDaysInfo.map((d) => {
                        const isHol = holidaySet.has(d.dateStr);
                        const isSpec = specializedSet.has(d.dateStr);
                        const isDayPin = pinnedSet.has(`${d.dateStr}|Day`) || d.isPayrollLocked;
                        const isNightPin = pinnedSet.has(`${d.dateStr}|Night`) || d.isPayrollLocked;
                        return (
                          <tr
                            key={d.dateStr}
                            className={
                              d.isPayrollLocked
                                ? 'bg-amber-50/50'
                                : isHol
                                  ? 'bg-rose-50/35'
                                  : ''
                            }
                          >
                            <td className="py-2 px-3 font-bold text-slate-800 whitespace-nowrap">
                              <div className="flex items-center gap-1.5">
                                <span>{toPersianDigits(d.dateStr)}</span>
                                {d.isPayrollLocked && (
                                  <span
                                    className="inline-flex items-center gap-0.5 text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300"
                                    title="این روز در دوره مالی قفل‌شده قرار دارد و تغییر نمی‌کند"
                                  >
                                    <Lock size={9} />
                                    قفل مالی
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="py-2 px-3 whitespace-nowrap text-slate-700">
                              <span>{d.dayName}</span>
                              {d.tasks.length > 0 && (
                                <span className="text-[11px] text-slate-500">
                                  {' '}· {d.tasks[0].title}
                                </span>
                              )}
                            </td>
                            <td className="py-2 px-3 text-center">
                              <button
                                type="button"
                                onClick={() => toggleDateInList(d.dateStr, setHolidayDates)}
                                disabled={d.isPayrollLocked}
                                className={`px-2.5 py-1 rounded-md border text-[11px] font-bold transition cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed ${
                                  isHol
                                    ? 'bg-rose-600 text-white border-rose-600'
                                    : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                                }`}
                              >
                                {isHol ? 'تعطیل' : 'عادی'}
                              </button>
                            </td>
                            <td className="py-2 px-3 text-center">
                              <button
                                type="button"
                                onClick={() => toggleDateInList(d.dateStr, setSpecializedDates)}
                                disabled={d.isPayrollLocked}
                                className={`px-2.5 py-1 rounded-md border text-[11px] font-bold transition cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed ${
                                  isSpec
                                    ? 'bg-indigo-600 text-white border-indigo-600'
                                    : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                                }`}
                              >
                                {isSpec ? 'تخصصی' : 'عادی'}
                              </button>
                            </td>
                            <td className="py-2 px-3 text-center">
                              <button
                                type="button"
                                onClick={() => onTogglePinSlot(d.dateStr, 'Day')}
                                disabled={!d.existing || d.isPayrollLocked}
                                title={
                                  d.isPayrollLocked
                                    ? 'محافظت‌شده با قفل مالی اداری'
                                    : d.existing
                                      ? `قفل کردن شیفت روز (${d.existing.dayShiftPerson})`
                                      : 'ابتدا برنامه این ماه باید ایجاد شود'
                                }
                                className={`px-2.5 py-1 rounded-md border text-[11px] font-bold inline-flex items-center gap-1 transition cursor-pointer disabled:opacity-65 disabled:cursor-not-allowed ${
                                  isDayPin
                                    ? 'bg-amber-500 text-white border-amber-500'
                                    : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                                }`}
                              >
                                {d.isPayrollLocked ? (
                                  <Lock size={11} />
                                ) : isDayPin ? (
                                  <Pin size={11} />
                                ) : (
                                  <PinOff size={11} />
                                )}
                                <span className="max-w-[90px] truncate">
                                  {d.existing ? d.existing.dayShiftPerson : '—'}
                                </span>
                              </button>
                            </td>
                            <td className="py-2 px-3 text-center">
                              <button
                                type="button"
                                onClick={() => onTogglePinSlot(d.dateStr, 'Night')}
                                disabled={!d.existing || d.isPayrollLocked}
                                title={
                                  d.isPayrollLocked
                                    ? 'محافظت‌شده با قفل مالی اداری'
                                    : d.existing
                                      ? `قفل کردن شیفت شب (${d.existing.nightShiftPerson})`
                                      : 'ابتدا برنامه این ماه باید ایجاد شود'
                                }
                                className={`px-2.5 py-1 rounded-md border text-[11px] font-bold inline-flex items-center gap-1 transition cursor-pointer disabled:opacity-65 disabled:cursor-not-allowed ${
                                  isNightPin
                                    ? 'bg-amber-500 text-white border-amber-500'
                                    : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                                }`}
                              >
                                {d.isPayrollLocked ? (
                                  <Lock size={11} />
                                ) : isNightPin ? (
                                  <Pin size={11} />
                                ) : (
                                  <PinOff size={11} />
                                )}
                                <span className="max-w-[90px] truncate">
                                  {d.existing ? d.existing.nightShiftPerson : '—'}
                                </span>
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="px-4 py-3.5 sm:px-6 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs text-slate-600">
            پس از اعمال، تغییرات بلافاصله در جدول نمایش داده شده و در سرور ابری ذخیره می‌شوند.
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="h-10 px-4 rounded-xl border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 text-xs font-bold transition cursor-pointer whitespace-nowrap"
            >
              انصراف
            </button>
            <button
              type="button"
              onClick={handleApply}
              disabled={!optimizationResult}
              className="h-10 px-5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap disabled:opacity-50"
            >
              <Check size={15} />
              <span>اعمال برنامه بهینه در جدول</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
