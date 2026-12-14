// jev-decide: asks TypeSafe AI's Jev decision model one question about a node's input, through
// the System One API (POST <baseUrl>/v1/systemone). A sandboxed (Tier 2) canvas-stack node plugin.
//
// Every request goes through `relay.fetch`, so the relay checks it against the workspace egress
// policy, logs it with the run, and adds the API key itself: this code never sees the key.
//
//   execute(node, ctx, { attempt, timeoutMs, relay }) -> { ports, usage, timings }
//
// Exported helpers are pure, for the tests.

export const PLUGIN_VERSION = '0.1.0';
export const USAGE_GROUP = 'typesafe-api';

const QUESTION_TYPES = new Set(['choice', 'score', 'noul']);
const QUESTION_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;

/** A configuration or input problem, named by code, never carrying input content. */
export class JevDecideError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'JevDecideError';
    this.code = code;
  }
}

function requireString(config, key) {
  const value = config?.[key];
  if (typeof value !== 'string' || value.trim() === '') throw new JevDecideError('jev-config-invalid', `config.${key} must be a non-empty string`);
  return value;
}

function criteriaEntries(config) {
  const raw = config.criteria;
  if (!Array.isArray(raw) || raw.length === 0) throw new JevDecideError('jev-config-invalid', `config.criteria must list at least one entry for a ${config.questionType} question`);
  return raw.map((entry, index) => {
    if (typeof entry?.value !== 'string' || entry.value.trim() === '') throw new JevDecideError('jev-config-invalid', `config.criteria[${index}].value must be a non-empty string`);
    if (entry.description !== undefined && typeof entry.description !== 'string') throw new JevDecideError('jev-config-invalid', `config.criteria[${index}].description must be a string`);
    return { value: entry.value, description: entry.description?.trim() || undefined };
  });
}

/** The one question this node asks, in the API's shape. */
export function buildQuestion(config) {
  const type = config?.questionType ?? 'choice';
  if (!QUESTION_TYPES.has(type)) throw new JevDecideError('jev-config-invalid', 'config.questionType must be choice, score or noul');
  const question = { type, instructions: requireString(config, 'instructions') };
  if (type === 'choice') {
    const entries = criteriaEntries({ ...config, questionType: type });
    if (new Set(entries.map((e) => e.value)).size !== entries.length) throw new JevDecideError('jev-config-invalid', 'config.criteria values must be unique');
    // Each allowed answer, with when it applies.
    question.criteria = Object.fromEntries(entries.map((e) => [e.value, e.description ?? e.value]));
  } else if (type === 'score') {
    // Levels, lowest first: a label alone, or a label with its description.
    question.criteria = criteriaEntries({ ...config, questionType: type }).map((e) => (e.description ? { label: e.value, description: e.description } : e.value));
  }
  return question;
}

function textItems(items, port) {
  return (items ?? []).map((item) => {
    if (item?.contentEncoding === 'base64') throw new JevDecideError('jev-input-binary', `an item on input port "${port}" is binary; jev-decide sends text only`);
    return String(item?.content ?? '');
  });
}

/** What the model decides about: the last arrival's text, or every arrival's text in order. */
export function buildState(config, inputsByPort) {
  const texts = Object.entries(inputsByPort ?? {}).flatMap(([port, items]) => textItems(items, port));
  if (texts.length === 0) throw new JevDecideError('jev-input-missing', 'the node received no input to decide about');
  return (config?.state ?? 'last') === 'flattened' ? texts : texts[texts.length - 1];
}

export function questionName(config) {
  const name = config?.question ?? 'decision';
  if (typeof name !== 'string' || !QUESTION_NAME.test(name)) throw new JevDecideError('jev-config-invalid', 'config.question must be a name of letters, digits and underscores, starting with a letter');
  return name;
}

/** The request body for POST /v1/systemone. */
export function buildRequest(config, inputsByPort) {
  return {
    model: requireString(config, 'model'),
    state: buildState(config, inputsByPort),
    questions: { [questionName(config)]: buildQuestion(config) },
  };
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * The node's answer from the response body: `{ port, answer }`. The port is `unsure` for a refusal,
 * or when minConfidence is set and the answer's confidence is lower or was not reported.
 */
export function readAnswer(config, body) {
  const name = questionName(config);
  const raw = body?.answers?.[name];
  if (!raw || typeof raw !== 'object') throw new JevDecideError('jev-response-invalid', `the response has no answer for question "${name}"`);
  if (raw.type === 'refusal') return { port: 'unsure', answer: { question: name, type: 'refusal' } };
  const expected = config?.questionType ?? 'choice';
  if (raw.type !== expected) throw new JevDecideError('jev-response-invalid', `the answer to "${name}" has type "${String(raw.type).slice(0, 20)}", not "${expected}"`);
  const value = expected === 'choice' ? raw.choice : finiteNumber(raw[expected]);
  if (expected === 'choice' ? typeof value !== 'string' : value === undefined) throw new JevDecideError('jev-response-invalid', `the answer to "${name}" carries no ${expected} value`);

  const answer = { question: name, type: expected, value };
  const confidence = finiteNumber(raw.confidence);
  if (confidence !== undefined) answer.confidence = confidence;
  if (raw.probabilities && typeof raw.probabilities === 'object') answer.probabilities = raw.probabilities;
  if (expected === 'score' && raw.legend && typeof raw.legend === 'object') answer.legend = raw.legend;

  const min = finiteNumber(config?.minConfidence);
  // An answer whose confidence was not reported cannot be shown to meet a threshold.
  const unsure = min !== undefined && (confidence === undefined || confidence < min);
  return { port: unsure ? 'unsure' : 'out', answer };
}

/**
 * One usage record, numbers as the provider reported them. The model is the one asked for, not the
 * one the response names. OpenRouter's `cost` is in its credits, which are US dollars.
 */
export function usageRecord(config, body, durationMs) {
  const usage = body?.usage;
  const inputTokens = Number.isInteger(usage?.input_tokens) && usage.input_tokens >= 0 ? usage.input_tokens : undefined;
  const outputTokens = Number.isInteger(usage?.output_tokens) && usage.output_tokens >= 0 ? usage.output_tokens : undefined;
  const reported = inputTokens !== undefined;
  const record = {
    agentIdentity: { group: USAGE_GROUP, model: config.model },
    durationMs: Math.max(0, Math.round(durationMs)),
    fidelity: reported ? 'reported' : 'unavailable',
    adapterVersion: PLUGIN_VERSION,
  };
  if (reported) record.input = { total: inputTokens };
  if (outputTokens !== undefined) record.output = { tokens: outputTokens };
  const cost = finiteNumber(usage?.cost);
  if (cost !== undefined && cost >= 0) record.cost = { basis: 'reported', amount: cost, currency: 'USD' };
  return record;
}

const STATUS_CODES = { 400: 'jev-bad-request', 401: 'jev-unauthorized', 402: 'jev-payment-required', 403: 'jev-forbidden', 404: 'jev-not-found', 413: 'jev-too-large', 429: 'jev-rate-limited' };

/** A failed call, named by status only: a provider's error text can echo the request. */
export function statusError(status) {
  const code = STATUS_CODES[status] ?? (status >= 500 ? 'jev-provider-error' : 'jev-http-error');
  return new JevDecideError(code, `the System One API answered HTTP ${status}`);
}

export function endpointFor(baseUrl) {
  return `${baseUrl.replace(/\/+$/, '')}/v1/systemone`;
}

export async function execute(node, ctx, { relay } = {}) {
  const startedAt = new Date();
  const config = node?.config ?? {};
  if (typeof relay?.fetch !== 'function') throw new JevDecideError('jev-relay-fetch-missing', 'this relay does not offer relay.fetch; jev-decide needs a canvas-relay released after 2.0.1');
  const baseUrl = requireString(config, 'baseUrl');
  const apiKeySecret = requireString(config, 'apiKeySecret');
  const request = buildRequest(config, ctx?.inputsByPort);

  const response = await relay.fetch(endpointFor(baseUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(request),
    auth: { secret: apiKeySecret },
  });
  if (!response.ok) throw statusError(response.status);
  let body;
  try {
    body = JSON.parse(await response.text());
  } catch {
    throw new JevDecideError('jev-response-invalid', 'the System One API answered with a body that is not JSON');
  }

  const endedAt = new Date();
  const durationMs = endedAt - startedAt;
  const { port, answer } = readAnswer(config, body);
  return {
    ports: { [port]: [{ contentType: 'application/json', content: JSON.stringify(answer) }] },
    usage: [usageRecord(config, body, durationMs)],
    timings: { startedAt: startedAt.toISOString(), endedAt: endedAt.toISOString(), durationMs },
  };
}
