import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

let tempDir;
let db;

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-api-key-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
});

afterEach(() => {
  global._dbAdapter?.instance?.close();
  delete global._dbAdapter;
  delete process.env.DATA_DIR;
});

describe("Usage stats API key attribution", () => {
  it("keeps API keys with the same masked prefix in separate buckets", async () => {
    const apiKeyA = "sk-machine-aaaaaa-11111111";
    const apiKeyB = "sk-machine-bbbbbb-22222222";

    await db.saveRequestUsage({
      provider: "openai",
      model: "gpt-4",
      connectionId: "c1",
      apiKey: apiKeyA,
      tokens: { prompt_tokens: 10, completion_tokens: 5 },
      endpoint: "/v1/chat",
      status: "ok",
    });

    await db.saveRequestUsage({
      provider: "openai",
      model: "gpt-4",
      connectionId: "c1",
      apiKey: apiKeyB,
      tokens: { prompt_tokens: 20, completion_tokens: 10 },
      endpoint: "/v1/chat",
      status: "ok",
    });

    const stats = await db.getUsageStats("24h");
    const apiKeyEntries = Object.values(stats.byApiKey);

    expect(apiKeyEntries).toHaveLength(2);

    expect(
      apiKeyEntries
        .map((entry) => entry.promptTokens)
        .sort((a, b) => a - b)
    ).toEqual([10, 20]);
  });

  it("uses stable IDs and suffixes only duplicate names in scoped Overview", async () => {
    const keys = await Promise.all(["Team", "Team", "Solo"].map(name => db.createApiKey(name, "machine-fixture")));
    for (const [index, apiKey] of keys.entries()) {
      await db.saveRequestUsage({ provider: "openai", model: "gpt-4", apiKey: apiKey.key,
        tokens: { prompt_tokens: index + 1, completion_tokens: 1 }, endpoint: "/v1/chat/completions" });
    }
    const stats = await db.getUsageStats("budget-week", {});
    const entries = Object.values(stats.byApiKey);
    expect(entries.map(row => row.keyId).sort()).toEqual(keys.map(key => key.id).sort());
    expect(entries.filter(row => row.keyName.startsWith("Team ("))).toHaveLength(2);
    expect(new Set(entries.map(row => row.keyName)).size).toBe(3);
    expect(entries.some(row => row.keyName === "Solo")).toBe(true);
    for (const key of keys) expect(JSON.stringify(stats)).not.toContain(key.key);
    const scope = { keyId: keys[1].id };
    await db.updateApiKey(keys[1].id, { name: "Renamed" });
    const scoped = await db.getUsageStats("budget-week", scope);
    expect(Object.values(scoped.byApiKey)).toMatchObject([{ keyId: keys[1].id, keyName: "Renamed", requests: 1 }]);
    const chart = await db.getChartData("budget-week", scope);
    expect(chart.points.reduce((total, row) => total + row.requests, 0)).toBe(scoped.totalRequests);
  });

});
