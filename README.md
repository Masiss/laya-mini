# Verdict2 W8

A small, local CPU-only advisory decision runtime for coding agents. Verdict2 receives a state description, a question and a finite set of named alternatives; a local W8 quantized model selects one alternative. It is designed to be called as an MCP tool by Pi, Claude Code or Codex without sending the request to a hosted API.

**Status:** local advisory runtime. It is not a production service, not a calibrated decision model, and not a General Decision Model. No collection is enabled by this repository.

## Problem

Coding agents often need a cheap, repeatable "choose one of these options" signal that stays on the developer's machine. A hosted model would leak working context and add network latency; loading a model separately in every agent would duplicate memory. Verdict2 separates the decision interface from the runtime:

- one MCP bridge per client;
- one local broker owning one sidecar process and a bounded serial queue;
- one Rust sidecar speaking newline-delimited JSON over stdin/stdout;
- one W8 INT8 model executed on CPU through OpenVINO.

The output is an option index, not a probability. The caller remains responsible for policy, safety and execution.

## Architecture

```
Pi / Claude Code / Codex
        | MCP stdio
verdict2-mcp/bridge.mjs        verdict_decide tool
        | Unix socket (0600)
verdict2-broker/broker.mjs     queue, timeout, lifecycle, JSON telemetry
        | stdin/stdout JSON
verdict2-dist/bin/verdict2     packaged Rust sidecar
        |
verdict2-sidecar/src/lib.rs    serialization, option rendering, inference
        |
OpenVINO CPU + W8 model        external model artifact (not in this repo)
```

The controller integration in `verdict2-controller/` is an optional Pi-side layer. It has three modes: `off` (default), `shadow` (observe only) and `guarded` (requires explicit policy and authorization). `off` registers nothing and needs no model.

### Decision contract

A request contains:

- `state`: context text, truncated to 512 tokens by the model serializer;
- `qdef`: a typed question definition (`choice`, `score` or `noul`) and ordered alternatives;
- `op`: `infer`, `ping` or `shutdown`;
- optional `id`, `qid`, `request_class` for correlation and bounded telemetry.

A successful response contains `choice` (zero-based index), option markers, token/length diagnostics and timing fields (`serialize_ms`, `infer_ms`, `latency_ms`, `broker_queue_ms`, `broker_total_ms`). It deliberately contains **no confidence, logits or probability**. `op=ping` returns `pong` without inference. See [docs/W8_CONTRACT.md](docs/W8_CONTRACT.md).

## CPU inference and resource behavior

The published runtime uses W8 INT8_ASYM weights with CPU DQ32. The model artifact is not redistributed here: place a licensed model/tokenizer and the matching OpenVINO runtime libraries on the host and point the environment variables at them.

Historical measurements on the author's laptop (i7-12700H), reported in `verdict2-sidecar/benchmarks/`, are **observations, not guarantees**:

- DEV800 E2E accuracy: **632/800 (79.0%)** for the W8 Rust path; DEV-set result (TEST was not used).
- Six-thread CPU incumbent: **0.9593–0.9730 CPU-s/request**, E2E average **204.09–212.25 ms**.
- Experimental five-thread profile: **0.8006–0.8217 CPU-s/request**, E2E average **183.30–192.94 ms**, p95 **353.27–389.41 ms**, peak RSS about **772 MiB**.
- RAM-constrained `V2_CACHE_CAP=128`: peak RSS **629,232–630,248 KiB** vs default **732,840–779,316 KiB**, with higher latency; all four runs still scored 632/800.
- Three synthetic concurrent MCP clients shared one sidecar process: cold queue **263–323 ms**, warm queue **0–52 ms**. This tests transport, not decision quality.

DEV800 is a fixed, project-owned 800-record decision/serialization benchmark and a useful common yardstick for controlled candidate comparisons. Such comparisons require the same records, input contract, option mapping and scoring. No external or hosted competitor has a verified score on this same cohort, so 79.0% is a project baseline—not a market-wide ranking. The DEV800 corpus itself is not distributed in this repository.

The broker loads the model on first request and can release the child after `V2_IDLE_SECONDS`; 600 seconds is an initial policy, not a measured optimum. Compiled-model disk cache and in-process runtime cache are separate mechanisms.

## Integration

### MCP tool

`verdict2-mcp/bridge.mjs` exposes `verdict_decide`. Build/install its Node dependencies with `npm ci` inside `verdict2-mcp/`, then register the bridge with an MCP-capable agent. The bridge never loads weights itself.

Example arguments:

```json
{
  "state": "A dependency upgrade made one unit test fail. No source files were changed.",
  "question": "What should I do first?",
  "options": [
    {"id": "inspect", "text": "Inspect the failed test output and dependency changelog"},
    {"id": "edit", "text": "Edit source code without inspecting the failure"}
  ]
}
```

### Optional broker unit

`verdict2-mcp/verdict2-broker.service` is a generic user-unit template using `%h/.local/share/verdict2`. It does not enable or start anything. Installing it is not deployment; collection must stay off and guarded execution must not be enabled without separate authorization.

### Environment

| Variable | Meaning |
|---|---|
| `V2_SIDECAR` | path to the packaged or built `verdict2` binary |
| `V2_MODEL` | path to the model XML/config |
| `V2_TOKENIZER` | path to the tokenizer |
| `V2_DEVICE` | `CPU` for this profile |
| `V2_INFERENCE_THREADS` | experimental thread override; default 6 |
| `V2_CPUSET` | optional CPU affinity for the broker/sidecar |
| `V2_IDLE_SECONDS` | child-model release delay |
| `V2_CACHE_CAP` | optional runtime cache capacity cap |
| `LD_LIBRARY_PATH` | path to the matching OpenVINO libraries |

## Tests and reproducibility

Run from the repository root:

```bash
node --test verdict2-broker/test.mjs                 # fake sidecar, no model loaded
(cd verdict2-mcp && npm ci && npm test)               # MCP contract, fake socket
node --test verdict2-controller/tests/core.test.mjs \
           verdict2-controller/tests/spike.test.mjs \
           verdict2-controller/adapters/pi/config-loader.test.mjs
cd verdict2-sidecar && cargo build --release          # see docs/BUILD.md for OpenVINO env vars
```

`verdict2-controller/tests/live-transport.test.mjs` is opt-in with `V2_LIVE=1` and needs a running isolated broker. Do not run it against a shared or production runtime.

Raw benchmark receipts and SHA256 sums are under `verdict2-sidecar/benchmarks/20261003/`. The numbers above come from those receipts and the historical resource report; they are not reproduced by the fake-sidecar unit tests.

## Repository layout

- `verdict2-sidecar/` — Rust protocol, serialization and inference harnesses.
- `verdict2-broker/` — local shared broker, bounded queue and lifecycle.
- `verdict2-mcp/` — MCP bridge, protocol tests and service template.
- `verdict2-controller/` — core decision controller, policy engine and Pi adapter.
- `verdict2-dist/bin/verdict2` — packaged Linux binary; model/runtime libraries are supplied separately.
- `docs/` — frozen W8 contract and benchmarks.
- `research/verdict-next` branch — full Verdict Next research history; not part of `main`.

## Limitations

- The model sees at most 512 tokens and the runtime does not verify that the whole state was seen.
- `choice` is an uncalibrated index; never interpret it as probability or confidence.
- No abstain head exists. Abstention is a caller/policy decision on invalid output, timeout, error or zero candidates.
- No evidence selection, free-form argument generation, multi-label output or span extraction.
- No coding-agent outcome evaluation exists. DEV800 is a serializer/decision benchmark, not proof of useful coding decisions.
- No production rollout, canary, telemetry collection or external traffic is authorized by this repository.
- Model weights, tokenizer rights and dataset provenance must be checked by the operator before redistribution. Large weights and private research data are intentionally excluded.

Licensing for third-party components remains governed by their upstream notices; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
