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
