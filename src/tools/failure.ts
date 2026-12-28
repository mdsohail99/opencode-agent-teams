// Shared failure detection for session prompt results.
// A prompt can resolve (not reject) while still carrying a failure signal,
// e.g. { outcome: "failed", error: "..." } when the child session errored.
// Delegate and broadcast must both treat that as failure, never as success.

export function errorText(err: any): string {
  if (typeof err?.message === "string" && err.message) return err.message
  if (err && typeof err === "object") {
    try {
      return JSON.stringify(err)
    } catch {}
  }
  return String(err)
}

/** Look for a real failure signal in a prompt result or session context. */
export function findFailure(value: any): string | undefined {
  if (!value || typeof value !== "object") return undefined
  if (value.outcome === "failed" || value.outcome === "error") {
    return errorText(value.error || value.message || `child session outcome: ${value.outcome}`)
  }
  if (value.error) return errorText(value.error)
  return undefined
}
