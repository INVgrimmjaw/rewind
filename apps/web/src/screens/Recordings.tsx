import { api, useLoad } from "../api.js";
import { Link, Loading, Problem, StatusName, Title } from "../parts.js";
import { recordingPath, sessionPath } from "../route.js";
import { count, duration, when } from "../text.js";

export function Recordings() {
  const { data, error, retry } = useLoad("recordings", api.recordings);
  return (
    <main className="band">
      <Title page="Recordings">Which failure do you want to explain?</Title>
      <p className="lead">
        A recording holds every message that one service received. Open one to find the few
        messages that broke it.
      </p>
      {error ? (
        <Problem error={error} retry={retry} />
      ) : !data ? (
        <Loading what="recordings" />
      ) : data.length === 0 ? (
        <div className="empty">
          <h2>There are no recordings yet</h2>
          <p>
            Files that <code>npm run record</code> creates appear here by themselves.
          </p>
        </div>
      ) : (
        <ul className="recordings">
          {data.map((recording) => (
            <li key={recording.id}>
              <div>
                <h2>
                  <Link href={recordingPath(recording.id)}>{recording.id}</Link>
                </h2>
                <p>
                  Service <b>{recording.service}</b>, {when(recording.startedAt)}, for{" "}
                  {duration(Date.parse(recording.endedAt) - Date.parse(recording.startedAt))}
                </p>
              </div>
              <p className="big">
                {count(recording.messageCount)} <small>messages</small>
              </p>
              <div>
                {recording.broken.length > 0 ? (
                  recording.broken.map(({ description }) => (
                    <p className="broken" key={description}>
                      {description}
                    </p>
                  ))
                ) : (
                  <p>
                    {recording.latestSession?.status === "NOT_REPRODUCED"
                      ? "No broken rule found"
                      : "Not checked yet"}
                  </p>
                )}
                {recording.latestSession && (
                  <p>
                    Last search:{" "}
                    <Link href={sessionPath(recording.latestSession.id)}>
                      <StatusName status={recording.latestSession.status} />
                    </Link>
                  </p>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
