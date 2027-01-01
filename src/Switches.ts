/**
 * On/off values as the platform reads them, for the SDK's simulations of it
 * (the DataMap runner and the call simulator).
 * @internal
 */

import { _pyStrip } from './PyCompat.js';

const TRUE_WORDS = new Set(['yes', 'on', 'true', 't', 'enabled', 'active', 'allow']);

/** @internal C's `atoi()`: the leading integer, or 0. */
export function _atoi(text: string): number {
  const match = /^[ \t\n\v\f\r]*([+-]?[0-9]+)/.exec(text);
  return match ? Number.parseInt(match[1]!, 10) : 0;
}

/**
 * @internal Whether the platform reads the text as on: `yes`, `on`, `true`,
 * `t`, `enabled`, `active` or `allow` in any case, or a number other than 0
 * (`"1"`, `"1.5"`, but not `"0.5"`, which reads as 0).
 */
export function _switchTrue(text: string): boolean {
  if (TRUE_WORDS.has(text.toLowerCase())) return true;
  return /^[+-]?[0-9]+(\.[0-9]+)?$/.test(_pyStrip(text)) && _atoi(text) !== 0;
}

/** @internal JSON true, or a string {@link _switchTrue} reads as on: how the platform reads a switch. */
export function _isTrue(value: unknown): boolean {
  return value === true || (typeof value === 'string' && _switchTrue(value));
}
