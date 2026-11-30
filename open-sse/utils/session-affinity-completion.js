const MAX_FRAME_CHARS = 1024 * 1024;

export function observeAffinityStream(response, provider, onSuccess) {
  const decoder = new TextDecoder();
  let buffer = "";
  let frame = "";
  let finished = false;

  return new Response(response.body.pipeThrough(new TransformStream({
    async transform(chunk, controller) {
      if (!finished) {
        buffer += decoder.decode(chunk, { stream: true });
        let offset = 0;
        let newline;
        while (!finished && (newline = buffer.indexOf("\n", offset)) !== -1) {
          const line = buffer.slice(offset, newline).replace(/\r$/, "");
          offset = newline + 1;
          if (line) {
            frame += line + "\n";
            if (frame.length > MAX_FRAME_CHARS) finished = true;
            continue;
          }
          const fields = frame.split("\n");
          frame = "";
          const data = fields.filter(field => field.startsWith("data:")).map(field => field.slice(5).trimStart());
          if (data.length === 0) continue;
          let event;
          try { event = JSON.parse(data.join("\n")); } catch { continue; }
          const name = fields.find(field => field.startsWith("event:"))?.slice(6).trim();
          const type = event?.type;
          if (name && name !== type) continue;
          const success = provider === "anthropic"
            ? type === "message_stop"
            : type === "response.completed" && event.response?.status === "completed" && !event.response.error;
          if (success || type === "error" || type === "response.failed" || type === "response.incomplete") {
            finished = true;
            if (success) await onSuccess();
          }
        }
        buffer = finished ? "" : buffer.slice(offset);
        if (frame.length + buffer.length > MAX_FRAME_CHARS) {
          finished = true;
          buffer = "";
          frame = "";
        }
      }
      controller.enqueue(chunk);
    },
  })), { status: response.status, statusText: response.statusText, headers: response.headers });
}

export function isAffinityJsonSuccess(provider, body) {
  if (!body || body.error) return false;
  if (provider === "anthropic") {
    return body.type === "message" && Array.isArray(body.content) && typeof body.stop_reason === "string";
  }
  return body.object === "response" && body.status === "completed" && Array.isArray(body.output);
}
