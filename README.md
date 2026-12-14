# canvas-jev-plugin

A canvas-stack node plugin, `jev-decide`, that asks TypeSafe
AI's **Jev** decision model one question about a node's input, through the System One API. Jev
answers a fixed kind of question (pick one of several answers, place something on a scale, or
give the probability that a statement is true) and states how confident it is, so a pipeline can
use it as a fast, cheap first step and hand the unsure cases to a language model.

## What it connects to, and who decides

**The node sends its input to the provider you configure, and nowhere else.** Each firing makes
one `POST <baseUrl>/v1/systemone` request carrying the node's input text as `state`. Which company
receives that text, and under what agreement, is your choice of `baseUrl`: TypeSafe directly,
DigitalOcean's Serverless Inference, or OpenRouter. Check where your chosen provider processes
data before sending anything sensitive. The plugin takes no side and sends nothing elsewhere.

**The relay makes the request, not the plugin.** The plugin runs sandboxed (Tier 2) and asks the
relay to send the request through `relay.fetch`. So the request is:

- checked against your workspace's egress policy (the node's `baseUrl` host counts as declared),
- logged in the relay's egress log with the run, node and attempt, on path `model` like any
  model call, with the request body's SHA-256,
- sent with the API key added by the relay from the secret you name. The key never enters the
  plugin's process.

A sandboxed plugin can still open a network connection of its own; canvas-relay does not yet
remove network access from Tier 2 plugins. This plugin's code makes no request except through
`relay.fetch`, and it is short enough to check: [`jev-decide/node.js`](jev-decide/node.js).

## Requirements

- A canvas-relay with `relay.fetch` for node plugins, released after 2.0.1. On an older relay the
  node fails with `jev-relay-fetch-missing`.
- An API key for your provider, stored as a relay secret.
- Node.js 22 or later on the relay host.

## Installing it

1. Copy the `jev-decide/` directory into your workspace's plugin directory:
   `<workspaceRoot>/canvas-node-plugins/jev-decide/node.js`.
2. Merge [`node-plugin.json`](node-plugin.json)'s `nodePlugins` entry into your workspace's
   `canvas-resources.json`. Keep `"sandboxed": true`, and add no `sandboxSecrets`: the key goes to
   the relay, not to the plugin.
3. Store your provider's API key as a relay secret, for example `JEV_API_KEY`.
4. Restart the relay. `jev-decide` appears in the canvas palette under AI.

## Configuring a node

| Field | What it is |
| --- | --- |
| `baseUrl` | The provider's API root. The node calls `<baseUrl>/v1/systemone`. |
| `model` | The model id as your provider names it, sent as written. |
| `apiKeySecret` | The name of the secret holding the API key. |
| `question` | A short name for the question, letters, digits and underscores. Default `decision`. |
| `questionType` | `choice`, `score` or `noul`. |
| `instructions` | The question, or for `noul` the statement to judge. |
| `criteria` | For `choice`, each answer with when it applies. For `score`, the levels, lowest first. Not used for `noul`. A JSON list of `{ "value": "...", "description": "..." }`. |
| `state` | `last` sends the newest input item; `flattened` sends every input item, in order. |
| `minConfidence` | Optional, 0 to 1. An answer below it goes to the `unsure` port. |

Providers, as their documentation describes them:

| Provider | `baseUrl` | Model id example |
| --- | --- | --- |
| DigitalOcean | `https://inference.do-ai.run` | `typesafe-jev-1.13.0` |
| OpenRouter | `https://openrouter.ai/api` | `typesafe/jev-1.13` |

DigitalOcean documents a limit of 64K tokens per request, and 32K for the input plus the longest
question. A request over a provider's limit fails with the code below.

One question per node keeps the form simple and makes each node one decision. A pipeline that
needs three answers uses three nodes.

## What it outputs

On `out`, one JSON item:

```json
{ "question": "team", "type": "choice", "value": "billing", "confidence": 0.85, "probabilities": { "billing": 0.85, "technical": 0.1, "account": 0.05 } }
```

`value` is the chosen answer for `choice`, the score for `score` (a probability-weighted position
on your scale, from 0 for the first level), and the probability that the statement is true for
`noul`. A `score` answer also carries `legend`, the level for each position. `confidence` is
included only when the provider reports one; DigitalOcean's `noul` answers have none.

On `unsure`, the same item when `minConfidence` is set and the confidence is lower or missing, or
`{ "question": "...", "type": "refusal" }` when the provider declined the question. A port with
nothing connected simply ends that branch.

A `condition` node with `numberAtLeast` on field `confidence` reads the answer directly, and
`canvas-cli eval --cascade` tunes its threshold.

## Usage and cost

Each call reports one usage record under the group `typesafe-api` and the model you configured,
with the input and output tokens the provider reported. OpenRouter also reports the call's cost,
which is kept as reported. Nothing is estimated: when a provider reports no tokens, the record
says so. Your canvas shows the spend of DigitalOcean calls as unpriced until its price table lists
Jev.

`canvas-cli models drill` can swap this node's model like a built-in agent's, because the
manifest declares where the model is (`modelConfig`). `models lifecycle` checks it against the
retirement calendar under `typesafe-api`.

## Errors

A failed call is named by code, never with the provider's error text, which can echo the input:

| Code | Meaning |
| --- | --- |
| `jev-bad-request` | HTTP 400: the provider refused the request. |
| `jev-unauthorized`, `jev-forbidden` | HTTP 401 or 403: check the key and the model's availability on your plan. |
| `jev-payment-required` | HTTP 402: out of credits. |
| `jev-too-large` | HTTP 413: the input is over the provider's limit. |
| `jev-rate-limited` | HTTP 429. |
| `jev-provider-error` | HTTP 5xx. |
| `jev-response-invalid` | The answer was not JSON, or did not answer the question asked. |
| `jev-config-invalid`, `jev-input-missing`, `jev-input-binary` | Refused before any request. |
| `egress-host-not-allowed`, `plugin-fetch-*` | The relay refused the request; see its egress log. |

## Example: ticket triage

[`examples/ticket-triage/`](examples/ticket-triage/) has a pipeline where Jev picks the team for
a support ticket, and a language model decides when Jev's confidence is under 0.8, plus an eval
dataset. To find the threshold that keeps accuracy while sending the fewest tickets to the model:

```
canvas-cli eval examples/ticket-triage/pipeline.json --dataset examples/ticket-triage/dataset.jsonl --node team --cascade confident
```

In this example a refused question goes to `unsure`, which is not connected, so that run ends
without a team. Connect `unsure` where a refusal should go.

Not supported in this version: image input and `box` questions (OpenRouter only), and more than
one question per request.

## Tests

```
npm test
```

runs the plugin against a stand-in for `relay.fetch`, with answers shaped like the providers'
documented examples. With `CANVAS_RELAY_DIR` set to a canvas-relay checkout, `test/relay.test.js`
also runs the plugin in the relay's real sandbox against a local server, and checks the manifest,
the egress log line, the usage record and the migration drill against that relay.

## License

Apache-2.0. See [LICENSE](LICENSE).
