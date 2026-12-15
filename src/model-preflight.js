export function validateModelPreflight(params) {
  if (!params || typeof params !== "object") {
    return { status: "invalid", error: "params must be an object" };
  }
  const { provider, model, credentialConfigured, quotaStatus } = params;
  if (!provider || !model) {
    return { status: "invalid", error: "provider and model are required" };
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
