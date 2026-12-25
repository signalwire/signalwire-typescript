/**
 * A call's status callback (`set_status_callback`): the URL a call's states
 * are sent to, checked as the platform checks it.
 * @internal
 */

import { _pyRepr as pyRepr } from './PyCompat.js';

/** @internal The call states a status callback can send, in any case. */
export const STATUS_EVENTS = ['created', 'ringing', 'answered', 'ending', 'ended'] as const;

/** @internal The longest `status_url` the platform takes, in bytes. */
export const MAX_STATUS_URL_BYTES = 8192;

// A SWML variable anywhere in a value, ${...} or %{...}: the value is only
// checked once it's expanded
const VARIABLE = /[%$]\{[\s\S]*\}/;

/**
 * @internal The params of `set_status_callback`, checked.
 * @param statusUrl - An http or https URL of printable ASCII, at most 8192
 *   bytes; a space or other character goes percent-encoded.
 * @param statusEvents - The states to send, from created, ringing, answered,
 *   ending and ended, in any case. Omitted sends ended only, and an empty list
 *   none, turning off a callback set earlier.
 * @param opts - `allowVariables`: whether the URL or a state may hold a SWML
 *   variable (`${...}` or `%{...}`), as in a SWML document; it's checked once
 *   expanded, and a state's must expand to one state.
 * @throws {Error} For a URL or a state the platform would refuse.
 */
export function _statusCallbackParams(
  statusUrl: string,
  statusEvents?: readonly string[] | null,
  opts: { allowVariables?: boolean } = {},
): { status_url: string; status_events?: string[] } {
  const allowVariables = opts.allowVariables ?? false;
  if (typeof statusUrl !== 'string' || !statusUrl) throw new Error('status_url must be a URL');
  if (!(allowVariables && VARIABLE.test(statusUrl))) {
    if (!/^https?:\/\//i.test(statusUrl)) {
      throw new Error(`status_url must be http or https, got ${pyRepr(statusUrl)}`);
    }
    if ([...statusUrl].some((ch) => ch < '!' || ch > '~')) {
      throw new Error(
        'status_url must be printable ASCII, with a space or other character ' +
          `percent-encoded, got ${pyRepr(statusUrl)}`,
      );
    }
    if (Buffer.byteLength(statusUrl, 'utf8') > MAX_STATUS_URL_BYTES) {
      throw new Error(`status_url is longer than ${MAX_STATUS_URL_BYTES} bytes`);
    }
  }
  const params: { status_url: string; status_events?: string[] } = { status_url: statusUrl };
  if (statusEvents === undefined || statusEvents === null) return params;
  if (!Array.isArray(statusEvents)) throw new Error('status_events must be a list of states');
  for (const event of statusEvents as unknown[]) {
    if (allowVariables && typeof event === 'string' && VARIABLE.test(event)) continue;
    if (
      typeof event !== 'string' ||
      !(STATUS_EVENTS as readonly string[]).includes(event.toLowerCase())
    ) {
      throw new Error(`status_events takes ${STATUS_EVENTS.join(', ')}, got ${pyRepr(event)}`);
    }
  }
  params.status_events = [...(statusEvents as string[])];
  return params;
}
