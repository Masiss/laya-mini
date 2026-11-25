#!/usr/bin/env python3
"""Small sequential benchmark of the real openJev NDJSON sidecar flow.

The benchmark intentionally uses the existing Rust `verdict2` sidecar rather than
calling OpenVINO from Python. It measures the client-side NDJSON path, the sidecar's
reported preprocess/infer timings, process lifecycle, and process/host resources.
It never loads a model in Python and never uses router/420 data.
"""
from __future__ import annotations

import argparse
import json
import os
import queue
import subprocess
import threading
import time
from pathlib import Path
from statistics import mean
from typing import Any


ROOT = Path(__file__).resolve().parents[1]
DEFAULT_BINARY = ROOT / "verdict2-sidecar" / "target" / "release" / "verdict2"
DEFAULT_DATA = ROOT / "rust-e2e-dev800.jsonl"
DEFAULT_MODEL = ROOT / "verdict2-w8.xml"
DEFAULT_TOKENIZER = ROOT / "verdict2-base" / "tokenizer.json"
DEFAULT_OPENVINO_LIBS = ROOT / ".venv" / "lib" / "python3.12" / "site-packages" / "openvino" / "libs"


def percentile(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    xs = sorted(values)
    pos = (len(xs) - 1) * p
    lo = int(pos)
    hi = min(lo + 1, len(xs) - 1)
    return xs[lo] + (xs[hi] - xs[lo]) * (pos - lo)


def summary(values: list[float]) -> dict[str, float]:
    if not values:
        return {"n": 0, "avg_ms": 0.0, "p50_ms": 0.0, "p95_ms": 0.0, "max_ms": 0.0}
    return {
        "n": len(values),
        "avg_ms": mean(values),
        "p50_ms": percentile(values, 0.50),
        "p95_ms": percentile(values, 0.95),
        "max_ms": max(values),
    }


def read_kib(path: Path, key: str) -> int | None:
    try:
        for line in path.read_text().splitlines():
            fields = line.split()
            if fields and fields[0].rstrip(":") == key:
                return int(fields[1])
    except (FileNotFoundError, ValueError, OSError):
        return None
    return None


def process_sample(pid: int) -> dict[str, Any]:
    base = Path(f"/proc/{pid}")
    sample: dict[str, Any] = {"ts_monotonic": time.monotonic()}
    sample["rss_kib"] = read_kib(base / "status", "VmRSS")
    sample["hwm_kib"] = read_kib(base / "status", "VmHWM")
    rollup = base / "smaps_rollup"
    for key in ("Rss", "Pss", "Private_Clean", "Private_Dirty", "Swap"):
        sample[f"{key.lower()}_kib"] = read_kib(rollup, key)
    try:
        fields = (base / "stat").read_text().split()
        # /proc/[pid]/stat fields 14 and 15 are utime/stime. The comm field can
        # contain spaces, but this process name does not; locate after final ')'.
        raw = (base / "stat").read_text()
        after_comm = raw[raw.rfind(")") + 2 :].split()
        ticks = int(after_comm[11]) + int(after_comm[12])
        sample["cpu_seconds"] = ticks / os.sysconf(os.sysconf_names["SC_CLK_TCK"])
        sample["state"] = fields[2]
    except (FileNotFoundError, ValueError, OSError, IndexError):
        sample["cpu_seconds"] = None
    return sample


def host_snapshot(label: str) -> dict[str, Any]:
    def read_text(path: str) -> str | None:
        try:
            return Path(path).read_text().strip()
        except OSError:
            return None

    mem: dict[str, int] = {}
    for line in (read_text("/proc/meminfo") or "").splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[0].rstrip(":") in {
            "MemTotal", "MemAvailable", "SwapTotal", "SwapFree", "Cached", "SReclaimable"
        }:
            try:
                mem[parts[0].rstrip(":")] = int(parts[1])
            except ValueError:
                pass
    pressure = {}
    for kind in ("cpu", "memory", "io"):
        pressure[kind] = read_text(f"/proc/pressure/{kind}")
    try:
        affinity = sorted(os.sched_getaffinity(0))
    except OSError:
        affinity = []
    try:
        ps = subprocess.run(
            ["ps", "-eo", "pid,ppid,state,pcpu,pmem,rss,etime,comm", "--sort=-pcpu"],
            check=True, capture_output=True, text=True, timeout=2,
        ).stdout.splitlines()[:13]
    except (OSError, subprocess.SubprocessError):
        ps = []
    return {
        "label": label,
        "ts_unix": time.time(),
        "loadavg": read_text("/proc/loadavg"),
        "memory_kib": mem,
        "pressure": pressure,
        "pid_affinity": affinity,
        "top_processes": ps,
    }


class ProcMonitor:
    def __init__(self, pid: int, interval_s: float = 0.02):
        self.pid = pid
        self.interval_s = interval_s
        self.stop_event = threading.Event()
        self.samples: list[dict[str, Any]] = []
        self.thread = threading.Thread(target=self._run, name="sidecar-proc-monitor", daemon=True)

    def _run(self) -> None:
        while not self.stop_event.is_set():
            try:
                self.samples.append(process_sample(self.pid))
            except Exception:
                pass
            self.stop_event.wait(self.interval_s)

    def start(self) -> None:
        self.thread.start()

    def stop(self) -> None:
        self.stop_event.set()
        self.thread.join(timeout=2)


def load_records(path: Path, count: int, indices_file: Path | None) -> list[dict[str, Any]]:
    rows = [json.loads(line) for line in path.read_text().splitlines() if line.strip()]
    if indices_file is not None:
        spec = json.loads(indices_file.read_text())
        indices = spec.get("indices") if isinstance(spec, dict) else spec
        if not isinstance(indices, list) or not all(isinstance(x, int) for x in indices):
            raise RuntimeError("indices file must contain a JSON integer list or an object with an integer 'indices' list")
        if len(indices) != count or len(set(indices)) != count:
            raise RuntimeError("indices file length must equal --records and contain no duplicates")
        by_index = {int(row["index"]): row for row in rows}
        missing = [index for index in indices if index not in by_index]
        if missing:
            raise RuntimeError(f"indices file contains missing fixture indices: {missing[:5]}")
        return [by_index[index] for index in indices]
    if len(rows) < count:
        raise RuntimeError(f"need at least {count} records, found {len(rows)}")
    # Evenly spread through the existing DEV fixture so a small run sees a range
    # of sequence lengths and qtypes. This is structural sampling only.
    if count == 1:
        positions = [0]
    else:
        positions = [round(i * (len(rows) - 1) / (count - 1)) for i in range(count)]
    chosen = [rows[i] for i in positions]
    if len({int(r["index"]) for r in chosen}) != count:
        raise RuntimeError("sampling produced duplicate fixture indices")
    return chosen


def start_sidecar(args: argparse.Namespace) -> tuple[subprocess.Popen[bytes], list[str], float]:
    env = os.environ.copy()
    env.update({
        "V2_MODEL": str(args.model),
        "V2_TOKENIZER": str(args.tokenizer),
        "V2_INFERENCE_THREADS": str(args.threads),
        "V2_DEVICE": "CPU",
        "V2_COMPILE_CACHE_DIR": str(args.compile_cache),
    })
    if args.cache_cap:
        env["V2_CACHE_CAP"] = args.cache_cap
    else:
        env.pop("V2_CACHE_CAP", None)
    ov_libs = str(DEFAULT_OPENVINO_LIBS)
    env["LD_LIBRARY_PATH"] = ov_libs + (os.pathsep + env["LD_LIBRARY_PATH"] if env.get("LD_LIBRARY_PATH") else "")
    start = time.perf_counter()
    proc = subprocess.Popen(
        [str(args.binary)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        env=env, bufsize=0,
    )
    assert proc.stdin and proc.stdout and proc.stderr
    stderr_lines: list[str] = []
    ready = threading.Event()
    stderr_q: queue.Queue[str] = queue.Queue()

    def drain_stderr() -> None:
        assert proc.stderr
        for raw in iter(proc.stderr.readline, b""):
            text = raw.decode("utf-8", errors="replace").rstrip()
            stderr_lines.append(text)
            stderr_q.put(text)
            if text == "ready":
                ready.set()

    threading.Thread(target=drain_stderr, name="sidecar-stderr", daemon=True).start()
    if not ready.wait(timeout=args.startup_timeout):
        proc.kill()
        raise RuntimeError(f"sidecar did not become ready; stderr={stderr_lines}")
    return proc, stderr_lines, (time.perf_counter() - start) * 1000.0


def request(proc: subprocess.Popen[bytes], record: dict[str, Any]) -> dict[str, Any]:
    assert proc.stdin and proc.stdout
    req = {"id": record["index"], "op": "infer", "state": record["state"], "qdef": record["qdef"]}
    t0 = time.perf_counter()
    payload = (json.dumps(req, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    t1 = time.perf_counter()
    proc.stdin.write(payload)
    proc.stdin.flush()
    t2 = time.perf_counter()
    raw = proc.stdout.readline()
    t3 = time.perf_counter()
    if not raw:
        raise RuntimeError(f"sidecar closed stdout after request {record['index']}")
    response = json.loads(raw)
    t4 = time.perf_counter()
    if not response.get("ok"):
        raise RuntimeError(f"sidecar error for {record['index']}: {response}")
    response["client_request_encode_ms"] = (t1 - t0) * 1000.0
    response["client_pipe_send_ms"] = (t2 - t1) * 1000.0
    response["client_wait_read_ms"] = (t3 - t2) * 1000.0
    response["client_response_decode_ms"] = (t4 - t3) * 1000.0
    response["client_e2e_ms"] = (t4 - t0) * 1000.0
    response["outside_sidecar_core_ms"] = response["client_e2e_ms"] - response["latency_ms"]
    response["sidecar_internal_unaccounted_ms"] = response["latency_ms"] - response["serialize_ms"] - response["infer_ms"]
    response["fixture_index"] = record["index"]
    response["qtype"] = record.get("qdef", {}).get("type")
    response["label"] = record.get("label")
    response["correct"] = int(response["choice"] == record.get("label"))
    return response


def stats_for(responses: list[dict[str, Any]]) -> dict[str, Any]:
    fields = [
        "client_e2e_ms", "latency_ms", "serialize_ms", "infer_ms",
        "sidecar_internal_unaccounted_ms", "outside_sidecar_core_ms",
        "client_request_encode_ms", "client_pipe_send_ms", "client_wait_read_ms",
        "client_response_decode_ms",
    ]
    return {field: summary([float(x[field]) for x in responses]) for field in fields}


def shape_bucket(seq_len: int) -> str:
    if seq_len <= 128:
        return "001-128"
    if seq_len <= 192:
        return "129-192"
    if seq_len <= 256:
        return "193-256"
    if seq_len <= 384:
        return "257-384"
    if seq_len <= 511:
        return "385-511"
    return "512"


def grouped_stats(responses: list[dict[str, Any]], key_fn: Any) -> dict[str, Any]:
    groups: dict[str, list[dict[str, Any]]] = {}
    for response in responses:
        groups.setdefault(str(key_fn(response)), []).append(response)
    return {
        key: {"count": len(group), "metrics": stats_for(group)}
        for key, group in sorted(groups.items())
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--label", required=True)
    ap.add_argument("--binary", type=Path, default=DEFAULT_BINARY)
    ap.add_argument("--data", type=Path, default=DEFAULT_DATA)
    ap.add_argument("--model", type=Path, default=DEFAULT_MODEL)
    ap.add_argument("--tokenizer", type=Path, default=DEFAULT_TOKENIZER)
    ap.add_argument("--compile-cache", type=Path, default=Path.home() / ".cache/verdict2/openvino")
    ap.add_argument("--threads", type=int, required=True)
    ap.add_argument("--records", type=int, default=160)
    ap.add_argument("--indices-file", type=Path, default=None, help="JSON list/object selecting exact fixture indices")
    ap.add_argument("--repeat", type=int, default=1, help="repeat the selected records in order for shape-reuse profiling")
    ap.add_argument("--cache-cap", default="", help="optional CPU_RUNTIME_CACHE_CAPACITY override")
    ap.add_argument("--warmup", type=int, default=20)
    ap.add_argument("--startup-timeout", type=float, default=30.0)
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()

    for path in (args.binary, args.data, args.model, args.tokenizer):
        if not path.exists():
            raise SystemExit(f"missing required path: {path}")
    if args.indices_file is not None and not args.indices_file.exists():
        raise SystemExit(f"missing indices file: {args.indices_file}")
    if args.threads <= 0 or args.records <= 0 or args.repeat <= 0 or args.warmup < 0:
        raise SystemExit("threads/records/repeat must be positive and warmup non-negative")

    records = load_records(args.data, args.records, args.indices_file)
    run_records = records * args.repeat
    before = host_snapshot(f"{args.label}:before_spawn")
    proc, stderr_lines, startup_ms = start_sidecar(args)
    startup_sample = process_sample(proc.pid)
    monitor = ProcMonitor(proc.pid)
    monitor.start()
    try:
        # First request is deliberately before warmup: this exposes persistent
        # process first-request behavior separately from the steady stream.
        cold = request(proc, records[0])
        for i in range(args.warmup):
            request(proc, records[(i + 1) % len(records)])
        before_measured = host_snapshot(f"{args.label}:before_measured")
        cpu_before = process_sample(proc.pid)
        measured: list[dict[str, Any]] = []
        for record in run_records:
            measured.append(request(proc, record))
        cpu_after = process_sample(proc.pid)
        after_measured = host_snapshot(f"{args.label}:after_measured")
        monitor.stop()
        process_before_shutdown = process_sample(proc.pid)
        if proc.stdin:
            shutdown = {"id": "shutdown", "op": "shutdown"}
            proc.stdin.write((json.dumps(shutdown, separators=(",", ":")) + "\n").encode())
            proc.stdin.flush()
        rc = proc.wait(timeout=10)
    finally:
        monitor.stop()
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
    after = host_snapshot(f"{args.label}:after_exit")

    elapsed_s = (cpu_after.get("ts_monotonic", 0.0) - cpu_before.get("ts_monotonic", 0.0))
    cpu_delta = None
    if isinstance(cpu_before.get("cpu_seconds"), (int, float)) and isinstance(cpu_after.get("cpu_seconds"), (int, float)):
        cpu_delta = cpu_after["cpu_seconds"] - cpu_before["cpu_seconds"]
    cpu_util = (cpu_delta / elapsed_s * 100.0) if cpu_delta is not None and elapsed_s > 0 else None

    metric_fields = [
        "client_e2e_ms", "latency_ms", "serialize_ms", "infer_ms",
        "sidecar_internal_unaccounted_ms", "outside_sidecar_core_ms",
        "client_request_encode_ms", "client_pipe_send_ms", "client_wait_read_ms",
        "client_response_decode_ms",
    ]
    memory_samples = [x for x in monitor.samples if x.get("rss_kib") is not None]
    def mem_stat(field: str) -> dict[str, Any]:
        vals = [x[field] for x in memory_samples if isinstance(x.get(field), (int, float))]
        return {"min_kib": min(vals) if vals else None, "p50_kib": percentile([float(v) for v in vals], .5) if vals else None, "max_kib": max(vals) if vals else None, "samples": len(vals)}

    result = {
        "schema": "verdict2-sidecar-flow-benchmark-v1",
        "label": args.label,
        "timestamp_unix": time.time(),
        "configuration": {
            "binary": str(args.binary), "model": str(args.model), "tokenizer": str(args.tokenizer),
            "compile_cache": str(args.compile_cache), "device": "CPU", "inference_threads": args.threads,
            "dynamic_quantization_group_size": 32, "num_streams": 1,
            "records": args.records, "repeat": args.repeat,
            "cache_capacity": args.cache_cap or None,
            "total_measured_requests": len(run_records), "warmup_requests": args.warmup,
            "selection": (
                f"exact fixture indices from {args.indices_file}; selection manifest contains no model output"
                if args.indices_file is not None
                else "evenly spaced fixture indices from rust-e2e-dev800.jsonl; no model output used"
            ),
            "affinity": sorted(os.sched_getaffinity(0)),
        },
        "lifecycle": {
            "startup_to_ready_ms": startup_ms,
            "cold_first_request": cold,
            "stderr": stderr_lines,
            "exit_code": rc,
        },
        "steady": {
            "count": len(measured),
            "correct": sum(int(x["correct"]) for x in measured),
            "accuracy": sum(int(x["correct"]) for x in measured) / len(measured),
            "metrics": stats_for(measured),
            "shape_buckets": grouped_stats(
                measured,
                lambda x: shape_bucket(int(x.get("raw_seq_len", x["seq_len"]))),
            ),
            "qtype_groups": grouped_stats(measured, lambda x: x["qtype"]),
            "raw_responses": measured,
        },
        "resource": {
            "cpu": {
                "measured_wall_s": elapsed_s,
                "process_cpu_s": cpu_delta,
                "process_cpu_percent_of_one_core": cpu_util,
                "process_cpu_cores_equivalent": (cpu_util / 100.0) if cpu_util is not None else None,
                "before": cpu_before, "after": cpu_after,
            },
            "memory_monitor": {
                "rss": mem_stat("rss_kib"), "pss": mem_stat("pss_kib"),
                "hwm": mem_stat("hwm_kib"), "private_dirty": mem_stat("private_dirty_kib"),
                "swap": mem_stat("swap_kib"), "sample_interval_ms": 20.0,
                "startup_sample": startup_sample,
                "first_sample": memory_samples[0] if memory_samples else None,
                "last_sample": memory_samples[-1] if memory_samples else None,
                "process_before_shutdown": process_before_shutdown,
            },
            "host_before_spawn": before, "host_before_measured": before_measured,
            "host_after_measured": after_measured, "host_after_exit": after,
        },
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({
        "label": args.label, "out": str(args.out), "startup_ms": startup_ms,
        "cold_e2e_ms": cold["client_e2e_ms"], "steady": result["steady"]["metrics"]["client_e2e_ms"],
        "steady_infer": result["steady"]["metrics"]["infer_ms"],
        "steady_pss_max_kib": result["resource"]["memory_monitor"]["pss"]["max_kib"],
        "cpu_percent_one_core": cpu_util,
    }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
