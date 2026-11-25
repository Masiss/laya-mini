# Verdict2 sidecar memory/compute audit — 2026-10-03

## Scope

Read-only audit; no source, model, or training changes.

- Runtime: `verdict2-sidecar/target/release/verdict2`
- Artifact: `verdict2-w8.xml` / `verdict2-w8.bin` (W8 INT8_ASYM, OpenVINO CPU)
- Runtime: 6 inference threads, one stream, CPU affinity `0-11`
- Workload: 160 evenly spaced real DEV rows, 40 unique-shape warmup rows, then one 160-row pass (200 requests total); no TEST
- PSS/RSS/host state was captured before spawn and after exit; raw captures are beside this report.

The final default-cache result is **568,481 KiB PSS / 572,916 KiB RSS** (**555.2 MiB PSS**), matching the earlier approximately 569 MiB baseline.

## 1. PSS breakdown

Final steady state after the 200-request pass:

| measured mapping class | PSS | share | interpretation |
| --- | ---: | ---: | --- |
| OpenVINO compiled cache/blob | 141,500 KiB / 138.2 MiB | 24.9% | Resident compiled model/weight backing. This is not merely disposable filesystem cache. |
| Anonymous heap | 312,816 KiB / 305.5 MiB | 55.0% | OpenVINO allocator arenas plus runtime graph, dynamic-shape execution buffers, scratch, and shape-cache state; `/proc` cannot split these further. |
| Anonymous private mappings | 71,324 KiB / 69.7 MiB | 12.5% | Runtime/allocator mappings and other unnamed private VMAs. |
| Shared libraries | 39,656 KiB / 38.7 MiB | 7.0% | OpenVINO CPU plugin, OpenVINO core, libc/libstdc++, executable mappings, etc. |
| Other file-backed mappings | 3,140 KiB / 3.1 MiB | 0.6% | Small executable/config/data mappings. |
| Stack + cache metadata + special mappings | 39 KiB | ~0% | Negligible. |
| **Total** | **568,481 KiB / 555.2 MiB** | **100%** | |

### Weight/cache separation check

The source model `.bin` is 150,285,076 bytes (~143.3 MiB) and contains 1,361 IR constants totalling 150,294,542 bytes. With the normal OpenVINO disk cache, the resident mapping is the compiled `.blob` at ~141.5 MiB. With `V2_COMPILE_CACHE_DIR=off`, the resident model mapping is `verdict2-w8.bin` at **139,624 KiB**, while total PSS is **573,779 KiB**.

Therefore disabling the disk cache does not remove the large resident weight/compiled-model component; it changes its file backing and increases total PSS by about 0.9%. The exact split between packed weights and serialized runtime graph is not observable from `/proc/smaps` alone.

### Growth by phase

| phase | PSS |
| --- | ---: |
| ready, before request | 135,191 KiB |
| after first request | 363,038 KiB |
| after 40 unique-shape requests | 456,870 KiB |
| after 200 total requests | 568,481 KiB |

Most request-dependent growth is anonymous heap: it reaches 312,816 KiB at the final phase, up from 30,664 KiB at ready. This is the main unresolved bucket, but it is runtime allocation/shape-cache/scratch state rather than a sidecar-owned data structure that can be safely deleted.

`V2_CACHE_CAP=128` under the same one-pass audit ended at **541,372 KiB PSS**, a reduction of **27,109 KiB / 4.8%**. The compiled-model mapping was unchanged; the reduction came mainly from anonymous heap. This is below the required tens-of-percent gate and has a latency/CPU trade-off in the existing paired measurements, so it is not selected.

## 2. Computation required per decision

The incumbent IR contains:

- **2,892 IR layers**;
- **22 `ScaledDotProductAttention` blocks**, named `attention` through `attention_21`;
- **91 `FullyConnectedCompressed` kernels** in the executed profile;
- **2 final Result outputs** only: masked option logits and the scalar correctness output;
- no intermediate hidden-state Result/output.

This artifact is therefore factually a **22-block encoder**, not a 21-block encoder. If “21-layer” was intended literally, it does not describe the current W8 artifact and should be resolved before depth work.

The 91 compressed FC kernels are consistent with four projections per encoder block plus the small output/head path. All 22 attention blocks are on the connected path to the two final results; there is no optional branch in the current graph that can be skipped per decision.

OpenVINO profiling on one real short input (sequence 124, 2 options) and one real long input (sequence 512, 4 options) showed:

| input | profiled node time | dominant work |
| --- | ---: | --- |
| seq 124 | 34.0 ms | FC 25.45 ms (74.7%); 22 attention subgraphs 3.75 ms (11.0%) |
| seq 512 | 277.7 ms | FC 138.44 ms (49.9%); 22 attention subgraphs 56.90 ms (20.5%) |

These are single warm profile samples, not a latency benchmark. They establish that every decision traverses the full encoder and that the dominant compute is the repeated compressed matrix work, with long-sequence attention becoming materially more expensive.

## 3. Early exit/adaptive depth

No artifact-only early exit is available:

- the current IR exposes only the two final results;
- no intermediate encoder outputs or exit heads exist;
- the existing depth/IR inventory contains no usable early-exit artifact for this W8 model;
- the sidecar calls one compiled model/infer request and returns the final choice.

Implementing adaptive depth would require graph surgery to expose intermediate states, a head at selected depths, calibration/training, and a new parity/quality gate. It is not a runtime-only optimization on the current artifact, so no head was trained.

## 4. Sidecar data structures, buffers, and copies

### Rust sidecar

`Built` owns five small per-request vectors: `input_ids`, `attention_mask`, `marker_pos`, `marker_mask`, and `qtype`. `infer_one` wraps them with `ov_tensor_create_from_host_ptr`, so the input tensors use the existing vector memory rather than copying the complete input into a second host buffer. The sidecar keeps one `ov_infer_request_t` and processes requests serially. The output tensor is read and freed after each request.

Per-request allocations still exist:

- JSON/request and tokenization/build vectors;
- five OpenVINO tensor/shape wrappers;
- temporary C strings for tensor names;
- one output-tensor handle.

They are small and short-lived relative to the ~300 MiB anonymous heap/runtime footprint. Reusing these wrappers/vectors is not expected to reduce memory by tens of percent.

### Node broker

The broker has bounded line size (`1 MiB`) and queue depth (`64`), but each queued job retains a complete line string. Client input also goes through `Buffer.concat`, UTF-8 string conversion, and two `JSON.parse` calls. This is a real burst-memory/copy inefficiency, but it is outside the single-sidecar 569 MiB steady-state footprint. It is worth addressing only if broker queue pressure is observed; it is not the current optimization target.

## Decision

No safe existing-artifact or sidecar-buffer change currently clears the required tens-of-percent gate:

- disabling compile cache: **no meaningful reduction**;
- runtime cache cap 128: **4.8% direct PSS reduction** in this matched audit;
- wrapper/vector reuse: **small allocation overhead, not the dominant memory**;
- early exit/adaptive depth: **requires new graph/head/training artifacts**;
- current main footprint: OpenVINO compiled weights plus anonymous runtime/shape-cache/heap state.

Do not modify code or train an exit head yet. The next useful measurement, if optimization work is approved, is allocator-level attribution inside OpenVINO (or a supported runtime memory/profiling API) to split the 312.8 MiB anonymous heap into graph, packed weights, shape cache, and scratch. Without that attribution, a code change would be guesswork.

## Raw artifacts

- `sidecar-memory-audit-default.json`
- `sidecar-memory-audit-cacheoff.json`
- `sidecar-memory-audit-cap128.json`
- `openvino-profile-idx111.json`
- `openvino-profile-idx409.json`
