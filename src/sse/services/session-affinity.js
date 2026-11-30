import { detectClientTool } from "open-sse/utils/clientDetector.js";
import { readAffinityThreadId } from "open-sse/utils/sessionManager.js";
import { getApiKeyByKey } from "@/lib/db/repos/apiKeysRepo.js";
import { affinityPinKey, replaceAffinityPin } from "@/lib/db/repos/session-affinity-repo.js";
import { isSessionAffinityProvider, SESSION_AFFINITY_PROVIDERS } from "@/shared/constants/session-affinity.js";
import { extractClientApiKey } from "./keyAccess.js";

export async function resolveSessionAffinity(provider, request, body) {
  if (!isSessionAffinityProvider(provider)) return null;
  const policy = SESSION_AFFINITY_PROVIDERS[provider];
  const endpoint = new URL(request.url).pathname.replace(/^\/api(?=\/v1\/)/, "");
  if (endpoint !== policy.endpoint) return null;
  const headers = Object.fromEntries(request.headers.entries());
  if (detectClientTool(headers, body) !== policy.client) return null;
  const threadId = readAffinityThreadId(policy.client, headers, body);
  if (!threadId) return null;
  const record = await getApiKeyByKey(extractClientApiKey(request));
  if (!record?.isActive) return null;
  const key = affinityPinKey(record.id, provider, threadId);
  return { key, replace: (generation, connectionId) => replaceAffinityPin(key, generation, connectionId) };
}
