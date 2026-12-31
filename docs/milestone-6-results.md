# Milestone 6 results

Measured on 2026-12-26 in GitHub Actions, on runners with 4 CPUs and 16 GB. No cluster ran on the PC. The numbers are from the [last complete run](https://github.com/INVgrimmjaw/rewind/actions/runs/51963321147), on the final code of Rewind, unless stated otherwise. It took 1,573 s, and all 77 checks passed.

**Criterion: adding workers measurably shortens a session. Pass.** A second worker makes the search of all 5,088 messages about 25% shorter. On the 86-message recording it makes no clear difference.

**One problem was open at the time:** the image that Docker Compose used for the demo shop's Kafka sometimes did not start, which made `demo:verify` fail in about 1 of 4 runs. It did not touch anything in the table below, and [another image](decisions.md#19-which-kafka-image-does-the-demo-shop-use) has solved it since.

## Criteria

| Done when | Result |
|---|---|
| Both samples shrink to the expected 4 through the web app | **Pass.** 7, 15, 35, 36 and 365, 2316, 4244, 4245, in Chrome |
| 1 worker and 2 give the same result, with both times recorded | **Pass.** Same messages, and the same winning candidate in every round, in 12 searches. [Times](#one-worker-and-two) |
| Workers scale from zero, then back to zero | **Pass.** The first replay began 17 s after the button was pressed (10 s in an earlier run). Workers stopped 63 s after the search |
| Deleting a worker pod and the coordinator pod mid-search changes nothing | **Pass.** The worker handed back the job it was replaying. The coordinator was deleted after 17 verdicts, and a new one continued. Same result by the same path |
| A sandbox reaches RabbitMQ, but not the internet or the main PostgreSQL | **Pass.** [Details](#what-a-sandbox-can-reach) |
| A clean install works after `k8s:down` | **Pass.** The cluster was deleted and installed again, with nothing left of earlier searches, and found the 4 messages |

Also checked:

- There were never more workers than the limit, in 20 measurements.
- One healthy job was handed back 5 times, more often than it may fail. It did not become a dead letter.
- At the end every queue was empty, `rewind.jobs.dead` included.

## One worker and two

Each search ran twice with 1 worker and twice with 2, in the order 1, 2, 2, 1, without cached verdicts and starting from zero workers. "Replaying" is the time from the first replay to the end, so it leaves out starting the workers. Times are in seconds.

| Search | Workers | Start to end | Replaying | Replays |
|---|---|---|---|---|
| 5,088 messages, all of them | 1 | 172.3 and 165.7 | 160.3 and 156.8 | 208 and 204 |
| | 2 | 127.9 and 127.6 | 113.8 and 115.3 | 220 and 221 |
| 5,088 messages, related ones first | 1 | 44.4 and 44.4 | 29.2 and 30.2 | 18 and 18 |
| | 2 | 33.8 and 35.6 | 24.2 and 24.6 | 18 and 18 |
| 86 messages, all of them | 1 | 25.4 and 30.0 | 16.5 and 15.8 | 83 and 81 |
| | 2 | 25.6 and 26.8 | 11.1 and 11.5 | 89 and 90 |

An [earlier complete run](https://github.com/INVgrimmjaw/rewind/actions/runs/51957892384), before the database fix below, on another runner:

| Search | 1 worker, start to end | 2 workers, start to end |
|---|---|---|
| 5,088 messages, all of them | 152.5 and 154.6 | 113.8 and 116.6 |
| 5,088 messages, related ones first | 35.2 and 34.3 | 30.5 and 31.7 |
| 86 messages, all of them | 30.0 and 26.4 | 25.5 and 20.6 |

- **The README box is ticked** by [a rule](decisions.md#12-when-are-2-workers-clearly-faster-than-1) fixed before measuring: on the longest search, every run with 2 workers must be faster than every run with 1. Both runs meet it.
- **Short searches do not benefit clearly.** 2 workers replay the 86 messages in less time, but starting them takes 9 to 15 seconds and varies as much as the gain. In the last run, one search with 1 worker was the fastest of the four.
- **Why not twice as fast?** Some steps are a single replay. With 2 workers some replays turn out not to be needed. Both workers share one machine with everything else.

## What a sandbox can reach

Tried from inside a sandbox pod:

| Address | With the policy | Without it |
|---|---|---|
| RabbitMQ 5672, Redis 6379, recordings 8080 | Reached | Not tried |
| `1.1.1.1:443`, `github.com:443` | Blocked | Reached |
| Main PostgreSQL 5432 | Blocked | Reached |
| Kubernetes API 443 | Blocked | Reached |
| RabbitMQ management 15672, Rewind's API 80 | Blocked | Reached |

Removing the policy shows that the policy does the blocking, not a missing route. With the policy back, they were blocked again.

**Passwords.** In the container of the service under test, 3 processes and 6,829 files were searched for the passwords of RabbitMQ, Redis and the main PostgreSQL. None was found. The replayer has those of RabbitMQ and Redis only.

## Memory

The most that each container used, in MB:

| Container | Peak | Limit |
|---|---|---|
| Worker: PostgreSQL | 82 | 320 |
| Worker: service under test | 41 | 256 |
| Worker: replayer | 55 | 512 |
| API and web app | 60 | 384 |
| Coordinator | 57 | 384 |
| PostgreSQL | 112 | 256 |
| RabbitMQ | 185 | 512 |
| Recordings server | 29 | 128 |
| Redis | 11 | 96 |

KEDA and Kubernetes itself were not measured.

## Does handing back a job count as a failure?

No. This was tested on the real `rabbitmq:4.4.2-alpine` before the code for stopping was written. A job handed back 10 times with `basic.nack` still had a failure count of 0. A job rejected with `basic.reject` became a dead letter after 4 attempts. `npm run handback:verify` repeats this, and also uses the code of the workers.

## Bugs that the checks found in Rewind

| Bug | Fix |
|---|---|
| **A stopping worker could lose its last answer** to RabbitMQ, which then counted a healthy job as failed | It closes its channel before its connection |
| **A busy worker could stop as if it were idle**, if its first job arrived while it was starting | The idle timer does not run during a job |
| **Workers could disturb each other while claiming a database.** One worker emptying its database closed the connection of another that was only asking whether it was free. The replay was repeated, so results were right, but it counted as a failed attempt | Emptying a database leaves connections of other workers alone |

The third bug made `shrink:verify` fail in 2 of 7 runs. `npm run startup:verify` now provokes it: before the fix 88 of 1,000 claims failed, after it none of 8,000.

## Checks with Docker Compose

| Check | Result |
|---|---|
| Unit tests, types and lint | Pass, 317 tests |
| `shrink:verify`, 86 messages | Pass, 10 of 10 runs after the database fix |
| `shrink:verify -- --full`, 5,088 messages | Pass in 568 s, all scenarios. Run once, before the database fix |
| `web:verify` | Pass |
| `replay:verify` | Pass |
| `handback:verify` | Pass |
| `startup:verify` | Pass |
| `demo:verify` | **Fails sometimes.** The last version passed 11 of 15 runs. In the other 4, Kafka did not start. [Solved since](decisions.md#19-which-kafka-image-does-the-demo-shop-use) |
| Demo shop on Kubernetes | Pass, run once, before the database fix: 220 messages recorded and shrunk to 4, with stock 1, 1, 0, −1 |

## GitHub Actions minutes

| Workflow | Runs | Failed | Minutes |
|---|---|---|---|
| Kubernetes | 7 | 2 | 91 |
| Checks | 66 | 13 | 166 |
| **Total** | **73** | **15** | **257** |

Each run is rounded up to a full minute, as GitHub does. The repository is public, so none of them count towards the 2,000 free minutes. 48 of the 73 runs repeated or examined the two checks that failed only sometimes, and the start-up problems behind them.

## What this does not show

- **Real Cloud Storage.** Sandboxes read recordings from Rewind's own small server, which speaks the same read API, without signing in.
- **More than 2 workers**, or workers on more than one machine.
- **Cleaning up finished Jobs.** Kubernetes is told to delete them after 10 minutes. No check waits to see it.
