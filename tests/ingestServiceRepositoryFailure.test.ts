import { createDatabase, type SqliteDatabase } from "../src/db/database";
import type { IngestStatus } from "../src/db/schema";
import type { Coordinates, Geocoder } from "../src/ingest/geocoder";
import { hashPayload } from "../src/ingest/hash";
import {
  SqliteIngestRepository,
  type AttemptFailure,
  type CreateAttemptInput,
  type ExistingTransformedForm,
  type SaveReadyFormInput,
  type SaveReadyFormResult,
} from "../src/ingest/repository";
import { IngestService } from "../src/ingest/service";
import { transformForm } from "../src/ingest/transform";
import personOne from "../src/forms/examples/person_one.json";
import { ingestedFormSchema } from "../src/forms/schemas/ingested_schema";

const coordinates: Coordinates = {
  longitude: -0.01,
  latitude: 51.54,
};

const createSuccessGeocoder = (): Geocoder => ({
  async lookupPostcode(_postcode: string): Promise<Coordinates> {
    return coordinates;
  },
});

const createAttempt = (repository: SqliteIngestRepository, payloadHash: string): number =>
  repository.createAttempt({
    applicationReference: personOne.application_reference,
    sessionId: personOne.session_id,
    payloadHash,
    rawPayloadJson: JSON.stringify(personOne),
    status: "received",
  });

const createSaveInput = (attemptId: number, payloadHash: string): SaveReadyFormInput => ({
  attemptId,
  payloadHash,
  form: transformForm(ingestedFormSchema.parse(personOne), coordinates),
});

class ClassifiedSaveRepository extends SqliteIngestRepository {
  public constructor(
    db: SqliteDatabase,
    private readonly saveResult: SaveReadyFormResult,
  ) {
    super(db);
  }

  public override createAttempt(_input: CreateAttemptInput): number {
    return 1;
  }

  public override findTransformedByApplicationReference(
    _applicationReference: string,
  ): ExistingTransformedForm | undefined {
    return undefined;
  }

  public override saveReadyFormAndQueueNotification(
    _input: SaveReadyFormInput,
  ): SaveReadyFormResult {
    return this.saveResult;
  }

  public override markAttempt(
    _attemptId: number,
    _status: IngestStatus,
    _failure?: AttemptFailure,
  ): never {
    throw new Error("attempt status update failed");
  }
}

describe("SqliteIngestRepository save classification", () => {
  it("returns duplicate when a unique constraint race finds the same payload hash", () => {
    const db = createDatabase(":memory:");
    const repository = new SqliteIngestRepository(db);
    const payloadHash = hashPayload(personOne);
    const firstAttemptId = createAttempt(repository, payloadHash);
    const created = repository.saveReadyFormAndQueueNotification(
      createSaveInput(firstAttemptId, payloadHash),
    );
    const secondAttemptId = createAttempt(repository, payloadHash);
    const duplicate = repository.saveReadyFormAndQueueNotification(
      createSaveInput(secondAttemptId, payloadHash),
    );

    expect(created).toMatchObject({
      status: "created",
      formId: expect.any(Number),
    });
    expect(duplicate).toEqual({
      status: "duplicate",
      formId: created.formId,
    });

    db.close();
  });

  it("returns conflict when a unique constraint race finds a different payload hash", () => {
    const db = createDatabase(":memory:");
    const repository = new SqliteIngestRepository(db);
    const firstAttemptId = createAttempt(repository, "hash-one");
    const created = repository.saveReadyFormAndQueueNotification(
      createSaveInput(firstAttemptId, "hash-one"),
    );
    const secondAttemptId = createAttempt(repository, "hash-two");
    const conflict = repository.saveReadyFormAndQueueNotification(
      createSaveInput(secondAttemptId, "hash-two"),
    );

    expect(created).toMatchObject({
      status: "created",
      formId: expect.any(Number),
    });
    expect(conflict).toEqual({
      status: "conflict",
      formId: created.formId,
    });

    db.close();
  });
});

describe("IngestService repository failure handling", () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it("returns conflict when attempt-status marking fails after a classified conflict", async () => {
    const db = createDatabase(":memory:");
    const repository = new ClassifiedSaveRepository(db, {
      status: "conflict",
      formId: 42,
    });
    const service = new IngestService({
      repository,
      geocoder: createSuccessGeocoder(),
    });

    const result = await service.ingest(personOne);

    expect(result).toMatchObject({
      status: "conflict",
      applicationReference: personOne.application_reference,
      formId: 42,
      retryable: false,
    });

    db.close();
  });

  it("returns duplicate when attempt-status marking fails after a classified duplicate", async () => {
    const db = createDatabase(":memory:");
    const repository = new ClassifiedSaveRepository(db, {
      status: "duplicate",
      formId: 42,
    });
    const service = new IngestService({
      repository,
      geocoder: createSuccessGeocoder(),
    });

    const result = await service.ingest(personOne);

    expect(result).toMatchObject({
      status: "duplicate",
      applicationReference: personOne.application_reference,
      formId: 42,
      retryable: false,
    });

    db.close();
  });
});
