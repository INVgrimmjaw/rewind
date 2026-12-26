# Blocked: the demo shop's Kafka sometimes does not start

**In short:** in GitHub Actions, about 1 in 50 starts of the Docker Compose demo shop fails, so `npm run demo:verify`, which starts it 20 times, fails in about 1 of 4 runs. Two fixes did not solve it. Work on it stopped there, by the rule of three failures.

Shrinking, the web app and `k8s:verify` do not use Kafka and are not affected. No failed run had wrong stock: the shop never started.

## What happens

The image `apache/kafka-native:4.1.2` goes wrong in its setup step, before Kafka runs. Either way, nothing of Rewind has started yet.

- **It crashes.** The log shows a segmentation fault. The instruction it stopped at is the one that the C library musl uses to stop a program whose memory is damaged. That points to a fault inside the image, but I have not proven the cause.
- **It hangs.** It prints nothing after "Launching" and never opens its port. I assume that this is the same fault, but have not proven it.

Kafka's documentation calls this image experimental, for development and testing only. I found no report of this crash. The image has been in use since milestone 5, where 20 of 20 runs passed on a PC, so I do not know how often it happens there.

## What was tried

| Version | `demo:verify` runs that passed | Starts that failed | Crashes survived |
|---|---|---|---|
| No fix | 5 of 7 | 3 of 140 | None |
| Docker restarts the container (`restart: on-failure`) | 8 of 10 | 2 of 200 | 7 |
| The container tries up to 3 times itself (in the code now) | 11 of 15 | 5 of 300 | 7 |

- **Restarting the container** works, but Docker calls a container "unhealthy" while it restarts. `docker compose up --wait` gives up if it looks at that moment.
- **Trying again inside the container** solves that, and `npm run startup:verify` passes with 10 forced crashes. All 5 remaining failures are hangs, which this does not notice.

No check was changed to hide this. `demo:verify` still fails when the shop does not start.

## Decision needed

| Option | For | Against |
|---|---|---|
| **1. Use the regular image, `apache/kafka:4.1.2` (recommended)** | Does not contain the program that fails | Runs on Java, so it needs more memory and starts more slowly. I would limit its memory and measure both |
| 2. Also stop a try that hangs, after about 15 seconds | Small change, same memory | Works around a faulty program, which could also fail later, while Kafka runs |
| 3. Leave it | Nothing to do | `demo:verify` keeps failing in about 1 of 4 runs in GitHub Actions |

Either fix would be checked with 15 runs of `demo:verify` in GitHub Actions.

The Kubernetes chart uses the same image for its optional demo shop, which is off by default. Kubernetes restarts a container that crashes, or that has not opened its port after 2 minutes. The one run of that check passed.
