import { useSyncExternalStore } from "react";

export type Route =
  | { screen: "recordings" }
  | { screen: "timeline"; recordingId: string }
  | { screen: "session"; sessionId: string }
  | { screen: "unknown" };

export const recordingPath = (id: string) => `/recordings/${encodeURIComponent(id)}`;
export const sessionPath = (id: string) => `/sessions/${encodeURIComponent(id)}`;

export function parseRoute(path: string): Route {
  const [first, id, ...rest] = path.split("/").filter(Boolean);
  if (first === undefined) return { screen: "recordings" };
  if (id === undefined || rest.length > 0) return { screen: "unknown" };
  try {
    if (first === "recordings") return { screen: "timeline", recordingId: decodeURIComponent(id) };
    if (first === "sessions") return { screen: "session", sessionId: decodeURIComponent(id) };
  } catch {
    // Not a valid address, such as "%".
  }
  return { screen: "unknown" };
}

export function navigate(path: string): void {
  history.pushState(null, "", path);
  window.scrollTo(0, 0);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener("popstate", onChange);
  return () => window.removeEventListener("popstate", onChange);
}

export const usePath = () => useSyncExternalStore(subscribe, () => location.pathname);
