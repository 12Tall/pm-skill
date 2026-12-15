export function validateDispatchVersion(currentRevision, assignedRevision) {
  if (!Number.isSafeInteger(currentRevision) || !Number.isSafeInteger(assignedRevision)) {
    return false;
  }
  return currentRevision === assignedRevision;
}

export function recordDispatchUsage(usageRecord) {
  if (!usageRecord || typeof usageRecord !== "object") return false;
  return {
    ...usageRecord,
    recordedAt: new Date().toISOString(),
  };
}
