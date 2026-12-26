import type { RecordingDetails, SessionDetails, SessionEvent } from "@rewind/api/types";
import { useEffect, useMemo, useState } from "react";
import { api, useLoad } from "../api.js";
import { MessageField } from "../MessageField.js";
import { Link, Loading, Problem, Title, TypeName } from "../parts.js";
import { recordingPath } from "../route.js";
import { isFinal, useSession } from "../session.js";
import { count, describeMessage, duration, explain, stateName, time } from "../text.js";

export function Session({ sessionId }: { sessionId: string }) {
  const { session, remaining, reconnecting, error } = useSession(sessionId);
  const recordingId = session?.recordingId ?? null;
  const recording = useLoad(recordingId, (signal) => api.recording(recordingId!, signal));

  if (error)
    return (
      <main className="band">
        <Title page="Search">This search cannot be opened</Title>
        <Problem error={error} />
        <Link href="/">All recordings</Link>
      </main>
    );
  if (!session)
    return (
      <main className="band">
        <Title page="Search">Search</Title>
        <Loading what={reconnecting ? "the search. Rewind does not answer yet" : "the search"} />
      </main>
    );
  return (
    <SessionView
      session={session}
      remaining={remaining}
      reconnecting={reconnecting}
      recording={recording.data}
      recordingError={recording.error}
    />
  );
}

interface ViewProps {
  session: SessionDetails;
  remaining: NonNullable<SessionEvent["remaining"]> | null;
  reconnecting: boolean;
  recording: RecordingDetails | undefined;
  recordingError?: Error | undefined;
}

export function SessionView({
  session,
  remaining,
  reconnecting,
  recording,
  recordingError,
}: ViewProps) {
  const { result, status } = session;
  const { title, detail } = explain(session, recording?.messages.length);
  const lit = useMemo(() => remaining && new Set(remaining), [remaining]);
  const culprits = useMemo(() => result && new Set(result.messages.map((m) => m.seq)), [result]);
  const ended = isFinal(status);

  return (
    <main>
      <div className="band split">
        <div>
          <p className="crumb">
            <Link href={recordingPath(session.recordingId)}>{session.recordingId}</Link>
          </p>
          <Title page={ended ? title : "Searching"} live>
            {title}
          </Title>
          <p className="lead">{detail}</p>
        </div>
        <div className="actions">
          {result && (
            <a className="primary" href={api.downloadUrl(session.id)} download>
              Download {count(result.messages.length)} messages
            </a>
          )}
          {!ended && <Cancel session={session} />}
          {ended && !result && (
            <Link className="primary" href={recordingPath(session.recordingId)}>
              Search again
            </Link>
          )}
          {reconnecting && (
            <p className="notice" role="status">
              Connection lost. The search continues, and this page will catch up.
            </p>
          )}
        </div>
      </div>

      {result && <Result session={session} result={result} />}

      <section className="band night" aria-label="All messages">
        <Numbers session={session} />
        {recording ? (
          <MessageField
            recording={recording}
            lit={lit}
            {...(culprits && { culprits })}
            label={title}
          />
        ) : recordingError ? (
          <p>The recording itself cannot be shown: {recordingError.message}</p>
        ) : (
          <Loading what="messages" />
        )}
      </section>
    </main>
  );
}

function Numbers({ session }: { session: SessionDetails }) {
  const { counts, round, startedAt, endedAt } = session;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (endedAt) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [endedAt]);
  return (
    <dl className="numbers">
      <Figure name="Round" value={round === null ? "–" : count(round)} />
      <Figure name="Replays run" value={count(counts.replayed)} />
      {!endedAt && <Figure name="Running now" value={count(counts.running)} />}
      <Figure name="Cache hits" value={count(counts.cached + counts.repeated)} />
      <Figure
        name={endedAt ? "Time taken" : "Time so far"}
        value={startedAt ? duration((endedAt ? Date.parse(endedAt) : now) - Date.parse(startedAt)) : "–"}
      />
    </dl>
  );
}

function Figure({ name, value }: { name: string; value: string }) {
  return (
    <div>
      <dt>{name}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function Cancel({ session }: { session: SessionDetails }) {
  const [asked, setAsked] = useState(false);
  const [failure, setFailure] = useState<Error>();
  const cancel = async () => {
    setAsked(true);
    setFailure(undefined);
    try {
      await api.cancel(session.id);
    } catch (error) {
      setFailure(error as Error);
      setAsked(false);
    }
  };
  return (
    <>
      <button type="button" disabled={asked || session.cancelling} onClick={cancel}>
        {asked || session.cancelling ? "Cancelling…" : "Cancel search"}
      </button>
      {failure && <Problem error={failure} />}
    </>
  );
}

type SessionResult = NonNullable<SessionDetails["result"]>;

export function Result({ session, result }: { session: SessionDetails; result: SessionResult }) {
  const { messages, notes } = result;
  // Searches from before the state was recorded have none.
  const states = result.states ?? [];
  const names = [...new Set(states.flatMap((state) => Object.keys(state ?? {})))];
  const ids = messages.map((message) => message.messageId);
  return (
    <section className="band" aria-label="The cause">
      <ol className="cause">
        {messages.map((message, index) => (
          <li key={message.seq} data-seq={message.seq}>
            <div className="step">
              <TypeName type={message.type} />
              <p className="what">{describeMessage(message)}</p>
              <p className="where">
                Message {count(message.seq)}, received at{" "}
                <time dateTime={message.receivedAt}>{time(message.receivedAt)}</time>
              </p>
              {ids.indexOf(message.messageId) < index && (
                <p className="tag">The same message, delivered again</p>
              )}
            </div>
            {names.length > 0 && (
              <dl>
                {names.map((name) => {
                  const value = states[index]?.[name];
                  return (
                    <div key={name} className={value !== undefined && value < 0 ? "wrong" : ""}>
                      <dt>{stateName(name)}</dt>
                      <dd>{value === undefined ? "–" : String(value).replace("-", "−")}</dd>
                    </div>
                  );
                })}
              </dl>
            )}
          </li>
        ))}
      </ol>
      {notes.map((note) => (
        <p className="notice" key={note}>
          {note}
        </p>
      ))}
      <p className="after">
        The download is a recording with only these messages. Replay it with{" "}
        <code>npm run replay -- file.ndjson.gz</code>, or use it in a test.
      </p>
    </section>
  );
}
