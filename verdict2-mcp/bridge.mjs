import net from "node:net";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod/v4";

const execFileAsync = promisify(execFile);
const runtimeDir = process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid()}`;
const socketPath = process.env.V2_BROKER_SOCKET ?? join(runtimeDir, "verdict2-broker.sock");
const MAX_RESPONSE_BYTES = 1_048_576;

function requestOnce(path, payload) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path });
    let done = false;
    let chunks = [];
    let size = 0;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    // Includes up to 60 s cold startup, then serialized requests from other agents.
    socket.setTimeout(150_000, () => finish(new Error("Verdict2 response timeout")));
    socket.once("connect", () => socket.write(JSON.stringify(payload) + "\n"));
    socket.on("data", (chunk) => {
      const newline = chunk.indexOf(10);
      const part = newline >= 0 ? chunk.subarray(0, newline) : chunk;
      size += part.length;
      if (size > MAX_RESPONSE_BYTES) return finish(new Error("Verdict2 response too large"));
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
    socket.once("close", () => finish(new Error("Verdict2 broker closed without a response")));
  });
}

export async function brokerRequest(payload, { path = socketPath, startService = true } = {}) {
  try {
    return await requestOnce(path, payload);
  } catch (error) {
    if (!startService || !["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
    await execFileAsync("systemctl", ["--user", "start", "verdict2-broker.service"], {
      timeout: 10_000,
      env: {
        ...process.env,
        XDG_RUNTIME_DIR: runtimeDir,
        DBUS_SESSION_BUS_ADDRESS:
          process.env.DBUS_SESSION_BUS_ADDRESS ?? `unix:path=${runtimeDir}/bus`,
      },
    });
    // systemd reports service startup before a newly started socket is always ready.
    let lastError;
    for (let i = 0; i < 20; i++) {
      try {
        return await requestOnce(path, payload);
      } catch (retryError) {
        lastError = retryError;
        if (!["ENOENT", "ECONNREFUSED"].includes(retryError.code)) throw retryError;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    throw lastError;
  }
}

export async function decide({ state, question, options }, request = brokerRequest) {
  if (new Set(options.map((x) => x.id)).size !== options.length)
    throw new Error("Option ids must be unique");
  const criteria = Object.create(null);
  for (const option of options) criteria[option.id] = option.text;
  const id = randomUUID();
  const response = await request({
    id,
    state,
    qdef: { type: "choice", instructions: question, criteria },
  });
  if (response?.id !== id) throw new Error("Verdict2 returned a mismatched request id");
  if (response.ok !== true) throw new Error(response.error ?? "Verdict2 inference failed");
  if (
    !Number.isInteger(response.choice) ||
    response.choice < 0 ||
    response.choice >= options.length
  ) {
    throw new Error("Verdict2 returned an invalid choice index");
  }
  return {
    choice: response.choice,
    option_id: options[response.choice].id,
    option_text: options[response.choice].text,
    latency_ms: response.latency_ms,
    infer_ms: response.infer_ms,
    broker_queue_ms: response.broker_queue_ms,
    broker_total_ms: response.broker_total_ms,
  };
}

const server = new McpServer({ name: "verdict2-local", version: "0.1.0" });
server.registerTool(
  "verdict_decide",
  {
    description:
      "Local typed-choice adviser for bounded decisions. Use when the current task reaches a meaningful choice between 2–8 genuinely plausible options and the available evidence does not clearly select one. This includes implementation approaches, runtime/configuration choices, experiment direction, trade-offs, and keep/reject/investigate decisions. Gather reasonably available evidence first, then call this tool when multiple options remain defensible. Do not use when there is only one reasonable action, or when a test, specification, measurement, runtime result, or hard project constraint already determines the answer. Provide concise decision-relevant evidence and explicit options. The result is advisory; the agent retains control and should prefer stronger objective evidence when available. Model input is limited to 512 tokens and may truncate long state text.",
    inputSchema: {
      state: z
        .string()
        .min(1)
        .max(8000)
        .describe("Concise evidence and context; put decision-relevant details first."),
      question: z.string().min(1).max(1000).describe("Precisely what choice should be made?"),
      options: z
        .array(
          z.object({
            id: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/),
            text: z.string().min(1).max(400),
          }),
        )
        .min(2)
        .max(8)
        .describe("Ordered choices; ids must be unique; returned choice is zero-based."),
    },
  },
  async (params) => {
    try {
      const result = await decide(params);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: String(error.message ?? error) }] };
    }
  },
);

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  server.connect(new StdioServerTransport()).catch((error) => {
    console.error("Verdict2 MCP bridge:", error);
    process.exitCode = 1;
  });
}
