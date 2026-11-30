import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const directory = await mkdtemp(join(tmpdir(), "9router-affinity-"));
vi.stubEnv("DATA_DIR", directory);
const [{ getAdapter }, { getExecutor }, responses, messages, compact, settings, pinRepo] = await Promise.all([
  import("../../src/lib/db/driver.js"),
  import("../../open-sse/executors/index.js"),
  import("../../src/app/api/v1/responses/route.js"),
  import("../../src/app/api/v1/messages/route.js"),
  import("../../src/app/api/v1/responses/compact/route.js"),
  import("../../src/app/api/settings/route.js"),
  import("../../src/lib/db/repos/session-affinity-repo.js"),
]);

let db;
const calls = [];
const failures = new Map();
const stamp = new Date().toISOString();
const upstream = createServer(async (req, res) => {
  const account = req.url.slice(1);
  req.resume();
  calls.push(account);
  const failure = failures.get(account);
  if (failure === "quota") {
    res.writeHead(429, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: { message: "Rate limit exceeded" } }));
  }
  if (failure === "retry-once") {
    failures.delete(account);
    res.writeHead(502, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: { message: "Temporary edge error" } }));
  }
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const frame = (type, fields = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  if (account.startsWith("codex")) {
    frame("response.output_text.delta", { delta: "ok" });
    if (!failure) frame("response.completed", { response: { id: "resp_test", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1 } } });
  } else {
    frame("message_start", { message: { id: "msg_test", type: "message", role: "assistant", content: [], usage: { input_tokens: 1, output_tokens: 0 } } });
    frame("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok" } });
    if (!failure) {
      frame("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } });
      frame("message_stop");
    }
  }
  if (failure === "hold-stream") return;
  res.end();
});

beforeAll(async () => {
  db = await getAdapter();
  db.run("INSERT INTO apiKeys(id,key,isActive,createdAt) VALUES(?,?,1,?)", ["key-a", "session-fixture-key-a", stamp]);
  db.run("INSERT INTO apiKeys(id,key,isActive,createdAt) VALUES(?,?,1,?)", ["key-b", "session-fixture-key-b", stamp]);
  for (const provider of ["codex", "anthropic"]) {
    for (const [index, name] of ["a", "b"].entries()) {
      const id = `${provider}-${name}`;
      const data = provider === "codex" ? { accessToken: id } : { apiKey: id };
      db.run("INSERT INTO providerConnections(id,provider,authType,priority,isActive,data,createdAt,updatedAt) VALUES(?,?,?,?,1,?,?,?)",
        [id, provider, provider === "codex" ? "oauth" : "apikey", index + 1, JSON.stringify(data), stamp, stamp]);
    }
  }
  await new Promise((resolve, reject) => upstream.once("error", reject).listen(0, "127.0.0.1", resolve));
  for (const provider of ["codex", "anthropic"]) {
    vi.spyOn(getExecutor(provider), "buildUrl").mockImplementation((_model, _stream, _index, credentials) =>
      `http://127.0.0.1:${upstream.address().port}/${credentials.connectionId}`);
  }
});

afterAll(async () => {
  vi.restoreAllMocks();
  if (upstream.listening) {
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  }
  db?.close();
  await rm(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function patch(values) {
  return settings.PATCH(new Request("http://localhost/api/settings", {
    method: "PATCH", body: JSON.stringify(values),
  }));
}

async function dispatch(provider, thread, key = "a", options = {}) {
  const codex = provider === "codex";
  const model = options.model || (codex ? "cx/gpt-5.5" : "anthropic/claude-sonnet-4-20250514");
  const body = codex
    ? { model, stream: true, input: [{ role: "user", content: "same prompt" }] }
    : { model, stream: true, max_tokens: 16, messages: [{ role: "user", content: "same prompt" }] };
  const endpoint = options.compact ? "responses/compact" : codex ? "responses" : "messages";
  const headers = { authorization: `Bearer session-fixture-key-${key}`, "content-type": "application/json",
    "user-agent": options.userAgent || (codex ? "codex_cli_rs/0.172.0" : "claude-cli/2.1.332"),
  };
  if (thread) headers[codex ? "x-client-request-id" : "x-claude-code-session-id"] = thread;
  const handler = options.compact ? compact : codex ? responses : messages;
  return handler.POST(new Request(`http://localhost/v1/${endpoint}`, {
    method: "POST", headers, body: JSON.stringify(body), signal: options.signal,
  }));
}

async function send(provider, thread, key, options) {
  const response = await dispatch(provider, thread, key, options);
  return { status: response.status, text: await response.text() };
}

function pin(provider, thread, key = "a") {
  const row = db.get("SELECT value FROM kv WHERE scope = 'sessionAffinityPins' AND key = ?",
    [pinRepo.affinityPinKey(`key-${key}`, provider, thread)]);
  return row && JSON.parse(row.value);
}

it("persists separate settings and routes two interleaved sessions per provider", async () => {
  expect((await (await settings.GET()).json()).sessionAffinityProviders).toEqual([]);
  expect((await patch({ sessionAffinityProviders: ["unverified"] })).status).toBe(400);
  expect((await patch({ sessionAffinityProviders: "codex" })).status).toBe(400);
  expect((await patch({ sessionAffinityProviders: ["codex", "codex"] })).status).toBe(400);
  expect((await patch({ sessionAffinityProviders: ["codex", "anthropic"] })).status).toBe(200);
  const providerStrategies = { codex: { fallbackStrategy: "fill-first" } };
  expect((await patch({ fallbackStrategy: "fill-first", providerStrategies })).status).toBe(200);
  expect(await (await settings.GET()).json()).toMatchObject({
    sessionAffinityProviders: ["codex", "anthropic"], providerStrategies,
  });
  for (const provider of ["codex", "anthropic"]) {
    const offset = calls.length;
    const simultaneous = await Promise.all([send(provider, "first"), send(provider, "first")]);
    for (const result of simultaneous) expect(result.status, result.text).toBe(200);
    for (let round = 0; round < 4; round++) {
      expect((await send(provider, "second")).status).toBe(200);
      expect((await send(provider, "first")).status).toBe(200);
    }
    expect(calls.slice(offset)).toEqual([
      `${provider}-a`, `${provider}-a`, ...Array.from({ length: 4 }, () => [`${provider}-b`, `${provider}-a`]).flat(),
    ]);
    expect((await send(provider, "first", "b")).status).toBe(200);
    expect(pin(provider, "first", "b").generation).not.toBe(pin(provider, "first").generation);
  }
  expect(pin("codex", "first").connectionId).toBe("codex-a");
  expect(pin("anthropic", "first").connectionId).toBe("anthropic-a");
  const pinCount = db.get("SELECT COUNT(*) AS n FROM kv WHERE scope = 'sessionAffinityPins'").n;
  expect((await send("anthropic", null)).status).toBe(200);
  expect((await send("anthropic", "x".repeat(257))).status).toBe(200);
  expect((await send("codex", "other-client", "a", { userAgent: "integration-client/1.0" })).status).toBe(200);
  expect((await send("anthropic", "invalid-key", "unknown")).status).toBe(401);
  expect(db.get("SELECT COUNT(*) AS n FROM kv WHERE scope = 'sessionAffinityPins'").n).toBe(pinCount);
  expect((await patch({ sessionAffinityProviders: ["anthropic"] })).status).toBe(200);
  expect((await (await settings.GET()).json()).providerStrategies).toEqual(providerStrategies);
  expect((await send("codex", "disabled")).status).toBe(200);
  expect(pin("codex", "disabled")).toBeUndefined();
});

it("retains the pinned account after a successful transport retry", async () => {
  expect((await patch({ sessionAffinityProviders: ["codex", "anthropic"] })).status).toBe(200);
  const initial = pin("codex", "first");
  failures.set(initial.connectionId, "retry-once");
  const offset = calls.length;
  const result = await send("codex", "first");
  expect(result.status, result.text).toBe(200);
  expect(calls.slice(offset)).toEqual([initial.connectionId, initial.connectionId]);
  expect(pin("codex", "first").generation).toBe(initial.generation);
}, 15000);

it("leaves the affinity store unchanged for combo and compact requests", async () => {
  db.run("INSERT INTO combos(id,name,models,createdAt,updatedAt) VALUES(?,?,?,?,?)",
    ["fixture-combo", "fixture-combo", JSON.stringify(["cx/gpt-5.5"]), stamp, stamp]);
  const readStore = () => db.all("SELECT * FROM kv WHERE scope IN ('sessionAffinityPins','sessionAffinityCursors') ORDER BY scope,key");
  const before = readStore();
  const combo = await send("codex", "excluded-combo", "a", { model: "fixture-combo" });
  expect(combo.status, combo.text).toBe(200);
  const result = await send("codex", "excluded-compact", "a", { compact: true });
  expect(result.status, result.text).toBe(200);
  expect(readStore()).toEqual(before);
});

it("waits for a replacement terminal and keeps the replacement after recovery", async () => {
  await patch({ sessionAffinityProviders: ["codex", "anthropic"] });
  for (const provider of ["codex", "anthropic"]) {
    const initial = pin(provider, "first");
    const successor = `${provider}-b`;
    failures.set(initial.connectionId, "quota");
    failures.set(successor, "incomplete");
    let offset = calls.length;
    await send(provider, "first");
    expect(calls.slice(offset)).toEqual([initial.connectionId, successor]);
    expect(pin(provider, "first").generation).toBe(initial.generation);
    failures.set(successor, "hold-stream");
    const abort = new AbortController();
    offset = calls.length;
    const response = await dispatch(provider, "first", "a", { signal: abort.signal });
    const reader = response.body.getReader();
    try {
      expect((await reader.read()).done).toBe(false);
    } finally {
      abort.abort();
      await reader.cancel();
    }
    expect(calls.slice(offset)).toEqual([successor]);
    expect(pin(provider, "first").generation).toBe(initial.generation);
    failures.delete(successor);
    const replacement = await send(provider, "first");
    expect(replacement.status, replacement.text).toBe(200);
    expect(pin(provider, "first").connectionId).toBe(successor);
    failures.clear();
    db.run("UPDATE providerConnections SET data = ? WHERE id = ?", [JSON.stringify(
      provider === "codex" ? { accessToken: initial.connectionId } : { apiKey: initial.connectionId },
    ), initial.connectionId]);
    offset = calls.length;
    await send(provider, "first");
    expect(calls.slice(offset)).toEqual([successor]);
  }
});

it("reuses persisted state in a fresh process and rejects stale generations after expiry", async () => {
  const stored = pin("codex", "first");
  const probe = `
    import assert from "node:assert/strict";
    import { getAdapter } from "./src/lib/db/driver.js";
    import { getSettings } from "./src/lib/db/repos/settingsRepo.js";
    import { affinityPinKey, selectAffinityAccount } from "./src/lib/db/repos/session-affinity-repo.js";

    const key = affinityPinKey("key-a", "codex", "first");
    const pool = [{ id: "codex-a", priority: 1 }, { id: "codex-b", priority: 2 }];
    try {
      const selection = await selectAffinityAccount({ key }, "codex", pool, new Set(), true);
      assert.deepEqual(selection, { preferredId: process.argv[1], generation: process.argv[2] });
      assert.deepEqual((await getSettings()).sessionAffinityProviders, ["codex", "anthropic"]);
    } finally {
      (await getAdapter()).close();
    }
  `;
  await promisify(execFile)(process.execPath, [
    "--input-type=module", "-e", probe, stored.connectionId, stored.generation,
  ], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    env: { ...process.env, DATA_DIR: directory },
    timeout: 10000,
  });

  const key = pinRepo.affinityPinKey("key-a", "codex", "new-ttl-thread");
  const first = { key };
  const eligible = [{ id: "codex-b", priority: 2 }, { id: "codex-a", priority: 1 }];
  const modelUnsupported = new Set();
  const start = Date.now();
  const ttl = 2 * 60 * 60 * 1000;
  const now = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    const original = await pinRepo.selectAffinityAccount(first, "codex", eligible, modelUnsupported, true);
    now.mockReturnValue(start + ttl - 1);
    const refreshed = await pinRepo.selectAffinityAccount(first, "codex", eligible, modelUnsupported, true);
    expect(refreshed).toEqual(original);
    now.mockReturnValue(start + 2 * ttl - 1);
    expect(await pinRepo.selectAffinityAccount({ key, generation: original.generation }, "codex", eligible, modelUnsupported, false)).toBeNull();
    const next = await pinRepo.selectAffinityAccount(first, "codex", eligible, modelUnsupported, true);
    expect(next.preferredId).not.toBe(original.preferredId);
    expect(await pinRepo.replaceAffinityPin(key, original.generation, original.preferredId)).toBe(false);
    expect(await pinRepo.replaceAffinityPin(key, next.generation, original.preferredId)).toBe(true);
    expect(await pinRepo.replaceAffinityPin(key, next.generation, next.preferredId)).toBe(false);
  } finally {
    now.mockRestore();
  }
}, 15000);
