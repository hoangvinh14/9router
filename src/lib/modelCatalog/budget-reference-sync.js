import { CODEX_SPEED_PRICING_URL, CODEX_USD_PRICING_URL, parseCodexFastReferences, parseCodexStandardReferences } from "../accounting/exact-money.js";
import { makeKv } from "../db/helpers/kvStore.js";
import { BUDGET_REFERENCE_SCOPE, CODEX_FAST_REFERENCE_PREFIX, codexFastReferenceKey, codexStandardReferenceKey } from "../pricing/constants.js";

const referencePricing = makeKv(BUDGET_REFERENCE_SCOPE);
const CODEX_FETCH_TIMEOUT_MS = 6_000;
const CODEX_RETRY_DELAY_MS = 30_000;

// The instrumentation and route can load separate bundles in the same process.
const syncKey = Symbol.for("9router.codexBudgetPricingSync");
const codexSync = globalThis[syncKey] ??= { standard: {}, fast: {} };

export async function syncBudgetReference(url, parse, {
  accept = "text/markdown", replacePrefix, timeoutMs = 60_000,
} = {}) {
  try {
    const response = await fetch(url, {
      headers: { accept }, redirect: "error", signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return false;
    const prices = parse(await response.text(), Date.now());
    await referencePricing.setMany(prices, { replacePrefix });
    return true;
  } catch {
    return false;
  }
}

function syncCodexReference(tier, onDemand = false) {
  const state = codexSync[tier];
  if (state.pending) return state.pending;
  if (onDemand && Date.now() < state.retryAfter) return false;

  const options = { timeoutMs: CODEX_FETCH_TIMEOUT_MS };
  state.retryAfter = Date.now() + CODEX_RETRY_DELAY_MS;
  const pending = tier === "standard"
    ? syncBudgetReference(CODEX_USD_PRICING_URL, parseCodexStandardReferences, { ...options, accept: "text/html" })
    : syncBudgetReference(CODEX_SPEED_PRICING_URL, parseCodexFastReferences, { ...options, replacePrefix: CODEX_FAST_REFERENCE_PREFIX });
  state.pending = pending.finally(() => { state.pending = null; });
  return state.pending;
}

export async function syncCodexBudgetReferences() {
  return (await Promise.all([syncCodexReference("standard"), syncCodexReference("fast")])).every(Boolean);
}

export async function ensureCodexFastReferences(model) {
  if (String(process.env.MODEL_CATALOG_SYNC || "").toLowerCase() === "off") return false;
  const keyByTier = { standard: codexStandardReferenceKey(model), fast: codexFastReferenceKey(model) };
  const ready = await Promise.all(Object.entries(keyByTier).map(async ([tier, key]) =>
    Boolean(await referencePricing.get(key)) || syncCodexReference(tier, true)));
  return ready.every(Boolean);
}
