import crypto from "node:crypto";

// Produce deterministic JSON so payload hashes stay stable if object keys arrive in a different order.
const stableStringify = (value: unknown): string => {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }

  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);

  return `{${entries.join(",")}}`;
};

export const stablePayloadJson = (payload: unknown): string => stableStringify(payload);

export const hashPayload = (payload: unknown): string =>
  crypto.createHash("sha256").update(stablePayloadJson(payload)).digest("hex");
