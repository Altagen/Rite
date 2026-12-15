/**
 * A remote server address as the hub's form sends it.
 *
 * A bare host gets `https://`, the scheme the placeholder shows and the only one a server
 * other people reach is accepted with. Sending it as typed made the server answer "needs
 * https://" about an address with no scheme at all. A scheme that was typed is kept as it
 * is, so `http://127.0.0.1:1421` stays plain http and anything else is the server's to
 * refuse.
 */
export function withDefaultScheme(raw: string): string {
  const url = raw.trim();
  if (!url || /^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return url;
  return `https://${url}`;
}
