import { ZodError } from "zod";
import { ingestedFormSchema } from "../forms/schemas/ingested_schema";
import { hashPayload, stablePayloadJson } from "./hash";
import { isRetryablePostcodeLookupFailure, type Coordinates, type Geocoder } from "./geocoder";
import { lookupPostcodeWithRetry } from "./postcodeLookup";
import { SqliteIngestRepository } from "./repository";
import { transformForm, TransformError } from "./transform";

export type IngestOutcome = {
  status:
    | "created"
    | "duplicate"
    | "conflict"
    | "validation_failed"
    | "geocoding_failed"
    | "transform_failed"
    | "attempt_not_found"
    | "stored_payload_invalid";
  applicationReference?: string;
  formId?: number;
  retryable?: boolean;
  message: string;
};

export type IngestServiceDependencies = {
  repository: SqliteIngestRepository;
  geocoder: Geocoder;
};

// Best-effort metadata extraction before Zod validation, so invalid attempts can still be searched/debugged.
const extractStringField = (payload: unknown, field: string): string | undefined => {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }

  const value = (payload as Record<string, unknown>)[field];
  return typeof value === "string" ? value : undefined;
};

const formatZodError = (error: ZodError): string =>
  error.issues.map((issue) => `${issue.path.join(".") || "payload"}: ${issue.message}`).join("; ");

export class IngestService {
  public constructor(private readonly dependencies: IngestServiceDependencies) {}

  private markAttemptBestEffort(...args: Parameters<SqliteIngestRepository["markAttempt"]>): void {
    try {
      this.dependencies.repository.markAttempt(...args);
    } catch (error) {
      // Keep the already-known ingest outcome
      // production code would log/metric this audit update failure.
      console.warn({ error }, "Failed to update ingest attempt status");
    }
  }

  private duplicateOutcome(
    applicationReference: string,
    formId: number,
    message: string,
  ): IngestOutcome {
    return {
      status: "duplicate",
      applicationReference,
      formId,
      retryable: false,
      message,
    };
  }

  private conflictOutcome(
    applicationReference: string,
    message: string,
    formId?: number,
  ): IngestOutcome {
    return {
      status: "conflict",
      applicationReference,
      formId,
      retryable: false,
      message,
    };
  }

  public async ingest(payload: unknown): Promise<IngestOutcome> {
    const payloadHash = hashPayload(payload);
    const rawPayloadJson = stablePayloadJson(payload);
    const applicationReferenceFromPayload = extractStringField(payload, "application_reference");
    const sessionIdFromPayload = extractStringField(payload, "session_id");

    // Step 1: store the raw delivery before we trust it, so schema drift and failures can be inspected later.
    const attemptId = this.dependencies.repository.createAttempt({
      applicationReference: applicationReferenceFromPayload,
      sessionId: sessionIdFromPayload,
      payloadHash,
      rawPayloadJson,
      status: "received",
    });

    // Step 2: validate the provider contract.
    const parsed = ingestedFormSchema.safeParse(payload);
    if (!parsed.success) {
      this.markAttemptBestEffort(attemptId, "validation_failed", {
        errorCode: "invalid_provider_payload",
        errorMessage: formatZodError(parsed.error),
      });

      return {
        status: "validation_failed",
        applicationReference: applicationReferenceFromPayload,
        retryable: false,
        message: "Payload does not match the agreed provider schema.",
      };
    }

    const form = parsed.data;

    // Step 3: protect FORM-BOT from duplicates before calling external systems.
    const existingForm = this.dependencies.repository.findTransformedByApplicationReference(
      form.application_reference,
    );
    if (existingForm) {
      if (existingForm.payloadHash === payloadHash) {
        this.markAttemptBestEffort(attemptId, "ready_for_form_bot");

        return this.duplicateOutcome(
          form.application_reference,
          existingForm.id,
          "Form was already ingested; no duplicate FORM-BOT work was created.",
        );
      }

      // Treat changed data for a ready application as a conflict.
      this.markAttemptBestEffort(attemptId, "transform_failed", {
        errorCode: "duplicate_application_reference_conflict",
        errorMessage: "A different payload already exists for this application_reference.",
      });

      return this.conflictOutcome(
        form.application_reference,
        "A different payload already exists for this application reference.",
        existingForm.id,
      );
    }

    // Step 4: enrich the form with postcode coordinates, retrying transient provider failures.
    let coordinates: Coordinates;
    try {
      coordinates = await lookupPostcodeWithRetry(
        this.dependencies.geocoder,
        form.address.postcode,
      );
    } catch (error) {
      const retryable = isRetryablePostcodeLookupFailure(error);

      this.markAttemptBestEffort(attemptId, "geocoding_failed", {
        errorCode: "postcode_lookup_failed",
        errorMessage: error instanceof Error ? error.message : "Unknown postcode lookup failure",
      });

      return {
        status: "geocoding_failed",
        applicationReference: form.application_reference,
        retryable,
        message: retryable
          ? "Postcode lookup failed; the form can be retried later."
          : "Postcode lookup failed with a non-retryable provider response.",
      };
    }

    // Step 5: transform into the FORM-BOT shape and validate that output before persistence.
    let transformedForm;
    try {
      transformedForm = transformForm(form, coordinates);
    } catch (error) {
      this.markAttemptBestEffort(attemptId, "transform_failed", {
        errorCode: "transform_failed",
        errorMessage:
          error instanceof TransformError || error instanceof Error
            ? error.message
            : "Unknown transform failure",
      });

      return {
        status: "transform_failed",
        applicationReference: form.application_reference,
        retryable: false,
        message: "Payload was valid but could not be transformed into the FORM-BOT schema.",
      };
    }

    // Step 6: commit the ready form and email notification work together so the email cannot be lost.
    const saveResult = this.dependencies.repository.saveReadyFormAndQueueNotification({
      attemptId,
      payloadHash,
      form: transformedForm,
    });

    if (saveResult.status === "created") {
      return {
        status: "created",
        applicationReference: form.application_reference,
        formId: saveResult.formId,
        retryable: false,
        message: "Form was ingested and queued for notification.",
      };
    }

    if (saveResult.status === "duplicate") {
      this.markAttemptBestEffort(attemptId, "ready_for_form_bot");

      return this.duplicateOutcome(
        form.application_reference,
        saveResult.formId,
        "Form was already ingested by a concurrent request.",
      );
    }

    this.markAttemptBestEffort(attemptId, "transform_failed", {
      errorCode: "unique_constraint_conflict",
      errorMessage: "The transformed form conflicts with an existing ready form.",
    });

    return this.conflictOutcome(
      form.application_reference,
      "The transformed form conflicts with an existing ready form.",
      saveResult.formId,
    );
  }

  public async replayAttempt(attemptId: number): Promise<IngestOutcome> {
    const attempt = this.dependencies.repository.findAttemptById(attemptId);

    if (!attempt) {
      return {
        status: "attempt_not_found",
        retryable: false,
        message: "Stored ingest attempt was not found.",
      };
    }

    let payload: unknown;
    try {
      // Replay is an admin/repair workflow: re-use the original payload and the normal ingestion path.
      payload = JSON.parse(attempt.rawPayloadJson);
    } catch {
      return {
        status: "stored_payload_invalid",
        applicationReference: attempt.applicationReference ?? undefined,
        retryable: false,
        message: "Stored ingest attempt payload is not valid JSON and cannot be replayed.",
      };
    }

    // Re-enter the same path as a provider delivery so validation, transform and idempotency rules still apply.
    return this.ingest(payload);
  }
}
