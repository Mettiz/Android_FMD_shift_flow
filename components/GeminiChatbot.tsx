import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  Bot,
  CalendarPlus,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Database,
  Eye,
  FlaskConical,
  Maximize2,
  Minimize2,
  Pencil,
  RefreshCw,
  RotateCcw,
  Send,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  Undo2,
  User,
  Wand2,
  X,
} from 'lucide-react';
import {
  DailyProcessMap,
  Personnel,
  PublishedRange,
  ShiftEntry,
  ShiftSwapRequest,
} from '../types';
import {
  DEFAULT_VERCEL_SYNC_URL,
  getCustomServerUrl,
  isStandaloneAndroidRuntime,
} from '../utils/firebase';
import { formatDecimalPersian } from '../utils/fairnessAnalytics';
import { buildLiveScheduleContext } from '../utils/geminiLiveContext';
import {
  formatScoreDeltaFa,
  GeminiApplyChangesAction,
  GeminiDeleteScheduleAction,
  GeminiGenerateMonthAction,
  GeminiManageProcessesAction,
  GeminiManageWorkspaceAction,
  parseShiftFlowActions,
  simulateApplyShiftChangesAction,
  simulateDeleteScheduleAction,
  simulateGenerateMonthAction,
  simulateManageProcessesAction,
  simulateManageWorkspaceAction,
} from '../utils/geminiScheduleActions';
import { toPersianDigits } from '../utils/persianDate';

function isStaticOnlyChatOrigin(): boolean {
  if (typeof window === 'undefined') return false;
  if (isStandaloneAndroidRuntime()) return true;
  const host = (window.location.hostname || '').toLowerCase();
  const proto = (window.location.protocol || '').toLowerCase();
  return (
    proto === 'file:' ||
    proto === 'capacitor:' ||
    host.endsWith('.github.io') ||
    host === 'github.io'
  );
}

const CLOUDFLARE_PAGES_CHAT_BASE = 'https://android-fmd-shift-flow.pages.dev';

function getRemoteChatBases(): string[] {
  const list: string[] = [CLOUDFLARE_PAGES_CHAT_BASE];
  const custom = getCustomServerUrl();
  if (custom) {
    const cleanCustom = custom.replace(/\/+$/, '');
    if (cleanCustom && !list.includes(cleanCustom)) list.push(cleanCustom);
  }
  const def = DEFAULT_VERCEL_SYNC_URL.replace(/\/+$/, '');
  if (def && !list.includes(def)) list.push(def);
  return list;
}

async function probeRemoteChatBase(
  base: string,
  signal: AbortSignal
): Promise<{ supported: boolean; hasApiKey: boolean }> {
  try {
    const res = await fetch(`${base}/api/chat/health?_t=${Date.now()}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal,
    });
    if (!res.ok) return { supported: false, hasApiKey: false };
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('application/json')) return { supported: false, hasApiKey: false };
    const json = await res.json();
    return {
      supported: json?.chatEnabled === true,
      hasApiKey: json?.hasApiKey === true,
    };
  } catch {
    return { supported: false, hasApiKey: false };
  }
}

export type GeminiModelMode =
  | 'auto'
  | 'hydrogen-high'
  | 'gemini-4-hydrogen'
  | 'gemini-3.1-flash-lite';

export type GeminiPersonaRoleId =
  | 'operations_chief'
  | 'shift_analyst'
  | 'bioprocess_advisor';

interface ChatMessage {
  id: string;
  role: 'user' | 'model';
  content: string;
  timestamp: string;
  requestedModelMode?: GeminiModelMode;
  modelUsed?: string;
  tierLabel?: string;
  fallbackWarning?: string;
  isStreaming?: boolean;
  error?: string;
}

export interface ExternalChatPromptRequest {
  id: number;
  prompt: string;
  roleId?: GeminiPersonaRoleId;
  modelMode?: GeminiModelMode;
}

export interface GeminiChatbotProps {
  schedule: ShiftEntry[];
  personnelList: Personnel[];
  currentYear: number;
  currentMonthCode: string;
  currentMonthName: string;
  dailyProcesses?: DailyProcessMap;
  swapRequests?: ShiftSwapRequest[];
  unlockedMonths?: string[];
  publishedRange?: PublishedRange | null;
  openChatSignal?: number;
  externalPromptRequest?: ExternalChatPromptRequest | null;
  onApplyGeneratedMonth?: (
    targetYear: number,
    targetMonthCode: string,
    newMonthEntries: ShiftEntry[],
    mode?: 'apply' | 'preview'
  ) => void;
  onApplyScheduleMutation?: (
    nextSchedule: ShiftEntry[],
    summaryTitle: string,
    targetFocus?: { year: number; monthCode: string }
  ) => void;
  onApplyProcessesMutation?: (
    nextProcesses: DailyProcessMap,
    summaryTitle: string
  ) => void;
  onApplyWorkspaceMutation?: (payload: {
    nextSchedule?: ShiftEntry[];
    nextPersonnelList?: Personnel[];
    nextSwapRequests?: ShiftSwapRequest[];
    nextUnlockedMonths?: string[];
    nextPublishedRange?: PublishedRange | null;
    summaryTitle: string;
  }) => void;
  onClose?: () => void;
}

const STORAGE_KEY_STATE = 'shiftflow_gemini_chatbot_v2';

const MODEL_OPTIONS: Array<{
  id: GeminiModelMode;
  label: string;
  shortLabel: string;
  description: string;
}> = [
  {
    id: 'auto',
    label: 'خودکار (انتخاب هوشمند)',
    shortLabel: 'خودکار',
    description: 'تشخیص خودکار پیچیدگی بین Hydrogen و Flash-Lite',
  },
  {
    id: 'hydrogen-high',
    label: 'استدلال عمیق — Hydrogen High',
    shortLabel: 'Hydrogen High',
    description: 'تحلیل عمیق تداخل‌ها، عدالت شیفت و برنامه‌ریزی چندمتغیره',
  },
  {
    id: 'gemini-4-hydrogen',
    label: 'عمومی — Gemini 4 Hydrogen',
    shortLabel: 'Hydrogen',
    description: 'متعادل برای گفتگوی روزمره و گزارش‌های مدیریتی',
  },
  {
    id: 'gemini-3.1-flash-lite',
    label: 'سریع — Gemini 3.1 Flash-Lite',
    shortLabel: 'Flash-Lite',
    description: 'پاسخ فوق‌سریع برای استعلام‌های کوتاه و خلاصه‌ها',
  },
];

const PERSONA_OPTIONS: Array<{
  id: GeminiPersonaRoleId;
  label: string;
  summary: string;
  quickPrompts: string[];
}> = [
  {
    id: 'operations_chief',
    label: 'دستیار جامع مدیریت',
    summary: 'چیدمان تعاملی برنامه ماه جدید، اصلاح تداخل‌ها و تحلیل هم‌زمان شیفت و پروسه‌های تولید.',
    quickPrompts: [
      'برنامه ماه بعد را با حداکثر عدالت و بدون تداخل بچین تا پیش‌نمایش آن را بررسی و تایید کنم',
      'تمام تداخل‌ها و عدم تعادل‌های این ماه را بررسی کن و بسته اصلاح قابل اعمال برای تایید بده',
      'وضعیت کلی شیفت‌ها، شاخص عدالت و پروسه‌های این ماه را خلاصه و ارزیابی کن',
      'درخواست‌های جابه‌جایی در انتظار تأیید را از نظر تداخل و عدالت تحلیل کن',
    ],
  },
  {
    id: 'shift_analyst',
    label: 'تحلیل‌گر شیفت و عدالت',
    summary: 'تمرکز تخصصی بر ساعات وزنی (ضریب ۱.۵ شب)، رفع تداخل و بسته‌های پیشنهادی قابل اعمال.',
    quickPrompts: [
      'با جابه‌جایی‌های بدون تداخل، توازن ساعات وزنی این ماه را بهینه کن و تغییرات قابل اعمال بده',
      'برنامه ماه آینده را با توجه به روزهای مرزی ماه قبل و عدالت شیفت‌ها بچین',
      'جدول مقایسه ساعات کاری و امتیاز وزنی کارشناسان این ماه را مرتب کن و نفر پرفشار را مشخص کن',
      'شیفت‌های روزهای تعطیل این ماه بین کارشناسان چطور تقسیم شده است؟',
    ],
  },
  {
    id: 'bioprocess_advisor',
    label: 'مشاور پروسه‌های تولید (FMD)',
    summary: 'تمرکز بر کشت سلول BHK-21، مخازن CIP/SIP، تلقیح سویه‌ها و تطبیق با نیروی شیفت.',
    quickPrompts: [
      'فهرست پروسه‌های فعال و پیش‌روی این ماه و گلوگاه‌های احتمالی را گزارش کن',
      'تطابق روزهای دارای پروسه‌های حساس تولید با کارشناسان شیفت روز و شب را بررسی کن',
      'نکات کلیدی کنترل ریسک در روزهای تلقیح ویروس و این‌اکتیویشن این ماه چیست؟',
      'چک‌لیست پایش مخازن CIP/SIP و آماده‌سازی محیط کشت برای شیفت‌های پیش‌رو بده',
    ],
  },
];

function formatTimeFa(iso: string): string {
  try {
    const d = new Date(iso);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return toPersianDigits(`${hh}:${mm}`);
  } catch {
    return '';
  }
}

function isolateLatinSegments(segment: string, keyPrefix: string): React.ReactNode[] {
  const parts = segment.split(/([A-Za-z0-9_./:-]+(?:\s+[A-Za-z0-9_./:-]+)*)/g);
  return parts.map((part, i) => {
    if (!part) return null;
    if (/^[A-Za-z0-9_./:-]/.test(part) && /[A-Za-z]/.test(part)) {
      return (
        <bdi key={`${keyPrefix}-l-${i}`} dir="ltr" className="inline-block mx-0.5 font-sans">
          {part}
        </bdi>
      );
    }
    return part;
  });
}

/**
 * Renders inline markdown (**bold**, `code`) safely as React nodes without innerHTML,
 * while isolating Latin words with <bdi dir="ltr"> so Persian RTL sentences never scramble.
 */
function renderInlineText(text: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRegex = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(...isolateLatinSegments(text.slice(lastIndex, match.index), `${keyPrefix}-t-${idx}`));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(
        <strong key={`${keyPrefix}-b-${idx++}`} className="font-extrabold text-slate-900">
          {isolateLatinSegments(token.slice(2, -2), `${keyPrefix}-bs-${idx}`)}
        </strong>
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <bdi key={`${keyPrefix}-c-${idx++}`} dir="ltr" className="inline-block mx-0.5">
          <code className="px-1.5 py-0.5 rounded bg-slate-200/80 text-slate-900 font-mono text-[11px]">
            {token.slice(1, -1)}
          </code>
        </bdi>
      );
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(...isolateLatinSegments(text.slice(lastIndex), `${keyPrefix}-end`));
  }

  return nodes;
}

/**
 * Safe lightweight Markdown renderer supporting headings, tables, lists, and fenced code blocks.
 */
const MarkdownMessageBody: React.FC<{ content: string }> = ({ content }) => {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const elements: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    if (line.trim().startsWith('```')) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      elements.push(
        <pre
          key={`code-${i}`}
          dir="ltr"
          className="my-2 p-2.5 rounded-lg bg-slate-900 text-slate-100 text-[11px] font-mono overflow-x-auto leading-relaxed"
        >
          <code>{codeLines.join('\n')}</code>
        </pre>
      );
      continue;
    }

    // Markdown table
    if (
      line.trim().startsWith('|') &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])
    ) {
      const parseRow = (rowLine: string) =>
        rowLine
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((cell) => cell.trim());

      const headers = parseRow(line);
      i += 2; // Skip header and divider
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        bodyRows.push(parseRow(lines[i]));
        i += 1;
      }

      elements.push(
        <div key={`tbl-${i}`} className="my-2.5 overflow-x-auto rounded-lg border border-slate-200 bg-white">
          <table className="w-full text-right text-[11.5px] border-collapse tabular-nums">
            <thead>
              <tr className="bg-slate-100 text-slate-800 border-b border-slate-200">
                {headers.map((h, hIdx) => (
                  <th key={hIdx} className="px-2.5 py-1.5 font-extrabold whitespace-nowrap">
                    {renderInlineText(h, `th-${i}-${hIdx}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {bodyRows.map((row, rIdx) => (
                <tr key={rIdx} className="hover:bg-slate-50/80">
                  {row.map((cell, cIdx) => (
                    <td key={cIdx} className="px-2.5 py-1.5 text-slate-700 align-top">
                      {renderInlineText(cell, `td-${i}-${rIdx}-${cIdx}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // Headings
    const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const cls =
        level === 1
          ? 'text-[14px] font-black text-slate-900 mt-3 mb-1.5'
          : level === 2
          ? 'text-[13.5px] font-extrabold text-slate-900 mt-2.5 mb-1'
          : 'text-[13px] font-bold text-slate-800 mt-2 mb-1';
      elements.push(
        <div key={`h-${i}`} className={cls}>
          {renderInlineText(headingMatch[2], `h-${i}`)}
        </div>
      );
      i += 1;
      continue;
    }

    // Unordered list
    if (/^\s*[-*•]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*•]\s+/, ''));
        i += 1;
      }
      elements.push(
        <ul key={`ul-${i}`} className="my-1.5 pr-4 space-y-1 list-disc marker:text-indigo-500">
          {items.map((item, idx) => (
            <li key={idx} className="leading-relaxed">
              {renderInlineText(item, `uli-${i}-${idx}`)}
            </li>
          ))}
        </ul>
      );
      continue;
    }

    // Ordered list (ASCII or Persian digits)
    if (/^\s*[\d۰-۹]+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[\d۰-۹]+[.)]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[\d۰-۹]+[.)]\s+/, ''));
        i += 1;
      }
      elements.push(
        <ol key={`ol-${i}`} className="my-1.5 pr-4 space-y-1 list-decimal marker:text-indigo-600 marker:font-bold">
          {items.map((item, idx) => (
            <li key={idx} className="leading-relaxed">
              {renderInlineText(item, `oli-${i}-${idx}`)}
            </li>
          ))}
        </ol>
      );
      continue;
    }

    // Horizontal rule
    if (/^\s*---+\s*$/.test(line)) {
      elements.push(<hr key={`hr-${i}`} className="my-2.5 border-slate-200" />);
      i += 1;
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Paragraph
    elements.push(
      <p key={`p-${i}`} className="my-1 leading-relaxed">
        {renderInlineText(line, `p-${i}`)}
      </p>
    );
    i += 1;
  }

  return <div className="space-y-0.5 text-[13px] text-slate-800 break-words">{elements}</div>;
};

interface AppliedActionRecord {
  status: 'applied' | 'previewed';
  previousSchedule?: ShiftEntry[];
  previousDailyProcesses?: DailyProcessMap;
  previousPersonnelList?: Personnel[];
  previousSwapRequests?: ShiftSwapRequest[];
  previousUnlockedMonths?: string[];
  previousPublishedRange?: PublishedRange | null;
  appliedAtLabel: string;
  description: string;
}

const GenerateMonthActionCard: React.FC<{
  action: GeminiGenerateMonthAction;
  actionKey: string;
  schedule: ShiftEntry[];
  personnelList: Personnel[];
  dailyProcesses?: DailyProcessMap;
  currentYear: number;
  currentMonthCode: string;
  appliedRecord?: AppliedActionRecord;
  canApply: boolean;
  onApproveAndApply: (
    actionKey: string,
    targetYear: number,
    targetMonthCode: string,
    entries: ShiftEntry[],
    mode: 'apply' | 'preview',
    label: string
  ) => void;
  onUndo: (actionKey: string) => void;
  onRefinePrompt: (prefill: string) => void;
}> = ({
  action,
  actionKey,
  schedule,
  personnelList,
  dailyProcesses,
  currentYear,
  currentMonthCode,
  appliedRecord,
  canApply,
  onApproveAndApply,
  onUndo,
  onRefinePrompt,
}) => {
  const [showWorkersTable, setShowWorkersTable] = useState(false);
  const [showDaysTable, setShowDaysTable] = useState(false);
  const [allowCriticalApply, setAllowCriticalApply] = useState(false);

  const sim = useMemo(
    () =>
      simulateGenerateMonthAction(
        action,
        schedule,
        personnelList,
        currentYear,
        currentMonthCode,
        dailyProcesses
      ),
    [action, schedule, personnelList, currentYear, currentMonthCode, dailyProcesses]
  );

  const monthTitle = `${sim.targetMonthName} ${toPersianDigits(String(sim.targetYear))}`;
  const isApplied = appliedRecord?.status === 'applied';
  const hasCriticalConflict = sim.criticalConflictsCount > 0;

  return (
    <div className="my-2.5 rounded-xl border border-indigo-200 bg-white shadow-xs overflow-hidden text-right">
      {/* Header */}
      <div className="px-3 py-2.5 bg-indigo-50/80 border-b border-indigo-100 flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded-lg bg-indigo-600 text-white flex items-center justify-center shrink-0">
            <CalendarPlus size={14} />
          </div>
          <div className="min-w-0">
            <div className="text-xs font-black text-indigo-950 truncate">
              {action.title || `برنامه پیشنهادی ${monthTitle}`}
            </div>
            <div className="text-[11px] font-semibold text-indigo-700/90 tabular-nums">
              {monthTitle} • {toPersianDigits(String(sim.evaluation.schedule.length))} روز •{' '}
              <span className={sim.isReplacingExistingMonth ? 'text-amber-700 font-bold' : 'text-emerald-700 font-bold'}>
                {sim.isReplacingExistingMonth ? 'جایگزینی ماه موجود' : 'ایجاد ماه جدید'}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Key Metrics */}
      <div className="grid grid-cols-3 divide-x divide-x-reverse divide-slate-100 border-b border-slate-100 bg-slate-50/50 text-center py-2 px-1 tabular-nums">
        <div>
          <div className="text-[10px] text-slate-500 font-semibold">شاخص عدالت</div>
          <div className="text-xs font-black text-emerald-700 mt-0.5">
            {toPersianDigits(String(sim.fairnessScore))}٪
          </div>
        </div>
        <div>
          <div className="text-[10px] text-slate-500 font-semibold">شکاف تیم</div>
          <div className="text-xs font-black text-slate-800 mt-0.5">
            {formatDecimalPersian(sim.rangeGap)} ساعت
          </div>
        </div>
        <div>
          <div className="text-[10px] text-slate-500 font-semibold">تداخل بحرانی</div>
          <div
            className={`text-xs font-black mt-0.5 ${
              sim.criticalConflictsCount > 0 ? 'text-rose-600' : 'text-emerald-700'
            }`}
          >
            {toPersianDigits(String(sim.criticalConflictsCount))} مورد
          </div>
        </div>
      </div>

      {/* Constraints & Overrides */}
      <div className="p-3 space-y-2 text-[11.5px]">
        {action.notes && (
          <p className="text-slate-600 leading-relaxed">{action.notes}</p>
        )}

        {sim.evaluation.constraintReports.length > 0 && (
          <div className="space-y-1">
            <div className="text-[10.5px] font-bold text-slate-500">
              ملاحظات و شروط اعمال‌شده:
            </div>
            <ul className="space-y-1">
              {sim.evaluation.constraintReports.map((rep) => (
                <li
                  key={rep.rule.id}
                  className="flex items-start gap-1.5 text-slate-700 leading-snug"
                >
                  {rep.satisfied ? (
                    <CheckCircle2 size={13} className="text-emerald-600 shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangle size={13} className="text-amber-600 shrink-0 mt-0.5" />
                  )}
                  <span>
                    <strong className="font-bold text-slate-800">{rep.rule.description}</strong>
                    <span className="text-slate-500"> — {rep.details}</span>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {sim.appliedOverrides.length > 0 && (
          <div className="space-y-1">
            <div className="text-[10.5px] font-bold text-slate-500">تغییرات خاص روزها:</div>
            <ul className="space-y-0.5 text-slate-700 list-disc pr-4">
              {sim.appliedOverrides.map((txt, idx) => (
                <li key={idx}>{txt}</li>
              ))}
            </ul>
          </div>
        )}

        {sim.warnings.length > 0 && (
          <div className="rounded-lg bg-amber-50 border border-amber-200 px-2.5 py-1.5 text-[11px] text-amber-900 space-y-0.5">
            {sim.warnings.map((w, idx) => (
              <div key={idx} className="flex items-start gap-1.5">
                <AlertTriangle size={12} className="shrink-0 mt-0.5 text-amber-600" />
                <span>{w}</span>
              </div>
            ))}
          </div>
        )}

        {sim.conflicts.length > 0 && (
          <div className="rounded-lg bg-rose-50 border border-rose-200 px-2.5 py-1.5 text-[11px] text-rose-900 space-y-0.5">
            <div className="font-bold">هشدارهای شناسایی‌شده در این پیش‌نویس:</div>
            {sim.conflicts.slice(0, 4).map((c, idx) => (
              <div key={idx}>• {c.message}</div>
            ))}
          </div>
        )}

        {/* Expandable Details Controls */}
        <div className="pt-1 flex flex-wrap items-center gap-3 text-[11px] font-bold text-indigo-700">
          <button
            type="button"
            onClick={() => setShowWorkersTable((p) => !p)}
            className="inline-flex items-center gap-1 hover:text-indigo-900 cursor-pointer"
          >
            {showWorkersTable ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            <span>آمار کارشناسان ({toPersianDigits(String(sim.evaluation.personSummaries.length))})</span>
          </button>
          <button
            type="button"
            onClick={() => setShowDaysTable((p) => !p)}
            className="inline-flex items-center gap-1 hover:text-indigo-900 cursor-pointer"
          >
            {showDaysTable ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            <span>مشاهده جدول کامل ({toPersianDigits(String(sim.evaluation.schedule.length))} روز)</span>
          </button>
        </div>

        {showWorkersTable && (
          <div className="overflow-x-auto rounded-lg border border-slate-200">
            <table className="w-full text-right text-[11px] border-collapse tabular-nums">
              <thead>
                <tr className="bg-slate-100 text-slate-700 border-b border-slate-200">
                  <th className="px-2 py-1 font-bold">کارشناس</th>
                  <th className="px-2 py-1 font-bold">روز</th>
                  <th className="px-2 py-1 font-bold">شب</th>
                  <th className="px-2 py-1 font-bold">کمکی</th>
                  <th className="px-2 py-1 font-bold">وزنی</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {sim.evaluation.personSummaries.map((p) => (
                  <tr key={p.name}>
                    <td className="px-2 py-1 font-bold text-slate-800 whitespace-nowrap">{p.name}</td>
                    <td className="px-2 py-1">{toPersianDigits(String(p.dayShifts))}</td>
                    <td className="px-2 py-1">{toPersianDigits(String(p.nightShifts))}</td>
                    <td className="px-2 py-1">
                      {toPersianDigits(String((p.extraDayShifts || 0) + (p.extraNightShifts || 0)))}
                    </td>
                    <td className="px-2 py-1 font-bold text-indigo-700">
                      {formatDecimalPersian(p.weightedHours)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {showDaysTable && (
          <div className="max-h-56 overflow-y-auto overflow-x-auto rounded-lg border border-slate-200">
            <table className="w-full text-right text-[10.5px] border-collapse tabular-nums">
              <thead className="sticky top-0 bg-slate-100 text-slate-700 border-b border-slate-200">
                <tr>
                  <th className="px-2 py-1 font-bold">تاریخ</th>
                  <th className="px-2 py-1 font-bold">روز</th>
                  <th className="px-2 py-1 font-bold">شیفت روز</th>
                  <th className="px-2 py-1 font-bold">شیفت شب</th>
                  <th className="px-2 py-1 font-bold">آنکال</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {sim.evaluation.schedule.map((row) => (
                  <tr key={row.date} className={row.isHoliday ? 'bg-rose-50/40' : ''}>
                    <td className="px-2 py-1 whitespace-nowrap font-semibold">
                      {toPersianDigits(row.date)}
                    </td>
                    <td className="px-2 py-1 whitespace-nowrap">
                      {row.dayName}
                      {row.isHoliday ? ' (تعطیل)' : ''}
                    </td>
                    <td className="px-2 py-1">
                      {[row.dayShiftPerson, ...(row.extraDayPersons || [])].join(' + ')}
                    </td>
                    <td className="px-2 py-1">
                      {[row.nightShiftPerson, ...(row.extraNightPersons || [])].join(' + ')}
                    </td>
                    <td className="px-2 py-1">{row.onCallPerson}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Footer Approval Bar */}
      <div className="px-3 py-2.5 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2">
        {isApplied ? (
          <>
            <div className="flex items-center gap-1.5 text-[11.5px] font-bold text-emerald-700">
              <CheckCircle2 size={15} />
              <span>در برنامه اعمال و همگام‌سازی شد ({appliedRecord.appliedAtLabel})</span>
            </div>
            <button
              type="button"
              onClick={() => onUndo(actionKey)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 text-[11px] font-bold transition cursor-pointer"
            >
              <Undo2 size={13} />
              <span>لغو و بازگشت به قبل</span>
            </button>
          </>
        ) : (
          <div className="w-full space-y-2">
            {hasCriticalConflict && (
              <label className="flex items-center gap-2 text-[11px] font-bold text-rose-800 bg-rose-50 border border-rose-200 rounded-lg px-2.5 py-1.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={allowCriticalApply}
                  onChange={(e) => setAllowCriticalApply(e.target.checked)}
                  className="accent-rose-600 w-3.5 h-3.5 shrink-0"
                />
                <span>
                  این پیش‌نویس {toPersianDigits(String(sim.criticalConflictsCount))} تداخل بحرانی دارد؛ با آگاهی اجازه اعمال می‌دهم
                </span>
              </label>
            )}
            <div className="flex flex-wrap items-center gap-1.5 w-full">
              <button
                type="button"
                disabled={!canApply || (hasCriticalConflict && !allowCriticalApply)}
                onClick={() =>
                  onApproveAndApply(
                    actionKey,
                    sim.targetYear,
                    sim.targetMonthCode,
                    sim.evaluation.schedule,
                    'apply',
                    `اعمال برنامه ${monthTitle}`
                  )
                }
                className="flex-1 min-w-[140px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-[11.5px] font-extrabold transition cursor-pointer"
              >
                <Check size={14} />
                <span>
                  {hasCriticalConflict && !allowCriticalApply
                    ? 'تداخل بحرانی دارد — ابتدا اصلاح کنید'
                    : 'تایید و اعمال در برنامه'}
                </span>
              </button>
            <button
              type="button"
              disabled={!canApply}
              onClick={() =>
                onApproveAndApply(
                  actionKey,
                  sim.targetYear,
                  sim.targetMonthCode,
                  sim.evaluation.schedule,
                  'preview',
                  `پیش‌نمایش ${monthTitle}`
                )
              }
              className="inline-flex items-center justify-center gap-1 px-2.5 py-2 rounded-lg border border-indigo-200 bg-white hover:bg-indigo-50 disabled:opacity-50 text-indigo-800 text-[11px] font-bold transition cursor-pointer"
              title="نمایش موقت روی جدول اصلی تقویم پیش از ذخیره نهایی"
            >
              <Eye size={13} />
              <span>روی جدول اصلی</span>
            </button>
            <button
              type="button"
              onClick={() =>
                onRefinePrompt(`اصلاح در برنامه پیشنهادی ${monthTitle}: `)
              }
              className="inline-flex items-center justify-center gap-1 px-2.5 py-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 text-[11px] font-bold transition cursor-pointer"
              title="ارسال اصلاحیه جدید به Gemini"
            >
              <Pencil size={13} />
              <span>اصلاح</span>
            </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

const ApplyChangesActionCard: React.FC<{
  action: GeminiApplyChangesAction;
  actionKey: string;
  schedule: ShiftEntry[];
  personnelList: Personnel[];
  dailyProcesses?: DailyProcessMap;
  currentYear: number;
  currentMonthCode: string;
  appliedRecord?: AppliedActionRecord;
  canApply: boolean;
  onApplyMutation: (
    actionKey: string,
    nextSchedule: ShiftEntry[],
    title: string,
    targetFocus?: { year: number; monthCode: string }
  ) => void;
  onUndo: (actionKey: string) => void;
  onRefinePrompt: (prefill: string) => void;
}> = ({
  action,
  actionKey,
  schedule,
  personnelList,
  dailyProcesses,
  currentYear,
  currentMonthCode,
  appliedRecord,
  canApply,
  onApplyMutation,
  onUndo,
  onRefinePrompt,
}) => {
  const [allowCriticalApply, setAllowCriticalApply] = useState(false);

  const sim = useMemo(
    () =>
      simulateApplyShiftChangesAction(
        action,
        schedule,
        personnelList,
        currentYear,
        currentMonthCode,
        dailyProcesses
      ),
    [action, schedule, personnelList, currentYear, currentMonthCode, dailyProcesses]
  );

  const isApplied = appliedRecord?.status === 'applied';
  const criticalNewConflicts = sim.newConflictsIntroduced.filter((c) => c.severity === 'critical');
  const hasCriticalNewConflict = criticalNewConflicts.length > 0;

  return (
    <div className="my-2.5 rounded-xl border border-amber-200 bg-white shadow-xs overflow-hidden text-right">
      {/* Header */}
      <div className="px-3 py-2.5 bg-amber-50/80 border-b border-amber-100 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded-lg bg-amber-600 text-white flex items-center justify-center shrink-0">
            <Wand2 size={14} />
          </div>
          <div className="min-w-0">
            <div className="text-xs font-black text-amber-950 truncate">
              {action.title || 'پیشنهاد اصلاح تداخل و تعادل عدالت'}
            </div>
            <div className="text-[11px] font-semibold text-amber-800/85 tabular-nums">
              {sim.affectedMonthLabel} • {toPersianDigits(String(sim.appliedCount))} تغییر آماده اجرا
            </div>
          </div>
        </div>
      </div>

      {/* Before -> After Impact Strip */}
      {!isApplied && sim.appliedCount > 0 && (
        <div className="grid grid-cols-3 divide-x divide-x-reverse divide-slate-100 border-b border-slate-100 bg-slate-50/50 text-center py-2 px-1 tabular-nums">
          <div>
            <div className="text-[10px] text-slate-500 font-semibold">تداخل و خستگی</div>
            <div className="text-xs font-black mt-0.5">
              <span className="text-slate-500">{toPersianDigits(String(sim.conflictsBeforeCount))}</span>
              <span className="mx-1 text-slate-400">←</span>
              <span
                className={
                  sim.conflictsAfterCount < sim.conflictsBeforeCount
                    ? 'text-emerald-700'
                    : sim.conflictsAfterCount > sim.conflictsBeforeCount
                    ? 'text-rose-600'
                    : 'text-slate-800'
                }
              >
                {toPersianDigits(String(sim.conflictsAfterCount))}
              </span>
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-500 font-semibold">شاخص عدالت</div>
            <div className="text-xs font-black mt-0.5">
              <span className="text-slate-500">{toPersianDigits(String(sim.fairnessScoreBefore))}٪</span>
              <span className="mx-1 text-slate-400">←</span>
              <span
                className={
                  sim.fairnessScoreAfter >= sim.fairnessScoreBefore
                    ? 'text-emerald-700'
                    : 'text-amber-700'
                }
              >
                {toPersianDigits(String(sim.fairnessScoreAfter))}٪
              </span>
            </div>
          </div>
          <div>
            <div className="text-[10px] text-slate-500 font-semibold">تغییر شکاف تیم</div>
            <div className="text-xs font-black text-slate-800 mt-0.5">
              {formatScoreDeltaFa(sim.gapBefore, sim.gapAfter, 'ساعت')}
            </div>
          </div>
        </div>
      )}

      {/* Operations List */}
      <div className="p-3 space-y-2 text-[11.5px]">
        {action.rationale && (
          <p className="text-slate-600 leading-relaxed">{action.rationale}</p>
        )}

        {sim.appliedDescriptions.length > 0 ? (
          <ul className="space-y-1.5">
            {sim.appliedDescriptions.map((desc, idx) => (
              <li key={idx} className="flex items-start gap-1.5 text-slate-800 leading-snug">
                <CheckCircle2 size={13} className="text-indigo-600 shrink-0 mt-0.5" />
                <span className="font-semibold">{desc}</span>
              </li>
            ))}
          </ul>
        ) : (
          <div className="text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2 text-[11px]">
            این تغییرات با وضعیت فعلی جدول تطبیق پیدا نکرد (ممکن است جدول قبلاً تغییر کرده باشد).
          </div>
        )}

        {sim.newConflictsIntroduced.length > 0 && !isApplied && (
          <div className="rounded-lg bg-rose-50 border border-rose-200 px-2.5 py-1.5 text-[11px] text-rose-900 space-y-0.5">
            <div className="font-bold flex items-center gap-1">
              <AlertTriangle size={12} className="text-rose-600" />
              <span>هشدار: این تغییرات تداخل جدید ایجاد می‌کند:</span>
            </div>
            {sim.newConflictsIntroduced.slice(0, 3).map((c, idx) => (
              <div key={idx}>• {c.description}</div>
            ))}
          </div>
        )}

        {sim.warnings.length > 0 && (
          <div className="rounded-lg bg-amber-50 border border-amber-200 px-2.5 py-1.5 text-[11px] text-amber-900 space-y-0.5">
            {sim.warnings.map((w, idx) => (
              <div key={idx}>• {w}</div>
            ))}
          </div>
        )}
      </div>

      {/* Footer Approval */}
      <div className="px-3 py-2.5 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2">
        {isApplied ? (
          <>
            <div className="flex items-center gap-1.5 text-[11.5px] font-bold text-emerald-700">
              <CheckCircle2 size={15} />
              <span>تغییرات اعمال و همگام‌سازی شد ({appliedRecord.appliedAtLabel})</span>
            </div>
            <button
              type="button"
              onClick={() => onUndo(actionKey)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 text-[11px] font-bold transition cursor-pointer"
            >
              <Undo2 size={13} />
              <span>لغو و بازگشت به قبل</span>
            </button>
          </>
        ) : (
          <div className="w-full space-y-2">
            {hasCriticalNewConflict && (
              <label className="flex items-center gap-2 text-[11px] font-bold text-rose-800 bg-rose-50 border border-rose-200 rounded-lg px-2.5 py-1.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={allowCriticalApply}
                  onChange={(e) => setAllowCriticalApply(e.target.checked)}
                  className="accent-rose-600 w-3.5 h-3.5 shrink-0"
                />
                <span>
                  این تغییر {toPersianDigits(String(criticalNewConflicts.length))} تداخل بحرانی جدید ایجاد می‌کند؛ با آگاهی اجازه اعمال می‌دهم
                </span>
              </label>
            )}
            <div className="flex flex-wrap items-center gap-1.5 w-full">
              <button
                type="button"
                disabled={!canApply || sim.appliedCount === 0 || (hasCriticalNewConflict && !allowCriticalApply)}
                onClick={() =>
                  onApplyMutation(
                    actionKey,
                    sim.nextSchedule,
                    action.title || `اعمال اصلاحات ${sim.affectedMonthLabel}`,
                    { year: sim.targetYear, monthCode: sim.targetMonthCode }
                  )
                }
                className="flex-1 min-w-[140px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-[11.5px] font-extrabold transition cursor-pointer"
              >
                <Check size={14} />
                <span>
                  {hasCriticalNewConflict && !allowCriticalApply
                    ? 'تداخل بحرانی دارد — ابتدا اصلاح کنید'
                    : 'تایید و اعمال تغییرات'}
                </span>
              </button>
            <button
              type="button"
              onClick={() =>
                onRefinePrompt(
                  `برای ${action.title || sim.affectedMonthLabel} یک جایگزین بدون هیچ تداخل جدید و با عدالت بهتر پیشنهاد بده: `
                )
              }
              className="inline-flex items-center justify-center gap-1 px-2.5 py-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 text-[11px] font-bold transition cursor-pointer"
            >
              <Pencil size={13} />
              <span>اصلاح پیشنهاد</span>
            </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

const DeleteScheduleActionCard: React.FC<{
  action: GeminiDeleteScheduleAction;
  actionKey: string;
  schedule: ShiftEntry[];
  currentYear: number;
  currentMonthCode: string;
  appliedRecord?: AppliedActionRecord;
  canApply: boolean;
  onConfirmDelete: (
    actionKey: string,
    remainingSchedule: ShiftEntry[],
    title: string
  ) => void;
  onUndo: (actionKey: string) => void;
  onRefinePrompt: (prefill: string) => void;
}> = ({
  action,
  actionKey,
  schedule,
  currentYear,
  currentMonthCode,
  appliedRecord,
  canApply,
  onConfirmDelete,
  onUndo,
  onRefinePrompt,
}) => {
  const sim = useMemo(
    () =>
      simulateDeleteScheduleAction(
        action,
        schedule,
        currentYear,
        currentMonthCode
      ),
    [action, schedule, currentYear, currentMonthCode]
  );

  const isApplied = appliedRecord?.status === 'applied';
  const targetLabel =
    sim.affectedMonthLabels.length > 0
      ? sim.affectedMonthLabels.join('، ')
      : 'بازه انتخابی';

  return (
    <div className="my-2.5 rounded-xl border border-rose-200 bg-white shadow-xs overflow-hidden text-right">
      <div className="px-3 py-2.5 bg-rose-50/85 border-b border-rose-100 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded-lg bg-rose-600 text-white flex items-center justify-center shrink-0">
            <Trash2 size={14} />
          </div>
          <div className="min-w-0">
            <div className="text-xs font-black text-rose-950 truncate">
              {action.title || `حذف برنامه شیفت ${targetLabel}`}
            </div>
            <div className="text-[11px] font-semibold text-rose-800/85 tabular-nums">
              {targetLabel} • {toPersianDigits(String(sim.removedCount))} روز آماده حذف
            </div>
          </div>
        </div>
      </div>

      <div className="p-3 space-y-2 text-[11.5px]">
        {action.reason && (
          <p className="text-slate-600 leading-relaxed">{action.reason}</p>
        )}

        {sim.removedCount > 0 ? (
          <div className="rounded-lg bg-rose-50/60 border border-rose-200/80 px-2.5 py-2 space-y-1">
            <div className="font-bold text-rose-900">
              {toPersianDigits(String(sim.removedCount))} ردیف شیفت از جدول کل سامانه حذف خواهد شد:
            </div>
            {sim.removedDateSamples.length > 0 && (
              <div className="text-[11px] text-rose-800 tabular-nums leading-relaxed">
                نمونه تاریخ‌ها: {sim.removedDateSamples.join('، ')}
                {sim.removedCount > sim.removedDateSamples.length ? ' ...' : ''}
              </div>
            )}
          </div>
        ) : (
          <div className="text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2 text-[11px]">
            {isApplied
              ? 'این بخش از برنامه شیفت با موفقیت حذف شده است.'
              : 'در تاریخ یا ماه مشخص‌شده هیچ شیفتی در جدول فعلی وجود ندارد.'}
          </div>
        )}

        {sim.warnings.length > 0 && !isApplied && (
          <div className="rounded-lg bg-amber-50 border border-amber-200 px-2.5 py-1.5 text-[11px] text-amber-900 space-y-0.5">
            {sim.warnings.map((w, idx) => (
              <div key={idx}>• {w}</div>
            ))}
          </div>
        )}
      </div>

      <div className="px-3 py-2.5 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2">
        {isApplied ? (
          <>
            <div className="flex items-center gap-1.5 text-[11.5px] font-bold text-emerald-700">
              <CheckCircle2 size={15} />
              <span>حذف با موفقیت اعمال شد ({appliedRecord.appliedAtLabel})</span>
            </div>
            <button
              type="button"
              onClick={() => onUndo(actionKey)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 text-[11px] font-bold transition cursor-pointer"
            >
              <Undo2 size={13} />
              <span>لغو حذف و بازگردانی</span>
            </button>
          </>
        ) : (
          <div className="flex flex-wrap items-center gap-1.5 w-full">
            <button
              type="button"
              disabled={!canApply || sim.removedCount === 0}
              onClick={() =>
                onConfirmDelete(
                  actionKey,
                  sim.remainingSchedule,
                  action.title || `حذف شیفت‌های ${targetLabel}`
                )
              }
              className="flex-1 min-w-[140px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white text-[11.5px] font-extrabold transition cursor-pointer"
            >
              <Trash2 size={14} />
              <span>تایید و حذف از برنامه</span>
            </button>
            <button
              type="button"
              onClick={() =>
                onRefinePrompt(`محدوده حذف پیشنهادی (${targetLabel}) را اصلاح کن: `)
              }
              className="inline-flex items-center justify-center gap-1 px-2.5 py-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 text-[11px] font-bold transition cursor-pointer"
            >
              <Pencil size={13} />
              <span>اصلاح محدوده</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

const ManageProcessesActionCard: React.FC<{
  action: GeminiManageProcessesAction;
  actionKey: string;
  dailyProcesses: DailyProcessMap;
  personnelList: Personnel[];
  currentYear: number;
  currentMonthCode: string;
  appliedRecord?: AppliedActionRecord;
  canApply: boolean;
  onApplyProcesses: (
    actionKey: string,
    nextProcesses: DailyProcessMap,
    title: string
  ) => void;
  onUndo: (actionKey: string) => void;
  onRefinePrompt: (prefill: string) => void;
}> = ({
  action,
  actionKey,
  dailyProcesses,
  personnelList,
  currentYear,
  currentMonthCode,
  appliedRecord,
  canApply,
  onApplyProcesses,
  onUndo,
  onRefinePrompt,
}) => {
  const sim = useMemo(
    () =>
      simulateManageProcessesAction(
        action,
        dailyProcesses,
        personnelList,
        currentYear,
        currentMonthCode
      ),
    [action, dailyProcesses, personnelList, currentYear, currentMonthCode]
  );

  const isApplied = appliedRecord?.status === 'applied';

  return (
    <div className="my-2.5 rounded-xl border border-teal-200 bg-white shadow-xs overflow-hidden text-right">
      <div className="px-3 py-2.5 bg-teal-50/85 border-b border-teal-100 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded-lg bg-teal-600 text-white flex items-center justify-center shrink-0">
            <FlaskConical size={14} />
          </div>
          <div className="min-w-0">
            <div className="text-xs font-black text-teal-950 truncate">
              {action.title || 'مدیریت پروسه‌های تولید و بیوراکتورها'}
            </div>
            <div className="text-[11px] font-semibold text-teal-800/85 tabular-nums">
              {toPersianDigits(String(sim.appliedCount))} عملیات آماده اجرا روی تقویم تولید
            </div>
          </div>
        </div>
      </div>

      <div className="p-3 space-y-2 text-[11.5px]">
        {action.rationale && (
          <p className="text-slate-600 leading-relaxed">{action.rationale}</p>
        )}

        {sim.appliedDescriptions.length > 0 ? (
          <ul className="space-y-1.5">
            {sim.appliedDescriptions.map((desc, idx) => (
              <li key={idx} className="flex items-start gap-1.5 text-slate-800 leading-snug">
                <CheckCircle2 size={13} className="text-teal-600 shrink-0 mt-0.5" />
                <span className="font-semibold">{desc}</span>
              </li>
            ))}
          </ul>
        ) : (
          <div className="text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2 text-[11px]">
            {isApplied
              ? 'تغییرات پروسه‌ها با موفقیت ثبت شده است.'
              : 'تغییر معتبری روی پروسه‌های فعلی تطبیق پیدا نکرد.'}
          </div>
        )}

        {sim.warnings.length > 0 && !isApplied && (
          <div className="rounded-lg bg-amber-50 border border-amber-200 px-2.5 py-1.5 text-[11px] text-amber-900 space-y-0.5">
            {sim.warnings.map((w, idx) => (
              <div key={idx}>• {w}</div>
            ))}
          </div>
        )}
      </div>

      <div className="px-3 py-2.5 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2">
        {isApplied ? (
          <>
            <div className="flex items-center gap-1.5 text-[11.5px] font-bold text-emerald-700">
              <CheckCircle2 size={15} />
              <span>پروسه‌ها به‌روزرسانی شد ({appliedRecord.appliedAtLabel})</span>
            </div>
            <button
              type="button"
              onClick={() => onUndo(actionKey)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 text-[11px] font-bold transition cursor-pointer"
            >
              <Undo2 size={13} />
              <span>لغو و بازگشت به قبل</span>
            </button>
          </>
        ) : (
          <div className="flex flex-wrap items-center gap-1.5 w-full">
            <button
              type="button"
              disabled={!canApply || sim.appliedCount === 0}
              onClick={() =>
                onApplyProcesses(
                  actionKey,
                  sim.nextDailyProcesses,
                  action.title || 'به‌روزرسانی پروسه‌های تولید'
                )
              }
              className="flex-1 min-w-[140px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-teal-600 hover:bg-teal-700 disabled:opacity-50 text-white text-[11.5px] font-extrabold transition cursor-pointer"
            >
              <Check size={14} />
              <span>تایید و اعمال روی پروسه‌ها</span>
            </button>
            <button
              type="button"
              onClick={() =>
                onRefinePrompt(`تغییرات پیشنهادی پروسه‌های تولید را اصلاح کن: `)
              }
              className="inline-flex items-center justify-center gap-1 px-2.5 py-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 text-[11px] font-bold transition cursor-pointer"
            >
              <Pencil size={13} />
              <span>اصلاح</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

const ManageWorkspaceActionCard: React.FC<{
  action: GeminiManageWorkspaceAction;
  actionKey: string;
  schedule: ShiftEntry[];
  personnelList: Personnel[];
  swapRequests: ShiftSwapRequest[];
  unlockedMonths: string[];
  publishedRange: PublishedRange | null;
  currentYear: number;
  currentMonthCode: string;
  appliedRecord?: AppliedActionRecord;
  canApply: boolean;
  onApplyWorkspace: (
    actionKey: string,
    payload: {
      nextSchedule?: ShiftEntry[];
      nextPersonnelList?: Personnel[];
      nextSwapRequests?: ShiftSwapRequest[];
      nextUnlockedMonths?: string[];
      nextPublishedRange?: PublishedRange | null;
      summaryTitle: string;
    }
  ) => void;
  onUndo: (actionKey: string) => void;
  onRefinePrompt: (prefill: string) => void;
}> = ({
  action,
  actionKey,
  schedule,
  personnelList,
  swapRequests,
  unlockedMonths,
  publishedRange,
  currentYear,
  currentMonthCode,
  appliedRecord,
  canApply,
  onApplyWorkspace,
  onUndo,
  onRefinePrompt,
}) => {
  const sim = useMemo(
    () =>
      simulateManageWorkspaceAction(action, {
        schedule,
        personnelList,
        swapRequests,
        unlockedMonths,
        publishedRange,
        activeYear: currentYear,
        activeMonthCode: currentMonthCode,
      }),
    [
      action,
      schedule,
      personnelList,
      swapRequests,
      unlockedMonths,
      publishedRange,
      currentYear,
      currentMonthCode,
    ]
  );

  const isApplied = appliedRecord?.status === 'applied';

  return (
    <div className="my-2.5 rounded-xl border border-violet-200 bg-white shadow-xs overflow-hidden text-right">
      <div className="px-3 py-2.5 bg-violet-50/85 border-b border-violet-100 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className="w-7 h-7 rounded-lg bg-violet-600 text-white flex items-center justify-center shrink-0">
            <SlidersHorizontal size={14} />
          </div>
          <div className="min-w-0">
            <div className="text-xs font-black text-violet-950 truncate">
              {action.title || 'مدیریت پرسنل، جابه‌جایی و تنظیمات سامانه'}
            </div>
            <div className="text-[11px] font-semibold text-violet-800/85 tabular-nums">
              {toPersianDigits(String(sim.appliedCount))} عملیات مدیریتی آماده اجرا
            </div>
          </div>
        </div>
      </div>

      <div className="p-3 space-y-2 text-[11.5px]">
        {action.rationale && (
          <p className="text-slate-600 leading-relaxed">{action.rationale}</p>
        )}

        {sim.appliedDescriptions.length > 0 ? (
          <ul className="space-y-1.5">
            {sim.appliedDescriptions.map((desc, idx) => (
              <li key={idx} className="flex items-start gap-1.5 text-slate-800 leading-snug">
                <CheckCircle2 size={13} className="text-violet-600 shrink-0 mt-0.5" />
                <span className="font-semibold">{desc}</span>
              </li>
            ))}
          </ul>
        ) : (
          <div className="text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2 text-[11px]">
            {isApplied
              ? 'تغییرات مدیریتی با موفقیت اعمال شده است.'
              : 'تغییر معتبری با وضعیت فعلی سامانه تطبیق پیدا نکرد.'}
          </div>
        )}

        {sim.warnings.length > 0 && !isApplied && (
          <div className="rounded-lg bg-amber-50 border border-amber-200 px-2.5 py-1.5 text-[11px] text-amber-900 space-y-0.5">
            {sim.warnings.map((w, idx) => (
              <div key={idx}>• {w}</div>
            ))}
          </div>
        )}
      </div>

      <div className="px-3 py-2.5 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2">
        {isApplied ? (
          <>
            <div className="flex items-center gap-1.5 text-[11.5px] font-bold text-emerald-700">
              <CheckCircle2 size={15} />
              <span>تنظیمات و تغییرات اعمال شد ({appliedRecord.appliedAtLabel})</span>
            </div>
            <button
              type="button"
              onClick={() => onUndo(actionKey)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 text-[11px] font-bold transition cursor-pointer"
            >
              <Undo2 size={13} />
              <span>لغو و بازگشت به قبل</span>
            </button>
          </>
        ) : (
          <div className="flex flex-wrap items-center gap-1.5 w-full">
            <button
              type="button"
              disabled={!canApply || sim.appliedCount === 0}
              onClick={() =>
                onApplyWorkspace(actionKey, {
                  ...(sim.changedSchedule ? { nextSchedule: sim.nextSchedule } : {}),
                  ...(sim.changedPersonnel ? { nextPersonnelList: sim.nextPersonnelList } : {}),
                  ...(sim.changedSwaps ? { nextSwapRequests: sim.nextSwapRequests } : {}),
                  ...(sim.changedUnlockedMonths ? { nextUnlockedMonths: sim.nextUnlockedMonths } : {}),
                  ...(sim.changedPublishedRange ? { nextPublishedRange: sim.nextPublishedRange } : {}),
                  summaryTitle: action.title || 'اعمال تغییرات مدیریتی سامانه',
                })
              }
              className="flex-1 min-w-[140px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-violet-600 hover:bg-violet-700 disabled:opacity-50 text-white text-[11.5px] font-extrabold transition cursor-pointer"
            >
              <Check size={14} />
              <span>تایید و اعمال تغییرات</span>
            </button>
            <button
              type="button"
              onClick={() =>
                onRefinePrompt(`این تغییرات مدیریتی را اصلاح کن: `)
              }
              className="inline-flex items-center justify-center gap-1 px-2.5 py-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 text-slate-700 text-[11px] font-bold transition cursor-pointer"
            >
              <Pencil size={13} />
              <span>اصلاح</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

export const GeminiChatbot: React.FC<GeminiChatbotProps> = ({
  schedule,
  personnelList,
  currentYear,
  currentMonthCode,
  currentMonthName,
  dailyProcesses,
  swapRequests,
  unlockedMonths = [],
  publishedRange = null,
  openChatSignal,
  externalPromptRequest,
  onApplyGeneratedMonth,
  onApplyScheduleMutation,
  onApplyProcessesMutation,
  onApplyWorkspaceMutation,
  onClose,
}) => {
  // Restore persisted settings & conversation
  const initialPersisted = useMemo(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_STATE);
      if (!raw) return null;
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }, []);

  const [isOpen, setIsOpen] = useState<boolean>(false);
  const [isExpanded, setIsExpanded] = useState<boolean>(false);
  const [modelMode, setModelMode] = useState<GeminiModelMode>(
    initialPersisted?.modelMode || 'auto'
  );
  const [roleId, setRoleId] = useState<GeminiPersonaRoleId>(
    initialPersisted?.roleId || 'operations_chief'
  );
  const [useLiveContext, setUseLiveContext] = useState<boolean>(
    initialPersisted?.useLiveContext !== undefined ? Boolean(initialPersisted.useLiveContext) : true
  );
  const [messages, setMessages] = useState<ChatMessage[]>(() => {
    const saved = initialPersisted?.messages;
    if (!Array.isArray(saved)) return [];
    return saved
      .filter((m: any) => m && (m.role === 'user' || m.role === 'model') && typeof m.content === 'string')
      .map((m: any) => ({ ...m, isStreaming: false }))
      .slice(-40);
  });

  const [inputValue, setInputValue] = useState<string>('');
  const [isStreaming, setIsStreaming] = useState<boolean>(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [showScrollBottom, setShowScrollBottom] = useState<boolean>(false);
  const [appliedActions, setAppliedActions] = useState<Record<string, AppliedActionRecord>>({});

  const threadRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const shouldAutoScrollRef = useRef<boolean>(true);
  const lastSignalRef = useRef<number | undefined>(openChatSignal);
  const lastExternalPromptIdRef = useRef<number | undefined>(undefined);

  // Open window when external openChatSignal increments
  useEffect(() => {
    if (openChatSignal !== undefined && openChatSignal !== lastSignalRef.current) {
      lastSignalRef.current = openChatSignal;
      if (openChatSignal > 0) {
        setIsOpen(true);
      }
    }
  }, [openChatSignal]);

  // Persist messages & preferences cleanly when not actively streaming
  useEffect(() => {
    if (isStreaming) return;
    try {
      const toSave = {
        modelMode,
        roleId,
        useLiveContext,
        messages: messages.slice(-40).map((m) => ({
          id: m.id,
          role: m.role,
          content: m.content,
          timestamp: m.timestamp,
          modelUsed: m.modelUsed,
          tierLabel: m.tierLabel,
          error: m.error,
        })),
      };
      localStorage.setItem(STORAGE_KEY_STATE, JSON.stringify(toSave));
    } catch {
      // Ignore storage quota errors
    }
  }, [messages, modelMode, roleId, useLiveContext, isStreaming]);

  // Abort active stream on unmount
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  // Live operational snapshot built from real app state
  const liveSnapshot = useMemo(
    () =>
      buildLiveScheduleContext({
        schedule,
        personnelList,
        currentYear,
        currentMonthCode,
        currentMonthName,
        dailyProcesses,
        swapRequests,
        unlockedMonths,
        publishedRange,
      }),
    [
      schedule,
      personnelList,
      currentYear,
      currentMonthCode,
      currentMonthName,
      dailyProcesses,
      swapRequests,
      unlockedMonths,
      publishedRange,
    ]
  );

  const activePersona = useMemo(
    () => PERSONA_OPTIONS.find((p) => p.id === roleId) || PERSONA_OPTIONS[0],
    [roleId]
  );

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    const el = threadRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
  }, []);

  // Auto-scroll when messages update, only if user hasn't scrolled away
  useEffect(() => {
    if (!isOpen) return;
    if (shouldAutoScrollRef.current) {
      scrollToBottom(isStreaming ? 'auto' : 'smooth');
    }
  }, [messages, isOpen, isStreaming, scrollToBottom]);

  // Auto-resize textarea cleanly
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 132)}px`;
  }, [inputValue]);

  const handleThreadScroll = () => {
    const el = threadRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isNearBottom = distanceFromBottom < 72;
    shouldAutoScrollRef.current = isNearBottom;
    setShowScrollBottom(!isNearBottom);
  };

  const stopStreaming = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setIsStreaming(false);
    setMessages((prev) =>
      prev.map((m) => (m.isStreaming ? { ...m, isStreaming: false } : m))
    );
  };

  const resetConversation = () => {
    stopStreaming();
    setMessages([]);
    setInputValue('');
    shouldAutoScrollRef.current = true;
    setShowScrollBottom(false);
  };

  const copyMessageText = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  const sendMessage = useCallback(
    async (
      rawText: string,
      overrideBaseMessages?: ChatMessage[],
      overrides?: { roleIdOverride?: GeminiPersonaRoleId; modelModeOverride?: GeminiModelMode }
    ) => {
      const trimmed = rawText.trim();
      if (!trimmed || isStreaming) return;

      const baseMessages = overrideBaseMessages ?? messages;
      const effectiveRoleId = overrides?.roleIdOverride ?? roleId;
      const effectiveModelMode = overrides?.modelModeOverride ?? modelMode;
      const nowIso = new Date().toISOString();
      const userMsgId = `u-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const modelMsgId = `m-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

      const userMessage: ChatMessage = {
        id: userMsgId,
        role: 'user',
        content: trimmed,
        timestamp: nowIso,
      };

      const placeholderModelMessage: ChatMessage = {
        id: modelMsgId,
        role: 'model',
        content: '',
        timestamp: nowIso,
        requestedModelMode: effectiveModelMode,
        isStreaming: true,
      };

      const cleanHistoryForApi = [...baseMessages, userMessage]
        .filter((m) => !m.error && m.content.trim().length > 0)
        .map((m) => ({ role: m.role, content: m.content }));

      shouldAutoScrollRef.current = true;
      setShowScrollBottom(false);
      setInputValue('');
      setMessages([...baseMessages, userMessage, placeholderModelMessage]);
      setIsStreaming(true);

      const controller = new AbortController();
      abortControllerRef.current = controller;

      const payloadContext = useLiveContext
        ? {
            currentYear: liveSnapshot.currentYear,
            currentMonthCode: liveSnapshot.currentMonthCode,
            currentMonthName: liveSnapshot.currentMonthName,
            todayJalali: liveSnapshot.todayJalali,
            shiftWorkers: liveSnapshot.shiftWorkers,
            supervisors: liveSnapshot.supervisors,
            personnelDirectorySummary: liveSnapshot.personnelDirectorySummary,
            workerStatsSummary: liveSnapshot.workerStatsSummary,
            conflictsSummary: liveSnapshot.conflictsSummary,
            allConflictsSummary: liveSnapshot.allConflictsSummary,
            scheduleSummary: liveSnapshot.scheduleSummary,
            allMonthsScheduleSummary: liveSnapshot.allMonthsScheduleSummary,
            processesSummary: liveSnapshot.processesSummary,
            allProcessesSummary: liveSnapshot.allProcessesSummary,
            swapRequestsSummary: liveSnapshot.swapRequestsSummary,
            existingMonthsSummary: liveSnapshot.existingMonthsSummary,
            settingsSummary: liveSnapshot.settingsSummary,
            fairnessOverview: liveSnapshot.fairnessOverview,
            recommendedNextMonth: liveSnapshot.recommendedNextMonth,
            tailBoundarySummary: liveSnapshot.tailBoundarySummary,
          }
        : null;

      const requestPayload = JSON.stringify({
        messages: cleanHistoryForApi,
        modelMode: effectiveModelMode,
        roleId: effectiveRoleId,
        liveContext: payloadContext,
      });

      const postChat = async (base: string, stream: boolean) =>
        fetch(`${base}${stream ? '/api/chat/stream' : '/api/chat'}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: requestPayload,
          signal: controller.signal,
        });

      try {
        let response: Response | null = null;
        let fallbackSameOriginErrorRes: Response | null = null;
        let usedJsonFallback = false;

        const isUnavailableOrAuth = (status: number) =>
          status === 405 || status === 404 || status === 503 || status === 401 || status === 403;

        // 1. Try same-origin API first when running on a server-capable host (AI Studio, Cloudflare Pages, Vercel, localhost)
        if (!isStaticOnlyChatOrigin()) {
          const sameOriginRes = await postChat('', true);
          if (sameOriginRes.status === 405 || sameOriginRes.status === 404) {
            // Try non-streaming JSON endpoint on same-origin before switching to remote Worker relay
            const jsonRes = await postChat('', false);
            if (!isUnavailableOrAuth(jsonRes.status)) {
              response = jsonRes;
              usedJsonFallback = true;
            } else if (jsonRes.status === 503 || jsonRes.status === 401 || jsonRes.status === 403) {
              fallbackSameOriginErrorRes = jsonRes;
            }
          } else if (sameOriginRes.status === 503 || sameOriginRes.status === 401 || sameOriginRes.status === 403) {
            fallbackSameOriginErrorRes = sameOriginRes;
          } else {
            response = sameOriginRes;
          }
        }

        // 2. Fallback for GitHub Pages, Android APK, static hosts, or local dev hosts without an active key:
        //    Probe remote Cloudflare Pages & Worker endpoints via GET /api/chat/health.
        if (!response) {
          const remoteBases = getRemoteChatBases();
          const probeResults = await Promise.all(
            remoteBases.map(async (base) => ({
              base,
              ...(await probeRemoteChatBase(base, controller.signal)),
            }))
          );

          const keyConfiguredBase = probeResults.find(
            (r) => r.supported && r.hasApiKey
          )?.base;
          const anySupportedWithoutKey = probeResults.some(
            (r) => r.supported && !r.hasApiKey
          );

          if (keyConfiguredBase) {
            const remoteRes = await postChat(keyConfiguredBase, true);
            if (remoteRes.status === 405 || remoteRes.status === 404) {
              const remoteJson = await postChat(keyConfiguredBase, false);
              if (remoteJson.status !== 405 && remoteJson.status !== 404) {
                response = remoteJson;
                usedJsonFallback = true;
              }
            } else {
              response = remoteRes;
            }
          }

          if (!response && fallbackSameOriginErrorRes) {
            response = fallbackSameOriginErrorRes;
          }

          if (!response) {
            const guidanceMsg = anySupportedWithoutKey
              ? [
                  'سرور کلودفلر شما متصل است، اما کلید هوش مصنوعی در پروژه اصلی ثبت نشده است.',
                  'در پنل کلودفلر این مراحل را انجام دهید:',
                  '۱) وارد بخش Workers & Pages شوید.',
                  '۲) روی پروژه android-fmd-shift-flow کلیک کنید.',
                  '۳) وارد تب Settings و بخش Variables and Secrets شوید.',
                  '۴) متغیر GEMINI_API_KEY را اضافه و ذخیره کنید.',
                  '۵) در تب Deployments گزینه Retry deployment را بزنید.',
                ].join('\n')
              : 'سرور فعلی از مسیر چت پشتیبانی نمی‌کند. لطفاً آخرین تغییرات را به گیت‌هاب بفرستید و کلید را در کلودفلر ثبت کنید.';
            setMessages((prev) =>
              prev.map((m) =>
                m.id === modelMsgId
                  ? { ...m, isStreaming: false, error: guidanceMsg }
                  : m
              )
            );
            return;
          }
        }

        const contentType = response.headers.get('content-type') || '';

        // Handle non-streaming JSON success response cleanly
        if (usedJsonFallback || (response.ok && contentType.includes('application/json'))) {
          let jsonBody: any = null;
          try {
            jsonBody = await response.json();
          } catch {}
          if (response.ok && typeof jsonBody?.reply === 'string' && jsonBody.reply.trim()) {
            const isLockedHydrogen =
              effectiveModelMode === 'hydrogen-high' || effectiveModelMode === 'gemini-4-hydrogen';
            const unexpectedlyDowngraded =
              isLockedHydrogen && jsonBody.modelUsed === 'gemini-3.1-flash-lite';
            setMessages((prev) =>
              prev.map((m) =>
                m.id === modelMsgId
                  ? {
                      ...m,
                      content: jsonBody.reply,
                      modelUsed: jsonBody.modelUsed,
                      tierLabel: jsonBody.tierLabel,
                      fallbackWarning: unexpectedlyDowngraded
                        ? 'هشدار: سرور میزبان فعلی به جای Hydrogen از مدل پشتیبان Flash-Lite استفاده کرد. پیش از تایید تغییرات برنامه، تداخل‌ها را بررسی کنید و نسخه جدید سرور را دیپلوی نمایید.'
                        : undefined,
                      timestamp: jsonBody.timestamp || m.timestamp,
                      isStreaming: false,
                    }
                  : m
              )
            );
            return;
          }
          const errMsg =
            jsonBody?.message ||
            `خطای سرور (کد ${toPersianDigits(String(response.status))})`;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === modelMsgId ? { ...m, isStreaming: false, error: errMsg } : m
            )
          );
          return;
        }

        if (!response.ok || !contentType.includes('text/event-stream')) {
          let errMsg =
            response.status === 405
              ? 'سرور میزبان فعلی از درخواست چت Gemini پشتیبانی نمی‌کند (کد ۴۰۵). لطفاً نسخه جدید پروژه را روی Cloudflare Pages یا Worker دیپلوی کرده و GEMINI_API_KEY را تنظیم کنید.'
              : `خطای سرور (کد ${toPersianDigits(String(response.status))})`;
          try {
            const errJson = await response.json();
            if (errJson?.message) errMsg = errJson.message;
          } catch {
            // Keep HTTP status message
          }
          setMessages((prev) =>
            prev.map((m) =>
              m.id === modelMsgId
                ? { ...m, isStreaming: false, error: errMsg }
                : m
            )
          );
          return;
        }

        const reader = response.body?.getReader();
        if (!reader) {
          throw new Error('جریان استریم از مرورگر در دسترس نبود.');
        }

        const decoder = new TextDecoder('utf-8');
        let buffer = '';

        const processBlock = (block: string) => {
          const blockLines = block.split('\n');
          let eventName = 'message';
          const dataLines: string[] = [];

          for (const line of blockLines) {
            if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trim());
            }
          }

          if (dataLines.length === 0) return;
          const rawData = dataLines.join('\n');
          let parsed: any = null;
          try {
            parsed = JSON.parse(rawData);
          } catch {
            return;
          }

          const isLockedHydrogen =
            effectiveModelMode === 'hydrogen-high' || effectiveModelMode === 'gemini-4-hydrogen';

          if (eventName === 'meta') {
            const unexpectedlyDowngraded =
              isLockedHydrogen && parsed.model === 'gemini-3.1-flash-lite';
            setMessages((prev) =>
              prev.map((m) =>
                m.id === modelMsgId
                  ? {
                      ...m,
                      modelUsed: parsed.model,
                      tierLabel: parsed.tierLabel,
                      fallbackWarning: unexpectedlyDowngraded
                        ? 'هشدار: سرور میزبان فعلی به جای Hydrogen از مدل پشتیبان Flash-Lite استفاده کرد. پیش از تایید تغییرات برنامه، تداخل‌ها را بررسی کنید و نسخه جدید سرور را دیپلوی نمایید.'
                        : m.fallbackWarning,
                    }
                  : m
              )
            );
          } else if (eventName === 'chunk' && typeof parsed.text === 'string') {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === modelMsgId
                  ? { ...m, content: m.content + parsed.text }
                  : m
              )
            );
          } else if (eventName === 'error') {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === modelMsgId
                  ? {
                      ...m,
                      isStreaming: false,
                      error: parsed.message || 'خطایی هنگام تولید پاسخ Gemini رخ داد.',
                    }
                  : m
              )
            );
          } else if (eventName === 'done') {
            const finalModel = parsed.model;
            const unexpectedlyDowngraded =
              isLockedHydrogen && finalModel === 'gemini-3.1-flash-lite';
            setMessages((prev) =>
              prev.map((m) =>
                m.id === modelMsgId
                  ? {
                      ...m,
                      isStreaming: false,
                      modelUsed: finalModel || m.modelUsed,
                      tierLabel: parsed.tierLabel || m.tierLabel,
                      fallbackWarning: unexpectedlyDowngraded
                        ? 'هشدار: سرور میزبان فعلی به جای Hydrogen از مدل پشتیبان Flash-Lite استفاده کرد. پیش از تایید تغییرات برنامه، تداخل‌ها را بررسی کنید و نسخه جدید سرور را دیپلوی نمایید.'
                        : m.fallbackWarning,
                      timestamp: parsed.timestamp || m.timestamp,
                    }
                  : m
              )
            );
          }
        };

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const blocks = buffer.split('\n\n');
          buffer = blocks.pop() || '';
          for (const block of blocks) {
            if (block.trim()) processBlock(block);
          }
        }

        if (buffer.trim()) {
          processBlock(buffer);
        }

        // Ensure streaming flag is cleared and never leave an empty silent bubble spinning forever
        setMessages((prev) =>
          prev.map((m) => {
            if (m.id !== modelMsgId) return m;
            if (!m.content.trim() && !m.error) {
              return {
                ...m,
                isStreaming: false,
                error: 'پاسخی از سرور Gemini دریافت نشد. لطفاً دوباره تلاش کنید.',
              };
            }
            return { ...m, isStreaming: false };
          })
        );
      } catch (err: any) {
        if (err?.name === 'AbortError') {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === modelMsgId
                ? {
                    ...m,
                    isStreaming: false,
                    content: m.content || 'تولید پاسخ توسط شما متوقف شد.',
                  }
                : m
            )
          );
        } else {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === modelMsgId
                ? {
                    ...m,
                    isStreaming: false,
                    error:
                      err?.message ||
                      'خطا در اتصال به سرور Gemini. لطفاً اتصال شبکه را بررسی کرده و دوباره تلاش کنید.',
                  }
                : m
            )
          );
        }
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
        setIsStreaming(false);
      }
    },
    [isStreaming, messages, useLiveContext, liveSnapshot, modelMode, roleId]
  );

  // Auto-open and send prompt when triggered externally (e.g., from Fairness Dashboard)
  useEffect(() => {
    if (!externalPromptRequest) return;
    if (externalPromptRequest.id === lastExternalPromptIdRef.current) return;
    lastExternalPromptIdRef.current = externalPromptRequest.id;
    setIsOpen(true);
    if (externalPromptRequest.roleId) setRoleId(externalPromptRequest.roleId);
    if (externalPromptRequest.modelMode) setModelMode(externalPromptRequest.modelMode);
    if (!isStreaming && externalPromptRequest.prompt.trim()) {
      sendMessage(externalPromptRequest.prompt, undefined, {
        roleIdOverride: externalPromptRequest.roleId,
        modelModeOverride: externalPromptRequest.modelMode,
      });
    }
  }, [externalPromptRequest, isStreaming, sendMessage]);

  const handleApproveGeneratedMonthAction = useCallback(
    (
      actionKey: string,
      targetYear: number,
      targetMonthCode: string,
      entries: ShiftEntry[],
      mode: 'apply' | 'preview',
      label: string
    ) => {
      if (!onApplyGeneratedMonth) return;
      const snapshot = schedule.map((e) => ({
        ...e,
        extraDayPersons: e.extraDayPersons ? [...e.extraDayPersons] : undefined,
        extraNightPersons: e.extraNightPersons ? [...e.extraNightPersons] : undefined,
      }));
      setAppliedActions((prev) => {
        const existingBackup = prev[actionKey]?.previousSchedule;
        return {
          ...prev,
          [actionKey]: {
            status: mode === 'apply' ? 'applied' : 'previewed',
            previousSchedule: existingBackup || snapshot,
            appliedAtLabel: formatTimeFa(new Date().toISOString()),
            description: label,
          },
        };
      });
      onApplyGeneratedMonth(targetYear, targetMonthCode, entries, mode);
    },
    [onApplyGeneratedMonth, schedule]
  );

  const handleApplyMutationAction = useCallback(
    (
      actionKey: string,
      nextSchedule: ShiftEntry[],
      title: string,
      targetFocus?: { year: number; monthCode: string }
    ) => {
      if (!onApplyScheduleMutation) return;
      const snapshot = schedule.map((e) => ({
        ...e,
        extraDayPersons: e.extraDayPersons ? [...e.extraDayPersons] : undefined,
        extraNightPersons: e.extraNightPersons ? [...e.extraNightPersons] : undefined,
      }));
      setAppliedActions((prev) => ({
        ...prev,
        [actionKey]: {
          status: 'applied',
          previousSchedule: snapshot,
          appliedAtLabel: formatTimeFa(new Date().toISOString()),
          description: title,
        },
      }));
      onApplyScheduleMutation(nextSchedule, title, targetFocus);
    },
    [onApplyScheduleMutation, schedule]
  );

  const handleDeleteScheduleAction = useCallback(
    (actionKey: string, remainingSchedule: ShiftEntry[], title: string) => {
      if (!onApplyScheduleMutation) return;
      const snapshot = schedule.map((e) => ({
        ...e,
        extraDayPersons: e.extraDayPersons ? [...e.extraDayPersons] : undefined,
        extraNightPersons: e.extraNightPersons ? [...e.extraNightPersons] : undefined,
      }));
      setAppliedActions((prev) => ({
        ...prev,
        [actionKey]: {
          status: 'applied',
          previousSchedule: snapshot,
          appliedAtLabel: formatTimeFa(new Date().toISOString()),
          description: title,
        },
      }));
      onApplyScheduleMutation(remainingSchedule, title);
    },
    [onApplyScheduleMutation, schedule]
  );

  const handleApplyProcessesAction = useCallback(
    (actionKey: string, nextDailyProcesses: DailyProcessMap, title: string) => {
      if (!onApplyProcessesMutation) return;
      const snapshot: DailyProcessMap = {};
      for (const [k, list] of Object.entries(dailyProcesses || {})) {
        if (Array.isArray(list)) {
          snapshot[k] = list.map((item) => ({
            ...item,
            assignedStaff: item.assignedStaff ? [...item.assignedStaff] : undefined,
          }));
        }
      }
      setAppliedActions((prev) => ({
        ...prev,
        [actionKey]: {
          status: 'applied',
          previousDailyProcesses: snapshot,
          appliedAtLabel: formatTimeFa(new Date().toISOString()),
          description: title,
        },
      }));
      onApplyProcessesMutation(nextDailyProcesses, title);
    },
    [onApplyProcessesMutation, dailyProcesses]
  );

  const handleApplyWorkspaceAction = useCallback(
    (
      actionKey: string,
      payload: {
        nextSchedule?: ShiftEntry[];
        nextPersonnelList?: Personnel[];
        nextSwapRequests?: ShiftSwapRequest[];
        nextUnlockedMonths?: string[];
        nextPublishedRange?: PublishedRange | null;
        summaryTitle: string;
      }
    ) => {
      if (!onApplyWorkspaceMutation) return;
      const schedBackup =
        payload.nextSchedule !== undefined
          ? schedule.map((e) => ({
              ...e,
              extraDayPersons: e.extraDayPersons ? [...e.extraDayPersons] : undefined,
              extraNightPersons: e.extraNightPersons ? [...e.extraNightPersons] : undefined,
            }))
          : undefined;
      const personnelBackup =
        payload.nextPersonnelList !== undefined
          ? personnelList.map((p) => ({ ...p, roles: [...p.roles] }))
          : undefined;
      const swapsBackup =
        payload.nextSwapRequests !== undefined
          ? (swapRequests || []).map((s) => ({ ...s }))
          : undefined;
      const unlockedBackup =
        payload.nextUnlockedMonths !== undefined ? [...unlockedMonths] : undefined;
      const rangeBackup =
        payload.nextPublishedRange !== undefined
          ? publishedRange
            ? {
                ...publishedRange,
                from: { ...publishedRange.from },
                to: { ...publishedRange.to },
              }
            : null
          : undefined;

      setAppliedActions((prev) => ({
        ...prev,
        [actionKey]: {
          status: 'applied',
          ...(schedBackup !== undefined ? { previousSchedule: schedBackup } : {}),
          ...(personnelBackup !== undefined ? { previousPersonnelList: personnelBackup } : {}),
          ...(swapsBackup !== undefined ? { previousSwapRequests: swapsBackup } : {}),
          ...(unlockedBackup !== undefined ? { previousUnlockedMonths: unlockedBackup } : {}),
          ...(rangeBackup !== undefined ? { previousPublishedRange: rangeBackup } : {}),
          appliedAtLabel: formatTimeFa(new Date().toISOString()),
          description: payload.summaryTitle,
        },
      }));
      onApplyWorkspaceMutation(payload);
    },
    [
      onApplyWorkspaceMutation,
      schedule,
      personnelList,
      swapRequests,
      unlockedMonths,
      publishedRange,
    ]
  );

  const handleUndoAppliedAction = useCallback(
    (actionKey: string) => {
      const record = appliedActions[actionKey];
      if (!record) return;
      const undoLabel = `بازگردانی و لغو «${record.description}»`;

      if (record.previousDailyProcesses !== undefined && onApplyProcessesMutation) {
        onApplyProcessesMutation(record.previousDailyProcesses, undoLabel);
      } else if (
        (record.previousPersonnelList !== undefined ||
          record.previousSwapRequests !== undefined ||
          record.previousUnlockedMonths !== undefined ||
          record.previousPublishedRange !== undefined) &&
        onApplyWorkspaceMutation
      ) {
        onApplyWorkspaceMutation({
          ...(record.previousSchedule !== undefined
            ? { nextSchedule: record.previousSchedule }
            : {}),
          ...(record.previousPersonnelList !== undefined
            ? { nextPersonnelList: record.previousPersonnelList }
            : {}),
          ...(record.previousSwapRequests !== undefined
            ? { nextSwapRequests: record.previousSwapRequests }
            : {}),
          ...(record.previousUnlockedMonths !== undefined
            ? { nextUnlockedMonths: record.previousUnlockedMonths }
            : {}),
          ...(record.previousPublishedRange !== undefined
            ? { nextPublishedRange: record.previousPublishedRange }
            : {}),
          summaryTitle: undoLabel,
        });
      } else if (record.previousSchedule !== undefined && onApplyScheduleMutation) {
        onApplyScheduleMutation(record.previousSchedule, undoLabel);
      }

      setAppliedActions((prev) => {
        const next = { ...prev };
        delete next[actionKey];
        return next;
      });
    },
    [
      appliedActions,
      onApplyScheduleMutation,
      onApplyProcessesMutation,
      onApplyWorkspaceMutation,
    ]
  );

  const handleRefinePrompt = useCallback((prefill: string) => {
    setInputValue(prefill);
    setTimeout(() => {
      textareaRef.current?.focus();
    }, 30);
  }, []);

  const handleRetryLast = (failedModelMessageId: string) => {
    const idx = messages.findIndex((m) => m.id === failedModelMessageId);
    if (idx <= 0) return;
    const prevUserMsg = messages[idx - 1];
    if (!prevUserMsg || prevUserMsg.role !== 'user') return;
    const trimmedHistory = messages.slice(0, idx - 1);
    sendMessage(prevUserMsg.content, trimmedHistory);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage(inputValue);
    }
  };

  // Minimized floating launcher button
  if (!isOpen) {
    return (
      <div className="fixed bottom-5 left-5 z-[9990] print:hidden" dir="rtl">
        <button
          type="button"
          onClick={() => setIsOpen(true)}
          className="group flex items-center gap-2.5 px-4 py-3 rounded-2xl bg-slate-900 hover:bg-indigo-700 text-white shadow-xl border border-slate-700/80 transition-all duration-200 cursor-pointer whitespace-nowrap"
          title="باز کردن چت‌بات هوشمند Gemini"
        >
          <span className="w-7 h-7 rounded-xl bg-indigo-500/25 border border-indigo-400/40 flex items-center justify-center shrink-0">
            <Sparkles size={16} className="text-indigo-200" />
          </span>
          <span className="text-xs sm:text-[13px] font-extrabold tracking-tight">
            چت‌بات Gemini
          </span>
          {liveSnapshot.stats.conflictsCount > 0 && (
            <span className="text-[11px] font-bold tabular-nums text-amber-300 border-r border-slate-700 pr-2">
              {toPersianDigits(String(liveSnapshot.stats.conflictsCount))} هشدار
            </span>
          )}
        </button>
      </div>
    );
  }

  return (
    <div
      dir="rtl"
      className={`fixed bottom-3 left-3 sm:bottom-5 sm:left-5 z-[9995] print:hidden flex flex-col bg-white rounded-2xl border border-slate-200 shadow-2xl overflow-hidden transition-all duration-200 ${
        isExpanded
          ? 'w-[calc(100vw-1.5rem)] sm:w-[640px] h-[min(780px,calc(100dvh-2rem))]'
          : 'w-[calc(100vw-1.5rem)] sm:w-[430px] h-[min(660px,calc(100dvh-2.5rem))]'
      }`}
    >
      {/* Top Dark Header */}
      <div className="bg-slate-900 text-white px-4 py-3 flex items-center justify-between gap-2 shrink-0 border-b border-slate-800">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-indigo-600 flex items-center justify-center shrink-0">
            <Sparkles size={16} className="text-white" />
          </div>
          <div className="min-w-0">
            <h3 className="text-sm font-black tracking-tight truncate">
              دستیار هوشمند Gemini
            </h3>
            <p className="text-[11px] text-slate-300 font-medium truncate tabular-nums">
              {currentMonthName} {toPersianDigits(String(currentYear))} • {activePersona.label}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={resetConversation}
            disabled={messages.length === 0 && !isStreaming}
            className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800 disabled:opacity-35 transition cursor-pointer"
            title="شروع گفتگوی جدید"
          >
            <RotateCcw size={15} />
          </button>
          <button
            type="button"
            onClick={() => setIsExpanded((prev) => !prev)}
            className="hidden sm:flex p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800 transition cursor-pointer"
            title={isExpanded ? 'اندازه استاندارد' : 'بزرگ‌نمایی پنجره گفتگو'}
          >
            {isExpanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
          </button>
          <button
            type="button"
            onClick={() => setIsOpen(false)}
            className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800 transition cursor-pointer"
            title="کوچک کردن پنجره"
          >
            <ChevronDown size={16} />
          </button>
          {onClose && (
            <button
              type="button"
              onClick={() => {
                stopStreaming();
                onClose();
              }}
              className="p-1.5 rounded-lg text-slate-400 hover:text-rose-300 hover:bg-slate-800 transition cursor-pointer"
              title="خاموش کردن دستیار هوش مصنوعی"
            >
              <X size={15} />
            </button>
          )}
        </div>
      </div>

      {/* Model, Persona Role & Live Context Control Strip */}
      <div className="bg-slate-50 border-b border-slate-200 px-3 py-2 flex flex-wrap items-center gap-2 shrink-0">
        <select
          aria-label="انتخاب مدل Gemini"
          value={modelMode}
          onChange={(e) => setModelMode(e.target.value as GeminiModelMode)}
          className="flex-1 min-w-[135px] h-8 px-2 rounded-lg bg-white border border-slate-200 text-[11.5px] font-bold text-slate-800 focus:outline-none focus:border-indigo-500 cursor-pointer"
        >
          {MODEL_OPTIONS.map((opt) => (
            <option key={opt.id} value={opt.id}>
              {opt.label}
            </option>
          ))}
        </select>

        <select
          aria-label="انتخاب نقش تخصصی"
          value={roleId}
          onChange={(e) => setRoleId(e.target.value as GeminiPersonaRoleId)}
          className="flex-1 min-w-[130px] h-8 px-2 rounded-lg bg-white border border-slate-200 text-[11.5px] font-bold text-slate-800 focus:outline-none focus:border-indigo-500 cursor-pointer"
        >
          {PERSONA_OPTIONS.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>

        <button
          type="button"
          onClick={() => setUseLiveContext((prev) => !prev)}
          className={`h-8 px-2.5 rounded-lg border text-[11px] font-bold flex items-center gap-1.5 whitespace-nowrap shrink-0 transition cursor-pointer ${
            useLiveContext
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800 hover:bg-emerald-100'
              : 'bg-white border-slate-200 text-slate-500 hover:bg-slate-100'
          }`}
          title="ارسال خودکار داده‌های زنده جدول شیفت، تداخل‌ها و پروسه‌های ماه جاری همراه پیام‌ها"
        >
          <Database size={13} className={useLiveContext ? 'text-emerald-600' : 'text-slate-400'} />
          <span>{useLiveContext ? 'داده زنده متصل' : 'داده زنده خاموش'}</span>
        </button>
      </div>

      {/* Live Factory Metrics Strip (Compact Single-Line Telemetry Summary) */}
      {useLiveContext && (
        <div className="bg-white border-b border-slate-100 px-3.5 py-1.5 flex items-center justify-between gap-2 text-[11px] font-semibold text-slate-500 tabular-nums shrink-0 overflow-x-auto">
          <span className="whitespace-nowrap">
            شیفت ماه: <strong className="text-slate-800">{toPersianDigits(String(liveSnapshot.stats.monthDaysCount))}</strong> روز
          </span>
          <span className="text-slate-300">|</span>
          <span className="whitespace-nowrap">
            تداخل و خستگی:{' '}
            <strong
              className={
                liveSnapshot.stats.criticalConflictsCount > 0
                  ? 'text-rose-600'
                  : liveSnapshot.stats.conflictsCount > 0
                  ? 'text-amber-600'
                  : 'text-emerald-600'
              }
            >
              {toPersianDigits(String(liveSnapshot.stats.conflictsCount))}
            </strong>
          </span>
          <span className="text-slate-300">|</span>
          <span className="whitespace-nowrap">
            پروسه‌ها: <strong className="text-slate-800">{toPersianDigits(String(liveSnapshot.stats.processesCount))}</strong>
          </span>
          <span className="text-slate-300">|</span>
          <span className="whitespace-nowrap">
            جابه‌جایی منتظر: <strong className="text-slate-800">{toPersianDigits(String(liveSnapshot.stats.pendingSwapsCount))}</strong>
          </span>
        </div>
      )}

      {/* Scrollable Multi-Turn Conversation Thread */}
      <div
        ref={threadRef}
        onScroll={handleThreadScroll}
        className="relative flex-1 overflow-y-auto px-3.5 py-4 space-y-4 bg-white"
      >
        {messages.length === 0 ? (
          <div className="h-full flex flex-col justify-between gap-4 py-2">
            <div className="space-y-2.5 text-center px-2 pt-3">
              <div className="w-11 h-11 rounded-2xl bg-indigo-50 border border-indigo-100 text-indigo-600 flex items-center justify-center mx-auto">
                <Bot size={22} />
              </div>
              <h4 className="text-sm font-black text-slate-900">{activePersona.label}</h4>
              <p className="text-xs text-slate-600 leading-relaxed max-w-sm mx-auto">
                {activePersona.summary}
              </p>
            </div>

            <div className="space-y-2">
              <div className="text-[11px] font-bold text-slate-400 px-1">
                پیشنهادهای آماده برای شروع تحلیل:
              </div>
              <div className="grid grid-cols-1 gap-2">
                {activePersona.quickPrompts.map((prompt, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => sendMessage(prompt)}
                    className="text-right px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50/70 hover:bg-indigo-50/70 hover:border-indigo-300 text-xs font-semibold text-slate-700 hover:text-indigo-950 transition leading-relaxed cursor-pointer"
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : (
          messages.map((msg) => {
            const isUser = msg.role === 'user';
            return (
              <div
                key={msg.id}
                className={`flex items-start gap-2.5 ${isUser ? 'flex-row' : 'flex-row-reverse'}`}
              >
                <div
                  className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 mt-0.5 border ${
                    isUser
                      ? 'bg-indigo-600 border-indigo-700 text-white'
                      : 'bg-slate-100 border-slate-200 text-slate-700'
                  }`}
                >
                  {isUser ? <User size={14} /> : <Sparkles size={14} className="text-indigo-600" />}
                </div>

                <div
                  className={`min-w-0 max-w-[86%] rounded-2xl px-3.5 py-2.5 ${
                    isUser
                      ? 'bg-indigo-600 text-white rounded-tr-sm'
                      : msg.error
                      ? 'bg-rose-50 border border-rose-200 text-rose-900 rounded-tl-sm'
                      : 'bg-slate-50 border border-slate-200/90 text-slate-800 rounded-tl-sm'
                  }`}
                >
                  {isUser ? (
                    <p className="text-[13px] leading-relaxed whitespace-pre-wrap break-words font-medium">
                      {msg.content}
                    </p>
                  ) : msg.error ? (
                    <div className="space-y-2.5">
                      <div className="flex items-start gap-2 text-rose-800">
                        <AlertCircle size={16} className="shrink-0 mt-0.5 text-rose-600" />
                        <div className="text-xs font-bold leading-relaxed whitespace-pre-line">
                          {renderInlineText(msg.error, `err-${msg.id}`)}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleRetryLast(msg.id)}
                        disabled={isStreaming}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white border border-rose-300 text-rose-700 hover:bg-rose-100 text-[11px] font-bold transition cursor-pointer"
                      >
                        <RefreshCw size={12} />
                        <span>تلاش مجدد</span>
                      </button>
                    </div>
                  ) : (
                    <div>
                      {msg.fallbackWarning && (
                        <div className="mb-2 rounded-lg bg-amber-50 border border-amber-300 px-2.5 py-1.5 text-[11px] font-bold text-amber-900 flex items-start gap-1.5">
                          <AlertTriangle size={13} className="shrink-0 mt-0.5 text-amber-600" />
                          <span>{msg.fallbackWarning}</span>
                        </div>
                      )}
                      {msg.content ? (
                        (() => {
                          const parsedMsg = parseShiftFlowActions(msg.content);
                          return (
                            <div className="space-y-1.5">
                              {parsedMsg.segments.map((seg, sIdx) => {
                                if (seg.kind === 'prose') {
                                  return (
                                    <MarkdownMessageBody
                                      key={`seg-p-${msg.id}-${sIdx}`}
                                      content={seg.text}
                                    />
                                  );
                                }
                                const actionKey = `${msg.id}:${seg.actionIndex}`;
                                if (seg.action.type === 'generate_month_schedule') {
                                  return (
                                    <GenerateMonthActionCard
                                      key={actionKey}
                                      action={seg.action}
                                      actionKey={actionKey}
                                      schedule={schedule}
                                      personnelList={personnelList}
                                      dailyProcesses={dailyProcesses}
                                      currentYear={currentYear}
                                      currentMonthCode={currentMonthCode}
                                      appliedRecord={appliedActions[actionKey]}
                                      canApply={Boolean(onApplyGeneratedMonth) && !isStreaming}
                                      onApproveAndApply={handleApproveGeneratedMonthAction}
                                      onUndo={handleUndoAppliedAction}
                                      onRefinePrompt={handleRefinePrompt}
                                    />
                                  );
                                }
                                if (seg.action.type === 'delete_schedule_data') {
                                  return (
                                    <DeleteScheduleActionCard
                                      key={actionKey}
                                      action={seg.action}
                                      actionKey={actionKey}
                                      schedule={schedule}
                                      currentYear={currentYear}
                                      currentMonthCode={currentMonthCode}
                                      appliedRecord={appliedActions[actionKey]}
                                      canApply={Boolean(onApplyScheduleMutation) && !isStreaming}
                                      onConfirmDelete={handleDeleteScheduleAction}
                                      onUndo={handleUndoAppliedAction}
                                      onRefinePrompt={handleRefinePrompt}
                                    />
                                  );
                                }
                                if (seg.action.type === 'manage_processes') {
                                  return (
                                    <ManageProcessesActionCard
                                      key={actionKey}
                                      action={seg.action}
                                      actionKey={actionKey}
                                      dailyProcesses={dailyProcesses || {}}
                                      personnelList={personnelList}
                                      currentYear={currentYear}
                                      currentMonthCode={currentMonthCode}
                                      appliedRecord={appliedActions[actionKey]}
                                      canApply={Boolean(onApplyProcessesMutation) && !isStreaming}
                                      onApplyProcesses={handleApplyProcessesAction}
                                      onUndo={handleUndoAppliedAction}
                                      onRefinePrompt={handleRefinePrompt}
                                    />
                                  );
                                }
                                if (seg.action.type === 'manage_workspace') {
                                  return (
                                    <ManageWorkspaceActionCard
                                      key={actionKey}
                                      action={seg.action}
                                      actionKey={actionKey}
                                      schedule={schedule}
                                      personnelList={personnelList}
                                      swapRequests={swapRequests || []}
                                      unlockedMonths={unlockedMonths}
                                      publishedRange={publishedRange}
                                      currentYear={currentYear}
                                      currentMonthCode={currentMonthCode}
                                      appliedRecord={appliedActions[actionKey]}
                                      canApply={Boolean(onApplyWorkspaceMutation) && !isStreaming}
                                      onApplyWorkspace={handleApplyWorkspaceAction}
                                      onUndo={handleUndoAppliedAction}
                                      onRefinePrompt={handleRefinePrompt}
                                    />
                                  );
                                }
                                return (
                                  <ApplyChangesActionCard
                                    key={actionKey}
                                    action={seg.action}
                                    actionKey={actionKey}
                                    schedule={schedule}
                                    personnelList={personnelList}
                                    dailyProcesses={dailyProcesses}
                                    currentYear={currentYear}
                                    currentMonthCode={currentMonthCode}
                                    appliedRecord={appliedActions[actionKey]}
                                    canApply={Boolean(onApplyScheduleMutation) && !isStreaming}
                                    onApplyMutation={handleApplyMutationAction}
                                    onUndo={handleUndoAppliedAction}
                                    onRefinePrompt={handleRefinePrompt}
                                  />
                                );
                              })}
                              {parsedMsg.hasIncompleteActionBlock && (
                                <div className="my-2 px-3 py-2 rounded-lg border border-indigo-200 bg-indigo-50/70 flex items-center gap-2 text-xs font-bold text-indigo-800">
                                  <span className="w-3.5 h-3.5 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin shrink-0" />
                                  <span>در حال آماده‌سازی کارت تایید و اعمال تغییرات...</span>
                                </div>
                              )}
                            </div>
                          );
                        })()
                      ) : msg.isStreaming ? (
                        <div className="flex items-center gap-2 py-1 text-xs font-semibold text-slate-500">
                          <span className="w-3.5 h-3.5 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin shrink-0" />
                          <span>در حال تحلیل و نگارش پاسخ...</span>
                        </div>
                      ) : (
                        <p className="text-xs text-slate-500 py-0.5">پاسخ خالی دریافت شد.</p>
                      )}
                      {msg.isStreaming && msg.content && (
                        <span className="inline-block w-1.5 h-3.5 bg-indigo-600 align-middle mr-1 rounded-xs animate-pulse" />
                      )}
                    </div>
                  )}

                  {/* Message Meta Footer */}
                  <div
                    className={`mt-2 pt-1.5 border-t flex items-center justify-between gap-2 text-[10.5px] tabular-nums ${
                      isUser
                        ? 'border-indigo-500/40 text-indigo-100/90'
                        : msg.error
                        ? 'border-rose-200/80 text-rose-700/80'
                        : 'border-slate-200/80 text-slate-400'
                    }`}
                  >
                    <div className="flex items-center gap-2 truncate">
                      <span>{formatTimeFa(msg.timestamp)}</span>
                      {!isUser && msg.tierLabel && (
                        <span className="truncate font-semibold text-slate-500">
                          • {msg.tierLabel}
                        </span>
                      )}
                    </div>

                    {!isUser && !msg.isStreaming && msg.content && !msg.error && (
                      <button
                        type="button"
                        onClick={() => copyMessageText(msg.id, msg.content)}
                        className="inline-flex items-center gap-1 text-slate-400 hover:text-slate-700 transition cursor-pointer shrink-0"
                        title="کپی متن پاسخ"
                      >
                        {copiedId === msg.id ? (
                          <>
                            <Check size={12} className="text-emerald-600" />
                            <span className="text-emerald-600 font-bold">کپی شد</span>
                          </>
                        ) : (
                          <>
                            <Copy size={12} />
                            <span>کپی</span>
                          </>
                        )}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}

        {showScrollBottom && messages.length > 0 && (
          <div className="sticky bottom-2 flex justify-center pointer-events-none">
            <button
              type="button"
              onClick={() => {
                shouldAutoScrollRef.current = true;
                setShowScrollBottom(false);
                scrollToBottom('smooth');
              }}
              className="pointer-events-auto flex items-center gap-1 px-3 py-1.5 rounded-full bg-slate-900/90 hover:bg-slate-900 text-white text-[11px] font-bold shadow-md transition cursor-pointer"
            >
              <ArrowDown size={12} />
              <span>آخرین پیام</span>
            </button>
          </div>
        )}
      </div>

      {/* Composer Footer */}
      <div className="border-t border-slate-200 bg-slate-50/70 p-3 shrink-0">
        <div className="flex items-end gap-2 bg-white border border-slate-300 focus-within:border-indigo-500 focus-within:ring-2 focus-within:ring-indigo-100 rounded-xl p-2 transition">
          <textarea
            ref={textareaRef}
            rows={1}
            value={inputValue}
            onChange={(e) => setInputValue(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={isStreaming}
            placeholder="سوال یا دستور تحلیلی خود را درباره شیفت‌ها و پروسه‌ها بنویسید..."
            className="flex-1 resize-none bg-transparent text-[13px] text-slate-900 placeholder:text-slate-400 focus:outline-none leading-relaxed max-h-[132px] px-1 py-0.5 disabled:opacity-60"
          />

          {isStreaming ? (
            <button
              type="button"
              onClick={stopStreaming}
              className="h-9 px-3 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold flex items-center gap-1.5 shrink-0 transition cursor-pointer whitespace-nowrap"
              title="توقف تولید پاسخ"
            >
              <Square size={12} className="fill-current" />
              <span>توقف</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => sendMessage(inputValue)}
              disabled={!inputValue.trim()}
              className="h-9 w-9 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:bg-slate-200 disabled:text-slate-400 text-white flex items-center justify-center shrink-0 transition cursor-pointer"
              title="ارسال پیام (Enter)"
            >
              <Send size={15} className="rotate-180" />
            </button>
          )}
        </div>
        <div className="mt-1.5 px-1 flex items-center justify-between text-[10.5px] text-slate-400">
          <span>Enter برای ارسال • Shift+Enter خط جدید</span>
          <span className="tabular-nums">
            {messages.length > 0
              ? `${toPersianDigits(String(messages.length))} پیام در این گفتگو`
              : 'پاسخ‌دهی زنده Gemini'}
          </span>
        </div>
      </div>
    </div>
  );
};
