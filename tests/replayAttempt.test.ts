import { createDatabase, type SqliteDatabase } from "../src/db/database";
import { IngestService } from "../src/ingest/service";
import type { Coordinates, Geocoder } from "../src/ingest/geocoder";
import { SqliteIngestRepository } from "../src/ingest/repository";
import personOne from "../src/forms/examples/person_one.json";

type CountRow = {
  count: number;
};

const getCount = (db: SqliteDatabase, table: string): number => {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as CountRow;
  return row.count;
};

const createSuccessGeocoder = (): Geocoder => ({
  async lookupPostcode(_postcode: string): Promise<Coordinates> {
    return {
      longitude: -0.01,
      latitude: 51.54,
    };
  },
});

const createService = (
  db: SqliteDatabase,
): { repository: SqliteIngestRepository; service: IngestService } => {
  const repository = new SqliteIngestRepository(db);
  const service = new IngestService({
    repository,
    geocoder: createSuccessGeocoder(),
  });

  return { repository, service };
};

describe("IngestService.replayAttempt", () => {
  it("replays a stored failed attempt through the normal ingestion path", async () => {
    const db = createDatabase(":memory:");
    const { repository, service } = createService(db);
    const attemptId = repository.createAttempt({
      applicationReference: personOne.application_reference,
      sessionId: personOne.session_id,
      payloadHash: "old-hash",
      rawPayloadJson: JSON.stringify(personOne),
      status: "transform_failed",
    });

    const result = await service.replayAttempt(attemptId);

    expect(result).toMatchObject({
      httpStatus: 201,
      body: {
        status: "created",
        applicationReference: personOne.application_reference,
        retryable: false,
      },
    });
    expect(getCount(db, "transformed_forms")).toBe(1);
    expect(getCount(db, "email_outbox")).toBe(1);
    expect(getCount(db, "ingest_attempts")).toBe(2);

    db.close();
  });

  it("keeps replay idempotent when the stored payload was already ingested", async () => {
    const db = createDatabase(":memory:");
    const { repository, service } = createService(db);
    const failedAttemptId = repository.createAttempt({
      applicationReference: personOne.application_reference,
      sessionId: personOne.session_id,
      payloadHash: "old-hash",
      rawPayloadJson: JSON.stringify(personOne),
      status: "geocoding_failed",
    });

    const firstReplay = await service.replayAttempt(failedAttemptId);
    const secondReplay = await service.replayAttempt(failedAttemptId);

    expect(firstReplay.body.status).toBe("created");
    expect(secondReplay).toMatchObject({
      httpStatus: 200,
      body: {
        status: "duplicate",
        applicationReference: personOne.application_reference,
        formId: firstReplay.body.formId,
      },
    });
    expect(getCount(db, "transformed_forms")).toBe(1);
    expect(getCount(db, "email_outbox")).toBe(1);

    db.close();
  });

  it("returns not found for an unknown attempt id", async () => {
    const db = createDatabase(":memory:");
    const { service } = createService(db);

    const result = await service.replayAttempt(999);

    expect(result).toEqual({
      httpStatus: 404,
      body: {
        status: "attempt_not_found",
        retryable: false,
        message: "Stored ingest attempt was not found.",
      },
    });

    db.close();
  });

  it("returns a clear error when the stored payload cannot be parsed", async () => {
    const db = createDatabase(":memory:");
    const { repository, service } = createService(db);
    const attemptId = repository.createAttempt({
      applicationReference: "GRU-BAD-PAYLOAD",
      sessionId: "session-bad-payload",
      payloadHash: "bad-hash",
      rawPayloadJson: "{not-json",
      status: "transform_failed",
    });

    const result = await service.replayAttempt(attemptId);

    expect(result).toEqual({
      httpStatus: 422,
      body: {
        status: "stored_payload_invalid",
        applicationReference: "GRU-BAD-PAYLOAD",
        retryable: false,
        message: "Stored ingest attempt payload is not valid JSON and cannot be replayed.",
      },
    });

    db.close();
  });
});
