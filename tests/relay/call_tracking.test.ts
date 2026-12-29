/**
 * A tracked call must give its slot back: a leaked entry counts against
 * `maxActiveCalls` until the process restarts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RelayClient } from '../../src/relay/RelayClient.js';
import type { Call } from '../../src/relay/Call.js';
import { CALL_GONE_GRACE } from '../../src/relay/constants.js';
import { MockWebSocket } from './helpers.js';

type Reply = { code: string; message: string };

describe('call tracking', () => {
  let ws: MockWebSocket;
  let client: RelayClient;
  /** Replies to `calling.*` requests, by method; 200 when absent. */
  let replies: Record<string, Reply>;

  const tracked = (): Map<string, Call> =>
    (client as unknown as { _calls: Map<string, Call> })._calls;
  const flush = (): Promise<unknown> => vi.advanceTimersByTimeAsync(1);

  function event(eventType: string, params: Record<string, unknown>): void {
    ws.receiveMessage({
      jsonrpc: '2.0',
      id: `evt-${Math.random()}`,
      method: 'signalwire.event',
      params: { event_type: eventType, params: { node_id: 'n1', ...params } },
    });
  }
  const receive = (callId: string): void =>
    event('calling.call.receive', { call_id: callId, call_state: 'created' });
  const state = (callId: string, callState: string, extra: Record<string, unknown> = {}): void =>
    event('calling.call.state', { call_id: callId, call_state: callState, ...extra });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    replies = {};
    ws = new MockWebSocket();
    ws.autoAuthenticate();
    const send = ws.send.bind(ws);
    ws.send = (data: string) => {
      send(data);
      const msg = JSON.parse(data) as { id: string; method?: string };
      if (!msg.method?.startsWith('calling.')) return;
      const result = replies[msg.method] ?? { code: '200', message: 'OK' };
      queueMicrotask(() => ws.receiveMessage({ jsonrpc: '2.0', id: msg.id, result }));
    };
    client = new RelayClient({ project: 'p', token: 't', host: 'h.test', maxActiveCalls: 2 });
    client._wsFactory = () => ws as unknown as ReturnType<NonNullable<RelayClient['_wsFactory']>>;
    await client.connect();
  });

  afterEach(async () => {
    await client.disconnect();
    vi.useRealTimers();
  });

  describe('call gone (404/410)', () => {
    it.each([
      ['404', 'Call not found'],
      ['410', 'Call gone'],
    ])('ends the call and frees its slot on %s', async (code, message) => {
      replies['calling.answer'] = { code, message };
      const finished = vi.fn();
      client.onCall(async (call) => {
        await call.answer();
        finished((await call.waitForEnded()).params.call_state);
      });
      receive('c1');
      await vi.advanceTimersByTimeAsync(CALL_GONE_GRACE + 1);

      expect(finished).toHaveBeenCalledWith('ended');
      expect(tracked().size).toBe(0);
    });

    it('accepts new calls after gone calls filled the limit', async () => {
      replies['calling.answer'] = { code: '404', message: 'Call not found' };
      const handler = vi.fn(async (call: Call) => {
        await call.answer();
        await call.waitForEnded();
      });
      client.onCall(handler);
      receive('c1');
      receive('c2');
      await vi.advanceTimersByTimeAsync(CALL_GONE_GRACE + 1);
      receive('c3');
      await flush();

      expect(handler).toHaveBeenCalledTimes(3);
    });

    it('prefers the real ended event when it arrives within the grace period', async () => {
      replies['calling.play'] = { code: '404', message: 'Call not found' };
      const ended: unknown[] = [];
      client.onCall(async (call) => {
        call.on('calling.call.state', (e) => {
          ended.push(e.params.end_reason);
        });
        await call.play([{ type: 'silence', params: { duration: 1 } }]);
      });
      receive('c1');
      await flush();
      state('c1', 'ended', { end_reason: 'busy' });
      await vi.advanceTimersByTimeAsync(CALL_GONE_GRACE + 1);

      expect(ended).toEqual(['busy']);
      expect(tracked().size).toBe(0);
    });

    it('keeps a live call when only the action is not found', async () => {
      replies['calling.play.stop'] = { code: '404', message: 'Not found' };
      let live: Call | undefined;
      client.onCall(async (call) => {
        live = call;
        const action = await call.play([{ type: 'silence', params: { duration: 1 } }]);
        await action.stop();
      });
      receive('c1');
      await vi.advanceTimersByTimeAsync(CALL_GONE_GRACE + 1);

      expect(live?.isTerminal).toBe(false);
      expect(tracked().get('c1')).toBe(live);
    });

    it('ends the call when an action command finds no call', async () => {
      replies['calling.play.stop'] = { code: '404', message: 'Call not found' };
      client.onCall(async (call) => {
        const action = await call.play([{ type: 'silence', params: { duration: 1 } }]);
        await action.stop();
      });
      receive('c1');
      await vi.advanceTimersByTimeAsync(CALL_GONE_GRACE + 1);

      expect(tracked().size).toBe(0);
    });
  });

  it('frees the slot on ended even when a state listener never settles', async () => {
    client.onCall((call) => {
      call.on('calling.call.state', () => new Promise<void>(() => {}));
    });
    receive('c1');
    state('c1', 'ended');
    await flush();

    expect(tracked().size).toBe(0);
  });

  describe('redelivered calling.call.receive', () => {
    it('keeps the live Call and does not re-enter the handler', async () => {
      const calls: Call[] = [];
      client.onCall((call) => {
        calls.push(call);
      });
      receive('c1');
      receive('c1');
      state('c1', 'answered');
      await flush();

      expect(calls).toHaveLength(1);
      expect(calls[0]!.state).toBe('answered');
    });

    it('offers a passed call again', async () => {
      const calls: Call[] = [];
      client.onCall(async (call) => {
        calls.push(call);
        if (calls.length === 1) await call.pass();
      });
      receive('c1');
      // The new offer can overtake the response to pass().
      receive('c1');
      await flush();

      expect(calls).toHaveLength(2);
      expect(tracked().get('c1')).toBe(calls[1]);
    });
  });

  describe('pass()', () => {
    it('frees the slot', async () => {
      client.onCall(async (call) => {
        await call.pass();
      });
      receive('c1');
      await flush();

      expect(tracked().size).toBe(0);
    });

    it('keeps tracking the call when the platform refuses', async () => {
      replies['calling.pass'] = { code: '409', message: 'Cannot pass to another consumer' };
      const handler = vi.fn(async (call: Call) => {
        await call.pass().catch(() => {});
      });
      client.onCall(handler);
      receive('c1');
      await flush();
      receive('c1');
      await flush();

      expect(handler).toHaveBeenCalledTimes(1);
      expect(tracked().size).toBe(1);
    });
  });
});
