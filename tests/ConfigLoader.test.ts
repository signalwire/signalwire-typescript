import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ConfigLoader, _coerceConfigValues } from '../src/ConfigLoader.js';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const TEST_DIR = join(process.cwd(), '__config_test_tmp__');

describe('ConfigLoader', () => {
  beforeAll(() => {
    mkdirSync(TEST_DIR, { recursive: true });
    writeFileSync(
      join(TEST_DIR, 'test.json'),
      JSON.stringify({
        server: { host: '0.0.0.0', port: 3000 },
        name: 'test-agent',
        nested: { deep: { value: 42 } },
      }),
    );
    writeFileSync(
      join(TEST_DIR, 'env-test.json'),
      JSON.stringify({
        host: '${TEST_CONFIG_HOST|localhost}',
        port: '${TEST_CONFIG_PORT|8080}',
        secret: '${TEST_CONFIG_SECRET}',
      }),
    );
  });

  afterAll(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('loads a JSON config file', () => {
    const config = new ConfigLoader(join(TEST_DIR, 'test.json'));
    expect(config.get('name')).toBe('test-agent');
  });

  it('dot-notation access for nested values', () => {
    const config = new ConfigLoader(join(TEST_DIR, 'test.json'));
    expect(config.get('server.host')).toBe('0.0.0.0');
    expect(config.get('server.port')).toBe(3000);
    expect(config.get('nested.deep.value')).toBe(42);
  });

  it('returns default value for missing path', () => {
    const config = new ConfigLoader(join(TEST_DIR, 'test.json'));
    expect(config.get('missing', 'fallback')).toBe('fallback');
    expect(config.get('server.missing', 99)).toBe(99);
  });

  it('has() checks path existence', () => {
    const config = new ConfigLoader(join(TEST_DIR, 'test.json'));
    expect(config.has('name')).toBe(true);
    expect(config.has('server.host')).toBe(true);
    expect(config.has('nope')).toBe(false);
    expect(config.has('server.nope')).toBe(false);
  });

  it('set() sets values with dot-notation', () => {
    const config = new ConfigLoader();
    config.loadFromObject({});
    config.set('server.port', 5000);
    config.set('name', 'new-agent');
    expect(config.get('server.port')).toBe(5000);
    expect(config.get('name')).toBe('new-agent');
  });

  it('getAll() returns all config data', () => {
    const config = new ConfigLoader(join(TEST_DIR, 'test.json'));
    const all = config.getConfig();
    expect(all.name).toBe('test-agent');
    expect(all.server).toBeDefined();
  });

  it('interpolates env vars with defaults', () => {
    const config = new ConfigLoader(join(TEST_DIR, 'env-test.json'));
    expect(config.get('host')).toBe('localhost');
    expect(config.get('port')).toBe('8080');
    // secret has no default and no env var, so empty string
    expect(config.get('secret')).toBe('');
  });

  it('interpolates env vars from environment', () => {
    process.env['TEST_CONFIG_HOST'] = 'myhost.com';
    try {
      const config = new ConfigLoader(join(TEST_DIR, 'env-test.json'));
      expect(config.get('host')).toBe('myhost.com');
    } finally {
      delete process.env['TEST_CONFIG_HOST'];
    }
  });

  it('throws for missing file', () => {
    expect(() => new ConfigLoader('/nonexistent/path.json')).toThrow('Config file not found');
  });

  it('loadFromObject works', () => {
    const config = new ConfigLoader();
    config.loadFromObject({ key: 'value', nested: { a: 1 } });
    expect(config.get('key')).toBe('value');
    expect(config.get('nested.a')).toBe(1);
    expect(config.getConfigFile()).toBeNull();
  });

  it('getFilePath returns the loaded file path', () => {
    const config = new ConfigLoader(join(TEST_DIR, 'test.json'));
    expect(config.getConfigFile()).toContain('test.json');
  });

  it('load returns this for chaining', () => {
    const config = new ConfigLoader();
    const result = config.load(join(TEST_DIR, 'test.json'));
    expect(result).toBe(config);
  });

  it('set creates intermediate objects', () => {
    const config = new ConfigLoader();
    config.loadFromObject({});
    config.set('a.b.c', 'deep');
    expect(config.get('a.b.c')).toBe('deep');
  });

  it('search returns null when file not found', () => {
    const result = ConfigLoader.search('nonexistent-file-12345.json');
    expect(result).toBeNull();
  });

  // ── Prototype pollution protection ──────────────────────────────
  it('set() with __proto__ key does NOT pollute Object prototype', () => {
    const config = new ConfigLoader();
    config.loadFromObject({});
    config.set('__proto__.polluted', true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('set() with constructor key is silently ignored', () => {
    const config = new ConfigLoader();
    config.loadFromObject({});
    config.set('constructor.polluted', true);
    expect(config.get('constructor.polluted')).toBeUndefined();
  });

  it('set() with prototype key is silently ignored', () => {
    const config = new ConfigLoader();
    config.loadFromObject({});
    config.set('prototype.polluted', true);
    expect(config.get('prototype.polluted')).toBeUndefined();
  });

  it('get() with __proto__ returns defaultValue', () => {
    const config = new ConfigLoader();
    config.loadFromObject({ safe: 'yes' });
    expect(config.get('__proto__', 'default')).toBe('default');
    expect(config.get('__proto__.constructor', 'default')).toBe('default');
  });
});

describe("substituteVars coerces a result as the reference's substitute_vars does", () => {
  // "true"/"false" in any case, ASCII digits to an int, and digits with at
  // most one '.' (".5" and "5." included) to a float.
  it.each([
    ['TRUE', true],
    ['False', false],
    ['007', 7],
    ['1.5', 1.5],
    ['.5', 0.5],
    ['5.', 5],
    ['.', '.'],
    ['1.2.3', '1.2.3'],
    ['-1', '-1'],
    ['1e3', '1e3'],
    ['１２', '１２'],
  ] as const)('%j gives %j', (text, expected) => {
    expect(new ConfigLoader().substituteVars(text)).toBe(expected);
  });
});

describe('_coerceConfigValues keeps the depth limit substitute_vars has', () => {
  const nest = (levels: number): unknown => {
    let value: unknown = 'leaf';
    for (let i = 0; i < levels; i++) value = { nested: value };
    return value;
  };

  it('throws past ten levels, as getSection() and the reference do', () => {
    expect(() => _coerceConfigValues(nest(10))).toThrow(
      'Maximum variable substitution depth exceeded',
    );
    expect(() => new ConfigLoader().substituteVars(nest(10))).toThrow(
      'Maximum variable substitution depth exceeded',
    );
  });

  it('reads nine levels', () => {
    expect(JSON.stringify(_coerceConfigValues(nest(9)))).toBe(JSON.stringify(nest(9)));
  });
});
