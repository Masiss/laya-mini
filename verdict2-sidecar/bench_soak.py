#!/usr/bin/env python3
"""Sustained local soak of the adopted Rust/OpenVINO sidecar path.

This intentionally keeps the candidate fixed: W8 INT8_ASYM, OpenVINO CPU,
6 inference threads, one persistent dynamic-shape sidecar. It measures stage
latency, process memory/CPU, host temperature/power/throttle telemetry when
sysfs exposes it, and repeated-output stability. It does not score accuracy.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import statistics
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

import bench_persistent_flow as flow


def read_number(path: Path, scale: float = 1.0) -> float | None:
    try:
        return float(path.read_text().strip()) / scale
    except (OSError, ValueError):
        return None


def temperature_snapshot() -> dict[str, float]:
    out: dict[str, float] = {}
    for path in Path("/sys/class/thermal").glob("thermal_zone*/temp"):
        value = read_number(path, 1000.0)
        if value is not None:
            kind = path.parent / "type"
            label = kind.read_text().strip() if kind.exists() else path.parent.name
            out[f"thermal:{label}"] = value
    for path in Path("/sys/class/hwmon").glob("hwmon*/temp*_input"):
        value = read_number(path, 1000.0)
        if value is not None:
            label_path = path.with_name(path.name.replace("_input", "_label"))
            label = label_path.read_text().strip() if label_path.exists() else path.name
            out[f"hwmon:{path.parent.name}:{label}"] = value
    return out


def package_energy_snapshot() -> dict[str, float]:
    # Intel RAPL exposes package-level counters as intel-rapl:N. Do not sum
    # nested domains because that would double-count package energy.
    out: dict[str, float] = {}
    for path in Path("/sys/class/powercap").glob("intel-rapl:*/energy_uj"):
        if re.fullmatch(r"intel-rapl:\d+", path.parent.name):
            value = read_number(path)
            if value is not None:
                out[path.parent.name] = value
    return out


def power_input_snapshot() -> dict[str, float]:
    out: dict[str, float] = {}
    for path in Path("/sys/class/hwmon").glob("hwmon*/power*_input"):
        value = read_number(path, 1_000_000.0)
        if value is not None:
            out[f"{path.parent.name}:{path.name}"] = value
    return out


def throttle_snapshot() -> dict[str, int]:
    out: dict[str, int] = {}
    for path in Path("/sys/devices/system/cpu").glob("cpu*/thermal_throttle/*_throttle_count"):
        value = read_number(path)
        if value is not None:
            out[path.name] = out.get(path.name, 0) + int(value)
    return out


def frequency_snapshot() -> dict[str, float]:
    values: list[float] = []
    for name in ("scaling_cur_freq", "cpuinfo_cur_freq"):
        for path in Path("/sys/devices/system/cpu").glob(f"cpu*/cpufreq/{name}"):
            value = read_number(path, 1_000_000.0)
            if value is not None:
                values.append(value)
        if values:
            break
    return {"avg_ghz": statistics.mean(values), "min_ghz": min(values), "max_ghz": max(values)} if values else {}


class SystemSampler:
    def __init__(self, pid: int, interval_s: float = 1.0) -> None:
        self.pid = pid
        self.interval_s = interval_s
        self.stage = "startup"
        self.samples: list[dict[str, Any]] = []
        self.stop_event = threading.Event()
        self.thread = threading.Thread(target=self._run, name="soak-system-sampler", daemon=True)

    def start(self) -> None:
        self.thread.start()

    def _run(self) -> None:
        previous_energy = package_energy_snapshot()
        previous_t = time.monotonic()
        while not self.stop_event.wait(self.interval_s):
            now = time.monotonic()
            energy = package_energy_snapshot()
            watts: dict[str, float] = {}
            dt = now - previous_t
            if dt > 0:
                for key, current in energy.items():
                    if key in previous_energy and current >= previous_energy[key]:
                        watts[key] = (current - previous_energy[key]) / 1_000_000.0 / dt
            previous_energy = energy
            previous_t = now
            self.samples.append({
                "ts_monotonic": now,
                "stage": self.stage,
                "process": flow.process_sample(self.pid),
                "temperature_c": temperature_snapshot(),
                "package_energy_uj": energy,
                "package_power_w": watts,
                "hwmon_power_w": power_input_snapshot(),
                "thermal_throttle_counts": throttle_snapshot(),
                "frequency_ghz": frequency_snapshot(),
            })

    def set_stage(self, stage: str) -> None:
        self.stage = stage

    def stop(self) -> None:
        self.stop_event.set()
        self.thread.join(timeout=3)


def stage_telemetry(samples: list[dict[str, Any]], stage: str) -> dict[str, Any]:
    selected = [x for x in samples if x.get("stage") == stage]
    temps: dict[str, list[float]] = {}
    powers: dict[str, list[float]] = {}
    throttle_first: dict[str, int] = {}
    throttle_last: dict[str, int] = {}
    for sample in selected:
        for key, value in sample.get("temperature_c", {}).items():
            temps.setdefault(key, []).append(float(value))
        for key, value in sample.get("package_power_w", {}).items():
            powers.setdefault(key, []).append(float(value))
        for key, value in sample.get("hwmon_power_w", {}).items():
            powers.setdefault(key, []).append(float(value))
        counts = sample.get("thermal_throttle_counts", {})
        if not throttle_first:
            throttle_first = {k: int(v) for k, v in counts.items()}
        throttle_last = {k: int(v) for k, v in counts.items()}

    def summarize(values: list[float]) -> dict[str, float | None]:
        return {
            "n": len(values),
            "avg": statistics.mean(values) if values else None,
            "p95": flow.percentile(values, 0.95) if values else None,
            "max": max(values) if values else None,
        }

    return {
        "samples": len(selected),
        "temperature_c": {key: summarize(values) for key, values in sorted(temps.items())},
        "power_w": {key: summarize(values) for key, values in sorted(powers.items())},
        "thermal_throttle_delta": {
            key: throttle_last.get(key, value) - value for key, value in throttle_first.items()
        },
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--label", default="soak-t6")
    parser.add_argument("--binary", type=Path, default=flow.DEFAULT_BINARY)
    parser.add_argument("--data", type=Path, default=flow.DEFAULT_DATA)
    parser.add_argument("--model", type=Path, default=flow.DEFAULT_MODEL)
    parser.add_argument("--tokenizer", type=Path, default=flow.DEFAULT_TOKENIZER)
    parser.add_argument("--compile-cache", type=Path, default=Path.home() / ".cache/verdict2/openvino")
    parser.add_argument("--records", type=int, default=160)
    parser.add_argument("--passes", type=int, default=10)
    parser.add_argument("--warmup", type=int, default=20)
    parser.add_argument("--sample-interval", type=float, default=1.0)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if args.records <= 0 or args.passes <= 0 or args.warmup < 0:
        raise SystemExit("records/passes must be positive and warmup non-negative")
    for path in (args.binary, args.data, args.model, args.tokenizer):
        if not path.exists():
            raise SystemExit(f"missing required path: {path}")

    # This is deliberately the adopted candidate. Do not expose thread/cache
    # tuning here; a follow-up A/B is only allowed after a soak finding.
    benchmark_args = argparse.Namespace(
        binary=args.binary, data=args.data, model=args.model, tokenizer=args.tokenizer,
        compile_cache=args.compile_cache, threads=6, cache_cap="", pad_shapes="",
        fixed_shapes="", records=args.records, warmup=args.warmup,
        indices_file=None, startup_timeout=60.0,
    )
    records = flow.load_records(args.data, args.records, None)
    before_host = flow.host_snapshot(f"{args.label}:before_spawn")
    proc, stderr_lines, startup_ms = flow.start_sidecar(benchmark_args)
    sampler = SystemSampler(proc.pid, args.sample_interval)
    sampler.start()
    parity: dict[int, int] = {}
    parity_differences = 0
    response_errors = 0
    stage_results: list[dict[str, Any]] = []
    cold: dict[str, Any] | None = None
    try:
        sampler.set_stage("cold")
        cold = flow.request(proc, records[0])
        parity[int(cold["fixture_index"])] = int(cold["choice"])
        sampler.set_stage("warmup")
        for i in range(args.warmup):
            response = flow.request(proc, records[(i + 1) % len(records)])
            fixture = int(response["fixture_index"])
            choice = int(response["choice"])
            if fixture in parity and parity[fixture] != choice:
                parity_differences += 1
            parity.setdefault(fixture, choice)

        for pass_no in range(1, args.passes + 1):
            stage = f"pass-{pass_no:03d}"
            sampler.set_stage(stage)
            host_before = flow.host_snapshot(f"{args.label}:{stage}:before")
            cpu_before = flow.process_sample(proc.pid)
            start = time.perf_counter()
            responses: list[dict[str, Any]] = []
            for record in records:
                response = flow.request(proc, record)
                responses.append(response)
                fixture = int(response["fixture_index"])
                choice = int(response["choice"])
                if not response.get("ok", False):
                    response_errors += 1
                if fixture in parity and parity[fixture] != choice:
                    parity_differences += 1
                parity.setdefault(fixture, choice)
            elapsed = time.perf_counter() - start
            cpu_after = flow.process_sample(proc.pid)
            host_after = flow.host_snapshot(f"{args.label}:{stage}:after")
            cpu_delta = None
            if isinstance(cpu_before.get("cpu_seconds"), (int, float)) and isinstance(cpu_after.get("cpu_seconds"), (int, float)):
                cpu_delta = cpu_after["cpu_seconds"] - cpu_before["cpu_seconds"]
            stage_results.append({
                "pass": pass_no,
                "requests": len(responses),
                "wall_s": elapsed,
                "metrics": flow.stats_for(responses),
                "cpu_cores_equivalent": (cpu_delta / elapsed) if cpu_delta is not None and elapsed > 0 else None,
                "pss_before_kib": cpu_before.get("pss_kib"),
                "pss_after_kib": cpu_after.get("pss_kib"),
                "rss_before_kib": cpu_before.get("rss_kib"),
                "rss_after_kib": cpu_after.get("rss_kib"),
                "host_before": host_before,
                "host_after": host_after,
                "telemetry": stage_telemetry(sampler.samples, stage),
            })
    finally:
        sampler.set_stage("shutdown")
        sampler.stop()
        process_before_shutdown = flow.process_sample(proc.pid)
        if proc.stdin:
            proc.stdin.write((json.dumps({"id": "shutdown", "op": "shutdown"}) + "\n").encode())
            proc.stdin.flush()
        try:
            exit_code = proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            proc.kill()
            exit_code = proc.wait(timeout=5)
    after_host = flow.host_snapshot(f"{args.label}:after_exit")

    telemetry_summary = {
        "sample_count": len(sampler.samples),
        "temperature_c": {},
        "package_power_w": {},
        "hwmon_power_w": {},
        "thermal_throttle_delta": {},
    }
    for sample in sampler.samples:
        for key, value in sample.get("temperature_c", {}).items():
            telemetry_summary["temperature_c"].setdefault(key, []).append(float(value))
        for key, value in sample.get("package_power_w", {}).items():
            telemetry_summary["package_power_w"].setdefault(key, []).append(float(value))
        for key, value in sample.get("hwmon_power_w", {}).items():
            telemetry_summary["hwmon_power_w"].setdefault(key, []).append(float(value))
    for key in list(telemetry_summary["temperature_c"]):
        telemetry_summary["temperature_c"][key] = {
            "min": min(telemetry_summary["temperature_c"][key]),
            "max": max(telemetry_summary["temperature_c"][key]),
            "p95": flow.percentile(telemetry_summary["temperature_c"][key], 0.95),
        }
    for group in ("package_power_w", "hwmon_power_w"):
        for key in list(telemetry_summary[group]):
            values = telemetry_summary[group][key]
            telemetry_summary[group][key] = {
                "avg": statistics.mean(values), "p95": flow.percentile(values, 0.95), "max": max(values)
            }
    if sampler.samples:
        first_counts = sampler.samples[0].get("thermal_throttle_counts", {})
        last_counts = sampler.samples[-1].get("thermal_throttle_counts", {})
        telemetry_summary["thermal_throttle_delta"] = {
            key: last_counts.get(key, value) - value for key, value in first_counts.items()
        }

    result = {
        "schema": "verdict2-sidecar-soak-v1",
        "label": args.label,
        "timestamp_unix": time.time(),
        "configuration": {
            "candidate": "W8 INT8_ASYM + OpenVINO CPU dynamic shape",
            "binary": str(args.binary), "model": str(args.model), "tokenizer": str(args.tokenizer),
            "compile_cache": str(args.compile_cache), "threads": 6, "device": "CPU",
            "records_per_pass": args.records, "passes": args.passes,
            "warmup_requests": args.warmup, "affinity": sorted(os.sched_getaffinity(0)),
            "selection": "evenly spaced fixture indices from rust-e2e-dev800.jsonl; no model output used",
        },
        "lifecycle": {"startup_to_ready_ms": startup_ms, "cold_first_request": cold,
                      "stderr": stderr_lines, "exit_code": exit_code},
        "stages": stage_results,
        "output_stability": {"unique_fixtures": len(parity), "choice_differences": parity_differences,
                              "response_errors": response_errors},
        "telemetry_summary": telemetry_summary,
        "telemetry_samples": sampler.samples,
        "resource": {"process_before_shutdown": process_before_shutdown,
                      "host_before_spawn": before_host, "host_after_exit": after_host},
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"out": str(args.out), "startup_ms": startup_ms,
                      "passes": len(stage_results), "choice_differences": parity_differences,
                      "response_errors": response_errors}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
