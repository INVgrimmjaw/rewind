# Milestone 6 plan: Kubernetes

**Status:** approved on 2026-12-26 with all recommended answers and the changes below. Built, and every point below passes. See the [results](milestone-6-results.md), and [decisions 12 to 18](decisions.md#milestone-6) for what differs from this plan.

**Done when** `npm run k8s:verify` shows all of this in GitHub Actions:

1. Both sample recordings shrink to the expected 4 messages through the web app.
2. 1 worker and 2 workers give the same result, with both times recorded.
3. Workers scale from zero, then back to zero.
4. Deleting a worker pod and the coordinator pod mid-search does not change the result.
5. A sandbox can reach RabbitMQ, but not the internet or the main PostgreSQL.
6. A clean install works after `k8s:down`.

## Changes on approval

These replace what the rest of the plan says where the two differ.

1. **The repo stays public.** Runners have 4 CPUs and 16 GB.
2. **Time limits** are 75 minutes for `kubernetes.yml` and 350 for `checks.yml`. If the full shrink check does not fit, it is split by scenario, with none removed.
3. **`basic.nack` is tested first**, on the real RabbitMQ 4.4.2 image in GitHub Actions, before the SIGTERM code is written. If it counts towards the delivery limit, work stops there.
4. **Worker Jobs** use `restartPolicy: Never` and `backoffLimit: 0`, so that only KEDA replaces a deleted worker. The check confirms that the number of workers never exceeds the limit. Finished Jobs are kept for 10 minutes.
5. **Every log and uploaded file is public.** Only generated sample data is used.
6. **A smoke test comes first:** the cluster, the chart and one search on the 86-message recording. The other checks are added once it passes.
7. **2 workers are enough.** If they are not clearly faster than 1, the README box stays unticked.

## The questions

Approving the plan accepts the recommended answers.

| # | Question | Recommended | Alternative |
|---|---|---|---|
| 1 | **This repo is public, not private.** GitHub reports it as public. Is that intended? | Keep it public. Runners then have 4 CPUs and 16 GB, and minutes are free and unlimited. Workflow logs and failure files can be read by others | You make it private. Runners then have the 2 CPUs and 8 GB you described, and use your 2,000 minutes |
| 2 | How is the service under test kept away from the credentials? | A container of its own, with a small launcher that restarts the service for every candidate ([options](#the-sandbox-pod)) | See the options |
| 3 | How do sandboxes read recordings? | From a small read-only server that speaks Cloud Storage's read API ([options](#reading-recordings)) | See the options |
| 4 | Is the web app a deployment of its own? | No. The API serves it, as it does now, from one `api` deployment | A second deployment, which needs a proxy to keep one address |
| 5 | How is the optional demo shop checked? | One extra manual run with it switched on, outside `k8s:verify` | Ship it checked only by `helm template` |

The plan is sized for 2 CPUs and 8 GB, so it works with either answer to question 1.

## What runs where

```text
namespace rewind                             namespace rewind-sandbox
  api          web app and REST API            worker pod (0 to 2, started by KEDA)
  coordinator                                    replayer   has RabbitMQ and Redis credentials
  recordings   read-only file server             service    has only its throwaway database
  rabbitmq     volume                            postgres   throwaway, in memory
  redis
  postgres     volume                        namespace keda
  (kafka and demo shop, off by default)        KEDA operator and metrics server
```

- **Versions**, all pinned: kind 0.33.0 with Kubernetes 1.36.4, KEDA 2.21.2, Helm 3. KEDA 2.21 is tested with Kubernetes 1.34 to 1.36, so kind's default of 1.37 is not used.
- **The chart**, `deploy/helm/rewind`, holds everything except KEDA, which `k8s:up` installs first from its pinned release file.
- **One image**, `rewind`, as now. It is built on the runner and loaded into kind. There is no registry.
- **Hardening.** Both namespaces enforce the Kubernetes "restricted" Pod Security level, so a container that runs as root is refused rather than only discouraged. File systems are read-only, and no pod gets a Kubernetes API token.
- **Probes.** PostgreSQL, RabbitMQ and Redis use their own commands. The API gets `/healthz`. The coordinator and the workers refresh a file every few seconds, so a process that hangs is restarted, not only one that exits.
- **Stopping.** The API and the coordinator do not react to SIGTERM today. As the first process of a container they would wait 30 seconds to be killed, so both get a handler.

### Memory

| Part | Limit |
|---|---|
| Kubernetes itself (estimate) | 1,300 MB |
| KEDA operator and metrics server | 400 MB |
| RabbitMQ, with the management plugin | 512 MB |
| PostgreSQL, Redis | 256 + 96 MB |
| API, coordinator, recordings | 384 + 384 + 96 MB |
| 2 worker pods: replayer 512, service 256, postgres 320 | 2,176 MB |
| Browser and test script, outside the cluster (estimate) | 700 MB |
| **Total** | **about 6.3 GB of 8 GB** |

These are first values. The check records actual use, and I will correct them from that.

## The sandbox pod

Today the replayer starts the service as a child process with a clean environment. In one container that does not protect the credentials: both run as the same user, so the service can read the replayer's environment from `/proc`. That is the conflict you foresaw: separate containers, but the service must restart for every candidate.

| Option | Credentials hidden | Clean start per candidate | Cost per candidate |
|---|---|---|---|
| **A. Own container with a launcher (recommended)** | Yes. Other processes, files and environment | Yes, a new process | The same as today, about 0.7 s |
| B. Same container, different users | Yes, but needs root or extra rights | Yes | The same |
| C. Let Kubernetes restart the container | Yes | Yes | Kubernetes waits longer after each restart, up to minutes |
| D. Keep the service running, reset only its database | Yes | **No.** Memory from one candidate can change the next verdict | Lowest |
| E. A new pod per candidate | Yes, and the strongest | Yes | Several seconds, for about 200 candidates |

**How A works.** The `service` container runs a small launcher that listens only inside the pod. The replayer asks it to start the service with a database address, sends messages to the service as it does now, and asks it to stop. The launcher also reports whether the service crashed or was killed, because only a crash says something about the messages. Compose and the command-line replayer keep starting the service directly.

**What it does not hide.** Containers in a pod share one network address, and a NetworkPolicy applies to the whole pod. The service can therefore open a connection to RabbitMQ or Redis, but has no password for them. Redis gets a password for this reason. The service can also read recordings, but not change them.

The two helper containers are Kubernetes sidecars: they are ready before the replayer starts, and stop after it.

## Network rules

- **Sandboxes, outgoing:** only RabbitMQ (5672), Redis (6379), the recordings server and cluster DNS. Everything else is denied, including the internet, the main PostgreSQL and the Kubernetes API.
- **Sandboxes, incoming:** nothing.

kind enforces NetworkPolicy itself since version 0.24, so no other network plugin is needed. However, it lets traffic through if its own agent fails. A policy that merely exists therefore proves nothing, so the check tests it on a real worker pod in three steps:

1. With the policy, the pod reaches RabbitMQ, Redis and the recordings server, but not the internet (by address and by name), the main PostgreSQL or the Kubernetes API.
2. Without the policy, the same pod reaches the internet and the main PostgreSQL. This shows that the policy was what stopped it.
3. With the policy back, it is blocked again.

The "service" container's environment, files and processes are also searched for the shared passwords.

Cluster DNS still answers questions about internet names, as the README allows. Data could leave that way in theory.

## Reading recordings

Everything already reads through `RecordingStorage`, but only `LocalStorage` exists, and a sandbox must not depend on a disk of another namespace.

| Option | Verdict |
|---|---|
| **A read-only server with Cloud Storage's read API (recommended)** | The new `ObjectStorage` class, which reads `gs://bucket/name`, is what milestone 7 needs for real Cloud Storage. Writing is impossible because the server has no code for it |
| A Cloud Storage or S3 emulator | More complete, but one more image, and anyone who reaches it could also write |
| A shared disk | Volumes belong to one namespace, and sandboxes would need host access. Does not carry over to Google Cloud |
| A ConfigMap | Works for the samples, but is limited to 1 MB |

- The storage class is chosen by the address: `file://` is a local disk, `gs://` is object storage. Compose keeps `file://`.
- The API lists recordings with `readdir` today. Listing moves into the storage interface as one new method, `list`.
- The server keeps recordings on a volume, and copies the two samples there at start.
- It is our own code, so it does not prove that real Cloud Storage works. Milestone 7 has to.

## Scaling workers

**KEDA starts Kubernetes Jobs (`ScaledJob`), and each worker decides itself when to stop.** The more common choice, a deployment that KEDA resizes, cannot keep your rule: when it goes from 2 pods to 1, Kubernetes picks the pod to remove, and that may be the busy one.

- **Up.** KEDA asks RabbitMQ's management API for the length of `rewind.jobs` every 5 seconds. That number includes jobs that are being replayed. KEDA starts one worker per job, up to the limit, and subtracts workers that already run.
- **Warm.** A worker handles many jobs, one at a time.
- **Down.** After 60 seconds without a job it stops taking new ones, handles one that arrived in that moment, and exits. Nothing ever removes a busy worker, and the pool reaches zero by itself.
- **The limit** is a chart value, 2 by default. The comparison sets it to 1 and to 2.

RabbitMQ therefore uses its image with the management plugin. KEDA gets its own RabbitMQ user, which can see queue lengths but cannot read messages.

### SIGTERM

A worker hands its job back; it does not finish it, because a long replay takes over a minute. This happens when a pod is deleted or a node is emptied.

1. It stops taking jobs, and stops the replay.
2. It returns the job with `basic.nack`. Since RabbitMQ 4.3 that does **not** count towards the delivery limit; we run 4.4.2.
3. It exits. Another worker takes the job.

So a healthy job can be handed back any number of times without reaching `rewind.jobs.dead`. Real failures still use `basic.reject`, which counts. A worker that dies without warning also still counts, as before: 1 of the 3 allowed repeats.

A test against real RabbitMQ hands one job back 5 times, more than the limit allows, and expects it to be delivered again with no failures counted.

## Passwords

`k8s:up` creates random passwords for each cluster and passes them to `kubectl` through standard input, so they appear in no command line, file or log. The chart only refers to the Secrets.

| Secret | Namespace | Used by |
|---|---|---|
| Main PostgreSQL | `rewind` | API, coordinator, PostgreSQL |
| RabbitMQ, Redis | both | API, coordinator and replayer |
| RabbitMQ, monitoring only | `rewind-sandbox` | KEDA |
| Throwaway database | `rewind-sandbox` | All three containers of a sandbox |

The workflow hides the passwords in its log. Before failure files are uploaded, a script searches them for every password and removes any file that contains one.

## Commands

| Command | What it does |
|---|---|
| `npm run k8s:up` | Creates the kind cluster if needed, builds and loads the image, installs KEDA and the chart, waits until everything is ready |
| `npm run k8s:verify` | The checks above |
| `npm run k8s:down` | Removes the release, its volumes, its Secrets, KEDA and the cluster |

- **Your PC is protected in code.** `k8s:up` refuses to run with less than 7 GB of memory. I will not run any of the three commands here.
- **One cluster only.** Every `kubectl` and `helm` call goes through one function that always adds the context `kind-rewind`. A unit test checks this. The cluster uses its own configuration file inside `.rewind`, so your existing `docker-desktop` context is never touched.

## Workflows

**`kubernetes.yml`**: started by hand, 45-minute limit, and a new run cancels an older one. It installs, runs `k8s:up` and `k8s:verify`, and uploads pod logs, events and `kubectl describe` output if something fails. Files are kept for 5 days.

**`checks.yml`**: started by hand, 180-minute limit, with a choice of check. It is for `shrink:verify -- --full`. I would also use it to show that **Compose still works** (`web:verify`, `replay:verify`, `demo:verify`, `shrink:verify`), because Docker checks are no longer run on this PC.

Both have `contents: read` as their only permission, use no repository secrets, and pin other people's actions to exact commits.

### Expected time

| Step | Estimate |
|---|---|
| Install, build, cluster, KEDA, chart | 8 min |
| Both samples through the web app, starting from zero workers | 5 min |
| 1 and 2 workers on the small recording without slicing, twice each | 6 min |
| 1 and 2 workers on the large recording | 7 min |
| Delete a worker, then the coordinator, mid-search | 4 min |
| Network and credential checks, back to zero | 3 min |
| `k8s:down`, install again, one search | 7 min |
| **Total** | **about 40 of 45 min on 2 CPUs, less on 4** |

This is close to the limit. If a run gets too long, I will make steps overlap where they do not affect each other's results, and not drop any. If that is not enough, I will ask you.

I expect 6 to 12 runs of `kubernetes.yml`, about 200 to 450 minutes, and 200 to 300 minutes for `checks.yml`. After each run I will report its minutes and the total.

## What is checked

**On this PC:** unit tests, types, lint, `helm lint`, and tests on the output of `helm template`: every container is non-root, has limits and probes; no sandbox refers to the main PostgreSQL Secret; the service container refers to no shared Secret; the demo shop is off by default.

New unit tests cover the launcher, `ObjectStorage` and its server over real HTTP, stopping when idle, handing back on SIGTERM, and the memory guard.

**In GitHub Actions:** the six points at the top.

- Searches go through the web app in a real browser, as in milestone 5. The runner already has Chrome and Edge.
- "Same result" means the same messages and the same winning candidate in every round, as in milestone 4.
- The comparison runs with an empty cache, in the order 1, 2, 2, 1 workers, so that a runner that gets slower does not favour one side.
- Pods are deleted while a replay is known to be running, and the check confirms that the replay was interrupted.
- After everything, `rewind.jobs.dead` must be empty.

## Order of work

Each step is one or more commits, pushed after local checks pass.

1. This plan.
2. Storage: `list`, `ObjectStorage` and the read-only server.
3. The launcher, and the replayer's use of it.
4. Workers: stop when idle, hand back on SIGTERM. SIGTERM for the API and the coordinator, and the health files.
5. The Helm chart and its tests.
6. `k8s:up`, `k8s:down`, `k8s:verify` and both workflows, then runs until it passes.
7. The demo shop switched on, checked in one extra run.
8. Compose checks, then `shrink:verify -- --full` once.
9. README, `docs/milestone-6-results.md`, the decision log and the local system-design document. Then stop.

If the same problem fails 3 times, I stop and write `docs/BLOCKED.md`.

## Risks

- **2 workers may be barely faster.** They share one machine, and on 2 CPUs two replays compete for the same processors. The README's own condition is that more workers "measurably" shorten a session. I will report the real numbers, and tick that box only if they show it.
- **The full check may not fit in 180 minutes.** It took 67 minutes on this PC with 12 logical CPUs. If it hits the limit, that counts as not passed. I will report it and ask before splitting it.
- **I cannot try the cluster here**, so mistakes only show up in a run that takes minutes. Testing the chart's output locally should catch most of them.
- **A fixed set of passwords per cluster.** Changing them means installing again. That is fine for a test cluster, not for milestone 7.

## Not in this milestone

Google Cloud, image publishing, TLS inside the cluster, accounts, more than one node, uploading recordings, and backups.
