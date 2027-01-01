import { describe, it, expect } from 'vitest';
import { _resetDeprecationWarnings } from '../src/Deprecation.js';
import { FunctionResult } from '../src/FunctionResult.js';

describe('FunctionResult', () => {
  it('returns default response when empty', () => {
    const r = new FunctionResult();
    expect(r.toDict()).toEqual({ response: 'Action completed.' });
  });

  it('stores response from constructor', () => {
    const r = new FunctionResult('hello');
    expect(r.toDict()).toEqual({ response: 'hello' });
  });

  it('supports setResponse', () => {
    const r = new FunctionResult().setResponse('hi');
    expect(r.toDict()).toEqual({ response: 'hi' });
  });

  it('supports addAction chaining', () => {
    const r = new FunctionResult('ok').addAction('hangup', true).addAction('stop', true);
    const d = r.toDict();
    expect(d.response).toBe('ok');
    expect(d.action).toEqual([{ hangup: true }, { stop: true }]);
  });

  it('supports addActions', () => {
    const r = new FunctionResult('ok').addActions([
      { set_global_data: { k: 'v' } },
      { play: { url: 'music.mp3' } },
    ]);
    expect((r.toDict().action as unknown[]).length).toBe(2);
  });

  it('includes post_process only when true and actions present', () => {
    const r1 = new FunctionResult('hi', true);
    expect(r1.toDict()).toEqual({ response: 'hi' }); // no actions = no post_process

    const r2 = new FunctionResult('hi', true).hangup();
    expect(r2.toDict().post_process).toBe(true);

    const r3 = new FunctionResult('hi', false).hangup();
    expect(r3.toDict().post_process).toBeUndefined();
  });

  it('connect builds correct SWML', () => {
    const r = new FunctionResult('transferring').connect('+15551234567');
    const act = (r.toDict().action as Record<string, unknown>[])[0];
    expect(act!['transfer']).toBe('true');
    const swml = act!['SWML'] as Record<string, unknown>;
    expect(swml['version']).toBe('1.0.0');
  });

  it('connect with from address', () => {
    const r = new FunctionResult('t').connect('+1555', false, '+1666');
    const act = (r.toDict().action as Record<string, unknown>[])[0];
    expect(act!['transfer']).toBe('false');
    const swml = act!['SWML'] as Record<string, unknown>;
    const sections = swml['sections'] as Record<string, unknown[]>;
    const main = sections['main']![0] as Record<string, Record<string, string>>;
    expect(main['connect']!['from']).toBe('+1666');
  });

  it('swmlTransfer', () => {
    const r = new FunctionResult('ok').swmlTransfer('https://example.com', 'bye', false);
    const act = (r.toDict().action as Record<string, unknown>[])[0];
    expect(act!['transfer']).toBe('false');
  });

  it('hangup / stop / hold', () => {
    const r = new FunctionResult('bye').hangup().stop().hold(60);
    const acts = r.toDict().action as Record<string, unknown>[];
    expect(acts[0]).toEqual({ hangup: true });
    expect(acts[1]).toEqual({ stop: true });
    expect(acts[2]).toEqual({ hold: 60 });
  });

  it('hold clamps timeout', () => {
    const r = new FunctionResult().hold(9999);
    expect((r.toDict().action as Record<string, unknown>[])[0]).toEqual({ hold: 900 });
  });

  it('waitForUser variants', () => {
    expect(new FunctionResult('w').waitForUser().toDict().action).toEqual([
      { wait_for_user: true },
    ]);
    expect(new FunctionResult('w').waitForUser({ answerFirst: true }).toDict().action).toEqual([
      { wait_for_user: 'answer_first' },
    ]);
    expect(new FunctionResult('w').waitForUser({ enabled: true }).toDict().action).toEqual([
      { wait_for_user: true },
    ]);
  });

  describe('waitForUser', () => {
    beforeEach(() => _resetDeprecationWarnings());

    function warnings(run: () => void): unknown[][] {
      const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
      try {
        run();
        return warn.mock.calls;
      } finally {
        warn.mockRestore();
      }
    }

    it('sends 0 for enabled: false, which cancels a wait; the platform ignores false', () => {
      const action = new FunctionResult('w').waitForUser({ enabled: false }).toDict().action;
      expect(action).toEqual([{ wait_for_user: 0 }]);
    });

    it('still sends a timeout as given, with a DeprecationWarning, once', () => {
      let first: unknown;
      let second: unknown;
      const calls = warnings(() => {
        first = new FunctionResult('w').waitForUser({ timeout: 60 }).toDict().action;
        second = new FunctionResult('w')
          .waitForUser({ enabled: true, timeout: 45 })
          .toDict().action;
      });
      expect(first).toEqual([{ wait_for_user: 60 }]);
      expect(second).toEqual([{ wait_for_user: 45 }]); // timeout before enabled
      expect(calls).toHaveLength(1);
      expect(String(calls[0]![0])).toMatch(
        /^waitForUser\(\{ timeout \}\) is deprecated: it counts turns, not seconds/,
      );
      expect(calls[0]![1]).toMatchObject({ type: 'DeprecationWarning' });
    });

    it('warns for no other option', () => {
      const calls = warnings(() => {
        new FunctionResult('w').waitForUser();
        new FunctionResult('w').waitForUser({ enabled: true });
        new FunctionResult('w').waitForUser({ enabled: false });
        new FunctionResult('w').waitForUser({ answerFirst: true, timeout: 5 });
      });
      expect(calls).toEqual([]);
    });

    it('reads a null timeout as none given, as the reference reads None', () => {
      const calls = warnings(() => {
        const opts = { timeout: null } as unknown as { timeout: number };
        expect(new FunctionResult('w').waitForUser(opts).toDict().action).toEqual([
          { wait_for_user: true },
        ]);
      });
      expect(calls).toEqual([]);
    });
  });

  it('say / playBackgroundFile / stopBackgroundFile', () => {
    const r = new FunctionResult('ok')
      .say('hello')
      .playBackgroundFile('music.mp3')
      .playBackgroundFile('bg.mp3', true)
      .stopBackgroundFile();
    const acts = r.toDict().action as Record<string, unknown>[];
    expect(acts[0]).toEqual({ say: 'hello' });
    expect(acts[1]).toEqual({ playback_bg: 'music.mp3' });
    expect(acts[2]).toEqual({ playback_bg: { file: 'bg.mp3', wait: true } });
    expect(acts[3]).toEqual({ stop_playback_bg: true });
  });

  it('speech hints', () => {
    const r = new FunctionResult('ok')
      .addDynamicHints(['word1', { pattern: 'w', replace: 'W' }])
      .clearDynamicHints()
      .setEndOfSpeechTimeout(500)
      .setSpeechEventTimeout(200);
    const acts = r.toDict().action as Record<string, unknown>[];
    expect(acts.length).toBe(4);
    expect(acts[1]).toEqual({ clear_dynamic_hints: {} });
    expect(acts[2]).toEqual({ end_of_speech_timeout: 500 });
    expect(acts[3]).toEqual({ speech_event_timeout: 200 });
  });

  it('global data / metadata', () => {
    const r = new FunctionResult('ok')
      .updateGlobalData({ key: 'val' })
      .removeGlobalData(['key'])
      .setMetadata({ m: 1 })
      .removeMetadata('m');
    const acts = r.toDict().action as Record<string, unknown>[];
    expect(acts[0]).toEqual({ set_global_data: { key: 'val' } });
    expect(acts[1]).toEqual({ unset_global_data: ['key'] });
    expect(acts[2]).toEqual({ set_meta_data: { m: 1 } });
    expect(acts[3]).toEqual({ unset_meta_data: 'm' });
  });

  it('swmlChangeStep / swmlChangeContext', () => {
    const r = new FunctionResult('ok').swmlChangeStep('step2').swmlChangeContext('ctx2');
    const acts = r.toDict().action as Record<string, unknown>[];
    expect(acts[0]).toEqual({ change_step: 'step2' });
    expect(acts[1]).toEqual({ change_context: 'ctx2' });
  });

  it('swmlUserEvent', () => {
    const r = new FunctionResult('ok').swmlUserEvent({ type: 'test', val: 1 });
    const acts = r.toDict().action as Record<string, unknown>[];
    expect(acts[0]).toEqual({
      SWML: {
        sections: { main: [{ user_event: { event: { type: 'test', val: 1 } } }] },
        version: '1.0.0',
      },
    });
  });

  it('switchContext simple string', () => {
    const r = new FunctionResult('ok').switchContext({ systemPrompt: 'new prompt' });
    expect((r.toDict().action as Record<string, unknown>[])[0]).toEqual({
      context_switch: 'new prompt',
    });
  });

  it('switchContext advanced object', () => {
    const r = new FunctionResult('ok').switchContext({
      systemPrompt: 'sp',
      userPrompt: 'up',
      consolidate: true,
    });
    expect((r.toDict().action as Record<string, unknown>[])[0]).toEqual({
      context_switch: { system_prompt: 'sp', user_prompt: 'up', consolidate: true },
    });
  });

  it('toggleFunctions / enableFunctionsOnTimeout / updateSettings', () => {
    const r = new FunctionResult('ok')
      .toggleFunctions([{ function: 'fn1', active: false }])
      .enableFunctionsOnTimeout()
      .updateSettings({ temperature: 0.5 });
    const acts = r.toDict().action as Record<string, unknown>[];
    expect(acts[0]).toEqual({ toggle_functions: [{ function: 'fn1', active: false }] });
    expect(acts[1]).toEqual({ functions_on_speaker_timeout: true });
    expect(acts[2]).toEqual({ settings: { temperature: 0.5 } });
  });

  it('simulateUserInput / enableExtensiveData / replaceInHistory', () => {
    const r = new FunctionResult('ok')
      .simulateUserInput('hi')
      .enableExtensiveData()
      .replaceInHistory('replaced');
    const acts = r.toDict().action as Record<string, unknown>[];
    expect(acts[0]).toEqual({ user_input: 'hi' });
    expect(acts[1]).toEqual({ extensive_data: true });
    expect(acts[2]).toEqual({ replace_in_history: 'replaced' });
  });

  it('sendSms', () => {
    const r = new FunctionResult('sent').sendSms({
      toNumber: '+1555',
      fromNumber: '+1666',
      body: 'hi',
    });
    const acts = r.toDict().action as Record<string, unknown>[];
    const swml = acts[0]!['SWML'] as Record<string, unknown>;
    expect(swml['version']).toBe('1.0.0');
  });

  it('sendSms throws without body or media', () => {
    expect(() => {
      new FunctionResult().sendSms({ toNumber: '+1', fromNumber: '+2' });
    }).toThrow('Either body or media must be provided');
  });

  it('recordCall / stopRecordCall', () => {
    const r = new FunctionResult('ok')
      .recordCall({ format: 'mp3', stereo: true })
      .stopRecordCall('ctrl1');
    expect((r.toDict().action as unknown[]).length).toBe(2);
  });

  it('tap / stopTap', () => {
    const r = new FunctionResult('ok').tap({ uri: 'wss://example.com' }).stopTap();
    expect((r.toDict().action as unknown[]).length).toBe(2);
  });

  it('tap rejects non-positive rtpPtime (runtime guard, parity with Python)', () => {
    expect(() => new FunctionResult('ok').tap({ uri: 'wss://example.com', rtpPtime: 0 })).toThrow(
      'rtp_ptime must be a positive integer',
    );
    expect(() => new FunctionResult('ok').tap({ uri: 'wss://example.com', rtpPtime: -5 })).toThrow(
      'rtp_ptime must be a positive integer',
    );
  });

  it('tap accepts a positive non-default rtpPtime (regression for the guard)', () => {
    const r = new FunctionResult('ok').tap({ uri: 'wss://example.com', rtpPtime: 40 });
    const acts = r.toDict().action as Record<string, unknown>[];
    const swml = acts[0]!['SWML'] as Record<string, unknown>;
    const sections = swml['sections'] as Record<string, unknown[]>;
    const params = (sections['main']![0] as Record<string, unknown>)['tap'] as Record<
      string,
      unknown
    >;
    expect(params['rtp_ptime']).toBe(40);
  });

  it('joinRoom', () => {
    const r = new FunctionResult('ok').joinRoom('room1');
    const acts = r.toDict().action as Record<string, unknown>[];
    const swml = acts[0]!['SWML'] as Record<string, unknown>;
    const sections = swml['sections'] as Record<string, unknown[]>;
    expect((sections['main']![0] as Record<string, unknown>)['join_room']).toEqual({
      name: 'room1',
    });
  });

  it('sipRefer', () => {
    const r = new FunctionResult('ok').sipRefer('sip:user@example.com');
    const acts = r.toDict().action as Record<string, unknown>[];
    const swml = acts[0]!['SWML'] as Record<string, unknown>;
    const sections = swml['sections'] as Record<string, unknown[]>;
    expect((sections['main']![0] as Record<string, unknown>)['sip_refer']).toEqual({
      to_uri: 'sip:user@example.com',
    });
  });

  it('joinConference simple', () => {
    const r = new FunctionResult('ok').joinConference('conf1');
    const acts = r.toDict().action as Record<string, unknown>[];
    const swml = acts[0]!['SWML'] as Record<string, unknown>;
    const sections = swml['sections'] as Record<string, unknown[]>;
    expect((sections['main']![0] as Record<string, unknown>)['join_conference']).toBe('conf1');
  });

  it('joinConference with options', () => {
    const r = new FunctionResult('ok').joinConference('conf1', { muted: true });
    const acts = r.toDict().action as Record<string, unknown>[];
    const swml = acts[0]!['SWML'] as Record<string, unknown>;
    const sections = swml['sections'] as Record<string, unknown[]>;
    const params = (sections['main']![0] as Record<string, unknown>)['join_conference'] as Record<
      string,
      unknown
    >;
    expect(params['name']).toBe('conf1');
    expect(params['muted']).toBe(true);
  });

  it('joinConference rejects empty name (runtime guard, parity with Python)', () => {
    expect(() => new FunctionResult('ok').joinConference('   ', { muted: true })).toThrow(
      'name cannot be empty',
    );
  });

  it('joinConference accepts max_participants above the schema maximum, as the platform does', () => {
    const r = new FunctionResult('ok').joinConference('conf1', { maxParticipants: 100001 });
    expect(JSON.stringify(r.toDict())).toContain('"max_participants":100001');
  });

  it('executeRpc', () => {
    const r = new FunctionResult('ok').executeRpc({
      method: 'ai_message',
      callId: 'call-1',
      params: { role: 'system', message_text: 'hi' },
    });
    expect((r.toDict().action as unknown[]).length).toBe(1);
  });

  it('rpcDial / rpcAiMessage / rpcAiUnhold', () => {
    const r = new FunctionResult('ok')
      .rpcDial('+1555', '+1666', 'https://example.com/swml')
      .rpcAiMessage('call-1', 'hello')
      .rpcAiUnhold('call-1');
    expect((r.toDict().action as unknown[]).length).toBe(3);
  });

  // Helper: dig the execute_rpc params object out of a single-action result.
  const rpcVerb = (r: FunctionResult): Record<string, unknown> => {
    const act = (r.toDict().action as Record<string, unknown>[])[0];
    const swml = act!['SWML'] as Record<string, unknown>;
    const sections = swml['sections'] as Record<string, unknown[]>;
    return (sections['main']![0] as Record<string, unknown>)['execute_rpc'] as Record<
      string,
      unknown
    >;
  };

  // rpc_ai_unhold calls execute_rpc(method, call_id, params={}). Python's
  // execute_rpc uses `if params:` so an EMPTY params dict is dropped — the verb
  // is exactly {method, call_id} with NO `params` key. `{}` is truthy in JS, so
  // a naive `if (opts.params)` would wrongly emit `params: {}`. This pins the
  // correct Python shape (function_result.py:1324,1438 — emission differ parity).
  it('rpcAiUnhold omits empty params (parity with Python execute_rpc)', () => {
    const verb = rpcVerb(new FunctionResult('ok').rpcAiUnhold('call-abc'));
    expect(verb).toEqual({ method: 'ai_unhold', call_id: 'call-abc' });
    expect('params' in verb).toBe(false);
  });

  // The same empty-dict rule applies to execute_rpc directly: an explicit empty
  // params object is dropped, while a non-empty one is kept verbatim.
  it('executeRpc drops an explicitly-empty params object, keeps a non-empty one', () => {
    const empty = rpcVerb(new FunctionResult('ok').executeRpc({ method: 'ai_unhold', params: {} }));
    expect(empty).toEqual({ method: 'ai_unhold' });
    expect('params' in empty).toBe(false);

    const full = rpcVerb(
      new FunctionResult('ok').executeRpc({ method: 'ai_message', params: { role: 'system' } }),
    );
    expect(full).toEqual({ method: 'ai_message', params: { role: 'system' } });
  });

  it('executeSwml with string', () => {
    const swml = JSON.stringify({ version: '1.0.0', sections: { main: [] } });
    const r = new FunctionResult('ok').executeSwml(swml, true);
    const acts = r.toDict().action as Record<string, unknown>[];
    // transfer rides beside the SWML document (as connect() emits it), not inside it.
    expect(acts[0]!['transfer']).toBe('true');
    expect((acts[0]!['SWML'] as Record<string, unknown>)['transfer']).toBeUndefined();
    expect((acts[0]!['SWML'] as Record<string, unknown>)['version']).toBe('1.0.0');
  });

  it('executeSwml with valid object is unchanged (regression for the bad-type guard)', () => {
    const r = new FunctionResult('ok').executeSwml({ version: '1.0.0', sections: { main: [] } });
    const acts = r.toDict().action as Record<string, unknown>[];
    const action = acts[0]!['SWML'] as Record<string, unknown>;
    expect(action['version']).toBe('1.0.0');
    expect(action['sections']).toEqual({ main: [] });
  });

  // execute_swml is the shared sink for every SWML helper; a bad-type value must
  // fail loudly (parity with Python's TypeError) rather than silently spread.
  // The public TS type forbids these, so we cast through `never` to drive the
  // runtime guard that defends against untyped JS callers / forwarded values.
  it('executeSwml throws on a number (parity with Python TypeError)', () => {
    expect(() => new FunctionResult('ok').executeSwml(42 as never)).toThrow(
      'swml_content must be string, dict, or SWML object',
    );
  });

  it('executeSwml throws on an array (a list is not a dict, parity with Python)', () => {
    expect(() => new FunctionResult('ok').executeSwml([{ verb: 'x' }] as never)).toThrow(
      'swml_content must be string, dict, or SWML object',
    );
  });

  it('executeSwml throws on null (parity with Python TypeError)', () => {
    expect(() => new FunctionResult('ok').executeSwml(null as never)).toThrow(
      'swml_content must be string, dict, or SWML object',
    );
  });

  it('static payment helpers', () => {
    const action = FunctionResult.createPaymentAction('Say', 'Enter card');
    expect(action).toEqual({ type: 'Say', phrase: 'Enter card' });

    const prompt = FunctionResult.createPaymentPrompt('payment-card-number', [action]);
    expect(prompt['for']).toBe('payment-card-number');

    const param = FunctionResult.createPaymentParameter('k', 'v');
    expect(param).toEqual({ name: 'k', value: 'v' });
  });

  it('setPostProcess', () => {
    const r = new FunctionResult('hi').setPostProcess(true).hangup();
    expect(r.toDict().post_process).toBe(true);
  });
});
