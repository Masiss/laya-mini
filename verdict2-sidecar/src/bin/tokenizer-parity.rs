use serde::Deserialize;

use std::env;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::time::Instant;

use tokenizers::Tokenizer;

#[derive(Debug, Deserialize)]
struct Case {
    method: String,
    text: String,
    add_special_tokens: bool,
    ids: Vec<u32>,
}

fn first_diff(expected: &[u32], got: &[u32]) -> Option<usize> {
    let n = expected.len().min(got.len());

    for i in 0..n {
        if expected[i] != got[i] {
            return Some(i);
        }
    }

    if expected.len() != got.len() {
        return Some(n);
    }

    None
}

fn main() {
    let home = env::var("HOME").expect("HOME not set");

    let tokenizer_path = env::args()
        .nth(1)
        .unwrap_or_else(|| format!("{home}/app/laya-mini/verdict2-base/tokenizer.json"));

    let parity_path = env::args()
        .nth(2)
        .unwrap_or_else(|| format!("{home}/app/laya-mini/tokenizer-parity.jsonl"));

    println!("============================================================");
    println!("VERDICT2 TOKENIZER PARITY");
    println!("============================================================");

    println!("tokenizer: {tokenizer_path}");
    println!("cases:     {parity_path}");

    let t0 = Instant::now();

    let tokenizer = Tokenizer::from_file(&tokenizer_path).expect("failed to load tokenizer.json");

    println!("load:      {:.3} ms", t0.elapsed().as_secs_f64() * 1000.0);

    println!();
    println!("SPECIAL TOKEN CHECK");
    println!("-------------------");

    let expected_specials = [
        ("[UNK]", 50280u32),
        ("[CLS]", 50281u32),
        ("[SEP]", 50282u32),
        ("[PAD]", 50283u32),
        ("[MASK]", 50284u32),
    ];

    for (token, expected) in expected_specials {
        let got = tokenizer
            .token_to_id(token)
            .unwrap_or_else(|| panic!("missing special token {token}"));

        println!("{token:6} expected={expected} got={got}");

        assert_eq!(got, expected, "special token ID mismatch for {token}");
    }

    let f = File::open(&parity_path).expect("failed to open parity jsonl");

    let reader = BufReader::new(f);

    let mut total = 0usize;
    let mut exact = 0usize;
    let mut total_tokens = 0usize;

    let mut failures = 0usize;

    let t0 = Instant::now();

    for (line_no, line) in reader.lines().enumerate() {
        let line = line.expect("failed reading jsonl");

        if line.trim().is_empty() {
            continue;
        }

        let case: Case = serde_json::from_str(&line)
            .unwrap_or_else(|e| panic!("JSON parse failed line {}: {}", line_no + 1, e,));

        let encoding = tokenizer
            .encode(case.text.as_str(), case.add_special_tokens)
            .unwrap_or_else(|e| panic!("tokenize failed line {}: {}", line_no + 1, e,));

        let got = encoding.get_ids();

        total += 1;
        total_tokens += got.len();

        if got == case.ids.as_slice() {
            exact += 1;
            continue;
        }

        failures += 1;

        if failures <= 10 {
            let d = first_diff(&case.ids, got);

            println!();
            println!(
                "MISMATCH line={} method={} specials={}",
                line_no + 1,
                case.method,
                case.add_special_tokens,
            );

            println!("text={:?}", case.text);

            println!(
                "expected_len={} got_len={} first_diff={:?}",
                case.ids.len(),
                got.len(),
                d,
            );

            if let Some(i) = d {
                let lo = i.saturating_sub(5);

                let hi_e = (i + 6).min(case.ids.len());

                let hi_g = (i + 6).min(got.len());

                println!("expected[{}..{}]={:?}", lo, hi_e, &case.ids[lo..hi_e],);

                println!("got     [{}..{}]={:?}", lo, hi_g, &got[lo..hi_g],);
            }
        }
    }

    let elapsed = t0.elapsed();

    println!();
    println!("============================================================");
    println!("RESULT");
    println!("============================================================");

    println!("cases:        {total}");
    println!("exact:        {exact}");
    println!("mismatches:   {failures}");

    if total > 0 {
        println!("exact ratio:  {:.8}", exact as f64 / total as f64);
    }

    println!("tokens:       {total_tokens}");

    println!("elapsed:      {:.3} ms", elapsed.as_secs_f64() * 1000.0);

    if total > 0 {
        println!(
            "per case:     {:.3} us",
            elapsed.as_secs_f64() * 1_000_000.0 / total as f64
        );
    }

    if failures != 0 {
        panic!(
            "TOKENIZER PARITY FAILED: \
             {failures}/{total} mismatched"
        );
    }

    println!();
    println!("TOKENIZER PARITY OK");
}
