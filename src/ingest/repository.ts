import type { SqliteDatabase } from "../db/database";
import type { EmailOutboxStatus, IngestStatus } from "../db/schema";
import type { TransformedFormSchema } from "../forms/schemas/transformed_schema";

const FORM_INGESTED_NOTIFICATION_TO_ADDRESS = "happyforms@bots.com";
const FORM_INGESTED_NOTIFICATION_FROM_ADDRESS = "no-reply@healthtech1.local";

export type CreateAttemptInput = {
  applicationReference?: string;
  sessionId?: string;
  payloadHash: string;
  rawPayloadJson: string;
  status: IngestStatus;
};

export type AttemptFailure = {
  errorCode: string;
  errorMessage: string;
};

export type StoredIngestAttempt = {
  id: number;
  applicationReference: string | null;
  sessionId: string | null;
  payloadHash: string;
  rawPayloadJson: string;
  status: IngestStatus;
};

export type ExistingTransformedForm = {
  id: number;
  sourceAttemptId: number;
  applicationReference: string;
  sessionId: string;
  payloadHash: string;
  transformedJson: string;
};

export type SaveReadyFormInput = {
  attemptId: number;
  payloadHash: string;
  form: TransformedFormSchema;
};

export type SaveReadyFormResult =
  | {
      status: "created";
      formId: number;
    }
  | {
      status: "duplicate";
      formId: number;
    }
  | {
      status: "conflict";
      formId?: number;
    };

export type EmailOutboxRow = {
  id: number;
  transformedFormId: number;
  toAddress: string;
  fromAddress: string;
  subject: string;
  body: string;
  status: EmailOutboxStatus;
  attemptCount: number;
  lastError: string | null;
};

const isSqliteUniqueConstraintError = (error: unknown): boolean =>
  error instanceof Error &&
  "code" in error &&
  (error as { code?: unknown }).code === "SQLITE_CONSTRAINT_UNIQUE";

export class SqliteIngestRepository {
  public constructor(private readonly db: SqliteDatabase) {}

  public createAttempt(input: CreateAttemptInput): number {
    const result = this.db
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
      .run(
        input.applicationReference ?? null,
        input.sessionId ?? null,
        input.payloadHash,
        input.rawPayloadJson,
        input.status,
      );

    return Number(result.lastInsertRowid);
  }

  public markAttempt(attemptId: number, status: IngestStatus, failure?: AttemptFailure): void {
    this.db
      .prepare(
        `
				UPDATE ingest_attempts
				SET
					status = ?,
					error_code = ?,
					error_message = ?,
					updated_at = CURRENT_TIMESTAMP
				WHERE id = ?
			`,
      )
      .run(status, failure?.errorCode ?? null, failure?.errorMessage ?? null, attemptId);
  }

  public findAttemptById(id: number): StoredIngestAttempt | undefined {
    return this.db
      .prepare(
        `
					SELECT
						id,
						application_reference AS applicationReference,
						session_id AS sessionId,
						payload_hash AS payloadHash,
					raw_payload_json AS rawPayloadJson,
					status
				FROM ingest_attempts
				WHERE id = ?
			`,
      )
      .get(id) as StoredIngestAttempt | undefined;
  }

  public findTransformedByApplicationReference(
    applicationReference: string,
  ): ExistingTransformedForm | undefined {
    const row = this.db
      .prepare(
        `
					SELECT
						id,
						source_attempt_id AS sourceAttemptId,
						application_reference AS applicationReference,
						session_id AS sessionId,
						payload_hash AS payloadHash,
					transformed_json AS transformedJson
				FROM transformed_forms
				WHERE application_reference = ?
			`,
      )
      .get(applicationReference) as ExistingTransformedForm | undefined;

    return row;
  }

  public saveReadyFormAndQueueNotification(input: SaveReadyFormInput): SaveReadyFormResult {
    const save = this.db.transaction(() => {
      const transformedForm = this.db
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
        .run(
          input.attemptId,
          input.form.applicationReference,
          input.form.sessionId,
          input.payloadHash,
          JSON.stringify(input.form),
        );

      const transformedFormId = Number(transformedForm.lastInsertRowid);

      this.db
        .prepare(
          `
					INSERT INTO email_outbox (
						transformed_form_id,
						to_address,
						from_address,
						subject,
						body,
						status
					) VALUES (?, ?, ?, ?, ?, ?)
				`,
        )
        .run(
          transformedFormId,
          FORM_INGESTED_NOTIFICATION_TO_ADDRESS,
          FORM_INGESTED_NOTIFICATION_FROM_ADDRESS,
          `Form ingested: ${input.form.applicationReference}`,
          `Form ${input.form.applicationReference} was ingested and is ready for FORM-BOT.`,
          "pending",
        );

      this.markAttempt(input.attemptId, "ready_for_form_bot");

      return { status: "created" as const, formId: transformedFormId };
    });

    try {
      return save();
    } catch (error) {
      if (!isSqliteUniqueConstraintError(error)) {
        throw error;
      }

      let existingForm: ExistingTransformedForm | undefined;
      try {
        existingForm = this.findTransformedByApplicationReference(input.form.applicationReference);
      } catch {
        existingForm = undefined;
      }

      if (existingForm?.payloadHash === input.payloadHash) {
        return {
          status: "duplicate",
          formId: existingForm.id,
        };
      }

      return {
        status: "conflict",
        formId: existingForm?.id,
      };
    }
  }

  public findRetryableEmailOutboxRows(limit: number): EmailOutboxRow[] {
    return this.db
      .prepare(
        `
				SELECT
					id,
					transformed_form_id AS transformedFormId,
					to_address AS toAddress,
					from_address AS fromAddress,
					subject,
					body,
					status,
					attempt_count AS attemptCount,
					last_error AS lastError
				FROM email_outbox
				WHERE status IN ('pending', 'retryable_failed')
				ORDER BY created_at ASC, id ASC
				LIMIT ?
			`,
      )
      .all(limit) as EmailOutboxRow[];
  }

  public markEmailOutboxSent(id: number): void {
    this.db
      .prepare(
        `
				UPDATE email_outbox
				SET
					status = 'sent',
					attempt_count = attempt_count + 1,
					last_error = NULL,
					sent_at = CURRENT_TIMESTAMP,
					updated_at = CURRENT_TIMESTAMP
				WHERE id = ?
			`,
      )
      .run(id);
  }

  public markEmailOutboxRetryableFailed(id: number, errorMessage: string): void {
    this.db
      .prepare(
        `
				UPDATE email_outbox
				SET
					status = 'retryable_failed',
					attempt_count = attempt_count + 1,
					last_error = ?,
					updated_at = CURRENT_TIMESTAMP
				WHERE id = ?
			`,
      )
      .run(errorMessage, id);
  }
}
