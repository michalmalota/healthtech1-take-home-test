import express, { NextFunction, Request, Response } from "express";
import type { SqliteDatabase } from "./db/database";
import { createDatabase } from "./db/database";
import { idealPostcodesGeocoder, type Geocoder } from "./ingest/geocoder";
import { SqliteIngestRepository } from "./ingest/repository";
import { IngestService, type IngestOutcome } from "./ingest/service";

type CreateAppOptions = {
  db?: SqliteDatabase;
  geocoder?: Geocoder;
};

const getHttpStatusForIngestOutcome = (outcome: IngestOutcome): number => {
  switch (outcome.status) {
    case "created":
      return 201;
    case "duplicate":
      return 200;
    case "conflict":
      return 409;
    case "validation_failed":
    case "transform_failed":
    case "stored_payload_invalid":
      return 422;
    case "geocoding_failed":
      return outcome.retryable ? 503 : 422;
    case "attempt_not_found":
      return 404;
  }
};

const sendIngestOutcome = (res: Response, outcome: IngestOutcome): void => {
  res.status(getHttpStatusForIngestOutcome(outcome)).json(outcome);
};

export const createApp = (options: CreateAppOptions = {}) => {
  const app = express();
  const db = options.db ?? createDatabase();
  const repository = new SqliteIngestRepository(db);
  const ingestService = new IngestService({
    repository,
    geocoder: options.geocoder ?? idealPostcodesGeocoder,
  });

  app.use(express.json());

  app.post("/ingest", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const outcome = await ingestService.ingest(req.body);
      sendIngestOutcome(res, outcome);
    } catch (error) {
      next(error);
    }
  });

  app.post("/retry/:attemptId", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const attemptId = Number(req.params.attemptId);

      if (!Number.isInteger(attemptId) || attemptId < 1) {
        res.status(400).json({
          status: "invalid_attempt_id",
          retryable: false,
          message: "Retry attempt id must be a positive integer.",
        });
        return;
      }

      const outcome = await ingestService.replayAttempt(attemptId);
      sendIngestOutcome(res, outcome);
    } catch (error) {
      next(error);
    }
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(500).json({
      status: "internal_error",
      message: "Unexpected ingestion failure.",
    });
  });

  return app;
};
