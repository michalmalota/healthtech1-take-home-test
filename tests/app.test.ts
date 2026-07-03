import request from "supertest";
import { createApp } from "../src/app";
import { createDatabase, type SqliteDatabase } from "../src/db/database";
import { PostcodeLookupError, type Coordinates, type Geocoder } from "../src/ingest/geocoder";
import { SqliteIngestRepository } from "../src/ingest/repository";
import personOne from "../src/forms/examples/person_one.json";
import personTwo from "../src/forms/examples/person_two.json";

type CountRow = {
  count: number;
};

type StatusRow = {
  status: string;
  error_code: string | null;
};

type TransformedJsonRow = {
  transformed_json: string;
};

type ReadyFormSourceAttemptRow = {
  source_attempt_id: number;
  attempt_status: string;
};

const getCount = (db: SqliteDatabase, table: string): number => {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as CountRow;
  return row.count;
};

const getLatestAttempt = (db: SqliteDatabase): StatusRow => {
  return db
    .prepare("SELECT status, error_code FROM ingest_attempts ORDER BY id DESC LIMIT 1")
    .get() as StatusRow;
};

const getReadyFormSourceAttempt = (
  db: SqliteDatabase,
  applicationReference: string,
): ReadyFormSourceAttemptRow => {
  return db
    .prepare(
      `
			SELECT
				transformed_forms.source_attempt_id,
				ingest_attempts.status AS attempt_status
			FROM transformed_forms
			JOIN ingest_attempts ON ingest_attempts.id = transformed_forms.source_attempt_id
			WHERE transformed_forms.application_reference = ?
		`,
    )
    .get(applicationReference) as ReadyFormSourceAttemptRow;
};

const createSuccessGeocoder = () => {
  const lookupPostcode = jest.fn(
    async (_postcode: string): Promise<Coordinates> => ({
      longitude: -0.01,
      latitude: 51.54,
    }),
  );

  return {
    geocoder: { lookupPostcode } satisfies Geocoder,
    lookupPostcode,
  };
};

const createBarrierGeocoder = (releaseAfterCalls: number) => {
  let callCount = 0;
  let releaseBarrier: () => void = () => {};
  const barrier = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });

  const lookupPostcode = jest.fn(async (_postcode: string): Promise<Coordinates> => {
    callCount += 1;

    if (callCount === releaseAfterCalls) {
      releaseBarrier();
    }

    await barrier;

    return {
      longitude: -0.01,
      latitude: 51.54,
    };
  });

  return {
    geocoder: { lookupPostcode } satisfies Geocoder,
    lookupPostcode,
  };
};

describe("POST /ingest", () => {
  it("creates a transformed form and pending email notification for a valid payload", async () => {
    const db = createDatabase(":memory:");
    const { geocoder, lookupPostcode } = createSuccessGeocoder();
    const app = createApp({ db, geocoder });

    const response = await request(app).post("/ingest").send(personOne);

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      status: "created",
      applicationReference: personOne.application_reference,
      retryable: false,
    });
    expect(response.body.formId).toEqual(expect.any(Number));
    expect(lookupPostcode).toHaveBeenCalledWith(personOne.address.postcode);
    expect(getCount(db, "transformed_forms")).toBe(1);
    expect(getCount(db, "email_outbox")).toBe(1);
    expect(getLatestAttempt(db)).toMatchObject({ status: "ready_for_form_bot", error_code: null });
    expect(getReadyFormSourceAttempt(db, personOne.application_reference)).toMatchObject({
      source_attempt_id: expect.any(Number),
      attempt_status: "ready_for_form_bot",
    });

    db.close();
  });

  it("normalizes names, gender and date of birth into the FORM-BOT shape", async () => {
    const db = createDatabase(":memory:");
    const { geocoder } = createSuccessGeocoder();
    const app = createApp({ db, geocoder });

    const response = await request(app).post("/ingest").send(personTwo);
    const row = db
      .prepare("SELECT transformed_json FROM transformed_forms WHERE application_reference = ?")
      .get(personTwo.application_reference) as TransformedJsonRow;
    const transformed = JSON.parse(row.transformed_json);

    expect(response.status).toBe(201);
    expect(transformed).toMatchObject({
      applicationReference: personTwo.application_reference,
      sessionId: personTwo.session_id,
      firstName: "Andy",
      lastName: "James Smith-Jones",
      gender: "prefer-not-to-say",
      dateOfBirth: "1985-06-20T00:00:00.000Z",
      longitude: -0.01,
      latitude: 51.54,
    });

    db.close();
  });

  it("treats an exact duplicate as idempotent and does not enqueue another email", async () => {
    const db = createDatabase(":memory:");
    const { geocoder, lookupPostcode } = createSuccessGeocoder();
    const app = createApp({ db, geocoder });

    const firstResponse = await request(app).post("/ingest").send(personOne);
    const secondResponse = await request(app).post("/ingest").send(personOne);

    expect(firstResponse.status).toBe(201);
    expect(secondResponse.status).toBe(200);
    expect(secondResponse.body).toMatchObject({
      status: "duplicate",
      applicationReference: personOne.application_reference,
      formId: firstResponse.body.formId,
    });
    expect(lookupPostcode).toHaveBeenCalledTimes(1);
    expect(getCount(db, "ingest_attempts")).toBe(2);
    expect(getCount(db, "transformed_forms")).toBe(1);
    expect(getCount(db, "email_outbox")).toBe(1);

    db.close();
  });

  it("keeps concurrent exact duplicates idempotent", async () => {
    const db = createDatabase(":memory:");
    const { geocoder, lookupPostcode } = createBarrierGeocoder(2);
    const app = createApp({ db, geocoder });

    const responses = await Promise.all([
      request(app).post("/ingest").send(personOne),
      request(app).post("/ingest").send(personOne),
    ]);
    const statuses = responses.map((response) => response.status).sort();

    expect(statuses).toEqual([200, 201]);
    expect(responses.map((response) => response.body.status).sort()).toEqual([
      "created",
      "duplicate",
    ]);
    expect(lookupPostcode).toHaveBeenCalledTimes(2);
    expect(getCount(db, "ingest_attempts")).toBe(2);
    expect(getCount(db, "transformed_forms")).toBe(1);
    expect(getCount(db, "email_outbox")).toBe(1);

    db.close();
  });

  it("returns one created response and one conflict for concurrent changed payloads", async () => {
    const db = createDatabase(":memory:");
    const { geocoder, lookupPostcode } = createBarrierGeocoder(2);
    const app = createApp({ db, geocoder });

    const responses = await Promise.all([
      request(app).post("/ingest").send(personOne),
      request(app)
        .post("/ingest")
        .send({ ...personOne, email: "changed@example.com" }),
    ]);
    const statuses = responses.map((response) => response.status).sort();

    expect(statuses).toEqual([201, 409]);
    expect(responses.map((response) => response.body.status).sort()).toEqual([
      "conflict",
      "created",
    ]);
    expect(lookupPostcode).toHaveBeenCalledTimes(2);
    expect(getCount(db, "ingest_attempts")).toBe(2);
    expect(getCount(db, "transformed_forms")).toBe(1);
    expect(getCount(db, "email_outbox")).toBe(1);

    db.close();
  });

  it("returns 422 and stores the raw attempt when transformation fails", async () => {
    const db = createDatabase(":memory:");
    const { geocoder, lookupPostcode } = createSuccessGeocoder();
    const app = createApp({ db, geocoder });

    const response = await request(app)
      .post("/ingest")
      .send({ ...personOne, date_of_birth: "1990-02-31" });

    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({
      status: "transform_failed",
      applicationReference: personOne.application_reference,
      retryable: false,
    });
    expect(lookupPostcode).toHaveBeenCalledTimes(1);
    expect(getCount(db, "ingest_attempts")).toBe(1);
    expect(getCount(db, "transformed_forms")).toBe(0);
    expect(getCount(db, "email_outbox")).toBe(0);
    expect(getLatestAttempt(db)).toMatchObject({
      status: "transform_failed",
      error_code: "transform_failed",
    });

    db.close();
  });

  it("rejects a changed payload for an application reference that is already ready", async () => {
    const db = createDatabase(":memory:");
    const { geocoder, lookupPostcode } = createSuccessGeocoder();
    const app = createApp({ db, geocoder });

    await request(app).post("/ingest").send(personOne);
    const response = await request(app)
      .post("/ingest")
      .send({ ...personOne, email: "changed@example.com" });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      status: "conflict",
      applicationReference: personOne.application_reference,
      retryable: false,
    });
    expect(lookupPostcode).toHaveBeenCalledTimes(1);
    expect(getCount(db, "transformed_forms")).toBe(1);
    expect(getCount(db, "email_outbox")).toBe(1);
    expect(getLatestAttempt(db)).toMatchObject({
      status: "transform_failed",
      error_code: "duplicate_application_reference_conflict",
    });

    db.close();
  });

  it("returns 422 and stores the raw attempt when the provider payload is invalid", async () => {
    const db = createDatabase(":memory:");
    const { geocoder, lookupPostcode } = createSuccessGeocoder();
    const app = createApp({ db, geocoder });

    const response = await request(app)
      .post("/ingest")
      .send({ ...personOne, name: undefined });

    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({
      status: "validation_failed",
      applicationReference: personOne.application_reference,
      retryable: false,
    });
    expect(lookupPostcode).not.toHaveBeenCalled();
    expect(getCount(db, "ingest_attempts")).toBe(1);
    expect(getCount(db, "transformed_forms")).toBe(0);
    expect(getLatestAttempt(db)).toMatchObject({
      status: "validation_failed",
      error_code: "invalid_provider_payload",
    });

    db.close();
  });

  it("retries transient postcode provider failures before creating FORM-BOT work", async () => {
    const db = createDatabase(":memory:");
    const lookupPostcode = jest
      .fn<Promise<Coordinates>, [string]>()
      .mockRejectedValueOnce(new Error("postcode provider timed out"))
      .mockRejectedValueOnce(new Error("postcode provider unavailable"))
      .mockResolvedValueOnce({ longitude: -0.01, latitude: 51.54 });
    const app = createApp({ db, geocoder: { lookupPostcode } });

    const response = await request(app).post("/ingest").send(personOne);

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      status: "created",
      applicationReference: personOne.application_reference,
      retryable: false,
    });
    expect(lookupPostcode).toHaveBeenCalledTimes(3);
    expect(getCount(db, "transformed_forms")).toBe(1);
    expect(getCount(db, "email_outbox")).toBe(1);
    expect(getLatestAttempt(db)).toMatchObject({ status: "ready_for_form_bot", error_code: null });

    db.close();
  });

  it("returns a retryable response after transient postcode provider retries are exhausted", async () => {
    const db = createDatabase(":memory:");
    const lookupPostcode = jest.fn(async () => {
      throw new Error("postcode provider unavailable");
    });
    const app = createApp({ db, geocoder: { lookupPostcode } });

    const response = await request(app).post("/ingest").send(personOne);

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      status: "geocoding_failed",
      applicationReference: personOne.application_reference,
      retryable: true,
    });
    expect(lookupPostcode).toHaveBeenCalledTimes(3);
    expect(getCount(db, "transformed_forms")).toBe(0);
    expect(getCount(db, "email_outbox")).toBe(0);
    expect(getLatestAttempt(db)).toMatchObject({
      status: "geocoding_failed",
      error_code: "postcode_lookup_failed",
    });

    db.close();
  });

  it("does not retry non-retryable postcode provider responses", async () => {
    const db = createDatabase(":memory:");
    const lookupPostcode = jest.fn(async () => {
      throw new PostcodeLookupError("Postcode lookup failed with status 404", 404, false);
    });
    const app = createApp({ db, geocoder: { lookupPostcode } });

    const response = await request(app).post("/ingest").send(personOne);

    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({
      status: "geocoding_failed",
      applicationReference: personOne.application_reference,
      retryable: false,
    });
    expect(lookupPostcode).toHaveBeenCalledTimes(1);
    expect(getCount(db, "transformed_forms")).toBe(0);
    expect(getCount(db, "email_outbox")).toBe(0);
    expect(getLatestAttempt(db)).toMatchObject({
      status: "geocoding_failed",
      error_code: "postcode_lookup_failed",
    });

    db.close();
  });
});

describe("POST /retry/:attemptId", () => {
  it("replays a stored failed attempt and creates FORM-BOT work", async () => {
    const db = createDatabase(":memory:");
    const { geocoder } = createSuccessGeocoder();
    const app = createApp({ db, geocoder });
    const repository = new SqliteIngestRepository(db);
    const attemptId = repository.createAttempt({
      applicationReference: personOne.application_reference,
      sessionId: personOne.session_id,
      payloadHash: "failed-attempt-hash",
      rawPayloadJson: JSON.stringify(personOne),
      status: "geocoding_failed",
    });

    const response = await request(app).post(`/retry/${attemptId}`);

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      status: "created",
      applicationReference: personOne.application_reference,
      retryable: false,
    });
    expect(getCount(db, "transformed_forms")).toBe(1);
    expect(getCount(db, "email_outbox")).toBe(1);

    db.close();
  });

  it("keeps retries idempotent when the stored attempt was already replayed", async () => {
    const db = createDatabase(":memory:");
    const { geocoder } = createSuccessGeocoder();
    const app = createApp({ db, geocoder });
    const repository = new SqliteIngestRepository(db);
    const attemptId = repository.createAttempt({
      applicationReference: personOne.application_reference,
      sessionId: personOne.session_id,
      payloadHash: "failed-attempt-hash",
      rawPayloadJson: JSON.stringify(personOne),
      status: "transform_failed",
    });

    const firstResponse = await request(app).post(`/retry/${attemptId}`);
    const secondResponse = await request(app).post(`/retry/${attemptId}`);

    expect(firstResponse.status).toBe(201);
    expect(secondResponse.status).toBe(200);
    expect(secondResponse.body).toMatchObject({
      status: "duplicate",
      applicationReference: personOne.application_reference,
      formId: firstResponse.body.formId,
    });
    expect(getCount(db, "transformed_forms")).toBe(1);
    expect(getCount(db, "email_outbox")).toBe(1);

    db.close();
  });

  it("returns 404 when the retry attempt does not exist", async () => {
    const db = createDatabase(":memory:");
    const { geocoder } = createSuccessGeocoder();
    const app = createApp({ db, geocoder });

    const response = await request(app).post("/retry/999");

    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      status: "attempt_not_found",
      retryable: false,
      message: "Stored ingest attempt was not found.",
    });

    db.close();
  });

  it("returns 400 when the retry attempt id is invalid", async () => {
    const db = createDatabase(":memory:");
    const { geocoder } = createSuccessGeocoder();
    const app = createApp({ db, geocoder });

    const response = await request(app).post("/retry/not-a-number");

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      status: "invalid_attempt_id",
      retryable: false,
      message: "Retry attempt id must be a positive integer.",
    });

    db.close();
  });
});
