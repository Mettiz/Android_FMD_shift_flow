import { GoogleGenAI, ThinkingLevel } from '@google/genai';

export type GeminiModelMode =
  | 'auto'
  | 'hydrogen-high'
  | 'gemini-4-hydrogen'
  | 'gemini-3.1-flash-lite';

export type GeminiPersonaRoleId =
  | 'operations_chief'
  | 'shift_analyst'
  | 'bioprocess_advisor';

export interface IncomingChatMessage {
  role: 'user' | 'model' | 'assistant';
  content?: string;
  text?: string;
}

export interface LiveScheduleContextPayload {
  currentYear?: number;
  currentMonthCode?: string;
  currentMonthName?: string;
  todayJalali?: string;
  shiftWorkers?: string[];
  supervisors?: string[];
  workerStatsSummary?: string;
  conflictsSummary?: string;
  scheduleSummary?: string;
  processesSummary?: string;
  swapRequestsSummary?: string;
}

export interface ResolvedGeminiModel {
  model: 'gemini-4-hydrogen' | 'gemini-3.1-flash-lite';
  thinkingLevel?: ThinkingLevel;
  tierLabel: string;
}

const VALID_MODES = new Set<GeminiModelMode>([
  'auto',
  'hydrogen-high',
  'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
]);

export function createGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    const err = new Error('MISSING_API_KEY');
    (err as any).status = 503;
    (err as any).code = 'MISSING_API_KEY';
    throw err;
  }

  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

export function resolveGeminiModel(
  requestedMode: unknown,
  latestUserText: string,
  historyCount: number
): ResolvedGeminiModel {
  const mode: GeminiModelMode =
    typeof requestedMode === 'string' && VALID_MODES.has(requestedMode as GeminiModelMode)
      ? (requestedMode as GeminiModelMode)
      : 'auto';

  if (mode === 'gemini-3.1-flash-lite') {
    return {
      model: 'gemini-3.1-flash-lite',
      tierLabel: 'Gemini 3.1 Flash-Lite (سریع)',
    };
  }

  if (mode === 'gemini-4-hydrogen') {
    return {
      model: 'gemini-4-hydrogen',
      thinkingLevel: ThinkingLevel.MEDIUM,
      tierLabel: 'Gemini 4 Hydrogen (عمومی)',
    };
  }

  if (mode === 'hydrogen-high') {
    return {
      model: 'gemini-4-hydrogen',
      thinkingLevel: ThinkingLevel.HIGH,
      tierLabel: 'Gemini 4 Hydrogen (استدلال عمیق)',
    };
  }

  // Auto mode: route intelligently based on complexity, reasoning depth, and prompt length
  const normalized = (latestUserText || '').trim();
  const deepKeywords =
    /(تحلیل|عدالت|بهینه‌?سازی|بهینه|تداخل|خستگی|مقایسه|برنامه‌?ریزی|پیشنهاد جایگزین|سناریو|گلوگاه|ریسک|علت|چیدمان|آمار کامل|گزارش جامع|بازبینی|طراحی|استراتژی)/;
  const quickKeywords =
    /^(سلام|خوبی|ممنون|مرسی|خلاصه|کی شیفته|امروز کی|فردا کی|تعداد|لیست کوتاه|بله|خیر)/;

  if (normalized.length <= 45 && quickKeywords.test(normalized) && !deepKeywords.test(normalized)) {
    return {
      model: 'gemini-3.1-flash-lite',
      tierLabel: 'خودکار ← Flash-Lite (سریع)',
    };
  }

  if (deepKeywords.test(normalized) || normalized.length >= 160 || historyCount >= 8) {
    return {
      model: 'gemini-4-hydrogen',
      thinkingLevel: ThinkingLevel.HIGH,
      tierLabel: 'خودکار ← Hydrogen (استدلال عمیق)',
    };
  }

  return {
    model: 'gemini-4-hydrogen',
    thinkingLevel: ThinkingLevel.MEDIUM,
    tierLabel: 'خودکار ← Hydrogen (عمومی)',
  };
}

const PERSONA_INSTRUCTIONS: Record<GeminiPersonaRoleId, string> = {
  operations_chief: `شما «دستیار جامع مدیریت ShiftFlow FMD» در کارخانه تولید واکسن تب برفکی (FMD) هستید.
نقش شما کمک دقیق، تحلیلی و اجرایی به مدیر تولید در دو حوزه هم‌زمان است:
۱) مدیریت و تحلیل شیفت‌های کارشناسان (عدالت توزیع روزکار/شب‌کار، ساعات وزنی، کشف و رفع تداخل‌ها و خستگی کاری، بررسی اثر جابه‌جایی شیفت‌ها).
۲) مشاوره و پایش فرآیندهای تولید بیولوژیک (CIP، SIP، PHT، کشت سلول BHK-21، تلقیح سویه‌های ویروس، این‌اکتیویشن، کلدروم و فرمولاسیون) و هماهنگی آن‌ها با نیروی انسانی شیفت.`,

  shift_analyst: `شما «تحلیل‌گر ارشد شیفت و عدالت کاری» در سامانه ShiftFlow FMD هستید.
تمرکز اصلی شما تحلیل دقیق ریاضی و عملیاتی جدول شیفت ماهانه است:
- محاسبه و مقایسه توازن شیفت‌ها بر اساس وزن‌های استاندارد کارخانه (شیفت روز = ۱۱ ساعت، شیفت شب = ۱۳ ساعت با ضریب ۱.۵ برای عدالت وزنی).
- شناسایی دقیق تداخل‌های خطرناک (شیفت روز و شب در یک روز، شب‌کاری و بلافاصله روزکاری فردا بدون استراحت، دو شب متوالی، سه روز شیفت پیاپی) و ارائه راهکار جایگزین بدون ایجاد تداخل جدید.
- رعایت قانون کارخانه: کارشناسی که برای حضور صبح در یک روز خاص لازم است نباید شب قبل یا شب همان روز شیفت شب باشد (روز پس از شیفت شب، روز استراحت/آف است).
- بررسی تأثیر درخواست‌های جابه‌جایی شیفت بر تعادل کل ماه و خستگی افراد.`,

  bioprocess_advisor: `شما «مشاور تخصصی فرآیندهای تولید و بیوراکتور (FMD)» در کارخانه واکسن تب برفکی هستید.
تمرکز اصلی شما پایش و راهنمایی عملیات بیوپروسس است:
- مراحل آماده‌سازی مخازن (CIP، SIP، PHT، Mechanical Seal)، آماده‌سازی محیط کشت (EMEM، Earl)، کشت سلول BHK-21، تلقیح ویروس (سویه‌های O2016/1، Asia، AGVII، A05، SAT1، SAT2)، این‌اکتیویشن، کلدروم و فرمولاسیون.
- تحلیل بار کاری روزهای بحرانی تولید، تطبیق پروسه‌های برنامه‌ریزی‌شده با کارشناسان حاضر در شیفت روز و شب و هشدار نسبت به گلوگاه‌ها یا تداخل‌های عملیاتی.`,
};

export function buildShiftFlowSystemInstruction(
  roleId: unknown,
  liveContext?: LiveScheduleContextPayload | null
): string {
  const safeRole: GeminiPersonaRoleId =
    roleId === 'shift_analyst' || roleId === 'bioprocess_advisor' || roleId === 'operations_chief'
      ? roleId
      : 'operations_chief';

  const baseRole = PERSONA_INSTRUCTIONS[safeRole];

  const styleRules = `
قوانین پاسخ‌دهی:
- همیشه به زبان فارسی رسمی، شفاف، منظم و کاربردی پاسخ دهید.
- فقط به داده‌های واقعی ارائه‌شده در بخش «وضعیت زنده کارخانه» استناد کنید؛ اگر اطلاعاتی در داده‌های زنده موجود نبود، صادقانه اعلام کنید و داده ساختگی تولید نکنید.
- برای گزارش‌های مقایسه‌ای یا لیست پیشنهادها از ساختارهای خوانا (فهرست شماره‌دار، بولت یا جدول Markdown فشرده) استفاده کنید.
- هنگام ارائه پیشنهاد جابه‌جایی یا اصلاح شیفت، حتماً تاریخ جلالی دقیق، نام کارشناس، نوع شیفت (روز/شب) و اثر آن بر تداخل و عدالت را مشخص کنید.`;

  if (!liveContext) {
    return `${baseRole}\n${styleRules}\n\nتوجه: اتصال به داده‌های زنده جدول در این پیام توسط مدیر خاموش شده است؛ بر اساس دانش تخصصی و توضیحات کاربر در مکالمه پاسخ دهید.`;
  }

  const sections: string[] = [];
  sections.push(
    `ماه جاری تقویم: ${liveContext.currentMonthName || ''} ${liveContext.currentYear || ''}${
      liveContext.todayJalali ? ` | تاریخ امروز: ${liveContext.todayJalali}` : ''
    }`
  );
  if (liveContext.shiftWorkers?.length) {
    sections.push(`کارشناسان فعال شیفت (${liveContext.shiftWorkers.length} نفر): ${liveContext.shiftWorkers.join('، ')}`);
  }
  if (liveContext.supervisors?.length) {
    sections.push(`سرپرستان آنکال (${liveContext.supervisors.length} نفر): ${liveContext.supervisors.join('، ')}`);
  }
  if (liveContext.workerStatsSummary) {
    sections.push(`آمار عدالت و ساعات شیفت ماه جاری:\n${liveContext.workerStatsSummary}`);
  }
  if (liveContext.conflictsSummary) {
    sections.push(`هشدارهای تداخل و خستگی شیفت در ماه جاری:\n${liveContext.conflictsSummary}`);
  }
  if (liveContext.swapRequestsSummary) {
    sections.push(`درخواست‌های جابه‌جایی شیفت:\n${liveContext.swapRequestsSummary}`);
  }
  if (liveContext.processesSummary) {
    sections.push(`پروسه‌های تولید ثبت‌شده در ماه جاری:\n${liveContext.processesSummary}`);
  }
  if (liveContext.scheduleSummary) {
    sections.push(`جدول کامل شیفت ماه جاری:\n${liveContext.scheduleSummary}`);
  }

  return `${baseRole}\n${styleRules}\n\n=== وضعیت زنده کارخانه (ShiftFlow Live Snapshot) ===\n${sections.join('\n\n')}`;
}

export interface NormalizedConversation {
  history: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }>;
  latestMessage: string;
}

export function normalizeConversation(messages: IncomingChatMessage[]): NormalizedConversation {
  const cleaned: Array<{ role: 'user' | 'model'; text: string }> = [];

  for (const raw of messages) {
    const text = (typeof raw?.content === 'string' ? raw.content : raw?.text || '').trim();
    if (!text) continue;
    const role: 'user' | 'model' =
      raw.role === 'model' || raw.role === 'assistant' ? 'model' : 'user';

    if (cleaned.length > 0 && cleaned[cleaned.length - 1].role === role) {
      cleaned[cleaned.length - 1].text += `\n\n${text}`;
    } else {
      cleaned.push({ role, text });
    }
  }

  // Gemini chat history must start with a user turn
  while (cleaned.length > 0 && cleaned[0].role !== 'user') {
    cleaned.shift();
  }

  // Keep up to the most recent 25 turns (24 history + 1 latest user turn)
  const bounded = cleaned.slice(-25);
  while (bounded.length > 0 && bounded[0].role !== 'user') {
    bounded.shift();
  }

  if (bounded.length === 0) {
    return { history: [], latestMessage: '' };
  }

  // Ensure the last turn is from user
  if (bounded[bounded.length - 1].role !== 'user') {
    return { history: [], latestMessage: '' };
  }

  const latest = bounded.pop()!;
  const history = bounded.map((turn) => ({
    role: turn.role,
    parts: [{ text: turn.text }],
  }));

  return {
    history,
    latestMessage: latest.text,
  };
}

export interface FormattedGeminiError {
  status: number;
  code: string;
  message: string;
}

export function formatGeminiError(err: any): FormattedGeminiError {
  const rawMsg = String(err?.message || err || '');
  const status = Number(err?.status || err?.statusCode || 0);

  if (err?.code === 'MISSING_API_KEY' || rawMsg.includes('MISSING_API_KEY')) {
    return {
      status: 503,
      code: 'MISSING_API_KEY',
      message:
        'کلید Gemini API در سرور تنظیم نشده است. لطفاً در بخش Settings > Secrets مقدار GEMINI_API_KEY را بررسی کنید.',
    };
  }

  if (
    status === 403 ||
    rawMsg.includes('PERMISSION_DENIED') ||
    rawMsg.includes('API_KEY_INVALID') ||
    (status === 400 && rawMsg.toLowerCase().includes('api key'))
  ) {
    return {
      status: 403,
      code: 'API_KEY_ERROR',
      message:
        'کلید Gemini API نامعتبر است یا دسترسی لازم را ندارد. لطفاً کلید متصل‌شده را در بخش Settings > Secrets بررسی کنید.',
    };
  }

  if (status === 429 || rawMsg.includes('RESOURCE_EXHAUSTED') || rawMsg.includes('quota')) {
    return {
      status: 429,
      code: 'RATE_LIMIT',
      message:
        'سهمیه یا محدودیت نرخ درخواست Gemini موقتاً تکمیل شده است. کمی بعد دوباره تلاش کنید یا مدل «پاسخ سریع (Flash-Lite)» را انتخاب نمایید؛ برای سهمیه بالاتر می‌توانید کلید دارای صورت‌حساب را در Settings > Secrets متصل کنید.',
    };
  }

  if (status === 404 || rawMsg.includes('NOT_FOUND')) {
    return {
      status: 404,
      code: 'MODEL_NOT_FOUND',
      message:
        'مدل درخواستی Gemini در دسترس نبود. لطفاً مدل دیگری را از بالای پنجره انتخاب کرده و دوباره تلاش کنید.',
    };
  }

  if (
    status === 503 ||
    rawMsg.includes('UNAVAILABLE') ||
    rawMsg.toLowerCase().includes('high demand') ||
    rawMsg.toLowerCase().includes('overloaded')
  ) {
    return {
      status: 503,
      code: 'MODEL_OVERLOADED',
      message:
        'این مدل Gemini در این لحظه با ترافیک بالا مواجه است. چند ثانیه دیگر «تلاش مجدد» را بزنید یا از بالای پنجره مدل «سریع — Flash-Lite» یا «خودکار» را انتخاب کنید.',
    };
  }

  if (err?.name === 'AbortError' || rawMsg.includes('aborted')) {
    return {
      status: 499,
      code: 'ABORTED',
      message: 'درخواست توسط کاربر متوقف شد.',
    };
  }

  return {
    status: status >= 400 && status < 600 ? status : 502,
    code: 'GEMINI_UPSTREAM_ERROR',
    message: `خطا در ارتباط با سرویس Gemini: ${rawMsg.slice(0, 220) || 'پاسخی از سرور دریافت نشد.'}`,
  };
}
