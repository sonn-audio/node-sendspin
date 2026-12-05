import { randomBytes } from 'node:crypto';

/** A `group_id` as messaging.md `group/update` defines it: 32 bytes, base64url without padding. */
const GROUP_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** The id handed out for each host key, for as long as this process runs. */
const groupIdsByKey = new Map<string, string>();

/** Whether `value` is a spec `group_id`: 43 base64url characters. */
export function isSendspinGroupId(value: unknown): value is string {
  return typeof value === 'string' && GROUP_ID_PATTERN.test(value);
}

/**
 * The spec `group_id` for a host's own group key.
 *
 * Since 1.0.0-rc2 (#340) a `group_id` is 32 bytes the server chose, base64url-encoded
 * (43 characters), and a client MUST close the connection on anything else. Hosts
 * name their groups their own way (a zone number, a group record), so a key that is
 * not already such an id gets one drawn from a CSPRNG and keeps it: the spec wants
 * the id unchanged while the group exists, and lets it change after a restart.
 */
export function sendspinGroupId(key: string): string {
  if (isSendspinGroupId(key)) return key;
  let id = groupIdsByKey.get(key);
  if (!id) {
    id = randomBytes(32).toString('base64url');
    groupIdsByKey.set(key, id);
  }
  return id;
}
