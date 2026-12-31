# Milestone 7 results

Work of 2026-12-31. All checks ran in GitHub Actions, on runners with 4 CPUs and 16 GB.

**Criterion: the public demo works, and `terraform destroy` removes everything. Not met, because nothing is deployed.** That needs a Google account and costs money. Everything before that step is built, and was tested as far as possible without an account. [Deploying](deploying.md) has the remaining steps.

## What was built

| Part | How it was checked |
|---|---|
| Terraform for all resources | Format, validation, and 7 tests with a stand-in for Google that creates nothing |
| Publishing the image | Published to a local registry on every push, then started from there |
| The workflow that deploys and removes | **Never run against Google.** Without a project it stops at once, as it should. It installs the chart with the same code as the rehearsal below |
| Recordings in Cloud Storage | 4 integration tests against `fake-gcs-server`, unit tests for signing in and for repeated requests, and the rehearsal |
| Limits for a public demo | Unit tests, and 8 searches at once in the rehearsal |
| Tests with real Kafka, RabbitMQ, Redis and PostgreSQL | 25 integration tests through Testcontainers, on every push |
| Demo video, 75 seconds | [demo.mp4](demo.mp4?raw=true), recorded by `npm run demo:video`. The search in it is real and took 77 s. That part is shown 5 times faster, and says so |
| A Kafka that always starts | [15 runs of the demo check](#kafka-starts-every-time) |

## Rehearsal on `kind`

The chart ran with the settings for Google Cloud, `values-gke.yaml`. Only what `kind` does not have was changed: no load balancer, no spot machines, at most 2 workers, and `fake-gcs-server` in place of Cloud Storage. [This run](https://github.com/INVgrimmjaw/rewind/actions/runs/52997112770) passed every check:

- The demo shop recorded 220 messages into the bucket. The web app listed the recording, and the search left the 4 messages of the planted bug, with stock 1, 1, 0, −1.
- Of 8 searches started at the same moment, 5 were accepted and 3 refused.
- After installing a new version, the shop did not order again, the recordings were still there, and a search found the cause.

The first attempt failed. Kubernetes sets a variable for each service, and `fake-gcs-server` took one of them for its own setting. This was a mistake in the rehearsal, not in Rewind.

## Kafka starts every time

The demo shop used `apache/kafka-native`, which crashed or hung in about 1 of 50 starts. It now uses the regular image.

| | `apache/kafka-native:4.1.2` | `apache/kafka:4.1.2` |
|---|---|---|
| `demo:verify` runs that passed | 11 of 15 | **15 of 15** |
| Starts that failed | 5 of 300 | **0 of 300** |
| Time until the shop's containers are ready | 3.1 s | 4.1 s |
| Memory of Kafka | 183 MB | 256 MB |

If 1 in 60 starts still failed, 300 starts without a failure would happen less than once in 100 tries. So the problem is solved, or at least far rarer than it was.

## Earlier checks, on the final code

| Check | Result |
|---|---|
| Unit tests | Pass, 341 tests |
| `k8s:verify`, everything | Pass, 77 checks in 1,591 s ([run](https://github.com/INVgrimmjaw/rewind/actions/runs/52997846156)). With 1 worker, the search of all 5,088 messages took 174.7 s and 176.3 s, and with 2 it took 132.0 s and 131.0 s. That is again about 25% shorter |
| `web:verify` | Pass |
| `shrink:verify`, 86 messages | Pass |
| `replay:verify` | Pass, 20 of 20 replays gave the same verdict |
| `handback:verify` | Pass |
| `startup:verify` | Pass |
| `demo:verify` | Pass, in addition to the 15 runs above |

`shrink:verify -- --full` was not repeated. It last ran for milestone 6, and the full cluster check searches the same 5,088 messages.

## GitHub Actions minutes

| Workflow | Runs | Failed | Minutes |
|---|---|---|---|
| Checks | 23 | 0 | 76 |
| Tests | 8 | 2 | 45 |
| Kubernetes | 3 | 1 | 38 |
| Demo video | 3 | 1 | 17 |
| Google Cloud | 1 | 1 | 1 |
| **Total** | **38** | **5** | **177** |

Each job is rounded up to a full minute, as GitHub does. The repository is public, so none of them count towards the free minutes. The run of **Google Cloud** was meant to fail: it stopped at once and pointed to the instructions, because no project is set up.

## Not proven yet

These can only be tried in a real project. The first deployment may need corrections here:

- **Signing in to Cloud Storage** with a pod's own identity, and whether each identity can do exactly what it should.
- **Terraform.** Google may refuse something that its stand-in accepted, such as a missing permission or a quota for new accounts.
- **The load balancer and the certificate**, including live progress through it.
- **The network policy on GKE.** The same policy was checked on `kind`, but Google enforces it with other software.
- **Whether everything fits on one machine.** Rewind reserves about 4 GB of its 16 GB, but Google's own pods were not measured.
- **Spot machines** that Google takes away, and starting them from zero.
- **`terraform destroy`**, and that nothing stays behind.
- **The costs.** The numbers in [Deploying](deploying.md#what-it-costs) are an estimate.
