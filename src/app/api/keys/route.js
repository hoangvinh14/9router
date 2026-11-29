import { requireAccountingAdmin } from "@/lib/accounting/management-auth.js";
import { keyManagementView } from '@/lib/accounting/key-management-view.js';
import { NextResponse } from "next/server";
import { getApiKeys, createApiKey } from "@/lib/localDb";
import { getConsistentMachineId } from "@/shared/utils/machineId";

export const dynamic = "force-dynamic";

// GET /api/keys - List API keys
export async function GET(request) {
  const budgetView = request && new URL(request.url).searchParams.get("view") === "budget";
  if (budgetView) {
    const denied = await requireAccountingAdmin(request);
    if (denied) return denied;
  }
  try {
    const keys = await getApiKeys({ includeDeleted: false });
    const view = budgetView ? keys.map(({ id, name, isActive }) => ({ id, name, isActive })) : keys.map(keyManagementView);
    return NextResponse.json({ keys: view }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    console.log("Error fetching keys:", error);
    return NextResponse.json({ error: "Failed to fetch keys" }, { status: 500 });
  }
}

// POST /api/keys - Create new API key
export async function POST(request) {
  try {
    const body = await request.json();
    const { name } = body;

    if (!name) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }

    // Always get machineId from server
    const machineId = await getConsistentMachineId();
    const apiKey = await createApiKey(name, machineId);

    return NextResponse.json({
      key: apiKey.key,
      name: apiKey.name,
      id: apiKey.id,
      machineId: apiKey.machineId,
    }, { status: 201 });
  } catch (error) {
    console.log("Error creating key:", error);
    return NextResponse.json({ error: "Failed to create key" }, { status: 500 });
  }
}
