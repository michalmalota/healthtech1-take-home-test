import { createDatabase, type SqliteDatabase } from "../src/db/database";
import { processEmailOutbox } from "../src/ingest/emailOutboxWorker";
import type { EmailClient } from "../src/ingest/email";
import { SqliteIngestRepository } from "../src/ingest/repository";
import personOne from "../src/forms/examples/person_one.json";

type EmailOutboxRecord = {
  status: string;
  attempt_count: number;
  last_error: string | null;
  sent_at: string | null;
};

const createReadyForm = (db: SqliteDatabase): SqliteIngestRepository => {
  const repository = new SqliteIngestRepository(db);
  const attemptId = repository.createAttempt({
    applicationReference: personOne.application_reference,
    sessionId: personOne.session_id,
    payloadHash: "payload-hash",
    rawPayloadJson: JSON.stringify(personOne),
    status: "received",
  });

  repository.saveReadyFormAndQueueNotification({
    attemptId,
    payloadHash: "payload-hash",
    form: {
      sessionId: personOne.session_id,
      applicationReference: personOne.application_reference,
      firstName: "John",
      lastName: "Doe",
      email: personOne.email,
      gender: "male",
      dateOfBirth: new Date("1990-01-01T00:00:00.000Z"),
      phoneNumber: personOne.phone_number,
      mobileNumber: personOne.mobile_number,
      addressLine1: personOne.address.address_line_1,
      addressLine2: personOne.address.address_line_2,
      addressLine3: personOne.address.address_line_3,
      postcode: personOne.address.postcode,
      country: personOne.address.country,
      longitude: -0.01,
      latitude: 51.54,
    },
  });

  return repository;
};

const getEmailOutboxRecord = (db: SqliteDatabase): EmailOutboxRecord => {
  return db
    .prepare(
      `
			SELECT status, attempt_count, last_error, sent_at
			FROM email_outbox
			ORDER BY id ASC
			LIMIT 1
		`,
    )
    .get() as EmailOutboxRecord;
};

describe("processEmailOutbox", () => {
  it("sends pending email work and marks it as sent", async () => {
    const db = createDatabase(":memory:");
    const repository = createReadyForm(db);
    const send = jest.fn(async () => {});
    const emailClient = { send } satisfies EmailClient;

    const result = await processEmailOutbox({ repository, emailClient });

    expect(result).toEqual({
      processed: 1,
      sent: 1,
      failed: 0,
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "happyforms@bots.com",
        from: "no-reply@healthtech1.local",
        subject: `Form ingested: ${personOne.application_reference}`,
      }),
    );
    expect(getEmailOutboxRecord(db)).toMatchObject({
      status: "sent",
      attempt_count: 1,
      last_error: null,
      sent_at: expect.any(String),
    });

    db.close();
  });

  it("keeps failed email work retryable and increments attempts", async () => {
    const db = createDatabase(":memory:");
    const repository = createReadyForm(db);
    const send = jest.fn(async () => {
      throw new Error("sendgrid unavailable");
    });
    const emailClient = { send } satisfies EmailClient;

    const result = await processEmailOutbox({ repository, emailClient });

    expect(result).toEqual({
      processed: 1,
      sent: 0,
      failed: 1,
    });
    expect(getEmailOutboxRecord(db)).toMatchObject({
      status: "retryable_failed",
      attempt_count: 1,
      last_error: "sendgrid unavailable",
      sent_at: null,
    });

    db.close();
  });

  it("retries retryable failed email work on a later run", async () => {
    const db = createDatabase(":memory:");
    const repository = createReadyForm(db);
    const failingClient = {
      send: jest.fn(async () => {
        throw new Error("temporary provider outage");
      }),
    } satisfies EmailClient;
    const succeedingClient = {
      send: jest.fn(async () => {}),
    } satisfies EmailClient;

    await processEmailOutbox({ repository, emailClient: failingClient });
    const result = await processEmailOutbox({ repository, emailClient: succeedingClient });

    expect(result).toEqual({
      processed: 1,
      sent: 1,
      failed: 0,
    });
    expect(getEmailOutboxRecord(db)).toMatchObject({
      status: "sent",
      attempt_count: 2,
      last_error: null,
      sent_at: expect.any(String),
    });

    db.close();
  });
});
