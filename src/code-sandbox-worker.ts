import { parentPort } from 'node:worker_threads';
import { runSandboxedScript, type SandboxLimits, type ToolPayload } from './code-sandbox.js';
import type { WorkerReply, WorkerRequest, WorkerRun } from './code-sandbox-protocol.js';

const port = parentPort;
if (!port) {
  throw new Error('code-sandbox-worker must run in a worker thread.');
}

let nextId = 0;
const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();

type WorkerRequestBody = WorkerRequest extends infer Request
  ? Request extends WorkerRequest
    ? Omit<Request, 'id'>
    : never
  : never;

function ask(request: WorkerRequestBody): Promise<unknown> {
  nextId += 1;
  const id = nextId;
  const waiter = Promise.withResolvers<unknown>();
  pending.set(id, waiter);
  port?.postMessage({ ...request, id });
  return waiter.promise;
}

port.on('messageerror', (error) => {
  for (const waiter of pending.values()) waiter.reject(new Error(`A reply could not be read: ${error.message}`));
  pending.clear();
});

port.on('message', (message: WorkerRun | WorkerReply) => {
  if (message.type === 'reply') {
    const waiter = pending.get(message.id);
    pending.delete(message.id);
    if (!waiter) return;
    if (message.ok) waiter.resolve(message.value);
    else waiter.reject(new Error(message.error));
    return;
  }
  void run(message.code, message.catalog, message.limits, message.deadline);
});

async function run(
  code: string,
  catalog: [string, string[]][],
  limits: SandboxLimits,
  deadline: number
): Promise<void> {
  const outcome = await runSandboxedScript(
    code,
    {
      catalog: new Map(catalog),
      callTool: async (server, tool, args, timeoutMs) =>
        (await ask({ type: 'call', server, tool, args, timeoutMs })) as ToolPayload,
      lookup: (kind, args, timeoutMs) => ask({ type: 'lookup', kind, args: [...args], timeoutMs }),
    },
    limits,
    deadline
  );
  port?.postMessage({ type: 'done', outcome });
}
