/**
 * Server-side driver for the cleartext init exchange and the KKpsk2 handshake.
 *
 * The sequence, all of it before a single application message:
 *
 *   1. client -> `client/init`  {client_id, version, suite}   (cleartext TEXT)
 *   2. server -> `server/init`  {server_id, version}          (cleartext TEXT)
 *   3. server -> `noise/handshake` message 1, payload {psk_id, psk_category}
 *   4. client -> `noise/handshake` message 2, payload {}
 *   5. transport mode: binary frames only
 *
 * The two init frames are concatenated verbatim into the Noise prologue, so a
 * tampered suite or identity fails the handshake rather than silently downgrading
 * anything. Steps 2 and 3 go out back-to-back — the spec has the server wait for
 * nothing in between.
 */

import {
  b64urlDecode,
  b64urlEncode,
  Identity,
  NOISE_PROTOCOL_VERSION,
  peerIdToPublicKey,
  PSK_SIZE,
  SENTINEL_PSK,
  SENTINEL_PSK_ID,
  pskIdFor,
} from './keys.js';
import { NoiseSession, SUPPORTED_SUITES, type NoiseCipherSuite } from './session.js';
import { NoiseTransport } from './wire.js';

/** Raised when the handshake cannot complete. The caller closes the socket silently. */
export class HandshakeAbortedError extends Error {}

/** The `reason` of a `server/error`, which answers a `client/init` the server cannot accept. */
export type InitRejectReason = 'unsupported_version' | 'unsupported_suite' | 'malformed';

/**
 * A `client/init` this server cannot accept. Unlike a silent failure, the server
 * answers it with `server/error {reason}` in place of `server/init`, then closes
 * (connection.md "Failure Handling", #265).
 */
export class InitRejectedError extends HandshakeAbortedError {
  constructor(readonly reason: InitRejectReason, message: string) {
    super(message);
  }
}

/** The `server/error` frame for `reason`, sent as cleartext TEXT. */
export function serverErrorFrame(reason: InitRejectReason): string {
  return JSON.stringify({ type: 'server/error', payload: { reason } });
}

/**
 * Validate a `client/init` in the spec's order (envelope, version, suite, then the
 * remaining fields), so the first failure decides the `server/error` reason, as
 * aiosendspin's `_parse_client_init` does. A version that is not an integer is
 * malformed; an integer other than 1 is unsupported.
 */
function parseClientInit(text: string): { clientId: string; suite: NoiseCipherSuite; clientStaticPub: Buffer } {
  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch {
    throw new InitRejectedError('malformed', 'malformed client/init: not JSON');
  }
  const envelope = decoded as { type?: unknown; payload?: unknown } | null;
  const payload = envelope && typeof envelope === 'object' ? envelope.payload : undefined;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || envelope?.type !== 'client/init') {
    throw new InitRejectedError('malformed', 'malformed client/init: not a client/init envelope');
  }
  const fields = payload as Record<string, unknown>;
  if (typeof fields.version !== 'number' || !Number.isInteger(fields.version)) {
    throw new InitRejectedError('malformed', `malformed client/init version ${String(fields.version)}`);
  }
  if (fields.version !== NOISE_PROTOCOL_VERSION) {
    throw new InitRejectedError('unsupported_version', `unsupported protocol version ${fields.version}`);
  }
  if (typeof fields.suite !== 'string') {
    throw new InitRejectedError('malformed', 'malformed client/init suite');
  }
  if (!SUPPORTED_SUITES.includes(fields.suite as NoiseCipherSuite)) {
    throw new InitRejectedError('unsupported_suite', `unsupported suite ${fields.suite}`);
  }
  if (typeof fields.client_id !== 'string') {
    throw new InitRejectedError('malformed', 'malformed client/init client_id');
  }
  let clientStaticPub: Buffer;
  try {
    clientStaticPub = peerIdToPublicKey(fields.client_id, 'client_id');
  } catch (error) {
    throw new InitRejectedError('malformed', (error as Error)?.message ?? 'malformed client/init client_id');
  }
  return { clientId: fields.client_id, suite: fields.suite as NoiseCipherSuite, clientStaticPub };
}

/** How a connection was admitted, which is what its trust ultimately rests on. */
export enum PskCategory {
  /** The published Sentinel PSK: authenticates nothing. Unpaired playback only. */
  SENTINEL = 'sentinel',
  /** A stored per-client credential from a completed pairing. */
  LONG_TERM = 'long_term',
  /** A Pairing PSK distributed out of band to admit a new client. */
  PAIRING = 'pairing',
}

/**
 * The two-letter code a category travels under in Noise message 1's
 * `psk_category`. It binds both sides to the same use of the PSK, so a client
 * holding the matched PSK under another category falls back to the Sentinel.
 */
export const PSK_CATEGORY_CODE: Readonly<Record<PskCategory, string>> = {
  [PskCategory.SENTINEL]: 'sn',
  [PskCategory.LONG_TERM]: 'lt',
  [PskCategory.PAIRING]: 'pr',
};

/** The category a wire code names, or null for a code this side does not know. */
export function pskCategoryFromCode(code: unknown): PskCategory | null {
  for (const [category, value] of Object.entries(PSK_CATEGORY_CODE)) {
    if (value === code) return category as PskCategory;
  }
  return null;
}

export interface ResolvedPsk {
  pskId: string;
  psk: Buffer;
  category: PskCategory;
}

/** The Sentinel PSK as a resolved record, which is what unpaired access admits with. */
export const SENTINEL_RESOLVED: ResolvedPsk = {
  pskId: SENTINEL_PSK_ID,
  psk: SENTINEL_PSK,
  category: PskCategory.SENTINEL,
};

/**
 * Given a `client_id`, return the PSK that admits it, or null to refuse.
 *
 * A host that has no pairing store returns {@link SENTINEL_RESOLVED} to admit
 * everyone for unpaired playback. Returning null aborts before `server/init` goes
 * out, so a client we will not admit never even learns our identity.
 */
export type PskProvider = (clientId: string) => ResolvedPsk | null | Promise<ResolvedPsk | null>;

export interface HandshakeResult {
  transport: NoiseTransport;
  session: NoiseSession;
  /** The client's static public key, base64url — its authenticated `client_id`. */
  clientId: string;
  suite: NoiseCipherSuite;
  psk: ResolvedPsk;
  /** The Noise handshake hash, which a pairing exchange would bind to. */
  handshakeHash: Buffer;
  /** The prologue, kept so a re-handshake can reuse it. */
  prologue: Buffer;
  /**
   * Message 2 did not verify against the PSK message 1 named, but did against the
   * Sentinel (connection.md "Sentinel Fallback"): the client no longer holds the
   * credential this server offered. `psk` is then the Sentinel, and the server MUST
   * NOT declare `'playback'` or activate roles while it keeps that credential.
   */
  credentialMismatch?: boolean;
}

/** What the driver wants sent, in order, as cleartext TEXT frames. */
export interface HandshakeStep1 {
  /** `server/init` followed by `noise/handshake` message 1. */
  send: string[];
  /** Feed the client's `noise/handshake` message 2 here to finish. */
  finish: (message2Text: string) => HandshakeResult;
}

function parseJson(text: string, what: string): Record<string, any> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HandshakeAbortedError(`malformed ${what}`);
  }
  if (!parsed || typeof parsed !== 'object') throw new HandshakeAbortedError(`malformed ${what}`);
  return parsed as Record<string, any>;
}

/** Whether a first frame is the start of an encrypted connection. */
export function isClientInit(text: string): boolean {
  try {
    return (JSON.parse(text) as { type?: unknown })?.type === 'client/init';
  } catch {
    return false;
  }
}

/**
 * Begin the server-side handshake from the client's `client/init` frame.
 *
 * Split into "what to send" and a `finish` callback rather than owning the socket,
 * so the session keeps one place where bytes go out and the whole exchange stays
 * testable without a WebSocket.
 */
export async function beginServerHandshake(options: {
  clientInitText: string;
  identity: Identity;
  pskProvider: PskProvider;
}): Promise<HandshakeStep1> {
  const { clientInitText, identity, pskProvider } = options;
  const { clientId, suite, clientStaticPub } = parseClientInit(clientInitText);

  // Resolve the PSK and build message 1 before sending anything, so a client we
  // will not admit is dropped without ever seeing server/init.
  const resolved = await pskProvider(clientId);
  if (!resolved) throw new HandshakeAbortedError(`no PSK admits client_id=${clientId}`);
  if (resolved.psk.length !== PSK_SIZE) throw new HandshakeAbortedError('PSK must be 32 bytes');

  const serverInitText = JSON.stringify({
    type: 'server/init',
    payload: { server_id: identity.peerId, version: NOISE_PROTOCOL_VERSION },
  });
  const prologue = Buffer.concat([
    Buffer.from(clientInitText, 'utf8'),
    Buffer.from(serverInitText, 'utf8'),
  ]);
  const session = NoiseSession.asInitiator({
    suite,
    localStaticPriv: identity.privateBytes,
    remoteStaticPub: clientStaticPub,
    prologue,
    psk: resolved.psk,
  });

  const message1 = session.writeMessage(
    Buffer.from(
      JSON.stringify({ psk_id: resolved.pskId, psk_category: PSK_CATEGORY_CODE[resolved.category] }),
      'utf8',
    ),
  );

  return {
    send: [serverInitText, packHandshake(message1)],
    finish: (message2Text: string): HandshakeResult => {
      const parsed = parseJson(message2Text, 'noise/handshake');
      if (parsed.type !== 'noise/handshake') {
        throw new HandshakeAbortedError(`expected noise/handshake, got ${String(parsed.type)}`);
      }
      const data = (parsed.payload ?? {}).data;
      if (typeof data !== 'string') {
        throw new HandshakeAbortedError('malformed noise/handshake payload');
      }
      let ciphertext: Buffer;
      try {
        ciphertext = b64urlDecode(data);
      } catch {
        throw new HandshakeAbortedError('malformed Noise message 2 encoding');
      }
      // Taken before the first attempt mutates the session (see forkWithPsk).
      const fallback = resolved.category === PskCategory.SENTINEL ? null : session.forkWithPsk(SENTINEL_PSK);
      let plaintext: Buffer;
      let finished = session;
      let credentialMismatch = false;
      try {
        plaintext = session.readMessage(ciphertext);
      } catch {
        if (!fallback) throw new HandshakeAbortedError('Noise message 2 failed authentication');
        try {
          plaintext = fallback.readMessage(ciphertext);
        } catch {
          throw new HandshakeAbortedError('Noise message 2 failed authentication');
        }
        finished = fallback;
        credentialMismatch = true;
      }
      // The payload is an empty object; anything else means we are not talking to
      // what we think we are.
      parseJson(plaintext.toString('utf8'), 'Noise message 2 payload');
      return {
        transport: new NoiseTransport(finished),
        session: finished,
        clientId,
        suite,
        psk: credentialMismatch ? SENTINEL_RESOLVED : resolved,
        handshakeHash: finished.handshakeHash,
        prologue,
        ...(credentialMismatch ? { credentialMismatch: true } : {}),
      };
    },
  };
}

/**
 * Given the `psk_id` and `psk_category` message 1 named, return the matching PSK,
 * or null when this side holds no PSK of that category under that id.
 *
 * `category` is null when the server predates `psk_category` (pre-1.0.0-rc1); a
 * resolver then matches on the id alone. A null result is not fatal: the
 * handshake falls back to the Sentinel PSK, as the spec's Sentinel Fallback
 * requires, so the server learns the credential is gone instead of seeing a
 * silent close.
 *
 * A client with no pairing store recognises only the Sentinel PSK — which is what
 * {@link defaultClientPskResolver} does.
 */
export type PskResolver = (
  pskId: string,
  category: PskCategory | null,
) => ResolvedPsk | null | Promise<ResolvedPsk | null>;

/** Recognise the Sentinel PSK and nothing else: unpaired access, no stored credentials. */
export const defaultClientPskResolver: PskResolver = (pskId, category) =>
  pskId === SENTINEL_PSK_ID && (category === null || category === PskCategory.SENTINEL)
    ? SENTINEL_RESOLVED
    : null;

export interface ClientHandshakeResult extends Omit<HandshakeResult, 'clientId'> {
  /** The server's static public key, base64url — its authenticated `server_id`. */
  serverId: string;
  /**
   * Whether message 1 named its PSK's `psk_category`. 1.0.0-rc1 requires it, so a
   * server that leaves it out predates rc1 (node-sendspin 0.6 and earlier) and
   * speaks the older wire: 9-byte audio headers, hello-declared player commands
   * and artwork channels, `2`/`3` fragments.
   */
  pskCategoryNamed: boolean;
}

/**
 * Client-side (Noise responder) handshake.
 *
 * Mirror of the server driver: it returns the frames to send and a callback per
 * incoming frame, so the caller keeps ownership of the socket.
 *
 * `expectedServerId` is what turns encryption into authentication. Without it the
 * statics are only what this very connection claimed, so an active
 * man-in-the-middle can substitute its own in both directions; a caller that has
 * paired before should pass the id it stored.
 */
export function beginClientHandshake(options: {
  identity: Identity;
  suite: NoiseCipherSuite;
  pskResolver?: PskResolver;
  expectedServerId?: string;
}): {
  clientInit: string;
  /** Feed `server/init`; returns nothing to send yet (message 1 comes next). */
  onServerInit: (serverInitText: string) => void;
  /** Feed Noise message 1; returns message 2 to send, and completes the handshake. */
  onMessage1: (message1Text: string) => Promise<{ send: string; result: ClientHandshakeResult }>;
} {
  const { identity, suite, pskResolver = defaultClientPskResolver, expectedServerId } = options;
  if (!SUPPORTED_SUITES.includes(suite)) {
    throw new HandshakeAbortedError(`unsupported suite ${suite}`);
  }
  const clientInit = JSON.stringify({
    type: 'client/init',
    payload: { client_id: identity.peerId, version: NOISE_PROTOCOL_VERSION, suite },
  });

  let serverId: string | null = null;
  let prologue: Buffer | null = null;
  let session: NoiseSession | null = null;

  return {
    clientInit,
    onServerInit: (serverInitText: string): void => {
      const init = parseJson(serverInitText, 'server/init');
      if (init.type === 'server/error') {
        // The server refused our client/init and closes after this (#265).
        const reason = String((init.payload ?? {}).reason ?? 'malformed') as InitRejectReason;
        throw new InitRejectedError(reason, `server rejected client/init: ${reason}`);
      }
      if (init.type !== 'server/init') {
        throw new HandshakeAbortedError(`expected server/init, got ${String(init.type)}`);
      }
      const payload = (init.payload ?? {}) as Record<string, any>;
      if (payload.version !== NOISE_PROTOCOL_VERSION) {
        throw new HandshakeAbortedError(`unsupported protocol version ${String(payload.version)}`);
      }
      serverId = typeof payload.server_id === 'string' ? payload.server_id : '';
      if (expectedServerId !== undefined && serverId !== expectedServerId) {
        throw new HandshakeAbortedError(
          `server_id mismatch: expected ${expectedServerId}, got ${serverId}`,
        );
      }
      const serverStaticPub = peerIdToPublicKey(serverId, 'server_id');
      prologue = Buffer.concat([
        Buffer.from(clientInit, 'utf8'),
        Buffer.from(serverInitText, 'utf8'),
      ]);
      // No PSK yet: KKpsk2 mixes it at message 2, and message 1 is what names it.
      session = NoiseSession.asResponder({
        suite,
        localStaticPriv: identity.privateBytes,
        remoteStaticPub: serverStaticPub,
        prologue,
      });
    },
    onMessage1: async (message1Text: string) => {
      if (!session || !prologue || serverId === null) {
        throw new HandshakeAbortedError('server/init has not been processed yet');
      }
      const parsed = parseJson(message1Text, 'noise/handshake');
      if (parsed.type !== 'noise/handshake') {
        throw new HandshakeAbortedError(`expected noise/handshake, got ${String(parsed.type)}`);
      }
      const data = (parsed.payload ?? {}).data;
      if (typeof data !== 'string') {
        throw new HandshakeAbortedError('malformed noise/handshake payload');
      }
      let plaintext: Buffer;
      try {
        plaintext = session.readMessage(b64urlDecode(data));
      } catch {
        throw new HandshakeAbortedError('Noise message 1 failed authentication');
      }
      const named = parseJson(plaintext.toString('utf8'), 'Noise message 1 payload');
      const pskId = typeof named.psk_id === 'string' ? named.psk_id : '';
      // Absent: a server from before the field existed. Present but unknown: a
      // silent failure, so a category this side cannot honour is never guessed at.
      let category: PskCategory | null = null;
      if (named.psk_category !== undefined) {
        category = pskCategoryFromCode(named.psk_category);
        if (!category) {
          throw new HandshakeAbortedError(`unknown psk_category ${String(named.psk_category)}`);
        }
      }
      // A miss completes the handshake under the Sentinel rather than failing, so
      // the server sees an authenticated credential-mismatch signal.
      const resolved = (await pskResolver(pskId, category)) ?? SENTINEL_RESOLVED;
      session.mixPsk(resolved.psk);
      const message2 = session.writeMessage(Buffer.from('{}', 'utf8'));
      return {
        send: packHandshake(message2),
        result: {
          transport: new NoiseTransport(session),
          session,
          serverId,
          suite,
          psk: resolved,
          handshakeHash: session.handshakeHash,
          prologue,
          pskCategoryNamed: named.psk_category !== undefined,
        },
      };
    },
  };
}

function packHandshake(noiseBytes: Buffer): string {
  return JSON.stringify({
    type: 'noise/handshake',
    payload: { data: b64urlEncode(noiseBytes) },
  });
}

export { pskIdFor };
