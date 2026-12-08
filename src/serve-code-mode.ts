import {
  CodemodeSandbox,
  type CodemodeJsonSchema,
  type CodemodeResult,
  type CodemodeSandboxOptions,
  type CodemodeTool,
  loadQuickJSWasm,
  toCodemodeIdentifier,
} from '@earendil-works/pi-codemode';
import { renderToolSignature } from '@earendil-works/pi-codemode/declarations';
import type { CallToolResult, Tool } from '@modelcontextprotocol/server';
import { chooseClosestIdentifier } from './cli/identifier-helpers.js';
import { resolveListTimeout } from './cli/timeouts.js';
import type { ServerDefinition } from './config.js';
import type { Runtime, ServerToolInfo } from './runtime.js';

export const CODE_MODE_TOOL_NAMES = {
  search: 'search_tools',
  describe: 'describe_tool',
  execute: 'execute',
} as const;

export interface CodeModeOptions {
  readonly runtime: Pick<Runtime, 'listTools' | 'callTool'>;
  readonly servers: readonly { readonly name: string; readonly definition?: ServerDefinition }[];
  readonly limits?: Partial<CodeModeLimits>;
}

export interface CodeModeLimits {
  readonly timeoutMs: number;
  readonly memoryBytes: number;
  readonly maxToolCalls: number;
  readonly maxOutputChars: number;
  readonly maxConcurrentScripts: number;
}

export interface CodeModeTools {
  list(): Promise<Tool[]>;
  call(
    name: string,
    args: Record<string, unknown> | undefined,
    signal?: AbortSignal
  ): Promise<CallToolResult | undefined>;
}

interface CatalogEntry {
  readonly server: string;
  readonly tool: ServerToolInfo;
  readonly id: string;
}

export interface Catalog {
  readonly entries: CatalogEntry[];
  readonly unavailable: { server: string; reason: string }[];
}

export interface ToolSearchHit {
  readonly server: string;
  readonly tool: string;
  readonly signature: string;
  readonly description: string;
}

const DEFAULT_SEARCH_LIMIT = 10;
const MAX_QUERY_CHARS = 500;
const MAX_QUERY_TERMS = 24;
const MAX_SUGGESTED_NAME_CHARS = 256;
const MAX_PRETTY_DEPTH = 24;
// Structured values are serialized for the sandbox on the serving thread, which costs far more per
// character than one string, so they get an eighth of the text allowance.
const STRUCTURED_SHARE = 8;
const MAX_SEARCH_LIMIT = 50;
const SUMMARY_CHARS = 160;
const SEARCH_SIGNATURE_CHARS = 2_000;

export function resolveCodeModeLimits(
  overrides: Partial<CodeModeLimits> = {},
  env: NodeJS.ProcessEnv = process.env
): CodeModeLimits {
  return {
    timeoutMs: overrides.timeoutMs ?? readPositiveInt(env.MCPORTER_CODE_MODE_TIMEOUT_MS) ?? 120_000,
    memoryBytes: overrides.memoryBytes ?? (readPositiveInt(env.MCPORTER_CODE_MODE_MEMORY_MB) ?? 64) * 1024 * 1024,
    maxToolCalls: overrides.maxToolCalls ?? readPositiveInt(env.MCPORTER_CODE_MODE_MAX_TOOL_CALLS) ?? 200,
    maxOutputChars: overrides.maxOutputChars ?? readPositiveInt(env.MCPORTER_CODE_MODE_MAX_OUTPUT_CHARS) ?? 24_000,
    maxConcurrentScripts: overrides.maxConcurrentScripts ?? readPositiveInt(env.MCPORTER_CODE_MODE_MAX_CONCURRENT) ?? 4,
  };
}

export function createCodeModeTools(options: CodeModeOptions): CodeModeTools {
  const limits = resolveCodeModeLimits(options.limits);
  const store = storeFor(options.runtime, limits);
  const catalogs = new CatalogCache(options.runtime, options.servers, store);
  const loadCatalog = (budgetMs = limits.timeoutMs) => catalogs.load(budgetMs);

  return {
    async list() {
      const catalog = await loadCatalog();
      if (options.servers.length > 0 && catalog.unavailable.length === options.servers.length) {
        throw new Error(catalog.unavailable.map((entry) => `${entry.server}: ${entry.reason}`).join('; '));
      }
      return codeModeToolDefinitions(catalog);
    },

    async call(name, args = {}, signal) {
      switch (name) {
        case CODE_MODE_TOOL_NAMES.search: {
          const catalog = await loadCatalog();
          const query = typeof args.query === 'string' ? args.query : '';
          const limit = typeof args.limit === 'number' ? args.limit : undefined;
          return textResult(truncateMiddle(renderSearch(catalog, query, limit), limits.maxOutputChars));
        }
        case CODE_MODE_TOOL_NAMES.describe: {
          const catalog = await loadCatalog();
          const described = describeEntry(catalog, stringArg(args.server), stringArg(args.tool));
          return 'error' in described
            ? textResult(described.error, true)
            : textResult(truncateMiddle(described.text, limits.maxOutputChars));
        }
        case CODE_MODE_TOOL_NAMES.execute: {
          if (typeof args.code !== 'string' || args.code.trim() === '') {
            return textResult('execute needs `code`: the body of an async JavaScript function.', true);
          }
          const startedAt = Date.now();
          const catalog = await untilAborted(loadCatalog(), signal);
          if (!catalog) return renderOutcome(failure('aborted', CANCELLED), limits.maxOutputChars);
          const remainingMs = Math.max(1, limits.timeoutMs - (Date.now() - startedAt));
          const outcome = await executeScript(
            options.runtime,
            catalog,
            args.code,
            store.slots,
            { ...limits, timeoutMs: remainingMs },
            signal
          );
          const result = renderOutcome(outcome, limits.maxOutputChars);
          if (!outcome.ok && catalog.unavailable.length > 0) {
            result.content.push({
              type: 'text',
              text: `Not reachable right now, so not callable: ${catalog.unavailable.map((entry) => `${entry.server} (${entry.reason})`).join('; ')}`,
            });
          }
          return result;
        }
        default:
          return undefined;
      }
    },
  };
}

interface ServerListing {
  readonly at: number;
  readonly tools?: ServerToolInfo[];
  readonly error?: string;
}

const LISTING_TTL_MS = 60_000;
const FAILED_LISTING_TTL_MS = 30_000;
const LISTING_SHARE_OF_BUDGET = 0.25;

interface CodeModeStore {
  readonly settled: Map<string, ServerListing>;
  readonly pending: Map<string, Promise<ServerListing>>;
  readonly slots: ScriptSlots;
}

interface ScriptSlots {
  readonly max: number;
  active: number;
  readonly waiting: (() => void)[];
}

// The HTTP bridge builds a new MCP server, and so new code-mode tools, for every request. Listings
// and the running-script limit belong to the runtime instead, so they hold across requests and
// across the /mcp and /mcp/<server> endpoints that share it.
const stores = new WeakMap<object, CodeModeStore>();
const warnedCollisions = new Set<string>();

function storeFor(runtime: CodeModeOptions['runtime'], limits: CodeModeLimits): CodeModeStore {
  let store = stores.get(runtime);
  if (!store) {
    store = {
      settled: new Map(),
      pending: new Map(),
      slots: { max: limits.maxConcurrentScripts, active: 0, waiting: [] },
    };
    stores.set(runtime, store);
  }
  return store;
}

// Every code-mode call needs the served catalog. Listings are cached, shared while in flight, and
// waited on for at most a quarter of the caller's budget, so one stalled or failing server neither
// holds every call open nor uses up a script's time; a slow or failed refresh keeps the last listing.
class CatalogCache {
  private readonly settled: Map<string, ServerListing>;
  private readonly pending: Map<string, Promise<ServerListing>>;

  constructor(
    private readonly runtime: CodeModeOptions['runtime'],
    private readonly servers: CodeModeOptions['servers'],
    store: CodeModeStore
  ) {
    this.settled = store.settled;
    this.pending = store.pending;
  }

  async load(budgetMs: number): Promise<Catalog> {
    const waitMs = Math.max(1, Math.floor(budgetMs * LISTING_SHARE_OF_BUDGET));
    const listed = await Promise.all(
      this.servers.map(async (served) => ({ server: served.name, listing: await this.listing(served, waitMs) }))
    );
    const entries: CatalogEntry[] = [];
    const unavailable: Catalog['unavailable'] = [];
    const ids = new Set<string>();
    for (const { server, listing } of listed) {
      if (!listing.tools) {
        unavailable.push({ server, reason: listing.error ?? 'unavailable' });
        continue;
      }
      for (const tool of listing.tools) {
        const id = toCodemodeIdentifier(`${server}__${tool.name}`);
        if (ids.has(id)) {
          const key = `${server}\u0000${tool.name}`;
          if (warnedCollisions.has(key)) continue;
          warnedCollisions.add(key);
          console.warn(`[mcporter] serve: leaving out '${server}.${tool.name}': its script name ${id} is taken.`);
          continue;
        }
        ids.add(id);
        entries.push({ server, tool, id });
      }
    }
    return { entries, unavailable };
  }

  private async listing(served: CodeModeOptions['servers'][number], waitMs: number): Promise<ServerListing> {
    const cached = this.settled.get(served.name);
    if (cached && Date.now() - cached.at < (cached.tools ? LISTING_TTL_MS : FAILED_LISTING_TTL_MS)) {
      return cached;
    }
    let inflight = this.pending.get(served.name);
    if (!inflight) {
      inflight = this.refresh(served);
      this.pending.set(served.name, inflight);
    }
    try {
      return await withTimeout(inflight, waitMs, `listing its tools is taking longer than ${waitMs} ms`);
    } catch (error) {
      if (cached?.tools) {
        if (this.pending.has(served.name)) {
          this.settled.set(served.name, {
            at: Date.now() - (LISTING_TTL_MS - FAILED_LISTING_TTL_MS),
            tools: cached.tools,
          });
        }
        return cached;
      }
      const slow: ServerListing = { at: Date.now(), error: describeError(error) };
      if (this.pending.has(served.name)) this.settled.set(served.name, slow);
      return slow;
    }
  }

  private async refresh(served: CodeModeOptions['servers'][number]): Promise<ServerListing> {
    const timeoutMs = resolveListTimeout(undefined, served.definition);
    let listing: ServerListing;
    try {
      const tools = (await withTimeout(
        this.runtime.listTools(served.name, { includeSchema: true, autoAuthorize: true, timeoutMs }),
        timeoutMs,
        `listing its tools took longer than ${timeoutMs} ms`
      )) as ServerToolInfo[];
      listing = { at: Date.now(), tools };
    } catch (error) {
      const previous = this.settled.get(served.name);
      if (previous?.tools) {
        console.warn(`[mcporter] serve: keeping the last tool listing for '${served.name}': ${describeError(error)}`);
        listing = { at: Date.now() - (LISTING_TTL_MS - FAILED_LISTING_TTL_MS), tools: previous.tools };
      } else {
        console.warn(`[mcporter] serve: skipping tools from '${served.name}': ${describeError(error)}`);
        listing = { at: Date.now(), error: describeError(error) };
      }
    }
    this.settled.set(served.name, listing);
    this.pending.delete(served.name);
    return listing;
  }
}

function codeModeToolDefinitions(catalog: Catalog): Tool[] {
  const counts = new Map<string, number>();
  for (const entry of catalog.entries) counts.set(entry.server, (counts.get(entry.server) ?? 0) + 1);
  const serverList = [...counts.entries()].map(([server, count]) => `${server} (${count})`).join(', ');
  const unavailable =
    catalog.unavailable.length > 0
      ? ` Not reachable right now: ${catalog.unavailable.map((entry) => entry.server).join(', ')}.`
      : '';

  return [
    {
      name: CODE_MODE_TOOL_NAMES.search,
      description: [
        `Find tools across the served MCP servers by words from their name or description. Servers (tool count): ${serverList}.${unavailable}`,
        `Each hit is a call signature for ${CODE_MODE_TOOL_NAMES.execute}, e.g. tools.server__tool(args: { query: string; limit?: number }), and a one-line summary.`,
        `An empty query lists every tool, up to the output limit.`,
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Words to match against tool names, servers and descriptions.' },
          limit: {
            type: 'number',
            description: `Most hits to return (default ${DEFAULT_SEARCH_LIMIT}, max ${MAX_SEARCH_LIMIT}).`,
          },
        },
      },
    },
    {
      name: CODE_MODE_TOOL_NAMES.describe,
      description: `A tool's full description, call signature, and input and output JSON schemas.`,
      inputSchema: {
        type: 'object',
        properties: {
          server: { type: 'string' },
          tool: { type: 'string' },
        },
        required: ['server', 'tool'],
      },
    },
    {
      name: CODE_MODE_TOOL_NAMES.execute,
      description: EXECUTE_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          code: {
            type: 'string',
            description: 'The body of an async JavaScript function. Use await, and return the value you want back.',
          },
        },
        required: ['code'],
      },
    },
  ];
}

const EXECUTE_DESCRIPTION = `Run JavaScript that calls the served MCP tools, and get back only what it returns.

Use it to chain, loop over and filter tool calls in one step instead of one call per turn: the intermediate results stay in the script and never enter your context. Find tools with ${CODE_MODE_TOOL_NAMES.search} first; its signatures are the calls to write here.

The code is the body of an async function:
  const issues = await tools.linear__list_issues({ assignee: 'me' });
  const open = issues.filter((issue) => issue.state !== 'Done');
  return open.map((issue) => issue.title);

Calling tools:
- tools.<server>__<tool>(args) calls a tool, as the signatures from ${CODE_MODE_TOOL_NAMES.search} show. Characters that are not valid in identifiers become _.
- A call resolves to the tool's structured content when it has one, else its text, parsed when it is a JSON object or array (other text, numbers included, stays a string so long IDs keep every digit). Several text blocks come back as an array of strings; images and other blocks as objects with their type.
- A call that fails throws an Error with the tool's message. Run independent calls together with Promise.all.
- searchTools(query, limit) and describeTool(server, tool) work inside the script too.

The script runs in an isolated JavaScript sandbox: no filesystem, network, process, timers, require or import. It reaches the outside only through these tools. console.log and text(value) lines come back with the result. Each call starts fresh: nothing carries over to the next one.`;

async function executeScript(
  runtime: CodeModeOptions['runtime'],
  catalog: Catalog,
  code: string,
  slots: ScriptSlots,
  limits: CodeModeLimits,
  signal?: AbortSignal
): Promise<CodemodeResult> {
  const deadline = Date.now() + limits.timeoutMs;
  const release = await acquireSlot(slots, deadline, signal);
  if (signal?.aborted) {
    release?.();
    return failure('aborted', CANCELLED);
  }
  if (!release) {
    return failure(
      'timeout',
      `Nothing ran: no slot was free within ${limits.timeoutMs} ms (MCPORTER_CODE_MODE_MAX_CONCURRENT scripts run at once).`
    );
  }
  let calls = 0;
  const tools: CodemodeTool[] = catalog.entries.map((entry) => ({
    name: entry.id,
    description: summarize(entry.tool.description),
    async execute(args, context) {
      const label = `${entry.server}.${entry.tool.name}`;
      if (context.signal.aborted || signal?.aborted) throw new Error(`${label} not called: ${CANCELLED}`);
      calls += 1;
      if (calls > limits.maxToolCalls) {
        throw new Error(
          `${label} not called: the script made more than ${limits.maxToolCalls} tool calls (MCPORTER_CODE_MODE_MAX_TOOL_CALLS).`
        );
      }
      if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
        throw new Error(`${label} takes one object of arguments.`);
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) throw new Error(`${label} not called: the script is out of time.`);
      const result = await runtime.callTool(entry.server, entry.tool.name, {
        args: (args ?? {}) as Record<string, unknown>,
        timeoutMs: remainingMs,
      });
      return toScriptValue(result, label, Math.floor(limits.memoryBytes / 2));
    },
  }));
  const lookup = (execute: (args: unknown[]) => unknown): Omit<CodemodeTool, 'name'> => ({
    spread: true,
    execute(args) {
      calls += 1;
      if (calls > limits.maxToolCalls) {
        throw new Error(
          `The script made more than ${limits.maxToolCalls} tool calls (MCPORTER_CODE_MODE_MAX_TOOL_CALLS).`
        );
      }
      return execute(args as unknown[]);
    },
  });
  const globals: CodemodeTool[] = [
    {
      name: 'searchTools',
      ...lookup(([query, limit]) =>
        searchCatalog(catalog, typeof query === 'string' ? query : '', typeof limit === 'number' ? limit : undefined)
      ),
    },
    {
      name: 'describeTool',
      ...lookup(([server, tool]) => {
        const described = describeEntry(catalog, stringArg(server), stringArg(tool));
        if ('error' in described) throw new Error(described.error);
        return described.data;
      }),
    },
  ];
  let ownsSlot = true;
  let launched = false;
  const handedOff = Promise.withResolvers<void>();
  let sandbox: CodemodeSandbox | undefined;
  try {
    const assets = await untilStopped(sandboxAssets(), signal, deadline);
    if (assets === STOPPED) {
      return signal?.aborted
        ? failure('aborted', CANCELLED)
        : failure('timeout', `Nothing ran: the sandbox did not load within ${limits.timeoutMs} ms.`);
    }
    sandbox = new CodemodeSandbox({
      tools,
      globals,
      timeoutMs: Math.max(1, deadline - Date.now()),
      memoryLimitBytes: limits.memoryBytes,
      ...assets,
      acquireWorker() {
        ownsSlot = false;
        handedOff.resolve();
        return release;
      },
    });
    launched = true;
    return await sandbox.execute(code, signal ? { signal } : undefined);
  } catch (error) {
    return failure('sandbox', `The sandbox could not run the script: ${describeError(error)}`);
  } finally {
    await sandbox?.close();
    if (ownsSlot && launched) await Promise.race([handedOff.promise, delay(LAUNCH_GRACE_MS)]);
    if (ownsSlot) release();
  }
}

// pi-codemode launches a worker for every execution that was not cancelled before it began, even
// one that ends first, and reports it through acquireWorker. With the wasm already loaded that
// report follows within a few microtasks, so the slot passes to the worker instead of being freed
// while a worker is still to come.
const LAUNCH_GRACE_MS = 1_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

const CANCELLED = 'the client cancelled the call.';

const STOPPED = Symbol('stopped');

async function untilStopped<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  deadline: number
): Promise<T | typeof STOPPED> {
  if (signal?.aborted) return STOPPED;
  const stop = Promise.withResolvers<typeof STOPPED>();
  const onStop = () => stop.resolve(STOPPED);
  const timer = setTimeout(onStop, Math.max(0, deadline - Date.now()));
  signal?.addEventListener('abort', onStop, { once: true });
  try {
    return await Promise.race([promise, stop.promise]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onStop);
  }
}

async function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T | undefined> {
  if (!signal) return await promise;
  if (signal.aborted) return undefined;
  const aborted = Promise.withResolvers<undefined>();
  const onAbort = () => aborted.resolve(undefined);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([promise, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

// A compiled binary has neither the QuickJS wasm nor pi-codemode's worker on disk: both are
// embedded, the worker as an extra entrypoint that scripts/build-bun.ts adds at this path.
async function sandboxAssets(): Promise<Pick<CodemodeSandboxOptions, 'wasm' | 'workerUrl'>> {
  const bun = (globalThis as { Bun?: { isStandaloneExecutable?: boolean } }).Bun;
  if (bun?.isStandaloneExecutable !== true) return { wasm: await loadQuickJSWasm() };
  const { default: wasmPath } = await import('./code-mode-wasm.js');
  return { wasm: await loadQuickJSWasm(wasmPath), workerUrl: './src/code-mode-worker.ts' };
}

// Slots are held until the worker exits, not until the result settles: a stopped worker can keep
// computing briefly, and it still counts against the limit until it is gone. pi-codemode releases
// a slot it was handed through acquireWorker when the worker exits or fails to start.
async function acquireSlot(
  slots: ScriptSlots,
  deadline: number,
  signal?: AbortSignal
): Promise<(() => void) | undefined> {
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const next = slots.waiting.shift();
    if (next) next();
    else slots.active -= 1;
  };
  if (slots.active < slots.max) {
    slots.active += 1;
    return release;
  }
  const turn = Promise.withResolvers<boolean>();
  const grant = () => turn.resolve(true);
  slots.waiting.push(grant);
  const giveUp = () => {
    const index = slots.waiting.indexOf(grant);
    if (index !== -1) slots.waiting.splice(index, 1);
    turn.resolve(false);
  };
  const timer = setTimeout(giveUp, Math.max(0, deadline - Date.now()));
  signal?.addEventListener('abort', giveUp, { once: true });
  const granted = await turn.promise;
  clearTimeout(timer);
  signal?.removeEventListener('abort', giveUp);
  return granted ? release : undefined;
}

function failure(kind: 'timeout' | 'sandbox' | 'aborted', message: string): CodemodeResult {
  return { ok: false, error: { kind, message }, output: [], calls: [] };
}

export function searchCatalog(catalog: Catalog, query: string, limit?: number): ToolSearchHit[] {
  const terms = tokenize(query.slice(0, MAX_QUERY_CHARS)).slice(0, MAX_QUERY_TERMS);
  const max =
    limit === undefined || !Number.isFinite(limit)
      ? terms.length === 0
        ? catalog.entries.length
        : DEFAULT_SEARCH_LIMIT
      : Math.min(Math.max(1, Math.floor(limit)), terms.length === 0 ? catalog.entries.length : MAX_SEARCH_LIMIT);
  const scored = catalog.entries
    .map((entry) => ({ entry, score: terms.length === 0 ? 1 : scoreEntry(entry, terms) }))
    .filter((candidate) => candidate.score > 0)
    .toSorted((first, second) => second.score - first.score);
  return scored.slice(0, max).map(({ entry }) => ({
    server: entry.server,
    tool: entry.tool.name,
    signature: signatureOf(entry, SEARCH_SIGNATURE_CHARS),
    description: summarize(entry.tool.description),
  }));
}

function signatureOf(entry: CatalogEntry, inputMaxChars?: number): string {
  const tool = {
    name: entry.id,
    inputSchema: entry.tool.inputSchema as CodemodeJsonSchema | undefined,
    outputSchema: entry.tool.outputSchema as CodemodeJsonSchema | undefined,
  };
  const declared = renderToolSignature(tool, inputMaxChars === undefined ? undefined : { inputMaxChars });
  return `tools.${declared.replace(/;$/, '')}`;
}

function scoreEntry(entry: CatalogEntry, terms: string[]): number {
  const nameWords = tokenize(entry.tool.name);
  const serverWords = tokenize(entry.server);
  const description = (entry.tool.description ?? '').toLowerCase();
  let score = 0;
  let matched = 0;
  for (const term of terms) {
    let termScore = 0;
    if (nameWords.includes(term)) termScore += 6;
    else if (nameWords.some((word) => word.startsWith(term) || term.startsWith(word))) termScore += 4;
    else if (entry.tool.name.toLowerCase().includes(term)) termScore += 3;
    if (serverWords.includes(term) || entry.server.toLowerCase().includes(term)) termScore += 3;
    if (description.includes(term)) termScore += 1;
    if (termScore > 0) matched += 1;
    score += termScore;
  }
  return matched === 0 ? 0 : score * (matched / terms.length);
}

function tokenize(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);
}

function renderSearch(catalog: Catalog, query: string, limit: number | undefined): string {
  const hits = searchCatalog(catalog, query, limit);
  const lines = hits.map((hit) => (hit.description ? `${hit.signature}\n  ${hit.description}` : hit.signature));
  if (catalog.unavailable.length > 0) {
    lines.push(
      `Not searched (server unreachable): ${catalog.unavailable.map((entry) => `${entry.server} (${entry.reason})`).join('; ')}`
    );
  }
  if (hits.length === 0) {
    return [`No tools match "${query.slice(0, MAX_QUERY_CHARS)}".`, ...lines].join('\n');
  }
  return lines.join('\n');
}

function describeEntry(
  catalog: Catalog,
  server: string,
  tool: string
): { text: string; data: Record<string, unknown> } | { error: string } {
  const serverEntries = catalog.entries.filter((entry) => entry.server === server);
  if (serverEntries.length === 0) {
    const servers = [...new Set(catalog.entries.map((entry) => entry.server))];
    const guess = server.length <= MAX_SUGGESTED_NAME_CHARS ? chooseClosestIdentifier(server, servers) : undefined;
    return {
      error: `No server '${server.slice(0, MAX_SUGGESTED_NAME_CHARS)}' is served here.${guess ? ` Did you mean '${guess.value}'?` : ''}`,
    };
  }
  const entry = serverEntries.find((candidate) => candidate.tool.name === tool);
  if (!entry) {
    const guess =
      tool.length <= MAX_SUGGESTED_NAME_CHARS
        ? chooseClosestIdentifier(
            tool,
            serverEntries.map((candidate) => candidate.tool.name)
          )
        : undefined;
    return {
      error: `Server '${server}' has no tool '${tool.slice(0, MAX_SUGGESTED_NAME_CHARS)}'.${guess ? ` Did you mean '${guess.value}'?` : ''}`,
    };
  }
  const signature = signatureOf(entry);
  const data = {
    server: entry.server,
    tool: entry.tool.name,
    signature,
    description: entry.tool.description ?? '',
    inputSchema: entry.tool.inputSchema ?? { type: 'object' },
    ...(entry.tool.outputSchema ? { outputSchema: entry.tool.outputSchema } : {}),
  };
  const text = [
    signature,
    '',
    entry.tool.description ?? '(no description)',
    '',
    `Input schema: ${JSON.stringify(data.inputSchema, null, 2)}`,
    ...(entry.tool.outputSchema ? ['', `Output schema: ${JSON.stringify(entry.tool.outputSchema, null, 2)}`] : []),
  ].join('\n');
  return { text, data };
}

// Converts a tool result on the serving thread with work bounded by the limit, not by the result's
// size: only the representation the script receives is measured, and anything past the limit is
// refused before it is parsed or serialized for the sandbox.
export function toScriptValue(result: unknown, label: string, maxChars: number): unknown {
  if (!result || typeof result !== 'object') {
    return result;
  }
  const record = result as {
    isError?: unknown;
    content?: unknown;
    structuredContent?: unknown;
    toolResult?: unknown;
  };
  const blocks = Array.isArray(record.content) ? (record.content as Record<string, unknown>[]) : undefined;
  if (record.isError === true) {
    const parts: string[] = [];
    for (const block of (blocks ?? []).slice(0, 1_000)) {
      if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text.slice(0, 4_000));
      if (parts.length === 20) break;
    }
    throw new Error(`${label} failed: ${parts.join('\n') || 'the tool reported an error'}`);
  }
  const tooLarge = (limit: number) =>
    new Error(
      `${label} returned a result larger than the ${limit}-character limit on what a script receives from one tool call (set by MCPORTER_CODE_MODE_MEMORY_MB).`
    );
  const structuredLimit = Math.floor(maxChars / STRUCTURED_SHARE);
  const bounded = (value: unknown): unknown => {
    if (exceedsSize(value, structuredLimit)) throw tooLarge(structuredLimit);
    return value;
  };
  if (record.structuredContent !== undefined) {
    return bounded(record.structuredContent);
  }
  if ('toolResult' in record && !blocks) {
    return bounded(record.toolResult);
  }
  if (!blocks) {
    return bounded(result);
  }
  if (blocks.length === 0) {
    return null;
  }
  if (blocks.length > structuredLimit) {
    throw tooLarge(structuredLimit);
  }
  const texts = blocks.filter((block) => block.type === 'text' && typeof block.text === 'string');
  if (texts.length === blocks.length && texts.length === 1) {
    const text = texts[0]?.text as string;
    if (text.length > maxChars) throw tooLarge(maxChars);
    return looksLikeJsonContainer(text) ? parseOrText(text) : text;
  }
  if (texts.length === blocks.length) {
    return bounded(texts.map((block) => block.text as string));
  }
  return bounded(
    blocks.map((block) => {
      if (block.type === 'text') return block.text;
      if ((block.type === 'image' || block.type === 'audio') && typeof block.data === 'string') {
        return Object.assign({}, block, { data: `[${block.type} omitted: ${block.data.length} base64 chars]` });
      }
      return block;
    })
  );
}

// Estimates the value's JSON length, giving up as soon as it passes `limit`. Arrays and strings cost
// no more to measure than the limit; an object's keys are enumerated whole, which is no more work
// than the transport already spent parsing them.
function exceedsSize(value: unknown, limit: number): boolean {
  let remaining = limit;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    switch (typeof current) {
      case 'string':
        remaining -= jsonStringLength(current, remaining);
        break;
      case 'number':
      case 'bigint':
        remaining -= String(current).length;
        break;
      case 'boolean':
        remaining -= current ? 4 : 5;
        break;
      case 'object':
        if (current === null) {
          remaining -= 4;
        } else if (Array.isArray(current)) {
          remaining -= 2;
          let separator = 0;
          for (const item of current) {
            remaining -= separator;
            separator = 1;
            if (remaining < 0) return true;
            stack.push(item);
          }
        } else {
          remaining -= 2;
          let separator = 0;
          for (const key in current) {
            if (!Object.hasOwn(current, key)) continue;
            remaining -= jsonStringLength(key, remaining) + 1 + separator;
            separator = 1;
            if (remaining < 0) return true;
            stack.push((current as Record<string, unknown>)[key]);
          }
        }
        break;
      default:
        break;
    }
    if (remaining < 0) return true;
  }
  return false;
}

// The length of a string written as JSON, quotes and escapes included, or more than `budget` once it
// is known to pass it, so a long string costs no more to measure than the budget.
function jsonStringLength(text: string, budget: number): number {
  let length = text.length + 2;
  for (let index = 0; index < text.length && length <= budget; index += 1) {
    const code = text.charCodeAt(index);
    if (
      code === 0x22 ||
      code === 0x5c ||
      code === 0x08 ||
      code === 0x0c ||
      code === 0x0a ||
      code === 0x0d ||
      code === 0x09
    ) {
      length += 1;
    } else if (code < 0x20) {
      length += 5;
    } else if (code >= 0xd800 && code <= 0xdfff) {
      const pair =
        code <= 0xdbff
          ? (text.charCodeAt(index + 1) & 0xfc00) === 0xdc00
          : (text.charCodeAt(index - 1) & 0xfc00) === 0xd800;
      if (!pair) length += 5;
    }
  }
  return length;
}

function parseOrText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function looksLikeJsonContainer(text: string): boolean {
  let start = 0;
  while (start < text.length && isJsonWhitespace(text.charCodeAt(start))) start += 1;
  let end = text.length - 1;
  while (end > start && isJsonWhitespace(text.charCodeAt(end))) end -= 1;
  const open = text[start];
  const close = text[end];
  return (open === '{' && close === '}') || (open === '[' && close === ']');
}

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

export function renderOutcome(outcome: CodemodeResult, maxChars: number): CallToolResult {
  const sections: string[] = [];
  const lines = outcome.output.map((item) =>
    item.type === 'text' ? item.text : `[image ${item.mimeType}: ${item.data.length} base64 chars, not shown]`
  );
  if (lines.length > 0) {
    sections.push(`Logs:\n${lines.join('\n')}`);
  }
  if (outcome.ok) {
    sections.push(`Result:\n${formatValue(outcome.value, maxChars)}`);
  } else {
    const { error } = outcome;
    const detail =
      error.kind === 'script' ? (error.stack ?? `${error.name ?? 'Error'}: ${error.message}`) : error.message;
    sections.push(`Error:\n${detail}`);
  }
  return textResult(truncateMiddle(sections.join('\n\n'), maxChars), !outcome.ok);
}

function formatValue(value: unknown, maxChars: number): string {
  if (value === undefined) return 'undefined (the script returned nothing)';
  if (typeof value === 'string') return value;
  const compact = JSON.stringify(value);
  // Indenting deep nesting grows quadratically, so only small, shallow values are pretty-printed.
  return compact.length <= maxChars && depthOf(value, MAX_PRETTY_DEPTH) <= MAX_PRETTY_DEPTH
    ? JSON.stringify(value, null, 2)
    : compact;
}

function depthOf(value: unknown, stopAt: number, depth = 0): number {
  if (depth > stopAt || value === null || typeof value !== 'object') return depth;
  let deepest = depth;
  for (const child of Object.values(value)) {
    deepest = Math.max(deepest, depthOf(child, stopAt, depth + 1));
    if (deepest > stopAt) break;
  }
  return deepest;
}

function cutMarker(cut: number): string {
  return `\n…[${cut} characters cut: return less, or filter in the script]…\n`;
}

export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  const keep = maxChars - cutMarker(text.length).length;
  if (keep < 2) {
    return text.slice(0, maxChars);
  }
  const head = text.slice(0, Math.ceil(keep * 0.6));
  const tail = text.slice(text.length - Math.floor(keep * 0.4));
  return `${head}${cutMarker(text.length - head.length - tail.length)}${tail}`;
}

function textResult(text: string, isError = false): CallToolResult {
  return isError ? { content: [{ type: 'text', text }], isError: true } : { content: [{ type: 'text', text }] };
}

function summarize(description: string | undefined): string {
  if (!description) return '';
  const firstLine = description.trim().split(/\n/)[0] ?? '';
  const sentence = /^(.+?[.!?])(\s|$)/.exec(firstLine)?.[1] ?? firstLine;
  return sentence.length > SUMMARY_CHARS ? `${sentence.slice(0, SUMMARY_CHARS - 1)}…` : sentence;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function stringArg(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function readPositiveInt(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
