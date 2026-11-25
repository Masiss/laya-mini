use serde::Deserialize;
use serde_json::Value;

use std::env;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::time::Instant;

use tokenizers::Tokenizer;

const MAX_LEN: usize = 512;
const HEAD_MAX_LEN: usize = 192;

const CLS_ID: u32 = 50281;
const SEP_ID: u32 = 50282;
const MASK_ID: u32 = 50284;

const MASK_TOKEN: &str = "[MASK]";

#[derive(Debug, Deserialize)]
struct Record {
    index: usize,
    case_id: String,
    workflow: String,
    qid: String,
    state: String,
    qdef: Value,
    expected: Expected,
}

#[derive(Debug, Deserialize)]
struct Expected {
    input_ids: Vec<u32>,
    attention_mask: Vec<i64>,
    marker_pos: Vec<u32>,
    marker_mask: Vec<bool>,
    qtype: Vec<i64>,
}

#[derive(Debug)]
struct Built {
    input_ids: Vec<u32>,
    attention_mask: Vec<i64>,
    marker_pos: Vec<u32>,
    marker_mask: Vec<bool>,
    qtype: Vec<i64>,
}

fn py_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(x) => *x,
        Value::Number(n) => {
            if let Some(x) = n.as_i64() {
                x != 0
            } else if let Some(x) = n.as_u64() {
                x != 0
            } else if let Some(x) = n.as_f64() {
                x != 0.0
            } else {
                true
            }
        }
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
    }
}

fn py_str(v: &Value) -> String {
    match v {
        Value::Null => "None".to_string(),

        Value::Bool(true) => "True".to_string(),
        Value::Bool(false) => "False".to_string(),

        Value::Number(n) => n.to_string(),

        Value::String(s) => s.clone(),

        // We don't expect structured criteria values in this
        // dataset. Fail loudly rather than silently diverging
        // from Python repr semantics.
        Value::Array(_) | Value::Object(_) => {
            panic!(
                "structured value encountered where Python str() \
                 semantics would need explicit emulation: {v:?}"
            )
        }
    }
}

fn qtype_id(qtype: &str) -> i64 {
    match qtype {
        "choice" => 0,
        "score" => 1,
        "noul" => 2,
        x => panic!("unknown qtype: {x}"),
    }
}

fn render_options(qtype: &str, criteria: Option<&Value>) -> Vec<String> {
    match qtype {
        "choice" => {
            let obj = criteria
                .expect("choice criteria missing")
                .as_object()
                .expect("choice criteria is not object");

            // IMPORTANT:
            // preserve_order feature makes this match
            // Python list(criteria.keys()) insertion order.
            obj.iter()
                .map(|(k, v)| {
                    if py_truthy(v) {
                        format!("{}: {}", k, py_str(v),)
                    } else {
                        k.clone()
                    }
                })
                .collect()
        }

        "score" => {
            let arr = criteria
                .expect("score criteria missing")
                .as_array()
                .expect("score criteria is not array");

            arr.iter()
                .enumerate()
                .map(|(i, v)| format!("level {}: {}", i, py_str(v),))
                .collect()
        }

        "noul" => {
            let obj = criteria.and_then(Value::as_object);

            ["false", "true"]
                .into_iter()
                .map(|k| {
                    let custom = obj.and_then(|o| o.get(k));

                    let text = match custom {
                        Some(v) if py_truthy(v) => py_str(v),

                        _ if k == "false" => "no, the statement does not hold".to_string(),

                        _ => "yes, the statement holds".to_string(),
                    };

                    format!("{k}: {text}")
                })
                .collect()
        }

        x => panic!("unknown qtype: {x}"),
    }
}

fn encode_no_special(tokenizer: &Tokenizer, text: &str) -> Vec<u32> {
    tokenizer
        .encode(text, false)
        .unwrap_or_else(|e| panic!("tokenization failed for {text:?}: {e}"))
        .get_ids()
        .to_vec()
}

fn build(tokenizer: &Tokenizer, record: &Record) -> Built {
    let qdef = record.qdef.as_object().expect("qdef is not object");

    let qtype = qdef
        .get("type")
        .and_then(Value::as_str)
        .expect("qdef.type missing");

    let texts = render_options(qtype, qdef.get("criteria"));

    // option_order is None in load_items(), therefore:
    // order = range(len(texts))
    let instructions_value = qdef.get("instructions").expect("qdef.instructions missing");

    let instructions = py_str(instructions_value).replace(MASK_TOKEN, " ");

    let head_text = format!("{} question: {}", qtype, instructions,);

    let mut head_ids = encode_no_special(tokenizer, &head_text);

    let mut opt_ids: Vec<Vec<u32>> = Vec::with_capacity(texts.len());

    for text in &texts {
        let clean = text.replace(MASK_TOKEN, " ");

        // Python:
        // tokenizer(" " + text)[...][:48]
        let body_text = format!(" {clean}");

        let mut body = encode_no_special(tokenizer, &body_text);

        body.truncate(48);

        let mut option = Vec::with_capacity(body.len() + 1);

        option.push(MASK_ID);
        option.extend(body);

        opt_ids.push(option);
    }

    // Python uses signed integer arithmetic here.
    let opt_total: usize = opt_ids.iter().map(Vec::len).sum();

    let mut budget: isize = HEAD_MAX_LEN as isize - opt_total as isize;

    if budget < 16 {
        let denom = std::cmp::max(1, opt_ids.len());

        let per = std::cmp::max(4, (HEAD_MAX_LEN - 16) / denom);

        for option in &mut opt_ids {
            option.truncate(per);
        }

        let total: usize = opt_ids.iter().map(Vec::len).sum();

        budget = HEAD_MAX_LEN as isize - total as isize;
    }

    let head_limit = std::cmp::max(8isize, budget) as usize;

    head_ids.truncate(head_limit);

    let mut ids = Vec::<u32>::new();

    ids.push(CLS_ID);
    ids.extend(head_ids);
    ids.push(SEP_ID);

    let mut markers = Vec::<u32>::new();

    for option in opt_ids {
        markers.push(ids.len() as u32);

        ids.extend(option);
    }

    ids.push(SEP_ID);

    // Python:
    // room = max(0, max_len - len(ids) - 1)
    let room = MAX_LEN.saturating_sub(ids.len() + 1);

    let state_text = record.state.replace(MASK_TOKEN, " ");

    let mut state_ids = encode_no_special(tokenizer, &state_text);

    state_ids.truncate(room);

    ids.extend(state_ids);
    ids.push(SEP_ID);
    ids.truncate(MAX_LEN);

    if markers.iter().any(|&m| m as usize >= MAX_LEN) {
        panic!(
            "serializer unexpectedly produced \
             marker >= max_len"
        );
    }

    // collate([item]) with batch size one:
    let attention_mask = vec![1i64; ids.len()];

    let marker_mask = vec![true; markers.len()];

    Built {
        input_ids: ids,
        attention_mask,
        marker_pos: markers,
        marker_mask,
        qtype: vec![qtype_id(qtype)],
    }
}

fn first_diff<T: PartialEq>(a: &[T], b: &[T]) -> Option<usize> {
    let n = a.len().min(b.len());

    for i in 0..n {
        if a[i] != b[i] {
            return Some(i);
        }
    }

    if a.len() != b.len() {
        return Some(n);
    }

    None
}

fn report_u32(name: &str, expected: &[u32], got: &[u32]) {
    let diff = first_diff(expected, got);

    eprintln!(
        "{name}: expected_len={} got_len={} first_diff={diff:?}",
        expected.len(),
        got.len(),
    );

    if let Some(i) = diff {
        let lo = i.saturating_sub(8);

        let e_hi = (i + 9).min(expected.len());

        let g_hi = (i + 9).min(got.len());

        eprintln!("expected[{lo}..{e_hi}]={:?}", &expected[lo..e_hi],);

        eprintln!("got     [{lo}..{g_hi}]={:?}", &got[lo..g_hi],);
    }
}

fn main() {
    let home = env::var("HOME").expect("HOME missing");

    let tokenizer_path = env::args()
        .nth(1)
        .unwrap_or_else(|| format!("{home}/app/laya-mini/verdict2-base/tokenizer.json"));

    let cases_path = env::args()
        .nth(2)
        .unwrap_or_else(|| format!("{home}/app/laya-mini/serializer-parity-dev800.jsonl"));

    println!("============================================================");
    println!("VERDICT2 RUST SERIALIZER PARITY");
    println!("============================================================");

    println!("tokenizer: {tokenizer_path}");
    println!("cases:     {cases_path}");

    let tokenizer = Tokenizer::from_file(&tokenizer_path).expect("failed loading tokenizer");

    assert_eq!(tokenizer.token_to_id("[CLS]"), Some(CLS_ID),);

    assert_eq!(tokenizer.token_to_id("[SEP]"), Some(SEP_ID),);

    assert_eq!(tokenizer.token_to_id("[MASK]"), Some(MASK_ID),);

    let file = File::open(&cases_path).expect("failed opening cases");

    let reader = BufReader::new(file);

    let mut total = 0usize;

    let mut ids_ok = 0usize;
    let mut attn_ok = 0usize;
    let mut mpos_ok = 0usize;
    let mut mmask_ok = 0usize;
    let mut qtype_ok = 0usize;

    let mut all_ok = 0usize;

    let mut shown_failures = 0usize;

    let started = Instant::now();

    for (line_no, line) in reader.lines().enumerate() {
        let line = line.expect("failed reading JSONL");

        if line.trim().is_empty() {
            continue;
        }

        let record: Record = serde_json::from_str(&line)
            .unwrap_or_else(|e| panic!("JSON error line {}: {}", line_no + 1, e,));

        let got = build(&tokenizer, &record);

        total += 1;

        let a = got.input_ids == record.expected.input_ids;

        let b = got.attention_mask == record.expected.attention_mask;

        let c = got.marker_pos == record.expected.marker_pos;

        let d = got.marker_mask == record.expected.marker_mask;

        let e = got.qtype == record.expected.qtype;

        ids_ok += a as usize;
        attn_ok += b as usize;
        mpos_ok += c as usize;
        mmask_ok += d as usize;
        qtype_ok += e as usize;

        if a && b && c && d && e {
            all_ok += 1;
            continue;
        }

        shown_failures += 1;

        if shown_failures <= 10 {
            eprintln!();
            eprintln!(
                "MISMATCH line={} dev_index={} case={} workflow={} qid={}",
                line_no + 1,
                record.index,
                record.case_id,
                record.workflow,
                record.qid,
            );

            if !a {
                report_u32("input_ids", &record.expected.input_ids, &got.input_ids);
            }

            if !b {
                eprintln!("attention_mask mismatch");
            }

            if !c {
                report_u32("marker_pos", &record.expected.marker_pos, &got.marker_pos);
            }

            if !d {
                eprintln!("marker_mask mismatch");
            }

            if !e {
                eprintln!(
                    "qtype expected={:?} got={:?}",
                    record.expected.qtype, got.qtype,
                );
            }
        }
    }

    let elapsed = started.elapsed();

    println!();
    println!("============================================================");
    println!("RESULT");
    println!("============================================================");

    println!("input_ids:      {ids_ok}/{total}");

    println!("attention_mask: {attn_ok}/{total}");

    println!("marker_pos:     {mpos_ok}/{total}");

    println!("marker_mask:    {mmask_ok}/{total}");

    println!("qtype:          {qtype_ok}/{total}");

    println!("ALL FIVE:       {all_ok}/{total}");

    println!("elapsed:        {:.3} ms", elapsed.as_secs_f64() * 1000.0);

    if total > 0 {
        println!(
            "per item:       {:.3} us",
            elapsed.as_secs_f64() * 1_000_000.0 / total as f64
        );
    }

    if all_ok != total {
        panic!(
            "SERIALIZER PARITY FAILED: \
             {all_ok}/{total}"
        );
    }

    println!();
    println!("SERIALIZER PARITY OK");
}
