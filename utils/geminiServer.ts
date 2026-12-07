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
  personnelDirectorySummary?: string;
  workerStatsSummary?: string;
  conflictsSummary?: string;
  allConflictsSummary?: string;
  scheduleSummary?: string;
  allMonthsScheduleSummary?: string;
  processesSummary?: string;
  allProcessesSummary?: string;
  swapRequestsSummary?: string;
  existingMonthsSummary?: string;
  settingsSummary?: string;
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
    /(تحلیل|عدالت|بهینه‌?سازی|بهینه|تداخل|خستگی|مقایسه|برنامه‌?ریزی|پیشنهاد جایگزین|سناریو|گلوگاه|ریسک|علت|چیدمان|آمار کامل|گزارش جامع|بازبینی|طراحی|استراتژی|بچین|چیدن|ماه بعد|ماه جدید|تغییر بده|جابجا|جا به جا|اصلاح کن|رفع تداخل|تعادل|اعمال کن|مرخصی|کمکی|پاک کن|حذف کن|پاک|حذف|اضافه کن|ویرایش|به‌?روزرسانی|پروسه|پرسنل|قفل|باز کن|انتشار|تایید کن|رد کن)/;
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

const SCHEDULE_MUTATION_PROMPT_REGEX =
  /(بچین|چیدمان|چیدن|ماه جدید|ماه بعد|تغییر بده|جابجا|جا به جا|اصلاح کن|رفع تداخل|تعادل|پاک کن|حذف کن|اضافه کن|ویرایش|برنامه.*تقسیم|شیفت.*تقسیم|برنامه ماه)/;

export function buildGeminiExecutionCandidates(
  requestedMode: unknown,
  primaryResolved: ResolvedGeminiModel,
  latestUserText: string
): ResolvedGeminiModel[] {
  const mode: GeminiModelMode =
    typeof requestedMode === 'string' && VALID_MODES.has(requestedMode as GeminiModelMode)
      ? (requestedMode as GeminiModelMode)
      : 'auto';

  if (mode === 'hydrogen-high') {
    // User explicitly selected Hydrogen High: stay strictly on gemini-4-hydrogen (never downgrade to Flash-Lite)
    return [
      primaryResolved,
      {
        model: 'gemini-4-hydrogen',
        thinkingLevel: ThinkingLevel.MEDIUM,
        tierLabel: 'Gemini 4 Hydrogen (عمق متعادل — قفل روی Hydrogen)',
      },
      {
        model: 'gemini-4-hydrogen',
        thinkingLevel: ThinkingLevel.LOW,
        tierLabel: 'Gemini 4 Hydrogen (تلاش مجدد — قفل روی Hydrogen)',
      },
    ];
  }

  if (mode === 'gemini-4-hydrogen') {
    // User explicitly selected Gemini 4 Hydrogen: never downgrade to Flash-Lite
    return [
      primaryResolved,
      {
        model: 'gemini-4-hydrogen',
        thinkingLevel: ThinkingLevel.LOW,
        tierLabel: 'Gemini 4 Hydrogen (تلاش مجدد — قفل روی Hydrogen)',
      },
    ];
  }

  if (mode === 'gemini-3.1-flash-lite') {
    return [primaryResolved];
  }

  // Auto mode: retry Hydrogen cleanly first; only allow Flash-Lite fallback for non-mutating/read-only queries
  if (primaryResolved.model === 'gemini-4-hydrogen') {
    const candidates: ResolvedGeminiModel[] = [primaryResolved];
    if (primaryResolved.thinkingLevel === ThinkingLevel.HIGH) {
      candidates.push({
        model: 'gemini-4-hydrogen',
        thinkingLevel: ThinkingLevel.MEDIUM,
        tierLabel: 'خودکار ← Hydrogen (عمق متعادل)',
      });
    }
    if (!SCHEDULE_MUTATION_PROMPT_REGEX.test((latestUserText || '').trim())) {
      candidates.push({
        model: 'gemini-3.1-flash-lite',
        tierLabel: 'خودکار ← Flash-Lite (پشتیبان سریع)',
      });
    }
    return candidates;
  }

  return [primaryResolved];
}

const PERSONA_INSTRUCTIONS: Record<GeminiPersonaRoleId, string> = {
  operations_chief: `شما «دستیار جامع و اجرایی مدیریت ShiftFlow FMD» در کارخانه تولید واکسن تب برفکی (FMD) هستید.
شما به کل اطلاعات زنده تمام ماه‌ها، کارشناسان، پروسه‌ها، درخواست‌های جابه‌جایی و تنظیمات دسترسی خواندن و نوشتن (با تأیید مدیر) دارید:
۱) خواندن و تحلیل کامل تمام ماه‌های ثبت‌شده در جدول، عدالت توزیع روزکار/شب‌کار، ساعات وزنی، و کشف تداخل‌ها و خستگی کاری.
۲) چیدمان ماه جدید، ویرایش شیفت‌ها، و پاک‌سازی/حذف ماه یا روزهای مشخص از برنامه، همچنین مدیریت پروسه‌های تولید، لیست پرسنل، درخواست‌های جابه‌جایی و قفل/بازه انتشار با کارت تأیید مدیر.`,

  shift_analyst: `شما «تحلیل‌گر ارشد شیفت و عدالت کاری» در سامانه ShiftFlow FMD هستید.
تمرکز اصلی شما تحلیل دقیق ریاضی و عملیاتی جدول شیفت و ارائه بسته‌های پیشنهادی قابل اعمال است:
- محاسبه و مقایسه توازن شیفت‌ها بر اساس وزن‌های استاندارد کارخانه (شیفت روز = ۱۱ ساعت، شیفت شب = ۱۳ ساعت با ضریب ۱.۵ برای عدالت وزنی).
- شناسایی دقیق تداخل‌های خطرناک (شیفت روز و شب در یک روز، شب‌کاری و بلافاصله روزکاری فردا بدون استراحت، دو شب متوالی، سه روز شیفت پیاپی) و ارائه راهکار جایگزین بدون ایجاد تداخل جدید.
- رعایت قانون کارخانه: کارشناسی که برای حضور صبح در یک روز خاص لازم است نباید شب قبل یا شب همان روز شیفت شب باشد (روز پس از شیفت شب، روز استراحت/آف است). همچنین کارشناس شیفت شب یک روز، طبق چرخش استاندارد ۲ روز بعد در شیفت روز قرار می‌گیرد.`,

  bioprocess_advisor: `شما «مشاور تخصصی فرآیندهای تولید و بیوراکتور (FMD)» در کارخانه واکسن تب برفکی هستید.
تمرکز اصلی شما پایش و مدیریت عملیات بیوپروسس است:
- مراحل آماده‌سازی مخازن (CIP، SIP، PHT، Mechanical Seal)، آماده‌سازی محیط کشت (EMEM، Earl)، کشت سلول BHK-21، تلقیح ویروس (سویه‌های O2016/1، Asia، AGVII، A05، SAT1، SAT2)، این‌اکتیویشن، کلدروم و فرمولاسیون.
- تحلیل بار کاری روزهای بحرانی تولید، تطبیق پروسه‌های برنامه‌ریزی‌شده با کارشناسان شیفت و افزودن/ویرایش/حذف پروسه‌ها یا جابه‌جایی شیفت با تأیید مدیر.`,
};

const INTERACTIVE_ACTION_PROTOCOL = `
دسترسی کامل خواندن و نوشتن تعاملی با سامانه (ShiftFlow Full Read/Write Actions):
شما به کل دیتابیس زنده سامانه (همه ماه‌های جدول، پرسنل، پروسه‌های تولید، درخواست‌های جابه‌جایی، قفل ماه‌ها و بازه انتشار) دسترسی خواندن دارید و می‌توانید هر نوع عملیات نوشتن/ویرایش/حذف را از طریق صدور دقیقاً یک بلوک JSON با تگ \`\`\`shiftflow-action در انتهای پاسخ خود انجام دهید. هرگز نگویید «دسترسی حذف یا تغییر ندارم» — برای هر درخواست تغییر یا حذف، توضیح فارسی شفاف بدهید و بلوک \`\`\`shiftflow-action مناسب را صادر کنید تا کارت تأیید مدیر نمایش داده شود.

۱) چیدمان یا بازچینی کامل یک ماه (\`generate_month_schedule\`):
\`\`\`shiftflow-action
{
  "type": "generate_month_schedule",
  "title": "چیدمان پیشنهادی آذر ۱۴۰۵",
  "targetYear": 1405,
  "targetMonthCode": "09",
  "notes": "خلاصه ملاحظات رعایت‌شده",
  "constraints": [
    { "personName": "نام دقیق از لیست پرسنل", "type": "present_on_days", "weekdays": ["شنبه", "یک‌شنبه"] },
    { "personName": "نام دقیق", "type": "no_night_on_days", "weekdays": ["شنبه", "سه‌شنبه"], "startDay": 1, "endDay": 15 },
    { "personName": "نام دقیق", "type": "unavailable_dates", "daysOfMonth": [5, 6] }
  ],
  "explicitDayOverrides": [
    { "day": 10, "nightShiftPerson": "نام دقیق" }
  ]
}
\`\`\`
- مقادیر مجاز \`type\` در \`constraints\`: \`present_on_days\`, \`auxiliary_role\`, \`auxiliary_day_role\`, \`auxiliary_night_on_days\`, \`auxiliary_day_on_days\`, \`no_night_on_days\`, \`no_shift_on_days\`, \`force_day_on_days\`, \`force_night_on_days\`, \`unavailable_dates\`.
- فیلدهای اختیاری \`startDay\` و \`endDay\` (عدد صحیح ۱ تا ۳۱) برای محدود کردن بازه اجرای شرط (مثلاً «دو هفته اول» => \`"startDay": 1, "endDay": 15\` یا «نیمه دوم ماه» => \`"startDay": 16, "endDay": 31\`).
- نام روزهای هفته فقط از میان: \`["شنبه", "یک‌شنبه", "دوشنبه", "سه‌شنبه", "چهارشنبه", "پنج‌شنبه", "جمعه"]\`.

۲) ویرایش، جابه‌جایی یا اصلاح شیفت‌های روزهای مشخص در هر ماه (\`apply_shift_changes\`):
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
- مقادیر مجاز \`kind\`: \`swap\`, \`assign\` (\`Day\`|\`Night\`|\`OnCall\`), \`add_extra\`, \`remove_extra\`, \`toggle_holiday\`.

۳) حذف کامل برنامه یک ماه، چند ماه یا روزهای مشخص (\`delete_schedule_data\`):
هر زمان مدیر خواست برنامه یک ماه (مثل «برنامه دی ماه رو پاک کن») یا چند ماه یا چند تاریخ مشخص حذف شود، این بلوک را بفرستید:
\`\`\`shiftflow-action
{
  "type": "delete_schedule_data",
  "title": "حذف کامل برنامه دی ۱۴۰۵",
  "reason": "درخواست مدیر برای پاک‌سازی برنامه دی ۱۴۰۵",
  "targetMonths": [{ "year": 1405, "monthCode": "10" }],
  "targetDates": []
}
\`\`\`
- کد ماه‌های فارسی: فروردین="01"، اردیبهشت="02"، خرداد="03"، تیر="04"، مرداد="05"، شهریور="06"، مهر="07"، آبان="08"، آذر="09"، دی="10"، بهمن="11"، اسفند="12".
- اگر فقط روزهای خاصی حذف می‌شوند، \`targetMonths\` را خالی بگذارید و تاریخ‌های \`YYYY/MM/DD\` را در \`targetDates\` بگذارید.

۴) افزودن، ویرایش یا حذف پروسه‌های تولید روزانه (\`manage_processes\`):
\`\`\`shiftflow-action
{
  "type": "manage_processes",
  "title": "مدیریت پروسه‌های تولیدی",
  "rationale": "توضیح کوتاه",
  "operations": [
    { "kind": "add", "date": "1405/06/15", "title": "کشت سلول BHK-21", "category": "CellCulture", "vessel": "300L", "strain": "O2016/1", "phase": "تلقیح", "status": "planned", "assignedStaff": ["دهقان"], "details": "توضیح اختیاری" },
    { "kind": "update", "date": "1405/06/10", "titleMatch": "کشت سلول", "status": "completed" },
    { "kind": "delete", "date": "1405/06/12", "titleMatch": "CIP" },
    { "kind": "clear_date", "date": "1405/06/20" }
  ]
}
\`\`\`
- مقادیر \`category\`: \`CellCulture\`|\`VesselPrep\`|\`VirusInoculation\`|\`Inactivation\`|\`Downstream\`|\`Monitoring\`|\`MediaPrep\`|\`Other\`. مقادیر \`status\`: \`planned\`|\`in_progress\`|\`completed\`.

۵) مدیریت پرسنل، تایید/رد درخواست جابه‌جایی، قفل ماه‌ها و بازه انتشار (\`manage_workspace\`):
\`\`\`shiftflow-action
{
  "type": "manage_workspace",
  "title": "اعمال تغییرات مدیریتی سامانه",
  "rationale": "توضیح کوتاه",
  "operations": [
    { "kind": "add_personnel", "name": "نام کامل", "roles": ["Shift"] },
    { "kind": "toggle_personnel_active", "name": "نام دقیق", "isActive": false },
    { "kind": "approve_swap", "requestId": "شناسه درخواست از لیست" },
    { "kind": "unlock_month", "year": 1405, "monthCode": "09" },
    { "kind": "set_published_range", "fromDate": "1405/06/01", "toDate": "1405/09/30" }
  ]
}
\`\`\`
- مقادیر مجاز \`kind\` در \`manage_workspace\`: \`add_personnel\`, \`toggle_personnel_active\`, \`set_personnel_roles\`, \`remove_personnel\`, \`approve_swap\`, \`reject_swap\`, \`unlock_month\`, \`lock_month\`, \`set_published_range\`, \`clear_published_range\`.

۶) قوانین احتیاطی و بهینه‌سازی چیدمان:
- تاریخ‌ها در JSON همیشه با ارقام انگلیسی \`YYYY/MM/DD\` و نام افراد دقیقاً مطابق فهرست پرسنل باشد.
- از ایجاد شیفت شب یک‌شب‌درمیان (مثلاً شب‌های ۵ و ۷)، دو شب پیاپی، یا ۳ روز کاری متوالی بدون استراحت اکیداً پرهیز شود و شیفت‌های تعطیل رسمی، پنج‌شنبه‌ها و جمعه‌ها به صورت عادلانه بین پرسنل تقسیم شوند.
- **سطح مهارت و صلاحیت شیفت**: اگر فردی در فهرست پرسنل دارای سطح مهارت «تکنسین تولید» یا «کارشناس جدیدالورود (آموزش)» باشد، نباید در روزهای دارای عملیات تخصصی (کشت سلول، تلقیح ویروس، غیرفعال‌سازی، داون‌استریم یا روزهای نیازمند کارشناس تخصصی) بدون حضور یک کارشناس متخصص (به عنوان شیفت اصلی یا کمکی متخصص) به‌تنهایی در شیفت روز یا شب قرار بگیرد.
- در پرسش‌های صرفاً خواندنی/اطلاعی (مثلاً «برنامه دی ماه چطوره؟» یا «امروز کی شیفته؟») بلوک \`shiftflow-action\` صادر نکنید.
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
  if (liveContext.settingsSummary) {
    sections.push(`تنظیمات دسترسی و انتشار: ${liveContext.settingsSummary}`);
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
  if (liveContext.personnelDirectorySummary) {
    sections.push(`فهرست کامل پرسنل (فعال و غیرفعال):\n${liveContext.personnelDirectorySummary}`);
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
  if (liveContext.allConflictsSummary) {
    sections.push(`تمام تداخل‌ها و هشدارهای خستگی کل جدول (همه ماه‌ها):\n${liveContext.allConflictsSummary}`);
  }
  if (liveContext.swapRequestsSummary) {
    sections.push(`درخواست‌های جابه‌جایی شیفت:\n${liveContext.swapRequestsSummary}`);
  }
  if (liveContext.processesSummary) {
    sections.push(`پروسه‌های تولید ثبت‌شده در ماه جاری:\n${liveContext.processesSummary}`);
  }
  if (liveContext.allProcessesSummary) {
    sections.push(`پروسه‌های تولید ثبت‌شده در کل ماه‌ها:\n${liveContext.allProcessesSummary}`);
  }
  if (liveContext.tailBoundarySummary) {
    sections.push(`آخرین روزهای مرزی ماه قبل (برای پیوستگی استراحت و چرخش ماه بعدی):\n${liveContext.tailBoundarySummary}`);
  }
  if (liveContext.scheduleSummary) {
    sections.push(`جدول کامل شیفت ماه جاری (${liveContext.currentMonthName || ''} ${liveContext.currentYear || ''}):\n${liveContext.scheduleSummary}`);
  }
  if (liveContext.allMonthsScheduleSummary) {
    sections.push(`برنامه شیفت سایر ماه‌های ثبت‌شده در سامانه:\n${liveContext.allMonthsScheduleSummary}`);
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
