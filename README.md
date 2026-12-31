# Rewind

**A flight recorder for microservices that finds the exact messages that caused a bug.**

Rewind records the events flowing between services. When something breaks, it replays them in isolated Kubernetes sandboxes and keeps removing messages until only the ones needed to reproduce the failure are left.

> 5,000 recorded messages in, 4 messages out: "these, in this order, make stock go negative."

[![A field of 5,088 coloured squares, one for each message. Most of them fade in steps, until 4 messages are left.](docs/demo.gif)](docs/demo.mp4?raw=true)

**[Download the demo video](docs/demo.mp4?raw=true)** (75 seconds, 3 MB, no sound). It shows a real search, which took 77 seconds. The moving picture above is about 10 times faster than that.

**Status:** milestones 1 to 6 are built: the `ddmin` algorithm, the demo shop, record and replay, automatic shrinking, the web app, and Kubernetes. Of milestone 7, everything is built except the deployment itself, so there is no public demo yet. This README is the specification. Tick off the [milestones](#milestones) as they are built, and keep this file accurate in every commit.

## Contents

- [The problem](#the-problem)
- [How it works](#how-it-works)
- [Architecture](#architecture)
- [Why each technology is here](#why-each-technology-is-here)
- [The demo shop and its planted bug](#the-demo-shop-and-its-planted-bug)
- [Running the demo shop](#running-the-demo-shop)
- [Recording and replaying](#recording-and-replaying)
- [Finding a bug in the web app](#finding-a-bug-in-the-web-app)
- [Shrinking a recording](#shrinking-a-recording)
- [The shrinking algorithm](#the-shrinking-algorithm)
- [Making replays deterministic](#making-replays-deterministic)
- [Contracts](#contracts)
- [Replay sandboxes](#replay-sandboxes)
- [Running on Kubernetes](#running-on-kubernetes)
- [Web app](#web-app)
- [Repository layout](#repository-layout)
- [Milestones](#milestones)
- [Testing](#testing)
- [Deploying to GCP](#deploying-to-gcp)
- [Scope and limitations](#scope-and-limitations)

## The problem

Event-driven systems fail because of combinations: a duplicate delivery, an unexpected order, a retry at the wrong moment. Logs show thousands of events around the failure but not which ones mattered. Reproducing the bug by hand can take days.

Rewind automates that search. Its core is **delta debugging** (the `ddmin` algorithm by Andreas Zeller and Ralf Hildebrandt), applied to recorded service messages and run in parallel on Kubernetes.

## How it works

1. **Record.** Services use a small Node SDK. Every message a service handles is first copied to a Kafka capture topic.
2. **Detect.** An invariant is broken, such as `onHand >= 0`. The user opens the recording and picks that invariant.
3. **Confirm.** Rewind replays the full recording in a sandbox. If the failure does not reproduce reliably, it stops and says so.
4. **Shrink.** The coordinator splits the messages into candidate subsets. Workers replay the candidates in parallel and report pass or fail.
5. **Explain.** The UI shows the minimal set of messages on a timeline, with a downloadable file that reproduces the bug.

## Architecture

```mermaid
flowchart LR
  subgraph Shop["Demo shop"]
    O[orders]
    P[payments]
    I[inventory]
  end

  Shop <-->|business events| K[(Kafka)]
  Shop -->|captured deliveries| K
  K --> R[recorder]
  R -->|recording files| G[(Cloud Storage)]
  R -->|metadata| DB[(PostgreSQL)]

  UI[React app] <-->|REST and SSE| API[Express API]
  API --> DB
  API -->|start session| Q[(RabbitMQ)]
  Q <-->|commands, jobs, results| C[coordinator]
  C --> DB
  C <-->|verdict cache, progress| X[(Redis)]
  X -->|live progress| API

  Q <-->|jobs, results| S["Sandbox pods x N"]
  G -->|recording| S
```

| Component | Responsibility |
|---|---|
| `orders`, `payments`, `inventory` | Demo services that produce realistic traffic and contain a planted bug |
| `sdk` | Wraps consuming, publishing, the clock and ID generation; captures deliveries |
| `recorder` | Reads the capture topic, writes recordings to object storage and an index to PostgreSQL |
| `api` | Express REST API, plus Server-Sent Events for live progress |
| `coordinator` | Runs the shrinking algorithm, creates jobs, collects verdicts |
| `replayer` | Runs in each sandbox pod, feeds messages to the service and checks the invariant |
| `web` | React app, served by `api` |

## Why each technology is here

| Technology | Role | Why not one of the others |
|---|---|---|
| **Kafka** | Business events and the capture log | Consumers can re-read history. RabbitMQ classic and quorum queues drop a message once it is acknowledged |
| **RabbitMQ** | Session commands, replay jobs and results | Each job needs one worker, its own ack, redelivery and dead-lettering |
| **Redis** | Verdict cache, cancellation flags, locks, live progress | Fast, short-lived shared state. Everything in it can be rebuilt |
| **PostgreSQL** | Sessions, recording index, demo shop data | Durable, relational state |
| **Kubernetes** | Isolated sandboxes that scale with the queue | Resource limits, network isolation and automatic cleanup |
| **Google Cloud** | GKE, Artifact Registry, Cloud Storage | Hosting for the live demo |

## The demo shop and its planted bug

### Event flow

Kafka orders messages only within a partition, never across topics. If `orders` and `payments` both reacted to the same order, `inventory` could see the payment before the order. So each step waits for an event that proves the previous step was saved:

| Step | Service | Waits for | Then publishes |
|---|---|---|---|
| 1 | traffic generator | nothing | `inventory.restocked` |
| 2 | `inventory` | `inventory.restocked` | `stock.added` |
| 3 | traffic generator | `stock.added` for **every** restock | `order.requested` |
| 4 | `orders` | `order.requested` | `order.placed` |
| 5 | `inventory` | `order.placed` | `stock.reserved` or `stock.rejected` |
| 6 | `payments` | `stock.reserved` | `payment.completed` |
| 7 | `inventory` | `payment.completed` | `stock.committed` |

A service publishes only after its database transaction has committed. Payment is therefore never charged before the stock is reserved, and orders never race the restocks.

### Inventory

`inventory` keeps two numbers for each SKU: `onHand` and `reserved`. Available stock is `onHand - reserved`.

| Message | What the handler does |
|---|---|
| `inventory.restocked` | Creates the SKU if needed and increases `onHand` |
| `order.placed` | Reserves stock and publishes `stock.reserved`, or publishes `stock.rejected` if not enough is available |
| `payment.completed` | Ignores orders with no reservation; otherwise decreases `onHand` and `reserved` |

**The bug:** `payment.completed` does not check whether that order was already committed. Kafka consumers commonly run with at-least-once delivery, so a redelivered payment reduces stock twice. The demo makes this happen on demand: `payments` publishes `payment.completed` twice, with the same `messageId`, for one order chosen by the seed.

**Invariant:** `onHand >= 0` for every SKU.

**Expected minimal reproduction:**

| # | Message | State afterwards |
|---|---|---|
| 1 | `inventory.restocked` sku=A qty=1 | onHand 1 |
| 2 | `order.placed` order=42 sku=A qty=1 | onHand 1, reserved 1 |
| 3 | `payment.completed` order=42 | onHand 0, reserved 0 |
| 4 | `payment.completed` order=42 (redelivery) | onHand **-1** |

These are the messages `inventory` receives. `stock.reserved` is not among them because `inventory` sends it.

Removing any one of the four makes the failure disappear, so this is the known correct answer for the end-to-end test. The traffic generator hides these messages among thousands of unrelated ones.

## Running the demo shop

You need Node.js 24 or later and Docker. Run `npm install` once, then:

| Command | What it does |
|---|---|
| `npm run demo` | Deletes the demo's containers and data, starts empty ones, runs seed 42 and shows the stock of the expected SKU going negative |
| `npm run demo -- --no-duplicate` | The same run without the duplicate payment. No stock goes negative |
| `npm run demo -- --seed 7 --orders 500` | A different or larger run |
| `npm run demo:verify` | 10 runs with the duplicate and 10 without, each from empty containers. Takes about 6 minutes |
| `npm run startup:verify` | Checks that the shop starts even if Kafka crashes first, and that workers can claim databases at the same moment |
| `npm run demo:down` | Removes the containers that `npm run demo` leaves running |
| `npm test` | Unit and property-based tests. Needs no Docker |

A run passes only if the final stock of every SKU matches what the seed predicts, and no stock event ever showed an unexpected negative number. Kafka uses port 19092 and PostgreSQL port 15432; set `KAFKA_PORT` or `POSTGRES_PORT` to change them.

The services run as local Node processes for the length of the run. Each handles one message at a time: commit the database transaction, publish, then commit the Kafka offset. After a crash the last message is delivered again, so handlers are safe to run twice. The one exception is the planted bug, which means a crash can also trigger it.

## Recording and replaying

`npm run demo` leaves Kafka and PostgreSQL running, so its traffic can be recorded and replayed:

```sh
npm run demo
npm run record                                   # prints the recording's details, including its uri
npm run replay -- <uri>                          # FAIL
npm run replay -- <uri> --seqs 12,57,141,142     # replays only these messages
npm run demo:down
```

| Command | What it does |
|---|---|
| `npm run record -- --service inventory` | Saves everything captured for a service so far to `.rewind/recordings`, and its metadata to Rewind's own PostgreSQL, which it starts if needed |
| `npm run replay -- <path or uri>` | Resets a throwaway database, replays the recording and prints `FAIL`, `PASS` or `UNRESOLVED` |
| `npm run replay:local -- <path or uri>` | The same without a container. Slower on Windows and macOS, but needs no image build |
| `npm run replay:verify` | The milestone 3 check: records a run and replays it 20 times, then tries the 4 expected messages with and without each one |
| `npm run lint` | Checks service handlers for banned clock and randomness calls |

The replayer starts the service in replay mode in a new process, delivers one message at a time and checks the invariant after each. It stops at the first violation and names the message that caused it. Its exit code is 0 for `PASS`, 1 for `FAIL`, 2 for `UNRESOLVED` and 3 when it could not run, for example because the database is down. That last case is not a verdict.

A replay may take 30 seconds, plus 0.1 seconds for each message, before it counts as `UNRESOLVED`. Change this with `--timeout-ms`.

### Replay speed

A replay makes about seven small database round trips per message, one of them to check the invariant. The network between the service and PostgreSQL therefore decides its speed, so `npm run replay` runs the replayer in a container next to the database.

Measured on one Windows machine with Docker Desktop, replaying a 5,088-message recording that fails at message 4,245:

| Setup | Time | Per message |
|---|---|---|
| Replayer on Windows, using `fetch` | 228 s | 54 ms |
| Replayer on Windows, using `node:http` | 141 s | 33 ms |
| Replayer in a container next to PostgreSQL | 67 s | 16 ms |

## Finding a bug in the web app

```sh
npm install
npm run rewind:up        # prints the address, http://localhost:8080
```

Everything else happens in the browser:

1. Pick a recording. Two samples with a known answer are included, and recordings made with `npm run record` appear by themselves.
2. Press **Find the cause**.
3. Watch messages fade as they are ruled out. The search runs on the server, so the page can be closed, reloaded or opened twice.
4. Read the messages that are left, with the stock after each one, and download them as a recording.

The app has no accounts, so it is published on this machine only. Set `REWIND_PORT` to use another port. To work on the screens with live reload, run `npm run dev -w apps/web` next to it.

`npm run demo:video` records the demo video with the same web app. It needs Microsoft Edge and `ffmpeg`. The **Demo video** workflow does it in GitHub Actions.

`npm run web:verify` is the milestone 5 check. It starts Rewind with no data and finds the bug in a real browser, using only what a person can click. It needs Microsoft Edge, or Chrome with `-- --browser chrome`.

## Shrinking a recording

The same from the command line:

```sh
npm run rewind:up -- --workers 4        # the web app, coordinator, workers and what they need
npm run shrink -- <recording>           # prints the messages that cause the failure
npm run rewind:down
```

To try it without recording anything, use `fixtures/recordings/small.ndjson.gz` (86 messages) or `large.ndjson.gz` (5,088 messages).

| Command | What it does |
|---|---|
| `npm run rewind:up -- --workers 4` | Builds the image and starts Rewind with 1 to 8 workers (default 2). Run it again to change the number |
| `npm run shrink -- <path or uri>` | Starts a session and follows it. `--no-slice` skips slicing, `--no-cache` ignores verdicts of earlier sessions, `--detach` does not wait |
| `npm run shrink:watch -- <session>` | Follows a session that is already running |
| `npm run shrink:cancel -- <session>` | Cancels a session |
| `npm run rewind:down` | Removes the containers. Sessions stay in Docker volumes |
| `npm run shrink:verify` | The milestone 4 check on the small recording. Takes about 6 minutes |
| `npm run shrink:verify -- --full` | The same on the 5,088-message recording. Takes over an hour |

The ports are 15674 for RabbitMQ, 16379 for Redis and 15433 for PostgreSQL. Change them with `REWIND_RABBITMQ_PORT`, `REWIND_REDIS_PORT` and `REWIND_POSTGRES_PORT`. Sessions run one after another.

### What happens when something breaks

| Failure | What Rewind does |
|---|---|
| A worker is told to stop, for example because its pod is deleted | It hands its job back, and another worker takes it. This does not count as a failure |
| A worker dies | RabbitMQ gives its job to another worker. Only that replay is repeated |
| The coordinator or its database dies | On restart it runs the search again from the start, answered by the verdicts saved in PostgreSQL. Replays that were queued or running are not published again. Taking over the session can take 30 seconds, until the old lock expires |
| A replay fails for reasons outside the recording, such as a database outage | No verdict. The job is retried, then moves to `rewind.jobs.dead` and counts as `UNRESOLVED` for that session only. The result says so, since it may then not be minimal |
| That happens while confirming or verifying | The session ends as `ERROR` |
| Redis is unavailable | Nothing is lost. The coordinator starts no new replays until it can renew its lock |
| A connection breaks | The process exits and Docker starts it again, as after a crash |
| Rewind's code changes during a session | The session ends as `ERROR`, because verdicts of different code must not be mixed |

### How long it takes

Measured on one Windows laptop with Docker Desktop, without slicing, so that `ddmin` does the work. Both runs give the identical message set, by the same path:

| Recording | 1 worker | 4 workers |
|---|---|---|
| 5,088 messages | 1,172.5 s (191 replays) | 563.7 s (230 replays) |
| 86 messages | 61.4 s (80 replays) | 32.7 s (93 replays) |

Four workers start some replays that turn out not to be needed, so they run more of them. With slicing, the 5,088-message recording takes 129.1 s with 4 workers. Every result is in [docs/milestone-4-results.md](docs/milestone-4-results.md).

## The shrinking algorithm

### Verdicts

| Verdict | Meaning |
|---|---|
| `FAIL` | The same invariant broke. This candidate still reproduces the bug |
| `PASS` | The replay finished and the invariant held |
| `UNRESOLVED` | The replay crashed, timed out or showed only a different violation. Treated as "does not reproduce" |

Matching on the **same** invariant matters. Otherwise the search can drift to an unrelated bug.

### Steps

**1. Confirm.** Replay the full recording 3 times. All three must break the same invariant for the same entity, such as one SKU, at the same message. From here on, only that violation counts as `FAIL`.

**2. Shorten.** Drop every message after the one that broke the invariant. Then replay the shortened recording once, before shrinking it. It must show the same violation on the same SKU at the same message. If it does not, go back to the full recording.

**3. Slice.** Keep only messages that share an entity (such as the SKU or the order) with the message that broke the invariant. Replay the slice. If it still fails, continue with it; if not, go back to the result of step 2.

**4. Run `ddmin`.**

```text
ddmin(messages):
  n = 2
  while length(messages) >= 2:
    chunks = split(messages, n)

    if some chunk FAILs:
      messages = that chunk
      n = 2
    else if some complement (messages without one chunk) FAILs:
      messages = that complement
      n = max(n - 1, 2)
    else if n < length(messages):
      n = min(2 * n, length(messages))
    else:
      stop
  return messages
```

Messages always keep their original relative order.

**5. Verify.** Replay the final result 3 times. Report it only if every run fails.

### Guarantee

The result is **1-minimal**: removing any single message makes the failure disappear. It is not guaranteed to be the smallest possible reproduction. In the worst case the number of replays grows quadratically with the number of messages, which is why slicing, caching and parallel workers matter.

### Running it in parallel

- Publish every candidate in a round at once.
- If several candidates fail, pick the one with the lowest index, not the first to finish. The search then takes the same path every time.
- As soon as a candidate fails, cancel all higher-indexed ones through a Redis flag, because the winner cannot be among them. Lower-indexed ones continue, since one of them may still win.
- Look up each candidate in this session's verdicts, then in the verdict cache, before publishing it.

## Making replays deterministic

This is the hardest part of the project. If the same messages can give different verdicts, the search is meaningless.

| Source of randomness | How it is handled |
|---|---|
| Current time | Services call `ctx.now()`. It returns the delivery's `receivedAt`, both live and during replay |
| Random IDs | Services call `ctx.id()`. During replay it is derived from the delivery ID and a call counter |
| Concurrency | The replayer delivers one message at a time and waits for the handler to finish |
| Calls to other services | Not allowed inside handlers in version 1 |
| Published messages | Captured by the SDK in replay mode and never sent |
| Leftover state | The database is reset and the service restarted before every candidate |

An ESLint rule bans `Date.now()`, `new Date()`, `Math.random()` and `crypto.randomUUID()` in service handlers. Handlers also do not see a message's `occurredAt`, because captures do not store it.

Before shrinking, the full recording is replayed 3 times. If the results differ, the session ends as `FLAKY` with an explanation.

### SDK usage

```ts
import { createService } from "@rewind/sdk";

const service = createService({ name: "inventory" });

service.on("payment.completed", async (message, ctx) => {
  const { orderId } = message.payload;
  const stock = await commitStock(ctx.db, orderId, ctx.now());
  // `id` becomes the messageId. The rest is validated as the payload.
  await ctx.publish("stock.committed", { id: ctx.id(), orderId, ...stock });
});

await service.start();
```

`ctx.db` runs inside the message's transaction, and published events are sent only after it commits.

`REWIND_MODE=replay` starts the same service without Kafka. It then takes captured deliveries over local HTTP and returns the events it would have published.

To keep sensitive values out of recordings, give replacements for payload fields. The handler still sees the real values. Replacements must be valid for the field, so that the recording can be replayed:

```ts
createService({
  name: "inventory",
  redact: { "payment.completed": { amount: 1 } },
});
```

## Contracts

Define these once in `packages/contracts` as Zod schemas and validate at every boundary.

### Kafka topics

| Topic | Key | Purpose |
|---|---|---|
| `shop.orders` | `orderId` | `order.requested`, `order.placed` |
| `shop.payments` | `orderId` | `payment.completed` |
| `shop.inventory` | `sku` | `inventory.restocked`, `stock.added`, `stock.reserved`, `stock.rejected`, `stock.committed` |
| `rewind.capture` | `service` | One record per delivery received by a service |

The shop topics have one partition each, so `inventory` always sees orders in the same sequence and accepts or rejects the same ones on every run.

All records from one service share a key, so they land in one partition and stay ordered. That order must match the order in which handlers ran, so version 1 runs **one instance of each recorded service, handling one message at a time**.

### Captured delivery

```json
{
  "schemaVersion": 1,
  "deliveryId": "0b5c1c1e-6f0c-4f5e-9a51-1f1f0e6f7a10",
  "service": "inventory",
  "seq": 1842,
  "receivedAt": "2026-12-25T14:03:11.482Z",
  "source": { "topic": "shop.payments", "partition": 0, "offset": 991 },
  "type": "payment.completed",
  "messageId": "pay_7f3a",
  "causationId": "ord_42",
  "entities": ["order:42", "sku:A"],
  "payload": { "orderId": "42", "sku": "A", "amount": 499 }
}
```

Two deliveries of one message share a `messageId` but have different `deliveryId` values. Rewind must record both, because the duplicate is often the bug.

`seq` always rises but may have gaps. Messages that a service receives but has no handler for are not captured, since they cannot change its state.

### RabbitMQ

| Name | Type | Purpose |
|---|---|---|
| `rewind.commands` | Quorum queue | Start and cancel sessions |
| `rewind.jobs` | Quorum queue, delivery limit 3 | One replay per message, consumer prefetch 1. A job is tried once, then up to 3 more times |
| `rewind.results` | Quorum queue | Verdicts returned to the coordinator |
| `rewind.dlx` | Exchange | Receives jobs that exceed the delivery limit |
| `rewind.jobs.dead` | Quorum queue | Dead jobs. The coordinator records them as `UNRESOLVED` |

```json
{
  "jobId": "ses_01.4.2",
  "sessionId": "ses_01",
  "round": 4,
  "candidateIndex": 2,
  "recordingUri": "file:///recordings/rec_01.ndjson.gz",
  "build": "9f2c…",
  "seqs": [12, 57, 1841, 1842],
  "invariant": "stock-not-negative",
  "expected": "sku:A",
  "timeoutMs": 30400
}
```

`expected` names the violation to look for, and is null while confirming. `build` identifies the code to replay; a worker with other code refuses the job. `jobId` depends only on the job's place in the search, so a restarted coordinator recognises the results of jobs it sent before.

Workers report `started`, `finished` with a verdict, `cancelled`, or `returned` when they have to stop. The last two are not verdicts. They acknowledge a job only after its result has been published with a publisher confirm. A job can therefore run twice, so the coordinator ignores repeated results for the same `jobId`.

### Redis keys

| Key | Contents | Expiry |
|---|---|---|
| `rewind:verdict:{hash}` | Cached verdict | 7 days |
| `rewind:cancel:{sessionId}:{round}` | An index. Workers skip candidates of this round above it, and check once a second during a replay | 1 hour |
| `rewind:lock:session:{sessionId}` | Stops two coordinators running one session | 30 seconds, renewed |
| `rewind:progress:{sessionId}` | Pub/Sub channel for live progress | None |

`hash` is the SHA-256 of the recording's contents, the build, the invariant, the expected violation and the ordered `seqs`. The build is a hash of the compiled services, packages, replayer and invariants, so a code change never reuses an old verdict. Verdicts caused by an infrastructure failure or a timeout are never cached. Confirm and verify replays never use the cache, because repeating them is their purpose.

### Sessions in PostgreSQL

| Table | Contents |
|---|---|
| `sessions` | Recording, options, status and result |
| `replays` | One row per job: its place in the search, whether RabbitMQ has it, its verdict and where that came from |
| `attempts` | One row each time a worker starts a job. Shows which replays ran more than once |
| `recordings` | The recording index |

A job is saved before it is published, and marked once RabbitMQ has confirmed it. A verdict is saved before it is used. A restarted coordinator therefore needs no other saved state: `ddmin` always takes the same path, so running it again on the saved verdicts leads to the same point.

### REST API

| Method and path | Purpose |
|---|---|
| `GET /api/invariants` | The rules that can be checked |
| `GET /api/recordings` | List recordings |
| `GET /api/recordings/:id` | One recording with its earlier searches, and every message in brief |
| `GET /api/recordings/:id/messages` | Paged messages, filterable by type, entity and duplicates |
| `POST /api/sessions` | Start shrinking: `{ recordingId, invariant }`, with optional `slice` and `cache` |
| `GET /api/sessions` | List sessions, or those of one `recordingId` |
| `GET /api/sessions/:id` | Status, rounds and result |
| `GET /api/sessions/:id/events` | Live progress over SSE |
| `POST /api/sessions/:id/cancel` | Cancel a session |
| `GET /api/sessions/:id/reproduction` | Download the minimal reproduction |

`GET /healthz` is for health checks and says only that the API answers.

Errors are `{ "error": "..." }`. Live progress sends the whole state when the browser connects and after every change, always read from PostgreSQL. A Redis message only says when to look, and the API also looks every 2 seconds, so a lost message can delay the display but never make it wrong.

There are no accounts. To keep other websites from using the API through the browser, it answers only under its own host names (`ALLOWED_HOSTS`) and accepts only JSON.

For a public demo, the API can refuse more than it should handle. A limit counts for all visitors together, and one that is not set does not apply:

| Variable | Limits | Answer beyond it |
|---|---|---|
| `MAX_UNFINISHED_SESSIONS` | Searches that wait or run | 429 |
| `MAX_SESSIONS_PER_HOUR` | Searches started in the last hour | 429 |
| `MAX_WATCHERS` | Browsers that follow live progress | 503 |

Session status: `QUEUED`, `CONFIRMING`, `SHRINKING`, `VERIFYING`, then one of `DONE`, `NOT_REPRODUCED`, `FLAKY`, `CANCELLED` or `ERROR`.

## Replay sandboxes

This is how replays run on Kubernetes. With Docker Compose, each worker is one container that starts the service itself, and claims one of 8 throwaway databases in a shared in-memory PostgreSQL.

Starting a pod for every candidate would be too slow, so Rewind keeps a pool of warm pods. Each pod contains:

- **replayer**: takes a job, feeds in the messages, checks the invariant and publishes the verdict
- **service under test**: the same image as the live service. A small launcher starts it with `REWIND_MODE=replay`, as a new process for every candidate, when the replayer asks for it
- **postgres**: a throwaway database in memory, reset before each candidate

**Isolation rules**

- Sandboxes run in their own `rewind-sandbox` namespace.
- A NetworkPolicy allows traffic out only to RabbitMQ, Redis, object storage and DNS.
- The service container receives no credentials for shared infrastructure. It shares the pod's network address, so it can open a connection to RabbitMQ or Redis, but has no password for them.
- Containers run as non-root, on a read-only file system, with CPU and memory limits. Both namespaces refuse pods that do not.
- KEDA scales the pool on the length of `rewind.jobs`, down to zero when idle.

**Scaling**

- KEDA starts each worker as a Kubernetes Job: one per job in `rewind.jobs`, waiting or running, up to a limit.
- A worker handles many jobs. After 60 seconds without one it exits. Nothing else removes workers, so a busy one is never chosen.
- A worker that is told to stop hands its job back with `basic.nack`. RabbitMQ does not count that as a failure, so a healthy job never reaches `rewind.jobs.dead` this way. `npm run handback:verify` checks this on the RabbitMQ image in use.

## Running on Kubernetes

You need Docker, `kind`, `kubectl`, Helm and at least 7 GB of memory. With less, use the **Kubernetes** workflow in GitHub Actions, which runs the same commands.

| Command | What it does |
|---|---|
| `npm run k8s:up` | Creates a one-node `kind` cluster, builds and loads the image, installs KEDA and the chart, and prints the address, http://localhost:8081 |
| `npm run k8s:up -- --set demo.enabled=true` | The same with Kafka and the demo shop, which record something new |
| `npm run k8s:up -- --like-google-cloud` | Rehearses the deployment to Google Cloud: the same settings, with a stand-in for Cloud Storage. Check it with `npm run k8s:verify -- --like-google-cloud` |
| `npm run k8s:verify` | The milestone 6 check, in a real browser. It needs Chrome, or Edge with `-- --browser msedge`. It deletes the cluster and installs it again |
| `npm run k8s:down` | Removes everything, including the recordings and sessions in the cluster |

- Every call to a cluster names the context `kind-rewind` and uses its own configuration file in `.rewind`, so no other cluster can be reached.
- Passwords are new for each cluster. They are passed through standard input, and written to no file or command line.
- Settings are described in [deploy/helm/rewind/values.yaml](deploy/helm/rewind/values.yaml), such as `workers.max`.
- Sandboxes read recordings from a small read-only server that speaks Cloud Storage's read API. Behind it is a volume, or a bucket in Cloud Storage if `storage.bucket` is set. Only that server signs in to the bucket, so sandboxes need neither credentials nor the internet.

### One worker and two

Measured in GitHub Actions on a runner with 4 CPUs and 16 GB, each search twice, without cached verdicts and starting from zero workers. Times are from the start of the search to its end:

| Search | 1 worker | 2 workers |
|---|---|---|
| 5,088 messages, all of them | 172.3 s and 165.7 s | 127.9 s and 127.6 s |
| 5,088 messages, related ones first | 44.4 s and 44.4 s | 33.8 s and 35.6 s |
| 86 messages, all of them | 25.4 s and 30.0 s | 25.6 s and 26.8 s |

The second worker makes the longest search about 25% shorter. On 86 messages it makes no clear difference, because starting the workers takes most of the time. It does not halve the long search either: some steps are a single replay, extra replays turn out not to be needed, and both workers share one machine. The first replay starts 10 to 17 seconds after the button is pressed, because there is no worker until then. All runs give the same messages by the same path. See [docs/milestone-6-results.md](docs/milestone-6-results.md) for all numbers, including those of an earlier run.

## Web app

| Screen | What it shows |
|---|---|
| **Recordings** | Service, time range, message count and broken invariants |
| **Timeline** | Messages in order, coloured by type, with duplicates marked |
| **Live search** | Messages fading out as they are ruled out, plus round, replays run and cache hits |
| **Result** | The minimal messages, state after each one, and a download button |

The live search is the centrepiece of the demo.

## Repository layout

```text
rewind/
├── README.md
├── apps/
│   ├── api/                 REST API and live progress
│   ├── coordinator/         Shrinking sessions and their command line
│   ├── recorder/            Kafka to recording files
│   ├── replayer/            Replays: command line and workers
│   └── web/                 React app
├── services/
│   ├── orders/
│   ├── payments/
│   └── inventory/           Contains the planted bug
├── packages/
│   ├── contracts/           Zod schemas and shared types
│   ├── ddmin/               Pure algorithm, no I/O
│   ├── queue/               RabbitMQ queues and Redis keys
│   ├── recordings/          Recording file format and storage
│   ├── sdk/                 Service SDK: live, capture and replay
│   └── store/               Sessions, verdicts and the recording index in PostgreSQL
├── tools/
│   ├── demo/                Runs the demo shop, the checks for milestones 2 to 5, and the demo video
│   ├── integration/         Tests against real Kafka, RabbitMQ, Redis, PostgreSQL and storage
│   ├── k8s/                 Starts, checks and removes a Kubernetes cluster, and deploys to GKE
│   └── traffic-generator/   Seeded, repeatable traffic
├── fixtures/recordings/     Two recordings with a known answer
├── deploy/
│   ├── compose/             The demo shop, and Rewind itself
│   ├── images/              The container image
│   ├── helm/rewind/         Helm chart
│   └── terraform/           GCP resources
├── docs/                    Plans, results, decisions, and how to deploy
├── .github/workflows/       Tests on every push. The rest is started by hand
└── package.json             npm workspaces
```

**Stack:** Node.js, TypeScript, Express, React with Vite, PostgreSQL, npm workspaces. The Kafka client is `@platformatic/kafka`, used only inside `packages/sdk`. It replaced `@confluentinc/kafka-javascript`, whose native module is blocked by application control policies on some Windows machines. RabbitMQ and Redis are used through `amqplib` and `ioredis`, only inside `packages/queue`.

Object storage sits behind a small interface. `file://` addresses are read from local disk, and `gs://` addresses through Cloud Storage's API. On Google Cloud, a pod signs in with its own identity, and there are no key files.

## Milestones

Build in this order. Each one ends with something that works.

### 1. Algorithm
- [x] `packages/ddmin` with an injected async `test(candidate)` function
- [x] Unit and property-based tests

**Done when:** it reduces a synthetic list of 1,000 items to a known set of 4.

### 2. Demo shop
- [x] Docker Compose with Kafka (KRaft mode, one broker) and PostgreSQL
- [x] The three services, the first version of the SDK and the traffic generator

**Done when:** a fixed seed makes stock go negative every time.

### 3. Record and replay
- [x] Capture topic, recorder and recording files
- [x] Replay mode in the SDK
- [x] A command-line replayer that runs without Kubernetes

**Done when:** the same recording gives the same verdict 20 times in a row.

### 4. Automatic shrinking
- [x] RabbitMQ jobs, coordinator and Redis verdict cache
- [x] Cancellation, dead-lettering and resume after a restart

**Done when:** a recording of 5,000 messages shrinks to the expected 4, even if a worker is killed partway through.

### 5. Web app
- [x] API, recordings list, timeline, live search and result screens

**Done when:** a new user can find the bug without touching the terminal.

### 6. Kubernetes
- [x] Helm chart, warm sandbox pool, NetworkPolicy and KEDA scaling on a local `kind` cluster

**Done when:** adding workers measurably shortens a session, and the numbers are recorded in this README.

### 7. Google Cloud
- [x] Terraform, image publishing and the deployment workflow, tested without a Google account
- [x] Demo video
- [ ] Deployment to GKE

**Done when:** the public demo works and `terraform destroy` removes everything.

## Testing

| Level | What to check |
|---|---|
| Unit | `ddmin` on lists with known answers, including empty and single-item input |
| Property-based | Results always fail, are always 1-minimal and always keep message order |
| Contract | Invalid messages are rejected at every boundary |
| Integration | Kafka, RabbitMQ, Redis, PostgreSQL and a stand-in for Cloud Storage, through Testcontainers. `npm run test:integration` needs Docker |
| Cluster | The chart's output on every test run. In GitHub Actions: scaling, network rules, credentials and lost pods on a real cluster, and a rehearsal with the settings for Google Cloud |
| Google Cloud | `terraform test`, with a stand-in for Google that creates nothing |
| Determinism | One recording, 20 replays, one verdict |
| Fault injection | Kill workers and the coordinator during a session |
| End to end | The planted bug shrinks to the expected 4 messages |

GitHub Actions runs the unit, property-based, contract, integration and Terraform tests on every push. The others take longer and are started by hand.

## Deploying to GCP

**Not deployed yet.** Everything below is built and was tested without a Google account. [docs/deploying.md](docs/deploying.md) has the steps, the costs, the limits for visitors, and how to remove it all.

| Resource | Use |
|---|---|
| GKE, one zonal cluster | Runs everything |
| One ordinary machine | Everything except sandboxes |
| Spot node pool, 0 to 2 machines | Sandbox pods only, since their jobs are safe to retry |
| Artifact Registry | Container images |
| Cloud Storage | Recordings, deleted automatically after 30 days |
| Workload Identity Federation | Pods reach storage, and GitHub Actions publishes and deploys, without key files |
| Load balancer with a fixed address | The public demo, with a certificate if there is a domain |

To keep the demo cheap, Kafka, RabbitMQ, Redis and PostgreSQL run inside the cluster as single replicas. This is **not** a highly available setup.

**Cost controls**
- Develop on Docker Compose and `kind`; use GCP only for milestone 7.
- Terraform creates a budget alert before the cluster. Alerts notify, but do not stop spending.
- After each demo, run the workflow's `remove`, then `terraform destroy`. Then check for leftover disks and IP addresses.

## Scope and limitations

**Version 1 supports** one service under test at a time, Node services that use the SDK, and failures that can be written as an invariant.

**It does not support**
- Bugs caused by true concurrency inside or between services
- Handlers that call other services or external APIs
- Recordings that start from existing state; each one must begin with an empty database
- Recordings of a service that crashed partway. A delivery is captured before it is handled, so one that was interrupted and delivered again appears twice, although it may have taken effect only once

**Sensitive data:** recordings contain real payloads. The SDK must support redacting fields before capture, and the demo must use only generated data.

**Later ideas**
- Start replays from a database snapshot
- Replay several services together
- Search over message order as well as message presence
- Generate a failing test file from the minimal reproduction
- Use a fixed service version to confirm that a patch resolves the bug

## Further reading

- Andreas Zeller and Ralf Hildebrandt, *Simplifying and Isolating Failure-Inducing Input*, IEEE Transactions on Software Engineering, 2002
