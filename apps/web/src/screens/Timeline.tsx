import type { EventType, RecordingDetails } from "@rewind/api/types";
import { useDeferredValue, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { api, useLoad } from "../api.js";
import { MessageField } from "../MessageField.js";
import { Link, Loading, Problem, StatusName, Title, TypeName } from "../parts.js";
import { navigate, sessionPath } from "../route.js";
import { count, countTypes, describeMessage, duration, plural, time, when } from "../text.js";

const PAGE = 50;

export function Timeline({ recordingId }: { recordingId: string }) {
  const { data, error, retry } = useLoad(recordingId, (signal) =>
    api.recording(recordingId, signal),
  );
  if (error)
    return (
      <main className="band">
        <Title page="Recording">This recording cannot be opened</Title>
        <Problem error={error} retry={retry} />
        <Link href="/">All recordings</Link>
      </main>
    );
  if (!data)
    return (
      <main className="band">
        <Title page={recordingId}>{recordingId}</Title>
        <Loading what="messages" />
      </main>
    );
  return <Opened recording={data} />;
}

function Opened({ recording }: { recording: RecordingDetails }) {
  const [type, setType] = useState<EventType>();
  const [duplicates, setDuplicates] = useState(false);
  const [entity, setEntity] = useState("");
  const [offset, setOffset] = useState(0);
  const [picked, setPicked] = useState<number>();
  const list = useRef<HTMLElement>(null);
  const totals = useMemo(() => countTypes(recording), [recording]);

  const lit = useMemo(() => {
    if (!type && !duplicates) return null;
    const wanted = type && recording.types.indexOf(type);
    return new Set(
      recording.messages
        .filter(([, t, d]) => (wanted === undefined || t === wanted) && (!duplicates || d === 1))
        .map(([seq]) => seq),
    );
  }, [recording, type, duplicates]);

  /** Any change of the filter starts at its first message. */
  const filter = (change: () => void) => {
    change();
    setOffset(0);
    setPicked(undefined);
  };
  const pick = (seq: number) => {
    const index = recording.messages.findIndex(([other]) => other === seq);
    setType(undefined);
    setDuplicates(false);
    setEntity("");
    setOffset(Math.floor(index / PAGE) * PAGE);
    setPicked(seq);
  };

  const search = useDeferredValue(entity.trim());
  const query = new URLSearchParams({ offset: String(offset), limit: String(PAGE) });
  if (type) query.set("type", type);
  if (search) query.set("entity", search);
  if (duplicates) query.set("duplicates", "true");
  const page = useLoad(`${recording.id}?${query}`, (signal) =>
    api.messages(recording.id, query, signal),
  );
  useEffect(() => {
    if (picked === undefined) return;
    list.current?.querySelector(`[data-seq="${picked}"]`)?.scrollIntoView({ block: "center" });
  }, [picked, page.data]);

  const { startedAt, endedAt, messages, service } = recording;
  const total = page.data?.total ?? 0;
  return (
    <main>
      <div className="band split">
        <div>
          <Title page={recording.id}>{recording.id}</Title>
          <p className="lead">
            {plural(messages.length, "message")} that {service} received on {when(startedAt)},
            within {duration(Date.parse(endedAt) - Date.parse(startedAt))}
          </p>
        </div>
        <Start recording={recording} />
      </div>

      <section className="band night" aria-label="All messages">
        <MessageField
          recording={recording}
          lit={lit}
          onPick={pick}
          label={`${plural(messages.length, "message")}, ${plural(totals.duplicates, "duplicate")}. The list below has the details.`}
        />
        <div className="filters" role="group" aria-label="Show only">
          {totals.types.map((entry) => (
            <button
              key={entry.type}
              type="button"
              aria-pressed={type === entry.type}
              onClick={() => filter(() => setType(type === entry.type ? undefined : entry.type))}
            >
              <TypeName type={entry.type} /> {count(entry.total)}
            </button>
          ))}
          <button
            type="button"
            aria-pressed={duplicates}
            onClick={() => filter(() => setDuplicates(!duplicates))}
          >
            <span className="type">
              <span className="swatch ring" />
              Delivered before
            </span>{" "}
            {count(totals.duplicates)}
          </button>
        </div>
      </section>

      <section className="band" ref={list} aria-label="Messages">
        <div className="toolbar">
          <label htmlFor="entity">Order or SKU</label>
          <input
            id="entity"
            type="search"
            placeholder="order-0003"
            maxLength={200}
            value={entity}
            onChange={(event) => filter(() => setEntity(event.target.value))}
          />
          <p role="status">
            {page.data && (total === 0 ? "" : `${count(offset + 1)}–${count(Math.min(offset + PAGE, total))} of ${plural(total, "message")}`)}
          </p>
        </div>
        {page.error ? (
          <Problem error={page.error} retry={page.retry} />
        ) : !page.data ? (
          <Loading what="messages" />
        ) : total === 0 ? (
          <div className="empty">
            <h2>No message matches</h2>
            <button
              type="button"
              onClick={() =>
                filter(() => {
                  setType(undefined);
                  setDuplicates(false);
                  setEntity("");
                })
              }
            >
              Show all messages
            </button>
          </div>
        ) : (
          <ol className="messages" aria-busy={page.loading}>
            {page.data.messages.map((message) => (
              <li key={message.seq} data-seq={message.seq} className={message.seq === picked ? "picked" : ""}>
                <span className="seq">{count(message.seq)}</span>
                <time dateTime={message.receivedAt}>{time(message.receivedAt)}</time>
                <TypeName type={message.type} />
                <span className="what">{describeMessage(message)}</span>
                {message.duplicate && <span className="tag">Delivered before</span>}
              </li>
            ))}
          </ol>
        )}
        {total > PAGE && (
          <nav className="pages" aria-label="Pages of messages">
            <button type="button" disabled={offset === 0} onClick={() => setOffset(offset - PAGE)}>
              Earlier
            </button>
            <button
              type="button"
              disabled={offset + PAGE >= total}
              onClick={() => setOffset(offset + PAGE)}
            >
              Later
            </button>
          </nav>
        )}
      </section>

      {recording.sessions.length > 0 && (
        <section className="band">
          <h2>Earlier searches</h2>
          <ul className="sessions">
            {recording.sessions.map((session) => (
              <li key={session.id}>
                <Link href={sessionPath(session.id)}>
                  <StatusName status={session.status} />
                </Link>
                <span>{session.startedAt ? when(session.startedAt) : "Not started"}</span>
                <span>{session.slice ? "Related messages first" : "All messages"}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}

function Start({ recording }: { recording: RecordingDetails }) {
  const { data: invariants, error, retry } = useLoad("invariants", api.invariants);
  const [chosen, setChosen] = useState<string>();
  const [everything, setEverything] = useState(false);
  const [cache, setCache] = useState(true);
  const [starting, setStarting] = useState(false);
  const [failure, setFailure] = useState<Error>();
  if (error) return <Problem error={error} retry={retry} />;

  const invariant = chosen ?? invariants?.[0]?.name;
  const start = async (event: FormEvent) => {
    event.preventDefault();
    if (!invariant || starting) return;
    setStarting(true);
    setFailure(undefined);
    try {
      const { id } = await api.start({ recordingId: recording.id, invariant, slice: !everything, cache });
      navigate(sessionPath(id));
    } catch (problem) {
      setFailure(problem as Error);
      setStarting(false);
    }
  };
  return (
    <form className="start" onSubmit={start}>
      {invariants && invariants.length > 1 ? (
        <>
          <label htmlFor="invariant">Rule that was broken</label>
          <select id="invariant" value={invariant} onChange={(event) => setChosen(event.target.value)}>
            {invariants.map(({ name, description }) => (
              <option key={name} value={name}>
                {description}
              </option>
            ))}
          </select>
        </>
      ) : (
        <p>
          Rule to check: <b>{invariants?.[0]?.description ?? "…"}</b>
        </p>
      )}
      <button className="primary" disabled={!invariant || starting}>
        {starting ? "Starting…" : "Find the cause"}
      </button>
      <details>
        <summary>Options</summary>
        <label>
          <input type="checkbox" checked={everything} onChange={(event) => setEverything(event.target.checked)} />
          Search all messages, not only the related ones first. This is slower.
        </label>
        <label>
          <input type="checkbox" checked={cache} onChange={(event) => setCache(event.target.checked)} />
          Reuse the results of earlier searches
        </label>
      </details>
      {failure && <Problem error={failure} />}
    </form>
  );
}
