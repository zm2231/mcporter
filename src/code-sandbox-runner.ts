import { Worker } from 'node:worker_threads';
import type { SandboxHost, SandboxLimits, SandboxOutcome } from './code-sandbox.js';
import type { WorkerDone, WorkerReply, WorkerRequest, WorkerRun } from './code-sandbox-protocol.js';

export interface ScriptSlots {
  readonly max: number;
  active: number;
  readonly waiting: (() => void)[];
}

// Past its limit, a script's worker gets this long to report before it is terminated. A script
// can wedge its WebAssembly instance (a quickjs-emscripten string allocation in a full heap never
// returns), and only terminating the thread recovers from that.
const WORKER_GRACE_MS = 1_500;
const WORKER_HEAP_MB = 256;

export function createScriptSlots(max: number): ScriptSlots {
  return { max, active: 0, waiting: [] };
}

export async function runScriptInWorker(
  code: string,
  host: SandboxHost,
  limits: SandboxLimits,
  slots: ScriptSlots
): Promise<SandboxOutcome> {
  const deadline = Date.now() + limits.timeoutMs;
  if (!(await acquire(slots, deadline))) {
    return {
      ok: false,
      error: `Nothing ran: ${slots.max} scripts were already running and none finished within the time limit. Try again shortly.`,
      logs: [],
      toolCalls: 0,
    };
  }
  try {
    if (deadline - Date.now() <= 0) {
      return failed(`Nothing ran: no slot was free before the ${limits.timeoutMs} ms limit passed.`);
    }
    return await runInWorker(code, host, limits, deadline);
  } finally {
    release(slots);
  }
}

function runInWorker(
  code: string,
  host: SandboxHost,
  limits: SandboxLimits,
  deadline: number
): Promise<SandboxOutcome> {
  const { url, execArgv } = workerLocation();
  const worker = new Worker(url, {
    execArgv,
    resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
  });
  const done = Promise.withResolvers<SandboxOutcome>();

  const reply = (message: WorkerReply) => {
    try {
      worker.postMessage(message, []);
    } catch (error) {
      if (message.ok) {
        reply({
          type: 'reply',
          id: message.id,
          ok: false,
          error: `The tool result could not be passed to the script: ${describeError(error)}`,
        });
      }
    }
  };

  worker.on('message', (message: WorkerRequest | WorkerDone) => {
    if (message.type === 'done') {
      done.resolve(message.outcome);
      return;
    }
    const start = async (): Promise<unknown> => {
      if (message.type === 'call') {
        if (!host.catalog.get(message.server)?.includes(message.tool)) {
          throw new Error(`Unknown tool '${message.server}.${message.tool}'.`);
        }
        return await host.callTool(message.server, message.tool, message.args, message.timeoutMs);
      }
      if (!host.lookup) throw new Error('Lookups are not available.');
      return await host.lookup(message.kind, message.args, message.timeoutMs);
    };
    start().then(
      (value) => reply({ type: 'reply', id: message.id, ok: true, value }),
      (error: unknown) => reply({ type: 'reply', id: message.id, ok: false, error: describeError(error) })
    );
  });
  worker.on('messageerror', (error) =>
    done.resolve(failed(`The sandbox sent a message that could not be read: ${describeError(error)}`))
  );
  worker.once('error', (error) => done.resolve(failed(`The sandbox stopped unexpectedly: ${describeError(error)}`)));
  worker.once('exit', (exitCode) =>
    done.resolve(failed(`The sandbox stopped unexpectedly (worker exit code ${exitCode}).`))
  );

  const timer = setTimeout(
    () =>
      done.resolve(
        failed(
          `The script did not finish within ${limits.timeoutMs} ms and its sandbox was stopped. Tool calls it started may still complete on their servers.`
        )
      ),
    Math.max(0, deadline - Date.now()) + WORKER_GRACE_MS
  );

  worker.postMessage(
    {
      type: 'run',
      code,
      catalog: [...host.catalog.entries()].map(([server, tools]) => [server, [...tools]]),
      limits,
      deadline,
    } satisfies WorkerRun,
    []
  );

  return done.promise.finally(() => {
    clearTimeout(timer);
    void worker.terminate();
  });
}

function workerLocation(): { url: URL; execArgv?: string[] } {
  const bun = (globalThis as { Bun?: { isStandaloneExecutable?: boolean } }).Bun;
  // A compiled binary serves its extra entrypoints relative to the project root
  // (scripts/build-bun.ts passes src/code-sandbox-worker.ts), and its modules share one bundle URL.
  if (bun?.isStandaloneExecutable === true) {
    return { url: new URL('./src/code-sandbox-worker.ts', import.meta.url) };
  }
  if (import.meta.url.endsWith('.ts')) {
    return {
      url: new URL('./code-sandbox-worker.ts', import.meta.url),
      execArgv: bun ? undefined : ['--import', 'tsx'],
    };
  }
  return { url: new URL('./code-sandbox-worker.js', import.meta.url) };
}

async function acquire(slots: ScriptSlots, deadline: number): Promise<boolean> {
  if (slots.active < slots.max) {
    slots.active += 1;
    return true;
  }
  const turn = Promise.withResolvers<boolean>();
  const grant = () => turn.resolve(true);
  slots.waiting.push(grant);
  const timer = setTimeout(
    () => {
      const index = slots.waiting.indexOf(grant);
      if (index !== -1) slots.waiting.splice(index, 1);
      turn.resolve(false);
    },
    Math.max(0, deadline - Date.now())
  );
  const granted = await turn.promise;
  clearTimeout(timer);
  return granted;
}

function release(slots: ScriptSlots): void {
  const next = slots.waiting.shift();
  if (next) {
    next();
    return;
  }
  slots.active -= 1;
}

function failed(error: string): SandboxOutcome {
  return { ok: false, error, logs: [], toolCalls: 0 };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
