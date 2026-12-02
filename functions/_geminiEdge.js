/**
 * Shared Cloudflare Edge Gemini Chat Handler (Zero-dependency, pure Web Fetch + Streams API)
 * Used by Cloudflare Pages Functions (/functions/api/chat/*).
 */

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

export const CHAT_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Cache-Control, Accept, Authorization',
  'Cache-Control': 'no-store, no-cache, must-revalidate',
};

const VALID_MODES = new Set([
  'auto',
  'hydrogen-high',
  'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
]);

const PERSONA_INSTRUCTIONS = {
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

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CHAT_CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
}

function resolveModel(requestedMode, latestUserText, turnCount) {
  const mode = typeof requestedMode === 'string' && VALID_MODES.has(requestedMode)
    ? requestedMode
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
      thinkingLevel: 'MEDIUM',
      tierLabel: 'Gemini 4 Hydrogen (عمومی)',
    };
  }
  if (mode === 'hydrogen-high') {
    return {
      model: 'gemini-4-hydrogen',
      thinkingLevel: 'HIGH',
      tierLabel: 'Gemini 4 Hydrogen (استدلال عمیق)',
    };
  }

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
  if (deepKeywords.test(normalized) || normalized.length >= 160 || turnCount >= 8) {
    return {
      model: 'gemini-4-hydrogen',
      thinkingLevel: 'HIGH',
      tierLabel: 'خودکار ← Hydrogen (استدلال عمیق)',
    };
  }
  return {
    model: 'gemini-4-hydrogen',
    thinkingLevel: 'MEDIUM',
    tierLabel: 'خودکار ← Hydrogen (عمومی)',
  };
}

function buildSystemInstruction(roleId, liveContext) {
  const safeRole = PERSONA_INSTRUCTIONS[roleId] ? roleId : 'operations_chief';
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

  const sections = [];
  sections.push(
    `ماه جاری تقویم: ${liveContext.currentMonthName || ''} ${liveContext.currentYear || ''}${
      liveContext.todayJalali ? ` | تاریخ امروز: ${liveContext.todayJalali}` : ''
    }`
  );
  if (Array.isArray(liveContext.shiftWorkers) && liveContext.shiftWorkers.length) {
    sections.push(`کارشناسان فعال شیفت (${liveContext.shiftWorkers.length} نفر): ${liveContext.shiftWorkers.join('، ')}`);
  }
  if (Array.isArray(liveContext.supervisors) && liveContext.supervisors.length) {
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

function normalizeContents(messages) {
  const cleaned = [];
  for (const raw of messages) {
    const text = (typeof raw?.content === 'string' ? raw.content : raw?.text || '').trim();
    if (!text) continue;
    const role = raw.role === 'model' || raw.role === 'assistant' ? 'model' : 'user';
    if (cleaned.length > 0 && cleaned[cleaned.length - 1].role === role) {
      cleaned[cleaned.length - 1].text += `\n\n${text}`;
    } else {
      cleaned.push({ role, text });
    }
  }
  while (cleaned.length > 0 && cleaned[0].role !== 'user') cleaned.shift();
  const bounded = cleaned.slice(-25);
  while (bounded.length > 0 && bounded[0].role !== 'user') bounded.shift();
  if (bounded.length === 0 || bounded[bounded.length - 1].role !== 'user') {
    return { contents: [], latestMessage: '' };
  }
  return {
    contents: bounded.map((t) => ({ role: t.role, parts: [{ text: t.text }] })),
    latestMessage: bounded[bounded.length - 1].text,
  };
}

function formatEdgeError(status, rawText) {
  const msg = String(rawText || '');
  if (status === 403 || msg.includes('PERMISSION_DENIED') || msg.includes('API_KEY_INVALID')) {
    return {
      status: 403,
      code: 'API_KEY_ERROR',
      message: 'کلید Gemini API نامعتبر است یا دسترسی لازم را ندارد. لطفاً مقدار GEMINI_API_KEY را در تنظیمات سرور بررسی کنید.',
    };
  }
  if (status === 429 || msg.includes('RESOURCE_EXHAUSTED') || msg.toLowerCase().includes('quota')) {
    return {
      status: 429,
      code: 'RATE_LIMIT',
      message: 'سهمیه یا محدودیت نرخ درخواست Gemini موقتاً تکمیل شده است. کمی بعد دوباره تلاش کنید یا مدل «سریع — Flash-Lite» را انتخاب نمایید.',
    };
  }
  if (status === 503 || msg.includes('UNAVAILABLE') || msg.toLowerCase().includes('high demand')) {
    return {
      status: 503,
      code: 'MODEL_OVERLOADED',
      message: 'این مدل Gemini در این لحظه با ترافیک بالا مواجه است. چند ثانیه دیگر «تلاش مجدد» را بزنید یا مدل «سریع — Flash-Lite» را انتخاب کنید.',
    };
  }
  if (status === 404 || msg.includes('NOT_FOUND')) {
    return {
      status: 404,
      code: 'MODEL_NOT_FOUND',
      message: 'مدل درخواستی Gemini در دسترس نبود. لطفاً مدل دیگری انتخاب کنید.',
    };
  }
  return {
    status: status >= 400 && status < 600 ? status : 502,
    code: 'GEMINI_UPSTREAM_ERROR',
    message: `خطا در ارتباط با سرویس Gemini (کد ${status || 502}). لطفاً دوباره تلاش کنید.`,
  };
}

function extractTextFromCandidate(payload) {
  const parts = payload?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  let out = '';
  for (const part of parts) {
    if (part && !part.thought && typeof part.text === 'string') {
      out += part.text;
    }
  }
  return out;
}

export async function handleEdgeGeminiChat(request, env, forceStream = false) {
  const url = new URL(request.url);

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CHAT_CORS_HEADERS });
  }

  const isHealth = url.pathname.endsWith('/health') || url.searchParams.get('action') === 'health';
  if (request.method === 'GET' && isHealth) {
    return jsonRes({
      status: 'ok',
      chatEnabled: true,
      hasApiKey: Boolean(env?.GEMINI_API_KEY && String(env.GEMINI_API_KEY).trim()),
      platform: 'cloudflare-edge',
      serverTime: new Date().toISOString(),
    });
  }

  if (request.method !== 'POST') {
    return jsonRes({ code: 'METHOD_NOT_ALLOWED', message: 'فقط درخواست POST پشتیبانی می‌شود.' }, 405);
  }

  const apiKey = env?.GEMINI_API_KEY ? String(env.GEMINI_API_KEY).trim() : '';
  if (!apiKey) {
    return jsonRes(
      {
        status: 503,
        code: 'MISSING_API_KEY',
        message:
          'متغیر GEMINI_API_KEY در تنظیمات سرور کلودفلر (Settings → Variables and Secrets) ثبت نشده است. پس از افزودن کلید و دیپلوی مجدد، چت‌بات فوراً فعال می‌شود.',
      },
      503
    );
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    return jsonRes({ code: 'INVALID_JSON', message: 'ساختار پیام ارسالی نامعتبر است.' }, 400);
  }

  const { messages, modelMode, roleId, liveContext } = body || {};
  if (!Array.isArray(messages) || messages.length === 0) {
    return jsonRes({ code: 'INVALID_REQUEST', message: 'تاریخچه گفتگو ارسال نشده است.' }, 400);
  }

  const { contents, latestMessage } = normalizeContents(messages);
  if (!latestMessage) {
    return jsonRes({ code: 'EMPTY_MESSAGE', message: 'لطفاً پیام خود را وارد نمایید.' }, 400);
  }

  const primary = resolveModel(modelMode, latestMessage, contents.length);
  const systemInstruction = buildSystemInstruction(roleId, liveContext);

  const candidates = [primary];
  if ((!modelMode || modelMode === 'auto') && primary.model === 'gemini-4-hydrogen') {
    candidates.push({
      model: 'gemini-3.1-flash-lite',
      tierLabel: 'خودکار ← Flash-Lite (پشتیبان سریع)',
    });
  }

  const buildRequestBody = (cand) => {
    const reqPayload = {
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents,
    };
    if (cand.thinkingLevel) {
      reqPayload.generationConfig = {
        thinkingConfig: { thinkingLevel: cand.thinkingLevel },
      };
    }
    return JSON.stringify(reqPayload);
  };

  const wantStream = forceStream || url.pathname.endsWith('/stream');

  if (!wantStream) {
    let lastErr = null;
    for (const cand of candidates) {
      try {
        const res = await fetch(`${GEMINI_API_BASE}/${cand.model}:generateContent`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
            'User-Agent': 'aistudio-build',
          },
          body: buildRequestBody(cand),
        });
        const rawText = await res.text();
        if (!res.ok) {
          lastErr = formatEdgeError(res.status, rawText);
          if (lastErr.status >= 500 || lastErr.code === 'MODEL_OVERLOADED') continue;
          return jsonRes(lastErr, lastErr.status);
        }
        const parsed = JSON.parse(rawText);
        const reply = extractTextFromCandidate(parsed).trim();
        if (!reply) {
          return jsonRes({ code: 'EMPTY_RESPONSE', message: 'پاسخی از مدل Gemini دریافت نشد.' }, 502);
        }
        return jsonRes({
          reply,
          modelUsed: cand.model,
          tierLabel: cand.tierLabel,
          timestamp: new Date().toISOString(),
        });
      } catch (err) {
        lastErr = formatEdgeError(502, err?.message || String(err));
      }
    }
    return jsonRes(lastErr || { code: 'GEMINI_UPSTREAM_ERROR', message: 'خطا در ارتباط با Gemini.' }, lastErr?.status || 502);
  }

  // Streaming SSE Response
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const sendEvent = (event, data) => {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };

      let streamedAnyChunk = false;
      let lastErr = null;

      for (const cand of candidates) {
        sendEvent('meta', {
          model: cand.model,
          tierLabel: cand.tierLabel,
          roleId: roleId || 'operations_chief',
          timestamp: new Date().toISOString(),
        });

        try {
          const upstream = await fetch(
            `${GEMINI_API_BASE}/${cand.model}:streamGenerateContent?alt=sse`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': apiKey,
                'User-Agent': 'aistudio-build',
              },
              body: buildRequestBody(cand),
            }
          );

          if (!upstream.ok || !upstream.body) {
            const errText = await upstream.text().catch(() => '');
            lastErr = formatEdgeError(upstream.status, errText);
            if (!streamedAnyChunk && (lastErr.status >= 500 || lastErr.code === 'MODEL_OVERLOADED')) {
              continue;
            }
            sendEvent('error', lastErr);
            controller.close();
            return;
          }

          const reader = upstream.body.getReader();
          const decoder = new TextDecoder('utf-8');
          let buf = '';

          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            const blocks = buf.split('\n\n');
            buf = blocks.pop() || '';
            for (const block of blocks) {
              const dataLines = block
                .split('\n')
                .filter((l) => l.startsWith('data:'))
                .map((l) => l.slice(5).trim());
              if (!dataLines.length) continue;
              const rawJson = dataLines.join('\n');
              if (rawJson === '[DONE]') continue;
              try {
                const parsed = JSON.parse(rawJson);
                const chunkText = extractTextFromCandidate(parsed);
                if (chunkText) {
                  streamedAnyChunk = true;
                  sendEvent('chunk', { text: chunkText });
                }
              } catch {
                // Ignore partial JSON frames
              }
            }
          }

          if (streamedAnyChunk) {
            sendEvent('done', {
              model: cand.model,
              tierLabel: cand.tierLabel,
              timestamp: new Date().toISOString(),
            });
            controller.close();
            return;
          }

          lastErr = {
            status: 502,
            code: 'EMPTY_RESPONSE',
            message: 'مدل Gemini پاسخ متنی برنگرداند. لطفاً دوباره تلاش کنید.',
          };
        } catch (err) {
          lastErr = formatEdgeError(502, err?.message || String(err));
          if (streamedAnyChunk) {
            sendEvent('error', lastErr);
            controller.close();
            return;
          }
        }
      }

      sendEvent(
        'error',
        lastErr || {
          status: 502,
          code: 'GEMINI_UPSTREAM_ERROR',
          message: 'خطا در برقراری ارتباط با سرویس Gemini.',
        }
      );
      controller.close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      ...CHAT_CORS_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}
