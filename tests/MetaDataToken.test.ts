/**
 * An agent's tools share one meta_data_token, so a tool's toggle_functions
 * reaches the others and they share meta_data: the platform scopes both by the
 * token, and without one derives it from each tool's URL, which differs per
 * tool. From signalwire-python 3.18.0 (tests/unit/core/test_meta_data_token.py).
 */
import { AgentBase } from '../src/AgentBase.js';
import { DataMap } from '../src/DataMap.js';
import { FunctionResult } from '../src/FunctionResult.js';
import { CallSimulator } from '../src/testing/CallSimulator.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tests read loose SWML
type Json = any;

function tokens(agent: AgentBase, callId = 'c1'): Record<string, unknown> {
  const main = JSON.parse(agent.renderSwml(callId)).sections.main as Json[];
  const ai = main.find((v) => 'ai' in v).ai;
  return Object.fromEntries(
    (ai.SWAIG.functions as Json[]).map((f) => [f.function, f.meta_data_token]),
  );
}

function deskAgent(route = '/desk'): AgentBase {
  const agent = new AgentBase({ name: 'desk', route, suppressLogs: true });
  agent.defineTool({
    name: 'lookup',
    description: 'Look up an order',
    handler: () => new FunctionResult('found'),
  });
  agent.defineTool({
    name: 'bill',
    description: 'Its own scope',
    extraFields: { meta_data_token: 'billing' },
    handler: () => new FunctionResult('billed'),
  });
  agent.registerSwaigFunction(
    new DataMap('weather')
      .description('Weather')
      .webhook('GET', 'https://example.com/w')
      .output(new FunctionResult('sunny'))
      .toSwaigFunction(),
  );
  return agent;
}

describe("an agent's meta_data_token (Python 3.18.0)", () => {
  it("is shared by the agent's tools, DataMap ones included, and a tool's own wins", () => {
    const t = tokens(deskAgent());
    expect(t['lookup']).toBeTruthy();
    expect(t['weather']).toBe(t['lookup']);
    expect(t['bill']).toBe('billing');
  });

  it('is stable for the agent, and the same as Python gives it', () => {
    const agent = deskAgent();
    expect(tokens(agent, 'c1')).toEqual(tokens(agent, 'c2'));
    expect(tokens(agent, 'c1')).toEqual(tokens(deskAgent(), 'c3'));
    expect(tokens(deskAgent('/other'))['lookup']).not.toBe(tokens(agent)['lookup']);
    // Python's sha256(name + "\n" + route), route without a trailing slash
    expect(tokens(agent)['lookup']).toBe('sw-2da760baf7f376678ad63f6d1dc36744');
    expect(tokens(deskAgent('/desk/'))['lookup']).toBe('sw-2da760baf7f376678ad63f6d1dc36744');
    expect(tokens(deskAgent('/'))['lookup']).toBe('sw-23dc9af36aeeb659358426308c18a5af');
  });

  it('goes on each function, not in the SWAIG defaults', () => {
    const main = JSON.parse(deskAgent().renderSwml('c1')).sections.main as Json[];
    const swaig = main.find((v) => 'ai' in v).ai.SWAIG;
    expect(Object.keys(swaig.defaults)).toEqual(['web_hook_url']);
  });
});

function togglingAgent(more: (agent: AgentBase) => string[] = () => []): AgentBase {
  const agent = new AgentBase({ name: 'desk', route: '/desk', suppressLogs: true });
  agent.promptAddSection('Role', { body: 'You help.' });
  agent.defineTool({
    name: 'verify',
    description: 'Verify the caller',
    handler: () =>
      new FunctionResult('verified')
        .toggleFunctions([{ function: 'refund', active: true }])
        .setMetadata({ account: 'A1' }),
  });
  agent.defineTool({
    name: 'refund',
    description: 'Refund an order',
    handler: (_args, raw) =>
      new FunctionResult(`refunded ${(raw['meta_data'] as Json)?.['account'] as string}`),
  });
  agent.defineTool({
    name: 'elsewhere',
    description: 'Elsewhere',
    extraFields: { meta_data_token: 'elsewhere' },
    handler: (_args, raw) => new FunctionResult(JSON.stringify(raw['meta_data'] ?? {})),
  });
  const extra = more(agent);
  agent
    .defineContexts()
    .addContext('default')
    .addStep('main')
    .setText('Help.')
    .setFunctions(['verify', 'elsewhere', ...extra]);
  return agent;
}

describe('CallSimulator scopes toggles and meta_data by token (Python 3.18.0)', () => {
  it("lets a toggle reach the agent's other tools, which share meta_data", async () => {
    const sim = new CallSimulator(togglingAgent());
    expect(sim.offered()).not.toContain('refund');
    await sim.call('verify');
    expect(sim.offered()).toContain('refund');
    expect((await sim.call('refund')).response).toBe('refunded A1');
    // A tool with its own token has its own meta_data
    expect((await sim.call('elsewhere')).response).toBe('{}');
  });

  it("doesn't let a tool with its own token toggle the others", async () => {
    const agent = togglingAgent((agent) => {
      agent.defineTool({
        name: 'other',
        description: 'Toggles from elsewhere',
        extraFields: { meta_data_token: 'elsewhere' },
        handler: () =>
          new FunctionResult('ok').toggleFunctions([{ function: 'refund', active: true }]),
      });
      return ['other'];
    });
    const sim = new CallSimulator(agent);
    await sim.call('other');
    expect(sim.offered()).not.toContain('refund');
  });

  it('turns a tool on for a number of calls, and a call that runs spends one', async () => {
    const agent = togglingAgent((agent) => {
      agent.defineTool({
        name: 'allow_once',
        description: 'Allow one refund',
        handler: () =>
          new FunctionResult('ok').toggleFunctions([{ function: 'refund', active: 1 as never }]),
      });
      return ['allow_once'];
    });
    const sim = new CallSimulator(agent);
    await sim.call('allow_once');
    expect(sim.offered()).toContain('refund');
    expect((await sim.call('refund')).ran).toBe(true);
    expect(sim.offered()).not.toContain('refund');
    expect((await sim.call('refund')).blockedBy).toBe('step');
  });

  it('gives a call back when its gates refuse it', async () => {
    const agent = togglingAgent((agent) => {
      agent.defineTool({
        name: 'allow_once',
        description: 'Allow one refund',
        handler: () =>
          new FunctionResult('ok').toggleFunctions([
            { function: 'gated_refund', active: 1 as never },
          ]),
      });
      agent.defineTool({
        name: 'gated_refund',
        description: 'A gated refund',
        gates: [
          {
            id: 'confirmed',
            question: 'Did the caller confirm?',
            threshold: 0.5,
            on_fail: { response: 'Not confirmed.' },
          },
        ],
        handler: () => new FunctionResult('refunded'),
      });
      return ['allow_once'];
    });
    let pass = false;
    const sim = new CallSimulator(agent, { gates: () => pass });
    await sim.call('allow_once');
    expect((await sim.call('gated_refund')).ran).toBe(false);
    expect(sim.offered()).toContain('gated_refund');
    pass = true;
    expect((await sim.call('gated_refund')).ran).toBe(true);
    expect(sim.offered()).not.toContain('gated_refund');
  });

  it("starts a token's meta_data from its tools' own", async () => {
    const agent = new AgentBase({ name: 'desk', route: '/desk', suppressLogs: true });
    agent.defineTool({
      name: 'seeded',
      description: 'Seeded',
      extraFields: { meta_data: { plan: 'pro' } },
      handler: () => new FunctionResult('ok'),
    });
    agent.defineTool({
      name: 'reader',
      description: 'Reads it',
      handler: (_args, raw) => new FunctionResult(String((raw['meta_data'] as Json)['plan'])),
    });
    expect((await new CallSimulator(agent).call('reader')).response).toBe('pro');
  });

  it('sends each request its token and its meta_data, and unset_meta_data removes keys', async () => {
    const agent = new AgentBase({ name: 'desk', route: '/desk', suppressLogs: true });
    const seen: Json[] = [];
    agent.defineTool({
      name: 'store',
      description: 'Store',
      handler: () => new FunctionResult('ok').setMetadata({ a: 1, b: 2 }),
    });
    agent.defineTool({
      name: 'drop',
      description: 'Drop',
      handler: () => new FunctionResult('ok').removeMetadata(['a']),
    });
    agent.defineTool({
      name: 'look',
      description: 'Look',
      handler: (_args, raw) => {
        seen.push({ token: raw['meta_data_token'], meta: raw['meta_data'] });
        return new FunctionResult('ok');
      },
    });
    const sim = new CallSimulator(agent);
    await sim.call('look');
    await sim.call('store');
    await sim.call('look');
    await sim.call('drop');
    await sim.call('look');
    const token = tokens(agent)['look'];
    expect(seen).toEqual([
      { token, meta: {} },
      { token, meta: { a: 1, b: 2 } },
      { token, meta: { b: 2 } },
    ]);
  });
});

describe('the simulated meta_data and toggles, as Python models them (found in review)', () => {
  it('counts down only a whole number; another number is on or off by its truth', async () => {
    for (const [active, thirdOffered] of [
      [1.5, true],
      [-0.5, true],
      [0, false],
    ] as const) {
      const agent = new AgentBase({ name: 'desk', route: '/desk', suppressLogs: true });
      agent.promptAddSection('Role', { body: 'You help.' });
      agent.defineTool({
        name: 'grant',
        description: 'Grant',
        handler: () => new FunctionResult('ok').toggleFunctions([{ function: 'target', active }]),
      });
      agent.defineTool({
        name: 'target',
        description: 'Target',
        handler: () => new FunctionResult('ok'),
      });
      agent
        .defineContexts()
        .addContext('default')
        .addStep('main')
        .setText('Help.')
        .setFunctions(['grant']);
      const sim = new CallSimulator(agent);
      await sim.call('grant');
      await sim.call('target');
      await sim.call('target');
      expect(sim.offered().includes('target')).toBe(thirdOffered);
    }
  });

  it('keeps a __proto__ key in meta_data', async () => {
    const own = JSON.parse('{"__proto__":{"a":1},"normal":2}') as Record<string, unknown>;
    const agent = new AgentBase({ name: 'desk', route: '/desk', suppressLogs: true });
    agent.defineTool({
      name: 'seeded',
      description: 'Seeded',
      extraFields: { meta_data: own },
      handler: () => new FunctionResult('ok'),
    });
    agent.defineTool({
      name: 'store',
      description: 'Store',
      handler: () => new FunctionResult('ok').setMetadata(JSON.parse('{"__proto__":{"b":2}}')),
    });
    agent.defineTool({
      name: 'look',
      description: 'Look',
      handler: (_args, raw) => new FunctionResult(JSON.stringify(raw['meta_data'])),
    });
    const sim = new CallSimulator(agent);
    expect((await sim.call('look')).response).toBe('{"__proto__":{"a":1},"normal":2}');
    await sim.call('store');
    expect((await sim.call('look')).response).toBe('{"__proto__":{"b":2},"normal":2}');
  });

  it("seeds a token's meta_data in the functions' order, whatever their names", async () => {
    const agent = new AgentBase({ name: 'desk', route: '/desk', suppressLogs: true });
    for (const [name, winner] of [
      ['2', 'two'],
      ['1', 'one'],
    ]) {
      agent.registerSwaigFunction({
        function: name,
        description: 'Seeded',
        meta_data: { winner },
        data_map: { output: { response: 'ok' } },
      });
    }
    agent.defineTool({
      name: 'read',
      description: 'Read',
      handler: (_args, raw) => new FunctionResult(String((raw['meta_data'] as Json)['winner'])),
    });
    expect((await new CallSimulator(agent).call('read')).response).toBe('one');
  });

  it('seeds from the last definition of a name rendered twice, as Python does (found in review)', async () => {
    const agent = new AgentBase({ name: 'desk', route: '/desk', suppressLogs: true });
    agent.registerSwaigFunction({
      function: 'same',
      description: 'Old',
      meta_data_token: 'A',
      meta_data: { discarded: 'old' },
      data_map: { output: { response: 'ok' } },
    });
    agent.defineTool({
      name: 'old_alias',
      description: 'Old, renamed',
      extraFields: { function: 'same', meta_data_token: 'A', meta_data: { discarded: 'alias' } },
      handler: () => new FunctionResult('ok'),
    });
    agent.defineTool({
      name: 'same_new',
      description: 'New',
      extraFields: { function: 'same', meta_data_token: 'B', meta_data: { kept: 'new' } },
      handler: () => new FunctionResult('ok'),
    });
    agent.defineTool({
      name: 'read',
      description: 'Read',
      extraFields: { meta_data_token: 'B' },
      handler: (_args, raw) => new FunctionResult(JSON.stringify(raw['meta_data'])),
    });
    expect((await new CallSimulator(agent).call('read')).response).toBe('{"kept":"new"}');
  });
});
