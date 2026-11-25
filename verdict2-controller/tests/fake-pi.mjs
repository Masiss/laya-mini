/**
 * Minimal faithful ExtensionAPI mock for load-time tests.
 *
 * Faithfulness notes (from installed Pi 1.1.0 docs + types.d.ts):
 *   - on() handlers run in registration order and are awaited, so a slow
 *     handler delays the event. This is exactly what the blocking test checks.
 *   - ctx.executeTool() issues a nested call whose tool_call/tool_result
 *     events carry parentToolCallId.
 *   - ctx.ui.setStatus() is how an extension writes the footer/status bar.
 */

export function createFakePi() {
  const handlers = new Map();
  const tools = new Map();
  const commands = new Map();
  const entries = [];
  const nestedCalls = [];
  const statusCalls = [];
  const notifications = [];
  let modelRequests = 0;

  function on(name, handler) {
    if (!handlers.has(name)) handlers.set(name, []);
    handlers.get(name).push(handler);
    return () => {
      const list = handlers.get(name) ?? [];
      const index = list.indexOf(handler);
      if (index >= 0) list.splice(index, 1);
    };
  }

  async function dispatch(name, event) {
    const list = handlers.get(name) ?? [];
    let result;
    for (const handler of list) {
      // Real Pi awaits each handler in order.
      result = await handler(event, ctxFor());
    }
    return result;
  }

  function ctxFor(overrides = {}) {
    return {
      cwd: process.cwd(),
      mode: "tui",
      hasUI: true,
      ui: {
        notify(message, type) {
          notifications.push({ message, type });
        },
        setStatus(key, text) {
          statusCalls.push({ key, text });
        },
        confirm: async () => true,
        select: async () => undefined,
        input: async () => "",
        onTerminalInput: () => () => {},
      },
      signal: undefined,
      isIdle: () => true,
      isProjectTrusted: () => true,
      getContextUsage: () => undefined,
      getSystemPrompt: () => "",
      abort() {},
      shutdown() {},
      hasPendingMessages: () => false,
      compact() {},
      executeTool: async (toolName, args) => executeNested(toolName, args),
      ...overrides,
    };
  }

  async function executeNested(toolName, args, parentToolCallId = "root-tc") {
    const toolCallId = `${parentToolCallId}/${nestedCalls.length + 1}`;
    nestedCalls.push({ toolName, args, toolCallId, parentToolCallId });
    // Nested calls flow through the same hooks with parentToolCallId set.
    await dispatch("tool_call", { type: "tool_call", toolName, toolCallId, parentToolCallId, input: args });
    const tool = tools.get(toolName);
    let content = [{ type: "text", text: `${toolName} ok` }];
    let isError = false;
    if (tool) {
      const result = await tool.execute(toolCallId, args, undefined, undefined, ctxFor({ parentToolCallId }));
      content = result.content;
      isError = Boolean(result.isError);
    }
    await dispatch("tool_result", {
      type: "tool_result",
      toolName,
      toolCallId,
      parentToolCallId,
      input: args,
      content,
      isError,
    });
    return { toolName, toolCallId, content, isError };
  }

  const pi = {
    on,
    registerTool(definition) {
      tools.set(definition.name, definition);
    },
    registerCommand(name, definition) {
      commands.set(name, definition);
    },
    registerShortcut() {},
    registerFlag() {},
    appendEntry(customType, data) {
      entries.push({ customType, data });
    },
    getAllTools() {
      return [...tools.keys()].map((name) => ({ name }));
    },
    sendMessage() {},
    sendUserMessage() {},
    setActiveTools() {},
    events: { on: () => () => {}, emit() {} },
  };

  return {
    pi,
    tools,
    commands,
    entries,
    nestedCalls,
    statusCalls,
    notifications,
    dispatch,
    get modelRequests() {
      return modelRequests;
    },
    recordModelRequest() {
      modelRequests += 1;
    },
    get stats() {
      return pi.__verdict2ControllerStats;
    },
  };
}
