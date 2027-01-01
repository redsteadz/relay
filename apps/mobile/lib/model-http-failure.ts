/**
 * The fixed reasons an HTTP refusal from a model endpoint is reported under.
 *
 * The test call and the filing path share this mapping so an error stored in disclosure history
 * says the same thing the Test button showed: 401 is a bad key, 403 is a separate refusal that may
 * not mean the key is wrong, 402 has no credit, 429 is rate limiting, and 400/404/405/422 usually
 * mean the address or model is wrong. Anything else is a plain refusal.
 */
export type ModelHttpFailure =
  "bad-key" | "forbidden" | "no-credit" | "rate-limited" | "rejected" | "wrong-address-or-model";

export function modelHttpFailure(status: number): ModelHttpFailure {
  if (status === 401) return "bad-key";
  // 403 is not the same as a rejected key: the key may be valid but not allowed to use this model,
  // or the provider or a proxy may be blocking the request.
  if (status === 403) return "forbidden";
  if (status === 402) return "no-credit";
  if (status === 429) return "rate-limited";
  if (status === 400 || status === 404 || status === 405 || status === 422) {
    return "wrong-address-or-model";
  }
  return "rejected";
}
