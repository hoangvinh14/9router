import { requireAccountingAdmin } from '@/lib/accounting/management-auth.js';
import { getInstalledAccountingServices } from '@/lib/accounting/installed-service.js';
import { keyManagementView } from '@/lib/accounting/key-management-view.js';
import { NextResponse } from "next/server";
import { deleteApiKey, getApiKeyById, updateApiKey } from "@/lib/localDb";
import { validateKeyAccessInput } from "@/shared/utils/keyAccess.js";

// GET /api/keys/[id] - Get single key
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const key = await getApiKeyById(id);
    if (!key) {
      return NextResponse.json({ error: "Key not found" }, { status: 404 });
    }
    return NextResponse.json({ key: keyManagementView(key) }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    console.log("Error fetching key:", error);
    return NextResponse.json({ error: "Failed to fetch key" }, { status: 500 });
  }
}

// PUT /api/keys/[id] - Update key
export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    const body = await request.json();
    const { isActive, access } = body;

    const existing = await getApiKeyById(id);
    if (!existing) {
      return NextResponse.json({ error: "Key not found" }, { status: 404 });
    }

    const updateData = {};
    if (isActive !== undefined) updateData.isActive = isActive;
    if (access !== undefined) {
      const checked = validateKeyAccessInput(access);
      if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });
      updateData.access = checked.value;
    }

    const updated = await updateApiKey(id, updateData);
    if (!updated) return NextResponse.json({ error: "Key not found" }, { status: 404 });

    return NextResponse.json({ key: keyManagementView(updated) }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    console.log("Error updating key:", error);
    return NextResponse.json({ error: "Failed to update key" }, { status: 500 });
  }
}

// DELETE /api/keys/[id] - Delete API key
export async function DELETE(request, { params }) {
  try {
    const { id } = await params;

    let deleted;
    try {
      deleted = await deleteApiKey(id);
    } catch (error) {
      if (error?.code !== "budget_key_delete_requires_retirement") throw error;
      const denied = await requireAccountingAdmin(request, true);
      if (denied) return denied;
      const { policy } = await getInstalledAccountingServices();
      deleted = policy.deleteAudited(id);
    }
    if (!deleted) {
      return NextResponse.json({ error: "Key not found" }, { status: 404 });
    }

    return NextResponse.json({ message: "Key deleted successfully" });
  } catch (error) {
    if (error?.code === "api_key_accounting_unavailable") {
      return NextResponse.json({ error: "Budget storage is unavailable. The key could not be deleted." }, { status: 503 });
    }
    if (error?.code === "api_key_accounting_conflict") {
      return NextResponse.json({ error: "Key changed. Refresh the list and try again." }, { status: 409 });
    }
    console.log("Error deleting key:", error);
    return NextResponse.json({ error: "Failed to delete key" }, { status: 500 });
  }
}
