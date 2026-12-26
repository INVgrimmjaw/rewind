# Milestone 3 plan: record and replay

Record what one service received, then replay it without Kafka and get the same verdict every time.

## Flow

```text
live:    Kafka -> SDK -> rewind.capture -> handler -> commit database -> publish -> commit offset
record:  rewind.capture -> recorder -> .ndjson.gz file + metadata row
replay:  file -> replayer -> service in replay mode -> throwaway database -> invariant -> verdict
```

## Decisions

| Topic | Decision | Reason |
|---|---|---|
| What is captured | Deliveries that have a handler | The rest cannot change the service's state |
| When | Before the handler runs, and the service stops if capture fails | A message that crashes the handler is still recorded |
| `seq` | A PostgreSQL sequence in the service's schema | Keeps rising across restarts. Gaps are possible and harmless |
| `ctx.now()` | The delivery's `receivedAt`, live and in replay | Both modes see the same time |
| `ctx.id()` in replay | A hash of `deliveryId` and a call counter, shaped like a UUID | The same delivery always gives the same IDs |
| `occurredAt` | Not given to handlers | The capture format does not store it, so replay could not reproduce it |
| Redaction | `redact: { "payment.completed": { amount: 1 } }` replaces values before capture | A replacement, unlike a removed field, still passes validation during replay |
| What a recording is | Everything captured for one service up to the moment the recorder starts | Version 1 recordings must begin with an empty database |
| Replay transport | The service listens on local HTTP when `REWIND_MODE=replay` | Works for a child process now and for two containers in one pod later |
| Process per replay | A new service process and an empty schema for each replay | No state survives between replays, in memory or in the database |
| Throwaway database | A `replay` database and role with no access to the shop database | A reset cannot reach live data |
| Invariant check | After every message, stopping at the first violation | Shows which message broke it, and catches stock that recovers |

## Verdicts

- `FAIL`: the invariant broke.
- `PASS`: every message was handled and the invariant held.
- `UNRESOLVED`: a handler threw, the service crashed or the replay timed out.
- No verdict, and an error: the recording is unreadable, or the database or service did not start. That says nothing about the messages.

## Packages

- `packages/contracts`: the captured delivery schema.
- `packages/sdk`: capture, redaction and replay mode.
- `packages/recordings`: the recording format, the storage interface and local disk storage.
- `apps/recorder`, `apps/replayer`: one CLI each, thin wrappers around a function.
- `eslint.config.js`: bans clock and randomness calls in `services/`.

## Checks

`npm run replay:verify` runs the shop from empty, records `inventory`, then checks:

1. 20 replays in a row give `FAIL`, with identical published messages.
2. The 4 expected messages alone give `FAIL`.
3. Removing any one of the 4 does not give `FAIL`.
4. A recording made without the duplicate payment gives `PASS`.

## Known limit

If a service crashes after capture but before its database commits, the message is delivered and captured again. The recording then holds a delivery that had no effect, and replaying it could give a different result from the live run.

## Not in this milestone

RabbitMQ, the coordinator, Redis, automatic shrinking, Cloud Storage and any API.
