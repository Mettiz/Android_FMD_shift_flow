import { Personnel, ShiftEntry } from '../types';
import { computeFairnessReport, formatDecimalPersian } from './fairnessAnalytics';
import { getNextJalaliDate, toEnglishDigits, toPersianDigits } from './persianDate';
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
  detectNewConflictsFromChange,
  ShiftConflictIssue,
} from './shiftConflictGuard';

export interface GeminiConstraintSpec {
  personName: string;
  type: ConstraintType;
  weekdays?: string[];
  daysOfMonth?: number[];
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

export type ParsedShiftFlowAction = GeminiGenerateMonthAction | GeminiApplyChangesAction;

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
        (parsed.type === 'generate_month_schedule' || parsed.type === 'apply_shift_changes')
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
  fallbackMonthCode: string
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

      if (rawType === 'unavailable_dates' && daysOfMonth.length === 0) {
        warnings.push(`برای مرخصی/عدم حضور «${resolvedName}» شماره روزهای ماه مشخص نشده است.`);
        return;
      }

      const baseRule = {
        personName: resolvedName,
        type: rawType,
        ...(weekdays.length > 0 ? { weekdays } : {}),
        ...(daysOfMonth.length > 0 ? { daysOfMonth } : {}),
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
  const conflictScan = scanScheduleConflicts(mergedPreviewSchedule, evaluation.schedule);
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
  activeMonthCode: string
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

  const conflictsBeforeScan = scanScheduleConflicts(fullSchedule, beforeMonthEntries);
  const conflictsAfterScan = scanScheduleConflicts(cloned, afterMonthEntries);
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
