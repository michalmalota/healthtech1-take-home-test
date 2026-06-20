import type { EmailClient } from "./email";
import type { SqliteIngestRepository } from "./repository";

export type ProcessEmailOutboxInput = {
  repository: SqliteIngestRepository;
  emailClient: EmailClient;
  limit?: number;
};

export type ProcessEmailOutboxResult = {
  processed: number;
  sent: number;
  failed: number;
};

const toErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : "Unknown email delivery failure";

export const processEmailOutbox = async ({
  repository,
  emailClient,
  limit = 10,
}: ProcessEmailOutboxInput): Promise<ProcessEmailOutboxResult> => {
  const result: ProcessEmailOutboxResult = {
    processed: 0,
    sent: 0,
    failed: 0,
  };

  // Step 1: load the durable email work that is still pending or retryable.
  const rows = repository.findRetryableEmailOutboxRows(limit);

  for (const row of rows) {
    result.processed += 1;

    try {
      // Step 2: call the email provider through an interface so tests can use deterministic fakes.
      await emailClient.send({
        to: row.toAddress,
        from: row.fromAddress,
        subject: row.subject,
        body: row.body,
      });

      // Step 3: record successful delivery so the worker will not send this notification again.
      repository.markEmailOutboxSent(row.id);
      result.sent += 1;
    } catch (error) {
      // Step 4: keep failed deliveries retryable instead of losing the notification.
      repository.markEmailOutboxRetryableFailed(row.id, toErrorMessage(error));
      result.failed += 1;
    }
  }

  return result;
};
