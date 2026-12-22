/**
 * Which host-key refusal stopped a one-shot command, if one did.
 *
 * A dashboard card or a discovery runs on a saved machine without anyone watching it
 * connect, so the server holds the trust dialog back and fails the command with a fixed
 * sentence instead (`HOST_KEY_NOT_TRUSTED` / `HOST_KEY_CHANGED` in rite-core). Recognising
 * it here is what lets the card say the same thing in the reader's language.
 */
export type HostKeyRefusal = 'untrusted' | 'changed';

export function hostKeyRefusal(message: string): HostKeyRefusal | null {
  if (message.includes('host key not trusted yet')) return 'untrusted';
  if (message.includes('host key changed')) return 'changed';
  return null;
}
