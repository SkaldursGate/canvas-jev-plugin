// jev-decide against a stand-in relay.fetch, with response bodies shaped like the DigitalOcean and
// OpenRouter System One documentation's examples.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { buildRequest, execute, readAnswer, usageRecord } from '../jev-decide/node.js';

const BASE = { baseUrl: 'https://inference.do-ai.run/', model: 'typesafe-jev-1.13.0', apiKeySecret: 'JEV_KEY', questionType: 'choice', instructions: 'What is the sentiment of the review?' };
const CHOICE = { ...BASE, question: 'sentiment', criteria: [{ value: 'positive', description: 'the reviewer liked it' }, { value: 'negative', description: 'the reviewer did not' }, { value: 'mixed' }] };
const input = (...texts) => ({ in: texts.map((content) => ({ contentType: 'text/plain', content, contentEncoding: 'utf8' })) });

// What the relay's relay.fetch would answer; records each call.
function relayAnswering(status, body) {
  const calls = [];
  return {
    calls,
    relay: { fetch: async (url, init) => { calls.push({ url, init }); return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }); } },
  };
}

const DO_CHOICE = { model: 'typesafe-jev-1.13.0', answers: { sentiment: { type: 'choice', choice: 'mixed', probabilities: { mixed: 1, negative: 0, positive: 0 }, confidence: 1 } }, usage: { input_tokens: 349, output_tokens: 39 } };

test('a choice question: the request the relay is asked to send, and the answer on out', async () => {
  const { calls, relay } = relayAnswering(200, DO_CHOICE);
  const result = await execute({ id: 'n', config: CHOICE }, { inputsByPort: input('Great food, slow service.') }, { attempt: 1, relay });

  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(url, 'https://inference.do-ai.run/v1/systemone');
  assert.equal(init.method, 'POST');
  assert.deepEqual(init.auth, { secret: 'JEV_KEY' }, 'the relay adds the key; the plugin only names the secret');
  assert.equal(Object.keys(init.headers).some((h) => h.toLowerCase() === 'authorization'), false);
  assert.deepEqual(JSON.parse(init.body), {
    model: 'typesafe-jev-1.13.0',
    state: 'Great food, slow service.',
    questions: { sentiment: { type: 'choice', instructions: 'What is the sentiment of the review?', criteria: { positive: 'the reviewer liked it', negative: 'the reviewer did not', mixed: 'mixed' } } },
  });

  assert.deepEqual(Object.keys(result.ports), ['out']);
  assert.deepEqual(JSON.parse(result.ports.out[0].content), { question: 'sentiment', type: 'choice', value: 'mixed', confidence: 1, probabilities: { mixed: 1, negative: 0, positive: 0 } });
  assert.equal(result.ports.out[0].contentType, 'application/json');
  assert.equal(typeof result.timings.durationMs, 'number');
});

test('usage is what the provider reported, under the model asked for', async () => {
  const { relay } = relayAnswering(200, { ...DO_CHOICE, model: 'typesafe-jev-1.13.0-20260917' });
  const result = await execute({ id: 'n', config: CHOICE }, { inputsByPort: input('x') }, { relay });
  const [record] = result.usage;
  assert.deepEqual(record.agentIdentity, { group: 'typesafe-api', model: 'typesafe-jev-1.13.0' });
  assert.deepEqual([record.input, record.output, record.fidelity, record.cost], [{ total: 349 }, { tokens: 39 }, 'reported', undefined]);
});

test('OpenRouter: its reported cost is kept, and nothing is computed', () => {
  const body = { id: 'gen-dec-1', model: 'typesafe/jev-1.13-20260917', provider: 'TypeSafe', answers: {}, usage: { input_tokens: 476, output_tokens: 70, cost: 0.000019992, is_byok: false } };
  const record = usageRecord({ model: 'typesafe/jev-1.13' }, body, 12.4);
  assert.deepEqual(record, {
    agentIdentity: { group: 'typesafe-api', model: 'typesafe/jev-1.13' },
    durationMs: 12,
    fidelity: 'reported',
    adapterVersion: '0.1.0',
    input: { total: 476 },
    output: { tokens: 70 },
    cost: { basis: 'reported', amount: 0.000019992, currency: 'USD' },
  });
  assert.deepEqual(usageRecord({ model: 'm' }, { answers: {} }, 5), { agentIdentity: { group: 'typesafe-api', model: 'm' }, durationMs: 5, fidelity: 'unavailable', adapterVersion: '0.1.0' }, 'no usage reported is unavailable, never zero');
});

test('a score question sends the levels lowest first and returns the score with its legend', async () => {
  const config = { ...BASE, question: 'urgency', questionType: 'score', instructions: 'How urgent is this ticket?', criteria: [{ value: 'low' }, { value: 'medium', description: 'within the week' }, { value: 'high' }] };
  assert.deepEqual(buildRequest(config, input('x')).questions.urgency.criteria, ['low', { label: 'medium', description: 'within the week' }, 'high']);
  const body = { answers: { urgency: { type: 'score', score: 1.32, legend: { 0: 'low', 1: 'medium', 2: 'high' }, probabilities: { 0: 0, 1: 0.68, 2: 0.32 }, confidence: 0.52 } }, usage: { input_tokens: 307, output_tokens: 17 } };
  assert.deepEqual(readAnswer(config, body), { port: 'out', answer: { question: 'urgency', type: 'score', value: 1.32, confidence: 0.52, probabilities: body.answers.urgency.probabilities, legend: body.answers.urgency.legend } });
});

test('a noul question sends no criteria; without a reported confidence it is unsure only under a threshold', () => {
  const config = { ...BASE, question: 'needs_followup', questionType: 'noul', instructions: 'The customer expects a reply.', criteria: [{ value: 'ignored' }] };
  assert.deepEqual(buildRequest(config, input('x')).questions.needs_followup, { type: 'noul', instructions: 'The customer expects a reply.' });
  const body = { answers: { needs_followup: { type: 'noul', noul: 0.68 } } };
  assert.deepEqual(readAnswer(config, body), { port: 'out', answer: { question: 'needs_followup', type: 'noul', value: 0.68 } });
  assert.equal(readAnswer({ ...config, minConfidence: 0.5 }, body).port, 'unsure', 'a confidence never reported cannot meet a threshold');
});

test('minConfidence routes a low-confidence answer to unsure, and a refusal always', async () => {
  const low = { ...DO_CHOICE, answers: { sentiment: { ...DO_CHOICE.answers.sentiment, confidence: 0.4 } } };
  const { relay } = relayAnswering(200, low);
  const result = await execute({ id: 'n', config: { ...CHOICE, minConfidence: 0.7 } }, { inputsByPort: input('x') }, { relay });
  assert.deepEqual(Object.keys(result.ports), ['unsure']);
  assert.equal(JSON.parse(result.ports.unsure[0].content).confidence, 0.4);

  const refused = relayAnswering(200, { answers: { sentiment: { type: 'refusal' } }, usage: { input_tokens: 10, output_tokens: 0 } });
  const r2 = await execute({ id: 'n', config: CHOICE }, { inputsByPort: input('x') }, { relay: refused.relay });
  assert.deepEqual(JSON.parse(r2.ports.unsure[0].content), { question: 'sentiment', type: 'refusal' });
  assert.equal(r2.usage[0].input.total, 10, 'a refused question was still billed');
});

test('state: the newest item by default, every item in order when flattened', () => {
  const inputs = { a: [{ content: 'first' }], b: [{ content: 'second' }, { content: 'third' }] };
  assert.equal(buildRequest(CHOICE, inputs).state, 'third');
  assert.deepEqual(buildRequest({ ...CHOICE, state: 'flattened' }, inputs).state, ['first', 'second', 'third']);
});

test('an error status is named by code, without the provider\'s text', async () => {
  for (const [status, code] of [[400, 'jev-bad-request'], [401, 'jev-unauthorized'], [413, 'jev-too-large'], [429, 'jev-rate-limited'], [502, 'jev-provider-error'], [418, 'jev-http-error']]) {
    const { relay } = relayAnswering(status, { error: { code: status, message: 'echo of the request: secret customer text' } });
    await assert.rejects(execute({ id: 'n', config: CHOICE }, { inputsByPort: input('x') }, { relay }), (error) => {
      assert.equal(error.code, code);
      assert.equal(error.message.includes('customer'), false);
      return true;
    });
  }
});

test('a malformed or mismatched answer is refused by code', async () => {
  for (const [body, code] of [
    ['not json', 'jev-response-invalid'],
    [{ answers: {} }, 'jev-response-invalid'],
    [{ answers: { sentiment: { type: 'score', score: 1 } } }, 'jev-response-invalid'],
    [{ answers: { sentiment: { type: 'choice' } } }, 'jev-response-invalid'],
  ]) {
    const { relay } = relayAnswering(200, body);
    await assert.rejects(execute({ id: 'n', config: CHOICE }, { inputsByPort: input('x') }, { relay }), { code });
  }
});

test('configuration and input problems are refused before any request', async () => {
  const { calls, relay } = relayAnswering(200, DO_CHOICE);
  const cases = [
    [{ ...CHOICE, criteria: [] }, input('x'), 'jev-config-invalid'],
    [{ ...CHOICE, criteria: [{ value: 'a' }, { value: 'a' }] }, input('x'), 'jev-config-invalid'],
    [{ ...CHOICE, questionType: 'box' }, input('x'), 'jev-config-invalid'],
    [{ ...CHOICE, question: 'has space' }, input('x'), 'jev-config-invalid'],
    [{ ...CHOICE, apiKeySecret: '' }, input('x'), 'jev-config-invalid'],
    [CHOICE, {}, 'jev-input-missing'],
    [CHOICE, { in: [{ content: 'AAAA', contentEncoding: 'base64' }] }, 'jev-input-binary'],
  ];
  for (const [config, inputsByPort, code] of cases) {
    await assert.rejects(execute({ id: 'n', config }, { inputsByPort }, { relay }), { code });
  }
  await assert.rejects(execute({ id: 'n', config: CHOICE }, { inputsByPort: input('x') }, {}), { code: 'jev-relay-fetch-missing' });
  assert.equal(calls.length, 0);
});

test('the declaration names a sandboxed agent-family plugin whose model the relay can find', () => {
  const [plugin] = JSON.parse(readFileSync(new URL('../node-plugin.json', import.meta.url), 'utf8')).nodePlugins;
  assert.equal(plugin.sandboxed, true);
  assert.equal(plugin.sandboxSecrets, undefined, 'the key reaches the relay, never the plugin');
  assert.equal(plugin.manifest.family, 'agent');
  assert.deepEqual(plugin.manifest.modelConfig, { field: 'model', group: 'typesafe-api' });
  assert.equal(plugin.manifest.configSchema.properties.apiKeySecret['x-resourceType'], 'secret');
  assert.deepEqual(plugin.manifest.outputs.map((o) => o.port), ['out', 'unsure']);
});
