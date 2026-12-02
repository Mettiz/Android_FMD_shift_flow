import {
  buildShiftFlowSystemInstruction,
  createGeminiClient,
  formatGeminiError,
  normalizeConversation,
  resolveGeminiModel,
} from '../../utils/geminiServer';

export default async function handler(req: any, res: any) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Cache-Control, Accept, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ code: 'METHOD_NOT_ALLOWED', message: 'فقط درخواست POST پشتیبانی می‌شود.' });
  }

  const { messages, modelMode, roleId, liveContext } = req.body || {};
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ code: 'INVALID_REQUEST', message: 'تاریخچه گفتگو ارسال نشده است.' });
  }

  const { history, latestMessage } = normalizeConversation(messages);
  if (!latestMessage) {
    return res.status(400).json({ code: 'EMPTY_MESSAGE', message: 'لطفاً پیام خود را وارد نمایید.' });
  }

  let ai;
  try {
    ai = createGeminiClient();
  } catch (err) {
    const formatted = formatGeminiError(err);
    return res.status(formatted.status).json(formatted);
  }

  const primary = resolveGeminiModel(modelMode, latestMessage, history.length);
  const systemInstruction = buildShiftFlowSystemInstruction(roleId, liveContext);

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');

  const writeEvent = (event: string, data: unknown) => {
    if (!res.writableEnded) {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  };

  const candidates = [primary];
  if ((!modelMode || modelMode === 'auto') && primary.model === 'gemini-4-hydrogen') {
    candidates.push({
      model: 'gemini-3.1-flash-lite',
      tierLabel: 'خودکار ← Flash-Lite (پشتیبان سریع)',
    });
  }

  let streamedAnyChunk = false;
  let lastErr: any = null;

  for (const cand of candidates) {
    writeEvent('meta', {
      model: cand.model,
      tierLabel: cand.tierLabel,
      roleId: roleId || 'operations_chief',
      timestamp: new Date().toISOString(),
    });
    try {
      const chat = ai.chats.create({
        model: cand.model,
        history,
        config: {
          systemInstruction,
          ...(cand.thinkingLevel ? { thinkingConfig: { thinkingLevel: cand.thinkingLevel } } : {}),
        },
      });
      const streamResponse = await chat.sendMessageStream({ message: latestMessage });
      for await (const chunk of streamResponse) {
        const textPart = chunk?.text;
        if (typeof textPart === 'string' && textPart.length > 0) {
          streamedAnyChunk = true;
          writeEvent('chunk', { text: textPart });
        }
      }
      if (streamedAnyChunk) {
        writeEvent('done', {
          model: cand.model,
          tierLabel: cand.tierLabel,
          timestamp: new Date().toISOString(),
        });
        if (!res.writableEnded) res.end();
        return;
      }
    } catch (err: any) {
      lastErr = err;
      const formatted = formatGeminiError(err);
      if (streamedAnyChunk || !(formatted.status >= 500 || formatted.code === 'MODEL_OVERLOADED')) {
        writeEvent('error', formatted);
        if (!res.writableEnded) res.end();
        return;
      }
    }
  }

  const formatted = formatGeminiError(lastErr || new Error('EMPTY_RESPONSE'));
  writeEvent('error', formatted);
  if (!res.writableEnded) res.end();
}
