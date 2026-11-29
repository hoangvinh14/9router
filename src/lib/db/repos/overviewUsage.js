import { createHash } from "node:crypto";
import { budgetWindows } from "../../accounting/budget-windows.js";
import { createNodeAttemptLedger } from "../../accounting/node-attempt-ledger.js";
import { getAccountingAdapter } from "../driver.js";

const DAY = 86400000;
export const OVERVIEW_PERIODS = ["today", "24h", "7d", "30d", "60d", "all", "budget-week", "budget-month"];

export function usageQuery(request, fallback = "7d") {
  const params = new URL(request.url).searchParams;
  const period = params.get("period") || fallback;
  const scoped = params.get("scope") === "overview";
  const keyId = params.get("keyId") || null;
  if (!OVERVIEW_PERIODS.includes(period) || (!scoped && (keyId || period.startsWith("budget-"))) ||
      (keyId && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(keyId))) return null;
  return { period, scope: scoped ? { keyId } : null };
}

export function overviewWindow(period, now = new Date()) {
  const endAt = new Date(now.getTime() + 1).toISOString();
  if (period.startsWith("budget-")) {
    const windows = budgetWindows(now.toISOString());
    const { startAt, resetAt } = period === "budget-week" ? windows.weekly : windows.monthly;
    return { startAt, endAt: resetAt, timezone: windows.timezone };
  }
  const start = new Date(now);
  if (period === "24h") start.setTime(start.getTime() - DAY);
  else {
    start.setHours(0, 0, 0, 0);
    if (period === "all") start.setTime(0);
    else if (period !== "today") start.setDate(start.getDate() - parseInt(period, 10) + 1);
  }
  return { startAt: start.toISOString(), endAt };
}

const hash = value => createHash("sha256").update(value).digest("hex");

export async function readOverviewUsage(db, period, { keyId }, apiKeys) {
  const window = overviewWindow(period);
  let attempts = [];
  let budgetStatus = "available";
  let generations = false;
  try {
    const tables = db.all("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('accounting_attempts_v1', 'accounting_terminals_v1', 'accounting_key_generations_v1', 'accounting_key_policy_v1', 'accounting_admin_events_v1')");
    if (tables.length) {
      if (tables.length !== 5) throw new Error("Incomplete Budget schema");
      attempts = createNodeAttemptLedger(await getAccountingAdapter()).readOverviewUsage({ ...window, keyId });
      generations = true;
    }
  } catch {
    budgetStatus = "unavailable";
  }

  const keyById = new Map(apiKeys.map(key => [key.id, key]));
  const keyBySecret = new Map(apiKeys.filter(key => key.key).map(key => [key.key.trim(), key.id]));
  const attemptIds = new Set(attempts.map(attempt => attempt.attemptId));
  const history = db.all(`SELECT timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, tokens, status,
      CASE WHEN json_valid(meta) THEN json_extract(meta, '$.attemptId') END AS linkedAttemptId
      FROM usageHistory WHERE timestamp >= ? AND timestamp < ?`, [window.startAt, window.endAt])
    .flatMap(row => {
      const secret = row.apiKey?.trim();
      let identity = keyBySecret.get(secret);
      if (secret && !identity && generations) {
        identity = db.get("SELECT key_id FROM accounting_key_generations_v1 WHERE fingerprint = ?", [hash(secret)])?.key_id;
        keyBySecret.set(secret, identity ?? null);
      }
      if ((keyId && keyId !== identity) || attemptIds.has(row.linkedAttemptId)) return [];
      return [{ ...row, keyId: identity ?? null, bucketId: identity ?? (secret ? `historical-${hash(secret)}` : "local-no-key") }];
    });
  return { window, attempts, history, budgetStatus, keyById };
}

const promptCategories = new Set(["input", "cached", "cache_creation", "cache_creation_1h"]);
export function budgetUsageValues(attempt) {
  let promptTokens = 0, cachedTokens = 0, completionTokens = 0;
  for (const { category, count } of attempt.known) {
    if (promptCategories.has(category)) promptTokens += count;
    if (category === "cached") cachedTokens += count;
    if (category === "output") completionTokens += count;
  }
  return { requests: 1, promptTokens, cachedTokens, completionTokens, cost: Number(attempt.amountNanoUsd) / 1e9 };
}

export function addBudgetUsage(group, attempt, values) {
  const usage = group.budget ??= { amountNanoUsd: "0", requests: 0, promptTokens: 0, cachedTokens: 0,
    completionTokens: 0, unknownAttempts: 0, estimatedAttempts: 0, legacyAttempts: 0 };
  usage.amountNanoUsd = String(BigInt(usage.amountNanoUsd) + BigInt(attempt.amountNanoUsd));
  for (const field of ["requests", "promptTokens", "cachedTokens", "completionTokens"]) usage[field] += values[field];
  if (attempt.unknown.length || attempt.legacy) usage.unknownAttempts++;
  if (attempt.estimated.length) usage.estimatedAttempts++;
  if (attempt.legacy) usage.legacyAttempts++;
}

export function labelOverviewKeys(rows) {
  const names = new Map();
  for (const { keyName, apiKeyKey } of rows) {
    if (!names.has(keyName)) names.set(keyName, new Set());
    names.get(keyName).add(apiKeyKey);
  }
  for (const row of rows) {
    const ids = names.get(row.keyName);
    if (ids.size < 2) continue;
    let length = 6;
    while ([...ids].some(id => id !== row.apiKeyKey && id.slice(-length) === row.apiKeyKey.slice(-length))) length++;
    row.keyName += ` (${row.apiKeyKey.slice(-length)})`;
  }
}
