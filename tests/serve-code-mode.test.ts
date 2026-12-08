import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import type { ServerDefinition } from '../src/config.js';
import type { Runtime, ServerToolInfo } from '../src/runtime.js';
import { createBridgeServer, serveHttp } from '../src/serve.js';
import {
  type CodeModeLimits,
  createCodeModeTools,
  resolveCodeModeLimits,
  toScriptValue,
  truncateMiddle,
} from '../src/serve-code-mode.js';

const pause = () => new Promise((resolve) => setTimeout(resolve, 50));

const sandboxProbe = vi.hoisted(() => ({
  live: 0,
  peak: 0,
  loadGate: undefined as Promise<void> | undefined,
  breakWorker: false,
}));

vi.mock('@earendil-works/pi-codemode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@earendil-works/pi-codemode')>();
  class ObservedSandbox extends actual.CodemodeSandbox {
    constructor(options: ConstructorParameters<typeof actual.CodemodeSandbox>[0] = {}) {
      super({
        ...options,
        ...(sandboxProbe.breakWorker ? { workerUrl: 'not-a-worker-path' } : {}),
        ...(options.wasm === undefined && sandboxProbe.loadGate
          ? { wasm: sandboxProbe.loadGate.then(() => actual.loadQuickJSWasm()) }
          : {}),
        onWorkerStarted(exited) {
          sandboxProbe.live += 1;
          sandboxProbe.peak = Math.max(sandboxProbe.peak, sandboxProbe.live);
          void exited.then(() => {
            sandboxProbe.live -= 1;
          });
          options.onWorkerStarted?.(exited);
        },
      });
    }
  }
  return {
    ...actual,
    CodemodeSandbox: ObservedSandbox,
    loadQuickJSWasm: async (path?: string) => {
      if (sandboxProbe.loadGate) await sandboxProbe.loadGate;
      return await actual.loadQuickJSWasm(path);
    },
  };
});

const keepAlive = (name: string): ServerDefinition => ({
  name,
  description: `${name} server`,
  command: { kind: 'http', url: new URL(`https://${name}.example.com`) },
  lifecycle: { mode: 'keep-alive' },
  source: { kind: 'local', path: '/tmp' },
});

const definitions: ServerDefinition[] = [keepAlive('linear'), keepAlive('chrome-devtools'), keepAlive('broken')];

const tools: Record<string, ServerToolInfo[]> = {
  linear: [
    {
      name: 'list_issues',
      description: 'List issues in the workspace. Supports filters.',
      inputSchema: {
        type: 'object',
        properties: { assignee: { type: 'string' }, limit: { type: 'number' } },
      },
    },
    {
      name: 'get_issue',
      description: 'Get one issue by id.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      outputSchema: { type: 'object', properties: { title: { type: 'string' } } },
    },
  ],
  'chrome-devtools': [
    {
      name: 'take_screenshot',
      description: 'Capture the current page.',
      inputSchema: { type: 'object', properties: {} },
    },
  ],
};

function fakeRuntime() {
  return {
    listTools: vi.fn(async (server: string) => {
      const listed = tools[server];
      if (!listed) throw new Error('needs OAuth');
      return listed;
    }),
    callTool: vi.fn(async (server: string, tool: string, options?: { args?: Record<string, unknown> }) => {
      const args = options?.args ?? {};
      if (tool === 'list_issues') {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify([
                { id: 'A-1', title: 'Fix login', state: 'Todo', assignee: args.assignee },
                { id: 'A-2', title: 'Ship docs', state: 'Done', assignee: args.assignee },
              ]),
            },
          ],
        };
      }
      if (tool === 'get_issue') {
        if (args.id === 'missing') return { isError: true, content: [{ type: 'text', text: 'Issue not found' }] };
        return { content: [], structuredContent: { id: args.id, title: `Issue ${String(args.id)}` } };
      }
      if (tool === 'take_screenshot') {
        return {
          content: [
            { type: 'text', text: 'Took a screenshot' },
            { type: 'image', mimeType: 'image/png', data: 'AAAA' },
          ],
        };
      }
      throw new Error(`unexpected ${server}.${tool}`);
    }),
  };
}

async function connect(options: { servers?: string[]; bare?: boolean; runtime?: ReturnType<typeof fakeRuntime> } = {}) {
  const runtime = options.runtime ?? fakeRuntime();
  const bridge = createBridgeServer({
    runtime,
    definitions,
    servers: options.servers,
    bare: options.bare,
    codeMode: true,
    codeModeLimits: { timeoutMs: 5_000 },
  });
  const client = new Client({ name: 'code-mode-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([bridge.connect(serverTransport), client.connect(clientTransport)]);
  return {
    runtime,
    client,
    async text(name: string, args: Record<string, unknown>) {
      const result = (await client.callTool({ name, arguments: args })) as {
        content: { type: string; text: string }[];
        isError?: boolean;
      };
      return { text: result.content.map((block) => block.text).join('\n'), isError: result.isError === true };
    },
    async close() {
      await client.close().catch(() => {});
      await bridge.close().catch(() => {});
    },
  };
}

describe('serve --code-mode', () => {
  it('lists three tools instead of every served tool and names reachable servers', async () => {
    const session = await connect();
    try {
      const listed = await session.client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual(['search_tools', 'describe_tool', 'execute']);
      const search = listed.tools.find((tool) => tool.name === 'search_tools');
      expect(search?.description).toContain('linear (2), chrome-devtools (1)');
      expect(search?.description).toContain('Not reachable right now: broken.');
    } finally {
      await session.close();
    }
  });

  it('finds tools by words and returns call signatures for execute', async () => {
    const session = await connect();
    try {
      const { text } = await session.text('search_tools', { query: 'issue' });
      const lines = text.split('\n');
      expect(lines[0]).toBe('tools.linear__get_issue(args: { id: string; }): Promise<{ title?: string; }>');
      expect(lines[1]).toBe('  Get one issue by id.');
      expect(text).toContain(
        'tools.linear__list_issues(args: { assignee?: string; limit?: number; }): Promise<unknown>'
      );
      expect(text).not.toContain('take_screenshot');
      expect(text).toContain('Not searched (server unreachable): broken (needs OAuth)');

      const screenshot = await session.text('search_tools', { query: 'screenshot' });
      expect(screenshot.text).toContain('tools.chrome_devtools__take_screenshot(');

      const all = await session.text('search_tools', { query: '' });
      expect(all.text.match(/^tools\./gm)).toHaveLength(3);
    } finally {
      await session.close();
    }
  });

  it('describes a tool with its schemas and suggests near misses', async () => {
    const session = await connect();
    try {
      const described = await session.text('describe_tool', { server: 'linear', tool: 'get_issue' });
      expect(described.text).toContain('tools.linear__get_issue(args: { id: string; }): Promise<{ title?: string; }>');
      expect(described.text).toContain('"required": [\n    "id"\n  ]');
      expect(described.text).toContain('Output schema');

      const miss = await session.text('describe_tool', { server: 'linear', tool: 'get_issues' });
      expect(miss).toEqual({
        isError: true,
        text: "Server 'linear' has no tool 'get_issues'. Did you mean 'get_issue'?",
      });
    } finally {
      await session.close();
    }
  });

  it('runs a script that chains tool calls and returns only its result', async () => {
    const session = await connect();
    try {
      const result = await session.text('execute', {
        code: `
          const issues = await tools.linear__list_issues({ assignee: 'me' });
          const details = await Promise.all(
            issues.filter((issue) => issue.state !== 'Done').map((issue) => tools.linear__get_issue({ id: issue.id }))
          );
          console.log('open:', details.length);
          return details.map((issue) => issue.title);
        `,
      });
      expect(result).toEqual({ isError: false, text: 'Logs:\nopen: 1\n\nResult:\n[\n  "Issue A-1"\n]' });
      expect(session.runtime.callTool).toHaveBeenCalledWith('linear', 'list_issues', {
        args: { assignee: 'me' },
        timeoutMs: expect.any(Number),
      });
      expect(session.runtime.callTool).toHaveBeenCalledWith('linear', 'get_issue', {
        args: { id: 'A-1' },
        timeoutMs: expect.any(Number),
      });
    } finally {
      await session.close();
    }
  });

  it('throws tool errors inside the script, where they can be caught', async () => {
    const session = await connect();
    try {
      const caught = await session.text('execute', {
        code: `try { await tools.linear__get_issue({ id: 'missing' }); } catch (error) { return 'caught: ' + error.message; }`,
      });
      expect(caught.text).toBe('Result:\ncaught: linear.get_issue failed: Issue not found');

      const uncaught = await session.text('execute', { code: `await tools.linear__get_issue({ id: 'missing' });` });
      expect(uncaught.isError).toBe(true);
      expect(uncaught.text).toContain('Error: linear.get_issue failed: Issue not found');
    } finally {
      await session.close();
    }
  });

  it('names unknown tools instead of failing on undefined', async () => {
    const session = await connect();
    try {
      const unknown = await session.text('execute', { code: `return tools.github__search;` });
      expect(unknown.isError).toBe(true);
      expect(unknown.text).toContain(
        'tools.github__search does not exist. Available: linear__list_issues, linear__get_issue, chrome_devtools__take_screenshot.'
      );

      const near = await session.text('execute', { code: `return await tools.linear__listIssues();` });
      expect(near.isError).toBe(true);
      expect(near.text).toContain('tools.linear__listIssues does not exist. Did you mean tools.linear__list_issues?');

      const nested = await session.text('execute', { code: `return await tools.linear.list_issues({});` });
      expect(nested.isError).toBe(true);
      expect(nested.text).toContain('tools.linear does not exist. Did you mean tools.linear__list_issues');

      const unreachable = (await session.client.callTool({
        name: 'execute',
        arguments: { code: `return await tools.broken__anything({});` },
      })) as { content: { type: string; text: string }[]; isError?: boolean };
      expect(unreachable.isError).toBe(true);
      expect(unreachable.content).toHaveLength(2);
      expect(unreachable.content[0]?.text).toContain('tools.broken__anything does not exist.');
      expect(unreachable.content[1]).toEqual({
        type: 'text',
        text: 'Not reachable right now, so not callable: broken (needs OAuth)',
      });

      const succeeded = (await session.client.callTool({
        name: 'execute',
        arguments: { code: `return 1;` },
      })) as { content: unknown[]; isError?: boolean };
      expect(succeeded.content).toHaveLength(1);
      expect(session.runtime.callTool).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
  });

  it('keeps a per-server endpoint scoped to its own server', async () => {
    const session = await connect({ servers: ['chrome-devtools'], bare: true });
    try {
      const result = await session.text('execute', { code: `return ALL_TOOLS.map((tool) => tool.name);` });
      expect(result.text).toBe('Result:\n[\n  "chrome_devtools__take_screenshot"\n]');
      const screenshot = await session.text('execute', {
        code: `return await tools.chrome_devtools__take_screenshot();`,
      });
      expect(screenshot.text).toContain('"data": "[image omitted: 4 base64 chars]"');
    } finally {
      await session.close();
    }
  });

  it('searches and describes from inside a script', async () => {
    const session = await connect();
    try {
      const result = await session.text('execute', {
        code: `const [hit] = await searchTools('screenshot'); const info = await describeTool('linear', 'get_issue'); return [hit.signature, info.inputSchema.required];`,
      });
      expect(result.text).toBe(
        'Result:\n[\n  "tools.chrome_devtools__take_screenshot(args: { [key: string]: unknown; }): Promise<unknown>",\n  [\n    "id"\n  ]\n]'
      );
      const missing = await session.text('execute', {
        code: `try { await describeTool('linear', 'get_issues'); } catch (error) { return error.message; }`,
      });
      expect(missing.text).toBe("Result:\nServer 'linear' has no tool 'get_issues'. Did you mean 'get_issue'?");
    } finally {
      await session.close();
    }
  });
});

async function connectWith(runtime: Pick<Runtime, 'listTools' | 'callTool'>, timeoutMs = 5_000) {
  const bridge = createBridgeServer({
    runtime,
    definitions: [keepAlive('empty'), keepAlive('broken'), keepAlive('stalled'), keepAlive('healthy')],
    servers: ['empty', 'broken', 'stalled', 'healthy'],
    codeMode: true,
    codeModeLimits: { timeoutMs },
  });
  const client = new Client({ name: 'code-mode-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([bridge.connect(serverTransport), client.connect(clientTransport)]);
  return { client, bridge };
}

function runtimeFor(listing: Record<string, () => Promise<ServerToolInfo[]>>) {
  return {
    listTools: vi.fn(async (server: string) => await (listing[server] ?? (async () => []))()),
    callTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'pong' }] })),
  };
}

async function failing(): Promise<ServerToolInfo[]> {
  throw new Error('down');
}

type RawCall = (server: string, tool: string, args: Record<string, unknown>) => Promise<unknown>;

function sandboxWith(
  catalog: Record<string, string[]>,
  callTool: RawCall = async () => 'ok',
  limits: Partial<CodeModeLimits> = {}
) {
  const runtime = {
    listTools: vi.fn(async (server: string) =>
      Object.hasOwn(catalog, server)
        ? (catalog[server] ?? []).map((name) => ({ name, inputSchema: { type: 'object', properties: {} } }))
        : []
    ),
    callTool: vi.fn(async (server: string, tool: string, options?: { args?: Record<string, unknown> }) => {
      const value = await callTool(server, tool, options?.args ?? {});
      return typeof value === 'object' && value !== null && 'content' in value
        ? value
        : { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] };
    }),
  };
  return {
    runtime,
    ...withRuntime(runtime, Object.keys(catalog), limits),
  };
}

function withRuntime(
  runtime: Pick<Runtime, 'listTools' | 'callTool'>,
  servers: string[],
  limits: Partial<CodeModeLimits> = {}
) {
  const codeMode = createCodeModeTools({
    runtime,
    servers: servers.map((name) => ({ name })),
    limits: { timeoutMs: 2_000, ...limits },
  });
  return {
    codeMode,
    run: async (code: string) => {
      const result = await codeMode.call('execute', { code });
      const block = result?.content[0];
      return { text: block?.type === 'text' ? block.text : '', isError: result?.isError === true };
    },
  };
}

describe('serve --code-mode with failing or slow servers', () => {
  it('lists the code-mode tools when one server lists nothing and another fails', async () => {
    const runtime = runtimeFor({
      empty: async () => [],
      broken: async () => {
        throw new Error('needs OAuth');
      },
      stalled: async () => [],
      healthy: async () => [],
    });
    const { client, bridge } = await connectWith(runtime);
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual(['search_tools', 'describe_tool', 'execute']);
      expect(listed.tools[0]?.description).toContain('Not reachable right now: broken.');
    } finally {
      await client.close().catch(() => {});
      await bridge.close().catch(() => {});
    }
  });

  it('still fails tools/list when every server fails', async () => {
    const runtime = runtimeFor({ empty: failing, broken: failing, stalled: failing, healthy: failing });
    const { client, bridge } = await connectWith(runtime);
    try {
      await expect(client.listTools()).rejects.toThrow(/down/);
    } finally {
      await client.close().catch(() => {});
      await bridge.close().catch(() => {});
    }
  });

  it('leaves a server with a stalled listing out of execute instead of waiting past the limit', async () => {
    const runtime = runtimeFor({
      stalled: () => new Promise<ServerToolInfo[]>(() => {}),
      healthy: async () => [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }],
    });
    const { client, bridge } = await connectWith(runtime, 800);
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const started = Date.now();
        const result = (await client.callTool({
          name: 'execute',
          arguments: { code: `return [ALL_TOOLS.map((tool) => tool.name), await tools.healthy__ping()];` },
        })) as { content: { text: string }[]; isError?: boolean };
        expect(Date.now() - started).toBeLessThan(800);
        expect(result.isError).toBeUndefined();
        expect(result.content[0]?.text).toContain('"healthy__ping"');
        expect(result.content[0]?.text).not.toContain('stalled');
        expect(result.content[0]?.text).toContain('"pong"');
      }
      const failed = (await client.callTool({
        name: 'execute',
        arguments: { code: `return await tools.stalled__anything();` },
      })) as { content: { text: string }[]; isError?: boolean };
      expect(failed.isError).toBe(true);
      expect(failed.content[0]?.text).toContain('tools.stalled__anything does not exist.');
      expect(failed.content[1]?.text).toBe(
        'Not reachable right now, so not callable: stalled (listing its tools is taking longer than 200 ms)'
      );
      expect(runtime.listTools.mock.calls.filter(([server]) => server === 'stalled')).toHaveLength(1);
      expect(runtime.listTools.mock.calls.filter(([server]) => server === 'healthy')).toHaveLength(1);
      expect(runtime.listTools).toHaveBeenCalledWith('stalled', expect.objectContaining({ timeoutMs: 30_000 }));
    } finally {
      await client.close().catch(() => {});
      await bridge.close().catch(() => {});
    }
  });
});

describe('serve --code-mode over HTTP', () => {
  it('scopes /mcp/<server> to that server and /mcp to all of them', async () => {
    const runtime = fakeRuntime();
    const httpServer = await serveHttp({
      runtime,
      definitions,
      servers: ['linear', 'chrome-devtools'],
      codeMode: true,
      port: 0,
    });
    const address = httpServer.address();
    if (!address || typeof address !== 'object') throw new Error('Expected a listening HTTP server.');
    const namesAt = async (path: string) => {
      const client = new Client({ name: 'code-mode-http', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}${path}`)));
      try {
        const listed = await client.listTools();
        const result = (await client.callTool({
          name: 'execute',
          arguments: {
            code: `const names = ALL_TOOLS.map((tool) => tool.name); try { await tools.linear__list_issues({}); return [names, 'called']; } catch (error) { return [names, error.message]; }`,
          },
        })) as { content: { text: string }[] };
        return { tools: listed.tools.map((tool) => tool.name), text: result.content[0]?.text ?? '' };
      } finally {
        await client.close().catch(() => {});
      }
    };
    try {
      const scoped = await namesAt('/mcp/chrome-devtools');
      expect(scoped.tools).toEqual(['search_tools', 'describe_tool', 'execute']);
      expect(scoped.text).toContain('Result:\n[\n  [\n    "chrome_devtools__take_screenshot"\n  ],');
      expect(scoped.text).toContain('tools.linear__list_issues does not exist.');
      expect(runtime.callTool).not.toHaveBeenCalled();

      const all = await namesAt('/mcp');
      expect(all.text).toContain('"linear__list_issues"');
      expect(all.text).toContain('"called"');
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});

describe('code-mode sandbox', () => {
  it('has no ambient access to the host', async () => {
    const { run } = sandboxWith({});
    const outcome = await run(
      `return [typeof process, typeof require, typeof fetch, typeof setTimeout, typeof WebAssembly, typeof Deno, typeof Bun];`
    );
    expect(outcome).toEqual({
      isError: false,
      text: `Result:\n${JSON.stringify(Array(7).fill('undefined'), null, 2)}`,
    });
  });

  it('rejects import and reports syntax errors with the line', async () => {
    const { run } = sandboxWith({});
    const imported = await run(`const fs = await import('node:fs'); return fs;`);
    expect(imported.isError).toBe(true);
    expect(imported.text).toContain("could not load module 'node:fs'");
    const syntax = await run(`\nreturn (;`);
    expect(syntax.isError).toBe(true);
    expect(syntax.text).toContain('SyntaxError');
    expect(syntax.text).toContain('codemode.js:2');
  });

  it('stops a busy loop at the time limit', async () => {
    const { run } = sandboxWith({}, undefined, { timeoutMs: 300 });
    const started = Date.now();
    const outcome = await run(`while (true) {}`);
    expect(outcome).toEqual({
      isError: true,
      text: expect.stringMatching(/^Error:\nExecution timed out after \d+ ms$/),
    });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('fails a script that waits on a promise nothing can settle, without waiting for the deadline', async () => {
    const { run } = sandboxWith({}, undefined, { timeoutMs: 10_000 });
    const started = Date.now();
    const outcome = await run(`await new Promise(() => {});`);
    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain('The script is waiting on a promise that can never settle');
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('stops a script that runs out of memory', async () => {
    const { run } = sandboxWith({}, undefined, { timeoutMs: 20_000, memoryBytes: 16 * 1024 * 1024 });
    const outcome = await run(`const keep = []; while (true) keep.push(new Array(10000).fill(1));`);
    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain('InternalError: out of memory');
  });

  it('stops runaway recursion', async () => {
    const { run } = sandboxWith({});
    const outcome = await run(`const down = (n) => down(n + 1) + 1; return down(0);`);
    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain('RangeError: Maximum call stack size exceeded');
  });

  it('caps the number of tool calls', async () => {
    const callTool = vi.fn(async () => 'ok');
    const { run } = sandboxWith({ s: ['t'] }, callTool, { maxToolCalls: 3 });
    const outcome = await run(`for (let i = 0; i < 5; i++) await tools.s__t({});`);
    expect(outcome).toEqual({
      isError: true,
      text: 'Error:\nError: s.t not called: the script made more than 3 tool calls (MCPORTER_CODE_MODE_MAX_TOOL_CALLS).',
    });
    expect(callTool).toHaveBeenCalledTimes(3);
  });

  it('counts lookups against the call budget and keeps huge queries cheap', async () => {
    const { run } = sandboxWith({ s: ['t'] }, undefined, { maxToolCalls: 10 });
    const started = Date.now();
    const outcome = await run(
      `const q = 'word '.repeat(1_500); const found = []; for (let i = 0; i < 20; i++) { try { found.push(await searchTools(q)); } catch (e) { return [found.length, e.message]; } } return found.length;`
    );
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(outcome.text).toBe(
      `Result:\n${JSON.stringify([10, 'The script made more than 10 tool calls (MCPORTER_CODE_MODE_MAX_TOOL_CALLS).'], null, 2)}`
    );
  });
});

describe('code-mode sandbox budgets', () => {
  it('keeps logged text within the output limit however much a script logs', async () => {
    const { run } = sandboxWith({}, undefined, { maxOutputChars: 2_000 });
    const outcome = await run(
      `const big = 'x'.repeat(1 << 20); for (let i = 0; i < 10; i++) console.log(big); return 'done';`
    );
    expect(outcome.isError).toBe(false);
    expect(outcome.text.length).toBeLessThanOrEqual(2_000);
    expect(outcome.text.startsWith('Logs:\nxxx')).toBe(true);
    expect(outcome.text).toContain('characters cut');
    expect(outcome.text.endsWith('\n\nResult:\ndone')).toBe(true);
  });

  it('fails a script whose output passes what the host keeps', async () => {
    const { run } = sandboxWith({}, undefined, { timeoutMs: 10_000 });
    const outcome = await run(
      `const big = 'x'.repeat(1 << 20); try { for (let i = 0; i < 20; i++) text(big); } catch {} return 'kept going';`
    );
    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain('RangeError: script output exceeded the limit');
    expect(outcome.text).not.toContain('kept going');
    expect(outcome.text.length).toBeLessThanOrEqual(24_000);
  });

  it('refuses arguments that are not plain objects, including ones that serialize to something else', async () => {
    const callTool = vi.fn(async () => 'ok');
    const { run } = sandboxWith({ s: ['t'] }, callTool, { maxToolCalls: 50 });
    const outcome = await run(
      `const results = [];
       for (const args of [{ toJSON: () => 42 }, [1, 2], new Date(), 'x', null]) {
         try { await tools.s__t(args); results.push('called'); } catch (error) { results.push(error.message); }
       }
       results.push(await tools.s__t());
       return results;`
    );
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(callTool).toHaveBeenCalledWith('s', 't', {});
    expect(outcome.text).toBe(
      `Result:\n${JSON.stringify([...Array(5).fill('s.t takes one object of arguments.'), 'ok'], null, 2)}`
    );
  });

  it('renders logs, text() output and the returned value, and fails on values JSON cannot hold', async () => {
    const { run } = sandboxWith({});
    expect(await run(`console.log('a', 1, { b: 2 }); text({ c: 3 }); return 'plain';`)).toEqual({
      isError: false,
      text: 'Logs:\na 1 {"b":2}\n{"c":3}\n\nResult:\nplain',
    });
    expect(await run(`return;`)).toEqual({ isError: false, text: 'Result:\nundefined (the script returned nothing)' });
    expect(await run(`return { n: 1, list: [true, null] };`)).toEqual({
      isError: false,
      text: `Result:\n${JSON.stringify({ n: 1, list: [true, null] }, null, 2)}`,
    });
    const bigint = await run('return 12345678901234567890n;');
    expect(bigint.isError).toBe(true);
    expect(bigint.text).toContain('TypeError');
  });

  it('serves and calls servers and tools named after object prototype members', async () => {
    const callTool = vi.fn(async (server: string, tool: string) => `${server}.${tool}`);
    const { run, codeMode } = sandboxWith(
      Object.fromEntries([
        ['constructor', ['toString']],
        ['__proto__', ['hasOwnProperty']],
        // eslint-disable-next-line unicorn/no-thenable -- a server named then is the case under test.
        ['then', ['x']],
        ['s', ['then', 'toJSON', '__proto__']],
      ]),
      callTool
    );
    const outcome = await run(
      `return [
         ALL_TOOLS.map((tool) => tool.name),
         await tools.constructor__toString(),
         await tools.__proto____hasOwnProperty(),
         await tools.then__x(),
         await tools.s__then({}),
         await tools.s__toJSON({}),
         await tools.s____proto__({}),
       ];`
    );
    expect(outcome).toEqual({
      isError: false,
      text: `Result:\n${JSON.stringify(
        [
          ['constructor__toString', '__proto____hasOwnProperty', 'then__x', 's__then', 's__toJSON', 's____proto__'],
          'constructor.toString',
          '__proto__.hasOwnProperty',
          'then.x',
          's.then',
          's.toJSON',
          's.__proto__',
        ],
        null,
        2
      )}`,
    });
    const described = await codeMode.call('describe_tool', { server: 'constructor', tool: 'toString' });
    expect(described?.isError).toBeUndefined();
    expect(described?.content[0]).toMatchObject({ text: expect.stringContaining('tools.constructor__toString(') });
    const missing = await codeMode.call('describe_tool', { server: 'constructor', tool: 'valueOf' });
    expect(missing).toMatchObject({
      isError: true,
      content: [{ text: "Server 'constructor' has no tool 'valueOf'. Did you mean 'toString'?" }],
    });
  });

  it('calls a tool whose name is not a valid identifier through its _ form', async () => {
    const callTool = vi.fn(async (server: string, tool: string) => `${server}.${tool}`);
    const { run, codeMode } = sandboxWith({ 'my-server': ['list.files', '2fa-codes'] }, callTool);
    const outcome = await run(
      `return [ALL_TOOLS.map((tool) => tool.name), await tools.my_server__list_files({}), await tools.my_server__2fa_codes({})];`
    );
    expect(outcome.text).toBe(
      `Result:\n${JSON.stringify(
        [['my_server__list_files', 'my_server__2fa_codes'], 'my-server.list.files', 'my-server.2fa-codes'],
        null,
        2
      )}`
    );
    expect(callTool).toHaveBeenCalledWith('my-server', 'list.files', {});
    const search = await codeMode.call('search_tools', { query: 'files' });
    expect(search?.content[0]).toMatchObject({ text: expect.stringContaining('tools.my_server__list_files(') });
  });

  it('leaves out the second of two tools that map to the same script name, with a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const callTool = vi.fn(async (server: string, tool: string) => `${server}.${tool}`);
      const { run, codeMode } = sandboxWith({ s: ['my-tool', 'my.tool'] }, callTool);
      const outcome = await run(`return [ALL_TOOLS.map((tool) => tool.name), await tools.s__my_tool({})];`);
      expect(outcome.text).toBe(`Result:\n${JSON.stringify([['s__my_tool'], 's.my-tool'], null, 2)}`);
      expect(warn).toHaveBeenCalledWith(
        "[mcporter] serve: leaving out 's.my.tool': its script name s__my_tool is taken."
      );
      const search = await codeMode.call('search_tools', { query: '' });
      expect(search?.content[0]).toMatchObject({
        text: 'tools.s__my_tool(args: { [key: string]: unknown; }): Promise<unknown>',
      });
      const described = await codeMode.call('describe_tool', { server: 's', tool: 'my.tool' });
      expect(described?.isError).toBe(true);
      expect(callTool).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});

const STRUCTURED_LIMIT_FACTOR = 8;

function convert(result: unknown) {
  return toScriptValue(result, 'x', 1_000);
}

describe('code-mode helpers', () => {
  it('turns tool results into script values, parsing JSON containers on the host', () => {
    expect(convert({ content: [{ type: 'text', text: '{"a":1}' }] })).toEqual({ a: 1 });
    expect(convert({ content: [{ type: 'text', text: ' [1, 2] ' }] })).toEqual([1, 2]);
    expect(convert({ content: [{ type: 'text', text: '{not json}' }] })).toBe('{not json}');
    expect(convert({ content: [{ type: 'text', text: '[1, 2' }] })).toBe('[1, 2');
    expect(convert({ content: [{ type: 'text', text: 'plain' }] })).toBe('plain');
    expect(convert({ content: [{ type: 'text', text: '12345678901234567890' }] })).toBe('12345678901234567890');
    expect(convert({ content: [{ type: 'text', text: '"quoted"' }] })).toBe('"quoted"');
    expect(
      convert({
        content: [
          { type: 'text', text: 'a' },
          { type: 'text', text: 'b' },
        ],
      })
    ).toEqual(['a', 'b']);
    expect(
      convert({
        content: [
          { type: 'text', text: 'shot' },
          { type: 'image', mimeType: 'image/png', data: 'AAAA' },
        ],
      })
    ).toEqual(['shot', { type: 'image', mimeType: 'image/png', data: '[image omitted: 4 base64 chars]' }]);
    expect(convert({ content: [] })).toBeNull();
    expect(convert({ content: [], structuredContent: { ok: true } })).toEqual({ ok: true });
    expect(convert({ toolResult: 42 })).toBe(42);
    expect(convert('raw')).toBe('raw');
    expect(() => convert({ isError: true, content: [{ type: 'text', text: 'nope' }] })).toThrow('x failed: nope');
    expect(() => convert({ isError: true, content: [] })).toThrow('x failed: the tool reported an error');
    expect(() => convert({ content: [{ type: 'text', text: 'y'.repeat(1_001) }] })).toThrow(
      'x returned a result larger than the 1000-character limit'
    );
    expect(() => convert({ content: [{ type: 'text', text: `[${'1,'.repeat(500)}1]` }] })).toThrow(
      '1000-character limit'
    );
    expect(convert({ content: [{ type: 'text', text: `${' '.repeat(70)}{"id":1}${' '.repeat(70)}` }] })).toEqual({
      id: 1,
    });
    expect(convert({ structuredContent: { id: 1 }, content: [{ type: 'text', text: 'y'.repeat(5_000) }] })).toEqual({
      id: 1,
    });
    expect(() => convert({ structuredContent: { rows: Array.from({ length: 100 }, (_, id) => ({ id })) } })).toThrow(
      'x returned a result larger than the 125-character limit'
    );
    expect(() => convert({ toolResult: 'z'.repeat(300) })).toThrow('125-character limit');
    const flags = { flags: Array(20).fill(true) };
    expect(JSON.stringify(flags).length).toBeLessThan(125);
    expect(convert({ structuredContent: flags })).toEqual(flags);
    const manyBlocks = Array.from({ length: 500_000 }, () => ({ type: 'text', text: 'x' }));
    const started = performance.now();
    expect(() => convert({ content: manyBlocks })).toThrow('125-character limit');
    expect(performance.now() - started).toBeLessThan(50);
    for (const value of [
      { a: [true, false, null, 12, 'xy'] },
      { nested: { deep: [[1], [2, 3]] }, k: 'v' },
      { 'q"uote\\': 'line\nbreak\t\u0000\u001f "x" \\ 😀 \ud800' },
    ]) {
      const json = JSON.stringify(value).length;
      expect(toScriptValue({ structuredContent: value }, 'x', json * STRUCTURED_LIMIT_FACTOR)).toEqual(value);
      expect(() => toScriptValue({ structuredContent: value }, 'x', (json - 1) * STRUCTURED_LIMIT_FACTOR)).toThrow(
        'character limit'
      );
    }
    expect(() =>
      convert({
        isError: true,
        content: [
          ...Array.from({ length: 25 }, () => ({ type: 'image', data: 'AAAA' })),
          { type: 'text', text: 'token expired' },
        ],
      })
    ).toThrow('x failed: token expired');
  });

  it('hands scripts parsed JSON tool text, and keeps invalid JSON as text', async () => {
    const { run } = sandboxWith({ s: ['ok', 'bad'] }, async (_server, tool) =>
      tool === 'ok' ? '{"a":[1,2]}' : '{not json}'
    );
    const outcome = await run(`const ok = await tools.s__ok(); return [ok.a.length, ok, await tools.s__bad()];`);
    expect(outcome.text).toBe(`Result:\n${JSON.stringify([2, { a: [1, 2] }, '{not json}'], null, 2)}`);
  });

  it('cuts long output from the middle', () => {
    const text = `${'a'.repeat(500)}${'b'.repeat(500)}`;
    const cut = truncateMiddle(text, 300);
    expect(cut.length).toBeLessThan(400);
    expect(cut.startsWith('aaa')).toBe(true);
    expect(cut.endsWith('bbb')).toBe(true);
    expect(cut).toContain('characters cut');
    expect(truncateMiddle(text, 1_000)).toBe(text);
    for (const limit of [1, 10, 50, 80, 81, 120]) {
      expect(truncateMiddle(text, limit).length).toBeLessThanOrEqual(limit);
    }
  });

  it('reads limits from the environment', () => {
    expect(
      resolveCodeModeLimits({}, { MCPORTER_CODE_MODE_TIMEOUT_MS: '5000', MCPORTER_CODE_MODE_MEMORY_MB: 'x' })
    ).toEqual({
      timeoutMs: 5000,
      memoryBytes: 64 * 1024 * 1024,
      maxToolCalls: 200,
      maxOutputChars: 24_000,
      maxConcurrentScripts: 4,
    });
    expect(
      resolveCodeModeLimits(
        { maxToolCalls: 7 },
        {
          MCPORTER_CODE_MODE_MEMORY_MB: '4096',
          MCPORTER_CODE_MODE_MAX_TOOL_CALLS: '9',
          MCPORTER_CODE_MODE_MAX_OUTPUT_CHARS: '1000',
          MCPORTER_CODE_MODE_MAX_CONCURRENT: '0',
          MCPORTER_CODE_MODE_MAX_TRANSFER_MB: '1',
        }
      )
    ).toEqual({
      timeoutMs: 120_000,
      memoryBytes: 4096 * 1024 * 1024,
      maxToolCalls: 7,
      maxOutputChars: 1_000,
      maxConcurrentScripts: 4,
    });
  });
});

describe('code-mode isolation from the serving process', () => {
  it('stops a script that fills its memory and then receives a large tool result, without growing the process', async () => {
    const callTool = vi.fn(async () => 'r'.repeat(300_000));
    const { run } = sandboxWith({ s: ['t'] }, callTool, { timeoutMs: 20_000, memoryBytes: 16 * 1024 * 1024 });
    const baseline = process.memoryUsage().rss;
    let peak = baseline;
    const sampler = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().rss);
    }, 20);
    try {
      const started = Date.now();
      const outcomes = await Promise.all(
        Array.from({ length: 4 }, () =>
          run(
            `const pending = tools.s__t({});
             const keep = [];
             try { while (true) keep.push('x'.repeat(1 << 14) + keep.length); } catch {}
             return (await pending).length;`
          )
        )
      );
      for (const outcome of outcomes) {
        expect(outcome.isError).toBe(true);
        expect(outcome.text).toContain('InternalError: out of memory');
      }
      expect(callTool).toHaveBeenCalledTimes(4);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect((peak - baseline) / 1024 / 1024).toBeLessThan(800);
    } finally {
      clearInterval(sampler);
    }
    expect(await run('return 1 + 1;')).toEqual({ isError: false, text: 'Result:\n2' });
  });

  it('delivers deeply nested tool results, and turns host failures into script errors', async () => {
    const { run: deepRun } = sandboxWith({ s: ['t'] }, async () => {
      let value: unknown = 1;
      for (let index = 0; index < 20_000; index += 1) value = [value];
      return { content: [], structuredContent: value };
    });
    const deep = await deepRun(
      `try { await tools.s__t({}); return 'delivered'; } catch (error) { return 'error: ' + error.message; }`
    );
    expect(deep.isError).toBe(false);
    expect(deep.text).toBe('Result:\ndelivered');

    const { run: throwingRun } = sandboxWith({ s: ['t'] }, () => {
      throw new Error('sync host throw');
    });
    const thrown = await throwingRun(`try { await tools.s__t({}); } catch (error) { return error.message; }`);
    expect(thrown).toEqual({ isError: false, text: 'Result:\nsync host throw' });
  });

  it('stops a cancelled script before it starts another tool call, and frees its slot', async () => {
    let finishFirst: (() => void) | undefined;
    const calls: string[] = [];
    const runtime = {
      listTools: vi.fn(async () => [{ name: 't', inputSchema: { type: 'object', properties: {} } }]),
      callTool: vi.fn(async (_server: string, tool: string, options?: { args?: Record<string, unknown> }) => {
        calls.push(String(options?.args?.step));
        if (options?.args?.step === 1) await new Promise<void>((resolve) => (finishFirst = resolve));
        return { content: [{ type: 'text', text: tool }] };
      }),
    };
    const { codeMode } = withRuntime(runtime, ['s'], { maxConcurrentScripts: 1, timeoutMs: 5_000 });
    const controller = new AbortController();
    const pending = codeMode.call(
      'execute',
      { code: 'await tools.s__t({ step: 1 }); await tools.s__t({ step: 2 }); return "finished";' },
      controller.signal
    );
    await vi.waitFor(() => expect(calls).toEqual(['1']));
    controller.abort();
    const cancelled = await pending;
    expect(cancelled?.isError).toBe(true);
    finishFirst?.();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(calls).toEqual(['1']);

    const next = await codeMode.call('execute', { code: 'return await tools.s__t({ step: 3 });' });
    expect(next).toEqual({ content: [{ type: 'text', text: 'Result:\nt' }] });
  });

  it('stops the script when an MCP client cancels execute through the bridge', async () => {
    const calls: unknown[] = [];
    let finishFirst: (() => void) | undefined;
    const runtime = {
      listTools: vi.fn(async (server: string) =>
        server === 'healthy' ? [{ name: 't', inputSchema: { type: 'object', properties: {} } }] : []
      ),
      callTool: vi.fn(async (_server: string, _tool: string, options?: { args?: Record<string, unknown> }) => {
        calls.push(options?.args?.step);
        if (options?.args?.step === 1) await new Promise<void>((resolve) => (finishFirst = resolve));
        return { content: [{ type: 'text', text: 'ok' }] };
      }),
    };
    const { client } = await connectWith(runtime);
    const controller = new AbortController();
    const pending = client.callTool(
      {
        name: 'execute',
        arguments: { code: 'await tools.healthy__t({ step: 1 }); await tools.healthy__t({ step: 2 });' },
      },
      undefined,
      { signal: controller.signal }
    );
    await vi.waitFor(() => expect(calls).toEqual([1]));
    controller.abort();
    await expect(pending).rejects.toThrow();
    finishFirst?.();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(calls).toEqual([1]);
  });

  it('turns away a cancelled call that is still waiting for a slot, without running it', async () => {
    const runtime = runtimeFor({ s: async () => [{ name: 't', inputSchema: { type: 'object', properties: {} } }] });
    const { codeMode } = withRuntime(runtime, ['s'], { maxConcurrentScripts: 1, timeoutMs: 5_000 });
    const busy = codeMode.call('execute', {
      code: 'const end = Date.now() + 600; while (Date.now() < end) {} return 1;',
    });
    const controller = new AbortController();
    const waiting = codeMode.call('execute', { code: 'return await tools.s__t({});' }, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    const turnedAway = await waiting;
    expect(turnedAway?.isError).toBe(true);
    expect(turnedAway?.content[0]).toEqual({ type: 'text', text: expect.stringContaining('cancelled') });
    expect(runtime.callTool).not.toHaveBeenCalled();
    expect((await busy)?.isError).toBeUndefined();
  });

  it('reports a sandbox that fails to start and frees its slot', async () => {
    const runtime = runtimeFor({ s: async () => [{ name: 't', inputSchema: { type: 'object', properties: {} } }] });
    const { codeMode } = withRuntime(runtime, ['s'], { maxConcurrentScripts: 1 });
    const globals = globalThis as { Bun?: unknown };
    const previous = globals.Bun;
    globals.Bun = { isStandaloneExecutable: true };
    let failed: Awaited<ReturnType<typeof codeMode.call>>;
    try {
      failed = await codeMode.call('execute', { code: 'return 1;' });
    } finally {
      globals.Bun = previous;
    }
    expect(failed?.isError).toBe(true);
    expect(failed?.content[0]).toEqual({
      type: 'text',
      text: expect.stringMatching(/^Error:\nThe sandbox could not run the script: /),
    });
    expect(await codeMode.call('execute', { code: 'return 2;' })).toEqual({
      content: [{ type: 'text', text: 'Result:\n2' }],
    });
  });

  it('never runs more workers than its limit when scripts are cancelled while the sandbox loads', async () => {
    const runtime = runtimeFor({ s: async () => [{ name: 't', inputSchema: { type: 'object', properties: {} } }] });
    const { codeMode } = withRuntime(runtime, ['s'], { maxConcurrentScripts: 1, timeoutMs: 5_000 });
    const load = Promise.withResolvers<void>();
    sandboxProbe.loadGate = load.promise;
    sandboxProbe.peak = 0;
    try {
      const cancelled: ReturnType<typeof codeMode.call>[] = [];
      for (let index = 0; index < 2; index += 1) {
        const controller = new AbortController();
        cancelled.push(codeMode.call('execute', { code: 'return "should not run";' }, controller.signal));
        await pause();
        controller.abort();
        await pause();
      }
      const third = codeMode.call('execute', { code: 'return "third";' });
      await pause();
      load.resolve();
      for (const result of await Promise.all(cancelled)) {
        expect(result?.isError).toBe(true);
        expect(result?.content[0]).toEqual({ type: 'text', text: expect.stringContaining('cancelled') });
      }
      expect(await third).toEqual({ content: [{ type: 'text', text: 'Result:\nthird' }] });
      await vi.waitFor(() => expect(sandboxProbe.live).toBe(0));
      expect(sandboxProbe.peak).toBe(1);
    } finally {
      sandboxProbe.loadGate = undefined;
    }
  });

  it('settles a script promptly when its time runs out or it is cancelled while the sandbox loads', async () => {
    const runtime = runtimeFor({ s: async () => [{ name: 't', inputSchema: { type: 'object', properties: {} } }] });
    const { codeMode } = withRuntime(runtime, ['s'], { maxConcurrentScripts: 1, timeoutMs: 150 });
    const load = Promise.withResolvers<void>();
    sandboxProbe.loadGate = load.promise;
    sandboxProbe.peak = 0;
    try {
      const started = Date.now();
      const timedOut = await codeMode.call('execute', { code: 'return 1;' });
      expect(Date.now() - started).toBeLessThan(400);
      expect(timedOut?.isError).toBe(true);
      expect(timedOut?.content[0]).toEqual({
        type: 'text',
        text: 'Error:\nNothing ran: the sandbox did not load within 150 ms.',
      });

      const controller = new AbortController();
      const cancelledAt = Date.now();
      const cancelling = codeMode.call('execute', { code: 'return 1;' }, controller.signal);
      await pause();
      controller.abort();
      const cancelled = await cancelling;
      expect(Date.now() - cancelledAt).toBeLessThan(400);
      expect(cancelled?.content[0]).toEqual({ type: 'text', text: expect.stringContaining('cancelled') });
    } finally {
      sandboxProbe.loadGate = undefined;
      load.resolve();
    }
    expect(await codeMode.call('execute', { code: 'return 2;' })).toEqual({
      content: [{ type: 'text', text: 'Result:\n2' }],
    });
    await vi.waitFor(() => expect(sandboxProbe.live).toBe(0));
    expect(sandboxProbe.peak).toBe(1);
  });

  it('frees the slot of a worker that fails to start', async () => {
    const runtime = runtimeFor({ s: async () => [{ name: 't', inputSchema: { type: 'object', properties: {} } }] });
    const { codeMode } = withRuntime(runtime, ['s'], { maxConcurrentScripts: 1 });
    sandboxProbe.breakWorker = true;
    let failed: Awaited<ReturnType<typeof codeMode.call>>;
    try {
      failed = await codeMode.call('execute', { code: 'return 1;' });
    } finally {
      sandboxProbe.breakWorker = false;
    }
    expect(failed?.isError).toBe(true);
    expect(failed?.content[0]).toEqual({ type: 'text', text: expect.stringContaining('Failed to start worker') });
    expect(await codeMode.call('execute', { code: 'return 2;' })).toEqual({
      content: [{ type: 'text', text: 'Result:\n2' }],
    });
  });

  it('keeps the event loop free while a script spins', async () => {
    const { run } = sandboxWith({}, undefined, { timeoutMs: 800 });
    let ticks = 0;
    const interval = setInterval(() => {
      ticks += 1;
    }, 50);
    try {
      const outcome = await run('while (true) {}');
      expect(outcome).toEqual({ isError: true, text: expect.stringMatching(/^Error:\nExecution timed out after/) });
      expect(ticks).toBeGreaterThan(8);
    } finally {
      clearInterval(interval);
    }
  });

  it('runs at most the allowed number of scripts at once and turns away ones that cannot start in time', async () => {
    const runtime = {
      listTools: vi.fn(async () => [{ name: 't', inputSchema: { type: 'object', properties: {} } }]),
      callTool: vi.fn(
        () =>
          new Promise<unknown>((resolve) =>
            setTimeout(() => resolve({ content: [{ type: 'text', text: 'slow' }] }), 900)
          )
      ),
    };
    // Code-mode tools built for the same runtime share one slot pool, as the HTTP bridge's
    // per-request instances do; the first one sets its size.
    const patient = withRuntime(runtime, ['s'], { timeoutMs: 3_000, maxConcurrentScripts: 1 });
    const hasty = withRuntime(runtime, ['s'], { timeoutMs: 300 });
    const first = patient.run(`return await tools.s__t({});`);
    await vi.waitFor(() => expect(runtime.callTool).toHaveBeenCalledTimes(1));
    const second = hasty.run('return 2;');
    const third = patient.run('return 3;');
    expect(await second).toEqual({
      isError: true,
      text: expect.stringMatching(/^Error:\nNothing ran: no slot was free within \d+ ms/),
    });
    expect(await first).toEqual({ isError: false, text: 'Result:\nslow' });
    expect(await third).toEqual({ isError: false, text: 'Result:\n3' });
    const started = Date.now();
    expect(await hasty.run('return 4;')).toEqual({ isError: false, text: 'Result:\n4' });
    expect(Date.now() - started).toBeLessThan(300);
  });

  it('keeps thrown values, early-closed wrappers and deep results within the output limit', async () => {
    const { run } = sandboxWith({}, undefined, { timeoutMs: 15_000, memoryBytes: 64 * 1024 * 1024 });
    const thrown = await run(`throw 'x'.repeat(2_000_000);`);
    expect(thrown.isError).toBe(true);
    expect(thrown.text.length).toBeLessThanOrEqual(24_000);
    expect(thrown.text).toContain('characters cut');

    const escaped = await run(`1}); throw new Error('outside'); (async () => {`);
    expect(escaped.isError).toBe(true);
    expect(escaped.text).toContain('Error: outside');

    const started = Date.now();
    const deep = await run(
      `let v = 1; for (let i = 0; i < 300; i++) v = [v]; const all = []; for (let i = 0; i < 2000; i++) all.push(v); return all;`
    );
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(deep.isError).toBe(false);
    expect(deep.text.length).toBeLessThanOrEqual(24_000);
    expect(deep.text).toContain('characters cut');
  });
});

describe('code-mode catalog across requests', () => {
  it('lists each server once across HTTP requests, even when one stalls', async () => {
    const runtime = runtimeFor({
      stalled: () => new Promise<ServerToolInfo[]>(() => {}),
      healthy: async () => [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }],
    });
    const httpServer = await serveHttp({
      runtime,
      definitions: [keepAlive('stalled'), keepAlive('healthy')],
      servers: ['stalled', 'healthy'],
      codeMode: true,
      codeModeLimits: { timeoutMs: 12_000 },
      port: 0,
    });
    const address = httpServer.address();
    if (!address || typeof address !== 'object') throw new Error('Expected a listening HTTP server.');
    const client = new Client({ name: 'code-mode-http-cache', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)));
    try {
      const durations: number[] = [];
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const started = Date.now();
        const result = (await client.callTool({
          name: 'execute',
          arguments: { code: 'return await tools.healthy__ping();' },
        })) as { content: { text: string }[] };
        durations.push(Date.now() - started);
        expect(result.content[0]?.text).toContain('pong');
      }
      expect(runtime.listTools.mock.calls.filter(([server]) => server === 'healthy')).toHaveLength(1);
      expect(runtime.listTools.mock.calls.filter(([server]) => server === 'stalled')).toHaveLength(1);
      expect(durations[0]).toBeGreaterThanOrEqual(3_000);
      expect(durations[1]).toBeLessThan(2_000);
      expect(durations[2]).toBeLessThan(2_000);
    } finally {
      await client.close().catch(() => {});
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it('keeps serving the last listing when a refresh fails', async () => {
    let fail = false;
    const runtime = runtimeFor({
      healthy: async () => {
        if (fail) throw new Error('flaky');
        return [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }];
      },
    });
    const { client, bridge } = await connectWith(runtime);
    const now = vi.spyOn(Date, 'now');
    try {
      const first = await client.callTool({ name: 'search_tools', arguments: { query: 'ping' } });
      expect(JSON.stringify(first)).toContain('tools.healthy__ping(');
      fail = true;
      const later = Date.now() + 61_000;
      now.mockImplementation(() => later);
      const second = await client.callTool({ name: 'search_tools', arguments: { query: 'ping' } });
      expect(JSON.stringify(second)).toContain('tools.healthy__ping(');
      expect(runtime.listTools.mock.calls.filter(([server]) => server === 'healthy')).toHaveLength(2);
    } finally {
      now.mockRestore();
      await client.close().catch(() => {});
      await bridge.close().catch(() => {});
    }
  });

  it('honours limit on an empty query and keeps search output within the output limit', async () => {
    const many = Array.from({ length: 500 }, (_, index) => ({
      name: `tool_${index}`,
      description: 'Does a thing with a fairly long description that takes some room in the listing.',
      inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
    }));
    const runtime = runtimeFor({ healthy: async () => many });
    const { client, bridge } = await connectWith(runtime);
    try {
      const limited = (await client.callTool({ name: 'search_tools', arguments: { query: '', limit: 3 } })) as {
        content: { text: string }[];
      };
      expect(limited.content[0]?.text.match(/^tools\./gm)).toHaveLength(3);
      const all = (await client.callTool({ name: 'search_tools', arguments: { query: '' } })) as {
        content: { text: string }[];
      };
      expect(all.content[0]?.text.length).toBeLessThanOrEqual(24_000);
      expect(all.content[0]?.text).toContain('characters cut');

      const started = Date.now();
      const huge = (await client.callTool({
        name: 'search_tools',
        arguments: { query: 'tool thing '.repeat(150_000) },
      })) as { content: { text: string }[] };
      expect(Date.now() - started).toBeLessThan(1_500);
      expect(huge.content[0]?.text).toContain('tools.healthy__tool_');

      const describeStarted = Date.now();
      await client.callTool({ name: 'describe_tool', arguments: { server: 'healthy', tool: 'x'.repeat(1_600_000) } });
      expect(Date.now() - describeStarted).toBeLessThan(1_500);
    } finally {
      await client.close().catch(() => {});
      await bridge.close().catch(() => {});
    }
  });
});

describe('code-mode work on the serving thread', () => {
  it('uses the stale listing without waiting again while a refresh stalls', async () => {
    let stall = false;
    const runtime = runtimeFor({
      healthy: () =>
        stall
          ? new Promise<ServerToolInfo[]>(() => {})
          : Promise.resolve([{ name: 'ping', inputSchema: { type: 'object', properties: {} } }]),
    });
    const { client, bridge } = await connectWith(runtime, 2_000);
    const now = vi.spyOn(Date, 'now');
    try {
      await client.callTool({ name: 'search_tools', arguments: { query: 'ping' } });
      stall = true;
      const expired = Date.now() + 61_000;
      now.mockImplementation(() => expired);
      const durations: number[] = [];
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const started = performance.now();
        const result = await client.callTool({ name: 'search_tools', arguments: { query: 'ping' } });
        durations.push(performance.now() - started);
        expect(JSON.stringify(result)).toContain('tools.healthy__ping(');
      }
      expect(durations[0]).toBeGreaterThanOrEqual(400);
      expect(durations[1]).toBeLessThan(300);
      expect(durations[2]).toBeLessThan(300);
      expect(runtime.listTools.mock.calls.filter(([server]) => server === 'healthy')).toHaveLength(2);
    } finally {
      now.mockRestore();
      await client.close().catch(() => {});
      await bridge.close().catch(() => {});
    }
  });

  it('refuses a large structured tool result after bounded work on the serving thread', async () => {
    const rows = Array.from({ length: 1_000_000 }, (_, id) => ({ id, name: 'x' }));
    let sampling = false;
    let last = 0;
    let worstGap = 0;
    const runtime = {
      listTools: vi.fn(async () => [{ name: 'dump', inputSchema: { type: 'object', properties: {} } }]),
      callTool: vi.fn(async () => {
        sampling = true;
        last = performance.now();
        return { content: [], structuredContent: { rows } };
      }),
    };
    const bridge = createBridgeServer({
      runtime,
      definitions: [keepAlive('healthy')],
      servers: ['healthy'],
      codeMode: true,
      codeModeLimits: { timeoutMs: 10_000 },
    });
    const client = new Client({ name: 'code-mode-structured', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([bridge.connect(serverTransport), client.connect(clientTransport)]);
    const interval = setInterval(() => {
      const now = performance.now();
      if (sampling) worstGap = Math.max(worstGap, now - last);
      last = now;
    }, 10);
    try {
      const result = (await client.callTool({
        name: 'execute',
        arguments: {
          code: `try { await tools.healthy__dump(); return 'got it'; } catch (error) { return error.message; }`,
        },
      })) as { content: { text: string }[] };
      sampling = false;
      expect(result.content[0]?.text).toContain('returned a result larger than the');
      expect(worstGap).toBeLessThan(100);
    } finally {
      clearInterval(interval);
      await client.close().catch(() => {});
      await bridge.close().catch(() => {});
    }
  });

  it('refuses a tool result too large for the sandbox without parsing it on the serving thread', async () => {
    const big = JSON.stringify({
      rows: Array.from({ length: 600_000 }, (_, index) => ({ id: index, name: `row ${index}` })),
    });
    const runtime = {
      listTools: vi.fn(async () => [{ name: 'dump', inputSchema: { type: 'object', properties: {} } }]),
      callTool: vi.fn(async () => ({ content: [{ type: 'text', text: big }] })),
    };
    const bridge = createBridgeServer({
      runtime,
      definitions: [keepAlive('healthy')],
      servers: ['healthy'],
      codeMode: true,
      codeModeLimits: { timeoutMs: 10_000, memoryBytes: 32 * 1024 * 1024 },
    });
    const client = new Client({ name: 'code-mode-big', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([bridge.connect(serverTransport), client.connect(clientTransport)]);
    let last = performance.now();
    let worstGap = 0;
    const interval = setInterval(() => {
      const now = performance.now();
      worstGap = Math.max(worstGap, now - last);
      last = now;
    }, 10);
    try {
      expect(big.length).toBeGreaterThan(16 * 1024 * 1024);
      const result = (await client.callTool({
        name: 'execute',
        arguments: {
          code: `try { await tools.healthy__dump(); return 'got it'; } catch (error) { return error.message; }`,
        },
      })) as { content: { text: string }[] };
      expect(result.content[0]?.text).toContain('returned a result larger than the');
      expect(worstGap).toBeLessThan(100);
    } finally {
      clearInterval(interval);
      await client.close().catch(() => {});
      await bridge.close().catch(() => {});
    }
  });
});
