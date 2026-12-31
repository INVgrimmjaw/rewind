# Decisions made without asking

Each entry is a question I would normally have asked, what I chose, and why. The newest are last. "Undo" says what a different answer would take.

## Milestone 5

### 1. What counts as "without touching the terminal"?

**Choice:** everything after `npm run rewind:up`. That one command stays, and prints the address to open.

**Why:** something has to start the containers, and a desktop installer is far outside this milestone.

**Undo:** nothing to undo. A hosted demo in milestone 7 removes the command.

### 2. Where does a new user get a recording?

**Choice:** the two recordings in `fixtures/recordings` appear in the list as samples. Any recording file in the recordings directory is listed too, so `npm run record` needs no extra step.

**Why:** an empty list would send a new user straight to the terminal. Uploading files is not in the README.

**Undo:** remove the copy step in `rewind:up`.

### 3. How do we know which invariants a recording breaks?

**Choice:** show what earlier searches found, and "Not checked yet" before that.

**Why:** the only way to know is to replay the recording, which takes a minute for a large one. Doing that unasked for every recording would keep the workers busy.

**Undo:** start a confirm-only session for each new recording.

### 4. How is the state after each message found?

**Choice:** the invariant knows. Besides listing violations, it can return the values behind one, here `onHand` and `reserved` of the SKU. The verify replays report them after each message.

**Why:** the values come from a real replay of the final messages, and no screen has to know about stock.

**Undo:** replace `state` in `apps/replayer/src/invariants.ts`.

### 5. What does the download contain?

**Choice:** an ordinary recording file with only the minimal messages.

**Why:** `npm run replay` can run it at once, and it can be kept as a test fixture. A script or a test in some framework would need choices that differ per project.

**Undo:** change one endpoint, `GET /api/sessions/:id/reproduction`.

### 6. Who may use the web app?

**Choice:** whoever sits at this computer. There are no accounts. Ports are published on this machine only, the API refuses unknown host names, and it accepts only JSON, so that other websites cannot use it through the browser.

**Why:** accounts are not in the README. Recordings hold real payloads, so open access from a network would be wrong.

**Undo:** a public demo in milestone 7 needs its own answer, at least read-only access to samples.

### 7. Which endpoints were added to the README's list?

**Choice:** `GET /api/invariants`, `GET /api/recordings/:id` and `GET /api/sessions`.

**Why:** the screens need the rule's description, every message in brief to draw them all at once, and earlier searches.

### 8. Which browser runs the check?

**Choice:** the Microsoft Edge that is already installed, driven by `playwright-core`.

**Why:** the full Playwright package downloads its own browsers, a few hundred megabytes outside this project.

**Undo:** pass `--browser chrome`, or install Playwright's browsers in CI.

### 9. What does "cache hits" count?

**Choice:** every answer found without a new replay: verdicts from earlier sessions, and candidates that this session had already tried.

**Why:** both save a replay, which is what the reader wants to know. The API reports them separately.

### 10. Is the hosted copy of the system-design document updated?

**Choice:** no. Only the local file is.

**Why:** you allowed one change outside this repo, the local file. Publishing goes further than that.

**Undo:** say so, and I will publish the current version.

### 11. What to do about the demo check that started to fail?

**Choice:** two changes outside milestone 5. Kafka moved from 4.1.1 to 4.1.2, and the services' Kafka clients now repeat temporary errors for up to 30 seconds instead of 3. The check itself was not changed.

**Why:** both causes were found in the broker's logs. Kafka 4.1.1 fails when the system clock steps back, which 4.1.2 corrects. And an overloaded broker was out of service for 8 seconds, which a service should survive. Details are in [the results](milestone-5-results.md#a-bug-in-kafka-that-this-uncovered).

**Undo:** revert the commit "Survive clock steps and short broker outages".

## Milestone 6

### 12. When are 2 workers "clearly faster" than 1?

**Choice:** if every run with 2 workers is faster, from start to end, than every run with 1 worker, on the longest search: all 5,088 messages. I wrote this rule down before measuring that search.

**Why:** you asked for real numbers, and the first ones were unclear. On the 86-message recording 2 workers replay faster, but starting a worker takes about 10 seconds, which is most of such a short search. All numbers are in [the results](milestone-6-results.md), including those.

**Undo:** untick the box in the README.

### 13. How is a job that was handed back recorded?

**Choice:** an attempt can now end as `returned`, next to `finished` and `cancelled`.

**Why:** without it, a job that was handed back would look the same as one whose worker died, and the check could not tell whether a deleted pod really interrupted a replay.

### 14. Why does RabbitMQ's health check only look at its port?

**Choice:** the port, and not RabbitMQ's own command as the plan said.

**Why:** that command starts a second Erlang machine every few seconds, inside the memory limit of the first. The port opens last, so it shows that RabbitMQ is ready.

### 15. Which containers have no health check?

**Choice:** the three demo services, the Job that sends the demo's orders, and the short steps that wait for the databases.

**Why:** the demo services have no port to ask, and exit by themselves when they lose Kafka or their database. A check that can never fail would only look like one. Everything that belongs to Rewind has one.

### 16. Is there one switch for Kafka and one for the demo shop?

**Choice:** one for both, `demo.enabled`, off by default.

**Why:** nothing else in the cluster uses Kafka, and the shop does not work without it.

### 17. How long do idle workers stay in the comparison?

**Choice:** 15 seconds instead of the chart's 60, only while comparing 1 and 2 workers.

**Why:** every search has to start without workers, and 12 of them would each wait a minute. It changes nothing within a search. That workers stop after 60 seconds is checked separately.

### 18. What happens when Kafka's image crashes as it starts?

**Choice:** with Docker Compose, the container tries up to 3 times, and the checks say when that happened. This did not solve the problem, because the image could also hang. Decision 19 does.

**Why:** without it, one crash stops the demo shop from starting.

**Undo:** remove `command` in `deploy/compose/compose.yaml`.

## Milestone 7

You asked to finish everything in the README up to the deployment. No Google account was used, and nothing was deployed.

### 19. Which Kafka image does the demo shop use?

**Choice:** the regular one, `apache/kafka:4.1.2`, with a Java heap of at most 256 MB. It was the fix that I recommended.

**Why:** the smaller `apache/kafka-native`, which Kafka's documentation calls experimental, crashed or hung in about 1 of 50 starts, before Kafka ran. Neither restarting the container nor trying again inside it solved that. The regular image started 300 times out of 300. It needs 256 MB instead of 183 MB, and the shop's containers start in 4.1 s instead of 3.1 s.

### 20. How do sandboxes read recordings from Cloud Storage?

**Choice:** through Rewind's small recordings server, as in milestone 6. Only that server signs in to the bucket, and it may only read. The recorder has an identity of its own that may only add files.

**Why:** a sandbox runs the service under test, so it should have neither credentials nor a way to the internet. Reading the bucket directly would need both.

**Undo:** give the sandboxes an identity, and allow Google's addresses in their network policy.

### 21. How is a public demo protected without accounts?

**Choice:** limits for all visitors together: 5 unfinished searches, 60 started per hour, and 100 browsers that follow one live. There are no limits per visitor.

**Why:** they keep the cost and the load within bounds without storing anything about visitors. What remains is that a visitor can cancel another visitor's search, or use up the hourly limit for everyone. That is acceptable for a demo with generated data.

**Undo:** the numbers are in `values-gke.yaml`. More than that needs accounts.

### 22. Which tests run by themselves?

**Choice:** the workflow **Tests** runs on every push: unit, contract, chart and integration tests, and those of Terraform. Everything on a cluster is still started by hand.

**Why:** Windows now blocks Helm on your PC, so the chart can no longer be tested there. I did not work around that. The workflow takes about 1 minute.

### 23. How is the deployment tested without deploying?

**Choice:** in parts. Terraform's own tests with a stand-in for Google, the image published to a local registry, the storage code against a stand-in for Cloud Storage, and the settings for Google Cloud on a `kind` cluster.

**Why:** each part that can fail is tried at least once. What is left is listed under [Not proven yet](milestone-7-results.md#not-proven-yet).

### 24. Why does the README have three boxes for milestone 7 instead of two?

**Choice:** the deployment has a box of its own, which stays empty.

**Why:** otherwise a ticked box would claim a deployment that has not happened, or an empty one would hide work that is done.
