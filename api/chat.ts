import {
  buildShiftFlowSystemInstruction,
  createGeminiClient,
  formatGeminiError,
  normalizeConversation,
  resolveGeminiModel,
} from '../utils/geminiServer';

export default async function handler(req: any, res: any) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Cache-Control, Accept, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method === 'GET') {
    return res.status(200).json({
      status: 'ok',
      chatEnabled: true,
      hasApiKey: Boolean(process.env.GEMINI_API_KEY?.trim()),
      platform: 'vercel',
      serverTime: new Date().toISOString(),
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ code: 'METHOD_NOT_ALLOWED', message: 'فقط درخواست POST پشتیبانی می‌شود.' });
  }

  try {
    const { messages, modelMode, roleId, liveContext } = req.body || {};
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ code: 'INVALID_REQUEST', message: 'تاریخچه گفتگو ارسال نشده است.' });
    }
    const { history, latestMessage } = normalizeConversation(messages);
    if (!latestMessage) {
      return res.status(400).json({ code: 'EMPTY_MESSAGE', message: 'لطفاً پیام خود را وارد نمایید.' });
    }

    const ai = createGeminiClient();
    const primary = resolveGeminiModel(modelMode, latestMessage, history.length);
    const systemInstruction = buildShiftFlowSystemInstruction(roleId, liveContext);

    const candidates = [primary];
    if ((!modelMode || modelMode === 'auto') && primary.model === 'gemini-4-hydrogen') {
      candidates.push({
        model: 'gemini-3.1-flash-lite',
        tierLabel: 'خودکار ← Flash-Lite (پشتیبان سریع)',
      });
    }

    let lastErr: any = null;
    for (const cand of candidates) {
      try {
        const chat = ai.chats.create({
          model: cand.model,
          history,
          config: {
            systemInstruction,
            ...(cand.thinkingLevel ? { thinkingConfig: { thinkingLevel: cand.thinkingLevel } } : {}),
          },
        });
        const response = await chat.sendMessage({ message: latestMessage });
        const replyText = (response?.text || '').trim();
        if (!replyText) {
          return res.status(502).json({ code: 'EMPTY_RESPONSE', message: 'پاسخی از مدل Gemini دریافت نشد.' });
        }
        return res.status(200).json({
          reply: replyText,
          modelUsed: cand.model,
          tierLabel: cand.tierLabel,
          timestamp: new Date().toISOString(),
        });
      } catch (err: any) {
        lastErr = err;
        const formatted = formatGeminiError(err);
        if (!(formatted.status >= 500 || formatted.code === 'MODEL_OVERLOADED')) {
          throw err;
        }
      }
    }
    throw lastErr || new Error('Gemini request failed');
  } catch (err: any) {
    const formatted = formatGeminiError(err);
    return res.status(formatted.status).json(formatted);
  }
}
