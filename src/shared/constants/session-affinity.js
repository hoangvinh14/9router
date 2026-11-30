export const SESSION_AFFINITY_PROVIDERS = Object.freeze({
  codex: { label: "Codex", endpoint: "/v1/responses", client: "codex" },
  anthropic: { label: "Anthropic", endpoint: "/v1/messages", client: "claude" },
});

export function isSessionAffinityProvider(id) {
  return typeof id === "string" && Object.hasOwn(SESSION_AFFINITY_PROVIDERS, id);
}
