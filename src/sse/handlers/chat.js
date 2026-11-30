import "open-sse/index.js";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { handleAntigravityQuotaError, clearAntigravityStrikes } from "../services/antigravityQuota.js";
import { getSettings } from "@/lib/localDb";
import { mergeWithDefaults } from "@/lib/db/repos/settingsRepo.js";
import { getModelInfo, getComboModels } from "../services/model.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { DEFAULT_HEADROOM_URL } from "@/lib/headroom/detect";
import { getTransform as getPxpipeTransform } from "@/lib/pxpipe/loader.js";
import { appendPxpipeEvent } from "@/lib/pxpipe/events.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { handleComboChat, handleFusionChat, detectRequiredCapabilities } from "open-sse/services/combo.js";
import { augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, getActiveAdapterStrategy } from "open-sse/services/capacityAdapter.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { detectFormatByEndpoint } from "open-sse/translator/formats.js";
import { resolveSessionIdentity } from "open-sse/utils/sessionManager.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { getKeyAccessContext, enforceKeyAccess, filterAdapterModels, isRequestedTargetAllowed } from "../services/keyAccess.js";
import { resolveSmartChoice } from "../services/systemoneRouter.js";
import { runOrdinaryAccountingRequest, accountingUnavailableResponse, selectedAccountingSecret } from "@/lib/accounting/request-boundary.js";
import { isBudgetChatEndpoint, supportsBudgetProvider } from "@/lib/accounting/profile-registry.js";
import { markAccountingResponse } from "open-sse/utils/accountingResponse.js";

const refuseCandidate = message => markAccountingResponse(accountingUnavailableResponse(message));
const extendBranch = (branch, target) => Object.freeze([...branch, target]);
const supportsAccountedCombo = strategy => ["fallback", "round-robin"].includes(strategy);

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
export async function handleChat(request, clientRawRequest = null) {
  return runOrdinaryAccountingRequest(request, () => routeChat(request, clientRawRequest, null));
}

// Internal candidate composition only. Public callers cannot select this entry
// or supply an identity, routing readers, or context factory through a request.
export async function handleAccountedChatCandidate(request, { identity, createContext }) {
  try {
    const pathname = new URL(request.url).pathname;
    if (request.method !== 'POST' || !isBudgetChatEndpoint(pathname) ||
        request.headers.has('anthropic-workspace-id') ||
        !identity.matchesSecret(selectedAccountingSecret(request))) return refuseCandidate();
    const view = await identity.captureRoute();
    const settings = mergeWithDefaults(view.reads.getSettingsData());
    return await routeChat(request, null, { view, settings, createContext, budgetAvailable: identity.budgetAvailable });
  } catch {
    return refuseCandidate();
  }
}

async function routeChat(request, clientRawRequest, candidate) {
  let body;
  try {
    body = await request.json();
  } catch {
    log.warn("CHAT", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  // Build clientRawRequest for logging (if not provided)
  if (!clientRawRequest) {
    const url = new URL(request.url);
    clientRawRequest = {
      endpoint: url.pathname,
      body,
      headers: Object.fromEntries(request.headers.entries())
    };
  }
  // Claude Code marks a 1M-context request as `<model>[1m]`; the marker matches
  // no combo, alias or provider/model pair, so it must not reach resolution.
  // The capability travels in the anthropic-beta header, forwarded as-is.
  const { model: modelStr, contextMarker } = stripModelContextMarker(body.model);
  if (contextMarker) body.model = modelStr;

  const session = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
  const sessionId = session?.sessionId || null;

  // Request summary is emitted as the unified "▶" line in chatCore (has fmt/thinking/account)

  // Log API key (masked)
  const authHeader = request.headers.get("Authorization");
  const apiKey = extractApiKey(request);
  if (authHeader && apiKey) {
    const masked = log.maskKey(apiKey);
    log.debug("AUTH", `API Key: ${masked}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = candidate ? candidate.settings : await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    }
    // The candidate already matched the owner-bound secret; the final SQLite
    // gate resolves that same secret again. Ordinary auth stays unchanged.
    const valid = candidate || await isValidApiKey(apiKey);
    if (!valid) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
    }
  }

  if (!modelStr) {
    log.warn("CHAT", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }

  // Per-key access control: a restricted key may call only its listed combos and
  // models. Checked once on the requested target, before bypass, combo expansion
  // and any credential lookup; an allowed combo grants the members it routes to.
  const keyAccess = candidate ? candidate.view.access : await getKeyAccessContext(request);
  if (candidate) {
    const { reads } = candidate.view;
    if (contextMarker || !await isRequestedTargetAllowed(keyAccess, modelStr, {
      getCombos: reads.getCombos,
      getComboModels: target => getComboModels(target, reads),
      getModelInfo: target => getModelInfo(target, reads),
    })) return refuseCandidate();
  } else {
    const keyAccessDenied = await enforceKeyAccess(keyAccess, modelStr);
    if (keyAccessDenied) return keyAccessDenied;
  }
  const branch = candidate ? Object.freeze([modelStr]) : null;
  const runSingle = (b, m, nextBranch = branch, requestedModel = null) =>
    handleSingleModelChat(b, m, clientRawRequest, request, apiKey, requestedModel, candidate, nextBranch);

  // Bypass naming/warmup requests before combo rotation to avoid wasting rotation slots
  const userAgent = request?.headers?.get("user-agent") || "";
  const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
  if (bypassResponse) return candidate ? refuseCandidate() : bypassResponse.response || bypassResponse;

  const requiredCapabilities = detectRequiredCapabilities(body);

  // Check if model is a combo (has multiple models with fallback)
  const comboModels = await getComboModels(modelStr, candidate?.view.reads);
  if (comboModels) {
    // Check for combo-specific strategy first, fallback to global
    const comboStrategies = settings.comboStrategies || {};
    const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
    const comboStrategy = comboSpecificStrategy || settings.comboStrategy || "fallback";
    const expanded = augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, settings);
    if (candidate && (!supportsAccountedCombo(comboStrategy) || expanded.some(m => !comboModels.includes(m)))) return refuseCandidate();
    const augmentedModels = candidate ? expanded : await filterAdapterModels(keyAccess, expanded, comboModels);
    const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

    if (comboStrategy === "fusion") {
      log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
      return handleFusionChat({
        body,
        models: comboModels,
        handleSingleModel: (b, m, isPanel) => {
          let cleanRawReq = clientRawRequest;
          if (isPanel && clientRawRequest) {
            const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
            cleanRawReq = { ...clientRawRequest, body: cleanBody };
          }
          return handleSingleModelChat(b, m, cleanRawReq, request, apiKey);
        },
        log,
        comboName: modelStr,
        judgeModel: comboStrategies[modelStr]?.judgeModel,
        tuning: comboStrategies[modelStr]?.fusionTuning,
      });
    }

    const comboStickyLimit = settings.comboStickyRoundRobinLimit;
    const comboCfg = comboStrategies[modelStr] || {};
    log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
    return handleComboChat({
      body,
      models: augmentedModels,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => runSingle(b, m, branch ? extendBranch(branch, m) : null),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy,
      comboStickyLimit,
      sessionId,
      smartPolicy: comboCfg.smartPolicy || "smart",
      sessionSticky: comboCfg.sessionSticky !== false,
      confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
      resolveSmartChoice: comboStrategy === "smart"
        ? (b, m) => resolveSmartChoice({
            body: b,
            models: m,
            routerModel: comboCfg.routerModel,
            log,
          })
        : null,
    });
  }

  // Single model request — may still switch to a capacity-adapter model if the
  // target lacks a capability the request needs (e.g. no vision, request has an image).
  // Native Codex input is validated against the accounted target's wire
  // contract. Generic modality detection must not reroute it before validation.
  if (candidate && ['/v1/responses', '/v1/responses/compact'].includes(clientRawRequest.endpoint) &&
      (await getModelInfo(modelStr, candidate.view.reads)).provider === 'codex') {
    return runSingle(body, modelStr);
  }
  const expanded = augmentModelsWithCapacityAdapter([modelStr], requiredCapabilities, settings);
  if (candidate && expanded.some(m => m !== modelStr)) return refuseCandidate();
  const soloAugmented = candidate ? expanded : await filterAdapterModels(keyAccess, expanded, [modelStr]);
  if (soloAugmented.length > 1) {
    const adapterAdded = soloAugmented.filter((m) => m !== modelStr);
    log.info("CHAT", `Capacity adapter for [${[...requiredCapabilities].join(",")}] on "${modelStr}" → trying ${soloAugmented.join(", ")}`);
    return handleComboChat({
      body,
      models: soloAugmented,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy: getActiveAdapterStrategy(requiredCapabilities, settings)
    });
  }

  return handleSingleModelChat(body, modelStr, clientRawRequest, request, apiKey,
    contextMarker ? `${modelStr.slice(modelStr.indexOf("/") + 1)}[${contextMarker}]` : null,
    candidate, branch, settings.sessionAffinityProviders);
}

/**
 * Handle single model chat request
 */
async function handleSingleModelChat(body, modelStr, clientRawRequest = null, request = null, apiKey = null, requestedModel = null, candidate = null, branch = null, affinityProviders = null) {
  if (candidate) {
    try {
      return await dispatchSingleModel(body, modelStr, clientRawRequest, request, apiKey, requestedModel, candidate, branch);
    } catch {
      // Combo catches thrown errors and would otherwise try a successor.
      return refuseCandidate();
    }
  }
  return dispatchSingleModel(body, modelStr, clientRawRequest, request, apiKey, requestedModel, null, null, affinityProviders);
}

// Opaque history and tool continuations belong to the account that produced them.
function textOnlyForAccountFallback(body) {
  if (body.tools || body.previous_response_id || body.thinking) return false;
  const input = body.input ?? body.messages;
  return typeof input === 'string' || Array.isArray(input) && input.every(message =>
    ['user', 'developer', 'system', 'assistant'].includes(message?.role) && typeof message.content === 'string' &&
    Object.keys(message).every(key => ['role', 'content'].includes(key)));
}

async function dispatchSingleModel(body, modelStr, clientRawRequest, request, apiKey, requestedModel, candidate, branch, affinityProviders) {
  if (candidate && (branch.length > 16 || new Set(branch).size !== branch.length)) return refuseCandidate();
  const modelInfo = await getModelInfo(modelStr, candidate?.view.reads);

  // If provider is null, this might be a combo name - check and handle
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr, candidate?.view.reads);
    if (comboModels) {
      const chatSettings = candidate ? candidate.settings : await getSettings();
      // Check for combo-specific strategy first, fallback to global
      const comboStrategies = chatSettings.comboStrategies || {};
      const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
      const comboStrategy = comboSpecificStrategy || chatSettings.comboStrategy || "fallback";
      const requiredCapabilities = detectRequiredCapabilities(body);
      // Nested combo (a combo member that is itself a combo): the access decision
      // was made on the outer target; only drop adapter models the key may not call.
      const keyAccess = candidate ? candidate.view.access : await getKeyAccessContext(request);
      const expanded = augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, chatSettings);
      if (candidate && (!supportsAccountedCombo(comboStrategy) || expanded.some(m => !comboModels.includes(m)))) return refuseCandidate();
      const augmentedModels = candidate ? expanded : await filterAdapterModels(keyAccess, expanded, comboModels);
      const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

      if (comboStrategy === "fusion") {
        log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
        return handleFusionChat({
          body,
          models: comboModels,
          handleSingleModel: (b, m, isPanel) => {
            let cleanRawReq = clientRawRequest;
            if (isPanel && clientRawRequest) {
              const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
              cleanRawReq = { ...clientRawRequest, body: cleanBody };
            }
            return handleSingleModelChat(b, m, cleanRawReq, request, apiKey);
          },
          log,
          comboName: modelStr,
          judgeModel: comboStrategies[modelStr]?.judgeModel,
          tuning: comboStrategies[modelStr]?.fusionTuning,
        });
      }

      const comboStickyLimit = chatSettings.comboStickyRoundRobinLimit;
      const comboCfg = comboStrategies[modelStr] || {};
      const nestedSession = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
      const nestedSessionId = nestedSession?.sessionId || null;
      log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
      return handleComboChat({
        body,
        models: augmentedModels,
        handleSingleModel: withCapacityAdapterStripping(
          (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, null, candidate, branch ? extendBranch(branch, m) : null),
          adapterAdded
        ),
        log,
        comboName: modelStr,
        comboStrategy,
        comboStickyLimit,
        sessionId: nestedSessionId,
        smartPolicy: comboCfg.smartPolicy || "smart",
        sessionSticky: comboCfg.sessionSticky !== false,
        confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
        resolveSmartChoice: comboStrategy === "smart"
          ? (b, m) => resolveSmartChoice({
              body: b,
              models: m,
              routerModel: comboCfg.routerModel,
              log,
            })
          : null,
      });
    }
    if (candidate) return refuseCandidate();
    log.warn("CHAT", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider, model } = modelInfo;
  let sessionAffinity;
  if (Array.isArray(affinityProviders) && affinityProviders.includes(provider)) {
    const { resolveSessionAffinity } = await import("../services/session-affinity.js");
    sessionAffinity = await resolveSessionAffinity(provider, request, body);
  }
  if (candidate && (!supportsBudgetProvider(clientRawRequest.endpoint, provider) ||
      (branch.length > 1 && provider === 'openai'))) return refuseCandidate();
  let routeProof = candidate ? await candidate.view.select(branch, { provider, model }) : null;

  // Routing shown in the unified "▶" line (client model → provider/model)

  // Extract userAgent from request
  const userAgent = request?.headers?.get("user-agent") || "";

  // Try with available accounts (fallback on errors)
  let isAccountSuccessor = false;
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;
  let lastHeaders = null;

  while (true) {
    const credentialOptions = { requestedModel: requestedModel || model };
    if (sessionAffinity) credentialOptions.sessionAffinity = sessionAffinity;
    if (candidate) {
      credentialOptions.accountedSettings = candidate.settings;
    }
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, credentialOptions);

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      if (candidate) return refuseCandidate("No eligible upstream account for budget accounting");
      if (credentials?.allRateLimited) {
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = HTTP_STATUS.SERVICE_UNAVAILABLE;
        log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        return unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman, lastHeaders);
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `No active credentials for provider: ${provider}`);
        return errorResponse(HTTP_STATUS.NOT_FOUND, `No active credentials for provider: ${provider}`);
      }
      log.warn("CHAT", "No more accounts available", { provider });
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable", lastHeaders);
    }

    const refreshedCredentials = candidate ? credentials : await checkAndRefreshToken(provider, credentials);

    // Ensure real project ID is available for providers that need it (P0 fix: cold miss)
    if ((provider === "antigravity" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
      const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
      if (pid) {
        refreshedCredentials.projectId = pid;
        // Persist to DB in background so subsequent requests have it immediately
        updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
      }
    }

    // Use shared chatCore
    const chatSettings = candidate ? candidate.settings : await getSettings();
    const providerThinking = (chatSettings.providerThinking || {})[provider] || null;
    const accounting = candidate ? await candidate.createContext({ routeProof, provider, model, credentials, settings: chatSettings, body }) : null;
    if (candidate && !accounting) {
      if (candidate.budgetAvailable && !candidate.budgetAvailable()) return refuseCandidate("API key budget exhausted or unavailable");
      request.signal.throwIfAborted();
      excludeConnectionIds.add(credentials.connectionId);
      continue;
    }
    const result = await handleChatCore({
      ...(candidate ? { accounting, isAccountSuccessor, allowAccountFallback: !isAccountSuccessor && textOnlyForAccountFallback(body) } : {}),
      ...(candidate && ['claude', 'codex'].includes(provider) ? {
        clientSignal: request.signal,
        async refreshAccounting(successorProof) {
          const { refreshAccountedOAuth } = await import('@/lib/accounting/oauth-refresh.js');
          const next = await refreshAccountedOAuth(provider, credentials, request.signal);
          const nextAccounting = await candidate.createContext({ routeProof: successorProof ?? routeProof,
            provider, model, credentials: next, settings: chatSettings, body });
          return { credentials: next, accounting: nextAccounting };
        },
      } : {}),
      body: { ...(candidate ? structuredClone(body) : body), model: `${provider}/${model}` },
      modelInfo: { provider, model },
      credentials: refreshedCredentials,
      log,
      clientRawRequest,
      connectionId: credentials.connectionId,
      userAgent,
      apiKey,
      ccFilterNaming: !!chatSettings.ccFilterNaming,
      rtkEnabled: !!chatSettings.rtkEnabled,
      headroomEnabled: !!chatSettings.headroomEnabled,
      headroomUrl: chatSettings.headroomUrl || DEFAULT_HEADROOM_URL,
      headroomCompressUserMessages: !!chatSettings.headroomCompressUserMessages,
      headroomTimeoutMs: chatSettings.headroomTimeoutMs,
      cavemanEnabled: !!chatSettings.cavemanEnabled,
      cavemanLevel: chatSettings.cavemanLevel || "full",
      ponytailEnabled: !!chatSettings.ponytailEnabled,
      ponytailLevel: chatSettings.ponytailLevel || "full",
      customPromptEnabled: !!chatSettings.customPromptEnabled,
      customPrompt: chatSettings.customPrompt || "",
      reaAllowEnabled: !!chatSettings.reaAllowEnabled,
      pxpipeEnabled: !!chatSettings.pxpipeEnabled,
      pxpipeMinChars: chatSettings.pxpipeMinChars,
      pxpipeTimeoutMs: chatSettings.pxpipeTimeoutMs,
      // Lazily warms the in-process module on first use; null when not installed (fail-open)
      pxpipeTransform: !candidate && chatSettings.pxpipeEnabled ? await getPxpipeTransform() : null,
      onPxpipeEvent: appendPxpipeEvent,
      providerThinking,
      // Per-provider user overrides (custom headers / connect timeout) from settings
      providerOverrides: (chatSettings.providerOverrides || {})[provider] || null,
      // Detect source format by endpoint + body
      sourceFormatOverride: candidate && clientRawRequest.endpoint === "/v1/chat/completions"
        ? "openai" : candidate && ["/v1/responses", "/v1/responses/compact"].includes(clientRawRequest.endpoint) ? "openai-responses"
        : request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null,
      refreshStoredCredentials: (provider === 'codex' || provider === 'claude') && refreshedCredentials.refreshToken
        ? async grant => {
            const { refreshStoredOAuth } = await import('../../lib/db/repos/connectionsRepo.js');
            return refreshStoredOAuth(provider, refreshedCredentials, grant);
          } : null,
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          ...newCreds,
          existingProviderSpecificData: credentials.providerSpecificData,
          testStatus: "active"
        });
      },
      onAffinitySuccess: credentials.affinityReplaceGeneration ? async () => {
        if (request.signal.aborted) return;
        try {
          await sessionAffinity.replace(credentials.affinityReplaceGeneration, credentials.connectionId);
        } catch {
          log.warn("CHAT", `${provider} | session affinity update failed`);
        }
      } : null,
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, model);
        // "Consecutive" strikes: a success clears the breaker for this pair.
        clearAntigravityStrikes(credentials.connectionId, model);
      }
    });

    // Accounting failures/refusals never become provider cooldown or implicit
    // next-account retries. A fresh owned successor requires explicit evidence.
    if (candidate) {
      if (result.accountFallbackProof && !isAccountSuccessor) {
        request.signal.throwIfAborted();
        excludeConnectionIds.add(credentials.connectionId);
        isAccountSuccessor = true;
        routeProof = result.accountFallbackProof;
        continue;
      }
      return markAccountingResponse(result.response);
    }
    if (result.accountingRefused) return markAccountingResponse(result.response);
    if (result.success) return result.response;

    // Antigravity 409/429: refresh live quota to get exact resetAt before locking
    let quotaResetMs = null;
    let resetsAtMs = result.resetsAtMs;
    if (provider === "antigravity" && (result.status === 409 || result.status === 429)) {
      quotaResetMs = await handleAntigravityQuotaError(
        credentials.connectionId, result.status, model,
        refreshedCredentials.accessToken, credentials.providerSpecificData
      );
      if (quotaResetMs) resetsAtMs = quotaResetMs;
    }

    // Exhausted Antigravity model is blocked only in RAM cache until upstream resetAt.
    // Do not persist a modelLock_* for this path.
    const shouldFallback = provider === "antigravity" && quotaResetMs
      ? true
      : (await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model, resetsAtMs)).shouldFallback;

    if (shouldFallback) {
      log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} UNAVAILABLE (${result.status}) → NEXT ACCOUNT`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      lastHeaders = upstreamResponseHeaders(result.response?.headers);
      continue;
    }

    return result.response;
  }
}
