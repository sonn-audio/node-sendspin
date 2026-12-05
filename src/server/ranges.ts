/**
 * The fixed ranges and length limits rc2 gives the fields a client sends.
 *
 * messaging.md "Out-of-range values" (1.0.0-rc2, #347): a field value in a
 * recognized message outside the range or length limit its definition gives is a
 * protocol error, and the receiver MUST close the connection. Each check returns
 * why a message breaks a limit, or null when it keeps to all of them. Objects of
 * roles that are not active are left unvalidated, as the spec asks.
 *
 * A field with a rule of its own for such a value follows that rule and is not
 * checked here: a `seek` outside 0 to `seek_max_ms` is ignored, not closed on.
 */

import { isSendspinGroupId } from './group-id.js';

const utf8Bytes = (text: string): number => Buffer.byteLength(text, 'utf8');

/** A role-version identifier: at most 64 bytes of ASCII 0x21-0x7E other than `"` and `\` (#372). */
const ROLE_ID_PATTERN = /^[\x21\x23-\x5b\x5d-\x7e]{1,64}$/;

/** A string over `maxBytes` of UTF-8, named for the error; null when it fits or is not a string. */
function textOver(value: unknown, maxBytes: number, field: string): string | null {
  return typeof value === 'string' && utf8Bytes(value) > maxBytes ? `${field} is over ${maxBytes} bytes` : null;
}

/** An integer field outside `min`..`max`, named for the error; null when absent or in range. */
function intOutside(value: unknown, min: number, max: number, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    return `${field} is outside ${min}-${Number.isFinite(max) ? max : '∞'}`;
  }
  return null;
}

/** Channel counts: 1-8 for every codec, 1-2 for Opus (#350). */
function channelsOutside(codec: unknown, channels: unknown, field: string): string | null {
  return intOutside(channels, 1, codec === 'opus' ? 2 : 8, field);
}

/** The limits of a `client/hello` (or the parts of it the server reads). */
export function helloRangeError(hello: Record<string, any>): string | null {
  const name = textOver(hello?.name, 64, 'client/hello name');
  if (name) return name;
  if (hello?.device_info && typeof hello.device_info === 'object') {
    for (const [key, value] of Object.entries(hello.device_info as Record<string, unknown>)) {
      const over = textOver(value, 64, `client/hello device_info.${key}`);
      if (over) return over;
    }
  }
  if (Array.isArray(hello?.supported_roles)) {
    for (const role of hello.supported_roles) {
      if (typeof role === 'string' && !ROLE_ID_PATTERN.test(role)) {
        return 'client/hello names a role identifier that is not 1-64 bytes of printable ASCII';
      }
    }
  }
  const formats = hello?.['player@v1_support']?.supported_formats;
  if (Array.isArray(formats)) {
    for (const format of formats) {
      // An entry with a codec we do not know is ignored whole (#373), limits and all.
      if (!format || !['opus', 'flac', 'pcm'].includes(format.codec)) continue;
      const channels = channelsOutside(format.codec, format.channels, 'player supported_formats channels');
      if (channels) return channels;
    }
  }
  return null;
}

/** The limits of a multichannel group, as a player reports it or a server sends it (#365). */
export function multichannelGroupRangeError(group: unknown, field: string): string | null {
  if (group === undefined || group === null) return null;
  if (typeof group !== 'object') return `${field} is not an object`;
  const g = group as Record<string, unknown>;
  if (!isSendspinGroupId(g.id)) return `${field}.id is not 43 base64url characters`;
  const name = textOver(g.name, 64, `${field}.name`);
  if (name) return name;
  if (!Array.isArray(g.speakers) || g.speakers.length < 1 || g.speakers.length > 8) {
    return `${field}.speakers does not have 1-8 entries`;
  }
  for (const speaker of g.speakers) {
    const channel = (speaker as { channel?: unknown } | null)?.channel;
    if (typeof channel !== 'string') return `${field}.speakers has an entry without a channel`;
    const over = textOver(channel, 32, `${field}.speakers channel`);
    if (over) return over;
  }
  return null;
}

/** The limits of a `client/state`, for the role objects of active roles. */
export function stateRangeError(state: Record<string, any>, active: (family: string) => boolean): string | null {
  const client = state?.client;
  if (client && typeof client === 'object') {
    const name = textOver(client.name, 64, 'client/state client.name');
    if (name) return name;
  }
  const player = state?.player;
  if (player && typeof player === 'object' && active('player')) {
    const error =
      intOutside(player.volume, 0, 100, 'client/state player.volume')
      ?? intOutside(player.output_delay_ms, 0, 5000, 'client/state player.output_delay_ms')
      ?? intOutside(player.min_buffer_ms, 0, 5000, 'client/state player.min_buffer_ms')
      ?? intOutside(player.required_lead_time_ms, 0, Infinity, 'client/state player.required_lead_time_ms')
      ?? multichannelGroupRangeError(player.multichannel_group, 'client/state player.multichannel_group');
    if (error) return error;
  }
  const source = state?.source;
  if (source && typeof source === 'object' && active('source')) {
    const name = textOver(source.name, 64, 'client/state source.name');
    if (name) return name;
  }
  const visualizer = state?.visualizer;
  const spectrum = visualizer?.spectrum;
  if (spectrum && typeof spectrum === 'object' && active('visualizer')) {
    const error =
      intOutside(spectrum.n_disp_bins, 1, Infinity, 'client/state visualizer.spectrum.n_disp_bins')
      ?? intOutside(spectrum.f_min, 0, Infinity, 'client/state visualizer.spectrum.f_min');
    if (error) return error;
    // roles/visualizer/v1.md (#343): an `f_min` at or above `f_max` is a protocol error too.
    if (typeof spectrum.f_min === 'number' && typeof spectrum.f_max === 'number' && spectrum.f_min >= spectrum.f_max) {
      return 'client/state visualizer.spectrum has f_min at or above f_max';
    }
  }
  return null;
}

/** The limits of a `client/command`, for the role objects of active roles. */
export function commandRangeError(command: Record<string, any>, active: (family: string) => boolean): string | null {
  const controller = command?.controller;
  if (controller && typeof controller === 'object' && active('controller')) {
    return intOutside(controller.volume, 0, 100, 'client/command controller.volume');
  }
  return null;
}

/** The limits of the format a source announces in `client-stream/start`. */
export function sourceFormatRangeError(source: Record<string, any>): string | null {
  return channelsOutside(source?.codec, source?.channels, 'client-stream/start source.channels');
}
