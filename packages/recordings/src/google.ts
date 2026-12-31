/** Where real Cloud Storage answers. Every other address needs no sign-in. */
export const GOOGLE_STORAGE = "https://storage.googleapis.com";

const TOKEN_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
/** A token is replaced before it expires, so that no request is made with an old one. */
const MARGIN_MS = 5 * 60_000;

/**
 * Signs in to Google Cloud as the pod's Kubernetes service account. The cluster
 * hands out tokens that last an hour, so there is no key to store or to leak.
 */
export function googleSignIn(url = TOKEN_URL): () => Promise<string> {
  let current: { token: string; until: number } | undefined;
  return async () => {
    if (current && performance.now() < current.until) return current.token;
    const asked = performance.now();
    const response = await fetch(url, {
      headers: { "metadata-flavor": "Google" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`Could not sign in to Google Cloud: ${response.status}`);
    const answer = (await response.json()) as { access_token: string; expires_in: number };
    current = {
      token: answer.access_token,
      until: asked + answer.expires_in * 1000 - MARGIN_MS,
    };
    return current.token;
  };
}
