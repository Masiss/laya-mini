#![allow(
    non_camel_case_types,
    non_snake_case,
    non_upper_case_globals,
    dead_code
)]

pub mod ov {
    include!(concat!(env!("OUT_DIR"), "/bindings.rs"));
}

use serde::Deserialize;
use serde_json::Value;

use std::env;
use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_void};
use std::ptr;
use std::time::Instant;

use tokenizers::Tokenizer;

const MAX_LEN: usize = 512;
const HEAD_MAX_LEN: usize = 192;

const CLS_ID: u32 = 50281;
const SEP_ID: u32 = 50282;
const MASK_ID: u32 = 50284;

const MASK_TOKEN: &str = "[MASK]";

#[derive(Debug, Deserialize)]
pub struct Record {
    pub index: usize,
    pub state: String,
    pub qdef: Value,
    pub label: usize,
}

pub struct Built {
    input_ids: Vec<i64>,
    attention_mask: Vec<i64>,
    marker_pos: Vec<i64>,
    marker_mask: Vec<u8>,
    qtype: Vec<i64>,
    raw_state_len: usize,
    state_len: usize,
    state_truncated: bool,
}

impl Built {
    pub fn sequence_length(&self) -> usize {
        self.input_ids.len()
    }

    pub fn marker_count(&self) -> usize {
        self.marker_pos.len()
    }

    pub fn input_ids(&self) -> &[i64] {
        &self.input_ids
    }

    pub fn attention_mask(&self) -> &[i64] {
        &self.attention_mask
    }

    pub fn marker_pos(&self) -> &[i64] {
        &self.marker_pos
    }

    pub fn marker_mask(&self) -> &[u8] {
        &self.marker_mask
    }

    pub fn qtype(&self) -> &[i64] {
        &self.qtype
    }

    pub fn raw_state_len(&self) -> usize {
        self.raw_state_len
    }

    pub fn state_len(&self) -> usize {
        self.state_len
    }

    pub fn state_truncated(&self) -> bool {
        self.state_truncated
    }
}

pub fn cstr(s: &str) -> CString {
    CString::new(s).expect("NUL in CString")
}

fn error_string(ptr: *const c_char) -> String {
    if ptr.is_null() {
        return "<null>".to_string();
    }

    unsafe { CStr::from_ptr(ptr).to_string_lossy().into_owned() }
}

pub fn check(status: ov::ov_status_e, op: &str) {
    if status as i32 == 0 {
        return;
    }

    let info = unsafe { error_string(ov::ov_get_error_info(status)) };

    let last = unsafe { error_string(ov::ov_get_last_err_msg()) };

    panic!(
        "{op} failed\n\
         status={status:?}\n\
         info={info}\n\
         last={last}"
    );
}

pub fn py_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(x) => *x,
        Value::Number(n) => n.as_f64().map(|x| x != 0.0).unwrap_or(true),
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

        Value::Array(_) | Value::Object(_) => {
            panic!("unexpected structured Python str() value: {v:?}")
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
                .expect("choice criteria not object");

            obj.iter()
                .map(|(k, v)| {
                    if py_truthy(v) {
                        format!("{}: {}", k, py_str(v))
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
                .expect("score criteria not array");

            arr.iter()
                .enumerate()
                .map(|(i, v)| format!("level {}: {}", i, py_str(v)))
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
    tokenizer.encode(text, false).unwrap().get_ids().to_vec()
}

pub fn build(tokenizer: &Tokenizer, record: &Record) -> Built {
    let qdef = record.qdef.as_object().unwrap();

    let qtype = qdef.get("type").and_then(Value::as_str).unwrap();

    let texts = render_options(qtype, qdef.get("criteria"));

    let instructions = py_str(qdef.get("instructions").unwrap()).replace(MASK_TOKEN, " ");

    let mut head_ids =
        encode_no_special(tokenizer, &format!("{} question: {}", qtype, instructions));

    let mut opt_ids = Vec::<Vec<u32>>::new();

    for text in &texts {
        let clean = text.replace(MASK_TOKEN, " ");

        let mut body = encode_no_special(tokenizer, &format!(" {clean}"));

        body.truncate(48);

        let mut o = Vec::with_capacity(body.len() + 1);

        o.push(MASK_ID);
        o.extend(body);

        opt_ids.push(o);
    }

    let total: usize = opt_ids.iter().map(Vec::len).sum();

    let mut budget = HEAD_MAX_LEN as isize - total as isize;

    if budget < 16 {
        let per = std::cmp::max(4, (HEAD_MAX_LEN - 16) / std::cmp::max(1, opt_ids.len()));

        for o in &mut opt_ids {
            o.truncate(per);
        }

        budget = HEAD_MAX_LEN as isize - opt_ids.iter().map(Vec::len).sum::<usize>() as isize;
    }

    head_ids.truncate(std::cmp::max(8isize, budget) as usize);

    let mut ids = Vec::<u32>::new();

    ids.push(CLS_ID);
    ids.extend(head_ids);
    ids.push(SEP_ID);

    let mut markers = Vec::<u32>::new();

    for o in opt_ids {
        markers.push(ids.len() as u32);
        ids.extend(o);
    }

    ids.push(SEP_ID);

    let room = MAX_LEN.saturating_sub(ids.len() + 1);

    let mut state = encode_no_special(tokenizer, &record.state.replace(MASK_TOKEN, " "));
    let raw_state_len = state.len();

    state.truncate(room);
    let state_len = state.len();

    ids.extend(state);
    ids.push(SEP_ID);
    ids.truncate(MAX_LEN);

    Built {
        input_ids: ids.iter().map(|&x| x as i64).collect(),

        attention_mask: vec![1; ids.len()],

        marker_pos: markers.iter().map(|&x| x as i64).collect(),

        marker_mask: vec![1; markers.len()],

        qtype: vec![qtype_id(qtype)],
        raw_state_len,
        state_len,
        state_truncated: raw_state_len > state_len,
    }
}

fn render_b16_options(qtype: &str, criteria: Option<&Value>) -> Vec<String> {
    match qtype {
        "choice" => {
            let obj = criteria
                .expect("choice criteria missing")
                .as_object()
                .expect("choice criteria not object");

            obj.iter()
                .enumerate()
                .map(|(index, (_key, value))| {
                    if py_truthy(value) {
                        format!("Option: {}", py_str(value))
                    } else {
                        format!("Option {}", index + 1)
                    }
                })
                .collect()
        }

        "score" => {
            let arr = criteria
                .expect("score criteria missing")
                .as_array()
                .expect("score criteria not array");

            arr.iter()
                .enumerate()
                .map(|(index, value)| format!("level {}: {}", index, py_str(value)))
                .collect()
        }

        "noul" => render_options(qtype, criteria),

        x => panic!("unknown qtype: {x}"),
    }
}

/// Build the frozen B16 semantic-option formulation:
/// [CLS] state [SEP] qtype/rubric [SEP] [MASK] option... [SEP].
/// The state is the only intentionally capped segment; all other truncation
/// would be an integration error and is rejected rather than hidden.
pub fn build_b16(tokenizer: &Tokenizer, record: &Record) -> Built {
    let qdef = record.qdef.as_object().unwrap();
    let qtype = qdef.get("type").and_then(Value::as_str).unwrap();
    let instructions = py_str(qdef.get("instructions").unwrap()).replace(MASK_TOKEN, " ");
    let rubric = encode_no_special(tokenizer, &format!("{} question: {}", qtype, instructions));
    let texts = render_b16_options(qtype, qdef.get("criteria"));

    let mut suffix = Vec::<u32>::new();
    suffix.push(SEP_ID);
    suffix.extend(rubric);
    suffix.push(SEP_ID);

    let mut marker_offsets = Vec::<u32>::new();
    for text in texts {
        let clean = text.replace(MASK_TOKEN, " ");
        marker_offsets.push(suffix.len() as u32);
        suffix.push(MASK_ID);
        suffix.extend(encode_no_special(tokenizer, &format!(" {clean}")));
    }
    suffix.push(SEP_ID);

    if suffix.len() + 1 > MAX_LEN {
        panic!("B16 rubric/options exceed MAX_LEN; refusing hidden truncation");
    }

    let room = MAX_LEN - 1 - suffix.len();
    let mut state = encode_no_special(tokenizer, &record.state.replace(MASK_TOKEN, " "));
    let raw_state_len = state.len();
    state.truncate(room);
    let state_len = state.len();

    let mut ids = Vec::<u32>::with_capacity(1 + state_len + suffix.len());
    ids.push(CLS_ID);
    ids.extend(state);
    ids.extend(suffix);
    if ids.len() > MAX_LEN {
        panic!("B16 serializer exceeded MAX_LEN");
    }

    let markers = marker_offsets
        .iter()
        .map(|offset| 1 + state_len as u32 + offset)
        .collect::<Vec<_>>();

    Built {
        input_ids: ids.iter().map(|&x| x as i64).collect(),
        attention_mask: vec![1; ids.len()],
        marker_pos: markers.iter().map(|&x| x as i64).collect(),
        marker_mask: vec![1; markers.len()],
        qtype: vec![qtype_id(qtype)],
        raw_state_len,
        state_len,
        state_truncated: raw_state_len > state_len,
    }
}

struct BoundTensor {
    tensor: *mut ov::ov_tensor_t,
    shape: ov::ov_shape_t,
}

impl Drop for BoundTensor {
    fn drop(&mut self) {
        unsafe {
            if !self.tensor.is_null() {
                ov::ov_tensor_free(self.tensor);
            }

            ov::ov_shape_free(&mut self.shape);
        }
    }
}

fn tensor_i64(data: &mut Vec<i64>, dims: &[i64]) -> BoundTensor {
    let mut shape: ov::ov_shape_t = unsafe { std::mem::zeroed() };

    check(
        unsafe { ov::ov_shape_create(dims.len() as _, dims.as_ptr(), &mut shape) },
        "ov_shape_create(i64)",
    );

    let mut tensor = ptr::null_mut();

    check(
        unsafe {
            ov::ov_tensor_create_from_host_ptr(
                ov::ov_element_type_e::I64,
                shape,
                data.as_mut_ptr() as *mut c_void,
                &mut tensor,
            )
        },
        "tensor_create(i64)",
    );

    BoundTensor { tensor, shape }
}

fn tensor_bool(data: &mut Vec<u8>, dims: &[i64]) -> BoundTensor {
    let mut shape: ov::ov_shape_t = unsafe { std::mem::zeroed() };

    check(
        unsafe { ov::ov_shape_create(dims.len() as _, dims.as_ptr(), &mut shape) },
        "ov_shape_create(bool)",
    );

    let mut tensor = ptr::null_mut();

    check(
        unsafe {
            ov::ov_tensor_create_from_host_ptr(
                ov::ov_element_type_e::OV_BOOLEAN,
                shape,
                data.as_mut_ptr() as *mut c_void,
                &mut tensor,
            )
        },
        "tensor_create(bool)",
    );

    BoundTensor { tensor, shape }
}

fn set_tensor(request: *mut ov::ov_infer_request_t, name: &str, tensor: *mut ov::ov_tensor_t) {
    let name = cstr(name);

    check(
        unsafe { ov::ov_infer_request_set_tensor(request, name.as_ptr(), tensor) },
        "set_tensor",
    );
}

fn infer_one(request: *mut ov::ov_infer_request_t, built: &mut Built) -> usize {
    let seq = built.input_ids.len() as i64;

    let markers = built.marker_pos.len() as i64;

    let t1 = tensor_i64(&mut built.input_ids, &[1, seq]);

    let t2 = tensor_i64(&mut built.attention_mask, &[1, seq]);

    let t3 = tensor_i64(&mut built.marker_pos, &[1, markers]);

    let t4 = tensor_bool(&mut built.marker_mask, &[1, markers]);

    let t5 = tensor_i64(&mut built.qtype, &[1]);

    set_tensor(request, "input_ids", t1.tensor);

    set_tensor(request, "attention_mask", t2.tensor);

    set_tensor(request, "marker_pos", t3.tensor);

    set_tensor(request, "marker_mask", t4.tensor);

    set_tensor(request, "qtype", t5.tensor);

    check(unsafe { ov::ov_infer_request_infer(request) }, "infer");

    let mut output = ptr::null_mut();

    check(
        unsafe { ov::ov_infer_request_get_output_tensor_by_index(request, 0, &mut output) },
        "get output 0",
    );

    let mut n = 0usize;

    check(
        unsafe { ov::ov_tensor_get_size(output, &mut n) },
        "output size",
    );

    let mut raw = ptr::null_mut();

    check(
        unsafe { ov::ov_tensor_data(output, &mut raw) },
        "output data",
    );

    let logits = unsafe { std::slice::from_raw_parts(raw as *const f32, n) };

    let pred = logits
        .iter()
        .enumerate()
        .max_by(|(_, a), (_, b)| a.total_cmp(b))
        .unwrap()
        .0;

    unsafe {
        ov::ov_tensor_free(output);
    }

    pred
}

#[derive(Debug, Clone)]
pub struct RuntimeConfig {
    pub model_path: String,
    pub tokenizer_path: String,
    pub compile_cache_dir: Option<String>,
    pub runtime_cache_capacity: Option<String>,
    pub inference_threads: String,
    pub device: String,
    pub formulation: String,
}

impl RuntimeConfig {
    pub fn from_env() -> Self {
        let home = env::var("HOME").expect("HOME missing");

        let model_path = env::var("V2_MODEL").unwrap_or_else(|_| {
            env::current_exe()
                .ok()
                .and_then(|exe| {
                    exe.parent()
                        .and_then(|bin| bin.parent())
                        .map(|root| root.join("model/verdict2-w8.xml"))
                })
                .filter(|p| p.is_file())
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| format!("{home}/app/laya-mini/verdict2-w8.xml"))
        });

        let tokenizer_path = env::var("V2_TOKENIZER").unwrap_or_else(|_| {
            env::current_exe()
                .ok()
                .and_then(|exe| {
                    exe.parent()
                        .and_then(|bin| bin.parent())
                        .map(|root| root.join("model/tokenizer.json"))
                })
                .filter(|p| p.is_file())
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| format!("{home}/app/laya-mini/verdict2-base/tokenizer.json"))
        });

        let cache = env::var("V2_COMPILE_CACHE_DIR")
            .unwrap_or_else(|_| format!("{home}/.cache/verdict2/openvino"));

        let compile_cache_dir = if cache == "off" { None } else { Some(cache) };

        let runtime_cache_capacity = env::var("V2_CACHE_CAP").ok();
        let inference_threads = env::var("V2_INFERENCE_THREADS").unwrap_or_else(|_| "6".into());
        let parsed_threads = inference_threads
            .parse::<u32>()
            .expect("V2_INFERENCE_THREADS must be a positive integer");
        assert!(parsed_threads > 0, "V2_INFERENCE_THREADS must be positive");
        let device = env::var("V2_DEVICE").unwrap_or_else(|_| "CPU".into());
        assert!(
            matches!(device.as_str(), "CPU" | "GPU"),
            "V2_DEVICE must be CPU or GPU"
        );
        let formulation = env::var("V2_FORMULATION").unwrap_or_else(|_| "legacy".into());
        assert!(
            matches!(formulation.as_str(), "legacy" | "b16"),
            "V2_FORMULATION must be legacy or b16"
        );
        assert!(
            device == "CPU" || runtime_cache_capacity.is_none(),
            "V2_CACHE_CAP is CPU-only; unset it for GPU"
        );

        Self {
            model_path,
            tokenizer_path,
            compile_cache_dir,
            runtime_cache_capacity,
            inference_threads,
            device,
            formulation,
        }
    }
}

pub struct VerdictRuntime {
    tokenizer: Tokenizer,
    formulation: String,

    core: *mut ov::ov_core_t,

    compiled: *mut ov::ov_compiled_model_t,

    request: *mut ov::ov_infer_request_t,

    tokenizer_load_ms: f64,
    model_compile_ms: f64,
}

impl VerdictRuntime {
    pub fn load(config: &RuntimeConfig) -> Self {
        if let Some(cache_dir) = &config.compile_cache_dir {
            std::fs::create_dir_all(cache_dir).expect("failed to create OpenVINO cache dir");
        }

        let tokenizer_start = Instant::now();

        let tokenizer =
            Tokenizer::from_file(&config.tokenizer_path).expect("failed to load tokenizer");

        let tokenizer_load_ms = tokenizer_start.elapsed().as_secs_f64() * 1000.0;

        let mut core = ptr::null_mut();

        check(unsafe { ov::ov_core_create(&mut core) }, "core_create");

        let model_c = cstr(&config.model_path);

        let device = cstr(&config.device);

        let mut kv = vec![
            (cstr("PERFORMANCE_HINT"), cstr("LATENCY")),
            (cstr("NUM_STREAMS"), cstr("1")),
        ];
        if config.device == "CPU" {
            kv.extend([
                (
                    cstr("INFERENCE_NUM_THREADS"),
                    cstr(&config.inference_threads),
                ),
                (cstr("ENABLE_HYPER_THREADING"), cstr("NO")),
                (cstr("ENABLE_CPU_PINNING"), cstr("YES")),
                (cstr("DYNAMIC_QUANTIZATION_GROUP_SIZE"), cstr("32")),
            ]);
        }

        if let Some(cache_dir) = &config.compile_cache_dir {
            kv.push((cstr("CACHE_DIR"), cstr(cache_dir)));
        }

        if config.device == "CPU"
            && let Some(cap) = &config.runtime_cache_capacity
        {
            kv.push((cstr("CPU_RUNTIME_CACHE_CAPACITY"), cstr(cap)));
        }

        let props: Vec<ov::ov_property_t> = kv
            .iter()
            .map(|(k, v)| ov::ov_property_t {
                key: k.as_ptr(),

                value: v.as_ptr() as *const c_void,
            })
            .collect();

        let mut compiled = ptr::null_mut();

        let compile_start = Instant::now();

        check(
            unsafe {
                ov::ov_core_compile_model_from_file_props(
                    core,
                    model_c.as_ptr(),
                    device.as_ptr(),
                    props.len(),
                    props.as_ptr(),
                    &mut compiled,
                )
            },
            "compile",
        );

        let model_compile_ms = compile_start.elapsed().as_secs_f64() * 1000.0;

        let mut request = ptr::null_mut();

        check(
            unsafe { ov::ov_compiled_model_create_infer_request(compiled, &mut request) },
            "create request",
        );

        Self {
            tokenizer,
            formulation: config.formulation.clone(),
            core,
            compiled,
            request,
            tokenizer_load_ms,
            model_compile_ms,
        }
    }

    pub fn tokenizer_load_ms(&self) -> f64 {
        self.tokenizer_load_ms
    }

    pub fn model_compile_ms(&self) -> f64 {
        self.model_compile_ms
    }

    pub fn build_record(&self, record: &Record) -> Built {
        match self.formulation.as_str() {
            "legacy" => build(&self.tokenizer, record),
            "b16" => build_b16(&self.tokenizer, record),
            other => panic!("unsupported formulation: {other}"),
        }
    }

    pub fn infer_built(&mut self, built: &mut Built) -> usize {
        infer_one(self.request, built)
    }
}

impl Drop for VerdictRuntime {
    fn drop(&mut self) {
        unsafe {
            if !self.request.is_null() {
                ov::ov_infer_request_free(self.request);

                self.request = ptr::null_mut();
            }

            if !self.compiled.is_null() {
                ov::ov_compiled_model_free(self.compiled);

                self.compiled = ptr::null_mut();
            }

            if !self.core.is_null() {
                ov::ov_core_free(self.core);

                self.core = ptr::null_mut();
            }
        }
    }
}
