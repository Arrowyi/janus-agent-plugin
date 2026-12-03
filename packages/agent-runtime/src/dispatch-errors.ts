/**
 * Host-neutral provider/model error classification shared by the dispatch
 * engine. Only recognized provider error shapes are surfaced; arbitrary error
 * payload fields never leak (the caller's diagnostic boundary relies on this).
 */

export const RETRYABLE_MODEL_ERROR_CODES = ["402", "429", "500", "502", "503", "504"] as const

export function errorText(error: unknown): string {
  if (typeof error !== "object" || error === null || !("name" in error)) return "unrecognized provider error"
  const name = error.name
  if (
    name !== "APIError" &&
    name !== "MessageAbortedError" &&
    name !== "ProviderAuthError" &&
    name !== "UnknownError" &&
    name !== "MessageOutputLengthError"
  ) {
    return "unrecognized provider error"
  }
  const fields: string[] = [name]
  for (const source of [error, "data" in error ? error.data : undefined]) {
    if (
      typeof source === "object" &&
      source !== null &&
      "statusCode" in source &&
      typeof source.statusCode === "number" &&
      Number.isFinite(source.statusCode)
    ) {
      fields.push(String(source.statusCode))
    }
  }
  return fields.join(": ")
}

export function isRetryableModelError(error: unknown): boolean {
  const sources = [error, typeof error === "object" && error !== null && "data" in error ? error.data : undefined]
  return sources.some((source) => {
    const text =
      typeof source === "string"
        ? source
        : typeof source === "object" && source !== null && "message" in source && typeof source.message === "string"
          ? source.message
          : ""
    return (
      RETRYABLE_MODEL_ERROR_CODES.some((code) => text.includes(code)) ||
      (typeof source === "object" &&
        source !== null &&
        "statusCode" in source &&
        typeof source.statusCode === "number" &&
        RETRYABLE_MODEL_ERROR_CODES.some((code) => Number(code) === source.statusCode))
    )
  })
}
