# W8 protocol contract

This is the frozen local contract for the W8 advisory runtime. Source of truth is `verdict2-sidecar/src/lib.rs`, `verdict2-broker/broker.mjs` and `verdict2-mcp/bridge.mjs`.

## Transport

- MCP client ↔ broker: one JSON line per request over a user-owned Unix socket.
- Broker ↔ sidecar: one JSON line per request over stdin/stdout.
- The broker owns the sidecar process and serializes requests. A client never loads weights directly.

## Request

```jsonc
{
  "id": "uuid",                 // required; echoed back
  "state": "...",               // context, truncated to 512 tokens by serializer
  "qdef": {
    "type": "choice",           // choice | score | noul
    "instructions": "...",
    "criteria": {"opt_a": "text", "opt_b": "text"}
  },
  "op": "infer",                // optional: infer | ping | shutdown
  "qid": "...",                 // optional telemetry correlation
  "request_class": "..."        // optional telemetry class
}
```

For `choice`, object key order is option order and `choice` is a zero-based index into that order. For `score`, `criteria` is a non-empty array of scalars. For `noul`, `criteria` is an optional object with `false`/`true` scalar values.

## Response

```jsonc
{
  "id": "...", "ok": true,
  "choice": 0,
  "raw_seq_len": 82, "seq_len": 82, "marker_count": 3,
  "raw_state_len": 19, "state_len": 19, "state_truncated": false,
  "serialize_ms": 0.84, "infer_ms": 36.2, "latency_ms": 37.1,
  "broker_queue_ms": 0, "broker_total_ms": 37
}
```

Errors are `{id, ok:false, error}`. `op=ping` returns `{id, ok:true, op:"pong", broker_queue_ms, broker_total_ms}` with no inference.

## What the contract does not provide

- No confidence, logit, probability or calibrated utility.
- No abstain head; abstention is policy/transport behavior.
- No free-form arguments or tool execution; alternatives must be pre-bound.
- No evidence selection, multi-label output or span extraction.

## Operational invariants

- Request payloads are not written to broker JSON logs; only bounded error codes and timings are.
- `state_truncated=true` means the model may not have seen the whole context.
- A timeout, invalid output or zero candidates must become abstain/escalate, never a guessed `choice`.
- The runtime is advisory; no production rollout or collection is enabled by this repository.
