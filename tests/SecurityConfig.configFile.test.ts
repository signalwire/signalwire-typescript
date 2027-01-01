/**
 * SecurityConfig from a config file, as the reference reads it: the
 * `security` section's flat snake_case keys (`ssl_enabled`, `ssl_cert_path`,
 * `ssl_key_path`, `domain`, `allowed_hosts`, `cors_origins`, `use_hsts`,
 * `hsts_max_age`), applied over the environment. Mirrors signalwire-python's
 * `SecurityConfig._load_config_file`. The SDK's earlier spelling,
 * `security.ssl.{enabled,certPath,keyPath,domain}`, is still read.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { AgentBase } from '../src/AgentBase.js';
import { SecurityConfig } from '../src/SWMLService.js';

const TEST_DIR = join(process.cwd(), '__security_config_file_test_tmp__');
const CERT = join(TEST_DIR, 'cert.pem');
const KEY = join(TEST_DIR, 'key.pem');
const OTHER_CERT = join(TEST_DIR, 'other-cert.pem');
const OTHER_KEY = join(TEST_DIR, 'other-key.pem');

const ENV = [
  'SWML_SSL_ENABLED',
  'SWML_SSL_CERT_PATH',
  'SWML_SSL_KEY_PATH',
  'SWML_DOMAIN',
  'SWML_ALLOWED_HOSTS',
  'SWML_CORS_ORIGINS',
  'SWML_USE_HSTS',
  'SWML_HSTS_MAX_AGE',
  'TEST_TLS_CERT',
  'TEST_TLS_ON',
  'TEST_TLS_INNER',
  'TEST_TLS_OFF',
  'TEST_HSTS_UNSET',
  'TEST_CFG_PATH',
  'TEST_CFG_PASS',
] as const;

function clearEnv(): void {
  for (const k of ENV) delete process.env[k];
}

let fileCount = 0;
/** Write a config file and return its path. */
function config(content: unknown): string {
  const path = join(TEST_DIR, `config-${++fileCount}.json`);
  writeFileSync(path, JSON.stringify(content));
  return path;
}

/** Whether openssl is on PATH, to make the real key pair the TLS test needs. */
const haveOpenssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

beforeAll(() => {
  mkdirSync(TEST_DIR, { recursive: true });
  if (haveOpenssl) {
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', KEY, '-out', CERT].concat([
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
      ]),
      { stdio: 'ignore' },
    );
  } else {
    writeFileSync(CERT, '-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----');
    writeFileSync(KEY, '-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----');
  }
  writeFileSync(OTHER_CERT, 'other cert');
  writeFileSync(OTHER_KEY, 'other key');
});

afterAll(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
  clearEnv();
});

beforeEach(clearEnv);

describe("SecurityConfig reads the reference's config-file keys", () => {
  it('turns on TLS from ssl_enabled, ssl_cert_path, ssl_key_path and domain', () => {
    const sec = new SecurityConfig({
      configFile: config({
        security: {
          ssl_enabled: true,
          ssl_cert_path: CERT,
          ssl_key_path: KEY,
          domain: 'agent.example.com',
        },
      }),
    });
    expect(sec.sslEnabled).toBe(true);
    expect(sec.sslCertPath).toBe(CERT);
    expect(sec.sslKeyPath).toBe(KEY);
    expect(sec.domain).toBe('agent.example.com');
    expect(sec.getUrlScheme()).toBe('https');
    expect(sec.validateSslConfig()).toEqual([true, null]);
    // The HTTPS parameters come from the file's paths, not the environment's.
    expect(sec.getSslContextKwargs()).toEqual({ ssl_certfile: CERT, ssl_keyfile: KEY });
  });

  it('takes precedence over the environment', () => {
    process.env['SWML_SSL_ENABLED'] = 'true';
    process.env['SWML_SSL_CERT_PATH'] = OTHER_CERT;
    process.env['SWML_SSL_KEY_PATH'] = OTHER_KEY;
    process.env['SWML_DOMAIN'] = 'env.example.com';
    const sec = new SecurityConfig({
      configFile: config({
        security: { ssl_cert_path: CERT, ssl_key_path: KEY, domain: 'file.example.com' },
      }),
    });
    expect(sec.sslEnabled).toBe(true); // from the environment; the file doesn't say
    expect(sec.getSslContextKwargs()).toEqual({ ssl_certfile: CERT, ssl_keyfile: KEY });
    expect(sec.domain).toBe('file.example.com');

    const off = new SecurityConfig({ configFile: config({ security: { ssl_enabled: false } }) });
    expect(off.sslEnabled).toBe(false);
    expect(off.getSslContextKwargs()).toEqual({});
  });

  it('validates the paths the file names', () => {
    const sec = new SecurityConfig({
      configFile: config({
        security: {
          ssl_enabled: true,
          ssl_cert_path: join(TEST_DIR, 'nope.pem'),
          ssl_key_path: KEY,
        },
      }),
    });
    expect(sec.validateSslConfig()).toEqual([false, 'SSL cert or key file not found']);
    expect(sec.getSslContextKwargs()).toEqual({});
  });

  it('substitutes ${VAR} in the section, and a "true" result is a boolean', () => {
    process.env['TEST_TLS_CERT'] = CERT;
    process.env['TEST_TLS_ON'] = 'true';
    const sec = new SecurityConfig({
      configFile: config({
        security: {
          ssl_enabled: '${TEST_TLS_ON|false}',
          ssl_cert_path: '${TEST_TLS_CERT}',
          ssl_key_path: KEY,
        },
      }),
    });
    expect(sec.sslEnabled).toBe(true);
    expect(sec.sslCertPath).toBe(CERT);

    delete process.env['TEST_TLS_ON'];
    const off = new SecurityConfig({
      configFile: config({ security: { ssl_enabled: '${TEST_TLS_ON|false}' } }),
    });
    expect(off.sslEnabled).toBe(false);
  });

  it('reads ssl_enabled with Python truthiness', () => {
    for (const [value, expected] of [
      [1, true],
      [0, false],
      ['', false],
      ['yes', true],
      [[], false],
      [null, false],
    ] as const) {
      const sec = new SecurityConfig({ configFile: config({ security: { ssl_enabled: value } }) });
      expect([value, sec.sslEnabled]).toEqual([value, expected]);
    }
  });

  it('reads allowed_hosts and cors_origins as a list, "*" or a comma-separated string', () => {
    const sec = new SecurityConfig({
      configFile: config({
        security: {
          allowed_hosts: ['a.example.com', 'b.example.com'],
          cors_origins: 'https://x, https://y',
        },
      }),
    });
    expect(sec.allowedHosts).toEqual(['a.example.com', 'b.example.com']);
    expect(sec.corsOrigins).toEqual(['https://x', 'https://y']);
    expect(sec.shouldAllowHost('c.example.com')).toBe(false);

    process.env['SWML_ALLOWED_HOSTS'] = 'env.example.com';
    const star = new SecurityConfig({ configFile: config({ security: { allowed_hosts: '*' } }) });
    expect(star.allowedHosts).toEqual(['*']);
  });

  it('reads use_hsts and hsts_max_age', () => {
    const sec = new SecurityConfig({
      configFile: config({ security: { use_hsts: false, hsts_max_age: 600 } }),
    });
    expect(sec.useHsts).toBe(false);
    expect(sec.hstsMaxAge).toBe(600);
    const on = new SecurityConfig({
      configFile: config({
        security: { ssl_enabled: true, use_hsts: true, hsts_max_age: '86400' },
      }),
    });
    expect(on.useHsts).toBe(true);
    expect(on.hstsMaxAge).toBe(86400);
  });

  it('still reads the earlier security.ssl spelling, and the flat keys win', () => {
    const legacy = new SecurityConfig({
      configFile: config({
        security: {
          ssl: { enabled: true, certPath: CERT, keyPath: KEY, domain: 'old.example.com' },
        },
      }),
    });
    expect(legacy.sslEnabled).toBe(true);
    expect(legacy.getSslContextKwargs()).toEqual({ ssl_certfile: CERT, ssl_keyfile: KEY });
    expect(legacy.domain).toBe('old.example.com');

    const both = new SecurityConfig({
      configFile: config({
        security: {
          ssl: { enabled: false, certPath: OTHER_CERT, keyPath: OTHER_KEY },
          ssl_enabled: true,
          ssl_cert_path: CERT,
          ssl_key_path: KEY,
        },
      }),
    });
    expect(both.sslEnabled).toBe(true);
    expect(both.getSslContextKwargs()).toEqual({ ssl_certfile: CERT, ssl_keyfile: KEY });
  });

  it('leaves the environment alone when the file has no security section', () => {
    process.env['SWML_SSL_ENABLED'] = 'true';
    process.env['SWML_SSL_CERT_PATH'] = CERT;
    process.env['SWML_SSL_KEY_PATH'] = KEY;
    const sec = new SecurityConfig({ configFile: config({ service: { port: 3000 } }) });
    expect(sec.getSslContextKwargs()).toEqual({ ssl_certfile: CERT, ssl_keyfile: KEY });
  });
});

describe('SecurityConfig refuses a config-file value the reference refuses (found in review)', () => {
  it.each([null, false, 5, true, '123', { a: 1 }])(
    'throws for allowed_hosts or cors_origins that is neither a list nor a string: %j',
    (value) => {
      expect(
        () => new SecurityConfig({ configFile: config({ security: { allowed_hosts: value } }) }),
      ).toThrow(/security\.allowed_hosts/);
      expect(
        () => new SecurityConfig({ configFile: config({ security: { cors_origins: value } }) }),
      ).toThrow(/security\.cors_origins/);
    },
  );

  it("reads hsts_max_age as Python's int() does", () => {
    for (const [value, expected] of [
      ['1_000', 1000],
      [' 42 ', 42],
      [true, 1],
      [3.9, 3],
      ['600', 600],
      ['1.5', 1], // coerced to the float 1.5 first, then int(1.5)
    ] as const) {
      const sec = new SecurityConfig({ configFile: config({ security: { hsts_max_age: value } }) });
      expect([value, sec.hstsMaxAge]).toEqual([value, expected]);
    }
  });

  it.each(['', 'abc', '1.5.0', null])('throws for an hsts_max_age int() refuses: %j', (value) => {
    expect(
      () => new SecurityConfig({ configFile: config({ security: { hsts_max_age: value } }) }),
    ).toThrow(/security\.hsts_max_age/);
  });

  it('throws for an hsts_max_age whose variable is unset, rather than sending max-age=0', () => {
    expect(
      () =>
        new SecurityConfig({
          configFile: config({ security: { hsts_max_age: '${TEST_HSTS_UNSET}' } }),
        }),
    ).toThrow(/security\.hsts_max_age/);
  });

  it('substitutes ${VAR} once: a value that holds ${...} stays that text', () => {
    process.env['TEST_TLS_INNER'] = '${TEST_TLS_OFF}';
    process.env['TEST_TLS_OFF'] = 'false';
    const sec = new SecurityConfig({
      configFile: config({ security: { ssl_enabled: '${TEST_TLS_INNER}' } }),
    });
    expect(sec.sslEnabled).toBe(true); // the non-empty string '${TEST_TLS_OFF}'
  });

  it.each([
    ['.0', false],
    ['0.', false],
    ['0', false],
    ['1.5', true],
    ['False', false],
    ['TRUE', true],
  ] as const)('coerces ssl_enabled %j as the reference does', (value, expected) => {
    const sec = new SecurityConfig({ configFile: config({ security: { ssl_enabled: value } }) });
    expect(sec.sslEnabled).toBe(expected);
  });
});

describe("a config file's ${VAR} values, substituted after the JSON is parsed", () => {
  it('reads a path with backslashes from a variable', () => {
    process.env['TEST_CFG_PATH'] = 'C:\\certs\\cert.pem';
    const sec = new SecurityConfig({
      configFile: config({ security: { ssl_enabled: true, ssl_cert_path: '${TEST_CFG_PATH}' } }),
    });
    expect(sec.sslEnabled).toBe(true);
    expect(sec.sslCertPath).toBe('C:\\certs\\cert.pem');
  });

  it.each([
    ['0123', undefined, '0123'],
    ['${TEST_CFG_PASS}', '12345', '12345'],
    ['${TEST_CFG_PASS}', 'a"b\\c', 'a"b\\c'],
  ])('keeps a basic-auth password as text: %j with %j', (written, env, expected) => {
    if (env !== undefined) process.env['TEST_CFG_PASS'] = env;
    const sec = new SecurityConfig({
      configFile: config({ security: { auth: { basic: { user: 'u', password: written } } } }),
    });
    expect(sec.basicAuthPassword).toBe(expected);
    expect(sec.basicAuthSource).toBe('config file');
  });
});

describe('an agent configured for TLS by its config file', () => {
  let agent: AgentBase | null = null;

  afterEach(async () => {
    const server = (agent as unknown as { _server?: { close(cb: () => void): void } } | null)
      ?._server;
    if (server) await new Promise<void>((r) => server.close(() => r()));
    agent = null;
  });

  async function listening(a: AgentBase): Promise<number> {
    for (let i = 0; i < 100; i++) {
      const server = (a as unknown as { _server?: { address(): AddressInfo | string | null } })
        ._server;
      const addr = server?.address();
      if (addr && typeof addr !== 'string') return addr.port;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('server never began listening');
  }

  it.skipIf(!haveOpenssl)('serves HTTPS, and refuses plaintext on that port', async () => {
    agent = new AgentBase({
      name: 'tls-from-file',
      host: '127.0.0.1',
      port: 3000, // serve() below listens on an OS-assigned port
      basicAuth: ['u', 'p'],
      configFile: config({
        security: { ssl_enabled: true, ssl_cert_path: CERT, ssl_key_path: KEY },
      }),
    });
    await agent.serve({ host: '127.0.0.1', port: 0 });
    const port = await listening(agent);

    const status = await new Promise<number>((resolve, reject) => {
      const req = httpsRequest(
        { host: '127.0.0.1', port, path: '/', method: 'GET', rejectUnauthorized: false },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(401); // TLS spoken; basic auth answered

    const plain = await new Promise<string>((resolve) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: '/', method: 'GET' }, (res) => {
        res.resume();
        resolve(`status ${res.statusCode}`);
      });
      req.on('error', () => resolve('refused'));
      req.end();
    });
    expect(plain).not.toBe('status 401');
  });
});
