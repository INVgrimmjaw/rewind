import "@fontsource-variable/archivo/wdth.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Link, Title } from "./parts.js";
import { parseRoute, usePath } from "./route.js";
import { Recordings } from "./screens/Recordings.js";
import { Session } from "./screens/Session.js";
import { Timeline } from "./screens/Timeline.js";
import "./styles.css";

function App() {
  const path = usePath();
  return (
    <>
      <header className="band">
        <Link href="/" className="brand">
          <svg viewBox="0 0 24 18" aria-hidden="true">
            <path d="M12 0v18L0 9zM24 0v18L12 9z" />
          </svg>
          Rewind
        </Link>
      </header>
      {/* A new key resets the state of a screen when its address changes. */}
      <Screen key={path} path={path} />
    </>
  );
}

function Screen({ path }: { path: string }) {
  const route = parseRoute(path);
  if (route.screen === "recordings") return <Recordings />;
  if (route.screen === "timeline") return <Timeline recordingId={route.recordingId} />;
  if (route.screen === "session") return <Session sessionId={route.sessionId} />;
  return (
    <main className="band">
      <Title page="Not found">There is nothing at this address</Title>
      <p>
        <Link href="/">All recordings</Link>
      </p>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
