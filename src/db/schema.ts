import type { SqliteDatabase } from "./database";

export const ingestStatuses = [
  "received",
  "validation_failed",
  "geocoding_failed",
  "transform_failed",
  "ready_for_form_bot",
] as const;

export type IngestStatus = (typeof ingestStatuses)[number];

export const emailOutboxStatuses = ["pending", "sent", "retryable_failed"] as const;

export type EmailOutboxStatus = (typeof emailOutboxStatuses)[number];

export const initializeSchema = (db: SqliteDatabase): void => {
  db.pragma("foreign_keys = ON");
  db.pragma("journal_mode = WAL");

  db.exec(`
		CREATE TABLE IF NOT EXISTS ingest_attempts (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			application_reference TEXT,
			session_id TEXT,
			payload_hash TEXT NOT NULL,
			raw_payload_json TEXT NOT NULL,
			status TEXT NOT NULL CHECK (status IN ('received', 'validation_failed', 'geocoding_failed', 'transform_failed', 'ready_for_form_bot')),
			error_code TEXT,
			error_message TEXT,
			created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
		);

		CREATE INDEX IF NOT EXISTS idx_ingest_attempts_application_reference
			ON ingest_attempts(application_reference);

		CREATE INDEX IF NOT EXISTS idx_ingest_attempts_status
			ON ingest_attempts(status);

		CREATE TABLE IF NOT EXISTS transformed_forms (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			source_attempt_id INTEGER NOT NULL,
			application_reference TEXT NOT NULL UNIQUE,
			session_id TEXT NOT NULL UNIQUE,
			payload_hash TEXT NOT NULL,
			transformed_json TEXT NOT NULL,
			created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			FOREIGN KEY (source_attempt_id) REFERENCES ingest_attempts(id) ON DELETE RESTRICT
		);

		CREATE TABLE IF NOT EXISTS email_outbox (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			transformed_form_id INTEGER NOT NULL,
			event_type TEXT NOT NULL DEFAULT 'form_ingested',
			to_address TEXT NOT NULL,
			from_address TEXT NOT NULL,
			subject TEXT NOT NULL,
			body TEXT NOT NULL,
			status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'retryable_failed')),
			attempt_count INTEGER NOT NULL DEFAULT 0,
			last_error TEXT,
			created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			sent_at TEXT,
			FOREIGN KEY (transformed_form_id) REFERENCES transformed_forms(id) ON DELETE RESTRICT,
			UNIQUE (transformed_form_id, event_type)
		);

		CREATE INDEX IF NOT EXISTS idx_email_outbox_status
			ON email_outbox(status);
	`);
};
