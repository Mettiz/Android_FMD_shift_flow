/**
 * Shift Schedule Fairness, Deep Fatigue & Multi-Month Analytics Dashboard
 */
import React, { useMemo, useState } from 'react';
import {
  Scale,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Moon,
  Sun,
  Zap,
  ChevronDown,
  ChevronUp,
  Info,
  ShieldAlert,
  Sparkles,
  BarChart2,
  ListFilter,
  CalendarDays,
  ArrowLeftRight,
  GitCommitHorizontal,
  TrendingUp,
  Check,
} from 'lucide-react';
import {
  BarChart,
  Bar,
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  ReferenceLine,
  Cell,
} from 'recharts';
import { ShiftEntry, Personnel, FairnessBalancingAction } from '../types';
import { toPersianDigits, getTodayPersianDateStr } from '../utils/persianDate';
import {
  FairnessMetricMode,
  FairnessTimeframe,
  buildFairnessAIPrompt,
  buildMonthlyTrendData,
  computeFairnessReport,
  findConflictFreeBalancingSuggestions,
  formatDecimalPersian,
  getEntriesForTimeframe,
  getMetricValueFromItem,
  isPersonInShiftSlot,
} from '../utils/fairnessAnalytics';

export { isPersonInShiftSlot };
export type { EmployeeFairnessMetric } from '../utils/fairnessAnalytics';

type DisplayViewMode = 'bars' | 'divergence' | 'chart' | 'trend';

interface FairnessAnalysisCardProps {
  scheduleData: ShiftEntry[];
  fullSchedule?: ShiftEntry[];
  shiftWorkers: string[];
  personnelList?: Personnel[];
  activeYear?: number;
  activeMonthCode?: string;
  onApplyBalancingAction?: (action: FairnessBalancingAction) => void;
  onAnalyzeWithAI?: (promptText: string) => void;
}

export const FairnessAnalysisCard: React.FC<FairnessAnalysisCardProps> = ({
  scheduleData,
  fullSchedule = [],
  shiftWorkers,
  personnelList = [],
  activeYear,
  activeMonthCode,
  onApplyBalancingAction,
  onAnalyzeWithAI,
}) => {
  const [isExpanded, setIsExpanded] = useState(true);
  const [timeframe, setTimeframe] = useState<FairnessTimeframe>('current_month');
  const [filterMode, setFilterMode] = useState<'all' | 'alerts_only'>('all');
  const [metricMode, setMetricMode] = useState<FairnessMetricMode>('weighted');
  const [includeHolidayWeight, setIncludeHolidayWeight] = useState<boolean>(false);
  const [displayStyle, setDisplayStyle] = useState<DisplayViewMode>('bars');
  const [showExplanation, setShowExplanation] = useState(false);
  const [expandedWorkers, setExpandedWorkers] = useState<Record<string, boolean>>({});
  const [hiddenTrendWorkers, setHiddenTrendWorkers] = useState<Record<string, boolean>>({});

  const effectiveFullSchedule = useMemo(
    () => (fullSchedule && fullSchedule.length > 0 ? fullSchedule : scheduleData),
    [fullSchedule, scheduleData]
  );

  const timeframeScope = useMemo(
    () =>
      getEntriesForTimeframe(
        timeframe,
        scheduleData,
        effectiveFullSchedule,
        activeYear,
        activeMonthCode
      ),
    [timeframe, scheduleData, effectiveFullSchedule, activeYear, activeMonthCode]
  );

  const fairnessReport = useMemo(
    () =>
      computeFairnessReport({
        entries: timeframeScope.entries,
        shiftWorkers,
        personnelList,
        metricMode,
        includeHolidayWeight: metricMode === 'weighted' && includeHolidayWeight,
        timeframeLabel: timeframeScope.label,
      }),
    [timeframeScope, shiftWorkers, personnelList, metricMode, includeHolidayWeight]
  );

  // Month-level metrics for conflict-free swap solver (always acts on editable current month)
  const currentMonthWeightedReport = useMemo(
    () =>
      computeFairnessReport({
        entries: scheduleData,
        shiftWorkers,
        personnelList,
        metricMode: 'weighted',
        includeHolidayWeight,
        timeframeLabel: '',
      }),
    [scheduleData, shiftWorkers, personnelList, includeHolidayWeight]
  );

  const todayPersian = useMemo(() => getTodayPersianDateStr(), []);

  const balancingSuggestions = useMemo(() => {
    if (!currentMonthWeightedReport) return [];
    return findConflictFreeBalancingSuggestions({
      monthEntries: scheduleData,
      fullSchedule: effectiveFullSchedule,
      metrics: currentMonthWeightedReport.metrics,
      includeHolidayWeight,
      todayPersianDate: todayPersian,
    });
  }, [
    currentMonthWeightedReport,
    scheduleData,
    effectiveFullSchedule,
    includeHolidayWeight,
    todayPersian,
  ]);

  const monthlyTrend = useMemo(() => {
    const workerNames = fairnessReport?.metrics.map((m) => m.name) || shiftWorkers;
    return buildMonthlyTrendData({
      fullSchedule: effectiveFullSchedule,
      workers: workerNames,
      metricMode,
      includeHolidayWeight: metricMode === 'weighted' && includeHolidayWeight,
      activeYear,
      usePayrollCycle: timeframe === 'payroll_month',
    });
  }, [effectiveFullSchedule, fairnessReport, shiftWorkers, metricMode, includeHolidayWeight, activeYear, timeframe]);

  if (!fairnessReport) {
    return null;
  }

  const {
    metrics,
    meanRawHours,
    meanShiftsCount,
    meanHolidayCount,
    activeMean,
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
    maxMetricValue,
    maxAbsDeviationPct,
    analyzedDaysCount,
    timeframeLabel,
  } = fairnessReport;

  const displayMetrics =
    filterMode === 'alerts_only'
      ? metrics.filter((m) => m.status !== 'optimal' || m.hasFatigueRisk)
      : metrics;

  const getScoreMeta = (score: number) => {
    if (score >= 88) {
      return {
        bar: 'bg-emerald-500',
        label: 'توزیع عادلانه و متوازن',
        text: 'text-emerald-700',
      };
    }
    if (score >= 74) {
      return {
        bar: 'bg-amber-500',
        label: 'تعادل نسبی با انحراف جزئی',
        text: 'text-amber-700',
      };
    }
    return {
      bar: 'bg-rose-500',
      label: 'عدم تعادل (نیازمند بازنگری)',
      text: 'text-rose-700',
    };
  };

  const scoreMeta = getScoreMeta(fairnessScore);

  const unitLabel =
    metricMode === 'weighted'
      ? 'ساعت وزنی'
      : metricMode === 'raw'
        ? 'ساعت خام'
        : metricMode === 'holidays'
          ? 'شیفت تعطیل'
          : 'شیفت';

  const rechartsData = metrics.map((m) => ({
    name: m.shortName,
    fullName: m.name,
    dayPart:
      metricMode === 'weighted'
        ? m.dayWeightedHours
        : metricMode === 'raw'
          ? m.dayRawHours
          : metricMode === 'holidays'
            ? m.holidayDayCount
            : m.dayCount,
    nightPart:
      metricMode === 'weighted'
        ? m.nightWeightedHours
        : metricMode === 'raw'
          ? m.nightRawHours
          : metricMode === 'holidays'
            ? m.holidayNightCount
            : m.nightCount,
    total: getMetricValueFromItem(m, metricMode),
    dayCount: m.dayCount,
    nightCount: m.nightCount,
    holidayCount: m.holidayCount,
    deviationPercent: m.deviationPercent,
    diffFromMean: m.diffFromMean,
    avgRestHours: m.avgRestHours,
    color: m.color,
    status: m.status,
  }));

  const divergingChartData = metrics.map((m) => ({
    name: m.shortName,
    fullName: m.name,
    deviationPercent: m.deviationPercent,
    diffFromMean: m.diffFromMean,
    total: getMetricValueFromItem(m, metricMode),
    status: m.status,
    color: m.color,
    dayCount: m.dayCount,
    nightCount: m.nightCount,
    holidayCount: m.holidayCount,
  }));

  const divergenceAxisBound = Math.ceil(Math.max(20, maxAbsDeviationPct) / 10) * 10;

  const toggleWorkerExpand = (name: string) => {
    setExpandedWorkers((prev) => ({ ...prev, [name]: !prev[name] }));
  };

  const toggleTrendWorker = (name: string) => {
    setHiddenTrendWorkers((prev) => ({ ...prev, [name]: !prev[name] }));
  };

  const handleTriggerAI = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!onAnalyzeWithAI) return;
    const promptText = buildFairnessAIPrompt(fairnessReport, metricMode, balancingSuggestions);
    onAnalyzeWithAI(promptText);
  };

  return (
    <div className="bg-white rounded-2xl border border-slate-200/90 overflow-hidden transition-all duration-200 no-print">
      {/* Header Bar */}
      <div
        onClick={() => setIsExpanded(!isExpanded)}
        className="px-4 py-3.5 sm:px-5 bg-slate-50/70 border-b border-slate-200/80 flex items-center justify-between gap-3 cursor-pointer select-none"
      >
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-indigo-600 text-white flex items-center justify-center shrink-0">
            <Scale size={18} />
          </div>
          <div className="min-w-0">
            <h3 className="text-sm sm:text-base font-black text-slate-900 tracking-tight truncate">
              داشبورد عدالت، خستگی و توازن شیفت پرسنل
            </h3>
            <p className="text-[11px] sm:text-xs text-slate-500 mt-0.5 font-medium flex flex-wrap items-center gap-x-1.5 gap-y-0.5 tabular-nums">
              <span className={`font-bold ${scoreMeta.text}`}>
                شاخص عدالت: {toPersianDigits(fairnessScore)}٪ ({scoreMeta.label})
              </span>
              <span aria-hidden="true">·</span>
              <span>بازه: {timeframeLabel}</span>
              {totalImbalances > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-amber-700 font-bold">
                    {toPersianDigits(totalImbalances)} نفر خارج از محدوده میانگین
                  </span>
                </>
              )}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {onAnalyzeWithAI && (
            <button
              type="button"
              onClick={handleTriggerAI}
              className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              title="ارسال آمار این بخش برای تحلیل عمیق به دستیار هوشمند"
            >
              <Sparkles size={13} />
              <span className="hidden sm:inline">تحلیل با هوش مصنوعی</span>
              <span className="sm:hidden">تحلیل هوشمند</span>
            </button>
          )}
          <button
            type="button"
            className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg transition-colors cursor-pointer"
            aria-label="باز یا بسته کردن داشبورد عدالت"
          >
            {isExpanded ? <ChevronUp size={18} /> : <ChevronDown size={18} />}
          </button>
        </div>
      </div>

      {isExpanded && (
        <div className="p-4 sm:p-5 space-y-4">
          {/* Top 4 KPI Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            {/* KPI 1: Fairness Index */}
            <div className="bg-slate-50/80 p-3.5 rounded-xl border border-slate-200/80 flex flex-col justify-between">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-slate-600">شاخص توازن تیم</span>
                <Scale size={15} className="text-indigo-600" />
              </div>
              <div className="mt-2 flex items-baseline gap-2">
                <span className="text-xl sm:text-2xl font-black text-slate-900 tabular-nums">
                  {toPersianDigits(fairnessScore)}٪
                </span>
                <span className={`text-[11px] font-bold tabular-nums ${scoreMeta.text}`}>
                  جینی {toPersianDigits(gini.toFixed(2))}
                </span>
              </div>
              <div className="w-full bg-slate-200 rounded-full h-1.5 mt-2.5 overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${scoreMeta.bar}`}
                  style={{ width: `${fairnessScore}%` }}
                />
              </div>
            </div>

            {/* KPI 2: Team Mean */}
            <div className="bg-slate-50/80 p-3.5 rounded-xl border border-slate-200/80 flex flex-col justify-between">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-slate-600">میانگین استاندارد هر نفر</span>
                <Clock size={15} className="text-emerald-600" />
              </div>
              <div className="mt-2 flex items-baseline gap-1.5">
                <span className="text-xl sm:text-2xl font-black text-slate-900 tabular-nums">
                  {formatDecimalPersian(activeMean)}
                </span>
                <span className="text-xs font-bold text-slate-500">{unitLabel}</span>
              </div>
              <p className="text-[11px] text-slate-500 mt-1.5 truncate font-medium tabular-nums">
                خام {formatDecimalPersian(meanRawHours)} س · شیفت{' '}
                {formatDecimalPersian(meanShiftsCount)} · تعطیل{' '}
                {formatDecimalPersian(meanHolidayCount)}
              </p>
            </div>

            {/* KPI 3: Range Gap & Deviation */}
            <div className="bg-slate-50/80 p-3.5 rounded-xl border border-slate-200/80 flex flex-col justify-between">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-slate-600">شکاف بیشترین و کمترین</span>
                <AlertTriangle
                  size={15}
                  className={totalImbalances > 0 ? 'text-amber-600' : 'text-emerald-600'}
                />
              </div>
              <div className="mt-2 flex items-baseline gap-1.5 flex-wrap">
                <span className="text-xl sm:text-2xl font-black text-slate-900 tabular-nums">
                  {formatDecimalPersian(rangeGap)}
                </span>
                <span className="text-[11px] font-bold text-slate-500 tabular-nums">
                  {unitLabel} (±{formatDecimalPersian(stdDev)})
                </span>
              </div>
              <p className="text-[11px] text-slate-500 mt-1.5 font-medium tabular-nums">
                <span className="text-rose-700 font-bold">
                  {toPersianDigits(overloadedCount)} پرفشار
                </span>
                <span className="mx-1.5" aria-hidden="true">·</span>
                <span className="text-indigo-700 font-bold">
                  {toPersianDigits(underloadedCount)} کم‌بار
                </span>
              </p>
            </div>

            {/* KPI 4: Deep Fatigue & Rest Telemetry */}
            <div className="bg-slate-50/80 p-3.5 rounded-xl border border-slate-200/80 flex flex-col justify-between">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-slate-600">پایش خستگی و استراحت</span>
                <Zap
                  size={15}
                  className={fatigueCount > 0 ? 'text-rose-600' : 'text-emerald-600'}
                />
              </div>
              <div className="mt-2 flex items-baseline gap-1.5">
                <span
                  className={`text-xl sm:text-2xl font-black tabular-nums ${
                    fatigueCount > 0 ? 'text-rose-600' : 'text-emerald-700'
                  }`}
                >
                  {toPersianDigits(fatigueCount)}
                </span>
                <span className="text-xs font-bold text-slate-500">
                  نفر دارای هشدار
                </span>
              </div>
              <p className="text-[11px] text-slate-500 mt-1.5 truncate font-medium tabular-nums">
                {teamAvgRestHours !== null
                  ? `میانگین استراحت ${formatDecimalPersian(teamAvgRestHours)} س${
                      teamMinRestHours !== null
                        ? ` · کمترین ${toPersianDigits(teamMinRestHours)} س`
                        : ''
                    }`
                  : `پایش در ${toPersianDigits(analyzedDaysCount)} روز تقویم`}
                {teamNightToDayCount > 0
                  ? ` · ${toPersianDigits(teamNightToDayCount)} شب‌به‌روز`
                  : ''}
              </p>
            </div>
          </div>

          {/* Controls Toolbar */}
          <div className="flex flex-col gap-2.5 pt-2 border-t border-slate-100">
            <div className="flex flex-wrap items-center justify-between gap-2">
              {/* Left: Timeframe Scope Switcher + Metric Selector */}
              <div className="flex flex-wrap items-center gap-2">
                {/* Timeframe Switcher */}
                <div
                  className="flex items-center gap-1 bg-slate-100 p-1 rounded-xl border border-slate-200 text-xs font-bold"
                  role="group"
                  aria-label="بازه تحلیل"
                >
                  <span className="px-1.5 text-slate-400 hidden sm:inline-flex items-center">
                    <CalendarDays size={13} />
                  </span>
                  {(
                    [
                      { id: 'current_month', label: 'ماه جاری' },
                      { id: 'payroll_month', label: 'ماه مالی (۲۶ تا ۲۵)' },
                      { id: 'last_3_months', label: '۳ ماه اخیر' },
                      { id: 'full_year', label: 'کل سال' },
                    ] as Array<{ id: FairnessTimeframe; label: string }>
                  ).map((tf) => (
                    <button
                      key={tf.id}
                      type="button"
                      onClick={() => setTimeframe(tf.id)}
                      className={`px-2.5 py-1.5 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        timeframe === tf.id
                          ? 'bg-white text-slate-900 shadow-2xs font-black'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {tf.label}
                    </button>
                  ))}
                </div>

                {/* Metric Mode Selector */}
                <div
                  className="flex flex-wrap items-center gap-1 bg-slate-100 p-1 rounded-xl border border-slate-200 text-xs font-bold"
                  role="group"
                  aria-label="معیار محاسبه"
                >
                  {(
                    [
                      { id: 'weighted', label: 'ساعات وزنی' },
                      { id: 'raw', label: 'ساعات خام' },
                      { id: 'shifts', label: 'تعداد شیفت' },
                      { id: 'holidays', label: 'عدالت تعطیلات' },
                    ] as Array<{ id: FairnessMetricMode; label: string }>
                  ).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setMetricMode(m.id)}
                      className={`px-2.5 py-1.5 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        metricMode === m.id
                          ? 'bg-white text-indigo-700 shadow-2xs font-black'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>

                {/* Optional Holiday Hardship Factor Toggle */}
                {metricMode === 'weighted' && (
                  <button
                    type="button"
                    onClick={() => setIncludeHolidayWeight((v) => !v)}
                    className={`px-2.5 py-1.5 rounded-xl border text-xs font-bold flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      includeHolidayWeight
                        ? 'bg-indigo-50 text-indigo-700 border-indigo-300'
                        : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                    }`}
                    title="اعمال ضریب سختی ۱٫۲۵× برای شیفت‌های جمعه و تعطیل رسمی"
                  >
                    <span
                      className={`w-3.5 h-3.5 rounded flex items-center justify-center border ${
                        includeHolidayWeight
                          ? 'bg-indigo-600 border-indigo-600 text-white'
                          : 'border-slate-300 bg-white'
                      }`}
                    >
                      {includeHolidayWeight && <Check size={10} strokeWidth={3} />}
                    </span>
                    <span>ضریب تعطیلات ۱٫۲۵×</span>
                  </button>
                )}
              </div>

              {/* Right: Chart/View Switcher + Alerts Filter + Info */}
              <div className="flex flex-wrap items-center gap-1.5">
                <div className="flex flex-wrap items-center gap-1 bg-slate-100 p-1 rounded-xl border border-slate-200 text-xs font-bold">
                  <button
                    type="button"
                    onClick={() => setDisplayStyle('bars')}
                    className={`px-2.5 py-1.5 rounded-lg transition-colors flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer ${
                      displayStyle === 'bars'
                        ? 'bg-white text-slate-900 shadow-2xs font-black'
                        : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    <ListFilter size={13} />
                    <span>نوار تفکیکی</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setDisplayStyle('divergence')}
                    className={`px-2.5 py-1.5 rounded-lg transition-colors flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer ${
                      displayStyle === 'divergence'
                        ? 'bg-white text-indigo-700 shadow-2xs font-black'
                        : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    <GitCommitHorizontal size={13} />
                    <span>انحراف از میانگین</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setDisplayStyle('chart')}
                    className={`px-2.5 py-1.5 rounded-lg transition-colors flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer ${
                      displayStyle === 'chart'
                        ? 'bg-white text-indigo-700 shadow-2xs font-black'
                        : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    <BarChart2 size={13} />
                    <span>نمودار ستونی</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setDisplayStyle('trend')}
                    className={`px-2.5 py-1.5 rounded-lg transition-colors flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer ${
                      displayStyle === 'trend'
                        ? 'bg-white text-indigo-700 shadow-2xs font-black'
                        : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    <TrendingUp size={13} />
                    <span>روند ماهانه</span>
                  </button>
                </div>

                {displayStyle === 'bars' && (
                  <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-xl border border-slate-200 text-xs font-bold">
                    <button
                      type="button"
                      onClick={() => setFilterMode('all')}
                      className={`px-2 py-1.5 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        filterMode === 'all'
                          ? 'bg-white text-slate-900 shadow-2xs font-black'
                          : 'text-slate-500 hover:text-slate-800'
                      }`}
                    >
                      همه ({toPersianDigits(metrics.length)})
                    </button>
                    <button
                      type="button"
                      onClick={() => setFilterMode('alerts_only')}
                      className={`px-2 py-1.5 rounded-lg transition-colors flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer ${
                        filterMode === 'alerts_only'
                          ? 'bg-amber-600 text-white shadow-2xs font-black'
                          : 'text-slate-500 hover:text-slate-800'
                      }`}
                    >
                      <AlertTriangle size={11} />
                      <span>
                        هشدارها (
                        {toPersianDigits(
                          metrics.filter((m) => m.status !== 'optimal' || m.hasFatigueRisk).length
                        )}
                        )
                      </span>
                    </button>
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => setShowExplanation(!showExplanation)}
                  className={`p-2 rounded-xl border transition-colors cursor-pointer ${
                    showExplanation
                      ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                      : 'text-slate-500 border-slate-200 hover:text-indigo-600 hover:bg-indigo-50'
                  }`}
                  title="فرمول و راهنمای محاسبه"
                >
                  <Info size={15} />
                </button>
              </div>
            </div>
          </div>

          {/* Formula & Regulatory Explanation Box */}
          {showExplanation && (
            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-700 leading-relaxed space-y-1.5">
              <div className="flex items-center gap-1.5 font-black text-slate-900">
                <ShieldAlert size={15} className="text-indigo-600" />
                <span>فرمول دقیق محاسبه ساعات، تعطیلات و پایش خستگی:</span>
              </div>
              <p>
                • <strong>ساعت خام واقعی:</strong> هر شیفت روز برابر ۱۱ ساعت (۰۸ تا ۱۹) و هر شیفت شب برابر ۱۳ ساعت (۱۹ تا ۰۸ صبح فردا) است.
              </p>
              <p>
                • <strong>ساعت وزنی:</strong> با ضریب ۱٫۵× سختی شب، هر شیفت شب معادل ۱۹٫۵ ساعت وزنی محاسبه می‌شود. با فعال‌کردن «ضریب تعطیلات ۱٫۲۵×»، شیفت‌های جمعه و تعطیلات رسمی ۲۵٪ وزن اضافه می‌گیرند.
              </p>
              <p>
                • <strong>پایش خستگی و استراحت:</strong> فاصله زمانی بین پایان هر شیفت تا شروع شیفت بعدی، روزهای کاری پیاپی و چرخش‌های شب‌به‌روز بدون استراحت به شکل دقیق ردیابی می‌شوند.
              </p>
            </div>
          )}

          {/* Actionable Conflict-Free Swap Suggestions */}
          {balancingSuggestions.length > 0 ? (
            <div className="bg-slate-50/90 border border-slate-200 rounded-xl p-3.5 space-y-2.5">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <div className="flex items-center gap-2 text-xs font-black text-slate-900">
                  <ArrowLeftRight size={15} className="text-indigo-600 shrink-0" />
                  <span>پیشنهاد جابه‌جایی دقیق و بدون تداخل (ماه جاری)</span>
                </div>
                {timeframe !== 'current_month' && (
                  <span className="text-[11px] text-slate-500 font-medium">
                    اصلاحات روی جدول ماه جاری اعمال می‌شوند
                  </span>
                )}
              </div>

              <div className="divide-y divide-slate-200/80">
                {balancingSuggestions.map((sug) => (
                  <div
                    key={sug.id}
                    className="py-2 first:pt-0 last:pb-0 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <p className="text-xs font-bold text-slate-800 leading-relaxed">
                        {sug.summary}
                      </p>
                      <p className="text-[11px] text-slate-500 tabular-nums font-medium">
                        کاهش شکاف تیم: از {formatDecimalPersian(sug.gapBefore)} به{' '}
                        <span className="text-emerald-700 font-bold">
                          {formatDecimalPersian(sug.gapAfter)} ساعت وزنی
                        </span>{' '}
                        <span aria-hidden="true">·</span> بدون ایجاد تداخل یا شب متوالی
                      </p>
                    </div>
                    {onApplyBalancingAction && (
                      <button
                        type="button"
                        onClick={() => onApplyBalancingAction(sug)}
                        className="px-3 py-1.5 rounded-lg bg-white hover:bg-indigo-50 text-indigo-700 border border-indigo-200 text-xs font-bold transition-colors whitespace-nowrap shrink-0 self-start sm:self-center cursor-pointer"
                      >
                        اعمال در جدول
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          ) : (
            balancingSuggestion && (
              <div className="p-3 bg-indigo-50/70 border border-indigo-200/80 rounded-xl flex items-center gap-2 text-indigo-950">
                <Sparkles size={15} className="text-indigo-600 shrink-0" />
                <span className="text-xs font-bold leading-relaxed">{balancingSuggestion}</span>
              </div>
            )
          )}

          {/* VIEW 1: Two-Sided Diverging Deviation Chart */}
          {displayStyle === 'divergence' && (
            <div className="bg-slate-50/60 border border-slate-200/90 rounded-2xl p-3 sm:p-4 space-y-3">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <span className="text-xs font-black text-slate-800">
                  نمودار دوطرفه انحراف هر کارشناس از میانگین تیم (خط صفر = تعادل کامل)
                </span>
                <div className="flex items-center gap-3 text-[11px] font-bold">
                  <span className="flex items-center gap-1 text-rose-700">
                    <span className="w-2.5 h-2.5 rounded-xs bg-rose-500 inline-block" /> فشار بالاتر از میانگین
                  </span>
                  <span className="flex items-center gap-1 text-emerald-700">
                    <span className="w-2.5 h-2.5 rounded-xs bg-emerald-500 inline-block" /> محدوده متعادل
                  </span>
                  <span className="flex items-center gap-1 text-indigo-700">
                    <span className="w-2.5 h-2.5 rounded-xs bg-indigo-500 inline-block" /> ظرفیت کمتر از میانگین
                  </span>
                </div>
              </div>

              <div
                className="w-full"
                style={{ height: `${Math.max(250, divergingChartData.length * 44)}px` }}
                dir="ltr"
              >
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    layout="vertical"
                    data={divergingChartData}
                    margin={{ top: 10, right: 24, left: 16, bottom: 10 }}
                  >
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" horizontal={false} />
                    <XAxis
                      type="number"
                      domain={[-divergenceAxisBound, divergenceAxisBound]}
                      tickFormatter={(v) => `${v > 0 ? '+' : ''}${toPersianDigits(v)}٪`}
                      tick={{ fill: '#64748b', fontSize: 11, fontWeight: 700 }}
                      axisLine={{ stroke: '#cbd5e1' }}
                    />
                    <YAxis
                      type="category"
                      dataKey="name"
                      width={96}
                      tick={{ fill: '#0f172a', fontSize: 12, fontWeight: 800 }}
                      axisLine={{ stroke: '#cbd5e1' }}
                    />
                    <Tooltip
                      content={({ active, payload }) => {
                        if (!active || !payload || !payload.length) return null;
                        const d = payload[0].payload;
                        return (
                          <div
                            className="bg-white/95 backdrop-blur-xs border border-slate-200 shadow-lg rounded-xl p-3 text-right space-y-1.5 min-w-[200px]"
                            dir="rtl"
                          >
                            <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-1.5">
                              <span className="font-black text-xs text-slate-900">
                                {d.fullName}
                              </span>
                              <span
                                className="w-2.5 h-2.5 rounded-full shrink-0"
                                style={{ backgroundColor: d.color }}
                              />
                            </div>
                            <div className="text-[11px] font-bold flex justify-between text-slate-700 tabular-nums">
                              <span>مقدار فعلی:</span>
                              <span>
                                {formatDecimalPersian(d.total)} {unitLabel}
                              </span>
                            </div>
                            <div className="text-[11px] font-bold flex justify-between tabular-nums">
                              <span className="text-slate-600">اختلاف با میانگین:</span>
                              <span
                                className={
                                  d.diffFromMean > 0
                                    ? 'text-rose-700'
                                    : d.diffFromMean < 0
                                      ? 'text-indigo-700'
                                      : 'text-emerald-700'
                                }
                              >
                                {d.diffFromMean > 0 ? '+' : ''}
                                {formatDecimalPersian(d.diffFromMean)} {unitLabel} (
                                {d.deviationPercent > 0 ? '+' : ''}
                                {formatDecimalPersian(d.deviationPercent)}٪)
                              </span>
                            </div>
                            <div className="text-[10px] text-slate-500 font-medium pt-1 border-t border-slate-100 tabular-nums">
                              {toPersianDigits(d.dayCount)} روز · {toPersianDigits(d.nightCount)} شب ·{' '}
                              {toPersianDigits(d.holidayCount)} تعطیل
                            </div>
                          </div>
                        );
                      }}
                    />
                    <ReferenceLine
                      x={0}
                      stroke="#0f172a"
                      strokeWidth={2}
                    />
                    <Bar dataKey="deviationPercent" maxBarSize={26} radius={[4, 4, 4, 4]}>
                      {divergingChartData.map((entry, idx) => {
                        const fill =
                          entry.status === 'overload'
                            ? '#e11d48'
                            : entry.status === 'slight_high'
                              ? '#f59e0b'
                              : entry.status === 'underload' || entry.status === 'slight_low'
                                ? '#4f46e5'
                                : '#10b981';
                        return <Cell key={`cell-${idx}`} fill={fill} />;
                      })}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          )}

          {/* VIEW 2: Interactive Stacked BarChart */}
          {displayStyle === 'chart' && (
            <div className="bg-slate-50/60 border border-slate-200/90 rounded-2xl p-3 sm:p-4 space-y-3">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <span className="text-xs font-black text-slate-700">
                  نمودار مقایسه‌ای سهم روز و شب نسبت به خط میانگین تیم (
                  {formatDecimalPersian(activeMean)} {unitLabel})
                </span>
                <div className="flex items-center gap-3 text-[11px] font-bold">
                  <span className="flex items-center gap-1 text-amber-700">
                    <span className="w-3 h-3 rounded-xs bg-amber-500 inline-block" />{' '}
                    {metricMode === 'holidays' ? 'شیفت روز تعطیل' : 'سهم شیفت روز'}
                  </span>
                  <span className="flex items-center gap-1 text-indigo-700">
                    <span className="w-3 h-3 rounded-xs bg-indigo-600 inline-block" />{' '}
                    {metricMode === 'holidays' ? 'شیفت شب تعطیل' : 'سهم شیفت شب'}
                  </span>
                </div>
              </div>

              <div className="h-72 sm:h-80 w-full" dir="ltr">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={rechartsData}
                    margin={{ top: 18, right: 20, left: 10, bottom: 20 }}
                  >
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                    <XAxis
                      dataKey="name"
                      tick={{ fill: '#1e293b', fontSize: 12, fontWeight: 800 }}
                      axisLine={{ stroke: '#cbd5e1' }}
                    />
                    <YAxis
                      tick={{ fill: '#64748b', fontSize: 11, fontWeight: 700 }}
                      axisLine={{ stroke: '#cbd5e1' }}
                    />
                    <Tooltip
                      content={({ active, payload }) => {
                        if (!active || !payload || !payload.length) return null;
                        const d = payload[0].payload;
                        return (
                          <div
                            className="bg-white/95 backdrop-blur-xs border border-slate-200 shadow-lg rounded-xl p-3 text-right space-y-1.5 min-w-[200px]"
                            dir="rtl"
                          >
                            <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-1.5">
                              <span className="font-black text-xs text-slate-900">
                                {d.fullName}
                              </span>
                              <span
                                className="w-3 h-3 rounded-full shrink-0"
                                style={{ backgroundColor: d.color }}
                              />
                            </div>
                            <div className="text-[11px] text-amber-700 font-bold flex justify-between tabular-nums">
                              <span>شیفت روز ({toPersianDigits(d.dayCount)} نوبت):</span>
                              <span>
                                {formatDecimalPersian(d.dayPart)} {unitLabel}
                              </span>
                            </div>
                            <div className="text-[11px] text-indigo-700 font-bold flex justify-between tabular-nums">
                              <span>شیفت شب ({toPersianDigits(d.nightCount)} نوبت):</span>
                              <span>
                                {formatDecimalPersian(d.nightPart)} {unitLabel}
                              </span>
                            </div>
                            <div className="text-xs text-slate-900 font-black flex justify-between pt-1 border-t border-slate-100 tabular-nums">
                              <span>مجموع کل:</span>
                              <span>
                                {formatDecimalPersian(d.total)} {unitLabel}
                              </span>
                            </div>
                            <div className="text-[10px] text-slate-500 font-bold flex justify-between tabular-nums">
                              <span>اختلاف با میانگین:</span>
                              <span
                                className={
                                  d.deviationPercent > 0
                                    ? 'text-rose-600'
                                    : d.deviationPercent < 0
                                      ? 'text-indigo-600'
                                      : 'text-emerald-600'
                                }
                              >
                                {d.deviationPercent > 0 ? '+' : ''}
                                {formatDecimalPersian(d.deviationPercent)}٪
                              </span>
                            </div>
                          </div>
                        );
                      }}
                    />
                    <ReferenceLine
                      y={activeMean}
                      stroke="#0f172a"
                      strokeDasharray="5 5"
                      strokeWidth={2}
                      label={{
                        value: `میانگین: ${formatDecimalPersian(activeMean)}`,
                        position: 'top',
                        fill: '#0f172a',
                        fontSize: 11,
                        fontWeight: 800,
                      }}
                    />
                    <Bar
                      dataKey="dayPart"
                      name="شیفت روز"
                      stackId="workload"
                      fill="#f59e0b"
                      radius={[0, 0, 4, 4]}
                      maxBarSize={48}
                    />
                    <Bar
                      dataKey="nightPart"
                      name="شیفت شب"
                      stackId="workload"
                      fill="#4f46e5"
                      radius={[6, 6, 0, 0]}
                      maxBarSize={48}
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          )}

          {/* VIEW 3: Month-over-Month Trajectory LineChart */}
          {displayStyle === 'trend' && (
            <div className="bg-slate-50/60 border border-slate-200/90 rounded-2xl p-3 sm:p-4 space-y-3">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <span className="text-xs font-black text-slate-800">
                  {timeframe === 'payroll_month'
                    ? `روند تغییر بار کاری کارشناسان در دوره‌های مالی ۲۶ تا ۲۵ (${unitLabel})`
                    : `روند تغییر بار کاری کارشناسان در ماه‌های مختلف (${unitLabel})`}
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {metrics.map((m) => {
                    const isHidden = Boolean(hiddenTrendWorkers[m.name]);
                    return (
                      <button
                        key={m.name}
                        type="button"
                        onClick={() => toggleTrendWorker(m.name)}
                        className={`px-2 py-1 rounded-lg border text-[11px] font-bold flex items-center gap-1.5 transition-colors cursor-pointer ${
                          isHidden
                            ? 'bg-white text-slate-400 border-slate-200'
                            : 'bg-white text-slate-800 border-slate-300'
                        }`}
                      >
                        <span
                          className="w-2.5 h-2.5 rounded-full shrink-0"
                          style={{
                            backgroundColor: isHidden ? '#cbd5e1' : m.color,
                          }}
                        />
                        <span>{m.shortName}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {monthlyTrend.points.length < 2 ? (
                <div className="p-6 text-center text-xs text-slate-500 bg-white rounded-xl border border-dashed border-slate-200">
                  برای رسم نمودار روند ماه‌به‌ماه، حداقل ۲ ماه برنامه شیفت ثبت‌شده در حافظه لازم است (در حال حاضر {toPersianDigits(monthlyTrend.points.length)} ماه ثبت شده است).
                </div>
              ) : (
                <div className="h-72 sm:h-80 w-full" dir="ltr">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart
                      data={monthlyTrend.points}
                      margin={{ top: 16, right: 20, left: 10, bottom: 16 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                      <XAxis
                        dataKey="shortLabel"
                        tick={{ fill: '#1e293b', fontSize: 12, fontWeight: 700 }}
                        axisLine={{ stroke: '#cbd5e1' }}
                      />
                      <YAxis
                        tick={{ fill: '#64748b', fontSize: 11, fontWeight: 700 }}
                        axisLine={{ stroke: '#cbd5e1' }}
                      />
                      <Tooltip
                        content={({ active, payload }) => {
                          if (!active || !payload || !payload.length) return null;
                          const row = payload[0].payload;
                          return (
                            <div
                              className="bg-white/95 backdrop-blur-xs border border-slate-200 shadow-lg rounded-xl p-3 text-right space-y-1.5 min-w-[190px]"
                              dir="rtl"
                            >
                              <div className="font-black text-xs text-slate-900 border-b border-slate-100 pb-1">
                                {row.monthLabel}
                              </div>
                              {payload.map((entry: any) => (
                                <div
                                  key={entry.dataKey}
                                  className="text-[11px] font-bold flex items-center justify-between gap-3 tabular-nums"
                                >
                                  <span className="flex items-center gap-1.5 text-slate-700">
                                    <span
                                      className="w-2 h-2 rounded-full"
                                      style={{ backgroundColor: entry.color }}
                                    />
                                    {entry.name}
                                  </span>
                                  <span className="text-slate-900">
                                    {formatDecimalPersian(Number(entry.value || 0))} {unitLabel}
                                  </span>
                                </div>
                              ))}
                            </div>
                          );
                        }}
                      />
                      <Line
                        type="monotone"
                        dataKey="teamMean"
                        name="میانگین تیم"
                        stroke="#0f172a"
                        strokeWidth={2}
                        strokeDasharray="5 5"
                        dot={{ r: 3, fill: '#0f172a' }}
                      />
                      {metrics.map((m) => {
                        if (hiddenTrendWorkers[m.name]) return null;
                        return (
                          <Line
                            key={m.name}
                            type="monotone"
                            dataKey={m.name}
                            name={m.shortName}
                            stroke={m.color}
                            strokeWidth={2.5}
                            dot={{ r: 3.5, strokeWidth: 1.5, fill: '#ffffff' }}
                            activeDot={{ r: 5 }}
                          />
                        );
                      })}
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>
          )}

          {/* VIEW 4: Clean Accordion Worker Rows & Precision Dual-Segment Progress Bars */}
          {displayStyle === 'bars' && (
            <div className="divide-y divide-slate-200/80 border border-slate-200/90 rounded-2xl overflow-hidden bg-white">
              {displayMetrics.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-500 bg-slate-50">
                  هیچ کارشناسی با هشدار عدم تعادل یا خستگی در این بازه یافت نشد.
                </div>
              ) : (
                displayMetrics.map((item) => {
                  const activeValue = getMetricValueFromItem(item, metricMode);
                  const daySegmentValue =
                    metricMode === 'weighted'
                      ? item.dayWeightedHours
                      : metricMode === 'raw'
                        ? item.dayRawHours
                        : metricMode === 'holidays'
                          ? item.holidayDayCount
                          : item.dayCount;
                  const nightSegmentValue =
                    metricMode === 'weighted'
                      ? item.nightWeightedHours
                      : metricMode === 'raw'
                        ? item.nightRawHours
                        : metricMode === 'holidays'
                          ? item.holidayNightCount
                          : item.nightCount;

                  const totalBarPct = Math.min(
                    100,
                    Math.max(activeValue > 0 ? 2 : 0, (activeValue / maxMetricValue) * 100)
                  );
                  const daySegmentPct =
                    activeValue > 0 ? (daySegmentValue / activeValue) * totalBarPct : 0;
                  const nightSegmentPct =
                    activeValue > 0 ? (nightSegmentValue / activeValue) * totalBarPct : 0;

                  const averagePercentage = Math.min(
                    100,
                    Math.max(0, (activeMean / maxMetricValue) * 100)
                  );

                  const isRowOpen = Boolean(expandedWorkers[item.name]);

                  const statusLabel =
                    item.status === 'overload'
                      ? `فشار بالا (+${formatDecimalPersian(item.deviationPercent)}٪)`
                      : item.status === 'slight_high'
                        ? `+${formatDecimalPersian(item.deviationPercent)}٪ از میانگین`
                        : item.status === 'underload'
                          ? `کمتر از میانگین (${formatDecimalPersian(item.deviationPercent)}٪)`
                          : item.status === 'slight_low'
                            ? `${formatDecimalPersian(item.deviationPercent)}٪ از میانگین`
                            : `متعادل (${item.deviationPercent > 0 ? '+' : ''}${formatDecimalPersian(
                                item.deviationPercent
                              )}٪)`;

                  const statusColor =
                    item.status === 'overload'
                      ? 'text-rose-700'
                      : item.status === 'slight_high'
                        ? 'text-amber-700'
                        : item.status === 'underload' || item.status === 'slight_low'
                          ? 'text-indigo-700'
                          : 'text-emerald-700';

                  return (
                    <div
                      key={item.name}
                      className="transition-colors hover:bg-slate-50/60"
                    >
                      <button
                        type="button"
                        onClick={() => toggleWorkerExpand(item.name)}
                        className="w-full p-3.5 sm:px-4 text-right space-y-2.5 cursor-pointer"
                      >
                        {/* Primary Clean Row */}
                        <div className="flex items-center justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span
                                className="w-3 h-3 rounded-full shrink-0"
                                style={{ backgroundColor: item.color }}
                              />
                              <span className="font-black text-xs sm:text-sm text-slate-900 truncate">
                                {item.name}
                              </span>
                              <span className={`text-[11px] font-bold shrink-0 ${statusColor}`}>
                                {statusLabel}
                              </span>
                            </div>

                            {/* Quiet Single-Line Typographic Metadata (no pill boxes) */}
                            <p className="text-[11px] text-slate-500 mt-1 font-medium tabular-nums truncate">
                              {toPersianDigits(item.dayCount)} روز{' '}
                              <span aria-hidden="true">·</span> {toPersianDigits(item.nightCount)} شب{' '}
                              <span aria-hidden="true">·</span>{' '}
                              {toPersianDigits(item.holidayCount)} تعطیل
                              {item.avgRestHours !== null && (
                                <>
                                  {' '}
                                  <span aria-hidden="true">·</span> استراحت{' '}
                                  {formatDecimalPersian(item.avgRestHours)} س
                                </>
                              )}
                              {item.hasFatigueRisk && (
                                <>
                                  {' '}
                                  <span aria-hidden="true">·</span>{' '}
                                  <span className="text-rose-600 font-bold">
                                    هشدار خستگی
                                  </span>
                                </>
                              )}
                            </p>
                          </div>

                          <div className="flex items-center gap-2.5 shrink-0">
                            <div className="text-left">
                              <span className="text-sm sm:text-base font-black text-slate-900 tabular-nums">
                                {formatDecimalPersian(activeValue)}
                              </span>
                              <span className="text-[10px] font-bold text-slate-500 mr-1">
                                {unitLabel}
                              </span>
                              <span className="block text-[10px] font-medium text-slate-400 tabular-nums">
                                سهم {formatDecimalPersian(item.sharePercent)}٪
                              </span>
                            </div>
                            <span className="text-slate-400">
                              {isRowOpen ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                            </span>
                          </div>
                        </div>

                        {/* Precision Dual-Segment Progress Bar (Day + Night) with RTL Mean Marker */}
                        <div className="relative pt-1 pb-0.5">
                          <div className="w-full bg-slate-100 rounded-full h-2.5 flex overflow-hidden border border-slate-200/60">
                            {daySegmentPct > 0 && (
                              <div
                                className="h-full bg-amber-400 transition-all duration-300"
                                style={{ width: `${daySegmentPct}%` }}
                              />
                            )}
                            {nightSegmentPct > 0 && (
                              <div
                                className={`h-full transition-all duration-300 ${
                                  item.status === 'overload'
                                    ? 'bg-rose-500'
                                    : item.status === 'underload'
                                      ? 'bg-indigo-400'
                                      : 'bg-indigo-600'
                                }`}
                                style={{ width: `${nightSegmentPct}%` }}
                              />
                            )}
                          </div>
                          <div
                            className="absolute top-0 bottom-0 w-0.5 bg-slate-900 z-10 pointer-events-none"
                            style={{ right: `${averagePercentage}%` }}
                          >
                            <span className="absolute -top-1 -translate-x-1/2 w-2 h-2 rounded-full bg-slate-900 border border-white" />
                          </div>
                        </div>
                      </button>

                      {/* Inline Accordion Telemetry Drawer */}
                      {isRowOpen && (
                        <div className="px-4 pb-3.5 pt-2 bg-slate-50/70 border-t border-slate-100 space-y-2.5">
                          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                            <div className="p-2.5 rounded-lg bg-white border border-slate-200/80">
                              <span className="text-[11px] text-slate-500 flex items-center gap-1">
                                <Sun size={12} className="text-amber-500" /> شیفت روز
                              </span>
                              <p className="font-black text-slate-900 mt-0.5 tabular-nums">
                                {toPersianDigits(item.dayCount)} نوبت ({toPersianDigits(item.dayRawHours)} ساعت)
                              </p>
                            </div>

                            <div className="p-2.5 rounded-lg bg-white border border-slate-200/80">
                              <span className="text-[11px] text-slate-500 flex items-center gap-1">
                                <Moon size={12} className="text-indigo-600" /> شیفت شب
                              </span>
                              <p className="font-black text-slate-900 mt-0.5 tabular-nums">
                                {toPersianDigits(item.nightCount)} نوبت ({formatDecimalPersian(item.nightWeightedHours)} وزنی)
                              </p>
                            </div>

                            <div className="p-2.5 rounded-lg bg-white border border-slate-200/80">
                              <span className="text-[11px] text-slate-500 block">
                                تعطیل و جمعه
                              </span>
                              <p className="font-black text-slate-900 mt-0.5 tabular-nums">
                                {toPersianDigits(item.holidayCount)} نوبت ({toPersianDigits(item.holidayDayCount)} روز / {toPersianDigits(item.holidayNightCount)} شب)
                              </p>
                            </div>

                            <div className="p-2.5 rounded-lg bg-white border border-slate-200/80">
                              <span className="text-[11px] text-slate-500 block">
                                ریتم استراحت و خستگی
                              </span>
                              <p className="font-black text-slate-900 mt-0.5 tabular-nums">
                                {item.minRestHours !== null
                                  ? `کمترین ${toPersianDigits(item.minRestHours)} س · میانگین ${formatDecimalPersian(
                                      item.avgRestHours || 0
                                    )} س`
                                  : 'داده کافی نیست'}
                              </p>
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600 font-medium tabular-nums">
                            <span>
                              حداکثر شب متوالی: <strong>{toPersianDigits(item.consecutiveNightsMax)} شب</strong>{' '}
                              <span aria-hidden="true">·</span> حداکثر روز کاری پیاپی:{' '}
                              <strong>{toPersianDigits(item.maxConsecutiveWorkDays)} روز</strong>{' '}
                              <span aria-hidden="true">·</span> جمع ساعات خام:{' '}
                              <strong>{toPersianDigits(item.rawHours)} ساعت</strong>
                            </span>

                            {item.fatigueReasons.length > 0 ? (
                              <span className="text-rose-700 font-bold flex items-center gap-1">
                                <Zap size={12} />
                                {item.fatigueReasons.join(' · ')}
                              </span>
                            ) : (
                              <span className="text-emerald-700 font-bold flex items-center gap-1">
                                <CheckCircle2 size={12} />
                                وضعیت استراحت و خستگی در محدوده سالم
                              </span>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}

          {/* Footer Legend & Summary */}
          <div className="flex flex-wrap items-center justify-between text-[11px] text-slate-500 pt-2 border-t border-slate-100 gap-2 font-medium">
            <div className="flex flex-wrap items-center gap-3">
              <span className="flex items-center gap-1">
                <span className="w-2.5 h-2.5 rounded-xs bg-amber-400" />{' '}
                {metricMode === 'holidays' ? 'روز تعطیل' : 'شیفت روز (۱۱ ساعت)'}
              </span>
              <span className="flex items-center gap-1">
                <span className="w-2.5 h-2.5 rounded-xs bg-indigo-600" />{' '}
                {metricMode === 'holidays'
                  ? 'شب تعطیل'
                  : metricMode === 'weighted'
                    ? 'شیفت شب (۱۹٫۵ ساعت وزنی)'
                    : 'شیفت شب (۱۳ ساعت خام)'}
              </span>
              <span className="flex items-center gap-1">
                <span className="w-0.5 h-3.5 bg-slate-900" /> خط میانگین تیم (
                {formatDecimalPersian(activeMean)} {unitLabel})
              </span>
            </div>
            <span className="tabular-nums">
              تحلیل بر مبنای {toPersianDigits(analyzedDaysCount)} روز ·{' '}
              {toPersianDigits(metrics.length)} کارشناس
            </span>
          </div>
        </div>
      )}
    </div>
  );
};
