/**
 * A call's status callback (set_status_callback): the check of its URL and
 * states, the agent's setter, and the RELAY method. From signalwire-python
 * 3.19.0 (tests/unit/core/test_status_callback.py).
 */
import { AgentBase } from '../src/AgentBase.js';
import { _statusCallbackParams } from '../src/StatusCallback.js';
import { Call } from '../src/relay/Call.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tests read loose SWML
type Json = any;

const URL = 'https://example.com/calls';

describe('the check', () => {
  it('takes states in any case, and none for ended only', () => {
    expect(_statusCallbackParams(URL, ['Ringing', 'ANSWERED', 'ended'])).toEqual({
      status_url: URL,
      status_events: ['Ringing', 'ANSWERED', 'ended'],
    });
    expect(_statusCallbackParams(URL)).toEqual({ status_url: URL });
    expect(_statusCallbackParams(URL, [])).toEqual({ status_url: URL, status_events: [] });
  });

  it.each([
    'ftp://example.com/x',
    'example.com/calls',
    'https://example.com/a b',
    'https://example.com/café',
    'https://example.com/' + 'a'.repeat(8192),
    '',
  ])('refuses the URL %j, as the platform would', (url) => {
    expect(() => _statusCallbackParams(url)).toThrow(/status_url/);
  });

  it.each([[['rang']], ['ended'], [[null]]])('refuses the states %j', (events) => {
    expect(() => _statusCallbackParams(URL, events as never)).toThrow(/status_events/);
  });

  it('takes SWML variables anywhere in a value, in SWML only', () => {
    expect(_statusCallbackParams('${call_url}', ['${event}'], { allowVariables: true })).toEqual({
      status_url: '${call_url}',
      status_events: ['${event}'],
    });
    expect(() => _statusCallbackParams(URL, ['${event}'])).toThrow();
    expect(
      _statusCallbackParams('%{vars.base}/calls', undefined, { allowVariables: true }),
    ).toEqual({ status_url: '%{vars.base}/calls' });
    for (const url of ['https://x/${id}', '${base}/cb']) {
      expect(_statusCallbackParams(url, ['${a}x'], { allowVariables: true })).toEqual({
        status_url: url,
        status_events: ['${a}x'],
      });
    }
    // The whole list can't be a variable
    expect(() =>
      _statusCallbackParams(URL, '%{vars.events}' as never, { allowVariables: true }),
    ).toThrow(/status_events/);
  });

  it("names a bad value as Python's repr() does", () => {
    expect(() => _statusCallbackParams('ftp://x')).toThrow(
      "status_url must be http or https, got 'ftp://x'",
    );
    expect(() => _statusCallbackParams(URL, ['rang'])).toThrow(
      "status_events takes created, ringing, answered, ending, ended, got 'rang'",
    );
  });
});

const mainOf = (agent: AgentBase, swml = agent.renderSwml()): Json[] =>
  JSON.parse(swml).sections.main;

describe('the agent', () => {
  it('puts it first, before the pre-answer verbs and the answer', () => {
    const agent = new AgentBase({ name: 'desk', route: '/desk', suppressLogs: true });
    agent.addPreAnswerVerb('play', { url: 'https://example.com/ring.wav', auto_answer: false });
    agent.setStatusCallback(URL, ['ringing', 'answered', 'ended']);
    const main = mainOf(agent);
    expect(main[0]).toEqual({
      set_status_callback: { status_url: URL, status_events: ['ringing', 'answered', 'ended'] },
    });
    expect(main.slice(0, 3).map((v) => Object.keys(v)[0])).toEqual([
      'set_status_callback',
      'play',
      'answer',
    ]);
  });

  it('removes it on null, and a per-request copy keeps it', async () => {
    const agent = new AgentBase({
      name: 'desk',
      route: '/desk',
      suppressLogs: true,
      basicAuth: ['u', 'p'],
    });
    agent.setStatusCallback(URL);
    agent.setDynamicConfigCallback(() => undefined);
    const auth = `Basic ${Buffer.from('u:p').toString('base64')}`;
    const [, , body] = await agent.handleRequest(
      'POST',
      'http://localhost/desk',
      { authorization: auth },
      {},
    );
    expect(mainOf(agent, body)[0]).toEqual({ set_status_callback: { status_url: URL } });
    agent.setStatusCallback(null);
    expect(mainOf(agent).some((v) => 'set_status_callback' in v)).toBe(false);
  });

  it('may be a pre-answer verb', () => {
    const agent = new AgentBase({ name: 'desk', route: '/desk', suppressLogs: true });
    agent.addPreAnswerVerb('set_status_callback', { status_url: URL });
    expect(mainOf(agent)[0]).toEqual({ set_status_callback: { status_url: URL } });
  });

  it('refuses a bad URL when it is set', () => {
    const agent = new AgentBase({ name: 'desk', route: '/desk', suppressLogs: true });
    expect(() => agent.setStatusCallback('ftp://x')).toThrow(/status_url/);
  });
});

describe('RELAY', () => {
  it('sends the two params, and leaves status_events out rather than null', async () => {
    const execute = vi.fn(async (..._args: unknown[]) => ({
      code: '200',
      message: 'Status callback set',
    }));
    const client = { execute } as never;
    const call = new Call(client, 'c1', 'n1', 'p', 'office', { state: 'created' });
    await call.setStatusCallback(URL, ['ringing', 'answered']);
    expect(execute).toHaveBeenCalledWith('calling.set_status_callback', {
      node_id: 'n1',
      call_id: 'c1',
      status_url: URL,
      status_events: ['ringing', 'answered'],
    });
    execute.mockClear();
    await call.setStatusCallback(URL);
    expect(execute.mock.calls[0]![1]).toEqual({ node_id: 'n1', call_id: 'c1', status_url: URL });
  });

  it('refuses a variable, which RELAY does not expand', async () => {
    const execute = vi.fn();
    const call = new Call({ execute } as never, 'c1', 'n1', 'p', 'office', {});
    await expect(call.setStatusCallback('${url}')).rejects.toThrow(/status_url/);
    expect(execute).not.toHaveBeenCalled();
  });
});
