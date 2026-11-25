#![allow(
    non_camel_case_types,
    non_snake_case,
    non_upper_case_globals,
    dead_code
)]

mod ov {
    include!(concat!(env!("OUT_DIR"), "/bindings.rs"));
}

use std::env;
use std::ffi::{CStr, CString};
use std::fs;
use std::os::raw::{c_char, c_void};
use std::path::{Path, PathBuf};
use std::ptr;
use std::time::Instant;

fn cstr(s: &str) -> CString {
    CString::new(s).expect("NUL in CString")
}

fn error_string(ptr: *const c_char) -> String {
    if ptr.is_null() {
        return "<null>".to_string();
    }

    unsafe { CStr::from_ptr(ptr).to_string_lossy().into_owned() }
}

fn check(status: ov::ov_status_e, op: &str) {
    if status as i32 == 0 {
        return;
    }

    let info = unsafe { error_string(ov::ov_get_error_info(status)) };

    let last = unsafe { error_string(ov::ov_get_last_err_msg()) };

    panic!("{op} failed\nstatus={status:?}\ninfo={info}\nlast={last}");
}

#[derive(Debug)]
struct InputSpec {
    name: String,
    dtype: String,
    shape: Vec<i64>,
    file: String,
}

#[derive(Debug)]
struct FixtureMeta {
    tag: String,
    dev_index: usize,
    seq_len: usize,
    expected_pred: usize,
    label: usize,

    inputs: Vec<InputSpec>,

    output_index: usize,
    output_shape: Vec<i64>,
    output_file: String,
}

fn parse_shape(s: &str) -> Vec<i64> {
    if s.is_empty() {
        return vec![];
    }

    s.split(',').map(|x| x.parse::<i64>().unwrap()).collect()
}

fn parse_meta(path: &Path) -> FixtureMeta {
    let text = fs::read_to_string(path).expect("failed to read meta.txt");

    let mut tag = None;
    let mut dev_index = None;
    let mut seq_len = None;
    let mut expected_pred = None;
    let mut label = None;

    let mut inputs = Vec::new();

    let mut output_index = None;
    let mut output_shape = None;
    let mut output_file = None;

    for line in text.lines() {
        if line.trim().is_empty() {
            continue;
        }

        let parts: Vec<_> = line.split('|').collect();

        match parts[0] {
            "info" => match parts[1] {
                "tag" => {
                    tag = Some(parts[2].to_string());
                }

                "dev_index" => {
                    dev_index = Some(parts[2].parse().unwrap());
                }

                "seq_len" => {
                    seq_len = Some(parts[2].parse().unwrap());
                }

                "expected_pred" => {
                    expected_pred = Some(parts[2].parse().unwrap());
                }

                "label" => {
                    label = Some(parts[2].parse().unwrap());
                }

                x => panic!("unknown info key: {x}"),
            },

            "input" => {
                assert_eq!(parts.len(), 5);

                inputs.push(InputSpec {
                    name: parts[1].to_string(),
                    dtype: parts[2].to_string(),
                    shape: parse_shape(parts[3]),
                    file: parts[4].to_string(),
                });
            }

            "output" => {
                assert_eq!(parts.len(), 5);
                assert_eq!(parts[2], "f32");

                output_index = Some(parts[1].parse().unwrap());

                output_shape = Some(parse_shape(parts[3]));

                output_file = Some(parts[4].to_string());
            }

            x => panic!("unknown meta line type: {x}"),
        }
    }

    FixtureMeta {
        tag: tag.unwrap(),
        dev_index: dev_index.unwrap(),
        seq_len: seq_len.unwrap(),
        expected_pred: expected_pred.unwrap(),
        label: label.unwrap(),

        inputs,

        output_index: output_index.unwrap(),
        output_shape: output_shape.unwrap(),
        output_file: output_file.unwrap(),
    }
}

fn read_i64(path: &Path) -> Vec<i64> {
    let b = fs::read(path).unwrap();

    assert_eq!(b.len() % 8, 0);

    b.chunks_exact(8)
        .map(|x| i64::from_le_bytes(x.try_into().unwrap()))
        .collect()
}

fn read_i32(path: &Path) -> Vec<i32> {
    let b = fs::read(path).unwrap();

    assert_eq!(b.len() % 4, 0);

    b.chunks_exact(4)
        .map(|x| i32::from_le_bytes(x.try_into().unwrap()))
        .collect()
}

fn read_f32(path: &Path) -> Vec<f32> {
    let b = fs::read(path).unwrap();

    assert_eq!(b.len() % 4, 0);

    b.chunks_exact(4)
        .map(|x| f32::from_le_bytes(x.try_into().unwrap()))
        .collect()
}

enum HostData {
    I64(Vec<i64>),
    I32(Vec<i32>),
    I8(Vec<i8>),
    U8(Vec<u8>),
    Bool(Vec<u8>),
}

impl HostData {
    fn ptr(&mut self) -> *mut c_void {
        match self {
            HostData::I64(v) => v.as_mut_ptr().cast(),

            HostData::I32(v) => v.as_mut_ptr().cast(),

            HostData::I8(v) => v.as_mut_ptr().cast(),

            HostData::U8(v) => v.as_mut_ptr().cast(),

            HostData::Bool(v) => v.as_mut_ptr().cast(),
        }
    }

    fn len(&self) -> usize {
        match self {
            HostData::I64(v) => v.len(),
            HostData::I32(v) => v.len(),
            HostData::I8(v) => v.len(),
            HostData::U8(v) => v.len(),
            HostData::Bool(v) => v.len(),
        }
    }

    fn element_type(&self) -> ov::ov_element_type_e {
        match self {
            HostData::I64(_) => ov::ov_element_type_e::I64,

            HostData::I32(_) => ov::ov_element_type_e::I32,

            HostData::I8(_) => ov::ov_element_type_e::I8,

            HostData::U8(_) => ov::ov_element_type_e::U8,

            HostData::Bool(_) => ov::ov_element_type_e::OV_BOOLEAN,
        }
    }
}

fn load_host_data(dtype: &str, path: &Path) -> HostData {
    match dtype {
        "i64" => HostData::I64(read_i64(path)),

        "i32" => HostData::I32(read_i32(path)),

        "i8" => HostData::I8(
            fs::read(path)
                .unwrap()
                .into_iter()
                .map(|x| x as i8)
                .collect(),
        ),

        "u8" => HostData::U8(fs::read(path).unwrap()),

        "bool" => HostData::Bool(fs::read(path).unwrap()),

        x => panic!("unsupported input dtype: {x}"),
    }
}

struct BoundTensor {
    tensor: *mut ov::ov_tensor_t,
    shape: ov::ov_shape_t,

    // Must outlive OpenVINO tensor because tensor wraps this memory.
    _data: HostData,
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

fn product(shape: &[i64]) -> usize {
    shape.iter().map(|&x| x as usize).product()
}

fn create_bound_tensor(dir: &Path, spec: &InputSpec) -> BoundTensor {
    let mut data = load_host_data(&spec.dtype, &dir.join(&spec.file));

    let expected_elements = product(&spec.shape);

    assert_eq!(
        data.len(),
        expected_elements,
        "element count mismatch for {}",
        spec.name,
    );

    let mut shape: ov::ov_shape_t = unsafe { std::mem::zeroed() };

    check(
        unsafe { ov::ov_shape_create(spec.shape.len() as _, spec.shape.as_ptr(), &mut shape) },
        &format!("ov_shape_create({})", spec.name),
    );

    let mut tensor: *mut ov::ov_tensor_t = ptr::null_mut();

    check(
        unsafe {
            ov::ov_tensor_create_from_host_ptr(data.element_type(), shape, data.ptr(), &mut tensor)
        },
        &format!("ov_tensor_create_from_host_ptr({})", spec.name),
    );

    assert!(!tensor.is_null());

    BoundTensor {
        tensor,
        shape,
        _data: data,
    }
}

fn argmax(v: &[f32]) -> usize {
    v.iter()
        .enumerate()
        .max_by(|(_, a), (_, b)| a.total_cmp(b))
        .map(|(i, _)| i)
        .unwrap()
}

fn run_fixture(request: *mut ov::ov_infer_request_t, dir: &Path) {
    let meta = parse_meta(&dir.join("meta.txt"));

    let expected = read_f32(&dir.join(&meta.output_file));

    assert_eq!(expected.len(), product(&meta.output_shape),);

    let mut tensors: Vec<BoundTensor> = Vec::with_capacity(meta.inputs.len());

    for spec in &meta.inputs {
        let bound = create_bound_tensor(dir, spec);

        let name = cstr(&spec.name);

        check(
            unsafe { ov::ov_infer_request_set_tensor(request, name.as_ptr(), bound.tensor) },
            &format!("set_tensor({})", spec.name),
        );

        tensors.push(bound);
    }

    let t0 = Instant::now();

    check(
        unsafe { ov::ov_infer_request_infer(request) },
        "ov_infer_request_infer",
    );

    let elapsed = t0.elapsed().as_secs_f64() * 1000.0;

    let mut output: *mut ov::ov_tensor_t = ptr::null_mut();

    check(
        unsafe {
            ov::ov_infer_request_get_output_tensor_by_index(request, meta.output_index, &mut output)
        },
        "get_output_tensor_by_index",
    );

    assert!(!output.is_null());

    let mut n: usize = 0;

    check(
        unsafe { ov::ov_tensor_get_size(output, &mut n) },
        "ov_tensor_get_size",
    );

    let mut raw: *mut c_void = ptr::null_mut();

    check(
        unsafe { ov::ov_tensor_data(output, &mut raw) },
        "ov_tensor_data",
    );

    assert!(!raw.is_null());

    let got = unsafe { std::slice::from_raw_parts(raw as *const f32, n) };

    assert_eq!(got.len(), expected.len(), "output length mismatch",);

    let bitwise = got
        .iter()
        .zip(&expected)
        .all(|(a, b)| a.to_bits() == b.to_bits());

    let max_abs = got
        .iter()
        .zip(&expected)
        .map(|(a, b)| (*a - *b).abs())
        .fold(0.0_f32, f32::max);

    let got_pred = argmax(got);

    let expected_pred = argmax(&expected);

    println!(
        "{:<6} dev={:<3} seq={:<3} \
         logits={:<2} infer={:>8.3} ms \
         bitwise={} max_abs={:.9e} \
         py_pred={} rust_pred={} label={}",
        meta.tag,
        meta.dev_index,
        meta.seq_len,
        got.len(),
        elapsed,
        bitwise,
        max_abs,
        expected_pred,
        got_pred,
        meta.label,
    );

    assert_eq!(expected_pred, meta.expected_pred,);

    assert_eq!(got_pred, expected_pred, "prediction mismatch",);

    assert!(max_abs <= 1e-5, "numeric parity failed: max_abs={max_abs}");

    unsafe {
        ov::ov_tensor_free(output);
    }

    // tensors drop here, AFTER inference/output read.
}

fn main() {
    let home = env::var("HOME").unwrap();

    let model = env::args()
        .nth(1)
        .unwrap_or_else(|| format!("{home}/app/laya-mini/verdict2-w8.xml"));

    let fixtures = env::args()
        .nth(2)
        .unwrap_or_else(|| format!("{home}/app/laya-mini/verdict2-rust-fixtures"));

    println!("============================================================");
    println!("VERDICT2 RUST / OPENVINO PARITY");
    println!("============================================================");

    println!("model:    {model}");
    println!("fixtures: {fixtures}");

    let affinity = fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|s| {
            s.lines()
                .find(|x| x.starts_with("Cpus_allowed_list:"))
                .map(|x| x.split_once(':').unwrap().1.trim().to_string())
        })
        .unwrap_or_else(|| "<unknown>".to_string());

    println!("affinity: {affinity}");

    let model_c = cstr(&model);
    let device = cstr("CPU");

    // Keep all backing CStrings alive until compile returns.
    let kv = vec![
        (cstr("PERFORMANCE_HINT"), cstr("LATENCY")),
        (cstr("INFERENCE_NUM_THREADS"), cstr("6")),
        (cstr("NUM_STREAMS"), cstr("1")),
        (cstr("ENABLE_HYPER_THREADING"), cstr("NO")),
        (cstr("ENABLE_CPU_PINNING"), cstr("YES")),
        (cstr("DYNAMIC_QUANTIZATION_GROUP_SIZE"), cstr("32")),
    ];

    let props: Vec<ov::ov_property_t> = kv
        .iter()
        .map(|(k, v)| ov::ov_property_t {
            key: k.as_ptr(),
            value: v.as_ptr() as *const c_void,
        })
        .collect();

    let mut core: *mut ov::ov_core_t = ptr::null_mut();

    check(unsafe { ov::ov_core_create(&mut core) }, "ov_core_create");

    let mut compiled: *mut ov::ov_compiled_model_t = ptr::null_mut();

    let t0 = Instant::now();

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
        "compile_model_from_file_props",
    );

    println!("compile: {:.3} s", t0.elapsed().as_secs_f64());

    let mut request: *mut ov::ov_infer_request_t = ptr::null_mut();

    check(
        unsafe { ov::ov_compiled_model_create_infer_request(compiled, &mut request) },
        "create_infer_request",
    );

    println!();
    println!("tag    fixture / numerical parity");
    println!("------------------------------------------------------------");

    for tag in ["short", "median", "long"] {
        run_fixture(request, &PathBuf::from(&fixtures).join(tag));
    }

    println!("------------------------------------------------------------");
    println!("PARITY OK");

    unsafe {
        ov::ov_infer_request_free(request);
        ov::ov_compiled_model_free(compiled);
        ov::ov_core_free(core);
    }
}
