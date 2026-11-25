# Building the Rust sidecar

`verdict2-sidecar` links against the OpenVINO C API. The build script no longer assumes a developer-specific virtualenv path; it reads:

- `OPENVINO_ROOT` — OpenVINO installation root (default `/usr`).
- `OPENVINO_INCLUDE_DIR` — directory containing `openvino/c/openvino.h` (default `$OPENVINO_ROOT/include`).
- `OPENVINO_LIB_DIR` — directory containing `libopenvino_c.so` and `libopenvino.so` (default `$OPENVINO_ROOT/lib`).

The generated bindgen extern blocks are annotated with `#[link(name = "openvino_c")]` so every binary target links the C API reliably.

## Example with a Python OpenVINO wheel

Some wheels ship only versioned shared objects (`libopenvino_c.so.2640`, `libopenvino.so.2640`). Create unversioned linker symlinks in an ignored local directory:

```bash
cd verdict2-sidecar
OV=/path/to/openvino
mkdir -p .build-ov/lib
ln -sf "$OV/libs/libopenvino_c.so.2640" .build-ov/lib/libopenvino_c.so
ln -sf "$OV/libs/libopenvino.so.2640"   .build-ov/lib/libopenvino.so
OPENVINO_ROOT="$OV" \
OPENVINO_INCLUDE_DIR="$OV/include" \
OPENVINO_LIB_DIR="$PWD/.build-ov/lib" \
cargo build --release
```

For a system OpenVINO install with `/usr/include/openvino/c/openvino.h` and `/usr/lib/libopenvino_c.so`, no variables are needed:

```bash
cd verdict2-sidecar && cargo build --release
```

The runtime still needs a licensed model, tokenizer and matching OpenVINO libraries supplied by the operator; those artifacts are intentionally not in this repository.
