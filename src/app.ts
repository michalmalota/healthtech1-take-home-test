import express, { NextFunction, Request, Response } from "express";
import type { SqliteDatabase } from "./db/database";
import { createDatabase } from "./db/database";
import { idealPostcodesGeocoder, type Geocoder } from "./ingest/geocoder";
import { SqliteIngestRepository } from "./ingest/repository";
import { IngestService } from "./ingest/service";

type CreateAppOptions = {
  db?: SqliteDatabase;
  geocoder?: Geocoder;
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
      const result = await ingestService.ingest(req.body);
      res.status(result.httpStatus).json(result.body);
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

      const result = await ingestService.replayAttempt(attemptId);
      res.status(result.httpStatus).json(result.body);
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
