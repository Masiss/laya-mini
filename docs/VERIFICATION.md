# Verification record (clean main worktree)

All checks below were run in a fresh orphan `main` worktree containing only the published W8 source, tests and small evidence receipts. No systemd service was installed, enabled, started or restarted; collection remained off.

## Regression

| Check | Result |
|---|---|
| `node --test verdict2-broker/test.mjs` | 7 pass / 0 fail (fake sidecar) |
| `(cd verdict2-mcp && npm ci && npm test)` | 6 pass / 0 fail (fake socket) |
| `node --test verdict2-controller/tests/core.test.mjs verdict2-controller/tests/spike.test.mjs verdict2-controller/tests/live-transport.test.mjs verdict2-controller/adapters/pi/config-loader.test.mjs` | 47 pass / 0 fail / 2 opt-in live skip |
| `cargo build --release` in `verdict2-sidecar` with portable `OPENVINO_*` variables | PASS |

The two skipped tests are `V2_LIVE=1` only; they were exercised separately below.

## Isolated live smoke

A private broker was started with `XDG_RUNTIME_DIR=/tmp/verdict2-main-smoke`, a private `V2_BROKER_SOCKET`, the packaged binary from `verdict2-dist/bin/verdict2`, and a locally supplied licensed W8 model/tokenizer and OpenVINO libraries. It did **not** use the user systemd unit or any shared socket.

```
V2_LIVE=1 node --test verdict2-controller/tests/live-transport.test.mjs
2 pass / 0 fail
live_transport_ok: choice=diff_check, wall=222ms, infer=209.01ms, broker_total=218ms
second inference (warm): infer=29.31ms, broker_total=31ms
```

The broker and sidecar were terminated after the test. `systemctl --user is-active verdict2-broker.service` returned `inactive`.

## Packaging fixes made during verification

- `verdict2-sidecar/build.rs` no longer hardcodes a developer virtualenv path; it reads `OPENVINO_ROOT`, `OPENVINO_INCLUDE_DIR` and `OPENVINO_LIB_DIR`.
- Generated bindgen extern blocks are annotated with `#[link(name = "openvino_c")]` so all binary targets link reliably.
- `verdict2-mcp/test/w8-units.test.mjs` now verifies the portable service template instead of machine-specific paths.
- The capture service and collection script were not included in `main`.
- Raw memory-audit JSON receipts containing local absolute paths were excluded; the remaining audit report and checksum are included.

## Not verified here

- Production rollout, canary, external traffic, guarded execution or telemetry collection.
- Model/tokenizer redistribution rights; weights are not in this repository.
- GPU paths and non-Linux packaged binaries.
