# Milestone 4 plan: automatic shrinking

**Status:** approved on 2026-12-26, with the additions marked "added on approval", and built. See [the results](milestone-4-results.md).

Give Rewind a recording and an invariant, and get back the few messages that break it, even if workers or the coordinator die on the way.

## Flow

```text
CLI -> rewind.commands -> coordinator -> rewind.jobs -> workers -> rewind.results -> coordinator
                              |                            |
                     PostgreSQL: sessions, verdicts        throwaway database, one per worker
                     Redis: cache, cancel, lock, progress
```

1. **Confirm.** Replay the full recording 3 times. All `FAIL` with the same violation: continue. All the same but not `FAIL`: `NOT_REPRODUCED`. Anything else: `FLAKY`.
2. **Shorten** (added on approval). Drop every message after the one that broke the invariant. Replay what is left once. It must break the same invariant on the same SKU at the same message, otherwise go back to the full recording.
3. **Slice.** Keep the messages that share an entity with the one that broke the invariant. Replay the slice once. If it does not `FAIL`, go back to the result of step 2.
4. **Shrink.** Run `ddmin`. Each candidate is one job, unless its verdict is already known.
5. **Verify.** Replay the result 3 times. All must `FAIL`, otherwise `FLAKY`.

## Decisions

| Topic | Decision | Reason |
|---|---|---|
| Same bug | A job can name the violation it expects, for example the SKU. The replay continues past other violations, and a candidate that shows only those is `UNRESOLVED` | The README says the search must not drift to another bug. Another SKU going negative would be one |
| `ddmin` changes | `test` also gets `{ round, index, signal }`. The signal aborts when the candidate's verdict is no longer needed | Gives the coordinator the job's position and the moment to cancel. Still no I/O, and existing calls work unchanged |
| Choosing the winner (added on approval) | The lowest-index failing candidate, never the first to finish | Every run takes the same path, so 1 worker and 4 workers give the identical message set |
| Cancelling a round | Set `rewind:cancel:{sessionId}:{round}` to the lowest index known to fail. The winner cannot have a higher index. Workers skip higher indexes when they pick up a job, and check once a second during a replay | A plain flag could also cancel the lower-indexed jobs that decide the winner |
| Skipped jobs | The worker reports `CANCELLED`, which is never saved as a verdict | It says nothing about the messages |
| Resume | Save every verdict in PostgreSQL before using it. After a restart, run `ddmin` again from the start with the saved verdicts | `ddmin` always takes the same path, so it reaches the same point without repeating finished replays. No search state to save |
| Repeated results | A job's verdict is inserted once, keyed by `jobId`. Later copies are acknowledged and ignored | Workers may run a job twice |
| `jobId` | Derived from the session, phase, round, index and attempt | A restarted coordinator recognises results of jobs it sent before the restart |
| Jobs after a restart (added on approval) | Each job is saved before it is published and marked once RabbitMQ confirms it. A restarted coordinator publishes only unmarked jobs and waits for the rest | Queued and running jobs survive in RabbitMQ. Publishing them again would repeat replays |
| Jobs lost with RabbitMQ's data | If nothing happens for longer than a replay may take and the queue is empty, waiting jobs are published again | The session does not hang |
| Broken connections | The coordinator or worker exits, and Docker restarts it | One recovery path, the same as for a crash |
| Infrastructure failure | The worker rejects the job without a verdict, so it is redelivered. After the delivery limit of 3 it goes to `rewind.jobs.dead` | A database outage is not evidence about the messages |
| Dead jobs | The coordinator reads `rewind.jobs.dead` and uses `UNRESOLVED` for that session only. It is marked as infrastructure and never put in the cache. The result says how many candidates could not be replayed | The session ends instead of hanging, and later sessions are not misled |
| Dead jobs while confirming or verifying | The session ends as `ERROR` | "Could not replay" must not look like "flaky" or "not reproduced" |
| Lock | `rewind:lock:session:{id}` with a random token, 30 seconds, renewed every 10. A coordinator that loses it stops | Two coordinators never run one session |
| Redis is lost | The cache is only a shortcut and PostgreSQL has the verdicts. If the lock cannot be renewed, the session pauses until it can | Everything in Redis can be rebuilt |

### Cache key

`SHA-256(recording ID, service build, invariant version, expected violation, ordered seqs)`

There are no image digests to read outside Kubernetes, so "service build" is a hash of the compiled files in the worker image. A code change therefore never reuses an old verdict. Confirm and verify replays bypass the cache, because repeating them is their purpose.

Timeouts are saved for the session but not cached either, because a slow machine can cause them.

### Workers

- Each worker is a container from the existing replayer image, started in worker mode. It has prefetch 1 and its own database, `replay_1` to `replay_4`.
- The order is: replay, publish the result, wait for the publisher confirm, then acknowledge the job.
- `docker compose --scale` cannot give each copy its own database, so a worker claims a free one with the advisory lock that already protects replays.
- Recordings are mounted read-only. A worker keeps the last recording in memory instead of reading it for every job.

## Storage

Rewind gets its own Compose file and its own PostgreSQL on a volume. The shop's database is held in memory and is wiped by every demo run, which would lose sessions on a restart. The existing recording index moves to the new one. Replays use a third, in-memory PostgreSQL.

| Table | Contents |
|---|---|
| `sessions` | Recording, invariant, options, status, result, reason, timestamps |
| `replays` | One row per job: `jobId`, session, phase, round, index, hash, when it was published, verdict, violation, and whether the verdict came from a replay, the cache or infrastructure |
| `attempts` | Every time a worker started a job. Shows which replays ran more than once |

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
| `npm run shrink:verify` | Runs every check below on the small recording |
| `npm run shrink:verify -- --full` | The same on the 5,088-message recording |

## Checks

The same checks run on two recordings, both kept in `fixtures/recordings` (added on approval):

- a small one, for development and CI, meant to take a couple of minutes
- a 5,088-message one, whose expected answer is seq 365, 2316, 4244 and 4245. The milestone passes only on this one

| Check | How |
|---|---|
| Shrinks to the expected 4 | With slicing |
| `ddmin` properly tested | Slicing off, 4 workers. The slice for this bug is already exactly the 4 messages, so only this run exercises the search |
| Killing a worker (extended on approval) | `docker kill` a worker while it is replaying, mid-search and without slicing. Finished replays are not repeated, only the replay that was running on that worker is, and the result matches an uninterrupted run |
| Killing the coordinator (extended on approval) | Kill it and its database mid-search and start both again. Finished replays are reused from disk, any repeated replay was running at that moment, and the result matches an uninterrupted run |
| 1 worker and 4 workers | Both without slicing. Same result; both times go in the README |
| Dead jobs | Workers that always fail on one chosen candidate. Its job reaches `rewind.jobs.dead`, and the session still ends |
| Cancelling | A cancelled session ends, and its jobs stop |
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

## Answers

1. Messages after the violation are dropped, with the confirming replay described in step 2.
2. The full check uses the 5,088-message recording, even though it takes over an hour.

## Not in this milestone

Any API or web app, Kubernetes, KEDA, Cloud Storage, and a fix for recordings of crashed services.
