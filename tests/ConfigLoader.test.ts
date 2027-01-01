import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { ConfigLoader } from '../src/ConfigLoader.js';
import { _resetDeprecationWarnings } from '../src/Deprecation.js';
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

describe('substitution depth', () => {
  const nest = (levels: number): unknown => {
    let value: unknown = 'leaf';
    for (let i = 0; i < levels; i++) value = { nested: value };
    return value;
  };

  it('getSection() throws past ten levels, as the reference does', () => {
    const config = new ConfigLoader().loadFromObject({ top: nest(10) });
    expect(() => config.getSection('top')).toThrow('Maximum variable substitution depth exceeded');
    expect(() => new ConfigLoader().substituteVars(nest(10))).toThrow(
      'Maximum variable substitution depth exceeded',
    );
  });

  it('getSection() reads nine levels', () => {
    const config = new ConfigLoader().loadFromObject({ top: nest(9) });
    expect(JSON.stringify(config.getSection('top'))).toBe(JSON.stringify(nest(9)));
  });

  it('get() and getConfig() read a config nested any depth, such as an embedded SWML document', () => {
    const config = new ConfigLoader().loadFromObject({ top: nest(30), port: 1 });
    expect(JSON.stringify(config.get('top'))).toBe(JSON.stringify(nest(30)));
    expect(JSON.stringify(config.getConfig())).toBe(JSON.stringify({ top: nest(30), port: 1 }));
  });

  it('get() and getConfig() return an object that refers to itself', () => {
    const loop: Record<string, unknown> = { name: 'loop' };
    loop['self'] = loop;
    const config = new ConfigLoader().loadFromObject({ loop });
    const value = config.get<Record<string, unknown>>('loop');
    expect(value['name']).toBe('loop');
    expect(value['self']).toBe(loop);
    expect(() => config.getConfig()).not.toThrow();
  });

  it('keeps a "__proto__" key as a key', () => {
    const config = new ConfigLoader().loadFromObject(
      JSON.parse('{"top": {"__proto__": {"polluted": "${CFG_T_UNSET|yes}"}}}') as Record<
        string,
        unknown
      >,
    );
    const top = config.get<Record<string, unknown>>('top');
    expect(Object.keys(top)).toEqual(['__proto__']);
    expect((top as { polluted?: unknown }).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(top)).toBe(Object.prototype);
    const section = config.getSection('top');
    expect(Object.keys(section)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(section)).toBe(Object.prototype);
  });
});

describe('${VAR} substituted into parsed values, as the reference does', () => {
  let dir: string;
  const VARS = ['CFG_T_PATH', 'CFG_T_PASS', 'CFG_T_A', 'CFG_T_B'];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sw-cfg-'));
    _resetDeprecationWarnings();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    for (const name of VARS) delete process.env[name];
  });

  function write(text: string): string {
    const path = join(dir, 'config.json');
    writeFileSync(path, text);
    return path;
  }

  it('keeps a backslash or a double quote in a value', () => {
    process.env['CFG_T_PATH'] = 'C:\\certs\\a.pem';
    process.env['CFG_T_PASS'] = 'a"b\\c';
    const config = new ConfigLoader(
      write(JSON.stringify({ cert: '${CFG_T_PATH}', pass: '${CFG_T_PASS}' })),
    );
    expect(config.get('cert')).toBe('C:\\certs\\a.pem');
    expect(config.get('pass')).toBe('a"b\\c');
  });

  it("types a value getSection() returns, as the reference's get() does; get() doesn't", () => {
    const config = new ConfigLoader(
      write(JSON.stringify({ svc: { port: '${CFG_T_UNSET|8080}', on: '${CFG_T_UNSET|TRUE}' } })),
    );
    expect(config.get('svc')).toEqual({ port: '8080', on: 'TRUE' });
    expect(config.getSection('svc')).toEqual({ port: 8080, on: true });
  });

  it('substitutes values once, in every reader', () => {
    process.env['CFG_T_A'] = '${CFG_T_B}';
    process.env['CFG_T_B'] = 'x';
    const config = new ConfigLoader(write(JSON.stringify({ s: { v: '${CFG_T_A}' } })));
    expect(config.get('s.v')).toBe('${CFG_T_B}');
    expect(config.getSection('s')).toEqual({ v: '${CFG_T_B}' });
    expect(config.getConfig()).toEqual({ s: { v: '${CFG_T_B}' } });
    expect(config.mergeWithEnv('CFG_T_NONE_')).toEqual({ s: { v: '${CFG_T_B}' } });
  });

  it("doesn't substitute keys", () => {
    const config = new ConfigLoader(
      write(JSON.stringify({ '${CFG_T_UNSET|k}': '${CFG_T_UNSET|v}' })),
    );
    expect(config.getConfig()).toEqual({ '${CFG_T_UNSET|k}': 'v' });
  });

  it("finds only the file's own keys, into objects and arrays", () => {
    const config = new ConfigLoader(write('{"a": {}, "list": [{"b": 1}]}'));
    expect(config.get('toString', 'none')).toBe('none');
    expect(config.get('a.constructor', 'none')).toBe('none');
    expect(config.has('a.constructor')).toBe(false);
    expect(config.get('list.0.b')).toBe(1);
    expect(config.has('list.0')).toBe(true);
  });

  it('leaves an object that JSON has no form for as it is', () => {
    const when = new Date(0);
    const config = new ConfigLoader().loadFromObject({ when, map: new Map([['k', 'v']]) });
    expect(config.get('when')).toBe(when);
    expect(config.get('map')).toBeInstanceOf(Map);
    expect(config.getSection('when')).toBe(when);
  });

  it('keeps digits a number would round as text', () => {
    const config = new ConfigLoader().loadFromObject({
      s: { id: '12345678901234567890', n: '42' },
    });
    expect(config.getSection('s')).toEqual({ id: '12345678901234567890', n: 42 });
  });

  it('keeps a backslash as written, where the text substitution read \\n as a newline', () => {
    process.env['CFG_T_PATH'] = 'C:\\new\\tls.pem';
    const config = new ConfigLoader(write(JSON.stringify({ cert: '${CFG_T_PATH}' })));
    expect(config.get('cert')).toBe('C:\\new\\tls.pem');
  });

  it('still reads a placeholder outside a JSON string, with a deprecation warning', () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    try {
      process.env['CFG_T_PASS'] = 'ab${cd}ef';
      const config = new ConfigLoader(
        write('{"port": ${CFG_T_UNSET|3000}, "pass": "${CFG_T_PASS}"}'),
      );
      expect(config.get('port')).toBe(3000);
      // A placeholder inside a string is substituted once, by the reader
      expect(config.get('pass')).toBe('ab${cd}ef');
      expect(config.getConfig()).toEqual({ port: 3000, pass: 'ab${cd}ef' });
      new ConfigLoader(write('{"port": ${CFG_T_UNSET|3000}}'));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toMatch(/outside a JSON string is deprecated/);
      expect(warn.mock.calls[0]![1]).toMatchObject({ type: 'DeprecationWarning' });
    } finally {
      warn.mockRestore();
    }
  });

  it('throws for a file that is not JSON either way', () => {
    expect(() => new ConfigLoader(write('{"a": }'))).toThrow(SyntaxError);
  });
});
