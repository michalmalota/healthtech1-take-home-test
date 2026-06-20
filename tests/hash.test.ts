import { hashPayload, stablePayloadJson } from "../src/ingest/hash";

describe("hashPayload", () => {
  it("keeps equivalent object payloads idempotent when key order changes", () => {
    const firstPayload = {
      application_reference: "GRU-123089-2026",
      session_id: "session-one",
      address: {
        postcode: "E15 4BZ",
        country: "United Kingdom",
      },
    };
    const secondPayload = {
      address: {
        country: "United Kingdom",
        postcode: "E15 4BZ",
      },
      session_id: "session-one",
      application_reference: "GRU-123089-2026",
    };

    expect(stablePayloadJson(firstPayload)).toBe(stablePayloadJson(secondPayload));
    expect(hashPayload(firstPayload)).toBe(hashPayload(secondPayload));
  });
});
