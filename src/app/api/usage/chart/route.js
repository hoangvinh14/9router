import { NextResponse } from "next/server";
import { getChartData } from "@/lib/usageDb";
import { usageQuery } from "@/lib/db/repos/overviewUsage.js";

export async function GET(request) {
  try {
    const query = usageQuery(request, "7d");
    if (!query) return NextResponse.json({ error: "Invalid usage scope or period" }, { status: 400 });
    const data = await getChartData(query.period, query.scope);
    return NextResponse.json(data);
  } catch (error) {
    console.error("[API] Failed to get chart data:", error);
    return NextResponse.json({ error: "Failed to fetch chart data" }, { status: 500 });
  }
}
