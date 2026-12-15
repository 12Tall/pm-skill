export function validateModelPreflight(params) {
  if (!params || typeof params !== "object") {
    return { status: "invalid", error: "params must be an object" };
  }
  const { provider, model, credentialConfigured, quotaStatus } = params;
  if (
    typeof provider !== "string" ||
    provider.trim().length === 0 ||
    typeof model !== "string" ||
    model.trim().length === 0
  ) {
    return { status: "invalid", error: "provider and model must be non-empty strings" };
  }
  if (typeof credentialConfigured !== "boolean") {
    return { status: "invalid", error: "credentialConfigured must be a boolean" };
  }
  const validQuotaStatuses = new Set([
    "ok",
    "ready",
    "available",
    "exhausted",
    "timeout",
  ]);
  if (quotaStatus !== undefined && !validQuotaStatuses.has(quotaStatus)) {
    return { status: "invalid", error: "quotaStatus is invalid" };
  }
  if (!credentialConfigured) {
    return { status: "unauthenticated", error: "credential not configured" };
  }
  if (quotaStatus === "exhausted") {
    return { status: "quota_exhausted", error: "model quota exhausted or 429 received" };
  }
  if (quotaStatus === "timeout") {
    return { status: "timeout", error: "preflight probe timed out" };
  }
  return { status: "ready", error: null };
}
