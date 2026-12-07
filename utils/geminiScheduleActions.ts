import {
  DailyProcessMap,
  DailyProcessTask,
  Personnel,
  ProcessCategory,
  PublishedRange,
  Role,
  ShiftEntry,
  ShiftSwapRequest,
} from '../types';
import { computeFairnessReport, formatDecimalPersian } from './fairnessAnalytics';
import { getNextJalaliDate, toEnglishDigits, toPersianDigits } from './persianDate';
import { getNextPersonnelColor } from './personnelColors';
import {
  buildConstraintDescription,
  ConstraintType,
  ConstrainedScheduleResult,
  evaluateMonthScheduleResult,
  extractWeekdaysFromText,
  generateConstrainedMonth,
  PERSIAN_MONTH_MAP,
  resolvePersonnelName,
  ShiftConstraintRule,
  WEEK_DAYS,
} from './scheduler';
import {
  normalizeJalaliDateKey,
  scanScheduleConflicts,
  ShiftConflict,
} from './shiftConflicts';
import {
  applySwapRequestToSchedule,
  detectNewConflictsFromChange,
  ShiftConflictIssue,
} from './shiftConflictGuard';

export interface GeminiConstraintSpec {
  personName: string;
  type: ConstraintType;
  weekdays?: string[];
  daysOfMonth?: number[];
  startDay?: number;
  endDay?: number;
}

export interface GeminiExplicitDayOverride {
  day?: number;
  date?: string;
  dayShiftPerson?: string;
  nightShiftPerson?: string;
  onCallPerson?: string;
  extraDayPersons?: string[];
  extraNightPersons?: string[];
  isHoliday?: boolean;
}

export interface GeminiGenerateMonthAction {
  type: 'generate_month_schedule';
  title?: string;
  targetYear: number | string;
  targetMonthCode: string;
  notes?: string;
  constraints?: GeminiConstraintSpec[];
  explicitDayOverrides?: GeminiExplicitDayOverride[];
}

export interface GeminiShiftOperation {
  kind: 'assign' | 'swap' | 'add_extra' | 'remove_extra' | 'toggle_holiday';
  date?: string;
  shiftType?: 'Day' | 'Night' | 'OnCall';
  person?: string;
  fromDate?: string;
  fromShiftType?: 'Day' | 'Night';
  toDate?: string;
  toShiftType?: 'Day' | 'Night';
  isHoliday?: boolean;
}

export interface GeminiApplyChangesAction {
  type: 'apply_shift_changes';
  title?: string;
  rationale?: string;
  operations: GeminiShiftOperation[];
}

export interface GeminiDeleteMonthTarget {
  year?: number | string;
  monthCode?: string;
  monthName?: string;
}

export interface GeminiDeleteScheduleAction {
  type: 'delete_schedule_data';
  title?: string;
  reason?: string;
  targetYear?: number | string;
  targetMonthCode?: string;
  targetMonthName?: string;
  targetMonths?: GeminiDeleteMonthTarget[];
  targetDates?: string[];
}

export interface GeminiProcessOperation {
  kind: 'add' | 'update' | 'delete' | 'clear_date';
  date: string;
  taskId?: string;
  titleMatch?: string;
  title?: string;
  category?: ProcessCategory;
  vessel?: string;
  strain?: string;
  medium?: string;
  phase?: string;
  details?: string;
  assignedStaff?: string[];
  status?: 'planned' | 'in_progress' | 'completed';
}

export interface GeminiManageProcessesAction {
  type: 'manage_processes';
  title?: string;
  rationale?: string;
  operations: GeminiProcessOperation[];
}

export type GeminiWorkspaceOperation =
  | {
      kind: 'add_personnel';
      name: string;
      roles?: Role[];
      isActive?: boolean;
    }
  | {
      kind: 'toggle_personnel_active';
      name: string;
      isActive?: boolean;
    }
  | {
      kind: 'set_personnel_roles';
      name: string;
      roles: Role[];
    }
  | {
      kind: 'remove_personnel';
      name: string;
    }
  | {
      kind: 'approve_swap';
      requestId?: string;
      requesterName?: string;
      sourceDate?: string;
    }
  | {
      kind: 'reject_swap';
      requestId?: string;
      requesterName?: string;
      sourceDate?: string;
      note?: string;
    }
  | {
      kind: 'unlock_month';
      year?: number | string;
      monthCode?: string;
      monthName?: string;
    }
  | {
      kind: 'lock_month';
      year?: number | string;
      monthCode?: string;
      monthName?: string;
    }
  | {
      kind: 'set_published_range';
      fromDate: string;
      toDate: string;
    }
  | {
      kind: 'clear_published_range';
    };

export interface GeminiManageWorkspaceAction {
  type: 'manage_workspace';
  title?: string;
  rationale?: string;
  operations: GeminiWorkspaceOperation[];
}

export type ParsedShiftFlowAction =
  | GeminiGenerateMonthAction
  | GeminiApplyChangesAction
  | GeminiDeleteScheduleAction
  | GeminiManageProcessesAction
  | GeminiManageWorkspaceAction;

export type MessageSegment =
  | { kind: 'prose'; text: string }
  | {
      kind: 'action';
      action: ParsedShiftFlowAction;
      rawJson: string;
      actionIndex: number;
    };

export interface ParsedMessageResult {
  segments: MessageSegment[];
  hasIncompleteActionBlock: boolean;
}

export interface SimulatedGenerateMonthResult {
  action: GeminiGenerateMonthAction;
  targetYear: number;
  targetMonthCode: string;
  targetMonthName: string;
  isReplacingExistingMonth: boolean;
  existingMonthCount: number;
  evaluation: ConstrainedScheduleResult;
  conflicts: ShiftConflict[];
  criticalConflictsCount: number;
  warningConflictsCount: number;
  fairnessScore: number;
  rangeGap: number;
  appliedOverrides: string[];
  warnings: string[];
}

export interface SimulatedApplyChangesResult {
  action: GeminiApplyChangesAction;
  nextSchedule: ShiftEntry[];
  appliedCount: number;
  appliedDescriptions: string[];
  warnings: string[];
  affectedMonthLabel: string;
  targetYear: number;
  targetMonthCode: string;
  conflictsBeforeCount: number;
  conflictsAfterCount: number;
  criticalBeforeCount: number;
  criticalAfterCount: number;
  fairnessScoreBefore: number;
  fairnessScoreAfter: number;
  gapBefore: number;
  gapAfter: number;
  newConflictsIntroduced: ShiftConflictIssue[];
  remainingConflicts: ShiftConflict[];
}

export interface SimulatedDeleteScheduleResult {
  action: GeminiDeleteScheduleAction;
  remainingSchedule: ShiftEntry[];
  removedEntries: ShiftEntry[];
  removedCount: number;
  affectedMonthLabels: string[];
  removedDateSamples: string[];
  warnings: string[];
}

export interface SimulatedManageProcessesResult {
  action: GeminiManageProcessesAction;
  nextDailyProcesses: DailyProcessMap;
  appliedCount: number;
  appliedDescriptions: string[];
  warnings: string[];
}

export interface SimulatedManageWorkspaceResult {
  action: GeminiManageWorkspaceAction;
  nextSchedule: ShiftEntry[];
  nextPersonnelList: Personnel[];
  nextSwapRequests: ShiftSwapRequest[];
  nextUnlockedMonths: string[];
  nextPublishedRange: PublishedRange | null;
  changedSchedule: boolean;
  changedPersonnel: boolean;
  changedSwaps: boolean;
  changedUnlockedMonths: boolean;
  changedPublishedRange: boolean;
  appliedCount: number;
  appliedDescriptions: string[];
  warnings: string[];
}

const VALID_CONSTRAINT_TYPES = new Set<ConstraintType>([
  'present_on_days',
  'auxiliary_role',
  'auxiliary_day_role',
  'auxiliary_night_on_days',
  'auxiliary_day_on_days',
  'no_night_on_days',
  'no_shift_on_days',
  'force_day_on_days',
  'force_night_on_days',
  'unavailable_dates',
]);

function isJalaliLeapYear(year: number): boolean {
  const next = getNextJalaliDate(`${year}/12/29`, 1);
  return next === `${year}/12/30`;
}

export function getMonthLabelFa(year: number, monthCode: string): string {
  const padded = String(monthCode).padStart(2, '0');
  const mName = PERSIAN_MONTH_MAP.find((m) => m.code === padded)?.name || padded;
  return `${mName} ${toPersianDigits(String(year))}`;
}

export function normalizeTargetMonthCode(rawMonth: unknown, fallbackCode: string): string {
  const cleaned = toEnglishDigits(String(rawMonth ?? '')).trim();
  if (/^\d{1,2}$/.test(cleaned)) {
    const num = Math.max(1, Math.min(12, parseInt(cleaned, 10)));
    return String(num).padStart(2, '0');
  }
  const byName = PERSIAN_MONTH_MAP.find(
    (m) => cleaned.includes(m.name) || m.name === cleaned
  );
  if (byName) return byName.code;
  return String(fallbackCode || '01').padStart(2, '0');
}

export function normalizeTargetYear(rawYear: unknown, fallbackYear: number): number {
  const cleaned = toEnglishDigits(String(rawYear ?? '')).trim();
  const match = cleaned.match(/1[34]\d{2}/);
  if (match) {
    const y = parseInt(match[0], 10);
    if (y >= 1390 && y <= 1450) return y;
  }
  return fallbackYear;
}

function normalizeWeekdaysInput(rawWeekdays: unknown): string[] {
  if (!Array.isArray(rawWeekdays)) {
    if (typeof rawWeekdays === 'string' && rawWeekdays.trim()) {
      return extractWeekdaysFromText(rawWeekdays);
    }
    return [];
  }
  const combined = extractWeekdaysFromText(rawWeekdays.map((d) => String(d || '')).join('، '));
  return WEEK_DAYS.filter((wd) => combined.includes(wd));
}

function normalizeDaysOfMonthInput(rawDays: unknown): number[] {
  if (!Array.isArray(rawDays)) return [];
  const out: number[] = [];
  for (const item of rawDays) {
    const n = parseInt(toEnglishDigits(String(item ?? '')).trim(), 10);
    if (Number.isFinite(n) && n >= 1 && n <= 31 && !out.includes(n)) {
      out.push(n);
    }
  }
  return out.sort((a, b) => a - b);
}

export function resolveScheduleDateInput(
  rawDate: unknown,
  activeYear: number,
  activeMonthCode: string
): string | null {
  const text = toEnglishDigits(String(rawDate ?? '')).trim();
  if (!text) return null;

  const slashNormalized = text.replace(/[-.]/g, '/');
  const fullMatch = slashNormalized.match(/(1[34]\d{2})\/(\d{1,2})\/(\d{1,2})/);
  if (fullMatch) {
    const y = fullMatch[1];
    const m = fullMatch[2].padStart(2, '0');
    const d = fullMatch[3].padStart(2, '0');
    return `${y}/${m}/${d}`;
  }

  const monthDayMatch = slashNormalized.match(/^(\d{1,2})\/(\d{1,2})$/);
  if (monthDayMatch) {
    return `${activeYear}/${monthDayMatch[1].padStart(2, '0')}/${monthDayMatch[2].padStart(2, '0')}`;
  }

  // Persian month name + day (e.g. "15 آبان" or "15 آبان 1405")
  for (const m of PERSIAN_MONTH_MAP) {
    if (text.includes(m.name)) {
      const dayMatch = text.match(/\b([1-9]|[12]\d|3[01])\b/);
      const yearMatch = text.match(/\b(1[34]\d{2})\b/);
      if (dayMatch) {
        const y = yearMatch ? yearMatch[1] : String(activeYear);
        return `${y}/${m.code}/${dayMatch[1].padStart(2, '0')}`;
      }
    }
  }

  const dayOnly = text.match(/^([1-9]|[12]\d|3[01])$/);
  if (dayOnly) {
    return `${activeYear}/${String(activeMonthCode).padStart(2, '0')}/${dayOnly[1].padStart(2, '0')}`;
  }

  return null;
}

/**
 * Extracts completed ```shiftflow-action``` blocks from Markdown prose,
 * while safely suppressing incomplete trailing blocks during live streaming.
 */
export function parseShiftFlowActions(markdownText: string): ParsedMessageResult {
  const normalized = (markdownText || '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const segments: MessageSegment[] = [];
  let proseBuffer: string[] = [];
  let hasIncompleteActionBlock = false;
  let actionIndex = 0;

  const flushProse = () => {
    const joined = proseBuffer.join('\n').trim();
    if (joined) {
      segments.push({ kind: 'prose', text: joined });
    }
    proseBuffer = [];
  };

  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (/^```\s*shiftflow-action\b/i.test(trimmed)) {
      const blockLines: string[] = [];
      let closed = false;
      i += 1;
      while (i < lines.length) {
        if (lines[i].trim().startsWith('```')) {
          closed = true;
          i += 1;
          break;
        }
        blockLines.push(lines[i]);
        i += 1;
      }

      if (!closed) {
        hasIncompleteActionBlock = true;
        break;
      }

      const rawJson = blockLines.join('\n').trim();
      let parsed: any = null;
      try {
        parsed = JSON.parse(rawJson);
      } catch {
        parsed = null;
      }

      if (
        parsed &&
        typeof parsed === 'object' &&
        (parsed.type === 'generate_month_schedule' ||
          parsed.type === 'apply_shift_changes' ||
          parsed.type === 'delete_schedule_data' ||
          parsed.type === 'manage_processes' ||
          parsed.type === 'manage_workspace')
      ) {
        flushProse();
        segments.push({
          kind: 'action',
          action: parsed as ParsedShiftFlowAction,
          rawJson,
          actionIndex: actionIndex++,
        });
      } else {
        // Keep invalid block inside prose fence so no data is silently lost
        proseBuffer.push('```json', rawJson, '```');
      }
      continue;
    }

    proseBuffer.push(lines[i]);
    i += 1;
  }

  flushProse();

  return {
    segments,
    hasIncompleteActionBlock,
  };
}

function isRealPersonName(name?: string): boolean {
  const n = (name || '').trim();
  return Boolean(n && n !== 'نامشخص' && n !== '-' && n !== '—');
}

function resolveAnyStaff(rawName: unknown, personnelList: Personnel[]): string | null {
  const input = String(rawName ?? '').trim();
  if (!input) return null;
  const active = personnelList.filter((p) => p.isActive);
  return resolvePersonnelName(input, active) || resolvePersonnelName(input, personnelList);
}

/**
 * Simulates a Gemini `generate_month_schedule` proposal deterministically using the ShiftFlow
 * constrained scheduler, checking cross-month boundary continuity, overrides, and conflicts.
 */
export function simulateGenerateMonthAction(
  action: GeminiGenerateMonthAction,
  fullSchedule: ShiftEntry[],
  personnelList: Personnel[],
  fallbackYear: number,
  fallbackMonthCode: string,
  dailyProcesses?: DailyProcessMap
): SimulatedGenerateMonthResult {
  const targetYear = normalizeTargetYear(action.targetYear, fallbackYear);
  const targetMonthCode = normalizeTargetMonthCode(action.targetMonthCode, fallbackMonthCode);
  const targetMonthName =
    PERSIAN_MONTH_MAP.find((m) => m.code === targetMonthCode)?.name || targetMonthCode;
  const warnings: string[] = [];

  const rules: ShiftConstraintRule[] = [];
  if (Array.isArray(action.constraints)) {
    action.constraints.forEach((spec, idx) => {
      if (!spec || typeof spec !== 'object') return;
      const rawType = String(spec.type || '').trim() as ConstraintType;
      if (!VALID_CONSTRAINT_TYPES.has(rawType)) {
        warnings.push(`نوع قید «${rawType}» شناخته نشد و نادیده گرفته شد.`);
        return;
      }
      const resolvedName = resolveAnyStaff(spec.personName, personnelList);
      if (!resolvedName) {
        warnings.push(`نام کارشناس «${spec.personName || ''}» در فهرست پرسنل فعال یافت نشد.`);
        return;
      }

      const weekdays = normalizeWeekdaysInput(spec.weekdays);
      const daysOfMonth = normalizeDaysOfMonthInput(spec.daysOfMonth);
      const rawStart = spec.startDay !== undefined ? parseInt(toEnglishDigits(String(spec.startDay)), 10) : NaN;
      const rawEnd = spec.endDay !== undefined ? parseInt(toEnglishDigits(String(spec.endDay)), 10) : NaN;
      const startDay = Number.isFinite(rawStart) && rawStart >= 1 && rawStart <= 31 ? rawStart : undefined;
      const endDay = Number.isFinite(rawEnd) && rawEnd >= 1 && rawEnd <= 31 ? rawEnd : undefined;

      if (rawType === 'unavailable_dates' && daysOfMonth.length === 0) {
        warnings.push(`برای مرخصی/عدم حضور «${resolvedName}» شماره روزهای ماه مشخص نشده است.`);
        return;
      }

      const baseRule = {
        personName: resolvedName,
        type: rawType,
        ...(weekdays.length > 0 ? { weekdays } : {}),
        ...(daysOfMonth.length > 0 ? { daysOfMonth } : {}),
        ...(startDay !== undefined ? { startDay } : {}),
        ...(endDay !== undefined ? { endDay } : {}),
      };

      rules.push({
        ...baseRule,
        id: `ai-rule-${idx}-${Date.now()}`,
        description: buildConstraintDescription(baseRule),
      });
    });
  }

  // Generate month using the deterministic constrained scheduler (respecting Esfand leap year too)
  let baseResult = generateConstrainedMonth(
    fullSchedule,
    targetYear,
    targetMonthCode,
    personnelList,
    rules
  );

  // If Esfand is a leap year (30 days) and scheduler returned 29 days, keep consistent;
  // check leap year note cleanly if 30th day exists in explicit overrides
  const isLeap = targetMonthCode === '12' && isJalaliLeapYear(targetYear);
  if (isLeap && baseResult.schedule.length === 29) {
    // Let evaluateMonthScheduleResult preserve valid length; standard constants match app
  }

  const workingEntries = baseResult.schedule.map((e) => ({
    ...e,
    extraDayPersons: e.extraDayPersons ? [...e.extraDayPersons] : undefined,
    extraNightPersons: e.extraNightPersons ? [...e.extraNightPersons] : undefined,
  }));

  const appliedOverrides: string[] = [];
  if (Array.isArray(action.explicitDayOverrides)) {
    for (const ov of action.explicitDayOverrides) {
      if (!ov || typeof ov !== 'object') continue;
      let dayNum = typeof ov.day === 'number' ? ov.day : parseInt(toEnglishDigits(String(ov.day ?? '')), 10);
      if (!Number.isFinite(dayNum) && ov.date) {
        const resolvedDate = resolveScheduleDateInput(ov.date, targetYear, targetMonthCode);
        if (resolvedDate) {
          dayNum = parseInt(resolvedDate.split('/')[2], 10);
        }
      }
      if (!Number.isFinite(dayNum) || dayNum < 1 || dayNum > workingEntries.length) continue;

      const entry = workingEntries[dayNum - 1];
      const dayLabel = `روز ${toPersianDigits(String(dayNum))} ${targetMonthName}`;

      if (ov.dayShiftPerson) {
        const name = resolveAnyStaff(ov.dayShiftPerson, personnelList);
        if (name) {
          entry.dayShiftPerson = name;
          if (entry.extraDayPersons) {
            entry.extraDayPersons = entry.extraDayPersons.filter((p) => p !== name);
          }
          appliedOverrides.push(`${dayLabel}: شیفت روز ← ${name}`);
        } else {
          warnings.push(`نام «${ov.dayShiftPerson}» برای شیفت روز ${dayLabel} در پرسنل یافت نشد.`);
        }
      }

      if (ov.nightShiftPerson) {
        const name = resolveAnyStaff(ov.nightShiftPerson, personnelList);
        if (name) {
          entry.nightShiftPerson = name;
          if (entry.extraNightPersons) {
            entry.extraNightPersons = entry.extraNightPersons.filter((p) => p !== name);
          }
          appliedOverrides.push(`${dayLabel}: شیفت شب ← ${name}`);
        } else {
          warnings.push(`نام «${ov.nightShiftPerson}» برای شیفت شب ${dayLabel} در پرسنل یافت نشد.`);
        }
      }

      if (ov.onCallPerson) {
        const name = resolveAnyStaff(ov.onCallPerson, personnelList);
        if (name) {
          entry.onCallPerson = name;
          appliedOverrides.push(`${dayLabel}: سرپرست آنکال ← ${name}`);
        }
      }

      if (Array.isArray(ov.extraDayPersons)) {
        const resolvedExtras = ov.extraDayPersons
          .map((p) => resolveAnyStaff(p, personnelList))
          .filter((p): p is string => Boolean(p && p !== entry.dayShiftPerson));
        entry.extraDayPersons = Array.from(new Set(resolvedExtras));
        if (resolvedExtras.length > 0) {
          appliedOverrides.push(`${dayLabel}: کمکی روز ← ${resolvedExtras.join('، ')}`);
        }
      }

      if (Array.isArray(ov.extraNightPersons)) {
        const resolvedExtras = ov.extraNightPersons
          .map((p) => resolveAnyStaff(p, personnelList))
          .filter((p): p is string => Boolean(p && p !== entry.nightShiftPerson));
        entry.extraNightPersons = Array.from(new Set(resolvedExtras));
        if (resolvedExtras.length > 0) {
          appliedOverrides.push(`${dayLabel}: کمکی شب ← ${resolvedExtras.join('، ')}`);
        }
      }

      if (typeof ov.isHoliday === 'boolean') {
        entry.isHoliday = ov.isHoliday;
        appliedOverrides.push(`${dayLabel}: وضعیت تعطیلی ← ${ov.isHoliday ? 'تعطیل' : 'عادی'}`);
      }
    }
  }

  const evaluation =
    appliedOverrides.length > 0
      ? evaluateMonthScheduleResult(
          workingEntries,
          fullSchedule,
          targetYear,
          targetMonthCode,
          personnelList,
          rules,
          appliedOverrides
        )
      : baseResult;

  const prefix = `${targetYear}/${targetMonthCode}/`;
  const existingMonthCount = fullSchedule.filter((s) =>
    normalizeJalaliDateKey(s.date).startsWith(prefix)
  ).length;

  const mergedPreviewSchedule = [
    ...fullSchedule.filter((s) => !normalizeJalaliDateKey(s.date).startsWith(prefix)),
    ...evaluation.schedule,
  ].sort((a, b) => normalizeJalaliDateKey(a.date).localeCompare(normalizeJalaliDateKey(b.date)));

  const activeShiftWorkers = personnelList
    .filter((p) => p.isActive && p.roles.includes('Shift'))
    .map((p) => p.name);
  const conflictScan = scanScheduleConflicts(mergedPreviewSchedule, evaluation.schedule, {
    personnelList,
    dailyProcesses,
  });
  const fairness = computeFairnessReport({
    entries: evaluation.schedule,
    shiftWorkers: activeShiftWorkers,
    personnelList,
    metricMode: 'weighted',
    timeframeLabel: getMonthLabelFa(targetYear, targetMonthCode),
  });

  return {
    action,
    targetYear,
    targetMonthCode,
    targetMonthName,
    isReplacingExistingMonth: existingMonthCount > 0,
    existingMonthCount,
    evaluation,
    conflicts: conflictScan.conflicts,
    criticalConflictsCount: conflictScan.conflicts.filter((c) => c.severity === 'critical').length,
    warningConflictsCount: conflictScan.conflicts.filter((c) => c.severity === 'warning').length,
    fairnessScore: fairness?.fairnessScore ?? evaluation.fairnessScore,
    rangeGap: fairness?.rangeGap ?? 0,
    appliedOverrides,
    warnings,
  };
}

/**
 * Simulates a Gemini `apply_shift_changes` operation list on a cloned schedule,
 * computing exact before/after conflict & fairness telemetry so the manager can review and approve.
 */
export function simulateApplyShiftChangesAction(
  action: GeminiApplyChangesAction,
  fullSchedule: ShiftEntry[],
  personnelList: Personnel[],
  activeYear: number,
  activeMonthCode: string,
  dailyProcesses?: DailyProcessMap
): SimulatedApplyChangesResult {
  const cloned = fullSchedule.map((entry) => ({
    ...entry,
    extraDayPersons: entry.extraDayPersons ? [...entry.extraDayPersons] : undefined,
    extraNightPersons: entry.extraNightPersons ? [...entry.extraNightPersons] : undefined,
  }));

  const indexByDate = new Map<string, number>();
  cloned.forEach((entry, idx) => {
    if (entry?.date) {
      indexByDate.set(normalizeJalaliDateKey(entry.date), idx);
    }
  });

  const appliedDescriptions: string[] = [];
  const warnings: string[] = [];
  const touchedMonthPrefixes = new Map<string, number>();

  const markMonth = (dateKey: string) => {
    const parts = dateKey.split('/');
    if (parts.length === 3) {
      const prefix = `${parts[0]}/${parts[1]}`;
      touchedMonthPrefixes.set(prefix, (touchedMonthPrefixes.get(prefix) || 0) + 1);
    }
  };

  const ops = Array.isArray(action.operations) ? action.operations : [];

  for (const op of ops) {
    if (!op || typeof op !== 'object') continue;

    if (op.kind === 'swap') {
      const fromKey = resolveScheduleDateInput(op.fromDate || op.date, activeYear, activeMonthCode);
      const toKey = resolveScheduleDateInput(op.toDate || op.fromDate || op.date, activeYear, activeMonthCode);
      if (!fromKey || !toKey) {
        warnings.push('یکی از تاریخ‌های جابه‌جایی قابل شناسایی نبود.');
        continue;
      }
      const fromIdx = indexByDate.get(fromKey);
      const toIdx = indexByDate.get(toKey);
      if (fromIdx === undefined || toIdx === undefined) {
        warnings.push(`تاریخ ${toPersianDigits(fromKey)} یا ${toPersianDigits(toKey)} در جدول موجود نیست.`);
        continue;
      }

      const fromShift: 'Day' | 'Night' = op.fromShiftType === 'Day' ? 'Day' : 'Night';
      const toShift: 'Day' | 'Night' = op.toShiftType === 'Day' ? 'Day' : op.toShiftType === 'Night' ? 'Night' : fromShift;

      const e1 = cloned[fromIdx];
      const e2 = cloned[toIdx];
      const p1 = fromShift === 'Day' ? e1.dayShiftPerson : e1.nightShiftPerson;
      const p2 = toShift === 'Day' ? e2.dayShiftPerson : e2.nightShiftPerson;

      if (!isRealPersonName(p1) || !isRealPersonName(p2)) {
        warnings.push(`در تاریخ ${toPersianDigits(fromKey)} یا ${toPersianDigits(toKey)} کارشناس معتبری برای جابه‌جایی ثبت نشده است.`);
        continue;
      }

      if (fromIdx === toIdx && fromShift === toShift) {
        continue;
      }

      if (fromIdx === toIdx) {
        // Same date Day <-> Night swap
        if (fromShift === 'Day') {
          e1.originalDayShiftPerson = e1.originalDayShiftPerson || e1.dayShiftPerson;
          e1.originalNightShiftPerson = e1.originalNightShiftPerson || e1.nightShiftPerson;
          e1.dayShiftPerson = p2;
          e1.nightShiftPerson = p1;
        } else {
          e1.originalDayShiftPerson = e1.originalDayShiftPerson || e1.dayShiftPerson;
          e1.originalNightShiftPerson = e1.originalNightShiftPerson || e1.nightShiftPerson;
          e1.nightShiftPerson = p2;
          e1.dayShiftPerson = p1;
        }
        if (e1.extraDayPersons) e1.extraDayPersons = e1.extraDayPersons.filter((x) => x !== e1.dayShiftPerson);
        if (e1.extraNightPersons) e1.extraNightPersons = e1.extraNightPersons.filter((x) => x !== e1.nightShiftPerson);
      } else {
        if (fromShift === 'Day') {
          e1.originalDayShiftPerson = e1.originalDayShiftPerson || e1.dayShiftPerson;
          e1.dayShiftPerson = p2;
          if (e1.extraDayPersons) e1.extraDayPersons = e1.extraDayPersons.filter((x) => x !== p2);
        } else {
          e1.originalNightShiftPerson = e1.originalNightShiftPerson || e1.nightShiftPerson;
          e1.nightShiftPerson = p2;
          if (e1.extraNightPersons) e1.extraNightPersons = e1.extraNightPersons.filter((x) => x !== p2);
        }

        if (toShift === 'Day') {
          e2.originalDayShiftPerson = e2.originalDayShiftPerson || e2.dayShiftPerson;
          e2.dayShiftPerson = p1;
          if (e2.extraDayPersons) e2.extraDayPersons = e2.extraDayPersons.filter((x) => x !== p1);
        } else {
          e2.originalNightShiftPerson = e2.originalNightShiftPerson || e2.nightShiftPerson;
          e2.nightShiftPerson = p1;
          if (e2.extraNightPersons) e2.extraNightPersons = e2.extraNightPersons.filter((x) => x !== p1);
        }
      }

      markMonth(fromKey);
      markMonth(toKey);
      const s1Fa = fromShift === 'Day' ? 'روز' : 'شب';
      const s2Fa = toShift === 'Day' ? 'روز' : 'شب';
      appliedDescriptions.push(
        `جابه‌جایی ${p1} (شیفت ${s1Fa} ${toPersianDigits(fromKey)}) ↔ ${p2} (شیفت ${s2Fa} ${toPersianDigits(toKey)})`
      );
      continue;
    }

    const dateKey = resolveScheduleDateInput(op.date, activeYear, activeMonthCode);
    if (!dateKey) {
      warnings.push('یک عملیات بدون تاریخ معتبر نادیده گرفته شد.');
      continue;
    }
    const idx = indexByDate.get(dateKey);
    if (idx === undefined) {
      warnings.push(`تاریخ ${toPersianDigits(dateKey)} در جدول فعلی وجود ندارد.`);
      continue;
    }

    const entry = cloned[idx];

    if (op.kind === 'toggle_holiday') {
      const nextHol = typeof op.isHoliday === 'boolean' ? op.isHoliday : !entry.isHoliday;
      entry.isHoliday = nextHol;
      markMonth(dateKey);
      appliedDescriptions.push(
        `تغییر وضعیت روز ${toPersianDigits(dateKey)} (${entry.dayName}) به «${nextHol ? 'تعطیل' : 'عادی'}»`
      );
      continue;
    }

    const person = resolveAnyStaff(op.person, personnelList);
    if (!person) {
      warnings.push(`نام پرسنل «${op.person || ''}» برای تاریخ ${toPersianDigits(dateKey)} یافت نشد.`);
      continue;
    }

    if (op.kind === 'assign') {
      const st = op.shiftType || 'Night';
      if (st === 'OnCall') {
        const prevName = entry.onCallPerson;
        entry.onCallPerson = person;
        markMonth(dateKey);
        appliedDescriptions.push(
          `تغییر سرپرست آنکال ${toPersianDigits(dateKey)} از ${prevName} به ${person}`
        );
      } else if (st === 'Day') {
        const prevName = entry.dayShiftPerson;
        entry.originalDayShiftPerson = entry.originalDayShiftPerson || prevName;
        entry.dayShiftPerson = person;
        if (entry.extraDayPersons) {
          entry.extraDayPersons = entry.extraDayPersons.filter((x) => x !== person);
        }
        markMonth(dateKey);
        appliedDescriptions.push(
          `تغییر شیفت روز ${toPersianDigits(dateKey)} (${entry.dayName}) از ${prevName} به ${person}`
        );
      } else {
        const prevName = entry.nightShiftPerson;
        entry.originalNightShiftPerson = entry.originalNightShiftPerson || prevName;
        entry.nightShiftPerson = person;
        if (entry.extraNightPersons) {
          entry.extraNightPersons = entry.extraNightPersons.filter((x) => x !== person);
        }
        markMonth(dateKey);
        appliedDescriptions.push(
          `تغییر شیفت شب ${toPersianDigits(dateKey)} (${entry.dayName}) از ${prevName} به ${person}`
        );
      }
      continue;
    }

    if (op.kind === 'add_extra') {
      const isDay = op.shiftType === 'Day';
      if (isDay) {
        if (entry.dayShiftPerson === person) {
          warnings.push(`${person} در تاریخ ${toPersianDigits(dateKey)} شیفت اصلی روز است.`);
          continue;
        }
        const cur = entry.extraDayPersons || [];
        if (!cur.includes(person)) {
          entry.extraDayPersons = [...cur, person];
        }
        markMonth(dateKey);
        appliedDescriptions.push(`افزودن ${person} به کمکی شیفت روز ${toPersianDigits(dateKey)}`);
      } else {
        if (entry.nightShiftPerson === person) {
          warnings.push(`${person} در تاریخ ${toPersianDigits(dateKey)} شیفت اصلی شب است.`);
          continue;
        }
        const cur = entry.extraNightPersons || [];
        if (!cur.includes(person)) {
          entry.extraNightPersons = [...cur, person];
        }
        markMonth(dateKey);
        appliedDescriptions.push(`افزودن ${person} به کمکی شیفت شب ${toPersianDigits(dateKey)}`);
      }
      continue;
    }

    if (op.kind === 'remove_extra') {
      const isDay = op.shiftType === 'Day';
      if (isDay) {
        entry.extraDayPersons = (entry.extraDayPersons || []).filter((x) => x !== person);
        markMonth(dateKey);
        appliedDescriptions.push(`حذف ${person} از کمکی شیفت روز ${toPersianDigits(dateKey)}`);
      } else {
        entry.extraNightPersons = (entry.extraNightPersons || []).filter((x) => x !== person);
        markMonth(dateKey);
        appliedDescriptions.push(`حذف ${person} از کمکی شیفت شب ${toPersianDigits(dateKey)}`);
      }
    }
  }

  // Determine primary affected month for Before/After metrics
  let primaryMonthPrefix = `${activeYear}/${String(activeMonthCode).padStart(2, '0')}`;
  if (touchedMonthPrefixes.size > 0) {
    let bestCount = -1;
    for (const [pref, count] of touchedMonthPrefixes.entries()) {
      if (count > bestCount) {
        bestCount = count;
        primaryMonthPrefix = pref;
      }
    }
  }

  const [yStr, mStr] = primaryMonthPrefix.split('/');
  const targetYear = parseInt(yStr, 10) || activeYear;
  const targetMonthCode = (mStr || activeMonthCode).padStart(2, '0');
  const affectedMonthLabel = getMonthLabelFa(targetYear, targetMonthCode);

  const beforeMonthEntries = fullSchedule.filter((e) =>
    normalizeJalaliDateKey(e.date).startsWith(`${primaryMonthPrefix}/`)
  );
  const afterMonthEntries = cloned.filter((e) =>
    normalizeJalaliDateKey(e.date).startsWith(`${primaryMonthPrefix}/`)
  );

  const conflictsBeforeScan = scanScheduleConflicts(fullSchedule, beforeMonthEntries, {
    personnelList,
    dailyProcesses,
  });
  const conflictsAfterScan = scanScheduleConflicts(cloned, afterMonthEntries, {
    personnelList,
    dailyProcesses,
  });
  const newConflictsIntroduced = detectNewConflictsFromChange(fullSchedule, cloned);

  const activeShiftWorkers = personnelList
    .filter((p) => p.isActive && p.roles.includes('Shift'))
    .map((p) => p.name);
  const fairnessBefore = computeFairnessReport({
    entries: beforeMonthEntries,
    shiftWorkers: activeShiftWorkers,
    personnelList,
    metricMode: 'weighted',
    timeframeLabel: affectedMonthLabel,
  });
  const fairnessAfter = computeFairnessReport({
    entries: afterMonthEntries,
    shiftWorkers: activeShiftWorkers,
    personnelList,
    metricMode: 'weighted',
    timeframeLabel: affectedMonthLabel,
  });

  return {
    action,
    nextSchedule: cloned,
    appliedCount: appliedDescriptions.length,
    appliedDescriptions,
    warnings,
    affectedMonthLabel,
    targetYear,
    targetMonthCode,
    conflictsBeforeCount: conflictsBeforeScan.conflicts.length,
    conflictsAfterCount: conflictsAfterScan.conflicts.length,
    criticalBeforeCount: conflictsBeforeScan.conflicts.filter((c) => c.severity === 'critical').length,
    criticalAfterCount: conflictsAfterScan.conflicts.filter((c) => c.severity === 'critical').length,
    fairnessScoreBefore: fairnessBefore?.fairnessScore ?? 100,
    fairnessScoreAfter: fairnessAfter?.fairnessScore ?? 100,
    gapBefore: fairnessBefore?.rangeGap ?? 0,
    gapAfter: fairnessAfter?.rangeGap ?? 0,
    newConflictsIntroduced,
    remainingConflicts: conflictsAfterScan.conflicts,
  };
}

export function formatScoreDeltaFa(before: number, after: number, unit: string = ''): string {
  const diff = Math.round((after - before) * 10) / 10;
  if (diff === 0) return 'بدون تغییر';
  const prefix = diff > 0 ? '+' : '−';
  return `${prefix}${formatDecimalPersian(Math.abs(diff))}${unit ? ` ${unit}` : ''}`;
}

/**
 * Simulates deleting an entire month (or multiple months / specific dates) from the schedule.
 */
export function simulateDeleteScheduleAction(
  action: GeminiDeleteScheduleAction,
  fullSchedule: ShiftEntry[],
  activeYear: number,
  activeMonthCode: string
): SimulatedDeleteScheduleResult {
  const warnings: string[] = [];
  const monthPrefixes = new Set<string>();
  const affectedMonthLabels: string[] = [];

  const addMonthTarget = (rawYear: unknown, rawMonth: unknown) => {
    const mCode = normalizeTargetMonthCode(rawMonth, '');
    if (!mCode) return;
    // If year not specified explicitly, check which year actually holds this month in schedule
    let resolvedYear = normalizeTargetYear(rawYear, 0);
    if (!resolvedYear) {
      const matchingYears = Array.from(
        new Set(
          fullSchedule
            .map((e) => normalizeJalaliDateKey(e.date))
            .filter((d) => d.split('/')[1] === mCode)
            .map((d) => parseInt(d.split('/')[0], 10))
            .filter((y) => Number.isFinite(y))
        )
      ).sort((a, b) => b - a);
      resolvedYear = matchingYears[0] || activeYear;
    }
    const prefix = `${resolvedYear}/${mCode}`;
    if (!monthPrefixes.has(prefix)) {
      monthPrefixes.add(prefix);
      affectedMonthLabels.push(getMonthLabelFa(resolvedYear, mCode));
    }
  };

  if (Array.isArray(action.targetMonths)) {
    for (const tm of action.targetMonths) {
      if (!tm || typeof tm !== 'object') continue;
      addMonthTarget(tm.year, tm.monthCode ?? tm.monthName);
    }
  }
  if (action.targetMonthCode || action.targetMonthName) {
    addMonthTarget(action.targetYear, action.targetMonthCode ?? action.targetMonthName);
  }

  const exactDates = new Set<string>();
  if (Array.isArray(action.targetDates)) {
    for (const rawD of action.targetDates) {
      const resolved = resolveScheduleDateInput(rawD, activeYear, activeMonthCode);
      if (resolved) {
        exactDates.add(normalizeJalaliDateKey(resolved));
      } else {
        warnings.push(`تاریخ «${String(rawD || '')}» قابل شناسایی نبود.`);
      }
    }
  }

  const removedEntries: ShiftEntry[] = [];
  const remainingSchedule: ShiftEntry[] = [];

  for (const entry of fullSchedule) {
    const key = normalizeJalaliDateKey(entry.date);
    const ym = key.slice(0, 7);
    if (monthPrefixes.has(ym) || exactDates.has(key)) {
      removedEntries.push(entry);
    } else {
      remainingSchedule.push(entry);
    }
  }

  if (monthPrefixes.size === 0 && exactDates.size === 0) {
    warnings.push('هیچ ماه یا تاریخ معتبری برای حذف مشخص نشده است.');
  } else if (removedEntries.length === 0) {
    warnings.push('در محدوده انتخاب‌شده هیچ شیفتی در جدول فعلی وجود ندارد.');
  }

  const removedDateSamples = removedEntries.slice(0, 6).map((e) => `${toPersianDigits(e.date)} (${e.dayName})`);

  return {
    action,
    remainingSchedule,
    removedEntries,
    removedCount: removedEntries.length,
    affectedMonthLabels:
      affectedMonthLabels.length > 0
        ? affectedMonthLabels
        : Array.from(exactDates).map((d) => toPersianDigits(d)),
    removedDateSamples,
    warnings,
  };
}

const VALID_PROCESS_CATEGORIES = new Set<ProcessCategory>([
  'CellCulture',
  'VesselPrep',
  'VirusInoculation',
  'Inactivation',
  'Downstream',
  'Monitoring',
  'MediaPrep',
  'Other',
]);

/**
 * Simulates CRUD operations on daily bioprocess tasks (`DailyProcessMap`).
 */
export function simulateManageProcessesAction(
  action: GeminiManageProcessesAction,
  dailyProcesses: DailyProcessMap,
  personnelList: Personnel[],
  activeYear: number,
  activeMonthCode: string
): SimulatedManageProcessesResult {
  const cloned: DailyProcessMap = {};
  for (const [k, list] of Object.entries(dailyProcesses || {})) {
    if (Array.isArray(list)) {
      cloned[k] = list.map((item) => ({
        ...item,
        assignedStaff: item.assignedStaff ? [...item.assignedStaff] : undefined,
      }));
    }
  }

  const appliedDescriptions: string[] = [];
  const warnings: string[] = [];
  const ops = Array.isArray(action.operations) ? action.operations : [];

  for (const op of ops) {
    if (!op || typeof op !== 'object') continue;
    const dateKey = resolveScheduleDateInput(op.date, activeYear, activeMonthCode);
    if (!dateKey) {
      warnings.push('یک عملیات پروسه بدون تاریخ معتبر نادیده گرفته شد.');
      continue;
    }

    if (op.kind === 'clear_date') {
      const existingCount = (cloned[dateKey] || []).length;
      if (existingCount === 0) {
        warnings.push(`در تاریخ ${toPersianDigits(dateKey)} پروسه‌ای ثبت نشده است.`);
        continue;
      }
      delete cloned[dateKey];
      appliedDescriptions.push(
        `حذف تمام ${toPersianDigits(String(existingCount))} پروسه تاریخ ${toPersianDigits(dateKey)}`
      );
      continue;
    }

    if (op.kind === 'add') {
      const title = String(op.title || '').trim();
      if (!title) {
        warnings.push(`عنوان پروسه جدید در تاریخ ${toPersianDigits(dateKey)} خالی است.`);
        continue;
      }
      const cat: ProcessCategory = VALID_PROCESS_CATEGORIES.has(op.category as ProcessCategory)
        ? (op.category as ProcessCategory)
        : 'Other';
      const staff = Array.isArray(op.assignedStaff)
        ? op.assignedStaff
            .map((s) => resolveAnyStaff(s, personnelList) || String(s || '').trim())
            .filter(Boolean)
        : undefined;
      const newTask: DailyProcessTask = {
        id: `proc-ai-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        title,
        category: cat,
        ...(op.vessel ? { vessel: String(op.vessel).trim() } : {}),
        ...(op.strain ? { strain: String(op.strain).trim() } : {}),
        ...(op.medium ? { medium: String(op.medium).trim() } : {}),
        ...(op.phase ? { phase: String(op.phase).trim() } : {}),
        ...(op.details ? { details: String(op.details).trim() } : {}),
        ...(staff && staff.length > 0 ? { assignedStaff: staff } : {}),
        status: op.status === 'in_progress' || op.status === 'completed' ? op.status : 'planned',
      };
      cloned[dateKey] = [...(cloned[dateKey] || []), newTask];
      appliedDescriptions.push(`افزودن پروسه «${title}» در تاریخ ${toPersianDigits(dateKey)}`);
      continue;
    }

    const list = cloned[dateKey] || [];
    if (list.length === 0) {
      warnings.push(`در تاریخ ${toPersianDigits(dateKey)} پروسه‌ای یافت نشد.`);
      continue;
    }

    const matchIdx = list.findIndex((t) => {
      if (op.taskId && t.id === op.taskId) return true;
      if (op.titleMatch && t.title.includes(op.titleMatch.trim())) return true;
      return !op.taskId && !op.titleMatch && list.length === 1;
    });

    if (matchIdx === -1) {
      warnings.push(
        `پروسه «${op.titleMatch || op.taskId || ''}» در تاریخ ${toPersianDigits(dateKey)} پیدا نشد.`
      );
      continue;
    }

    const targetTask = list[matchIdx];

    if (op.kind === 'delete') {
      const nextList = list.filter((_, i) => i !== matchIdx);
      if (nextList.length === 0) {
        delete cloned[dateKey];
      } else {
        cloned[dateKey] = nextList;
      }
      appliedDescriptions.push(
        `حذف پروسه «${targetTask.title}» از تاریخ ${toPersianDigits(dateKey)}`
      );
      continue;
    }

    if (op.kind === 'update') {
      const updatedTask: DailyProcessTask = {
        ...targetTask,
        ...(op.title ? { title: String(op.title).trim() } : {}),
        ...(op.category && VALID_PROCESS_CATEGORIES.has(op.category) ? { category: op.category } : {}),
        ...(op.vessel !== undefined ? { vessel: String(op.vessel).trim() } : {}),
        ...(op.strain !== undefined ? { strain: String(op.strain).trim() } : {}),
        ...(op.medium !== undefined ? { medium: String(op.medium).trim() } : {}),
        ...(op.phase !== undefined ? { phase: String(op.phase).trim() } : {}),
        ...(op.details !== undefined ? { details: String(op.details).trim() } : {}),
        ...(op.status ? { status: op.status } : {}),
        ...(Array.isArray(op.assignedStaff)
          ? {
              assignedStaff: op.assignedStaff
                .map((s) => resolveAnyStaff(s, personnelList) || String(s || '').trim())
                .filter(Boolean),
            }
          : {}),
      };
      cloned[dateKey] = list.map((t, i) => (i === matchIdx ? updatedTask : t));
      appliedDescriptions.push(
        `به‌روزرسانی پروسه «${updatedTask.title}» در تاریخ ${toPersianDigits(dateKey)}`
      );
    }
  }

  return {
    action,
    nextDailyProcesses: cloned,
    appliedCount: appliedDescriptions.length,
    appliedDescriptions,
    warnings,
  };
}

/**
 * Simulates workspace management actions (personnel CRUD, swap request review, month lock/unlock, published range).
 */
export function simulateManageWorkspaceAction(
  action: GeminiManageWorkspaceAction,
  params: {
    schedule: ShiftEntry[];
    personnelList: Personnel[];
    swapRequests: ShiftSwapRequest[];
    unlockedMonths: string[];
    publishedRange: PublishedRange | null;
    activeYear: number;
    activeMonthCode: string;
  }
): SimulatedManageWorkspaceResult {
  let nextSchedule: ShiftEntry[] = params.schedule.map((e) => ({
    ...e,
    extraDayPersons: e.extraDayPersons ? [...e.extraDayPersons] : undefined,
    extraNightPersons: e.extraNightPersons ? [...e.extraNightPersons] : undefined,
  }));
  let nextPersonnelList: Personnel[] = params.personnelList.map((p) => ({
    ...p,
    roles: [...p.roles],
  }));
  let nextSwapRequests: ShiftSwapRequest[] = params.swapRequests.map((s) => ({ ...s }));
  let nextUnlockedMonths = [...params.unlockedMonths];
  let nextPublishedRange: PublishedRange | null = params.publishedRange
    ? {
        ...params.publishedRange,
        from: { ...params.publishedRange.from },
        to: { ...params.publishedRange.to },
      }
    : null;

  let changedSchedule = false;
  let changedPersonnel = false;
  let changedSwaps = false;
  let changedUnlockedMonths = false;
  let changedPublishedRange = false;

  const appliedDescriptions: string[] = [];
  const warnings: string[] = [];
  const ops = Array.isArray(action.operations) ? action.operations : [];

  for (const op of ops) {
    if (!op || typeof op !== 'object') continue;

    if (op.kind === 'add_personnel') {
      const cleanName = String(op.name || '').trim();
      if (!cleanName) {
        warnings.push('نام کارشناس جدید خالی است.');
        continue;
      }
      if (nextPersonnelList.some((p) => p.name.trim() === cleanName)) {
        warnings.push(`کارشناس «${cleanName}» قبلاً در لیست ثبت شده است.`);
        continue;
      }
      const roles: Role[] =
        Array.isArray(op.roles) && op.roles.length > 0
          ? op.roles.filter((r): r is Role => r === 'Shift' || r === 'Supervisor')
          : ['Shift'];
      const finalRoles: Role[] = roles.length > 0 ? roles : ['Shift'];
      const color = getNextPersonnelColor(nextPersonnelList);
      nextPersonnelList.push({
        name: cleanName,
        roles: finalRoles,
        isActive: op.isActive !== undefined ? Boolean(op.isActive) : true,
        color,
      });
      changedPersonnel = true;
      appliedDescriptions.push(`افزودن «${cleanName}» به لیست پرسنل`);
      continue;
    }

    if (op.kind === 'toggle_personnel_active') {
      const resolved = resolveAnyStaff(op.name, nextPersonnelList);
      if (!resolved) {
        warnings.push(`کارشناس «${op.name || ''}» پیدا نشد.`);
        continue;
      }
      const target = nextPersonnelList.find((p) => p.name === resolved)!;
      const nextActive = typeof op.isActive === 'boolean' ? op.isActive : !target.isActive;
      target.isActive = nextActive;
      changedPersonnel = true;
      appliedDescriptions.push(
        `${nextActive ? 'فعال‌سازی' : 'غیرفعال‌سازی'} وضعیت «${resolved}»`
      );
      continue;
    }

    if (op.kind === 'set_personnel_roles') {
      const resolved = resolveAnyStaff(op.name, nextPersonnelList);
      if (!resolved) {
        warnings.push(`کارشناس «${op.name || ''}» پیدا نشد.`);
        continue;
      }
      const validRoles = (op.roles || []).filter(
        (r): r is Role => r === 'Shift' || r === 'Supervisor'
      );
      if (validRoles.length === 0) {
        warnings.push(`نقش معتبری برای «${resolved}» ارسال نشده است.`);
        continue;
      }
      const target = nextPersonnelList.find((p) => p.name === resolved)!;
      target.roles = Array.from(new Set(validRoles));
      changedPersonnel = true;
      appliedDescriptions.push(`تغییر نقش «${resolved}»`);
      continue;
    }

    if (op.kind === 'remove_personnel') {
      const resolved = resolveAnyStaff(op.name, nextPersonnelList);
      if (!resolved) {
        warnings.push(`کارشناس «${op.name || ''}» پیدا نشد.`);
        continue;
      }
      nextPersonnelList = nextPersonnelList.filter((p) => p.name !== resolved);
      changedPersonnel = true;
      const remainingSups = nextPersonnelList
        .filter((p) => p.isActive && p.roles.includes('Supervisor'))
        .map((p) => p.name);
      const remainingShift = nextPersonnelList
        .filter((p) => p.isActive && p.roles.includes('Shift'))
        .map((p) => p.name);
      nextSchedule = nextSchedule.map((entry) => {
        const item = { ...entry };
        if (item.onCallPerson === resolved) {
          item.onCallPerson = remainingSups[0] || 'نامشخص';
          changedSchedule = true;
        }
        if (item.dayShiftPerson === resolved) {
          item.dayShiftPerson = remainingShift[0] || 'نامشخص';
          changedSchedule = true;
        }
        if (item.nightShiftPerson === resolved) {
          item.nightShiftPerson = remainingShift[0] || 'نامشخص';
          changedSchedule = true;
        }
        if (item.extraDayPersons?.includes(resolved)) {
          item.extraDayPersons = item.extraDayPersons.filter((p) => p !== resolved);
          changedSchedule = true;
        }
        if (item.extraNightPersons?.includes(resolved)) {
          item.extraNightPersons = item.extraNightPersons.filter((p) => p !== resolved);
          changedSchedule = true;
        }
        return item;
      });
      appliedDescriptions.push(`حذف «${resolved}» از لیست پرسنل`);
      continue;
    }

    if (op.kind === 'approve_swap' || op.kind === 'reject_swap') {
      const reqIdx = nextSwapRequests.findIndex((r) => {
        if (op.requestId && r.id === op.requestId) return true;
        if (op.requesterName && r.status === 'pending' && r.requesterName.includes(op.requesterName)) {
          if (op.sourceDate) {
            const k = resolveScheduleDateInput(op.sourceDate, params.activeYear, params.activeMonthCode);
            return k ? normalizeJalaliDateKey(r.sourceDate) === k : true;
          }
          return true;
        }
        return false;
      });
      if (reqIdx === -1) {
        warnings.push('درخواست جابه‌جایی مورد نظر یافت نشد.');
        continue;
      }
      const req = nextSwapRequests[reqIdx];
      if (op.kind === 'approve_swap') {
        const res = applySwapRequestToSchedule(nextSchedule, req);
        if (!res.applied) {
          warnings.push(res.error || 'اجرای جابه‌جایی در جدول ناموفق بود.');
          continue;
        }
        nextSchedule = res.nextSchedule;
        nextSwapRequests[reqIdx] = {
          ...req,
          status: 'approved',
          reviewedAt: new Date().toISOString(),
          reviewedBy: 'مدیر (با دستیار هوشمند)',
        };
        changedSchedule = true;
        changedSwaps = true;
        appliedDescriptions.push(
          `تأیید و اعمال جابه‌جایی ${req.requesterName} (${toPersianDigits(req.sourceDate)})`
        );
      } else {
        nextSwapRequests[reqIdx] = {
          ...req,
          status: 'rejected',
          reviewedAt: new Date().toISOString(),
          reviewedBy: 'مدیر (با دستیار هوشمند)',
          ...(op.note ? { reviewNote: op.note } : {}),
        };
        changedSwaps = true;
        appliedDescriptions.push(
          `رد درخواست جابه‌جایی ${req.requesterName} (${toPersianDigits(req.sourceDate)})`
        );
      }
      continue;
    }

    if (op.kind === 'unlock_month' || op.kind === 'lock_month') {
      const y = normalizeTargetYear(op.year, params.activeYear);
      const m = normalizeTargetMonthCode(op.monthCode ?? op.monthName, params.activeMonthCode);
      const key = `${y}-${m}`;
      const label = getMonthLabelFa(y, m);
      if (op.kind === 'unlock_month') {
        if (!nextUnlockedMonths.includes(key)) {
          nextUnlockedMonths.push(key);
          changedUnlockedMonths = true;
        }
        appliedDescriptions.push(`باز کردن قفل ویرایش ${label}`);
      } else {
        if (nextUnlockedMonths.includes(key)) {
          nextUnlockedMonths = nextUnlockedMonths.filter((x) => x !== key);
          changedUnlockedMonths = true;
        }
        appliedDescriptions.push(`قفل کردن برنامه ${label}`);
      }
      continue;
    }

    if (op.kind === 'set_published_range') {
      const fromKey = resolveScheduleDateInput(op.fromDate, params.activeYear, params.activeMonthCode);
      const toKey = resolveScheduleDateInput(op.toDate, params.activeYear, params.activeMonthCode);
      if (!fromKey || !toKey) {
        warnings.push('بازه تاریخ انتشار معتبر نیست.');
        continue;
      }
      const [fy, fm, fd] = fromKey.split('/');
      const [ty, tm, td] = toKey.split('/');
      nextPublishedRange = {
        isActive: true,
        from: { year: fy, month: fm, day: fd },
        to: { year: ty, month: tm, day: td },
      };
      changedPublishedRange = true;
      appliedDescriptions.push(
        `تنظیم بازه انتشار از ${toPersianDigits(fromKey)} تا ${toPersianDigits(toKey)}`
      );
      continue;
    }

    if (op.kind === 'clear_published_range') {
      nextPublishedRange = null;
      changedPublishedRange = true;
      appliedDescriptions.push('غیرفعال‌سازی محدودیت بازه انتشار عمومی');
    }
  }

  return {
    action,
    nextSchedule,
    nextPersonnelList,
    nextSwapRequests,
    nextUnlockedMonths,
    nextPublishedRange,
    changedSchedule,
    changedPersonnel,
    changedSwaps,
    changedUnlockedMonths,
    changedPublishedRange,
    appliedCount: appliedDescriptions.length,
    appliedDescriptions,
    warnings,
  };
}
