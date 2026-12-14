// jev-decide inside a real canvas-relay: its manifest against the relay's schema, a real sandboxed
// firing through relay.fetch to a local server, the egress log line, the usage record against the
// records schema, and the model found by the migration drill. Runs only when CANVAS_RELAY_DIR
// names a canvas-relay checkout; skipped otherwise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const RELAY = process.env.CANVAS_RELAY_DIR ? resolve(process.env.CANVAS_RELAY_DIR) : undefined;
const skip = RELAY ? false : 'set CANVAS_RELAY_DIR to a canvas-relay checkout to run';
const relayModule = (rel) => import(pathToFileURL(join(RELAY, rel)).href);

const PLUGIN = JSON.parse(readFileSync(new URL('../node-plugin.json', import.meta.url), 'utf8')).nodePlugins[0];
const ENTRY = fileURLToPath(new URL('../jev-decide/node.js', import.meta.url));

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'jev-decide-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function systemOneServer(t) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ url: req.url, authorization: req.headers.authorization, body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        model: 'typesafe-jev-1.13.0',
        answers: { team: { type: 'choice', choice: 'billing', probabilities: { billing: 0.9, technical: 0.1 }, confidence: 0.85 } },
        usage: { input_tokens: 120, output_tokens: 9 },
      }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); return new Promise((r) => server.close(r)); });
  return { base: `http://127.0.0.1:${server.address().port}`, seen };
}

test('the manifest passes the relay\'s own validation, and its model is found by the drill', { skip }, async () => {
  const { validateNodeManifest, describeManifestErrors } = await relayModule('src/nodes/node-manifest-validation.js');
  const validation = validateNodeManifest(PLUGIN.manifest);
  assert.equal(validation.ok, true, validation.ok ? '' : describeManifestErrors(validation.errors));

  const { DEFAULT_MODEL_NODE_TYPES, modelNodeTypesFromManifests } = await relayModule('src/nodes/model-node-types.js');
  const { buildDrillCandidate } = await relayModule('src/model-lifecycle/drill-candidate.js');
  const modelNodeTypes = new Map([...DEFAULT_MODEL_NODE_TYPES, ...modelNodeTypesFromManifests([PLUGIN.manifest])]);
  const pipeline = { nodes: [{ id: 'triage', type: 'jev-decide', config: { model: 'typesafe-jev-1.13.0' } }] };
  const { changes } = buildDrillCandidate(pipeline, { from: 'typesafe-jev-1.13.0', to: 'typesafe-jev-1.14.0', modelNodeTypes });
  assert.deepEqual(changes, [{ nodeId: 'triage', via: 'node', before: 'typesafe-jev-1.13.0', after: 'typesafe-jev-1.14.0' }]);
});

test('a real sandboxed firing: the relay sends the key, logs the call, and returns a valid usage record', { skip }, async (t) => {
  const server = await systemOneServer(t);
  const { createSandboxedNodePlugin } = await relayModule('src/nodes/node-plugin-sandbox.js');
  const { appendItem, appendBinaryItem } = await relayModule('src/context/context-helpers.js');
  const { createEgressLog } = await relayModule('src/outbound/egress-log.js');
  const { createEgressGuard } = await relayModule('src/worker/firing-egress.js');

  const logDir = join(scratch(t), 'egress');
  const guard = createEgressGuard({ workspaceRoot: scratch(t), log: createEgressLog({ directory: logDir }), warn: () => {} });
  const plugin = createSandboxedNodePlugin({ type: 'jev-decide', entryPath: ENTRY, manifest: PLUGIN.manifest, secretNames: [], resolveSecretValue: () => undefined });
  t.after(() => plugin.close());

  const node = {
    id: 'triage',
    type: 'jev-decide',
    config: { baseUrl: server.base, model: 'typesafe-jev-1.13.0', apiKeySecret: 'JEV_KEY', question: 'team', questionType: 'choice', instructions: 'Which team handles this ticket?', criteria: [{ value: 'billing' }, { value: 'technical' }] },
  };
  const ctx = { inputsByPort: { in: [{ id: 'i1', contentType: 'text/plain', content: 'I was charged twice.' }] }, secrets: (name) => (name === 'JEV_KEY' ? 'sk-jev-test' : undefined) };
  const egress = guard.openFiring({ node, runId: 'run-1', attempt: 1 });
  const result = await plugin.execute(node, ctx, { attempt: 1, timeoutMs: 20_000 }, { appendItem, appendBinaryItem, egress });

  assert.deepEqual(server.seen.map((s) => [s.url, s.authorization, s.body.state]), [['/v1/systemone', 'Bearer sk-jev-test', 'I was charged twice.']]);
  const [item] = result.ports.out;
  assert.equal(JSON.parse(item.content).value, 'billing');
  assert.equal(JSON.parse(item.content).confidence, 0.85);

  const lines = readdirSync(logDir).flatMap((f) => readFileSync(join(logDir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
  assert.deepEqual(lines.map((l) => [l.runId, l.nodeId, l.path, l.decision, l.status]), [['run-1', 'triage', 'model', 'sent', 200]]);
  assert.equal(JSON.stringify(lines).includes('sk-jev-test'), false);

  const require = createRequire(join(RELAY, 'package.json'));
  const { Ajv2020 } = require('ajv/dist/2020.js');
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  require('ajv-formats')(ajv);
  const records = JSON.parse(readFileSync(join(RELAY, 'schemas', 'records.schema.json'), 'utf8'));
  ajv.addSchema(records);
  const validate = ajv.getSchema(`${records.$id}#/$defs/UsageRecord`);
  for (const record of result.usage) assert.equal(validate(record), true, JSON.stringify(validate.errors));
  assert.ok(existsSync(ENTRY));
});
