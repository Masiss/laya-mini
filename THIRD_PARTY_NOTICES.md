# Third-party notices

This repository publishes original W8 runtime source and tests. It deliberately does **not** include model weights, datasets, tokenizer corpora, OpenVINO shared libraries, `node_modules/`, Python virtualenvs or Cargo build output.

Third-party components used at build or runtime:

- Rust crate `tokenizers` and its transitive dependencies (Hugging Face ecosystem).
- Rust crates `serde`, `serde_json`, `libc`, `bindgen` and transitive dependencies.
- Node packages `@modelcontextprotocol/sdk` and `zod` for the MCP bridge.
- OpenVINO runtime libraries, supplied separately on the host.
- A W8 quantized decision model and tokenizer, supplied separately by the operator.

Each component remains under its own upstream license. This repository does not grant rights to those components. Before redistributing a runnable bundle, verify the model/tokenizer provenance and licenses and include the applicable upstream notices.

The original code in this snapshot has no separate license grant added; all rights are retained by the author unless a license file is added in a future commit.
