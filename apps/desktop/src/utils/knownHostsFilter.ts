// Imports nothing at runtime, so `e2e/known-hosts-filter-check.mjs` loads this file directly.
import type { KnownHost } from './backend';

/**
 * The hosts a query keeps, by name, port, key type or fingerprint, sorted by name then port.
 *
 * Sorted so a host is found where the eye looks for it, and filtered because a list of
 * twenty identical-looking rows left the right Forget button to be hunted for.
 */
export function filterKnownHosts(hosts: KnownHost[], query: string): KnownHost[] {
  const q = query.trim().toLowerCase();
  return hosts
    .filter(
      (h) => !q || `${h.host}:${h.port} ${h.keyType} ${h.fingerprint}`.toLowerCase().includes(q),
    )
    .sort((a, b) => a.host.localeCompare(b.host) || a.port - b.port);
}
