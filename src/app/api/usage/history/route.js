import { NextResponse } from "next/server";
import { getUsageStats } from "@/lib/usageDb";
import { usageQuery } from "@/lib/db/repos/overviewUsage.js";

export async function GET(request) {
  try {
    const query = usageQuery(request, "all");
    if (!query) return NextResponse.json({ error: "Invalid usage scope or period" }, { status: 400 });
    const stats = await getUsageStats(query.period, query.scope);
    return NextResponse.json(stats);
  } catch (error) {
    console.error("Error fetching usage stats:", error);
    return NextResponse.json({ error: "Failed to fetch usage stats" }, { status: 500 });
  }
}
