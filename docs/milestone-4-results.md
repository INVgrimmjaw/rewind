# Milestone 4 results

Measured on 2026-12-26 with `npm run shrink:verify` (small recording) and `npm run shrink:verify -- --full` (5,088 messages), on one Windows laptop with 12 logical CPUs and Docker Desktop, on mains power. Both runs passed with exit code 0. The small one took 333 s, the full one 4,002 s.

## Criteria

All results below are from the 5,088-message recording.

| Criterion | Result | Evidence |
|---|---|---|
| 5,000 messages shrink to the expected 4 | **Pass** | All 7 completed sessions found seq 365, 2316, 4244 and 4245 |
| `ddmin` works with slicing turned off | **Pass** | 230 replays, 34 winning candidates on the way from 4,245 messages to 4 |
| Same result after killing a worker mid-search | **Pass** | Identical result and search path. 1 replay was in flight on that worker and was run again. 16 were finished, and none of those ran again |
| Same result after killing and restarting the coordinator mid-search | **Pass** | Its database was killed with it. Identical result and search path. All 16 finished verdicts were reused from disk. 4 replays were in flight, and none had to be run twice, because the workers finished them meanwhile |
| 1 worker and 4 workers give the same result | **Pass** | Identical result, and the same winning candidate in every round |
| A job that keeps failing reaches `rewind.jobs.dead` and does not hang the session | **Pass** | Dead after 4 attempts. The session ended with the expected 4 and a note that 1 candidate could not be replayed |
| No cached verdict from an infrastructure failure | **Pass** | The dead job had no cache entry; all other replays did. A new session replayed only that candidate and took the other 11 from the cache |
| Cancelling | **Pass** | The session ended after 258 ms, and all 3 running replays stopped |
| Milestones 1 to 3 still pass | **Pass** | 149 unit tests, types and lint. `demo:verify`: 10 of 10 runs went negative for the expected SKU only, 10 of 10 without the duplicate did not. `replay:verify`: 20 of 20 replays identical |

A delivery limit of 3 means one try and up to 3 more, so a dead job was attempted 4 times.

## 1 worker and 4 workers

Without slicing, so that `ddmin` does the work:

| Recording | 1 worker | 4 workers | Speed-up |
|---|---|---|---|
| 5,088 messages | 1,172.5 s, 191 replays | 563.7 s, 230 replays | 2.1 times |
| 86 messages | 61.4 s, 80 replays | 32.7 s, 93 replays | 1.9 times |

Four workers are not four times as fast. Many rounds have only a few candidates worth replaying, all workers share one machine, and they also start replays that turn out not to be needed. That last point is why they run more of them.

With slicing, the 5,088-message recording takes 129.1 s with 4 workers.

## Replay counts

5,088-message recording:

| Session | Workers | Seconds | Replays | Repeats | From the cache | Cancelled | Attempts |
|---|---|---|---|---|---|---|---|
| Not sliced | 4 | 563.7 | 230 | 126 | 0 | 35 | 265 |
| Not sliced | 1 | 1,172.5 | 191 | 126 | 0 | 74 | 216 |
| Not sliced, worker killed | 4 | 822.0 | 233 | 126 | 0 | 32 | 265 |
| Not sliced, coordinator killed | 4 | 735.4 | 232 | 126 | 0 | 33 | 264 |
| Sliced | 4 | 129.1 | 18 | 0 | 0 | 0 | 18 |
| Sliced, one dead job | 2 | 261.6 | 17 | 0 | 0 | 0 | 21 |
| Sliced, after the dead job | 2 | 149.1 | 7 | 0 | 11 | 0 | 7 |

- **Replays** finished with a verdict.
- **Repeats** were answered by an identical candidate earlier in the same session.
- **Cancelled** candidates were no longer needed. Some had already started, so there are more attempts than replays.

Replay counts differ slightly between runs with 4 workers, because it depends on timing which unneeded replays finish before they are cancelled. The path of the search does not depend on timing.

## Final message set

| seq | Type | Message ID | Entities |
|---|---|---|---|
| 365 | `inventory.restocked` | `restock-0365` | `sku:SKU-0369` |
| 2316 | `order.placed` | `31cc8680-6279-46b6-85da-b7dcb3b9645f` | `order:order-1290`, `sku:SKU-0369` |
| 4244 | `payment.completed` | `247c89b0-a4ab-40a5-8b39-f6b14eb1577e` | `order:order-1290`, `sku:SKU-0369` |
| 4245 | `payment.completed` | `247c89b0-a4ab-40a5-8b39-f6b14eb1577e` | `order:order-1290`, `sku:SKU-0369` |

The last two are the same message, delivered twice. For the small recording the answer is seq 7, 15, 35 and 36.

## Found and fixed on the way

- **A session could hang after a restart.** A verdict that arrived between looking up a job and starting to wait for it was missed. The unit test that crashes the coordinator at every possible point found it.
- **The dead job check could pass or fail depending on earlier scenarios**, whose cached verdicts answered its candidate. It now starts with an empty cache.
- **The cancel check failed on the small recording.** Workers look for a cancellation once a second, and those replays are shorter than that. The check now always cancels a session on the large recording. What it asserts did not change.
- **Starting the service was most of the time for short candidates.** The image now holds bundled services, and the Kafka client is loaded only in live mode.

## Limits of this evidence

- Every timing is from a single run on a laptop that was also in use.
- The small check takes 5 to 6 minutes on this machine, not the "couple of minutes" that was asked for. More than a minute of that is starting containers.
- Taking over a session after a coordinator crash can take up to 30 seconds, until the old lock expires.
