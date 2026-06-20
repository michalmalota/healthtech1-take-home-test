import { createDatabase } from "../src/db/database";

type TableRow = {
  name: string;
};

const createAttempt = (
  db: ReturnType<typeof createDatabase>,
  applicationReference: string,
  sessionId: string,
): number => {
  const result = db
    .prepare(
      `
			INSERT INTO ingest_attempts (
				application_reference,
				session_id,
				payload_hash,
				raw_payload_json,
				status
			) VALUES (?, ?, ?, ?, ?)
		`,
    )
    .run(applicationReference, sessionId, "payload-hash", "{}", "received");

  return Number(result.lastInsertRowid);
};

describe("database schema", () => {
  it("creates the ingestion tables", () => {
    const db = createDatabase(":memory:");

    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as TableRow[];
    const tableNames = rows.map((row) => row.name);

    expect(tableNames).toEqual(
      expect.arrayContaining(["ingest_attempts", "transformed_forms", "email_outbox"]),
    );

    db.close();
  });

  it("enforces one ready form per application reference", () => {
    const db = createDatabase(":memory:");
    const firstAttemptId = createAttempt(db, "GRU-123089-2026", "session-one");
    const secondAttemptId = createAttempt(db, "GRU-123089-2026", "session-two");

    const insert = db.prepare(`
			INSERT INTO transformed_forms (
				source_attempt_id,
				application_reference,
				session_id,
				payload_hash,
				transformed_json
			) VALUES (?, ?, ?, ?, ?)
		`);

    insert.run(firstAttemptId, "GRU-123089-2026", "session-one", "hash-one", "{}");

    expect(() => {
      insert.run(secondAttemptId, "GRU-123089-2026", "session-two", "hash-two", "{}");
    }).toThrow();

    db.close();
  });

  it("requires each ready form to reference the ingest attempt that produced it", () => {
    const db = createDatabase(":memory:");

    expect(() => {
      db.prepare(
        `
					INSERT INTO transformed_forms (
						source_attempt_id,
						application_reference,
						session_id,
						payload_hash,
						transformed_json
					) VALUES (?, ?, ?, ?, ?)
				`,
      ).run(999, "GRU-123089-2026", "session-one", "hash-one", "{}");
    }).toThrow();

    db.close();
  });

  it("enforces one email notification event per transformed form", () => {
    const db = createDatabase(":memory:");
    const attemptId = createAttempt(db, "GRU-123089-2026", "session-one");

    const transformedForm = db
      .prepare(
        `
				INSERT INTO transformed_forms (
					source_attempt_id,
					application_reference,
					session_id,
					payload_hash,
					transformed_json
				) VALUES (?, ?, ?, ?, ?)
			`,
      )
      .run(attemptId, "GRU-123089-2026", "session-one", "hash-one", "{}");

    const insertOutbox = db.prepare(`
			INSERT INTO email_outbox (
				transformed_form_id,
				to_address,
				from_address,
				subject,
				body,
				status
			) VALUES (?, ?, ?, ?, ?, ?)
		`);

    insertOutbox.run(
      transformedForm.lastInsertRowid,
      "happyforms@bots.com",
      "no-reply@healthtech1.local",
      "Form ingested",
      "Form GRU-123089-2026 was ingested.",
      "pending",
    );

    expect(() => {
      insertOutbox.run(
        transformedForm.lastInsertRowid,
        "happyforms@bots.com",
        "no-reply@healthtech1.local",
        "Form ingested",
        "Form GRU-123089-2026 was ingested.",
        "pending",
      );
    }).toThrow();

    db.close();
  });
});
