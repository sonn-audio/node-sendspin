import type { IncomingMessage } from 'node:http';
import { URL } from 'node:url';
import WebSocket from 'ws';

import {
  ConnectionReason,
  GoodbyeReason,
  PlaybackStateType,
  ServerCommandPayload,
  SourceSignalType,
  SourceStateType,
  type RoleName,
} from '../types.js';
import {
  SendspinSession,
  type SendspinSessionHooks,
  type SendspinPcmFrame,
  type SendspinConnectionMeta,
  type SendspinSecurity,
  type SendspinServerInfo,
  type PlayerFormat,
} from './session.js';
import { Identity, SENTINEL_PSK_ID } from '../noise/keys.js';
import { PskCategory, SENTINEL_RESOLVED, type PskProvider, type ResolvedPsk } from '../noise/handshake.js';

/**
 * Core Sendspin session manager: tracks WebSocket sessions and routes server-driven messages.
 */
/** Ping every connected socket on this cadence; a socket that doesn't pong
 *  before the next sweep is considered dead and terminated (so ≈30–60s to
 *  reap). Mirrors the reference server's aiohttp `heartbeat=30`. Browsers (and
 *  the node `ws` client) reply to control-frame pings automatically, so a live
 *  tab stays alive without any client code — only genuinely-dead sockets
 *  (crashed tab, vanished network, force-quit) fail to pong and get reaped. */
const HEARTBEAT_INTERVAL_MS = 30000;

/** A stored goodbye reason older than this is treated as stale and ignored, so
 *  an ancient goodbye can never be mistaken for the reason behind a much later,
 *  unclean disconnect. The poller consumes it within one cycle (~2s). */
const GOODBYE_TTL_MS = 10000;

export class SendspinCore {
  private readonly sessionsBySocket = new Map<WebSocket, SendspinSession>();
  private readonly hooksByClientId = new Map<
    string,
    { hooks: SendspinSessionHooks; context?: SendspinConnectionMeta }
  >();
  private readonly leadStatsByClientId = new Map<
    string,
    { leadUs: number; targetLeadUs: number; bufferedBytes?: number; updatedAt: number }
  >();
  // Liveness flag per socket; flipped false before each ping, true on pong.
  private readonly aliveBySocket = new Map<WebSocket, boolean>();
  // Last goodbye reason per clientId, captured at close so callers can tell an
  // intentional leave (user_request/shutdown) from a dropped socket afterwards.
  private readonly recentGoodbyeByClientId = new Map<string, { reason: GoodbyeReason; at: number }>();
  private readonly heartbeatTimer: ReturnType<typeof setInterval>;
  private security: SendspinSecurity | null = null;
  // authenticated client_id (public key) -> the id the host knows that client by.
  private readonly aliasByAuthenticatedId = new Map<string, string>();
  private serverInfo: SendspinServerInfo = { serverId: 'server', name: 'Sendspin Server' };

  /**
   * Name this server to its clients.
   *
   * Call this before accepting connections. `serverId` should be something stable
   * and unique to this machine — a MAC-derived id, not a constant — because a
   * client with more than one server on the network tells them apart by it.
   */
  configureServer(info: Partial<SendspinServerInfo>): void {
    this.serverInfo = { ...this.serverInfo, ...info };
  }

  /**
   * Turn on the encrypted path.
   *
   * `identity` must be persisted and reloaded: it is this server's `server_id`
   * under encryption, so a fresh one on every boot looks like a different server.
   * With no `pskProvider` every client is admitted with the published Sentinel
   * PSK — encrypted against a passive listener, authenticating nothing, which is
   * what unpaired playback means.
   */
  enableEncryption(
    identity: Identity,
    pskProvider?: PskProvider,
    options: { isApprovedUnpaired?: (clientId: string) => boolean } = {},
  ): void {
    this.security = {
      identity,
      pskProvider: pskProvider ?? (() => SENTINEL_RESOLVED),
      ...(options.isApprovedUnpaired ? { isApprovedUnpaired: options.isApprovedUnpaired } : {}),
      resolveClientId: (authenticatedId) => this.aliasByAuthenticatedId.get(authenticatedId),
    };
    this.serverInfo = { ...this.serverInfo, serverId: identity.peerId };
  }

  /**
   * Know an encrypted client by an id of the host's own instead of by its key.
   *
   * Under encryption a client's `client_id` is its static public key, which the
   * client makes and the host cannot choose. A host that hands out ids itself,
   * and has rooms and inputs pointing at them, names the key here: from then on a
   * client that authenticates with `authenticatedId` is `alias` in every call and
   * hook of this server. `null` removes the name again.
   *
   * A session already connected under the other id is closed, so the client
   * comes back under the right one; hooks are attached by id at the hello and
   * are not moved. Unencrypted clients are not affected: they have no key.
   */
  setClientAlias(authenticatedId: string, alias: string | null): void {
    const key = authenticatedId.trim();
    const name = alias?.trim() || null;
    if (!key || (this.aliasByAuthenticatedId.get(key) ?? null) === name) return;
    if (name) {
      this.aliasByAuthenticatedId.set(key, name);
    } else {
      this.aliasByAuthenticatedId.delete(key);
    }
    for (const session of this.sessionsBySocket.values()) {
      if (session.getAuthenticatedClientId() === key && session.getClientId() !== (name ?? key)) {
        session.close(1012, 'client id changed');
      }
    }
  }

  /** The id the host named this key, if it did. See {@link setClientAlias}. */
  getClientAlias(authenticatedId: string): string | null {
    return this.aliasByAuthenticatedId.get(authenticatedId.trim()) ?? null;
  }

  /** Whether the encrypted path is available. */
  isEncryptionEnabled(): boolean {
    return this.security !== null;
  }

  /** This server's `server_id`: its public key when encrypted, else the configured id. */
  getServerId(): string {
    return this.serverInfo.serverId;
  }

  constructor() {
    this.heartbeatTimer = setInterval(() => this.sweepHeartbeats(), HEARTBEAT_INTERVAL_MS);
    // Don't keep the process alive just for the heartbeat.
    this.heartbeatTimer.unref?.();
  }

  /** Terminate sockets that didn't pong since the last sweep; ping the rest.
   *  `terminate()` fires `'close'`, which runs the normal session cleanup. */
  private sweepHeartbeats(): void {
    for (const ws of this.sessionsBySocket.keys()) {
      if (this.aliveBySocket.get(ws) === false) {
        ws.terminate();
        continue;
      }
      this.aliveBySocket.set(ws, false);
      try {
        ws.ping();
      } catch {
        // Socket already closing; the next sweep (or 'close') cleans it up.
      }
    }
  }

  handleConnection(
    ws: WebSocket,
    req?: IncomingMessage | null,
    connectionReason: ConnectionReason = ConnectionReason.DISCOVERY,
  ): void {
    const meta = this.extractConnectionMetadata(req);
    const session = new SendspinSession(
      ws,
      req ?? null,
      connectionReason,
      {
        zoneId: meta.zoneId,
        playerId: meta.playerId,
        remote: req?.socket?.remoteAddress ?? null,
      },
      {},
      this.security,
      this.serverInfo,
    );
    this.sessionsBySocket.set(ws, session);
    this.aliveBySocket.set(ws, true);

    ws.on('pong', () => {
      this.aliveBySocket.set(ws, true);
    });

    ws.on('message', (data, isBinary) => {
      /*
       * Nothing a peer sends may throw out of here: an exception escaping a socket
       * handler is uncaught, and a host that treats those as fatal (sonn core
       * shuts down) would let any peer stop the server with one message. The
       * session already refuses malformed input; this is the backstop for a bug.
       */
      try {
        if (isBinary) {
          session.handleBinary(data);
        } else {
          session.handleText(data.toString());
          const info = session.getClientId();
          if (info && !session.hasHooksAttached()) {
            const entry = this.hooksByClientId.get(info);
            if (entry) {
              session.setHooks(entry.hooks, entry.context);
            }
          }
        }
      } catch {
        try {
          ws.close(1011, 'internal error');
        } catch {
          /* ignore */
        }
      }
    });

    ws.on('close', () => {
      this.sessionsBySocket.delete(ws);
      this.aliveBySocket.delete(ws);
      const clientId = session.getClientId();
      const reason = session.getLastGoodbyeReason();
      if (clientId && reason) {
        this.recentGoodbyeByClientId.set(clientId, { reason, at: Date.now() });
      }
      session.destroy();
    });

    ws.on('error', () => {
      // Ignore; close will clean up.
    });
  }

  registerHooks(
    clientId: string,
    hooks: SendspinSessionHooks,
    context?: SendspinConnectionMeta,
  ): void {
    this.hooksByClientId.set(clientId, { hooks, context });
    const session = this.getSession(clientId);
    if (session) {
      session.setHooks(hooks, context);
    }
  }

  unregisterHooks(clientId: string): void {
    this.hooksByClientId.delete(clientId);
    const session = this.getSession(clientId);
    if (session) {
      session.setHooks({});
    }
  }

  listClients(): Array<{
    clientId: string | null;
    name: string | null;
    roles: RoleName[];
    playbackState: PlaybackStateType;
    remote: string | null;
    sourceState: SourceStateType | null;
    sourceSignal: SourceSignalType | null;
  }> {
    const items: Array<{
      clientId: string | null;
      name: string | null;
      roles: RoleName[];
      playbackState: PlaybackStateType;
      remote: string | null;
      sourceState: SourceStateType | null;
      sourceSignal: SourceSignalType | null;
    }> = [];
    for (const session of this.sessionsBySocket.values()) {
      const sourceStatus = session.getSourceStatus();
      items.push({
        clientId: session.getClientId(),
        name: session.getClientName(),
        roles: session.getRoles(),
        remote: session.getRemoteAddress(),
        playbackState: session.getDescriptor().playbackState,
        sourceState: sourceStatus.state ?? null,
        sourceSignal: sourceStatus.signal ?? null,
      });
    }
    return items;
  }

  listDescriptors(): Array<{
    clientId: string | null;
    roles: RoleName[];
    playbackState: 'playing' | 'paused' | 'stopped';
    remote: string | null;
  }> {
    const items: Array<{
      clientId: string | null;
      roles: RoleName[];
      playbackState: 'playing' | 'paused' | 'stopped';
      remote: string | null;
    }> = [];
    for (const session of this.sessionsBySocket.values()) {
      items.push(session.getDescriptor());
    }
    return items;
  }

  getSessionBySocket(ws: WebSocket): SendspinSession | undefined {
    return this.sessionsBySocket.get(ws);
  }

  getSessions(): Iterable<SendspinSession> {
    return this.sessionsBySocket.values();
  }

  /** Read and clear the goodbye reason a client reported as it last left.
   *  Returns null if it dropped without a goodbye (unclean disconnect) or the
   *  recorded reason is stale. Lets callers skip the reconnect grace for an
   *  intentional `user_request`/`shutdown` leave. */
  takeGoodbyeReason(clientId: string): GoodbyeReason | null {
    const entry = this.recentGoodbyeByClientId.get(clientId);
    if (!entry) return null;
    this.recentGoodbyeByClientId.delete(clientId);
    return Date.now() - entry.at <= GOODBYE_TTL_MS ? entry.reason : null;
  }

  sendPcmFrameToClient(clientId: string, frame: SendspinPcmFrame): void {
    this.getSession(clientId)?.sendPcmAudioFrame(frame);
  }

  sendStreamStart(clientId: string, format?: Partial<PlayerFormat>): void {
    this.getSession(clientId)?.sendStreamStart(format);
  }

  sendStreamClear(clientId: string, roles?: RoleName[]): void {
    this.getSession(clientId)?.sendStreamClear(roles);
  }

  sendStreamEnd(clientId: string, roles?: RoleName[]): void {
    this.getSession(clientId)?.sendStreamEnd(roles);
  }

  /**
   * Why this client's encrypted session is held idle ("pairing required"), or null
   * when it may play or is not connected. See `SendspinSession.getPairingRequired`.
   */
  getPairingRequired(clientId: string): ReturnType<SendspinSession['getPairingRequired']> {
    return this.getSession(clientId)?.getPairingRequired() ?? null;
  }

  /**
   * Declare or drop `'playback'` on this client's encrypted rc1 connection. Drop it
   * when its group stops so another server may take the client (spec #314); a later
   * stream start raises it again by itself.
   */
  setPlaybackActive(clientId: string, active: boolean): void {
    this.getSession(clientId)?.setPlaybackActive(active);
  }

  /** End only the player and visualizer streams, keeping the artwork up: a pause (spec #346). */
  endPlaybackStreams(clientId: string): void {
    this.getSession(clientId)?.endPlaybackStreams();
  }

  sendGroupUpdate(
    clientId: string,
    playbackState: PlaybackStateType,
    groupId?: string,
    groupName?: string,
  ): void {
    this.getSession(clientId)?.sendGroupUpdate(playbackState, groupId, groupName);
  }

  sendMetadata(clientId: string, payload: Parameters<SendspinSession['sendMetadata']>[0]): void {
    this.getSession(clientId)?.sendMetadata(payload);
  }

  setClientMetadata(clientId: string, payload: Parameters<SendspinSession['sendMetadata']>[0]): void {
    this.sendMetadata(clientId, payload);
  }

  sendServerCommand(
    clientId: string,
    payload: Parameters<SendspinSession['sendServerCommand']>[0] | ServerCommandPayload,
  ): void {
    this.getSession(clientId)?.sendServerCommand(payload as ServerCommandPayload);
  }

  sendArtworkStreamStart(clientId: string, channels: Parameters<SendspinSession['sendArtworkStreamStart']>[0]): void {
    this.getSession(clientId)?.sendArtworkStreamStart(channels);
  }

  sendArtwork(clientId: string, channel: 0 | 1 | 2 | 3, imageData: Buffer | null): void {
    this.getSession(clientId)?.sendArtwork(channel, imageData);
  }

  /**
   * Header bytes in front of each player audio chunk for this client (13 for an
   * rc1 peer, 9 for a legacy one), or null when it is not connected. A count of
   * bytes against the player's `buffer_capacity` must include them.
   */
  getAudioHeaderSize(clientId: string): number | null {
    return this.getSession(clientId)?.getAudioHeaderSize() ?? null;
  }

  /** Bytes this client's player holds against its `buffer_capacity` (rc1 accounting), or null. */
  getPlayerBufferedBytes(clientId: string): number | null {
    return this.getSession(clientId)?.getPlayerBufferedBytes() ?? null;
  }

  /** Microseconds until `bytes` more audio fit in this client's player buffer, or null. */
  timeUntilPlayerCapacityUs(clientId: string, bytes: number): number | null {
    return this.getSession(clientId)?.timeUntilPlayerCapacityUs(bytes) ?? null;
  }

  sendVisualizerStreamStart(clientId: string, config?: Record<string, any>): void {
    this.getSession(clientId)?.sendVisualizerStreamStart(config);
  }

  sendVisualizerFrame(clientId: string, data: Buffer, timestampUs?: number): void {
    this.getSession(clientId)?.sendVisualizerFrame(data, timestampUs);
  }

  // visualizer@v1 (per-type frames).
  /** `device_info` this client reported in its hello, or null. */
  getDeviceInfo(clientId: string): ReturnType<SendspinSession['getDeviceInfo']> | null {
    return this.getSession(clientId)?.getDeviceInfo() ?? null;
  }

  getVisualizerSupport(clientId: string): ReturnType<SendspinSession['getVisualizerSupport']> | null {
    return this.getSession(clientId)?.getVisualizerSupport() ?? null;
  }

  sendVisualizerStreamStartV1(
    clientId: string,
    config: Parameters<SendspinSession['sendVisualizerStreamStartV1']>[0],
  ): void {
    this.getSession(clientId)?.sendVisualizerStreamStartV1(config);
  }

  sendVisualizerLoudness(clientId: string, loudness: number, timestampUs?: number): void {
    this.getSession(clientId)?.sendVisualizerLoudness(loudness, timestampUs);
  }

  sendVisualizerSpectrum(clientId: string, bins: ArrayLike<number>, timestampUs?: number): void {
    this.getSession(clientId)?.sendVisualizerSpectrum(bins, timestampUs);
  }

  sendVisualizerFpeak(clientId: string, freqHz: number, amplitude: number, timestampUs?: number): void {
    this.getSession(clientId)?.sendVisualizerFpeak(freqHz, amplitude, timestampUs);
  }

  sendVisualizerPeak(clientId: string, strength: number, timestampUs?: number): void {
    this.getSession(clientId)?.sendVisualizerPeak(strength, timestampUs);
  }

  sendVisualizerPitch(clientId: string, midiQ88: number, confidence: number, timestampUs?: number): void {
    this.getSession(clientId)?.sendVisualizerPitch(midiQ88, confidence, timestampUs);
  }

  sendVisualizerBeat(clientId: string, downbeat?: boolean, timestampUs?: number): void {
    this.getSession(clientId)?.sendVisualizerBeat(downbeat, timestampUs);
  }

  sendControllerState(clientId: string, payload: Parameters<SendspinSession['sendControllerState']>[0]): void {
    this.getSession(clientId)?.sendControllerState(payload);
  }

  sendColor(clientId: string, payload: Parameters<SendspinSession['sendColor']>[0]): void {
    this.getSession(clientId)?.sendColor(payload);
  }

  setClientControllerState(clientId: string, payload: Parameters<SendspinSession['sendControllerState']>[0]): void {
    this.sendControllerState(clientId, payload);
  }

  setClientPlaybackState(
    clientId: string,
    playbackState: PlaybackStateType,
    groupId?: string,
    groupName?: string,
  ): void {
    this.sendGroupUpdate(clientId, playbackState, groupId, groupName);
  }

  getSessionByClientId(clientId: string): SendspinSession | undefined {
    return this.getSession(clientId);
  }

  getStreamFormat(clientId: string): ReturnType<SendspinSession['getStreamFormat']> | null {
    return this.getSession(clientId)?.getStreamFormat() ?? null;
  }

  getPlayerBufferCapacity(clientId: string): number | null {
    const cap = this.getSession(clientId)?.getPlayerBufferCapacity() ?? 0;
    return cap > 0 ? cap : null;
  }

  setLeadStats(
    clientId: string,
    stats: { leadUs: number; targetLeadUs: number; bufferedBytes?: number },
  ): void {
    if (!clientId) return;
    this.leadStatsByClientId.set(clientId, {
      leadUs: stats.leadUs,
      targetLeadUs: stats.targetLeadUs,
      bufferedBytes: stats.bufferedBytes,
      updatedAt: Date.now(),
    });
  }

  clearLeadStats(clientId: string): void {
    if (!clientId) return;
    this.leadStatsByClientId.delete(clientId);
  }

  getLeadStats(
    clientId: string,
  ): { leadUs: number; targetLeadUs: number; bufferedBytes?: number; updatedAt: number } | null {
    return this.leadStatsByClientId.get(clientId) ?? null;
  }

  getArtworkChannels(
    clientId: string,
  ): ReturnType<SendspinSession['getArtworkChannels']> | null {
    return this.getSession(clientId)?.getArtworkChannels() ?? null;
  }

  getBackpressureStats(clientId: string): ReturnType<SendspinSession['getBackpressureStats']> | null {
    return this.getSession(clientId)?.getBackpressureStats() ?? null;
  }

  private getSession(clientId: string): SendspinSession | undefined {
    let preferred: SendspinSession | undefined;
    let fallback: SendspinSession | undefined;
    for (const session of this.sessionsBySocket.values()) {
      if (session.getClientId() === clientId) {
        if (session.getConnectionReason() === ConnectionReason.PLAYBACK && !preferred) {
          preferred = session;
        } else if (!fallback) {
          fallback = session;
        }
      }
    }
    return preferred ?? fallback;
  }

  private extractConnectionMetadata(
    req?: IncomingMessage | null,
  ): {
    zoneId?: number;
    playerId?: string;
  } {
    if (!req?.url) {
      return {};
    }
    try {
      const url = new URL(req.url, 'http://localhost');
      const zoneStr = url.searchParams.get('zone');
      const zoneId = zoneStr && Number.isFinite(Number(zoneStr)) ? Number(zoneStr) : undefined;
      const playerId = url.searchParams.get('player') ?? undefined;
      return { zoneId, playerId };
    } catch {
      return {};
    }
  }
}
