# Milestone 5 plan: web app

**Status:** started on 2026-12-26 without waiting for approval, as instructed, and built. See [the results](milestone-5-results.md). Choices that would normally have been questions are in [decisions.md](decisions.md).

**Done when** (from the README): a new user can find the bug without touching the terminal.

## What the user does

1. Opens `http://localhost:8080`. The recordings are listed, including two samples, so there is something to try at once.
2. Opens a recording and sees its messages on a timeline.
3. Presses "Find the cause".
4. Watches messages fade out as they are ruled out.
5. Sees the 4 messages, the stock after each one, and a button to download them.

Starting Rewind itself is still one command, `npm run rewind:up`.

## Parts

```text
browser -> api (Express) -> PostgreSQL     recordings, sessions, replays
                         -> RabbitMQ       start and cancel commands
                         -> Redis          "something changed" messages
                         -> recordings directory
```

The API runs as one more container and also serves the built web app.

### Changes to what exists

| Where | Change | Why |
|---|---|---|
| new `packages/store` | Takes over the `Store` from the coordinator and the recording index from the recorder | The API needs both |
| `packages/ddmin` | `cancellableDdmin` can report each smaller list it settles on. Still no I/O | The live search shows which messages are left |
| `apps/coordinator` | Saves the messages that are left, and the violation, in the session | A browser that connects late, or again, sees the right state |
| `apps/replayer` | Verify replays also return the state after each message | The result screen shows it |
| `packages/queue` | Several viewers can follow several sessions | Today one process can follow one |

### API

The endpoints in the README, plus `GET /api/sessions?recordingId=` so that a recording can show its earlier searches. Every input is validated with Zod, and errors are `{ "error": "..." }`.

Live progress: the browser gets the whole state when it connects, then again whenever something changes. PostgreSQL is always the source. A Redis message only says when to look, and the API also looks every 2 seconds, so a lost message or a Redis outage delays the display but never makes it wrong.

### Screens

| Screen | Contents |
|---|---|
| Recordings | Service, time range, message count, broken invariants, and the last search |
| Timeline | An overview of all messages, coloured by type with duplicates marked, and a list that can be filtered by type and entity |
| Live search | One mark per message, fading as it is ruled out. Round, replays run and cache hits. A cancel button |
| Result | The minimal messages, the state after each one, and the download |

Every screen has loading, empty and error states, works with a keyboard and on a phone, and follows the system's light or dark setting.

## Checks

| Check | How |
|---|---|
| API | Unit tests over HTTP with fake dependencies: every endpoint, bad input, unknown IDs, live events |
| Web logic | Unit tests for what the screens compute |
| "A new user can find the bug" | `npm run web:verify` starts Rewind from empty and drives a real browser: open the page, pick a recording, press the button, read the 4 messages, download them, and replay the download. Only clicks, no API calls |
| Live and cancelled searches | The same script watches the messages fade in an unsliced search, reloads the page in the middle, and cancels |
| Large recording | The same on the 5,088-message recording |
| Milestones 1 to 4 | All existing tests and `shrink:verify` still pass |

## Order of work, one commit each

1. This plan
2. `packages/store`
3. Remaining messages, violation and state in the engine
4. API
5. Web app
6. Container, browser check and documentation

## Not in this milestone

Kubernetes, Cloud Storage, accounts, uploading recordings, and recording from the browser.
