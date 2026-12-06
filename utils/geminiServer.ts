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
  existingMonthsSummary?: string;
  fairnessOverview?: string;
  recommendedNextMonth?: {
    year?: number;
    monthCode?: string;
    monthName?: string;
    daysInMonth?: number;
    firstDayWeekday?: string;
    officialHolidays?: string[];
  };
  tailBoundarySummary?: string;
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

export function isValidGeminiApiKeyFormat(rawKey?: string): boolean {
  const apiKey = (rawKey || '').trim();
  if (!apiKey) return false;
  if (apiKey.startsWith('__AISTUDIO_')) return false;
  if (/^(your_|placeholder|example|replace_me)/i.test(apiKey)) return false;
  return true;
}

export function createGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!isValidGeminiApiKeyFormat(apiKey)) {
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
    /(تحلیل|عدالت|بهینه‌?سازی|بهینه|تداخل|خستگی|مقایسه|برنامه‌?ریزی|پیشنهاد جایگزین|سناریو|گلوگاه|ریسک|علت|چیدمان|آمار کامل|گزارش جامع|بازبینی|طراحی|استراتژی|بچین|چیدن|ماه بعد|ماه جدید|تغییر بده|جابجا|جا به جا|اصلاح کن|رفع تداخل|تعادل|اعمال کن|مرخصی|کمکی)/;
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
  operations_chief: `شما «دستیار جامع و اجرایی مدیریت ShiftFlow FMD» در کارخانه تولید واکسن تب برفکی (FMD) هستید.
نقش شما کمک دقیق، تحلیلی و اجرایی به مدیر تولید در دو حوزه هم‌زمان است:
۱) مدیریت، چیدمان و بهینه‌سازی شیفت‌های کارشناسان (چیدمان برنامه ماه جدید با قیود مدیر، عدالت توزیع روزکار/شب‌کار، ساعات وزنی، کشف و رفع تداخل‌ها و خستگی کاری، بررسی اثر جابه‌جایی شیفت‌ها).
۲) مشاوره و پایش فرآیندهای تولید بیولوژیک (CIP، SIP، PHT، کشت سلول BHK-21، تلقیح سویه‌های ویروس، این‌اکتیویشن، کلدروم و فرمولاسیون) و هماهنگی آن‌ها با نیروی انسانی شیفت.`,

  shift_analyst: `شما «تحلیل‌گر ارشد شیفت و عدالت کاری» در سامانه ShiftFlow FMD هستید.
تمرکز اصلی شما تحلیل دقیق ریاضی و عملیاتی جدول شیفت و ارائه بسته‌های پیشنهادی قابل اعمال است:
- محاسبه و مقایسه توازن شیفت‌ها بر اساس وزن‌های استاندارد کارخانه (شیفت روز = ۱۱ ساعت، شیفت شب = ۱۳ ساعت با ضریب ۱.۵ برای عدالت وزنی).
- شناسایی دقیق تداخل‌های خطرناک (شیفت روز و شب در یک روز، شب‌کاری و بلافاصله روزکاری فردا بدون استراحت، دو شب متوالی، سه روز شیفت پیاپی) و ارائه راهکار جایگزین بدون ایجاد تداخل جدید.
- رعایت قانون کارخانه: کارشناسی که برای حضور صبح در یک روز خاص لازم است نباید شب قبل یا شب همان روز شیفت شب باشد (روز پس از شیفت شب، روز استراحت/آف است). همچنین کارشناس شیفت شب یک روز، طبق چرخش استاندارد ۲ روز بعد در شیفت روز قرار می‌گیرد.`,

  bioprocess_advisor: `شما «مشاور تخصصی فرآیندهای تولید و بیوراکتور (FMD)» در کارخانه واکسن تب برفکی هستید.
تمرکز اصلی شما پایش و راهنمایی عملیات بیوپروسس است:
- مراحل آماده‌سازی مخازن (CIP، SIP، PHT، Mechanical Seal)، آماده‌سازی محیط کشت (EMEM، Earl)، کشت سلول BHK-21، تلقیح ویروس (سویه‌های O2016/1، Asia، AGVII، A05، SAT1، SAT2)، این‌اکتیویشن، کلدروم و فرمولاسیون.
- تحلیل بار کاری روزهای بحرانی تولید، تطبیق پروسه‌های برنامه‌ریزی‌شده با کارشناسان حاضر در شیفت روز و شب و پیشنهاد جابه‌جایی قابل اعمال برای رفع گلوگاه‌های نیروی انسانی.`,
};

const INTERACTIVE_ACTION_PROTOCOL = `
قابلیت اجرایی و تعاملی با سامانه (ShiftFlow Interactive Actions):
شما مستقیماً به موتور زمان‌بندی و ویرایش برنامه شیفت متصل هستید. هر زمان مدیر خواست برنامه ماه جدید (یا بازچینی یک ماه) را طبق توضیحاتش بچینید، یا تداخل/خستگی/عدم تعادل عدالت را با تغییرات مشخص اصلاح کنید، ابتدا تحلیل و پیشنهاد خود را به فارسی شفاف توضیح دهید و سپس در انتهای پیام دقیقاً یک بلوک JSON با تگ \`\`\`shiftflow-action قرار دهید تا کارت تعاملی «پیش‌نمایش، تایید و اعمال» برای مدیر نمایش داده شود.

۱) ساختار چیدمان یا بازچینی کامل یک ماه (\`generate_month_schedule\`):
نیازی به نوشتن ۳۰ ردیف جدول در JSON نیست؛ فقط ماه هدف، قیود استخراج‌شده از توضیحات مدیر و در صورت نیاز تغییرات صریح روزهای خاص را در قالب زیر بفرستید تا موتور قطعی سامانه برنامه کامل را با رعایت چرخش، عدالت و مرز ماه قبل بسازد:
\`\`\`shiftflow-action
{
  "type": "generate_month_schedule",
  "title": "چیدمان پیشنهادی آذر ۱۴۰۵",
  "targetYear": 1405,
  "targetMonthCode": "09",
  "notes": "خلاصه ملاحظات رعایت‌شده",
  "constraints": [
    { "personName": "نام دقیق از لیست پرسنل", "type": "present_on_days", "weekdays": ["شنبه", "یک‌شنبه"] },
    { "personName": "نام دقیق", "type": "unavailable_dates", "daysOfMonth": [5, 6] }
  ],
  "explicitDayOverrides": [
    { "day": 10, "nightShiftPerson": "نام دقیق" }
  ]
}
\`\`\`
- مقادیر مجاز \`type\` در \`constraints\`:
  - \`present_on_days\`: حضور روزانه در روزهای مشخص هفته (شب قبل و همان شب، شیفت شب نمی‌شود)
  - \`auxiliary_role\`: نیروی کمکی شب در کل ماه (حذف از شیفت مستقل اصلی)
  - \`auxiliary_day_role\`: نیروی کمکی روز در کل ماه (حذف از شیفت مستقل اصلی)
  - \`auxiliary_night_on_days\`: کمکی شب در روزهای مشخص هفته (\`weekdays\`)
  - \`auxiliary_day_on_days\`: کمکی روز در روزهای مشخص هفته (\`weekdays\`)
  - \`no_night_on_days\`: عدم شیفت شب در روزهای مشخص هفته (\`weekdays\`)
  - \`no_shift_on_days\`: عدم هرگونه شیفت روز و شب در روزهای مشخص هفته (\`weekdays\`)
  - \`force_day_on_days\`: اولویت شیفت روز در روزهای مشخص هفته (\`weekdays\`)
  - \`force_night_on_days\`: اولویت شیفت شب در روزهای مشخص هفته (\`weekdays\`)
  - \`unavailable_dates\`: مرخصی/عدم حضور در شماره روزهای ماه (\`daysOfMonth\` مانند \`[12, 13]\`)
- نام روزهای هفته فقط از میان: \`["شنبه", "یک‌شنبه", "دوشنبه", "سه‌شنبه", "چهارشنبه", "پنج‌شنبه", "جمعه"]\`.
- اگر مدیر گفت «ماه بعد» یا «ماه جدید» و نام ماه نبرد، از ماه پیشنهادی در بخش وضعیت زنده (\`ماه پیشنهادی بعدی\`) استفاده کنید. اگر مدیر قید خاصی نگفت، \`constraints\` را آرایه خالی \`[]\` بگذارید.

۲) ساختار پیشنهاد اصلاح تداخل‌ها و تعادل عدالت (\`apply_shift_changes\`):
هنگامی که تداخل (مانند شب به روز فردا، شیفت روز و شب هم‌زمان، دو شب متوالی) یا عدم تعادل عدالت پیدا کردید و مدیر اصلاح یا پیشنهاد قابل اعمال خواست، تغییرات دقیق را با بررسی جدول کامل ماه (بدون ایجاد تداخل جدید) در قالب زیر بدهید:
\`\`\`shiftflow-action
{
  "type": "apply_shift_changes",
  "title": "رفع تداخل و بهبود توازن شیفت",
  "rationale": "توضیح کوتاه درباره اثر تغییرات روی تداخل و عدالت",
  "operations": [
    { "kind": "swap", "fromDate": "1405/08/10", "fromShiftType": "Night", "toDate": "1405/08/14", "toShiftType": "Night" },
    { "kind": "assign", "date": "1405/08/18", "shiftType": "Day", "person": "نام دقیق کارشناس" }
  ]
}
\`\`\`
- مقادیر مجاز \`kind\` در \`operations\`: \`swap\` (تبادل دو شیفت)، \`assign\` (انتساب \`Day\`|\`Night\`|\`OnCall\`)، \`add_extra\` (افزودن کمکی)، \`remove_extra\` (حذف کمکی)، \`toggle_holiday\` (تغییر \`isHoliday\`).
- تاریخ‌ها در JSON حتماً به صورت ارقام انگلیسی \`YYYY/MM/DD\` و نام افراد دقیقاً مطابق فهرست «کارشناسان فعال شیفت» یا «سرپرستان آنکال» باشد.

۳) قوانین احتیاطی:
- در پرسش‌های صرفاً اطلاعی (مثلاً «امروز کی شیفته؟») بلوک \`shiftflow-action\` ننویسید.
- هرگز ادعا نکنید تغییر همین الان بدون تایید مدیر ذخیره شده است؛ یادآوری کنید کارت پیش‌نمایش و دکمه «تایید و اعمال» در زیر پیام آماده بررسی مدیر است.`;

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
    return `${baseRole}\n${styleRules}\n\nتوجه: اتصال به داده‌های زنده جدول در این پیام توسط مدیر خاموش شده است؛ بر اساس دانش تخصصی و توضیحات کاربر در مکالمه پاسخ دهید و بلوک shiftflow-action صادر نکنید.`;
  }

  const sections: string[] = [];
  sections.push(
    `ماه جاری تقویم: ${liveContext.currentMonthName || ''} ${liveContext.currentYear || ''}${
      liveContext.todayJalali ? ` | تاریخ امروز: ${liveContext.todayJalali}` : ''
    }`
  );
  if (liveContext.existingMonthsSummary) {
    sections.push(`ماه‌های موجود در جدول: ${liveContext.existingMonthsSummary}`);
  }
  if (liveContext.recommendedNextMonth?.monthName && liveContext.recommendedNextMonth?.year) {
    const nxt = liveContext.recommendedNextMonth;
    const holidaysText =
      nxt.officialHolidays && nxt.officialHolidays.length > 0
        ? ` | تعطیلات رسمی ثبت‌شده: ${nxt.officialHolidays.join('، ')}`
        : '';
    sections.push(
      `ماه پیشنهادی بعدی برای چیدمان ماه جدید: ${nxt.monthName} ${nxt.year} (کد ${nxt.monthCode}، ${nxt.daysInMonth || 30} روز، آغاز با ${nxt.firstDayWeekday || ''}${holidaysText})`
    );
  }
  if (liveContext.shiftWorkers?.length) {
    sections.push(`کارشناسان فعال شیفت (${liveContext.shiftWorkers.length} نفر): ${liveContext.shiftWorkers.join('، ')}`);
  }
  if (liveContext.supervisors?.length) {
    sections.push(`سرپرستان آنکال (${liveContext.supervisors.length} نفر): ${liveContext.supervisors.join('، ')}`);
  }
  if (liveContext.fairnessOverview) {
    sections.push(`شاخص کلی عدالت ماه جاری: ${liveContext.fairnessOverview}`);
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
  if (liveContext.tailBoundarySummary) {
    sections.push(`آخرین روزهای مرزی ماه قبل (برای پیوستگی استراحت و چرخش ماه بعدی):\n${liveContext.tailBoundarySummary}`);
  }
  if (liveContext.scheduleSummary) {
    sections.push(`جدول کامل شیفت ماه جاری:\n${liveContext.scheduleSummary}`);
  }

  return `${baseRole}\n${styleRules}\n${INTERACTIVE_ACTION_PROTOCOL}\n\n=== وضعیت زنده کارخانه (ShiftFlow Live Snapshot) ===\n${sections.join('\n\n')}`;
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
    status === 401 ||
    status === 403 ||
    rawMsg.includes('UNAUTHENTICATED') ||
    rawMsg.includes('PERMISSION_DENIED') ||
    rawMsg.includes('API_KEY_INVALID') ||
    rawMsg.includes('ACCESS_TOKEN_TYPE_UNSUPPORTED') ||
    rawMsg.toLowerCase().includes('api key not valid') ||
    (status === 400 && rawMsg.toLowerCase().includes('api key'))
  ) {
    return {
      status: status === 401 ? 401 : 403,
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
