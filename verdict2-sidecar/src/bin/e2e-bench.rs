#![allow(
    non_camel_case_types,
    non_snake_case,
    non_upper_case_globals,
    dead_code
)]

use std::env;
use std::fs::File;
use std::io::{BufRead, BufReader, Write};
use std::time::Instant;

use verdict2_sidecar::{Record, RuntimeConfig, VerdictRuntime};

fn process_cpu_seconds() -> f64 {
    let mut usage = std::mem::MaybeUninit::<libc::rusage>::uninit();
    let rc = unsafe { libc::getrusage(libc::RUSAGE_SELF, usage.as_mut_ptr()) };
    assert_eq!(rc, 0, "getrusage failed");
    let usage = unsafe { usage.assume_init() };
    usage.ru_utime.tv_sec as f64
        + usage.ru_utime.tv_usec as f64 * 1e-6
        + usage.ru_stime.tv_sec as f64
        + usage.ru_stime.tv_usec as f64 * 1e-6
}

fn percentile(xs: &[f64], p: f64) -> f64 {
    let mut v = xs.to_vec();

    v.sort_by(|a, b| a.total_cmp(b));

    let i = ((v.len() - 1) as f64 * p).round() as usize;

    v[i]
}

fn main() {
    let home = env::var("HOME").unwrap();

    let config = RuntimeConfig::from_env();

    let data_path = format!("{home}/app/laya-mini/rust-e2e-dev800.jsonl");

    println!("model: {}", config.model_path);
    println!("device: {}", config.device);
    if config.device == "CPU" { println!("inference threads: {}", config.inference_threads); }

    println!("============================================================");
    println!("VERDICT2 FULL RUST E2E");
    println!("============================================================");

    match &config.compile_cache_dir {
        Some(path) => {
            println!("compile cache: {path}");
        }

        None => {
            println!("compile cache: disabled");
        }
    }

    match &config.runtime_cache_capacity {
        Some(cap) => {
            println!("CPU_RUNTIME_CACHE_CAPACITY={cap}");
        }

        None => {
            println!("CPU_RUNTIME_CACHE_CAPACITY=<default>");
        }
    }

    let file = File::open(&data_path).unwrap();

    let records: Vec<Record> = BufReader::new(file)
        .lines()
        .filter_map(Result::ok)
        .filter(|x| !x.trim().is_empty())
        .map(|x| serde_json::from_str(&x).unwrap())
        .collect();

    assert_eq!(records.len(), 800);

    let mut runtime = VerdictRuntime::load(&config);

    println!("tokenizer load: {:.3} ms", runtime.tokenizer_load_ms());

    println!("model compile:  {:.3} ms", runtime.model_compile_ms());

    if env::var("V2_COMPILE_ONLY").as_deref() == Ok("1") {
        println!("compile-only: done");
        return;
    }

    println!();
    println!("warming 40 real shapes...");

    for j in 0..40 {
        let i = (j as f64 * 799.0 / 39.0).round() as usize;

        let mut b = runtime.build_record(&records[i]);

        runtime.infer_built(&mut b);
    }

    println!("benchmarking DEV800...");
    println!();

    let mut infer_times = Vec::<f64>::with_capacity(800);

    let mut e2e_times = Vec::<f64>::with_capacity(800);

    let mut serialize_times = Vec::<f64>::with_capacity(800);

    let mut correct = 0usize;
    // Optional DEV-only audit: persist predictions after timing, never during inference.
    let predictions_out = env::var_os("V2_PREDICTIONS_OUT");
    let mut predictions = Vec::new();
    let cpu_start = process_cpu_seconds();

    for (i, record) in records.iter().enumerate() {
        let e2e_start = Instant::now();

        let ser_start = Instant::now();

        let mut built = runtime.build_record(record);

        let ser_ms = ser_start.elapsed().as_secs_f64() * 1000.0;

        let infer_start = Instant::now();

        let pred = runtime.infer_built(&mut built);

        let infer_ms = infer_start.elapsed().as_secs_f64() * 1000.0;

        let e2e_ms = e2e_start.elapsed().as_secs_f64() * 1000.0;

        serialize_times.push(ser_ms);

        infer_times.push(infer_ms);

        e2e_times.push(e2e_ms);

        correct += (pred == record.label) as usize;
        if predictions_out.is_some() {
            predictions.push((
                record.index,
                pred,
                record.label,
                record.qdef["type"].as_str().unwrap_or("unknown").to_string(),
            ));
        }

        if (i + 1) % 200 == 0 {
            let avg = e2e_times.iter().sum::<f64>() / e2e_times.len() as f64;

            println!(
                "{}/800 acc={:.4} e2e_avg={:.2}ms",
                i + 1,
                correct as f64 / (i + 1) as f64,
                avg,
            );
        }
    }

    let cpu_e2e = process_cpu_seconds() - cpu_start;
    let mean = |v: &[f64]| v.iter().sum::<f64>() / v.len() as f64;

    println!();
    println!("============================================================");
    println!("RESULT");
    println!("============================================================");

    println!("accuracy:  {}/800 = {:.5}", correct, correct as f64 / 800.0);

    println!();
    println!("serialize avg: {:.3} ms", mean(&serialize_times));
    println!("e2e CPU total (including serialization/progress): {:.2} s", cpu_e2e);
    println!("e2e CPU per request: {:.4} s", cpu_e2e / records.len() as f64);

    println!();
    println!("infer avg: {:.2} ms", mean(&infer_times));

    println!("infer p50: {:.2} ms", percentile(&infer_times, 0.50));

    println!("infer p90: {:.2} ms", percentile(&infer_times, 0.90));

    println!("infer p95: {:.2} ms", percentile(&infer_times, 0.95));

    println!("infer p99: {:.2} ms", percentile(&infer_times, 0.99));

    println!();
    println!("e2e avg:   {:.2} ms", mean(&e2e_times));

    println!("e2e p50:   {:.2} ms", percentile(&e2e_times, 0.50));

    println!("e2e p90:   {:.2} ms", percentile(&e2e_times, 0.90));

    println!("e2e p95:   {:.2} ms", percentile(&e2e_times, 0.95));

    println!("e2e p99:   {:.2} ms", percentile(&e2e_times, 0.99));

    if let Some(path) = predictions_out {
        let mut out = std::io::BufWriter::new(File::create(path).expect("create DEV predictions"));
        for (index, pred, label, qtype) in predictions {
            serde_json::to_writer(&mut out, &serde_json::json!({
                "index": index, "pred": pred, "label": label, "qtype": qtype
            })).expect("write DEV prediction");
            writeln!(out).expect("write DEV prediction newline");
        }
        out.flush().expect("flush DEV predictions");
    }
}
