/**
 * Can this client talk to that server (ADR 0008)?
 *
 * Skew exists only when the desktop opens a remote server: the browser front is served by
 * its own server, and a local vault is the same binary. Imports nothing, so a Node check
 * can load it as it ships (`e2e/api-compat-check.mjs`).
 */

/** The API this client speaks. Equal to the server's `API_VERSION` in the same release. */
export const CLIENT_API_VERSION = 1;

export type Compat =
  | { kind: 'ok' }
  /** This client is older than the server accepts, or speaks an older API than it. */
  | { kind: 'clientOld'; minClient: string; serverApi: number }
  /** The server speaks an older API than this client: features will be missing. */
  | { kind: 'serverApiOld'; serverApi: number; clientApi: number };

/** `-1`, `0` or `1`, on `x.y.z`; a pre-release or build suffix is ignored. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) =>
    v
      .split(/[-+]/)[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

export function apiCompat(
  server: { apiVersion: number; minClient: string },
  clientVersion: string,
  clientApi: number = CLIENT_API_VERSION,
): Compat {
  if (compareVersions(clientVersion, server.minClient) < 0 || clientApi < server.apiVersion) {
    return { kind: 'clientOld', minClient: server.minClient, serverApi: server.apiVersion };
  }
  if (server.apiVersion < clientApi) {
    return { kind: 'serverApiOld', serverApi: server.apiVersion, clientApi };
  }
  return { kind: 'ok' };
}
