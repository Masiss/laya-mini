use std::env;
use std::path::PathBuf;

fn env_path(key: &str) -> Option<PathBuf> {
    env::var(key).ok().filter(|v| !v.is_empty()).map(PathBuf::from)
}

fn main() {
    let root = env_path("OPENVINO_ROOT").unwrap_or_else(|| PathBuf::from("/usr"));
    let include = env_path("OPENVINO_INCLUDE_DIR").unwrap_or_else(|| root.join("include"));
    let lib = env_path("OPENVINO_LIB_DIR").unwrap_or_else(|| root.join("lib"));

    let bindings = bindgen::Builder::default()
        .header_contents("wrapper.h", "#include <openvino/c/openvino.h>\n")
        .clang_arg(format!("-I{}", include.display()))
        .allowlist_type("ov_.*")
        .allowlist_function("ov_.*")
        .rustified_enum("ov_element_type_e")
        .rustified_enum("ov_status_e")
        .generate_comments(false)
        .generate()
        .expect("failed to generate OpenVINO bindings; set OPENVINO_INCLUDE_DIR");

    let out = PathBuf::from(env::var("OUT_DIR").unwrap());
    let bindings_path = out.join("bindings.rs");
    bindings
        .write_to_file(&bindings_path)
        .expect("failed to write bindings");

    // Bindgen emits many `unsafe extern "C"` blocks without a #[link] attribute.
    // Cargo's build-script link directive is not always propagated to every
    // binary target, so attach the native library directly to each block.
    let generated = std::fs::read_to_string(&bindings_path).expect("failed to read bindings");
    let linked = generated.replace(
        "unsafe extern \"C\" {",
        "#[link(name = \"openvino_c\")]\nunsafe extern \"C\" {",
    );
    std::fs::write(&bindings_path, linked).expect("failed to write linked bindings");

    println!("cargo:rustc-link-search=native={}", lib.display());
    println!("cargo:rustc-link-lib=dylib=openvino_c");
    println!("cargo:rustc-link-arg=-Wl,-rpath,$ORIGIN/../lib");
    for key in ["OPENVINO_ROOT", "OPENVINO_INCLUDE_DIR", "OPENVINO_LIB_DIR"] {
        println!("cargo:rerun-if-env-changed={key}");
    }
    println!("cargo:rerun-if-changed=build.rs");
}
