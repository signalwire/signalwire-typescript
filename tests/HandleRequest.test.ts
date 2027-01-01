/**
 * Tests for the framework-free request-dispatch core: SWMLService.handleRequest
 * and the AgentBase override. This is the primitive dispatch surface the SDK
 * ports share (mirrors Python's SWMLService/AgentBase.handle_request), returning
 * a [status, headers, bodyString] triple over plain primitives.
 */

import { SWMLService } from '../src/SWMLService.js';
import { AgentBase } from '../src/AgentBase.js';
import type { Context } from 'hono';
import type { SwmlRequestData } from '../src/PlatformContracts.js';

beforeEach(() => {
  delete process.env['SWML_BASIC_AUTH_USER'];
  delete process.env['SWML_BASIC_AUTH_PASSWORD'];
});

describe('SWMLService.handleRequest', () => {
  it('returns 200 with the SWML document for a GET', async () => {
    const svc = new SWMLService({ name: 'ivr' });
    svc.addVerb('answer', {});
    svc.addVerb('hangup', {});

    const [status, headers, body] = await svc.handleRequest('GET', 'http://localhost:3000/', {});
    expect(status).toBe(200);
    expect(headers).toEqual({});
    const doc = JSON.parse(body);
    expect(doc).toHaveProperty('sections');
  });

  it('returns 401 with WWW-Authenticate when enforced auth is missing', async () => {
    const svc = new SWMLService({ name: 'ivr', basicAuth: ['admin', 'secret'] });
    const [status, headers] = await svc.handleRequest('GET', 'http://localhost:3000/', {});
    expect(status).toBe(401);
    expect(headers['WWW-Authenticate']).toBe('Basic');
  });

  it('passes with correct basic-auth credentials', async () => {
    const svc = new SWMLService({ name: 'ivr', basicAuth: ['admin', 'secret'] });
    const cred = Buffer.from('admin:secret').toString('base64');
    const [status] = await svc.handleRequest('GET', 'http://localhost:3000/', {
      authorization: `Basic ${cred}`,
    });
    expect(status).toBe(200);
  });

  it('invokes a routing callback with (body, headers) and 307-redirects on a route', async () => {
    const svc = new SWMLService({ name: 'ivr' });
    let seenHeaders: Record<string, string> | undefined;
    svc.registerRoutingCallback((body, headers) => {
      seenHeaders = headers;
      return (body as { to?: string }).to === 'sales' ? '/sales' : null;
    }, '/route');

    const [status, headers] = await svc.handleRequest(
      'POST',
      'http://localhost:3000/route',
      { 'x-test': 'v' },
      { to: 'sales' },
    );
    expect(status).toBe(307);
    expect(headers['Location']).toBe('/sales');
    expect(seenHeaders).toEqual({ 'x-test': 'v' });
  });

  it('serves normal SWML (200) when the routing callback returns null', async () => {
    const svc = new SWMLService({ name: 'ivr' });
    svc.registerRoutingCallback(() => null, '/route');
    const [status] = await svc.handleRequest(
      'POST',
      'http://localhost:3000/route',
      {},
      { some: 'payload' },
    );
    expect(status).toBe(200);
  });
});

describe('AgentBase.handleRequest (override)', () => {
  it('renders the AI SWML document via renderSwml for a GET', async () => {
    const agent = new AgentBase({ name: 'demo', basicAuth: ['u', 'p'] });
    const cred = Buffer.from('u:p').toString('base64');
    const [status, , body] = await agent.handleRequest('GET', 'http://localhost:3000/', {
      authorization: `Basic ${cred}`,
    });
    expect(status).toBe(200);
    const doc = JSON.parse(body) as { sections?: { main?: unknown[] } };
    // AgentBase always emits an AI block in the main section.
    const main = JSON.stringify(doc.sections?.main ?? []);
    expect(main).toContain('ai');
  });

  it('returns 401 when basic-auth is enforced and missing', async () => {
    const agent = new AgentBase({ name: 'demo', basicAuth: ['u', 'p'] });
    const [status, headers] = await agent.handleRequest('GET', 'http://localhost:3000/', {});
    expect(status).toBe(401);
    expect(headers['WWW-Authenticate']).toBe('Basic');
  });

  it('307-redirects from a routing callback receiving (body, headers)', async () => {
    const agent = new AgentBase({ name: 'demo', basicAuth: ['u', 'p'] });
    const cred = Buffer.from('u:p').toString('base64');
    agent.registerRoutingCallback(
      (body) => ((body as { go?: boolean }).go ? '/next' : null),
      '/sip',
    );
    const [status, headers] = await agent.handleRequest(
      'POST',
      'http://localhost:3000/sip',
      { authorization: `Basic ${cred}` },
      { go: true },
    );
    expect(status).toBe(307);
    expect(headers['Location']).toBe('/next');
  });
});

describe('onSwmlRequest receives the request context', () => {
  class ContextAgent extends AgentBase {
    seen: (string | undefined | null)[] = [];
    override onSwmlRequest(_raw: SwmlRequestData, _path?: string, context?: Context): void {
      this.seen.push(context ? (context.req.query('tenant') ?? null) : undefined);
    }
  }

  it('gets the Hono context on a served request, and undefined on the primitive path', async () => {
    const agent = new ContextAgent({ name: 'ctx', route: '/', basicAuth: ['u', 'p'] });
    agent.setPromptText('ctx');
    const auth = 'Basic ' + Buffer.from('u:p').toString('base64');
    await agent.getApp().request('/?tenant=acme', { headers: { Authorization: auth } });
    await agent.handleRequest('GET', 'http://localhost/?tenant=acme', { authorization: auth });
    expect(agent.seen).toEqual(['acme', undefined]);
  });
});

describe('a subclass handleRequest() override decides served requests', () => {
  class PolicyAgent extends AgentBase {
    override async handleRequest(
      method: string,
      url: string,
      headers: Record<string, string>,
      body?: Record<string, unknown> | null,
    ): Promise<[number, Record<string, string>, string]> {
      if (new URL(url).searchParams.get('blocked') === '1') return [403, {}, '{"error":"denied"}'];
      return super.handleRequest(method, url, headers, body);
    }
    seen: (string | null | undefined)[] = [];
    override onSwmlRequest(_raw: SwmlRequestData, _path?: string, context?: Context): void {
      this.seen.push(context ? (context.req.query('tenant') ?? null) : undefined);
    }
  }

  it('applies the override over HTTP, and super still passes the context through', async () => {
    const agent = new PolicyAgent({ name: 'policy', route: '/', basicAuth: ['u', 'p'] });
    agent.setPromptText('policy');
    const auth = { Authorization: 'Basic ' + Buffer.from('u:p').toString('base64') };
    expect((await agent.getApp().request('/?blocked=1', { headers: auth })).status).toBe(403);
    expect((await agent.getApp().request('/?tenant=acme', { headers: auth })).status).toBe(200);
    expect(agent.seen).toEqual(['acme']);
  });
});

describe('handleRequest reads the auth scheme without regard to case (RFC 7235)', () => {
  // The served routes' basic-auth middleware already does; a direct call
  // answered 401 to the same request.
  const header = (scheme: string, creds: string) =>
    `${scheme} ${Buffer.from(creds).toString('base64')}`;

  it.each(['basic', 'BASIC'])('SWMLService accepts %s', async (scheme) => {
    const svc = new SWMLService({ name: 'ivr', basicAuth: ['admin', 'secret'] });
    svc.addVerb('answer', {});
    const url = 'http://localhost:3000/';
    const [ok] = await svc.handleRequest('GET', url, {
      authorization: header(scheme, 'admin:secret'),
    });
    expect(ok).toBe(200);
    const [bad] = await svc.handleRequest('GET', url, {
      authorization: header(scheme, 'admin:no'),
    });
    expect(bad).toBe(401);
  });

  it.each(['basic', 'BASIC'])('AgentBase accepts %s', async (scheme) => {
    const agent = new AgentBase({ name: 'case', route: '/', basicAuth: ['u', 'p'] });
    agent.setPromptText('hi');
    const url = 'http://localhost/';
    const [ok] = await agent.handleRequest('GET', url, { authorization: header(scheme, 'u:p') });
    expect(ok).toBe(200);
    const [bad] = await agent.handleRequest('GET', url, { authorization: header(scheme, 'u:x') });
    expect(bad).toBe(401);
    // The served route agrees.
    const served = await agent.getApp().request('/', {
      headers: { Authorization: header(scheme, 'u:p') },
    });
    expect(served.status).toBe(200);
  });

  it('refuses a scheme with no space after it', async () => {
    const agent = new AgentBase({ name: 'case', route: '/', basicAuth: ['u', 'p'] });
    const [status] = await agent.handleRequest('GET', 'http://localhost/', {
      authorization: 'Basic' + Buffer.from('u:p').toString('base64'),
    });
    expect(status).toBe(401);
  });
});
