# Milestone 5 results

Measured on 2026-12-26 on one Windows laptop with 12 logical CPUs and Docker Desktop, on battery.

**Criterion: a new user can find the bug without touching the terminal. Pass.** Starting Rewind is still one command, `npm run rewind:up`; everything after it happens in the browser (see [decision 1](decisions.md#1-what-counts-as-without-touching-the-terminal)).

"A new user" was a script, not a person. It shows that every step works using only what is on the screen. Whether a person finds the steps obvious has not been tested.

## The browser check

`npm run web:verify` starts Rewind with no data and drives Microsoft Edge. It only clicks, types and reads, and never calls the API. It ran three times, the last time on the final code, and passed each time, in 618 s, 596 s and 737 s, most of it starting containers and the long search.

| Step | Result |
|---|---|
| Open the address | Both samples are listed as "Not checked yet" |
| Open the 86-message recording | The duplicate is marked, and an order's 3 messages can be found by its name |
| Press "Find the cause" | "4 of 86 messages are enough to break it": 7, 15, 35 and 36, after 13 s to 25 s |
| Read the stock after each message | 1, 1, 0, −1 |
| Download, then replay the download | It holds the same 4 messages, and breaks the rule at message 36 |
| Watch a search of all 5,088 messages without slicing | 5,088 > 4,245 > 3,184 > 2,653 messages left, and the picture loses its colour with them |
| Reload the page partway | It continues at the same number |
| Cancel | The page says that the search was cancelled |
| Find the cause in 5,088 messages | 365, 2316, 4244 and 4245, after 73 s to 78 s |
| Do it again on a 360-pixel screen with only the keyboard | Same result, and nothing is wider than the screen |
| Open addresses that do not exist | Each says what is wrong |
| Script errors, or files blocked by the security policy | None |

Tried once by hand: restarting the API and Redis during a search. The page showed "Connection lost", reconnected and went on, and the search was not affected.

## Earlier milestones

| Check | Result |
|---|---|
| Unit tests, types and lint | Pass, 219 tests |
| `demo:verify` | Pass, 20 of 20 runs, after the fix below |
| `replay:verify` | Pass, 20 of 20 replays identical |
| `shrink:verify` on 86 messages | Pass, all scenarios, 499 s |
| `shrink:verify -- --full` on 5,088 messages | Not repeated. It passed before milestone 5 (see [milestone 4](milestone-4-results.md)). Since then the search order has not changed; the browser check covers 5,088 messages with slicing, but not the kill scenarios |

## A bug in Kafka that this uncovered

The first `demo:verify` after milestone 5 failed in 5 of 20 runs, and a second one in 8 of 20. No stock was wrong: services exited because Kafka could not save their position.

- **Cause.** Kafka 4.1.1 measures durations with the system clock. When that clock steps back, the duration is negative, and the broker fails the commit ([KAFKA-19888](https://issues.apache.org/jira/browse/KAFKA-19888)). The clock of Docker's virtual machine did this here: one 45-second measurement found jumps of up to 380 ms.
- **Evidence.** The error is in the logs of 11 of the 20 brokers of the second run.
- **Why now.** Not proven. The same check passed 20 of 20 a few hours earlier, on mains power. Milestone 5 did not change the code involved.
- **Fix.** Kafka 4.1.2, a patch release that contains the correction. In two runs with it, none of 40 brokers had the error.

The first run with 4.1.2 still failed once in 20, for another reason. The broker was overloaded, missed its own heartbeat and was out of service for 8 seconds. The services gave up after about 3 seconds. Their Kafka clients now repeat temporary errors for up to 30 seconds. After that, `demo:verify` passed 20 of 20. That run had no such outage, so the longer wait has not been seen to help in practice.

No check was changed for any of this.
