import { handleChat, handleAccountedChatCandidate } from "@/sse/handlers/chat.js";
import { initTranslators } from "open-sse/translator/index.js";
import { routeBudgetChat } from "@/lib/accounting/budget-chat-route.js";

let initialized = false;

async function ensureInitialized() {
  if (!initialized) {
    await initTranslators();
    initialized = true;
  }
}

export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "*"
    }
  });
}

/**
 * POST /v1/responses/compact - Compact conversation context
 * Reuses the same handleChat pipeline, signals compact via body._compact
 */
export async function POST(request) {
  return routeBudgetChat(request, { initialize: ensureInitialized, handleChat: handleOrdinaryCompact, handleAccountedChatCandidate });
}

async function handleOrdinaryCompact(request) {
  let body;
  try { body = await request.json(); }
  catch { return Response.json({ error: { message: "Invalid JSON body" } }, { status: 400 }); }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ error: { message: "Invalid compact request" } }, { status: 400 });
  }
  body._compact = true;
  const newRequest = new Request(request.url, {
    method: "POST",
    headers: request.headers,
    signal: request.signal,
    body: JSON.stringify(body)
  });
  return await handleChat(newRequest);
}
