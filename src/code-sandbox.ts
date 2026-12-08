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
  /** Characters of log text kept for the result; the rest is dropped and counted. */
  readonly maxLogChars: number;
  /** Characters of tool and lookup arguments a script may send to the host in total. */
  readonly maxTransferChars: number;
  /** Characters of serialized result the host reads; a larger result is reported, not copied. */
  readonly maxResultChars: number;
}

export interface SandboxHost {
  readonly catalog: ReadonlyMap<string, readonly string[]>;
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

// QuickJS runs on the host's native stack inside WebAssembly. Past about 192 KB, deep recursion can
// exhaust the host stack before QuickJS notices, on Node in particular; 128 KB keeps its own check first.
const MAX_STACK_BYTES = 128 * 1024;
const STACK_OVERFLOW = 'The script was stopped: its recursion went too deep (stack overflow).';
const MAX_LOG_ENTRIES = 1000;
const MAX_NAME_CHARS = 1024;

// Runs inside QuickJS before the script. It captures the host bridge in a closure and deletes it from
// globalThis, so a script only reaches tools through `call`, `mcp`, `searchTools` and `describeTool`.
// It also keeps its own references to the built-ins it uses: a script can replace JSON.stringify or
// Array.prototype methods, and that must not change what the bridge sends to the host.
const PRELUDE = String.raw`(() => {
  const host = globalThis.__mcporterHost;
  delete globalThis.__mcporterHost;
  const { stringify, parse } = JSON;
  const { apply } = Reflect;
  const { create, freeze, defineProperty, getPrototypeOf } = Object;
  const hasOwn = Object.prototype.hasOwnProperty;
  const isArray = Array.isArray;
  const join = Array.prototype.join;
  const push = Array.prototype.push;
  const slice = String.prototype.slice;
  const ErrorCtor = Error;
  const TypeErrorCtor = TypeError;
  const ProxyCtor = Proxy;
  const StringCtor = String;
  const MapCtor = Map;
  const SetCtor = Set;
  const arrayFrom = Array.from;
  const logLimit = host.logLimit;
  const catalog = parse(host.catalog);
  const encode = (value) => (value === undefined ? undefined : stringify(value));
  const decode = (envelope) => {
    const parsed = parse(envelope);
    if (!parsed.ok) throw new ErrorCtor(parsed.error);
    return parsed.value;
  };
  const isPlainObject = (value) => {
    if (value === null || typeof value !== 'object' || isArray(value)) return false;
    const proto = getPrototypeOf(value);
    return proto === null || proto === Object.prototype;
  };
  const call = async (server, tool, args) => {
    if (typeof server !== 'string' || typeof tool !== 'string') {
      throw new TypeErrorCtor('call(server, tool, args) needs the server and tool names as strings.');
    }
    if (args !== undefined && !isPlainObject(args)) {
      throw new TypeErrorCtor('Tool arguments must be a plain object, e.g. { query: "x" }.');
    }
    return decode(await host.call(server, tool, encode(args === undefined ? {} : args)));
  };
  const names = (list) => apply(join, list, [', ']);
  const strict = (target, describeMissing) =>
    new ProxyCtor(target, {
      get(object, key) {
        if (typeof key !== 'string' || key === 'then' || key === 'toJSON') return undefined;
        if (!apply(hasOwn, object, [key])) throw new ErrorCtor(describeMissing(key));
        return object[key];
      },
    });
  const servers = create(null);
  const serverNames = [];
  for (let index = 0; index < catalog.length; index += 1) {
    const server = catalog[index][0];
    const tools = catalog[index][1];
    apply(push, serverNames, [server]);
    const methods = create(null);
    for (let toolIndex = 0; toolIndex < tools.length; toolIndex += 1) {
      const tool = tools[toolIndex];
      methods[tool] = (args) => call(server, tool, args);
    }
    servers[server] = strict(freeze(methods), (tool) =>
      "Server '" + server + "' has no tool '" + tool + "'. Its tools: " + names(tools) + '.'
    );
  }
  const mcp = strict(freeze(servers), (server) =>
    "No server '" + server + "' is served here. Servers: " + names(serverNames) + '.'
  );
  const toPlain = (key, value) => {
    switch (typeof value) {
      case 'bigint':
        return StringCtor(value) + 'n';
      case 'function':
        return '[function ' + (value.name || 'anonymous') + ']';
      case 'symbol':
        return StringCtor(value);
      case 'object':
        if (value instanceof MapCtor) return arrayFrom(value);
        if (value instanceof SetCtor) return arrayFrom(value);
        if (value instanceof ErrorCtor) {
          return { name: value.name, message: value.message, stack: value.stack };
        }
        return value;
      default:
        return value;
    }
  };
  const serialize = (value) => {
    try {
      return stringify(value, toPlain);
    } catch (error) {
      return stringify('[unserializable result: ' + StringCtor(error && error.message) + ']');
    }
  };
  host.expose(serialize);
  const format = (value) => {
    if (typeof value === 'string') return value;
    if (value instanceof ErrorCtor) return StringCtor(value.stack || value);
    const text = serialize(value);
    return text === undefined ? StringCtor(value) : text;
  };
  const logger = (level) => (...values) => {
    const parts = [];
    for (let index = 0; index < values.length; index += 1) apply(push, parts, [format(values[index])]);
    const text = apply(join, parts, [' ']);
    host.log(level, text.length > logLimit ? apply(slice, text, [0, logLimit]) : text, text.length);
  };
  const console = freeze({
    log: logger('log'),
    info: logger('info'),
    warn: logger('warn'),
    error: logger('error'),
    debug: logger('debug'),
  });
  const searchTools = async (query, limit) => decode(await host.lookup('search', encode([query, limit])));
  const describeTool = async (server, tool) => decode(await host.lookup('describe', encode([server, tool])));
  const globals = { call, mcp, console, searchTools, describeTool };
  for (const name in globals) {
    defineProperty(globalThis, name, { value: globals[name], writable: false, enumerable: false, configurable: false });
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
  let logChars = 0;
  let transferChars = 0;
  let toolCalls = 0;
  let finished = false;

  const module = await newQuickJSWASMModuleFromVariant(variant);
  const runtime = module.newRuntime();
  runtime.setMemoryLimit(limits.memoryBytes);
  runtime.setMaxStackSize(MAX_STACK_BYTES);
  const context = runtime.newContext();

  const fatal = Promise.withResolvers<{ readonly fatal: string }>();

  const pump = () => {
    if (finished || !context.alive) return;
    try {
      const result = runtime.executePendingJobs();
      if (result.error) result.error.dispose();
    } catch (error) {
      fatal.resolve({ fatal: describeHostFailure(error) });
    }
  };

  const settle = (deferred: ReturnType<QuickJSContext['newPromise']>, envelope: string) => {
    if (finished || !context.alive) return;
    const handle = context.newString(envelope);
    deferred.resolve(handle);
    handle.dispose();
    deferred.dispose();
    pump();
  };

  // Reads a VM string only after checking its length, so a script cannot make the host copy more
  // than the budget allows. Strings' length is an own, non-configurable property in the VM.
  const readString = (handle: QuickJSHandle, max: number): string | undefined => {
    if (context.typeof(handle) !== 'string') return undefined;
    const lengthHandle = context.getProp(handle, 'length');
    const length = context.getNumber(lengthHandle);
    lengthHandle.dispose();
    return length > max ? undefined : context.getString(handle);
  };

  const takeTransfer = (handle: QuickJSHandle, what: string): string => {
    const remaining = limits.maxTransferChars - transferChars;
    const text = readString(handle, remaining);
    if (text === undefined) {
      throw new Error(
        context.typeof(handle) === 'string'
          ? `The ${what} would take this script past its ${limits.maxTransferChars}-character limit on data sent to tools.`
          : `The ${what} could not be read.`
      );
    }
    transferChars += text.length;
    return text;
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
  const catalogHandle = context.newString(JSON.stringify([...host.catalog.entries()]));
  context.setProp(hostObject, 'catalog', catalogHandle);
  catalogHandle.dispose();
  const logLimitHandle = context.newNumber(limits.maxLogChars);
  context.setProp(hostObject, 'logLimit', logLimitHandle);
  logLimitHandle.dispose();

  const callFn = context.newFunction('call', (serverHandle, toolHandle, argsHandle) => {
    const server = readString(serverHandle, MAX_NAME_CHARS);
    const tool = readString(toolHandle, MAX_NAME_CHARS);
    let argsText: string | undefined;
    let argsError: unknown;
    try {
      argsText = takeTransfer(argsHandle, 'tool arguments');
    } catch (error) {
      argsError = error;
    }
    return bridgeCall(async () => {
      if (server === undefined || tool === undefined || !host.catalog.get(server)?.includes(tool)) {
        throw new Error(`Unknown tool '${server ?? '?'}.${tool ?? '?'}'.`);
      }
      if (argsError !== undefined || argsText === undefined) throw argsError;
      const args = JSON.parse(argsText) as unknown;
      if (!isPlainRecord(args)) {
        throw new Error('Tool arguments must be a plain object.');
      }
      toolCalls += 1;
      if (toolCalls > limits.maxToolCalls) {
        throw new Error(`This script reached the limit of ${limits.maxToolCalls} tool calls.`);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error('The script ran out of time before this tool call.');
      }
      return await host.callTool(server, tool, args, remaining);
    });
  });
  context.setProp(hostObject, 'call', callFn);
  callFn.dispose();

  const lookupFn = context.newFunction('lookup', (kindHandle, argsHandle) => {
    const kind = readString(kindHandle, MAX_NAME_CHARS) === 'describe' ? 'describe' : 'search';
    let argsText: string | undefined;
    let argsError: unknown;
    try {
      argsText = takeTransfer(argsHandle, `${kind === 'search' ? 'searchTools' : 'describeTool'} arguments`);
    } catch (error) {
      argsError = error;
    }
    return bridgeCall(async () => {
      if (!host.lookup) throw new Error(`${kind === 'search' ? 'searchTools' : 'describeTool'} is not available.`);
      if (argsError !== undefined || argsText === undefined) throw argsError;
      const args = JSON.parse(argsText) as unknown;
      return await host.lookup(kind, Array.isArray(args) ? args : []);
    });
  });
  context.setProp(hostObject, 'lookup', lookupFn);
  lookupFn.dispose();

  const logFn = context.newFunction('log', (levelHandle, textHandle, fullLengthHandle) => {
    const remaining = limits.maxLogChars - logChars;
    const fullLength = context.typeof(fullLengthHandle) === 'number' ? context.getNumber(fullLengthHandle) : 0;
    const text =
      logs.length < MAX_LOG_ENTRIES && remaining > 0 ? readString(textHandle, limits.maxLogChars) : undefined;
    if (text === undefined) {
      droppedLogs += 1;
      return;
    }
    const kept = text.length > remaining ? text.slice(0, remaining) : text;
    logChars += kept.length;
    const level = readString(levelHandle, 16) ?? 'log';
    const cut = Math.max(fullLength, text.length) - kept.length;
    logs.push({
      level: isLogLevel(level) ? level : 'log',
      text: cut > 0 ? `${kept}…[${cut} characters cut]` : kept,
    });
  });
  context.setProp(hostObject, 'log', logFn);
  logFn.dispose();

  let serializer: QuickJSHandle | undefined;
  const exposeFn = context.newFunction('expose', (fnHandle) => {
    serializer ??= fnHandle.dup();
  });
  context.setProp(hostObject, 'expose', exposeFn);
  exposeFn.dispose();

  context.setProp(context.global, '__mcporterHost', hostObject);
  hostObject.dispose();

  const finish = (outcome: SandboxOutcome): SandboxOutcome => {
    finished = true;
    if (droppedLogs > 0) {
      outcome.logs.push({ level: 'warn', text: `[${droppedLogs} more log lines dropped: past the log limit]` });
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
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline));
  let evaluated: ReturnType<QuickJSContext['evalCode']>;
  try {
    evaluated = context.evalCode(`(async () => {${code}\n})()`, 'script.js');
  } catch (error) {
    return finish({ ok: false, error: describeHostFailure(error), logs, toolCalls });
  }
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
    const settled = await Promise.race([resultPromise, timeout, fatal.promise]);
    if (settled === 'timeout') {
      return finish({
        ok: false,
        error: `The script did not finish within ${limits.timeoutMs} ms. Tool calls it started may still complete on their servers.`,
        logs,
        toolCalls,
      });
    }
    if ('fatal' in settled) {
      return finish({ ok: false, error: settled.fatal, logs, toolCalls });
    }
    if (settled.error) {
      const error = describeVmError(context.dump(settled.error));
      settled.error.dispose();
      return finish({ ok: false, error, logs, toolCalls });
    }
    const value = readResultValue(context, serializer, settled.value, limits.maxResultChars);
    settled.value.dispose();
    return finish({ ok: true, value, logs, toolCalls });
  } catch (error) {
    return finish({ ok: false, error: describeError(error), logs, toolCalls });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function readResultValue(
  context: QuickJSContext,
  serializer: QuickJSHandle | undefined,
  handle: QuickJSHandle,
  maxChars: number
): unknown {
  if (context.typeof(handle) === 'undefined') {
    return undefined;
  }
  if (!serializer) {
    return '[unreadable result: the sandbox serializer is missing]';
  }
  const serialized = context.callFunction(serializer, context.undefined, handle);
  if (serialized.error) {
    const error = describeVmError(context.dump(serialized.error));
    serialized.error.dispose();
    return `[unserializable result: ${error}]`;
  }
  try {
    if (context.typeof(serialized.value) !== 'string') {
      return undefined;
    }
    const lengthHandle = context.getProp(serialized.value, 'length');
    const length = context.getNumber(lengthHandle);
    lengthHandle.dispose();
    if (length > maxChars) {
      return `[result not shown: ${length} characters of JSON, over the ${maxChars}-character limit. Return less, or filter in the script.]`;
    }
    return JSON.parse(context.getString(serialized.value)) as unknown;
  } finally {
    serialized.value.dispose();
  }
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
    if (record.message === 'stack overflow') {
      return STACK_OVERFLOW;
    }
    return stack ? `${head}\n${stack}` : head;
  }
  const text = String(dumped);
  if (text.includes('out of memory')) {
    return 'The script was stopped: it ran out of memory.';
  }
  return text;
}

function describeHostFailure(error: unknown): string {
  return error instanceof RangeError ? STACK_OVERFLOW : `The sandbox failed: ${describeError(error)}`;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isLogLevel(value: string): value is SandboxLogEntry['level'] {
  return value === 'log' || value === 'info' || value === 'warn' || value === 'error' || value === 'debug';
}
