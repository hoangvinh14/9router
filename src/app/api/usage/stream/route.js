import { getUsageStats, statsEmitter, getActiveRequests } from "@/lib/usageDb";

import { usageQuery } from "@/lib/db/repos/overviewUsage.js";

export const dynamic = "force-dynamic";

export async function GET(request) {
  const query = usageQuery(request, "all");
  if (!query) return Response.json({ error: "Invalid usage scope or period" }, { status: 400 });
  if (query.scope) return streamOverview();

  const encoder = new TextEncoder();
  const state = { closed: false, keepalive: null, send: null, sendPending: null, cachedStats: null };

  const stream = new ReadableStream({
    async start(controller) {
      // Full stats refresh (heavy) + immediate lightweight push
      state.send = async () => {
        if (state.closed) return;
        try {
          // Push lightweight update immediately so UI reflects changes fast
          if (state.cachedStats) {
            const { activeRequests, recentRequests, errorProvider } = await getActiveRequests();
            const quickStats = { ...state.cachedStats, activeRequests, recentRequests, errorProvider };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(quickStats)}\n\n`));
          }
          // Then do full recalc and update cache
          const stats = await getUsageStats();
          state.cachedStats = stats;
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(stats)}\n\n`));
        } catch {
          state.closed = true;
          statsEmitter.off("update", state.send);
          statsEmitter.off("pending", state.sendPending);
          clearInterval(state.keepalive);
        }
      };

      // Lightweight push: only refresh activeRequests + recentRequests on pending changes
      state.sendPending = async () => {
        if (state.closed || !state.cachedStats) return;
        try {
          const { activeRequests, recentRequests, errorProvider } = await getActiveRequests();
          const stats = { ...state.cachedStats, activeRequests, recentRequests, errorProvider };
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(stats)}\n\n`));
        } catch {
          state.closed = true;
          statsEmitter.off("update", state.send);
          statsEmitter.off("pending", state.sendPending);
          clearInterval(state.keepalive);
        }
      };

      await state.send();

      statsEmitter.on("update", state.send);
      statsEmitter.on("pending", state.sendPending);

      state.keepalive = setInterval(() => {
        if (state.closed) { clearInterval(state.keepalive); return; }
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch {
          state.closed = true;
          clearInterval(state.keepalive);
        }
      }, 25000);
    },

    cancel() {
      state.closed = true;
      statsEmitter.off("update", state.send);
      statsEmitter.off("pending", state.sendPending);
      clearInterval(state.keepalive);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}


function streamOverview() {
  const encoder = new TextEncoder();
  let keepalive;
  let cleanup;
  const stream = new ReadableStream({
    start(controller) {
      const send = message => controller.enqueue(encoder.encode(message));
      const refresh = () => send("event: refresh\ndata: {}\n\n");
      const pending = async () => {
        try {
          const active = await getActiveRequests();
          if (cleanup) send(`data: ${JSON.stringify(active)}\n\n`);
        } catch { /* The client can reconnect after a cancelled or failed read. */ }
      };
      cleanup = () => {
        statsEmitter.off("update", refresh);
        statsEmitter.off("budget", refresh);
        statsEmitter.off("pending", pending);
        clearInterval(keepalive);
        cleanup = null;
      };
      statsEmitter.on("update", refresh);
      statsEmitter.on("budget", refresh);
      statsEmitter.on("pending", pending);
      send(": connected\n\n");
      keepalive = setInterval(refresh, 25000);
    },
    cancel() { cleanup?.(); },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
}
