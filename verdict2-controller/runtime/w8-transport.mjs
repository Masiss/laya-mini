/**
 * W8 transport for the Verdict2 System-1 controller.
 *
 * Wire contract verified in G0 against:
 *   - verdict2-mcp/bridge.mjs          (client side, unix socket, one JSON line)
 *   - verdict2-broker/broker.mjs       (queue, timeouts, error replies)
 *   - verdict2-sidecar/src/bin/verdict2.rs (stdin/stdout JSON protocol)
 *
 * This module never touches production code. It only speaks the documented
 * broker protocol and returns structured results. It adds no confidence or
 * logits that W8 does not emit.
 */

import net from "node:net";
import path from "node:path";
import { randomUUID } from "node:crypto";

/** Matches verdict2-mcp/bridge.mjs socket timeout. */
export const DEFAULT_TIMEOUT_MS = 150_000;
/** Matches broker/bridge response cap. */
export const MAX_RESPONSE_BYTES = 1_048_576;

export function brokerSocketPath(env = process.env) {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const runtimeDir = env.XDG_RUNTIME_DIR ?? `/run/user/${uid}`;
  return env.V2_BROKER_SOCKET ?? path.join(runtimeDir, "verdict2-broker.sock");
}

function abortError() {
  const error = new Error("verdict2 request aborted");
  error.name = "AbortError";
  error.code = "aborted";
  return error;
}

/**
 * Send one JSON line to the broker socket and resolve with the parsed reply.
 * Rejects on transport error, timeout, abort, oversized or malformed reply.
 */
export function requestBroker(payload, options = {}) {
  const {
    socketPath = brokerSocketPath(),
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
  } = options;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());

    const socket = net.createConnection({ path: socketPath });
    const chunks = [];
    let size = 0;
    let done = false;

    const timer = setTimeout(() => {
      finish(Object.assign(new Error("verdict2 response timeout"), { code: "timeout" }));
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    const onAbort = () => finish(abortError());

    function finish(error, value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    }

    signal?.addEventListener("abort", onAbort, { once: true });

    socket.once("connect", () => socket.write(`${JSON.stringify(payload)}\n`));
    socket.on("data", (chunk) => {
      const newline = chunk.indexOf(10);
      const part = newline >= 0 ? chunk.subarray(0, newline) : chunk;
      size += part.length;
      if (size > MAX_RESPONSE_BYTES) {
        return finish(new Error("verdict2 response too large"));
      }
      chunks.push(part);
      if (newline >= 0) {
        try {
          finish(null, JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (error) {
          finish(error);
        }
      }
    });
    socket.once("error", (error) => finish(error));
    socket.once("close", () => finish(new Error("verdict2 broker closed without a response")));
  });
}

/**
 * Typed-choice call. Mirrors bridge.decide() validation so the controller
 * cannot accept a malformed/out-of-range choice even if W8 misbehaves.
 *
 * @returns {Promise<{choice:number, option_id:string, option_text:string, raw:object}>}
 */
export async function decideChoice(request, options = {}) {
  const { state, question, options: choices, requestClass } = request;
  if (new Set(choices.map((x) => x.id)).size !== choices.length) {
    throw new Error("Option ids must be unique");
  }
  const criteria = Object.create(null);
  for (const option of choices) criteria[option.id] = option.text;

  const id = options.id ?? randomUUID();
  const payload = {
    id,
    state,
    qdef: { type: "choice", instructions: question, criteria },
  };
  if (requestClass) payload.request_class = requestClass;

  const raw = await (options.request ?? requestBroker)(payload, options);
  if (raw?.id !== id) throw new Error("verdict2 returned a mismatched request id");
  if (raw.ok !== true) throw new Error(raw.error ?? "verdict2 inference failed");
  if (!Number.isInteger(raw.choice) || raw.choice < 0 || raw.choice >= choices.length) {
    throw new Error("verdict2 returned an invalid choice index");
  }
  return {
    choice: raw.choice,
    option_id: choices[raw.choice].id,
    option_text: choices[raw.choice].text,
    raw,
  };
}

/** Cheap liveness probe (sidecar op=ping). Does not run inference. */
export async function pingBroker(options = {}) {
  const id = options.id ?? randomUUID();
  return (options.request ?? requestBroker)({ id, op: "ping" }, options);
}
