import { NextResponse } from "next/server";
import { getUsageStats } from "@/lib/usageDb";
import { usageQuery } from "@/lib/db/repos/overviewUsage.js";

export const dynamic = "force-dynamic";

export async function GET(request) {
  try {
    const query = usageQuery(request, "7d");
    if (!query) return NextResponse.json({ error: "Invalid usage scope or period" }, { status: 400 });
    const stats = await getUsageStats(query.period, query.scope);
    return NextResponse.json(stats);
  } catch (error) {
    console.error("[API] Failed to get usage stats:", error);
    return NextResponse.json({ error: "Failed to fetch usage stats" }, { status: 500 });
  }
}
