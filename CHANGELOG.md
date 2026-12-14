# Changelog

## 0.1.0 — unreleased

- `jev-decide`: one System One question per node (`choice`, `score` or `noul`) through the relay's
  `relay.fetch`, with the API key added by the relay. Answers on `out`, low-confidence answers and
  refusals on `unsure`. One usage record per call with the provider's reported tokens, and
  OpenRouter's reported cost.
- Example: ticket triage, Jev first with a language model for unsure tickets, and an eval dataset.
