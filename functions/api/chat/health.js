import { handleEdgeGeminiChat } from '../../../_geminiEdge.js';

export async function onRequest(context) {
  return handleEdgeGeminiChat(context.request, context.env, false);
}
