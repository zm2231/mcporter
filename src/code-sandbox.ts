import variant from '@jitl/quickjs-singlefile-mjs-release-sync';
import {
  newQuickJSWASMModuleFromVariant,
  shouldInterruptAfterDeadline,
  type QuickJSContext,
  type QuickJSHandle,
} from 'quickjs-emscripten-core';

export interface SandboxLimits {
  /** Wall-clock budget for the whole script, tool calls included. */
  readonly timeoutMs: number;
  readonly memoryBytes: number;
  readonly maxToolCalls: number;
}

export interface SandboxHost {
  readonly catalog: Readonly<Record<string, readonly string[]>>;
  callTool(server: string, tool: string, args: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
  lookup?(kind: 'search' | 'describe', args: readonly unknown[]): Promise<unknown>;
}

export interface SandboxLogEntry {
  readonly level: 'log' | 'info' | 'warn' | 'error' | 'debug';
  readonly text: string;
}

export type SandboxOutcome =
  | { readonly ok: true; readonly value: unknown; readonly logs: SandboxLogEntry[]; readonly toolCalls: number }
  | { readonly ok: false; readonly error: string; readonly logs: SandboxLogEntry[]; readonly toolCalls: number };

const MAX_STACK_BYTES = 1024 * 1024;
const MAX_LOG_ENTRIES = 1000;

// Runs inside QuickJS before the script. It captures the host bridge in a closure and deletes it from
// globalThis, so a script only reaches tools through `call`, `mcp`, `searchTools` and `describeTool`.
const PRELUDE = String.raw`(() => {
  const host = globalThis.__mcporterHost;
  delete globalThis.__mcporterHost;
  const catalog = JSON.parse(host.catalog);
  const encode = (value) => (value === undefined ? undefined : JSON.stringify(value));
  const decode = (envelope) => {
    const parsed = JSON.parse(envelope);
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.value;
  };
  const call = async (server, tool, args) => {
    if (typeof server !== 'string' || typeof tool !== 'string') {
      throw new TypeError('call(server, tool, args) needs the server and tool names as strings.');
    }
    if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
      throw new TypeError('Tool arguments must be an object, e.g. { query: "x" }.');
    }
    return decode(await host.call(server, tool, encode(args ?? {})));
  };
  const strict = (target, describeMissing) =>
    new Proxy(target, {
      get(object, key) {
        if (typeof key !== 'string' || key === 'then' || key === 'toJSON') return object[key];
        if (!Object.prototype.hasOwnProperty.call(object, key)) throw new Error(describeMissing(key));
        return object[key];
      },
    });
  const servers = {};
  for (const [server, tools] of Object.entries(catalog)) {
    const methods = {};
    for (const tool of tools) methods[tool] = (args) => call(server, tool, args);
    servers[server] = strict(Object.freeze(methods), (tool) =>
      "Server '" + server + "' has no tool '" + tool + "'. Its tools: " + tools.join(', ') + '.'
    );
  }
  const mcp = strict(Object.freeze(servers), (server) =>
    "No server '" + server + "' is served here. Servers: " + Object.keys(catalog).join(', ') + '.'
  );
  const format = (value) => {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return value.stack || String(value);
    try {
      const text = JSON.stringify(value);
      return text === undefined ? String(value) : text;
    } catch {
      return String(value);
    }
  };
  const logger = (level) => (...values) => host.log(level, values.map(format).join(' '));
  const console = Object.freeze({
    log: logger('log'),
    info: logger('info'),
    warn: logger('warn'),
    error: logger('error'),
    debug: logger('debug'),
  });
  const searchTools = async (query, limit) => decode(await host.lookup('search', encode([query, limit])));
  const describeTool = async (server, tool) => decode(await host.lookup('describe', encode([server, tool])));
  for (const [name, value] of Object.entries({ call, mcp, console, searchTools, describeTool })) {
    Object.defineProperty(globalThis, name, { value, writable: false, enumerable: false, configurable: false });
  }
})();`;

// A fresh WebAssembly instance per run: nothing a script does outlives it, and a script that
// exhausts its instance cannot affect the next one.
export async function runSandboxedScript(
  code: string,
  host: SandboxHost,
  limits: SandboxLimits
): Promise<SandboxOutcome> {
  const startedAt = Date.now();
  const deadline = startedAt + limits.timeoutMs;
  const logs: SandboxLogEntry[] = [];
  let droppedLogs = 0;
  let toolCalls = 0;
  let finished = false;

  const module = await newQuickJSWASMModuleFromVariant(variant);
  const runtime = module.newRuntime();
  runtime.setMemoryLimit(limits.memoryBytes);
  runtime.setMaxStackSize(MAX_STACK_BYTES);
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline));
  const context = runtime.newContext();

  const pump = () => {
    if (finished || !context.alive) return;
    const result = runtime.executePendingJobs();
    if (result.error) result.error.dispose();
  };

  const settle = (deferred: ReturnType<QuickJSContext['newPromise']>, envelope: string) => {
    if (finished || !context.alive) return;
    const handle = context.newString(envelope);
    deferred.resolve(handle);
    handle.dispose();
    deferred.dispose();
    pump();
  };

  const bridgeCall = (work: () => Promise<unknown>): QuickJSHandle => {
    const deferred = context.newPromise();
    void work().then(
      (value) => settle(deferred, JSON.stringify({ ok: true, value: value === undefined ? null : value })),
      (error: unknown) => settle(deferred, JSON.stringify({ ok: false, error: describeError(error) }))
    );
    return deferred.handle;
  };

  const hostObject = context.newObject();
  const catalogHandle = context.newString(JSON.stringify(host.catalog));
  context.setProp(hostObject, 'catalog', catalogHandle);
  catalogHandle.dispose();

  const callFn = context.newFunction('call', (serverHandle, toolHandle, argsHandle) => {
    const server = context.getString(serverHandle);
    const tool = context.getString(toolHandle);
    const argsJson = context.typeof(argsHandle) === 'string' ? context.getString(argsHandle) : '{}';
    return bridgeCall(async () => {
      const known = host.catalog[server];
      if (!known?.includes(tool)) {
        throw new Error(`Unknown tool '${server}.${tool}'.`);
      }
      toolCalls += 1;
      if (toolCalls > limits.maxToolCalls) {
        throw new Error(`This script reached the limit of ${limits.maxToolCalls} tool calls.`);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error('The script ran out of time before this tool call.');
      }
      return await host.callTool(server, tool, JSON.parse(argsJson) as Record<string, unknown>, remaining);
    });
  });
  context.setProp(hostObject, 'call', callFn);
  callFn.dispose();

  const lookupFn = context.newFunction('lookup', (kindHandle, argsHandle) => {
    const kind = context.getString(kindHandle) === 'describe' ? 'describe' : 'search';
    const args =
      context.typeof(argsHandle) === 'string' ? (JSON.parse(context.getString(argsHandle)) as unknown[]) : [];
    return bridgeCall(async () => {
      if (!host.lookup) throw new Error(`${kind === 'search' ? 'searchTools' : 'describeTool'} is not available.`);
      return await host.lookup(kind, args);
    });
  });
  context.setProp(hostObject, 'lookup', lookupFn);
  lookupFn.dispose();

  const logFn = context.newFunction('log', (levelHandle, textHandle) => {
    if (logs.length >= MAX_LOG_ENTRIES) {
      droppedLogs += 1;
      return;
    }
    const level = context.getString(levelHandle);
    logs.push({
      level: isLogLevel(level) ? level : 'log',
      text: context.getString(textHandle),
    });
  });
  context.setProp(hostObject, 'log', logFn);
  logFn.dispose();

  context.setProp(context.global, '__mcporterHost', hostObject);
  hostObject.dispose();

  const finish = (outcome: SandboxOutcome): SandboxOutcome => {
    finished = true;
    if (droppedLogs > 0) {
      outcome.logs.push({ level: 'warn', text: `[${droppedLogs} more log lines dropped]` });
    }
    // Each run owns its WebAssembly instance, so it is released whole when unreferenced. Disposing
    // the context by hand would abort the instance if a timed-out tool call still holds a promise.
    return outcome;
  };

  const prelude = context.evalCode(PRELUDE, 'mcporter-prelude.js');
  if (prelude.error) {
    const error = describeVmError(context.dump(prelude.error));
    prelude.error.dispose();
    return finish({ ok: false, error: `Sandbox setup failed: ${error}`, logs, toolCalls });
  }
  prelude.value.dispose();

  // Keep the script on the wrapper's first line so error line numbers match what was sent.
  const evaluated = context.evalCode(`(async () => {${code}\n})()`, 'script.js');
  if (evaluated.error) {
    const error = describeVmError(context.dump(evaluated.error));
    evaluated.error.dispose();
    return finish({ ok: false, error, logs, toolCalls });
  }

  const resultPromise = context.resolvePromise(evaluated.value);
  evaluated.value.dispose();
  pump();

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), Math.max(0, deadline - Date.now()));
  });
  try {
    const settled = await Promise.race([resultPromise, timeout]);
    if (settled === 'timeout') {
      return finish({
        ok: false,
        error: `The script did not finish within ${limits.timeoutMs} ms. Tool calls it started may still complete on their servers.`,
        logs,
        toolCalls,
      });
    }
    if (settled.error) {
      const error = describeVmError(context.dump(settled.error));
      settled.error.dispose();
      return finish({ ok: false, error, logs, toolCalls });
    }
    const value = readResultValue(context, settled.value);
    settled.value.dispose();
    return finish({ ok: true, value, logs, toolCalls });
  } catch (error) {
    return finish({ ok: false, error: describeError(error), logs, toolCalls });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function readResultValue(context: QuickJSContext, handle: QuickJSHandle): unknown {
  if (context.typeof(handle) === 'undefined') {
    return undefined;
  }
  const stringify = context.getProp(context.global, 'JSON');
  const stringifyFn = context.getProp(stringify, 'stringify');
  const serialized = context.callFunction(stringifyFn, stringify, handle);
  stringifyFn.dispose();
  stringify.dispose();
  if (serialized.error) {
    const error = describeVmError(context.dump(serialized.error));
    serialized.error.dispose();
    return `[unserializable result: ${error}]`;
  }
  const text = context.typeof(serialized.value) === 'string' ? context.getString(serialized.value) : undefined;
  serialized.value.dispose();
  return text === undefined ? undefined : (JSON.parse(text) as unknown);
}

function describeVmError(dumped: unknown): string {
  if (dumped && typeof dumped === 'object') {
    const record = dumped as { name?: unknown; message?: unknown; stack?: unknown };
    const head =
      typeof record.message === 'string'
        ? `${typeof record.name === 'string' ? record.name : 'Error'}: ${record.message}`
        : JSON.stringify(dumped);
    const stack = typeof record.stack === 'string' ? record.stack.trim() : '';
    if (head.includes('interrupted')) {
      return 'The script was stopped: it ran past its time limit.';
    }
    return stack ? `${head}\n${stack}` : head;
  }
  const text = String(dumped);
  if (text.includes('out of memory')) {
    return 'The script was stopped: it ran out of memory.';
  }
  return text;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isLogLevel(value: string): value is SandboxLogEntry['level'] {
  return value === 'log' || value === 'info' || value === 'warn' || value === 'error' || value === 'debug';
}
