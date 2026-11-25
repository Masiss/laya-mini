#![allow(
    non_camel_case_types,
    non_snake_case,
    non_upper_case_globals,
    dead_code
)]

use serde::{Deserialize, Serialize};
use serde_json::Value;

use std::io::{self, BufRead, Write};
use std::time::Instant;

use verdict2_sidecar::{Record, RuntimeConfig, VerdictRuntime, py_truthy};

#[derive(Debug, Deserialize)]
struct SidecarRequest {
    #[serde(default, alias = "index")]
    id: Option<Value>,

    #[serde(default)]
    op: Option<String>,

    #[serde(default)]
    state: Option<String>,

    #[serde(default)]
    qdef: Option<Value>,
}

#[derive(Debug, Serialize)]
struct SidecarResponse {
    id: Option<Value>,
    ok: bool,
    choice: usize,
    raw_seq_len: usize,
    seq_len: usize,
    marker_count: usize,
    raw_state_len: usize,
    state_len: usize,
    state_truncated: bool,
    serialize_ms: f64,
    infer_ms: f64,
    latency_ms: f64,
}

fn emit_json<T: Serialize, W: Write>(out: &mut W, value: &T) {
    serde_json::to_writer(&mut *out, value).unwrap();

    out.write_all(b"\n").unwrap();
    out.flush().unwrap();
}

fn scalar_value(v: &Value) -> bool {
    !matches!(v, Value::Array(_) | Value::Object(_))
}

fn validate_qdef(qdef: &Value) -> Result<(), String> {
    let obj = qdef.as_object().ok_or("qdef must be an object")?;

    let qtype = obj
        .get("type")
        .and_then(Value::as_str)
        .ok_or("qdef.type must be a string")?;

    if !matches!(qtype, "choice" | "score" | "noul") {
        return Err(format!("unknown qdef.type: {qtype}"));
    }

    let instructions = obj.get("instructions").ok_or("qdef.instructions missing")?;

    if !scalar_value(instructions) {
        return Err("qdef.instructions must be scalar".to_string());
    }

    match qtype {
        "choice" => {
            let criteria = obj
                .get("criteria")
                .and_then(Value::as_object)
                .ok_or("choice criteria must be an object")?;

            if criteria.is_empty() {
                return Err("choice criteria must not be empty".to_string());
            }

            for (k, v) in criteria {
                if py_truthy(v) && !scalar_value(v) {
                    return Err(format!("choice criterion {k:?} must be scalar"));
                }
            }
        }

        "score" => {
            let criteria = obj
                .get("criteria")
                .and_then(Value::as_array)
                .ok_or("score criteria must be an array")?;

            if criteria.is_empty() {
                return Err("score criteria must not be empty".to_string());
            }

            for (i, v) in criteria.iter().enumerate() {
                if !scalar_value(v) {
                    return Err(format!("score criterion {i} must be scalar"));
                }
            }
        }

        "noul" => {
            if let Some(criteria) = obj.get("criteria")
                && !criteria.is_null()
                && let Some(criteria) = criteria.as_object()
            {
                for k in ["false", "true"] {
                    if let Some(v) = criteria.get(k)
                        && py_truthy(v)
                        && !scalar_value(v)
                    {
                        return Err(format!("noul criterion {k:?} must be scalar"));
                    }
                }
            }
        }

        _ => unreachable!(),
    }

    Ok(())
}

fn main() {
    let config = RuntimeConfig::from_env();

    eprintln!("verdict2 sidecar");

    eprintln!("model: {}", config.model_path);

    eprintln!("tokenizer: {}", config.tokenizer_path);

    eprintln!("formulation: {}", config.formulation);

    match &config.compile_cache_dir {
        Some(path) => {
            eprintln!("compile cache: {path}");
        }

        None => {
            eprintln!("compile cache: disabled");
        }
    }

    match &config.runtime_cache_capacity {
        Some(cap) => {
            eprintln!("CPU_RUNTIME_CACHE_CAPACITY={cap}");
        }

        None => {
            eprintln!("CPU_RUNTIME_CACHE_CAPACITY=<default>");
        }
    }

    let mut runtime = VerdictRuntime::load(&config);

    eprintln!("tokenizer load: {:.3} ms", runtime.tokenizer_load_ms());

    eprintln!("model compile: {:.3} ms", runtime.model_compile_ms());

    eprintln!("ready");

    /*
     * stdout is protocol only.
     * Everything operational goes to stderr.
     */

    let stdin = io::stdin();

    let mut stdout = io::stdout().lock();

    for line in stdin.lock().lines() {
        let line = match line {
            Ok(x) => x,

            Err(e) => {
                eprintln!("stdin error: {e}");
                break;
            }
        };

        if line.trim().is_empty() {
            continue;
        }

        let req: SidecarRequest = match serde_json::from_str(&line) {
            Ok(x) => x,

            Err(e) => {
                emit_json(
                    &mut stdout,
                    &serde_json::json!({
                        "id": null,
                        "ok": false,
                        "error":
                            format!(
                                "invalid JSON: {e}"
                            ),
                    }),
                );

                continue;
            }
        };

        let response_id = req.id.clone();

        let op = req.op.as_deref().unwrap_or("infer");

        match op {
            "ping" => {
                emit_json(
                    &mut stdout,
                    &serde_json::json!({
                        "id": response_id,
                        "ok": true,
                        "op": "pong",
                    }),
                );

                continue;
            }

            "shutdown" => {
                emit_json(
                    &mut stdout,
                    &serde_json::json!({
                        "id": response_id,
                        "ok": true,
                        "op": "shutdown",
                    }),
                );

                break;
            }

            "infer" => {}

            other => {
                emit_json(
                    &mut stdout,
                    &serde_json::json!({
                        "id": response_id,
                        "ok": false,
                        "error":
                            format!(
                                "unknown op: {other}"
                            ),
                    }),
                );

                continue;
            }
        }

        let state = match req.state {
            Some(x) => x,

            None => {
                emit_json(
                    &mut stdout,
                    &serde_json::json!({
                        "id": response_id,
                        "ok": false,
                        "error": "state missing",
                    }),
                );

                continue;
            }
        };

        let qdef = match req.qdef {
            Some(x) => x,

            None => {
                emit_json(
                    &mut stdout,
                    &serde_json::json!({
                        "id": response_id,
                        "ok": false,
                        "error": "qdef missing",
                    }),
                );

                continue;
            }
        };

        if let Err(e) = validate_qdef(&qdef) {
            emit_json(
                &mut stdout,
                &serde_json::json!({
                    "id": response_id,
                    "ok": false,
                    "error": e,
                }),
            );

            continue;
        }

        let total_start = Instant::now();

        let record = Record {
            index: 0,
            state,
            qdef,
            label: 0,
        };

        let serialize_start = Instant::now();

        let mut built = runtime.build_record(&record);
        let raw_seq_len = built.sequence_length();

        let serialize_ms = serialize_start.elapsed().as_secs_f64() * 1000.0;

        let infer_start = Instant::now();

        let choice = runtime.infer_built(&mut built);

        let infer_ms = infer_start.elapsed().as_secs_f64() * 1000.0;

        let response = SidecarResponse {
            id: response_id,
            ok: true,
            choice,
            raw_seq_len,
            seq_len: built.sequence_length(),
            marker_count: built.marker_count(),
            raw_state_len: built.raw_state_len(),
            state_len: built.state_len(),
            state_truncated: built.state_truncated(),
            serialize_ms,
            infer_ms,

            latency_ms: total_start.elapsed().as_secs_f64() * 1000.0,
        };

        emit_json(&mut stdout, &response);
    }

    eprintln!("stdin closed; exiting");
}
