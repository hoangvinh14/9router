import { createHash } from "node:crypto";
import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { keyAccessFromColumns, keyAccessToColumns } from "@/shared/utils/keyAccess.js";
import { KEY_ACCESS_UNRESTRICTED } from "@/shared/constants/keyAccess.js";
import { CURRENT_ACCOUNTING_MARKERS, assertNoAccountingMutation, readAccountingMarkers } from "../../accounting/mutation-barrier.js";
import { assertAccountingKeyActivationAllowed } from "../../accounting/node-key-policy.js";

import { unavailable } from "../../accounting/attempt-payload.js";
import { assertAccountingHealthy } from "../../accounting/process-state.js";

const visibleKey = "NOT EXISTS (SELECT 1 FROM kv WHERE scope = 'deletedApiKeys' AND key = apiKeys.id)";

function rowToKey(row) {
  if (!row) return null;
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    machineId: row.machineId,
    isActive: row.isActive === 1 || row.isActive === true,
    createdAt: row.createdAt,
    access: keyAccessFromColumns(row.accessRestricted, row.accessAllow),
  };
}

export async function getApiKeys({ includeDeleted = true } = {}) {
  const db = await getAdapter();
  const rows = db.all(`SELECT * FROM apiKeys ${includeDeleted ? "" : `WHERE ${visibleKey}`} ORDER BY createdAt ASC`);
  return rows.map(rowToKey);
}

export async function getApiKeyById(id) {
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM apiKeys WHERE id = ? AND ${visibleKey}`, [id]);
  return rowToKey(row);
}

// Used by the /v1 handlers to read the presented key's access settings.
export async function getApiKeyByKey(key) {
  if (!key) return null;
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM apiKeys WHERE key = ?`, [key]);
  return rowToKey(row);
}

export async function createApiKey(name, machineId) {
  if (!machineId) throw new Error("machineId is required");
  const db = await getAdapter();
  const { generateApiKeyWithMachine } = await import("@/shared/utils/apiKey");
  const result = generateApiKeyWithMachine(machineId);
  const apiKey = {
    id: uuidv4(),
    name,
    key: result.key,
    machineId,
    isActive: true,
    createdAt: new Date().toISOString(),
    access: { restricted: false, allow: [] },
  };
  const cols = keyAccessToColumns(KEY_ACCESS_UNRESTRICTED);
  db.run(
    `INSERT INTO apiKeys(id, key, name, machineId, isActive, createdAt, accessRestricted, accessAllow) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
    [apiKey.id, apiKey.key, apiKey.name, apiKey.machineId, 1, apiKey.createdAt, cols.accessRestricted, cols.accessAllow]
  );
  return apiKey;
}

export async function updateApiKey(id, data) {
  const db = await getAdapter();
  let result = null;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM apiKeys WHERE id = ? AND ${visibleKey}`, [id]);
    if (!row) return;
    const merged = { ...rowToKey(row), ...data };
    // Unqualified secret/machine rebinding is not authorized rotation. Keep
    // metadata/active/access behavior; exact policy/fingerprint checks remain at
    // inference admission. Enrolled-schema lifecycle needs dedicated D04 path.
    if (merged.key !== row.key || merged.machineId !== row.machineId) assertNoAccountingMutation(db);
    if (merged.isActive) assertAccountingKeyActivationAllowed(db, id);
    const cols = keyAccessToColumns(merged.access);
    db.run(
      `UPDATE apiKeys SET key = ?, name = ?, machineId = ?, isActive = ?, accessRestricted = ?, accessAllow = ? WHERE id = ?`,
      [merged.key, merged.name, merged.machineId, merged.isActive ? 1 : 0, cols.accessRestricted, cols.accessAllow, id]
    );
    result = rowToKey(db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]));
  });
  return result;
}

export async function deleteApiKey(id) {
  const db = await getAdapter();
  let deleted = false;
  db.transaction(() => {
    const row = db.get(`SELECT key FROM apiKeys WHERE id = ? AND ${visibleKey}`, [id]);
    if (!row) return;
    const markers = readAccountingMarkers(db);
    if (markers.length) {
      assertAccountingHealthy();
      if (markers.length !== CURRENT_ACCOUNTING_MARKERS.length || !CURRENT_ACCOUNTING_MARKERS.every(
        name => markers.some(marker => marker.name === name && marker.type === "table")
      )) throw unavailable();
      const fingerprint = createHash("sha256").update(row.key).digest("hex");
      const referenced = db.get(
        `SELECT 1 AS found FROM accounting_key_policy_v1 WHERE key_id = ? OR fingerprint = ?
         UNION ALL SELECT 1 FROM accounting_key_generations_v1 WHERE key_id = ? OR fingerprint = ?
         UNION ALL SELECT 1 FROM accounting_attempts_v1 WHERE key_id = ?
         UNION ALL SELECT 1 FROM accounting_admin_events_v1 WHERE key_id = ?
         LIMIT 1`,
        [id, fingerprint, id, fingerprint, id, id]
      );
      if (referenced) throw Object.assign(new Error("Budget key requires audited deletion"), {
        code: "budget_key_delete_requires_retirement",
      });
    }
    const res = db.run(`DELETE FROM apiKeys WHERE id = ?`, [id]);
    deleted = (res?.changes ?? 0) > 0;
  });
  return deleted;
}

export async function validateApiKey(key) {
  const db = await getAdapter();
  const row = db.get(`SELECT isActive FROM apiKeys WHERE key = ?`, [key]);
  if (!row) return false;
  return row.isActive === 1 || row.isActive === true;
}
