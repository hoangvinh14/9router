// Tailscale browser destinations only. HTTPS does not establish host trust or
// prevent the destination from redirecting. Preserve token-bearing URLs exactly.
export function validateTailscaleBrowserUrl(value) {
  if (typeof value !== "string" || !/^https:\/\/[^/?#]/i.test(value) || /[\s\u0000-\u001f\u007f\\]/u.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password || value.slice(value.indexOf("://") + 3).split(/[/?#]/, 1)[0].includes("@")) return null;
    return value;
  } catch { return null; }
}

// CLI stdout extraction stays restricted to the existing Tailscale login host.
// Don't accept a valid-looking prefix or a URL still arriving in another chunk.
export function extractTailscaleBrowserUrl(text, { login = false, final = false } = {}) {
  for (const match of text.matchAll(/https:\/\/[^\s]+/g)) {
    if (!final && match.index + match[0].length === text.length) continue;
    const candidate = validateTailscaleBrowserUrl(match[0]);
    if (!candidate) continue;
    const url = new URL(candidate);
    if (url.hostname !== "login.tailscale.com" || url.port || (login && !/^\/a\/[a-zA-Z0-9]+$/.test(url.pathname))) continue;
    return candidate;
  }
  return null;
}

export function openTailscaleBrowserUrl(value, open) {
  const url = validateTailscaleBrowserUrl(value);
  if (!url) return false;
  open(url, "tailscale_auth", "width=600,height=700,noopener,noreferrer");
  return true;
}
