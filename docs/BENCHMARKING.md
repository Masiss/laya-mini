# Benchmarking evidence

The public README quotes only measurements present in the repository receipts. All numbers were collected on the author's laptop and are historical observations, not deployment guarantees.

## Included receipts

- `verdict2-sidecar/benchmarks/20261003/SHA256SUMS`
- `verdict2-sidecar/benchmarks/20261003/sidecar-audit-20261003.md`
- `verdict2-sidecar/benchmarks/20261003/sidecar-memory-audit-default.json`
- `verdict2-sidecar/benchmarks/20261003/sidecar-memory-audit-cap128.json`
- `verdict2-sidecar/benchmarks/20261003/sidecar-memory-audit-cacheoff.json`

## Quoted results

- DEV800 Rust E2E quality: 632/800 (79.0%), frozen W8 path; TEST not used.
- Six-thread CPU incumbent: 0.9593–0.9730 CPU-s/request, E2E average 204.09–212.25 ms.
- Experimental five-thread profile: 0.8006–0.8217 CPU-s/request, E2E average 183.30–192.94 ms, p95 353.27–389.41 ms, peak RSS about 772 MiB.
- Default vs `V2_CACHE_CAP=128`: peak RSS 732,840–779,316 KiB vs 629,232–630,248 KiB; all four runs 632/800.
- Three synthetic concurrent MCP clients: one shared sidecar process; cold queue 263–323 ms, warm queue 0–52 ms.

## Not established

- DEV800 is a project development set, not a blind test or an established public leaderboard. No external/hosted competitor has a verified score on the same 800 records and protocol, so the published 79.0% is not a market-wide ranking.
- The DEV800 corpus itself is not distributed in this repository; the checked-in artifacts contain benchmark receipts, not the 800 input records.
- No labeled coding-agent outcome evaluation.
- No production traffic, canary, rollout or external service.
- No claim that the model is calibrated, safe for irreversible actions, or a general decision model.
- No GPU/energy comparison sufficient to recommend GPU inference.
