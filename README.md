# take-home-test

At Healthtech-1, one of our core responsibilities is to ingest registration forms, transform them, update some external systems and get them ready for future processing (by the FORM-BOT).
We are sent these forms by a particularly unreliable 3rd party - we should expect them to make schema changes without informing us, send duplicate forms, or generally just be badly behaved!
As this is important healthcare data, we need to design our systems to be resilient to these kinds of errors.

Your task is to code a system for ingesting and processing these forms. For a form to become ready for our bots, it will need to:

- Be ingested into a database (via an `/ingest` endpoint).
- Conform to the schema we've currently agreed with the external provider. This schema is found in `ingested_schema.ts` (but unfortunately the data source isn't 100% reliable and schema changes aren't always communicated in a timely fashion!)
- Have a longitude and latitude so that we have specific address information for the FORM-BOT. A mock implementation of a geocoding API (to transform the postcode into lat/long) is provided.
- Be transformed into the schema found in `transformed_schema.ts`.

In addition to this, if the transformation/another step is unsuccessful, we'd ideally like to be able to capture the error/data, ship a code change and then handle this form once that change has been deployed (e.g some kind of `/retry` endpoint)

Some additional notes on the system

- The third party external provider does not guarantee exactly once delivery
- We should never give the FORM-BOT the same form twice
- If the transform is successful, we should send a guaranteed email to our team happyforms@bots.com that a form was ingested

Some notes on this take home

- We expect you to add some basic tests to your code
- We expect you to use an actual database, as we'd like to see your schema design
- You can use AI to aid you in this task but please do not just ask Claude to do the whole thing for you
- You are free to pick another server technology (e.g. NestJS) if you wish and even pick another language though please check with us first on language.

How to submit

- Please send an email to laurence@healthtech1.uk with a link to your repository and a link to a 5 minute (max) [loom](https://www.loom.com) which explains your code and some of your design decisions

## Solution notes

### Setup

```bash
npm ci
npm run check
npm run dev
```

`npm run check` runs formatting, linting, TypeScript build and tests.

The development database is created automatically at `.data/healthtech1.sqlite`. Tests use an in-memory SQLite database.

Example ingest request:

```bash
curl -X POST http://localhost:3000/ingest \
  -H "Content-Type: application/json" \
  --data @src/forms/examples/person_one.json
```

Replay a stored failed attempt:

```bash
curl -X POST http://localhost:3000/retry/1
```

### Architecture

The HTTP routes are thin; the ingestion workflow lives in `IngestService`.

```mermaid
flowchart TD
    A["External provider POST /ingest"] --> B["Persist raw ingest attempt"]
    B --> C["Runtime validate provider payload"]
    C -->|invalid| D["Mark validation_failed"]
    C -->|valid| E["Check idempotency"]
    E -->|exact duplicate| F["Return duplicate"]
    E -->|conflicting duplicate| G["Return conflict"]
    E -->|new form| H["Lookup postcode with bounded retry"]
    H -->|failure| I["Mark geocoding_failed"]
    H -->|success| J["Transform and validate FORM-BOT schema"]
    J -->|failure| K["Mark transform_failed"]
    J -->|success| L["DB transaction"]
    L --> M["Save transformed form linked to source attempt"]
    L --> N["Create email outbox row"]
    N --> O["Email outbox worker retries until sent"]
```

Main pieces:

- Express exposes `POST /ingest` and `POST /retry/:attemptId`.
- Zod validates the provider payload and the transformed FORM-BOT payload.
- `SqliteIngestRepository` owns the database access.
- `Geocoder` and `EmailClient` wrap the provided external stubs.
- `processEmailOutbox` sends pending notification work.

### Design decisions

- Raw attempts are stored before validation so invalid/schema-drift payloads can still be inspected and replayed.
- `application_reference` is the main idempotency key. Exact duplicates do not create new FORM-BOT or email work; changed payloads for an existing application return a conflict.
- Postcode lookup retries transient failures, but non-retryable provider responses are stored as failed attempts.
- The transformed form and email outbox row are saved in one transaction so notification work is not lost after a successful transform.
- `transformed_forms.source_attempt_id` links each ready form back to the ingest attempt that produced it.
- SQLite keeps the project easy to run locally while still showing transactions, unique constraints and durable retry state.

### Data model

- `ingest_attempts`: every delivery attempt, including invalid payloads and failed processing steps.
- `transformed_forms`: one ready FORM-BOT form per application/session, linked to its source attempt.
- `email_outbox`: durable notification work for successful transforms.

### Production notes

For production I would move from SQLite to Postgres with migrations, run the email outbox in a real worker with row locking, add authentication/audit logging around replay, make retry policies configurable, and define retention rules for raw payloads because they may contain PII.
