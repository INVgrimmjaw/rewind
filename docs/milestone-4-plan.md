# Milestone 4 plan: automatic shrinking

**Status:** waiting for approval. Nothing here is built yet.

Give Rewind a recording and an invariant, and get back the few messages that break it, even if workers or the coordinator die on the way.

## Flow

```text
CLI -> rewind.commands -> coordinator -> rewind.jobs -> workers -> rewind.results -> coordinator
                              |                            |
                     PostgreSQL: sessions, verdicts        throwaway database, one per worker
                     Redis: cache, cancel, lock, progress
```

1. **Confirm.** Replay the full recording 3 times. All `FAIL` with the same violation: continue. All the same but not `FAIL`: `NOT_REPRODUCED`. Anything else: `FLAKY`.
2. **Slice.** Keep the messages that share an entity with the one that broke the invariant. Replay the slice once. If it does not `FAIL`, use the full recording.
3. **Shrink.** Run `ddmin`. Each candidate is one job, unless its verdict is already known.
4. **Verify.** Replay the result 3 times. All must `FAIL`, otherwise `FLAKY`.

## Decisions

| Topic | Decision | Reason |
|---|---|---|
| Same bug | A job can name the violation it expects, for example the SKU. A different violation is `UNRESOLVED` | The README says the search must not drift to another bug. Another SKU going negative would be one |
| `ddmin` changes | `test` also gets `{ round, index, signal }`. The signal aborts when the candidate's verdict is no longer needed | Gives the coordinator the job's position and the moment to cancel. Still no I/O, and existing calls work unchanged |
| Cancelling a round | Set `rewind:cancel:{sessionId}:{round}` to the winning index. Workers skip higher indexes when they pick up a job, and check once a second during a replay | A plain flag could also cancel the lower-indexed jobs that decide the winner |
| Skipped jobs | The worker reports `CANCELLED`, which is never saved as a verdict | It says nothing about the messages |
| Resume | Save every verdict in PostgreSQL before using it. After a restart, run `ddmin` again from the start with the saved verdicts | `ddmin` always takes the same path, so it reaches the same point without repeating finished replays. No search state to save |
| Repeated results | A job's verdict is inserted once, keyed by `jobId`. Later copies are acknowledged and ignored | Workers may run a job twice |
| `jobId` | Derived from the session, phase, round, index and attempt | A restarted coordinator recognises results of jobs it sent before the restart |
| Lost jobs | On restart the coordinator republishes jobs that have no verdict. Duplicates are harmless | Simpler and safer than tracking what is still queued |
| Infrastructure failure | The worker rejects the job without a verdict, so it is redelivered. After the delivery limit of 3 it goes to `rewind.jobs.dead` | A database outage is not evidence about the messages |
| Dead jobs | The coordinator reads `rewind.jobs.dead` and uses `UNRESOLVED` for that session only. It is marked as infrastructure and never put in the cache | The session ends instead of hanging, and later sessions are not misled |
| Dead jobs while confirming or verifying | The session ends as `ERROR` | "Could not replay" must not look like "flaky" or "not reproduced" |
| Lock | `rewind:lock:session:{id}` with a random token, 30 seconds, renewed every 10. A coordinator that loses it stops | Two coordinators never run one session |
| Redis is lost | The cache is only a shortcut and PostgreSQL has the verdicts. If the lock cannot be renewed, the session pauses until it can | Everything in Redis can be rebuilt |

### Cache key

`SHA-256(recording ID, service build, invariant version, expected violation, ordered seqs)`

There are no image digests to read outside Kubernetes, so "service build" is a hash of the compiled files in the worker image. A code change therefore never reuses an old verdict. Confirm and verify replays bypass the cache, because repeating them is their purpose.

### Workers

- Each worker is a container from the existing replayer image, started in worker mode. It has prefetch 1 and its own database, `replay_1` to `replay_4`.
- The order is: replay, publish the result, wait for the publisher confirm, then acknowledge the job.
- `docker compose --scale` cannot give each copy its own database, so a worker claims a free one with the advisory lock that already protects replays.
- Recordings are mounted read-only. A worker keeps the last recording in memory instead of reading it for every job.

## Storage

PostgreSQL gets a separate `rewind` database on a volume. The current one is held in memory and is wiped by every demo run, which would lose sessions on a restart. The existing recording index moves there too.

| Table | Contents |
|---|---|
| `sessions` | Recording, invariant, options, status, result, reason, timestamps |
| `verdicts` | `jobId`, session, phase, round, index, hash, verdict, violation, whether it came from infrastructure, duration |

## Packages

- `packages/ddmin`: position and signal for each test.
- `packages/contracts`: job, result and command schemas.
- `packages/queue`: RabbitMQ setup, confirmed publishing and Redis helpers, shared by the coordinator and workers.
- `apps/coordinator`: the session logic, written against small interfaces so it can be tested without Docker, plus the CLI.
- `apps/replayer`: worker mode.

New dependencies: `amqplib` and `ioredis`, as the README suggests.

## Commands

| Command | What it does |
|---|---|
| `npm run rewind:up -- --workers 4` | Starts the infrastructure, coordinator and workers |
| `npm run shrink -- <recording>` | Starts a session and shows progress until it ends. `--no-slice` turns slicing off |
| `npm run shrink:watch -- <session>` | Reconnects to a running session |
| `npm run shrink:cancel -- <session>` | Cancels it |
| `npm run shrink:verify` | Runs every check below |

## Checks

All use one 5,088-message recording, whose expected answer is seq 365, 2316, 4244 and 4245.

| Check | How |
|---|---|
| Shrinks to the expected 4 | With slicing |
| `ddmin` properly tested | Slicing off, 4 workers. The slice for this bug is already exactly the 4 messages, so only this run exercises the search |
| Killing a worker | `docker kill` on a worker while it is replaying, in a run without slicing |
| Killing the coordinator | Kill it mid-search and start it again. Same result, and no finished replay runs twice, counted from the saved verdicts |
| 1 worker and 4 workers | Both without slicing. Same result; both times go in the README |
| Dead jobs | A job for a recording file that does not exist fails three times, reaches `rewind.jobs.dead`, and the session ends |
| Infrastructure verdicts | After the dead-job check, the cache holds nothing for that job |
| Milestones 1 to 3 | All existing tests, `demo:verify` and `replay:verify` still pass |

Unit tests cover the session logic with a fake queue: repeated and late results, cancelling, resuming at every possible point, a flaky recording, and a slice that does not fail.

## Expected time

I ran `ddmin` over this recording with an in-memory model of inventory. Without slicing it needs 257 different replays, covering about 113,000 messages. At the measured 16 ms per message:

| Workers | Estimate |
|---|---|
| 1 | About 30 minutes |
| 4 | 10 to 15 minutes. Some rounds have few candidates, and workers share one machine |

With slicing, nearly all the time goes to the 3 confirming replays: about 3.5 minutes with 1 worker.

The kill checks reuse the time of a 4-worker run, so `shrink:verify` should take about 1 to 1.5 hours in total.

## Questions for you

1. **Drop messages after the violation?** Every confirming replay stops at the message that breaks the invariant, so later messages cannot matter. Dropping them saves about 11% here, and what is left still fails in the same way. If a recording has several valid answers, it could lead to a different one. The README does not mention this step. I recommend doing it.
2. **Is over an hour acceptable for `shrink:verify`?** Otherwise the kill checks could use a smaller recording, with the 5,088-message one kept for the main result and the timings. I recommend the full size, since your criteria name it.

## Not in this milestone

Any API or web app, Kubernetes, KEDA, Cloud Storage, and a fix for recordings of crashed services.
