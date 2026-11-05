import { BinaryMessageType } from './types.js';

export interface BinaryHeader {
  messageType: number;
  timestampUs: number;
}

export const BINARY_HEADER_FORMAT = '>Bq';
export const BINARY_HEADER_SIZE = 9;

export function unpackBinaryHeader(data: Buffer | Uint8Array): BinaryHeader {
  if (data.byteLength < BINARY_HEADER_SIZE) {
    throw new Error(`Expected at least ${BINARY_HEADER_SIZE} bytes, got ${data.byteLength}`);
  }
  const buffer = Buffer.from(data);
  const messageType = buffer.readUInt8(0);
  const timestampUs = Number(buffer.readBigInt64BE(1));
  return { messageType, timestampUs };
}

export function packBinaryHeader(header: BinaryHeader): Buffer {
  const buffer = Buffer.alloc(BINARY_HEADER_SIZE);
  buffer.writeUInt8(header.messageType, 0);
  buffer.writeBigInt64BE(BigInt(header.timestampUs), 1);
  return buffer;
}

export function packBinaryHeaderRaw(messageType: BinaryMessageType | number, timestampUs: number): Buffer {
  return packBinaryHeader({ messageType: Number(messageType), timestampUs });
}

/*
 * Player audio chunks (spec 1.0.0-rc1, #167): `[0x04][timestamp int64][send_ahead uint32][payload]`.
 *
 * `send_ahead` is how far ahead of `timestamp` the chunk left the server, so it has
 * to be written at transmit — after any queueing, immediately before encryption —
 * not when the chunk is built. Pre-rc1 peers still read the 9-byte header
 * (`BINARY_HEADER_SIZE`), and must keep getting exactly that.
 */

/** Header of an rc1 player audio chunk: type, timestamp and send_ahead. */
export const PLAYER_AUDIO_HEADER_SIZE = 13;
/** Header of a pre-rc1 player audio chunk: type and timestamp only. */
export const LEGACY_PLAYER_AUDIO_HEADER_SIZE = BINARY_HEADER_SIZE;
/** Byte offset of `send_ahead` within an rc1 audio chunk. */
export const PLAYER_AUDIO_SEND_AHEAD_OFFSET = 9;
const UINT32_MAX = 0xffffffff;

export interface PlayerAudioHeader extends BinaryHeader {
  sendAheadUs: number;
}

/** `max(0, min(timestamp - now, 0xFFFFFFFF))`, in µs. */
export function computeSendAhead(timestampUs: number, nowUs: number): number {
  return Math.max(0, Math.min(Math.floor(timestampUs - nowUs), UINT32_MAX));
}

/** Pack a 13-byte rc1 audio chunk header. Pass `sendAheadUs = 0` and stamp it later with {@link stampSendAhead}. */
export function packPlayerAudioHeader(timestampUs: number, sendAheadUs = 0): Buffer {
  const buffer = Buffer.alloc(PLAYER_AUDIO_HEADER_SIZE);
  buffer.writeUInt8(BinaryMessageType.AUDIO_CHUNK, 0);
  buffer.writeBigInt64BE(BigInt(Math.round(timestampUs)), 1);
  buffer.writeUInt32BE(Math.max(0, Math.min(Math.floor(sendAheadUs), UINT32_MAX)), PLAYER_AUDIO_SEND_AHEAD_OFFSET);
  return buffer;
}

export function unpackPlayerAudioHeader(data: Buffer | Uint8Array): PlayerAudioHeader {
  if (data.byteLength < PLAYER_AUDIO_HEADER_SIZE) {
    throw new Error(`Expected at least ${PLAYER_AUDIO_HEADER_SIZE} bytes, got ${data.byteLength}`);
  }
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return {
    messageType: buffer.readUInt8(0),
    timestampUs: Number(buffer.readBigInt64BE(1)),
    sendAheadUs: buffer.readUInt32BE(PLAYER_AUDIO_SEND_AHEAD_OFFSET),
  };
}

/** Write `send_ahead` into an rc1 audio chunk in place, from its own timestamp and `nowUs`. */
export function stampSendAhead(chunk: Buffer, nowUs: number): void {
  const timestampUs = Number(chunk.readBigInt64BE(1));
  chunk.writeUInt32BE(computeSendAhead(timestampUs, nowUs), PLAYER_AUDIO_SEND_AHEAD_OFFSET);
}
