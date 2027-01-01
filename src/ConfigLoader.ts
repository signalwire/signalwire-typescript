/**
 * ConfigLoader - JSON config file loader with env var interpolation.
 *
 * Supports ${VAR|default} syntax for env var substitution and
 * dot-notation access for nested values.
 */

import { readFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { _warnDeprecated as warnDeprecated } from './Deprecation.js';

/** An object literal's kind of object: what JSON gives, not a Date or a Map. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

const ENV_VAR_PATTERN = /\$\{([^}|]+)(?:\|([^}]*))?\}/g;
const ENV_VAR_AT = /\$\{([^}|]+)(?:\|([^}]*))?\}/y;

/** A placeholder's value: the variable, else its default, else an empty string. */
function envValue(varName: string, defaultValue?: string): string {
  return process.env[varName.trim()] ?? defaultValue ?? '';
}

/** Substitute the placeholders in JSON text that aren't inside a string. */
function substituteOutsideStrings(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length;) {
    const ch = text[i]!;
    if (inString) {
      if (ch === '\\') {
        out += text.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      out += ch;
      i++;
      continue;
    }
    if (ch === '"') inString = true;
    if (ch === '$') {
      ENV_VAR_AT.lastIndex = i;
      const match = ENV_VAR_AT.exec(text);
      if (match) {
        out += envValue(match[1]!, match[2]);
        i = ENV_VAR_AT.lastIndex;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/** A path's raw value, or NOT_FOUND. Each name is one of an object's or array's own keys. */
const NOT_FOUND: unique symbol = Symbol('not found');

/** JSON configuration file loader with environment variable interpolation and dot-notation access. */
export class ConfigLoader {
  private static readonly DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  private data: Record<string, unknown> = {};
  private filePath: string | null = null;

  /** The ordered list of config file paths that were searched or provided. */
  private _configPaths: string[] = [];

  /**
   * Create a new ConfigLoader, optionally loading a JSON file immediately.
   *
   * Accepts a single file path or an array of paths. When given an array,
   * the loader iterates in order and loads the first file that exists
   * (mirroring Python's ordered-search behaviour).
   *
   * @param filePaths - Path(s) to a JSON config file to load on construction.
   */
  constructor(filePaths?: string | string[]) {
    if (filePaths) {
      if (Array.isArray(filePaths)) {
        this._configPaths = filePaths;
        for (const fp of filePaths) {
          const absPath = resolve(fp);
          if (existsSync(absPath)) {
            this.load(absPath);
            return;
          }
        }
        // No file found in array — store paths but don't throw
      } else {
        this._configPaths = [filePaths];
        this.load(filePaths);
      }
    }
  }

  /**
   * Get the ordered list of config file paths that were passed/searched.
   * @returns The array of config paths.
   */
  get configPaths(): string[] {
    return [...this._configPaths];
  }

  /**
   * Load configuration from a JSON file, as written. `${VAR|default}` is
   * substituted into the values {@link get}, {@link getSection} and the other
   * readers return, after the JSON is parsed, as the Python SDK does, so a
   * value can hold any character. A placeholder outside a JSON string
   * (`"port": ${PORT}`) isn't JSON; it is still read, by substituting it into
   * the file's text first, with a `DeprecationWarning`.
   * @param filePath - Path to the JSON config file.
   * @returns This instance for chaining.
   * @throws Error when the file doesn't exist, and SyntaxError when it isn't
   *   JSON.
   */
  load(filePath: string): this {
    const absPath = resolve(filePath);
    if (!existsSync(absPath)) {
      throw new Error(`Config file not found: ${absPath}`);
    }
    const raw = readFileSync(absPath, 'utf-8');
    this.data = this.parseConfigText(raw);
    this.filePath = absPath;
    return this;
  }

  private parseConfigText(raw: string): Record<string, unknown> {
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch (err) {
      // A placeholder outside a JSON string parsed only after the earlier
      // substitution into the text; it still does, for now. Those inside
      // strings are left for the readers, so nothing is substituted twice.
      const interpolated = substituteOutsideStrings(raw);
      if (interpolated === raw) throw err;
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(interpolated) as Record<string, unknown>;
      } catch {
        throw err;
      }
      warnDeprecated(
        'ConfigLoader: a ${VAR} placeholder outside a JSON string',
        'put it in quotes ("port": "${PORT}"); getSection() types the result, as the Python SDK does.',
        'SIGNALWIRE_CONFIG_UNQUOTED_PLACEHOLDER_DEPRECATED',
      );
      return data;
    }
  }

  /**
   * Search for a config file in standard locations.
   *
   * Default search paths: CWD, `./config`, `$HOME/.signalwire`,
   * `.swml/`, `$HOME/.swml/`, `/etc/swml/`.
   *
   * @param filename - The config file name to search for.
   * @param additionalPaths - Extra directories to search before the defaults.
   * @param serviceName - Optional service name; prepends service-specific filenames to the search.
   * @returns A loaded ConfigLoader if found, or null if the file does not exist in any search path.
   */
  static search(
    filename: string,
    additionalPaths?: string[],
    serviceName?: string,
  ): ConfigLoader | null {
    const searchPaths = ConfigLoader._buildSearchPaths(filename, additionalPaths, serviceName);

    for (const fp of searchPaths) {
      if (existsSync(fp)) {
        return new ConfigLoader(fp);
      }
    }
    return null;
  }

  /**
   * Find a config file path without loading it.
   *
   * Searches service-specific filenames, additional paths, and default paths.
   * Returns the first found path string or null.
   *
   * @param serviceName - Optional service name for service-specific config filenames.
   * @param additionalPaths - Additional file paths to check.
   * @returns Path to the first config file found, or null.
   */
  static findConfigFile(serviceName?: string, additionalPaths?: string[]): string | null {
    const paths: string[] = [];

    // Service-specific config
    if (serviceName) {
      paths.push(`${serviceName}_config.json`, join('.swml', `${serviceName}_config.json`));
    }

    // Additional paths
    if (additionalPaths) {
      paths.push(...additionalPaths);
    }

    // Default paths
    paths.push(
      'config.json',
      'agent_config.json',
      join('.swml', 'config.json'),
      join(homedir(), '.swml', 'config.json'),
      join('/etc', 'swml', 'config.json'),
    );

    for (const p of paths) {
      const abs = resolve(p);
      if (existsSync(abs)) {
        return abs;
      }
    }

    return null;
  }

  /**
   * Build the list of file paths to search.
   */
  private static _buildSearchPaths(
    filename: string,
    additionalPaths?: string[],
    serviceName?: string,
  ): string[] {
    const paths: string[] = [];

    // Service-specific variants
    if (serviceName) {
      paths.push(join(process.cwd(), `${serviceName}_${filename}`));
      paths.push(join(process.cwd(), '.swml', `${serviceName}_${filename}`));
    }

    // Additional caller-provided directories
    if (additionalPaths) {
      for (const dir of additionalPaths) {
        paths.push(join(dir, filename));
      }
    }

    // Default search directories
    paths.push(
      join(process.cwd(), filename),
      join(process.cwd(), 'config', filename),
      join(homedir(), '.signalwire', filename),
      join(process.cwd(), '.swml', filename),
      join(homedir(), '.swml', filename),
      join('/etc', 'swml', filename),
    );

    return paths;
  }

  /**
   * Retrieve a configuration value using a dot-notation path (e.g.
   * `'server.port'`, or `'list.0'` into an array), with `${VAR|default}`
   * substituted into its strings. The result isn't typed: `"${PORT|3000}"`
   * reads as the string `"3000"`. ({@link getSection} types it, as the Python
   * SDK's `get()` does.) Each name is one of an object's own keys.
   * @param path - Dot-separated key path into the config object.
   * @param defaultValue - Value returned when the path does not exist.
   * @returns The resolved value, or defaultValue if not found.
   */
  get<T = unknown>(path: string, defaultValue?: T): T {
    const value = this.lookup(path);
    return (
      value === NOT_FOUND || value === undefined ? defaultValue : this.substituteText(value)
    ) as T;
  }

  private lookup(path: string): unknown {
    const parts = path.split('.');
    if (parts.some((p) => ConfigLoader.DANGEROUS_KEYS.has(p))) return NOT_FOUND;
    let current: unknown = this.data;
    for (const part of parts) {
      if (typeof current !== 'object' || current === null || !Object.hasOwn(current, part)) {
        return NOT_FOUND;
      }
      current = (current as Record<string, unknown>)[part];
    }
    return current;
  }

  /**
   * `${VAR|default}` substituted into a value's strings, without typing the
   * results: JSON objects and arrays are walked to any depth, anything else
   * is left as it is. An object found inside itself is returned as it is.
   */
  private substituteText(value: unknown, walking: Set<object> = new Set()): unknown {
    if (typeof value === 'string') return this.interpolateEnvVars(value);
    if (!Array.isArray(value) && !isPlainObject(value)) return value;
    if (walking.has(value)) return value;
    walking.add(value);
    try {
      if (Array.isArray(value)) return value.map((item) => this.substituteText(item, walking));
      // fromEntries defines each key as data, so a "__proto__" key stays a key
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, this.substituteText(v, walking)]),
      );
    } finally {
      walking.delete(value);
    }
  }

  /**
   * Set a configuration value at the given dot-notation path, creating intermediate objects as needed.
   * @param path - Dot-separated key path into the config object.
   * @param value - The value to store.
   * @returns This instance for chaining.
   */
  set(path: string, value: unknown): this {
    const parts = path.split('.');
    if (parts.some((p) => ConfigLoader.DANGEROUS_KEYS.has(p))) {
      return this;
    }
    let current: Record<string, unknown> = this.data;

    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i]!; // i < length-1, in-bounds
      if (!(part in current) || typeof current[part] !== 'object' || current[part] === null) {
        current[part] = {};
      }
      current = current[part] as Record<string, unknown>;
    }

    current[parts[parts.length - 1]!] = value; // parts is non-empty (split always yields >=1)
    return this;
  }

  /**
   * Check whether a dot-notation path exists in the loaded configuration.
   * @param path - Dot-separated key path to check.
   * @returns True if the path resolves to a defined value.
   */
  has(path: string): boolean {
    return this.lookup(path) !== NOT_FOUND;
  }

  /**
   * Return a copy of the entire configuration object, with `${VAR|default}`
   * substituted into its strings as {@link get} substitutes them. Canonical
   * name, matching Python's `ConfigLoader.get_config()`, which returns the
   * file as written.
   * @returns A copy of the config data.
   */
  getConfig(): Record<string, unknown> {
    return this.substituteText(this.data) as Record<string, unknown>;
  }

  /**
   * Return the absolute path of the loaded config file, if any. Canonical name,
   * matching Python's `ConfigLoader.get_config_file()`.
   * @returns The file path, or null if config was loaded from an object.
   */
  getConfigFile(): string | null {
    return this.filePath;
  }

  /**
   * Check if a configuration was loaded.
   *
   * **Deliberate deviation from Python `has_config()`:** Python returns `True`
   * only when a file was loaded (`self._config is not None`). This TypeScript
   * implementation also returns `true` when data was loaded via
   * {@link loadFromObject}, because `loadFromObject` is an extra TS-only method
   * with no Python equivalent. Treating object-loaded data as "configured" is
   * the correct semantic for the TS API surface.
   *
   * If you need file-load-only detection, check `this.getConfigFile() !== null`.
   *
   * @returns True if configuration data exists (from file or object).
   */
  hasConfig(): boolean {
    return this.filePath !== null || Object.keys(this.data).length > 0;
  }

  /**
   * Get an entire configuration section with all environment variables substituted.
   * @param section - The top-level section name (e.g. 'security', 'server').
   * @returns The configuration section as an object, or an empty object if not found.
   */
  getSection(section: string): Record<string, unknown> {
    const value = this.lookup(section);
    if (typeof value !== 'object' || value === null) return {};
    return this.substituteVars(value) as Record<string, unknown>;
  }

  /**
   * Recursively substitute `${VAR|default}` environment variables in any value.
   *
   * Walks strings, JSON objects and arrays; anything else is left as it is.
   * Types each resulting string as the Python SDK does: `"true"` / `"false"`
   * in any case become booleans, and ASCII digits with at most one `.` become
   * numbers, except digits past `Number.MAX_SAFE_INTEGER`, which stay text.
   *
   * @param value - The value to process (string, object, array, or primitive).
   * @param maxDepth - Maximum recursion depth to prevent infinite loops (default: 10).
   * @returns The value with all environment variables substituted.
   */
  substituteVars(value: unknown, maxDepth = 10): unknown {
    if (maxDepth <= 0) {
      throw new Error('Maximum variable substitution depth exceeded');
    }

    if (typeof value === 'string') return _configScalar(this.interpolateEnvVars(value));

    if (Array.isArray(value)) {
      return value.map((item) => this.substituteVars(item, maxDepth - 1));
    }

    if (isPlainObject(value)) {
      // fromEntries defines each key as data, so a "__proto__" key stays a key
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, this.substituteVars(v, maxDepth - 1)]),
      );
    }

    return value;
  }

  /**
   * Merge configuration with environment variables that match a prefix.
   *
   * Config file values take precedence over environment variables. Matching
   * env var keys are stripped of the prefix, lowercased, split on `_`, and
   * written into a nested object (e.g. `SWML_FOO_BAR` → `{ foo: { bar: v } }`).
   * Mirrors Python's `merge_with_env` in
   * `signalwire/signalwire/core/config_loader.py`.
   *
   * @param envPrefix - Prefix for environment variables to consider (default: `'SWML_'`).
   * @returns Merged configuration dictionary.
   */
  mergeWithEnv(envPrefix = 'SWML_'): Record<string, unknown> {
    // Start with substituted config
    const result = (
      Object.keys(this.data).length > 0 ? this.substituteVars(this.data) : {}
    ) as Record<string, unknown>;

    // Add env vars not already present in config
    for (const [key, value] of Object.entries(process.env)) {
      if (key.startsWith(envPrefix) && value !== undefined) {
        const configKey = key.slice(envPrefix.length).toLowerCase();
        if (!this._hasNestedKey(result, configKey)) {
          this._setNestedKey(result, configKey, value);
        }
      }
    }

    return result;
  }

  /**
   * Check if a nested key (underscore-separated path) exists in a dict.
   * Used by {@link mergeWithEnv} to mirror Python's `_has_nested_key`.
   */
  private _hasNestedKey(data: Record<string, unknown>, keyPath: string): boolean {
    const keys = keyPath.split('_');
    let current: unknown = data;
    for (const key of keys) {
      if (current === null || current === undefined || typeof current !== 'object') {
        return false;
      }
      if (!(key in (current as Record<string, unknown>))) {
        return false;
      }
      current = (current as Record<string, unknown>)[key];
    }
    return true;
  }

  /**
   * Set a value in a dict using an underscore-separated path, creating
   * intermediate objects as needed.
   * Used by {@link mergeWithEnv} to mirror Python's `_set_nested_key`.
   */
  private _setNestedKey(data: Record<string, unknown>, keyPath: string, value: unknown): void {
    const keys = keyPath.split('_');
    let current: Record<string, unknown> = data;
    for (let i = 0; i < keys.length - 1; i++) {
      const key = keys[i]!; // i < length-1, in-bounds
      if (!(key in current) || typeof current[key] !== 'object' || current[key] === null) {
        current[key] = {};
      }
      current = current[key] as Record<string, unknown>;
    }
    current[keys[keys.length - 1]!] = value; // keys is non-empty (split always yields >=1)
  }

  /**
   * Load configuration from a plain object instead of a file, useful for testing or programmatic setup.
   * @param obj - The configuration object to use.
   * @returns This instance for chaining.
   */
  loadFromObject(obj: Record<string, unknown>): this {
    this.data = { ...obj };
    this.filePath = null;
    return this;
  }

  /**
   * Interpolate ${VAR|default} patterns in a raw string.
   * @param input - The string containing env var references.
   * @returns The string with all env var references resolved.
   */
  interpolateEnvVars(input: string): string {
    return input.replace(ENV_VAR_PATTERN, (_match, varName: string, defaultValue?: string) =>
      envValue(varName, defaultValue),
    );
  }
}

/**
 * @internal A config string typed as the reference's `substitute_vars` types
 * a result: `"true"` / `"false"` in any case to a boolean, ASCII digits to an
 * integer, and ASCII digits with one `.` (`".5"` and `"5."` included) to a
 * float. Anything else stays a string, as do digits past
 * `Number.MAX_SAFE_INTEGER`, which a number can't hold exactly.
 * @param text - The string, after substitution.
 * @returns The typed value.
 */
export function _configScalar(text: string): string | number | boolean {
  const lower = text.toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  // Digits past what a number holds exactly stay text, rather than rounded
  if (/^[0-9]+$/.test(text)) {
    const n = parseInt(text, 10);
    return Number.isSafeInteger(n) ? n : text;
  }
  if (/^[0-9]*\.[0-9]*$/.test(text) && /[0-9]/.test(text)) return parseFloat(text);
  return text;
}
