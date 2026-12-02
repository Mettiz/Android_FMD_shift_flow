export default function handler(req: any, res: any) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Cache-Control, Accept');
  if (req.method === 'OPTIONS') return res.status(204).end();
  return res.status(200).json({
    status: 'ok',
    chatEnabled: true,
    hasApiKey: Boolean(process.env.GEMINI_API_KEY?.trim()),
    platform: 'vercel',
    serverTime: new Date().toISOString(),
  });
}
