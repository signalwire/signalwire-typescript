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

/** A JSON object: not null and not an array. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const ENV_VAR_PATTERN = /\$\{([^}|]+)(?:\|([^}]*))?\}/g;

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
   * substituted into the values {@link get}, {@link getSection} and
   * {@link mergeWithEnv} return, as the Python SDK does, so a value can hold
   * any character. A placeholder outside a JSON string (`"port": ${PORT}`)
   * isn't JSON; it is still read, by substituting into the file's text
   * first, with a `DeprecationWarning`.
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
      // substitution into the text; it still does, for now
      const interpolated = this.interpolateEnvVars(raw);
      if (interpolated === raw) throw err;
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(interpolated) as Record<string, unknown>;
      } catch {
        throw err;
      }
      warnDeprecated(
        'ConfigLoader: a ${VAR} placeholder outside a JSON string',
        'put it in quotes ("port": "${PORT}"); get() types the result, as the Python SDK does.',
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
   * `'server.port'`), with `${VAR|default}` substituted and the result typed,
   * as {@link substituteVars} does and the Python SDK's `get()` does. Each
   * name is one of an object's own keys.
   * @param path - Dot-separated key path into the config object.
   * @param defaultValue - Value returned when the path does not exist.
   * @returns The resolved value, or defaultValue if not found.
   */
  get<T = unknown>(path: string, defaultValue?: T): T {
    const parts = path.split('.');
    if (parts.some((p) => ConfigLoader.DANGEROUS_KEYS.has(p))) {
      return defaultValue as T;
    }
    let current: unknown = this.data;

    for (const part of parts) {
      if (!isObject(current) || !Object.hasOwn(current, part)) return defaultValue as T;
      current = current[part];
    }

    return (current !== undefined ? this.substituteVars(current) : defaultValue) as T;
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
    const parts = path.split('.');
    let current: unknown = this.data;

    for (const part of parts) {
      if (!isObject(current) || !Object.hasOwn(current, part)) return false;
      current = current[part];
    }
    return true;
  }

  /**
   * Return a shallow copy of the entire configuration object. Canonical name,
   * matching Python's `ConfigLoader.get_config()`.
   * @returns A copy of the top-level config data.
   */
  getConfig(): Record<string, unknown> {
    return { ...this.data };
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
    const value = this.get<Record<string, unknown>>(section);
    if (value === undefined || value === null || typeof value !== 'object') {
      return {};
    }
    return this.substituteVars(value) as Record<string, unknown>;
  }

  /**
   * Recursively substitute `${VAR|default}` environment variables in any value.
   *
   * Walks strings, objects, and arrays. Coerces result strings to boolean
   * (`"true"` / `"false"`) or number when appropriate.
   *
   * @param value - The value to process (string, object, array, or primitive).
   * @param maxDepth - Maximum recursion depth to prevent infinite loops (default: 10).
   * @returns The value with all environment variables substituted.
   */
  substituteVars(value: unknown, maxDepth = 10): unknown {
    if (maxDepth <= 0) {
      throw new Error('Maximum variable substitution depth exceeded');
    }

    if (typeof value === 'string') {
      const result = value.replace(
        ENV_VAR_PATTERN,
        (_match, varName: string, defaultValue?: string) => {
          const envVal = process.env[varName.trim()];
          if (envVal !== undefined) return envVal;
          if (defaultValue !== undefined) return defaultValue;
          return '';
        },
      );

      return _configScalar(result);
    }

    if (Array.isArray(value)) {
      return value.map((item) => this.substituteVars(item, maxDepth - 1));
    }

    if (value !== null && typeof value === 'object') {
      // fromEntries defines each key as data, so a "__proto__" key stays a key
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([k, v]) => [
          k,
          this.substituteVars(v, maxDepth - 1),
        ]),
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
    return input.replace(ENV_VAR_PATTERN, (_match, varName: string, defaultValue?: string) => {
      const envVal = process.env[varName.trim()];
      if (envVal !== undefined) return envVal;
      if (defaultValue !== undefined) return defaultValue;
      return '';
    });
  }
}

/**
 * @internal A config string typed as the reference's `substitute_vars` types
 * a result: `"true"` / `"false"` in any case to a boolean, ASCII digits to an
 * integer, and ASCII digits with one `.` (`".5"` and `"5."` included) to a
 * float. Anything else stays a string.
 * @param text - The string, after substitution.
 * @returns The typed value.
 */
export function _configScalar(text: string): string | number | boolean {
  const lower = text.toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  if (/^[0-9]+$/.test(text)) return parseInt(text, 10);
  if (/^[0-9]*\.[0-9]*$/.test(text) && /[0-9]/.test(text)) return parseFloat(text);
  return text;
}
