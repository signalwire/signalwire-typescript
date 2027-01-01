/**
 * Deprecation warnings for the SDK's deprecated classes and options.
 * @internal
 */

const warned = new Set<string>();

/**
 * Warn, once per process, that a deprecated class or option was used: Node's
 * `DeprecationWarning`, with the replacement named in `message`.
 * @param name - What is deprecated: a class name, or a method and option.
 * @param message - What to use instead, and why.
 * @param code - The warning's code; by default `SIGNALWIRE_<NAME>_DEPRECATED`.
 * @internal
 */
export function _warnDeprecated(name: string, message: string, code?: string): void {
  if (warned.has(name)) return;
  warned.add(name);
  process.emitWarning(`${name} is deprecated: ${message}`, {
    type: 'DeprecationWarning',
    code: code ?? `SIGNALWIRE_${name.toUpperCase()}_DEPRECATED`,
  });
}

/** @internal For tests: forget which warnings were given. */
export function _resetDeprecationWarnings(): void {
  warned.clear();
}
