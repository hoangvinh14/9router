import { createHash, randomUUID } from "node:crypto";
import { getAdapter } from "../driver.js";

const PIN_SCOPE = "sessionAffinityPins";
const CURSOR_SCOPE = "sessionAffinityCursors";
const TTL_MS = 2 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 1000;
const READ = "SELECT value FROM kv WHERE scope = ? AND key = ?";
const WRITE = "INSERT INTO kv(scope, key, value) VALUES (?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value";

export function affinityPinKey(apiKeyId, provider, threadId) {
  return createHash("sha256").update(JSON.stringify([apiKeyId, provider, threadId])).digest("hex");
}

function readPin(db, key, now) {
  const row = db.get(READ, [PIN_SCOPE, key]);
  if (!row) return null;
  const pin = JSON.parse(row.value);
  return pin.expiresAt > now ? pin : null;
}

export async function selectAffinityAccount(affinity, provider, eligible, modelUnsupported, firstAttempt) {
  if (!eligible.length) return null;
  const db = await getAdapter();
  return db.transaction(() => {
    const now = Date.now();
    const pin = readPin(db, affinity.key, now);
    if (pin) {
      if (eligible.some(connection => connection.id === pin.connectionId)) {
        db.run(WRITE, [PIN_SCOPE, affinity.key, JSON.stringify({ ...pin, expiresAt: now + TTL_MS })]);
        return { preferredId: pin.connectionId, generation: pin.generation };
      }
      const canReplace = !modelUnsupported.has(pin.connectionId) &&
        (firstAttempt || affinity.generation === pin.generation);
      return { generation: pin.generation, replaceGeneration: canReplace ? pin.generation : null };
    }
    if (!firstAttempt) return null;
    const cursorRow = db.get(READ, [CURSOR_SCOPE, provider]);
    const cursor = cursorRow ? JSON.parse(cursorRow.value) : {};
    const sorted = [...eligible].sort((a, b) => ((a.priority || 999) - (b.priority || 999)) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const next = sorted[(sorted.findIndex(connection => connection.id === cursor.connectionId) + 1) % sorted.length];
    let prunedAt = cursor.prunedAt || 0;
    if (now - prunedAt >= PRUNE_INTERVAL_MS) {
      const deleted = db.run(`DELETE FROM kv WHERE scope = ? AND key IN (
        SELECT key FROM kv WHERE scope = ? AND json_extract(value, '$.expiresAt') <= ? LIMIT 256
      )`, [PIN_SCOPE, PIN_SCOPE, now]);
      if (deleted.changes < 256) prunedAt = now;
    }
    db.run(WRITE, [CURSOR_SCOPE, provider, JSON.stringify({ connectionId: next.id, prunedAt })]);
    const generation = randomUUID();
    db.run(WRITE, [PIN_SCOPE, affinity.key, JSON.stringify({
      connectionId: next.id, generation, expiresAt: now + TTL_MS,
    })]);
    return { preferredId: next.id, generation };
  });
}

export async function replaceAffinityPin(key, generation, connectionId) {
  const db = await getAdapter();
  return db.transaction(() => {
    const now = Date.now();
    const pin = readPin(db, key, now);
    if (!pin || pin.generation !== generation) return false;
    db.run(WRITE, [PIN_SCOPE, key, JSON.stringify({ connectionId, generation: randomUUID(), expiresAt: now + TTL_MS })]);
    return true;
  });
}
