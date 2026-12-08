import variant from '@jitl/quickjs-singlefile-mjs-release-sync';
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  shouldInterruptAfterDeadline,
  type QuickJSContext,
  type QuickJSHandle,
} from 'quickjs-emscripten-core';

export interface SandboxLimits {
  /** Wall-clock budget for the whole script, tool calls included. */
  readonly timeoutMs: number;
  readonly memoryBytes: number;
  /** Tool calls and in-script lookups a script may make. */
  readonly maxToolCalls: number;
  /** Characters of log text kept for the result; the rest is dropped and counted. */
  readonly maxLogChars: number;
  /** Characters of tool and lookup arguments a script may send to the host in total. */
  readonly maxTransferChars: number;
  /** Characters of the result or error the host reads; a longer one is cut inside the sandbox. */
  readonly maxResultChars: number;
}

export type ToolPayload =
  | { readonly kind: 'value'; readonly value: unknown }
  | { readonly kind: 'json'; readonly text: string };

export interface SandboxHost {
  readonly catalog: ReadonlyMap<string, readonly string[]>;
  callTool(server: string, tool: string, args: Record<string, unknown>, timeoutMs: number): Promise<ToolPayload>;
  lookup?(kind: 'search' | 'describe', args: readonly unknown[], timeoutMs: number): Promise<unknown>;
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
const MAX_LOG_ENTRIES = 1000;
const MAX_NAME_CHARS = 1024;
const MAX_ERROR_PART_CHARS = 4000;
const WASM_PAGE_BYTES = 64 * 1024;
const WASM_INITIAL_BYTES = 16 * 1024 * 1024;
const WASM_OVERHEAD_BYTES = 32 * 1024 * 1024;
const WASM_MAX_PAGES = 32_768;
const MAX_SANDBOX_MEMORY_BYTES = Math.floor((WASM_MAX_PAGES * WASM_PAGE_BYTES - WASM_OVERHEAD_BYTES) / 2);

export const SANDBOX_MESSAGES = {
  time: 'The script was stopped: it ran past its time limit.',
  memory: 'The script was stopped: it ran out of memory.',
  stack: 'The script was stopped: its recursion went too deep (stack overflow).',
} as const;

// Runs inside QuickJS before the script. It captures the host bridge in a closure and deletes it from
// globalThis, so a script only reaches tools through `call`, `mcp`, `searchTools` and `describeTool`.
// It keeps its own references to the built-ins it uses, so a script that replaces JSON or Array
// methods cannot change what the bridge sends. Results and errors leave the sandbox only as strings
// it has already cut to the host's limit.
const PRELUDE = String.raw`(() => {
  const host = globalThis.__mcporterHost;
  delete globalThis.__mcporterHost;
  const { stringify, parse } = JSON;
  const { apply } = Reflect;
  const { create, freeze, defineProperty, getPrototypeOf } = Object;
  const ObjectPrototype = Object.prototype;
  const hasOwn = ObjectPrototype.hasOwnProperty;
  const isArray = Array.isArray;
  const arrayFrom = Array.from;
  const join = Array.prototype.join;
  const push = Array.prototype.push;
  const slice = String.prototype.slice;
  const floor = Math.floor;
  const ErrorCtor = Error;
  const TypeErrorCtor = TypeError;
  const ProxyCtor = Proxy;
  const StringCtor = String;
  const MapCtor = Map;
  const SetCtor = Set;
  const logLimit = host.logLimit;
  const resultLimit = host.resultLimit;
  const catalog = parse(host.catalog);

  const clip = (text, max) => (text.length > max ? apply(slice, text, [0, max]) : text);
  const cutMiddle = (text, max) => {
    if (text.length <= max) return text;
    const half = floor(max / 2);
    return apply(slice, text, [0, half]) + '\n…[' + (text.length - 2 * half) +
      ' characters cut: return less, or filter in the script]…\n' + apply(slice, text, [text.length - half]);
  };
  const toPlain = (key, value) => {
    switch (typeof value) {
      case 'bigint':
        return StringCtor(value) + 'n';
      case 'function':
        return '[function ' + (value.name || 'anonymous') + ']';
      case 'symbol':
        return StringCtor(value);
      case 'object':
        if (value instanceof MapCtor || value instanceof SetCtor) return arrayFrom(value);
        if (value instanceof ErrorCtor) return { name: value.name, message: value.message, stack: value.stack };
        return value;
      default:
        return value;
    }
  };
  const serialize = (value) => stringify(value, toPlain);
  const describeThrown = (error) => {
    try {
      if (error instanceof ErrorCtor) {
        const head = StringCtor(error.name) + ': ' + StringCtor(error.message);
        const stack = typeof error.stack === 'string' ? error.stack : '';
        return clip(stack ? head + '\n' + stack : head, resultLimit);
      }
      return clip('Uncaught ' + (typeof error === 'string' ? error : StringCtor(serialize(error))), resultLimit);
    } catch {
      return 'Uncaught value that could not be described';
    }
  };

  const encode = (value) => (value === undefined ? undefined : stringify(value));
  const decode = (envelope) => {
    const parsed = parse(envelope);
    if (!parsed.ok) throw new ErrorCtor(parsed.error);
    return parsed.value;
  };
  const isPlainObject = (value) => {
    if (value === null || typeof value !== 'object' || isArray(value)) return false;
    const proto = getPrototypeOf(value);
    return proto === null || proto === ObjectPrototype;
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
        if (typeof key === 'string' && apply(hasOwn, object, [key])) return object[key];
        if (typeof key !== 'string' || key === 'then' || key === 'toJSON') return undefined;
        throw new ErrorCtor(describeMissing(key));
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

  const format = (value) => {
    if (typeof value === 'string') return value;
    if (value instanceof ErrorCtor) return describeThrown(value);
    try {
      const text = serialize(value);
      return text === undefined ? StringCtor(value) : text;
    } catch {
      return '[unprintable value]';
    }
  };
  const logger = (level) => (...values) => {
    const parts = [];
    for (let index = 0; index < values.length; index += 1) apply(push, parts, [format(values[index])]);
    const text = apply(join, parts, [' ']);
    host.log(level, clip(text, logLimit), text.length);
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

  host.expose(async (script) => {
    let value;
    try {
      value = await script();
    } catch (error) {
      return 'E' + describeThrown(error);
    }
    let text;
    try {
      text = serialize(value);
    } catch (error) {
      return 'T[unserializable result: ' + clip(StringCtor(error && error.message), 200) + ']';
    }
    if (text === undefined) return 'U';
    return text.length > resultLimit ? 'T' + cutMiddle(text, resultLimit) : 'J' + text;
  });

  const globals = { call, mcp, console, searchTools, describeTool };
  for (const name in globals) {
    defineProperty(globalThis, name, { value: globals[name], writable: false, enumerable: false, configurable: false });
  }
})();`;

// A fresh WebAssembly instance per run: nothing a script does outlives it, and a script that
// exhausts its instance cannot affect the next one. Run it in a worker (code-sandbox-runner.ts) so
// a script that blocks or wedges the instance cannot hold up the process that serves clients.
export async function runSandboxedScript(
  code: string,
  host: SandboxHost,
  limits: SandboxLimits,
  deadline = Date.now() + limits.timeoutMs
): Promise<SandboxOutcome> {
  const bounded = { ...limits, memoryBytes: Math.min(limits.memoryBytes, MAX_SANDBOX_MEMORY_BYTES) };
  try {
    return await runInSandbox(code, host, bounded, deadline);
  } catch (error) {
    return { ok: false, error: describeHostFailure(error), logs: [], toolCalls: 0 };
  }
}

async function runInSandbox(
  code: string,
  host: SandboxHost,
  limits: SandboxLimits,
  deadline: number
): Promise<SandboxOutcome> {
  const logs: SandboxLogEntry[] = [];
  let droppedLogs = 0;
  let logChars = 0;
  let transferChars = 0;
  let toolCalls = 0;
  let finished = false;

  // QuickJS's memory limit covers its own heap, not the WebAssembly memory around it: a full heap can
  // make quickjs-emscripten grow that memory without end. A fixed maximum turns that into a trap.
  const wasmMemory = new WebAssembly.Memory({
    initial: WASM_INITIAL_BYTES / WASM_PAGE_BYTES,
    maximum: Math.min(
      WASM_MAX_PAGES,
      Math.ceil(Math.max(WASM_INITIAL_BYTES, limits.memoryBytes * 2 + WASM_OVERHEAD_BYTES) / WASM_PAGE_BYTES)
    ),
  });
  const module = await newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmMemory }));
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

  // Reads a VM string only after checking its length, so a script cannot make the host copy more
  // than a budget allows. A string's length is an own, non-configurable property in the VM.
  const readString = (handle: QuickJSHandle, max: number): string | undefined => {
    if (context.typeof(handle) !== 'string') return undefined;
    const lengthHandle = context.getProp(handle, 'length');
    const length = context.getNumber(lengthHandle);
    lengthHandle.dispose();
    return length > max ? undefined : context.getString(handle);
  };

  const readThrown = (handle: QuickJSHandle): string => {
    try {
      if (context.typeof(handle) === 'string') {
        return readString(handle, limits.maxResultChars) ?? 'Uncaught string longer than the result limit';
      }
      if (context.typeof(handle) !== 'object') {
        return `Uncaught ${context.typeof(handle)}`;
      }
      const part = (key: string) => {
        const value = context.getProp(handle, key);
        try {
          return readString(value, MAX_ERROR_PART_CHARS);
        } finally {
          value.dispose();
        }
      };
      const message = part('message');
      const name = part('name');
      if (message === undefined && name === undefined) {
        return 'The script threw a value that could not be read.';
      }
      return classifyError(`${name ?? 'Error'}: ${message ?? '(no message)'}`, part('stack'));
    } catch (error) {
      return error instanceof RangeError
        ? SANDBOX_MESSAGES.stack
        : 'The script failed with an error that could not be read.';
    }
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

  const settle = (deferred: ReturnType<QuickJSContext['newPromise']>, envelope: string) => {
    if (finished || !context.alive) return;
    try {
      const handle = context.newString(envelope);
      deferred.resolve(handle);
      handle.dispose();
      deferred.dispose();
    } catch (error) {
      fatal.resolve({ fatal: describeHostFailure(error) });
      return;
    }
    pump();
  };

  const bridgeCall = (prepare: () => () => Promise<unknown>): QuickJSHandle => {
    const deferred = context.newPromise();
    let work: () => Promise<unknown>;
    try {
      work = prepare();
    } catch (error) {
      work = () => Promise.reject(error);
    }
    void work().then(
      (value) => settle(deferred, JSON.stringify({ ok: true, value: value === undefined ? null : value })),
      (error: unknown) => settle(deferred, JSON.stringify({ ok: false, error: describeError(error) }))
    );
    return deferred.handle;
  };

  const budgetCall = (): number => {
    toolCalls += 1;
    if (toolCalls > limits.maxToolCalls) {
      throw new Error(`This script reached the limit of ${limits.maxToolCalls} tool calls and lookups.`);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error('The script ran out of time before this call.');
    }
    return remaining;
  };

  const hostObject = context.newObject();
  const setValue = (key: string, handle: QuickJSHandle) => {
    context.setProp(hostObject, key, handle);
    handle.dispose();
  };
  setValue('catalog', context.newString(JSON.stringify([...host.catalog.entries()])));
  setValue('logLimit', context.newNumber(limits.maxLogChars));
  setValue('resultLimit', context.newNumber(limits.maxResultChars));

  setValue(
    'call',
    context.newFunction('call', (serverHandle, toolHandle, argsHandle) =>
      bridgeCall(() => {
        const server = readString(serverHandle, MAX_NAME_CHARS);
        const tool = readString(toolHandle, MAX_NAME_CHARS);
        if (server === undefined || tool === undefined || !host.catalog.get(server)?.includes(tool)) {
          throw new Error(`Unknown tool '${server ?? '?'}.${tool ?? '?'}'.`);
        }
        const args = JSON.parse(takeTransfer(argsHandle, 'tool arguments')) as unknown;
        if (!isPlainRecord(args)) {
          throw new Error('Tool arguments must be a plain object.');
        }
        const remaining = budgetCall();
        return async () => readPayload(await host.callTool(server, tool, args, remaining));
      })
    )
  );

  setValue(
    'lookup',
    context.newFunction('lookup', (kindHandle, argsHandle) =>
      bridgeCall(() => {
        const kind = readString(kindHandle, 16) === 'describe' ? 'describe' : 'search';
        const label = kind === 'search' ? 'searchTools' : 'describeTool';
        if (!host.lookup) throw new Error(`${label} is not available.`);
        const lookup = host.lookup.bind(host);
        const args = JSON.parse(takeTransfer(argsHandle, `${label} arguments`)) as unknown;
        const remaining = budgetCall();
        return () => lookup(kind, Array.isArray(args) ? args : [], remaining);
      })
    )
  );

  setValue(
    'log',
    context.newFunction('log', (levelHandle, textHandle, fullLengthHandle) => {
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
    })
  );

  let finishScript: QuickJSHandle | undefined;
  setValue(
    'expose',
    context.newFunction('expose', (fnHandle) => {
      finishScript ??= fnHandle.dup();
    })
  );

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
  const fail = (error: string) => finish({ ok: false, error, logs, toolCalls });

  const prelude = context.evalCode(PRELUDE, 'mcporter-prelude.js');
  if (prelude.error) {
    const error = readThrown(prelude.error);
    prelude.error.dispose();
    return fail(`Sandbox setup failed: ${error}`);
  }
  prelude.value.dispose();
  if (!finishScript) {
    return fail('Sandbox setup failed: the result reader is missing.');
  }

  runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline));
  let started: QuickJSHandle;
  try {
    // Keep the script on the wrapper's first line so error line numbers match what was sent.
    const evaluated = context.evalCode(`(async () => {${code}\n})`, 'script.js');
    if (evaluated.error) {
      const error = readThrown(evaluated.error);
      evaluated.error.dispose();
      return fail(error);
    }
    const called = context.callFunction(finishScript, context.undefined, evaluated.value);
    evaluated.value.dispose();
    if (called.error) {
      const error = readThrown(called.error);
      called.error.dispose();
      return fail(error);
    }
    started = called.value;
  } catch (error) {
    return fail(describeHostFailure(error));
  }

  const resultPromise = context.resolvePromise(started);
  started.dispose();
  pump();

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), Math.max(0, deadline - Date.now()));
  });
  try {
    const settled = await Promise.race([resultPromise, timeout, fatal.promise]);
    if (settled === 'timeout') {
      return fail(
        `The script did not finish within ${limits.timeoutMs} ms. Tool calls it started may still complete on their servers.`
      );
    }
    if ('fatal' in settled) {
      return fail(settled.fatal);
    }
    if (settled.error) {
      const error = readThrown(settled.error);
      settled.error.dispose();
      return fail(error);
    }
    const envelope = readString(settled.value, limits.maxResultChars + 200);
    settled.value.dispose();
    return readEnvelope(envelope, logs, toolCalls, finish);
  } catch (error) {
    return fail(describeHostFailure(error));
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function readEnvelope(
  envelope: string | undefined,
  logs: SandboxLogEntry[],
  toolCalls: number,
  finish: (outcome: SandboxOutcome) => SandboxOutcome
): SandboxOutcome {
  if (envelope === undefined) {
    return finish({ ok: false, error: 'The script result could not be read.', logs, toolCalls });
  }
  const body = envelope.slice(1);
  switch (envelope[0]) {
    case 'U':
      return finish({ ok: true, value: undefined, logs, toolCalls });
    case 'J':
      return finish({ ok: true, value: JSON.parse(body) as unknown, logs, toolCalls });
    case 'T':
      return finish({ ok: true, value: body, logs, toolCalls });
    default: {
      const [head = '', ...stack] = body.split('\n');
      return finish({ ok: false, error: classifyError(head, stack.join('\n')), logs, toolCalls });
    }
  }
}

function readPayload(payload: ToolPayload): unknown {
  if (payload.kind === 'value') return payload.value;
  try {
    return JSON.parse(payload.text) as unknown;
  } catch {
    return payload.text;
  }
}

function classifyError(head: string, stack: string | undefined): string {
  if (/^InternalError: interrupted\b/.test(head)) return SANDBOX_MESSAGES.time;
  if (/^InternalError: out of memory\b/.test(head)) return SANDBOX_MESSAGES.memory;
  if (/^InternalError: stack overflow\b/.test(head)) return SANDBOX_MESSAGES.stack;
  const trimmed = stack?.trim();
  return trimmed ? `${head}\n${trimmed}` : head;
}

export function describeHostFailure(error: unknown): string {
  if (error instanceof RangeError) return SANDBOX_MESSAGES.stack;
  const message = describeError(error);
  if (/memory access out of bounds|out of bounds memory access|Aborted\(OOM|Cannot enlarge memory/i.test(message))
    return SANDBOX_MESSAGES.memory;
  return `The sandbox failed: ${message}`;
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
