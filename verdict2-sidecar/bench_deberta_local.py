#!/usr/bin/env python3
"""CPU-only local DeBERTa candidate benchmark.

This is intentionally a stock/best-existing artifact benchmark, not a training,
router, quantization, or graph-optimization harness. It reconstructs the pinned
Verdict2 marker-pointer model from the existing DeBERTa checkpoint, runs one
request at a time on CPU, and compares tokenization/output choices with the
existing DeBERTa DEV800 reference records.
"""
from __future__ import annotations

import argparse
import gc
import json
import math
import os
import platform
import statistics
import sys
import threading
import time
from pathlib import Path
from typing import Any

import torch
import torch.nn as nn

ROOT = Path(__file__).resolve().parents[1]
OPENJEV = ROOT / "openJev-verdict-2.0"
LOCAL_INPUTS = ROOT / ".local-artifacts" / "external-inputs"
sys.path.insert(0, str(OPENJEV))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from transformers import AutoConfig, AutoModel, AutoTokenizer  # noqa: E402
from verdict2.data import build_item, collate, render_options  # noqa: E402
from verdict2.model import CorrectnessHead  # noqa: E402
from bench_soak import (  # noqa: E402
    frequency_snapshot,
    package_energy_snapshot,
    power_input_snapshot,
    temperature_snapshot,
    throttle_snapshot,
)

NEG = -1e4


class LocalVerdictModel(nn.Module):
    """Same model graph as VerdictModel, but constructs from config only.

    The checkpoint contains the full encoder state, so downloading/loading base
    model weights through AutoModel.from_pretrained would be redundant. The
    config and tokenizer are still pinned to the original DeBERTa revision.
    """

    def __init__(self, config: Any) -> None:
        super().__init__()
        self.encoder = AutoModel.from_config(config)
        d = self.encoder.config.hidden_size
        self.type_emb = nn.Embedding(3, d)
        self.scorer = nn.Sequential(
            nn.LayerNorm(d),
            nn.Dropout(0.1),
            nn.Linear(d, d),
            nn.GELU(),
            nn.Linear(d, 1),
        )
        self.correctness = CorrectnessHead()
        self.register_buffer("temperature", torch.ones(3, 8))

    def option_logits(self, batch: dict[str, torch.Tensor]) -> torch.Tensor:
        out = self.encoder(
            input_ids=batch["input_ids"],
            attention_mask=batch["attention_mask"],
        )
        hidden = out.last_hidden_state + self.type_emb(batch["qtype"])[:, None, :]
        index = batch["marker_pos"].clamp(min=0).unsqueeze(-1).expand(-1, -1, hidden.size(-1))
        marker_hidden = torch.gather(hidden, 1, index)
        logits = self.scorer(marker_hidden).squeeze(-1).float()
        return logits.masked_fill(~batch["marker_mask"], NEG)


def percentile(values: list[float], q: float) -> float | None:
    if not values:
        return None
    xs = sorted(values)
    if len(xs) == 1:
        return xs[0]
    pos = q * (len(xs) - 1)
    lo = math.floor(pos)
    hi = math.ceil(pos)
    if lo == hi:
        return xs[lo]
    return xs[lo] + (xs[hi] - xs[lo]) * (pos - lo)


def summary(values: list[float]) -> dict[str, float | int | None]:
    return {
        "n": len(values),
        "avg": statistics.mean(values) if values else None,
        "p50": percentile(values, 0.50),
        "p95": percentile(values, 0.95),
        "max": max(values) if values else None,
    }


def proc_sample() -> dict[str, float | int | None]:
    out: dict[str, float | int | None] = {}
    try:
        for line in Path("/proc/self/smaps_rollup").read_text().splitlines():
            key, value = line.split(":", 1)
            if key in {"Pss", "Rss", "Swap"}:
                out[f"{key.lower()}_kib"] = int(value.strip().split()[0])
    except (OSError, ValueError):
        pass
    try:
        out["rss_kib"] = int(Path("/proc/self/status").read_text().split("VmRSS:", 1)[1].split()[0])
    except (OSError, ValueError, IndexError):
        pass
    try:
        fields = Path("/proc/self/stat").read_text().split(")", 1)[1].split()
        # After comm, fields[11] and fields[12] are utime/stime (proc fields 14/15).
        ticks = os.sysconf(os.sysconf_names["SC_CLK_TCK"])
        out["cpu_seconds"] = (int(fields[11]) + int(fields[12])) / ticks
    except (OSError, ValueError, IndexError, KeyError):
        pass
    return out


def host_snapshot() -> dict[str, Any]:
    out: dict[str, Any] = {"ts": time.time()}
    try:
        out["loadavg"] = [float(x) for x in Path("/proc/loadavg").read_text().split()[:3]]
    except (OSError, ValueError):
        pass
    try:
        out["mem_available_kib"] = int(
            next(x for x in Path("/proc/meminfo").read_text().splitlines() if x.startswith("MemAvailable:")).split()[1]
        )
    except (OSError, ValueError, StopIteration):
        pass
    return out


class TelemetrySampler:
    def __init__(self, interval_s: float) -> None:
        self.interval_s = interval_s
        self.stage = "startup"
        self.samples: list[dict[str, Any]] = []
        self.stop_event = threading.Event()
        self.thread = threading.Thread(target=self._run, name="deberta-telemetry", daemon=True)

    def set_stage(self, stage: str) -> None:
        self.stage = stage

    def start(self) -> None:
        self.thread.start()

    def stop(self) -> None:
        self.stop_event.set()
        self.thread.join(timeout=3)

    def _run(self) -> None:
        previous_energy = package_energy_snapshot()
        previous_t = time.monotonic()
        while not self.stop_event.wait(self.interval_s):
            now = time.monotonic()
            energy = package_energy_snapshot()
            dt = now - previous_t
            package_power: dict[str, float] = {}
            if dt > 0:
                for key, current in energy.items():
                    before = previous_energy.get(key)
                    if before is not None and current >= before:
                        package_power[key] = (current - before) / 1_000_000.0 / dt
            previous_energy = energy
            previous_t = now
            self.samples.append({
                "ts": time.time(),
                "stage": self.stage,
                "process": proc_sample(),
                "temperature_c": temperature_snapshot(),
                "package_power_w": package_power,
                "hwmon_power_w": power_input_snapshot(),
                "thermal_throttle_counts": throttle_snapshot(),
                "frequency": frequency_snapshot(),
                "host": host_snapshot(),
            })


def select_rows(data_path: Path, count: int) -> list[dict[str, Any]]:
    rows = [json.loads(line) for line in data_path.read_text().splitlines() if line.strip()]
    if len(rows) < count:
        raise RuntimeError(f"need at least {count} rows, found {len(rows)}")
    if count == 1:
        positions = [0]
    else:
        positions = [round(i * (len(rows) - 1) / (count - 1)) for i in range(count)]
    chosen = [rows[i] for i in positions]
    if len({int(row["index"]) for row in chosen}) != count:
        raise RuntimeError("sampling produced duplicate fixture indices")
    return chosen


def load_reference(reference_path: Path) -> dict[tuple[str, str], int]:
    report = json.loads(reference_path.read_text())
    ref: dict[tuple[str, str], int] = {}
    for record in report["records"]:
        probs = record["probs"]
        pred = max(range(len(probs)), key=probs.__getitem__)
        key = (str(record["case_id"]), str(record["qid"]))
        ref[key] = int(pred)
    return ref


def load_parity_rows(parity_path: Path) -> dict[int, dict[str, Any]]:
    return {int(row["index"]): row for row in (json.loads(line) for line in parity_path.read_text().splitlines() if line.strip())}


def make_spec(row: dict[str, Any], parity_row: dict[str, Any]) -> dict[str, Any]:
    qdef = row["qdef"]
    qtype = qdef["type"]
    _, keys = render_options(qtype, qdef.get("criteria"))
    label = int(row["label"])
    if not 0 <= label < len(keys):
        raise RuntimeError(f"label out of range at fixture {row['index']}: {label}/{len(keys)}")
    return {
        "row": row,
        "case_id": str(parity_row["case_id"]),
        "workflow": str(parity_row["workflow"]),
        "qid": str(parity_row["qid"]),
        "expected": parity_row["expected"],
        "gold": {"label": keys[label], "probabilities": {key: float(i == label) for i, key in enumerate(keys)}},
    }


def build_item_for_spec(tokenizer: Any, spec: dict[str, Any]) -> Any:
    row = spec["row"]
    source = {"id": spec["case_id"], "workflow": spec["workflow"], "state": row["state"]}
    return build_item(tokenizer, source, spec["qid"], row["qdef"], spec["gold"], max_len=512, head_max_len=192)


def validate_tokenization(tokenizer: Any, specs: list[dict[str, Any]]) -> dict[str, Any]:
    # The incumbent serializer-parity fixture contains ModernBERT token IDs;
    # DeBERTa necessarily has a different vocabulary and must not be compared
    # to those IDs. Validate only the DeBERTa structural contract here. Exact
    # candidate parity is checked against the saved DeBERTa prediction report.
    lengths: list[int] = []
    marker_counts: list[int] = []
    for spec in specs:
        item = build_item_for_spec(tokenizer, spec)
        if item is None:
            raise RuntimeError(f"item dropped during tokenization: {spec['row']['index']}")
        if not item.markers or any(marker >= len(item.ids) for marker in item.markers):
            raise RuntimeError(f"invalid DeBERTa marker layout: {spec['row']['index']}")
        lengths.append(len(item.ids))
        marker_counts.append(len(item.markers))
    return {
        "items": len(specs),
        "sequence_length": summary([float(x) for x in lengths]),
        "marker_count": summary([float(x) for x in marker_counts]),
        "contract": "DeBERTa tokenizer structural validation; incumbent ModernBERT token IDs are not comparable",
    }


def checkpoint_load(model: LocalVerdictModel, checkpoint: Path) -> dict[str, Any]:
    payload = torch.load(checkpoint, map_location="cpu", weights_only=False)
    state = payload.get("state_dict") if isinstance(payload, dict) else None
    if not isinstance(state, dict):
        raise RuntimeError(f"checkpoint has no state_dict: {checkpoint}")
    missing, unexpected = model.load_state_dict(state, strict=False)
    if missing or unexpected:
        raise RuntimeError(f"checkpoint state mismatch: missing={missing[:8]} unexpected={unexpected[:8]}")
    meta = {"checkpoint_keys": len(state), "checkpoint_payload_keys": sorted(payload) if isinstance(payload, dict) else []}
    del payload, state
    gc.collect()
    return meta


def infer_one(model: LocalVerdictModel, tokenizer: Any, spec: dict[str, Any], pad_id: int) -> dict[str, Any]:
    start = time.perf_counter()
    item = build_item_for_spec(tokenizer, spec)
    if item is None:
        raise RuntimeError(f"item dropped during request: {spec['row']['index']}")
    batch = collate([item], pad_id)
    after_preprocess = time.perf_counter()
    with torch.inference_mode():
        logits = model.option_logits(batch)
        choice = int(torch.argmax(logits, dim=-1).item())
    end = time.perf_counter()
    return {
        "fixture_index": int(spec["row"]["index"]),
        "choice": choice,
        "preprocess_ms": (after_preprocess - start) * 1000.0,
        "infer_ms": (end - after_preprocess) * 1000.0,
        "e2e_ms": (end - start) * 1000.0,
    }


def stage_telemetry(samples: list[dict[str, Any]], stage: str) -> dict[str, Any]:
    selected = [x for x in samples if x.get("stage") == stage]
    pss = [float(x["process"]["pss_kib"]) for x in selected if "pss_kib" in x["process"]]
    rss = [float(x["process"]["rss_kib"]) for x in selected if "rss_kib" in x["process"]]
    temps: dict[str, list[float]] = {}
    powers: dict[str, list[float]] = {}
    throttles: dict[str, int] = {}
    for sample in selected:
        for key, value in sample.get("temperature_c", {}).items():
            temps.setdefault(key, []).append(float(value))
        for key, value in sample.get("package_power_w", {}).items():
            powers.setdefault(key, []).append(float(value))
        for key, value in sample.get("thermal_throttle_counts", {}).items():
            throttles[key] = int(value)
    return {
        "samples": len(selected),
        "pss_kib": summary(pss),
        "rss_kib": summary(rss),
        "temperature_c": {key: {"min": min(values), "p95": percentile(values, .95), "max": max(values)} for key, values in temps.items()},
        "package_power_w": {key: {"avg": statistics.mean(values), "p95": percentile(values, .95), "max": max(values)} for key, values in powers.items()},
        "thermal_throttle_last_counts": throttles,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--label", default="deberta-local")
    parser.add_argument("--data", type=Path, default=ROOT / "rust-e2e-dev800.jsonl")
    parser.add_argument("--parity-data", type=Path, default=ROOT / "serializer-parity-dev800.jsonl")
    parser.add_argument("--reference", type=Path, default=OPENJEV / "reports/kaggle-deberta-v3-large-dev800-20260928.json")
    parser.add_argument("--base-model", type=Path, default=LOCAL_INPUTS / "deberta-v3-large-base")
    parser.add_argument("--checkpoint", type=Path, default=LOCAL_INPUTS / "router-oof-input-20260928/deberta-best.pt")
    parser.add_argument("--records", type=int, default=160)
    parser.add_argument("--passes", type=int, default=10)
    parser.add_argument("--warmup", type=int, default=20)
    parser.add_argument("--threads", type=int, default=6)
    parser.add_argument("--sample-interval", type=float, default=1.0)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if args.records <= 0 or args.passes <= 0 or args.warmup < 0:
        raise SystemExit("records/passes must be positive and warmup non-negative")
    for path in (args.data, args.parity_data, args.reference, args.base_model, args.checkpoint):
        if not path.exists():
            raise SystemExit(f"missing required path: {path}")

    os.environ.setdefault("CUDA_VISIBLE_DEVICES", "")
    try:
        os.sched_setaffinity(0, set(range(min(12, os.cpu_count() or 1))))
    except OSError:
        pass
    torch.set_num_threads(args.threads)
    torch.set_num_interop_threads(1)
    device = torch.device("cpu")
    host_before = host_snapshot()
    process_started = time.perf_counter()
    sampler = TelemetrySampler(args.sample_interval)
    sampler.start()
    sampler.set_stage("startup")
    startup_parts: dict[str, float] = {}
    try:
        t = time.perf_counter()
        tokenizer = AutoTokenizer.from_pretrained(str(args.base_model), local_files_only=True, trust_remote_code=True, use_fast=False)
        startup_parts["tokenizer_ms"] = (time.perf_counter() - t) * 1000.0
        t = time.perf_counter()
        config = AutoConfig.from_pretrained(str(args.base_model), local_files_only=True, trust_remote_code=True)
        model = LocalVerdictModel(config).to(device)
        startup_parts["model_construct_ms"] = (time.perf_counter() - t) * 1000.0
        t = time.perf_counter()
        checkpoint_meta = checkpoint_load(model, args.checkpoint)
        startup_parts["checkpoint_load_ms"] = (time.perf_counter() - t) * 1000.0
        model.eval()
        pad_id = int(tokenizer.pad_token_id or 0)

        rows = select_rows(args.data, args.records)
        parity_rows = load_parity_rows(args.parity_data)
        reference = load_reference(args.reference)
        specs = []
        for row in rows:
            idx = int(row["index"])
            if idx not in parity_rows:
                raise RuntimeError(f"missing parity row for fixture {idx}")
            spec = make_spec(row, parity_rows[idx])
            if (spec["case_id"], spec["qid"]) not in reference:
                raise RuntimeError(f"missing DeBERTa reference for {spec['case_id']} / {spec['qid']}")
            specs.append(spec)
        tokenization = validate_tokenization(tokenizer, specs)
        startup_parts["tokenization_gate_ms"] = 0.0
        ready_ms = (time.perf_counter() - process_started) * 1000.0
        sampler.set_stage("cold")
        cold = infer_one(model, tokenizer, specs[0], pad_id)
        parity_mismatches = int(cold["choice"] != reference[(specs[0]["case_id"], specs[0]["qid"])])
        sampler.set_stage("warmup")
        for i in range(args.warmup):
            result = infer_one(model, tokenizer, specs[(i + 1) % len(specs)], pad_id)
            spec = specs[(i + 1) % len(specs)]
            parity_mismatches += int(result["choice"] != reference[(spec["case_id"], spec["qid"])])

        stages: list[dict[str, Any]] = []
        for pass_no in range(1, args.passes + 1):
            stage = f"pass-{pass_no:03d}"
            sampler.set_stage(stage)
            before = proc_sample()
            host_stage_before = host_snapshot()
            cpu_before = float(before.get("cpu_seconds", 0.0))
            wall_start = time.perf_counter()
            results = []
            for spec in specs:
                result = infer_one(model, tokenizer, spec, pad_id)
                results.append(result)
                parity_mismatches += int(result["choice"] != reference[(spec["case_id"], spec["qid"])])
            wall_s = time.perf_counter() - wall_start
            after = proc_sample()
            cpu_after = float(after.get("cpu_seconds", cpu_before))
            e2e = [float(x["e2e_ms"]) for x in results]
            infer = [float(x["infer_ms"]) for x in results]
            preprocess = [float(x["preprocess_ms"]) for x in results]
            stages.append({
                "pass": pass_no,
                "requests": len(results),
                "wall_s": wall_s,
                "e2e": summary(e2e),
                "infer": summary(infer),
                "preprocess": summary(preprocess),
                "cpu_cores_equivalent": (cpu_after - cpu_before) / wall_s if wall_s > 0 else None,
                "pss_before_kib": before.get("pss_kib"),
                "pss_after_kib": after.get("pss_kib"),
                "rss_before_kib": before.get("rss_kib"),
                "rss_after_kib": after.get("rss_kib"),
                "host_before": host_stage_before,
                "host_after": host_snapshot(),
                "telemetry": stage_telemetry(sampler.samples, stage),
            })
    finally:
        sampler.set_stage("shutdown")
        sampler.stop()
        final_process = proc_sample()
    after_host = host_snapshot()
    startup_samples = [x for x in sampler.samples if x.get("stage") == "startup"]
    startup_pss = [x["process"]["pss_kib"] for x in startup_samples if "pss_kib" in x["process"]]
    startup_rss = [x["process"]["rss_kib"] for x in startup_samples if "rss_kib" in x["process"]]
    all_pss = [x["process"]["pss_kib"] for x in sampler.samples if "pss_kib" in x["process"]]
    all_rss = [x["process"]["rss_kib"] for x in sampler.samples if "rss_kib" in x["process"]]
    throttle_first = sampler.samples[0].get("thermal_throttle_counts", {}) if sampler.samples else {}
    throttle_last = sampler.samples[-1].get("thermal_throttle_counts", {}) if sampler.samples else {}
    throttle_delta = {key: int(throttle_last.get(key, value)) - int(value) for key, value in throttle_first.items()}
    result = {
        "schema": "deberta-local-benchmark-v1",
        "label": args.label,
        "timestamp_unix": time.time(),
        "host": {"platform": platform.platform(), "python": platform.python_version(), "torch": torch.__version__, "transformers": __import__("transformers").__version__, "device": "CPU", "threads": args.threads, "affinity": sorted(os.sched_getaffinity(0))},
        "configuration": {"records_per_pass": args.records, "passes": args.passes, "warmup_requests": args.warmup, "sampling": "same evenly spaced indices as bench_persistent_flow", "checkpoint": str(args.checkpoint), "base_model_config_tokenizer": str(args.base_model), "stock_cpu_fp32": True},
        "startup": {"process_to_ready_ms": ready_ms, **startup_parts, "checkpoint_meta": checkpoint_meta, "startup_pss_kib": summary([float(x) for x in startup_pss]), "startup_rss_kib": summary([float(x) for x in startup_rss])},
        "cold_first_request": cold,
        "stages": stages,
        "memory": {"peak_pss_kib": max(all_pss) if all_pss else None, "peak_rss_kib": max(all_rss) if all_rss else None, "final_process": final_process},
        "output_parity": {"tokenization": tokenization, "reference_path": str(args.reference), "choice_differences": parity_mismatches, "requests_checked": 1 + args.warmup + args.records * args.passes},
        "telemetry": {"samples": len(sampler.samples), "thermal_throttle_delta": throttle_delta, "temperature_c": {}, "package_power_w": {}, "hwmon_power_w": {}, "samples_raw": sampler.samples},
        "resource": {"host_before": host_before, "host_after": after_host},
    }
    temps: dict[str, list[float]] = {}
    package_power: dict[str, list[float]] = {}
    hwmon_power: dict[str, list[float]] = {}
    for sample in sampler.samples:
        for key, value in sample.get("temperature_c", {}).items(): temps.setdefault(key, []).append(float(value))
        for key, value in sample.get("package_power_w", {}).items(): package_power.setdefault(key, []).append(float(value))
        for key, value in sample.get("hwmon_power_w", {}).items(): hwmon_power.setdefault(key, []).append(float(value))
    result["telemetry"]["temperature_c"] = {key: {"min": min(v), "p95": percentile(v, .95), "max": max(v)} for key, v in temps.items()}
    result["telemetry"]["package_power_w"] = {key: {"avg": statistics.mean(v), "p95": percentile(v, .95), "max": max(v)} for key, v in package_power.items()}
    result["telemetry"]["hwmon_power_w"] = {key: {"avg": statistics.mean(v), "p95": percentile(v, .95), "max": max(v)} for key, v in hwmon_power.items()}
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"out": str(args.out), "ready_ms": ready_ms, "passes": len(stages), "choice_differences": parity_mismatches, "peak_pss_kib": result["memory"]["peak_pss_kib"], "peak_rss_kib": result["memory"]["peak_rss_kib"]}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
