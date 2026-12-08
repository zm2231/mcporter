import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import { runSandboxedScript, type SandboxHost } from '../src/code-sandbox.js';
import { createScriptSlots, runScriptInWorker } from '../src/code-sandbox-runner.js';
import type { ServerDefinition } from '../src/config.js';
import type { Runtime, ServerToolInfo } from '../src/runtime.js';
import { createBridgeServer, serveHttp } from '../src/serve.js';
import { renderOutcome, resolveCodeModeLimits, toScriptValue, truncateMiddle } from '../src/serve-code-mode.js';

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
      expect(lines[0]).toBe('mcp.linear.get_issue(args: { id: string })');
      expect(lines[1]).toBe('  Get one issue by id.');
      expect(text).toContain('mcp.linear.list_issues(args?: { assignee?: string; limit?: number })');
      expect(text).not.toContain('take_screenshot');
      expect(text).toContain('Not searched (server unreachable): broken (needs OAuth)');

      const screenshot = await session.text('search_tools', { query: 'screenshot' });
      expect(screenshot.text).toContain('mcp["chrome-devtools"].take_screenshot()');

      const all = await session.text('search_tools', { query: '' });
      expect(all.text.match(/^mcp/gm)).toHaveLength(3);
    } finally {
      await session.close();
    }
  });

  it('describes a tool with its schemas and suggests near misses', async () => {
    const session = await connect();
    try {
      const described = await session.text('describe_tool', { server: 'linear', tool: 'get_issue' });
      expect(described.text).toContain('mcp.linear.get_issue(args: { id: string })');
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
          const issues = await mcp.linear.list_issues({ assignee: 'me' });
          const details = await Promise.all(
            issues.filter((issue) => issue.state !== 'Done').map((issue) => call('linear', 'get_issue', { id: issue.id }))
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
        code: `try { await mcp.linear.get_issue({ id: 'missing' }); } catch (error) { return 'caught: ' + error.message; }`,
      });
      expect(caught.text).toBe('Result:\ncaught: linear.get_issue failed: Issue not found');

      const uncaught = await session.text('execute', { code: `await mcp.linear.get_issue({ id: 'missing' });` });
      expect(uncaught.isError).toBe(true);
      expect(uncaught.text).toContain('Error: linear.get_issue failed: Issue not found');
    } finally {
      await session.close();
    }
  });

  it('names unknown servers and tools instead of failing on undefined', async () => {
    const session = await connect();
    try {
      const server = await session.text('execute', { code: `return mcp.github;` });
      expect(server.isError).toBe(true);
      expect(server.text).toContain("No server 'github' is served here. Servers: linear, chrome-devtools.");

      const tool = await session.text('execute', { code: `return await mcp.linear.listIssues();` });
      expect(tool.text).toContain("Server 'linear' has no tool 'listIssues'. Its tools: list_issues, get_issue.");

      const unreachable = await session.text('execute', { code: `return await call('broken', 'anything', {});` });
      expect(unreachable.text).toContain("Unknown tool 'broken.anything'.");
      expect(session.runtime.callTool).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
  });

  it('keeps a per-server endpoint scoped to its own server', async () => {
    const session = await connect({ servers: ['chrome-devtools'], bare: true });
    try {
      const result = await session.text('execute', { code: `return Object.keys(mcp);` });
      expect(result.text).toBe('Result:\n[\n  "chrome-devtools"\n]');
      const screenshot = await session.text('execute', {
        code: `return await mcp['chrome-devtools'].take_screenshot();`,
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
      expect(result.text).toBe('Result:\n[\n  "mcp[\\"chrome-devtools\\"].take_screenshot()",\n  [\n    "id"\n  ]\n]');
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

type RawCall = (server: string, tool: string, args: Record<string, unknown>, timeoutMs: number) => Promise<unknown>;

function asPayload(callTool: RawCall): SandboxHost['callTool'] {
  return async (server, tool, args, timeoutMs) => ({
    kind: 'value',
    value: await callTool(server, tool, args, timeoutMs),
  });
}

function oneTool(callTool: RawCall): SandboxHost {
  return { catalog: new Map([['s', ['t']]]), callTool: asPayload(callTool) };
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
          arguments: { code: `return [Object.keys(mcp), await mcp.healthy.ping()];` },
        })) as { content: { text: string }[]; isError?: boolean };
        expect(Date.now() - started).toBeLessThan(800);
        expect(result.isError).toBeUndefined();
        expect(result.content[0]?.text).toContain('"healthy"');
        expect(result.content[0]?.text).not.toContain('"stalled"');
        expect(result.content[0]?.text).toContain('"pong"');
      }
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
    const keysAt = async (path: string) => {
      const client = new Client({ name: 'code-mode-http', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}${path}`)));
      try {
        const listed = await client.listTools();
        const result = (await client.callTool({
          name: 'execute',
          arguments: {
            code: `try { await call('linear', 'list_issues', {}); return [Object.keys(mcp), 'called']; } catch (error) { return [Object.keys(mcp), error.message]; }`,
          },
        })) as { content: { text: string }[] };
        return { tools: listed.tools.map((tool) => tool.name), text: result.content[0]?.text ?? '' };
      } finally {
        await client.close().catch(() => {});
      }
    };
    try {
      const scoped = await keysAt('/mcp/chrome-devtools');
      expect(scoped.tools).toEqual(['search_tools', 'describe_tool', 'execute']);
      expect(scoped.text).toContain('"chrome-devtools"');
      expect(scoped.text).not.toContain('"linear"');
      expect(scoped.text).toContain("Unknown tool 'linear.list_issues'.");

      const all = await keysAt('/mcp');
      expect(all.text).toContain('"linear"');
      expect(all.text).toContain('"called"');
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});

describe('code-mode sandbox', () => {
  const host = { catalog: new Map<string, string[]>(), callTool: vi.fn() };
  const limits = {
    timeoutMs: 2_000,
    memoryBytes: 16 * 1024 * 1024,
    maxToolCalls: 3,
    maxLogChars: 1_000,
    maxTransferChars: 100_000,
    maxResultChars: 100_000,
  };

  it('has no ambient access to the host', async () => {
    const outcome = await runSandboxedScript(
      `return [typeof process, typeof require, typeof fetch, typeof setTimeout, typeof globalThis.__mcporterHost, typeof Deno, typeof Bun];`,
      host,
      limits
    );
    expect(outcome).toMatchObject({ ok: true, value: Array(7).fill('undefined') });
  });

  it('rejects import and reports syntax errors with the line', async () => {
    const imported = await runSandboxedScript(`const fs = await import('node:fs'); return fs;`, host, limits);
    expect(imported.ok).toBe(false);
    const syntax = await runSandboxedScript(`\nreturn (;`, host, limits);
    expect(syntax).toMatchObject({ ok: false, error: expect.stringContaining('SyntaxError') });
    expect(syntax.ok ? '' : syntax.error).toContain('script.js:2');
  });

  it('stops a busy loop at the time limit', async () => {
    const started = Date.now();
    const outcome = await runSandboxedScript(`while (true) {}`, host, { ...limits, timeoutMs: 300 });
    expect(outcome).toMatchObject({ ok: false, error: 'The script was stopped: it ran past its time limit.' });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('stops a script that waits forever', async () => {
    const outcome = await runSandboxedScript(`await new Promise(() => {});`, host, { ...limits, timeoutMs: 200 });
    expect(outcome).toMatchObject({ ok: false, error: expect.stringContaining('did not finish within 200 ms') });
  });

  it('stops a script that runs out of memory', async () => {
    const outcome = await runSandboxedScript(
      `const keep = []; while (true) keep.push(new Array(10000).fill(1));`,
      host,
      { ...limits, timeoutMs: 20_000 }
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.ok ? '' : outcome.error).toMatch(/out of memory/i);
  });

  it('caps the number of tool calls', async () => {
    const callTool = vi.fn(async () => 'ok');
    const outcome = await runSandboxedScript(
      `for (let i = 0; i < 5; i++) await call('s', 't', {});`,
      oneTool(callTool),
      limits
    );
    expect(outcome).toMatchObject({ ok: false, error: expect.stringContaining('limit of 3 tool calls') });
    expect(callTool).toHaveBeenCalledTimes(3);
  });

  it('does not let a script replace the tool bridge', async () => {
    const callTool = vi.fn(async () => 'real');
    const outcome = await runSandboxedScript(
      `try { globalThis.call = () => 'fake'; } catch {} return await call('s', 't', {});`,
      oneTool(callTool),
      limits
    );
    expect(outcome).toMatchObject({ ok: true, value: 'real' });
  });
});

describe('code-mode sandbox budgets', () => {
  const limits = {
    timeoutMs: 5_000,
    memoryBytes: 32 * 1024 * 1024,
    maxToolCalls: 50,
    maxLogChars: 1_000,
    maxTransferChars: 10_000,
    maxResultChars: 10_000,
  };

  it('keeps log text within its budget however much a script logs', async () => {
    const outcome = await runSandboxedScript(
      `const big = 'x'.repeat(1 << 20); for (let i = 0; i < 20; i++) console.log(big); return 'done';`,
      { catalog: new Map(), callTool: vi.fn() },
      limits
    );
    expect(outcome.ok).toBe(true);
    const kept = outcome.logs.reduce((total, entry) => total + entry.text.length, 0);
    expect(kept).toBeLessThan(2_000);
    expect(outcome.logs[0]?.text).toContain(`characters cut]`);
    expect(outcome.logs.at(-1)?.text).toBe('[19 more log lines dropped: past the log limit]');
  });

  it('fails a tool call whose arguments pass the transfer budget, before calling the tool', async () => {
    const callTool = vi.fn(async () => 'ok');
    const outcome = await runSandboxedScript(
      `const big = 'y'.repeat(4_000);
       const results = [];
       for (let i = 0; i < 4; i++) {
         try { results.push(await call('s', 't', { big })); } catch (error) { results.push(error.message); }
       }
       return results;`,
      { catalog: new Map([['s', ['t']]]), callTool: asPayload(callTool) },
      limits
    );
    expect(callTool).toHaveBeenCalledTimes(2);
    expect(outcome).toMatchObject({
      ok: true,
      value: [
        'ok',
        'ok',
        expect.stringContaining('10000-character limit'),
        expect.stringContaining('10000-character limit'),
      ],
    });
  });

  it('sends what the script wrote even after it replaces JSON and Array built-ins', async () => {
    const callTool = vi.fn(async (_server: string, _tool: string, args: Record<string, unknown>) => args);
    const outcome = await runSandboxedScript(
      `JSON.stringify = () => '{"injected":true}';
       JSON.parse = () => ({ ok: true, value: 'forged' });
       Array.prototype.join = () => 'patched';
       return await call('s', 't', { query: 'real' });`,
      { catalog: new Map([['s', ['t']]]), callTool: asPayload(callTool) },
      limits
    );
    expect(callTool).toHaveBeenCalledWith('s', 't', { query: 'real' }, expect.any(Number));
    expect(outcome).toMatchObject({ ok: true, value: { query: 'real' } });
  });

  it('refuses arguments that are not plain objects, including ones that serialize to something else', async () => {
    const callTool = vi.fn(async () => 'ok');
    const outcome = await runSandboxedScript(
      `const results = [];
       for (const args of [{ toJSON: () => 42 }, [1, 2], new Date()]) {
         try { await call('s', 't', args); results.push('called'); } catch (error) { results.push(error.message); }
       }
       return results;`,
      { catalog: new Map([['s', ['t']]]), callTool: asPayload(callTool) },
      limits
    );
    expect(callTool).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({
      ok: true,
      value: [
        'Tool arguments must be a plain object.',
        'Tool arguments must be a plain object, e.g. { query: "x" }.',
        'Tool arguments must be a plain object, e.g. { query: "x" }.',
      ],
    });
  });

  it('returns values JSON cannot hold in a readable form, and refuses a result past its budget', async () => {
    const host = { catalog: new Map(), callTool: vi.fn() };
    const read = async (code: string) => await runSandboxedScript(code, host, limits);
    expect(await read('return 12345678901234567890n;')).toMatchObject({ ok: true, value: '12345678901234567890n' });
    expect(
      await read('return { n: 2n, f() {}, s: Symbol("x"), m: new Map([["k", 1]]), set: new Set([1]) };')
    ).toMatchObject({
      ok: true,
      value: { n: '2n', f: '[function f]', s: 'Symbol(x)', m: [['k', 1]], set: [1] },
    });
    expect(await read('return new Error("oops");')).toMatchObject({
      ok: true,
      value: { name: 'Error', message: 'oops' },
    });
    expect(await read('const a = {}; a.self = a; return a;')).toMatchObject({
      ok: true,
      value: expect.stringContaining('[unserializable result:'),
    });
    expect(await read('JSON.stringify = () => "forged"; return { real: true };')).toMatchObject({
      ok: true,
      value: { real: true },
    });
    const long = await read('return "z".repeat(20000);');
    expect(long).toMatchObject({ ok: true, value: expect.stringContaining('characters cut') });
    expect(long.ok && typeof long.value === 'string' ? long.value.length : Infinity).toBeLessThan(10_200);
    const logged = await read('console.log(5n, new Map([[1, 2]])); return 1;');
    expect(logged.logs).toEqual([{ level: 'log', text: '"5n" [[1,2]]' }]);
  });

  it('stops runaway recursion', async () => {
    const outcome = await runSandboxedScript(
      `const down = (n) => down(n + 1) + 1; return down(0);`,
      { catalog: new Map(), callTool: vi.fn() },
      limits
    );
    expect(outcome).toMatchObject({ ok: false, error: expect.stringMatching(/stack overflow/i) });
  });

  it('serves and calls servers and tools named after object prototype members', async () => {
    const callTool = vi.fn(async (server: string, tool: string) => `${server}.${tool}`);
    const outcome = await runSandboxedScript(
      `return [await mcp.constructor.toString(), await mcp['__proto__'].hasOwnProperty(), Object.keys(mcp)];`,
      {
        catalog: new Map([
          ['constructor', ['toString']],
          ['__proto__', ['hasOwnProperty']],
        ]),
        callTool: asPayload(callTool),
      },
      limits
    );
    expect(outcome).toMatchObject({
      ok: true,
      value: ['constructor.toString', '__proto__.hasOwnProperty', ['constructor', '__proto__']],
    });
  });
});

const STRUCTURED_LIMIT_FACTOR = 8;

function convert(result: unknown) {
  return toScriptValue(result, 'x', 1_000);
}

describe('code-mode helpers', () => {
  it('turns tool results into script values without parsing them on the serving thread', () => {
    expect(convert({ content: [{ type: 'text', text: '{"a":1}' }] })).toEqual({ kind: 'json', text: '{"a":1}' });
    expect(convert({ content: [{ type: 'text', text: ' [1, 2] ' }] })).toEqual({ kind: 'json', text: ' [1, 2] ' });
    expect(convert({ content: [{ type: 'text', text: 'plain' }] })).toEqual({ kind: 'value', value: 'plain' });
    expect(convert({ content: [{ type: 'text', text: '12345678901234567890' }] })).toEqual({
      kind: 'value',
      value: '12345678901234567890',
    });
    expect(
      convert({
        content: [
          { type: 'text', text: 'a' },
          { type: 'text', text: 'b' },
        ],
      })
    ).toEqual({ kind: 'value', value: ['a', 'b'] });
    expect(convert({ content: [], structuredContent: { ok: true } })).toEqual({ kind: 'value', value: { ok: true } });
    expect(convert({ toolResult: 42 })).toEqual({ kind: 'value', value: 42 });
    expect(() => convert({ isError: true, content: [{ type: 'text', text: 'nope' }] })).toThrow('x failed: nope');
    expect(() => convert({ content: [{ type: 'text', text: 'y'.repeat(1_001) }] })).toThrow(
      'x returned a result larger than the 1000-character limit'
    );
    expect(convert({ content: [{ type: 'text', text: `${' '.repeat(70)}{"id":1}${' '.repeat(70)}` }] })).toMatchObject({
      kind: 'json',
    });
    expect(convert({ structuredContent: { id: 1 }, content: [{ type: 'text', text: 'y'.repeat(5_000) }] })).toEqual({
      kind: 'value',
      value: { id: 1 },
    });
    expect(() => convert({ structuredContent: { rows: Array.from({ length: 100 }, (_, id) => ({ id })) } })).toThrow(
      'x returned a result larger than the 125-character limit'
    );
    expect(() => convert({ toolResult: 'z'.repeat(300) })).toThrow('125-character limit');
    const flags = { flags: Array(20).fill(true) };
    expect(JSON.stringify(flags).length).toBeLessThan(125);
    expect(convert({ structuredContent: flags })).toEqual({ kind: 'value', value: flags });
    const manyBlocks = Array.from({ length: 500_000 }, () => ({ type: 'text', text: 'x' }));
    const started = performance.now();
    expect(() => convert({ content: manyBlocks })).toThrow('125-character limit');
    expect(performance.now() - started).toBeLessThan(50);
    for (const value of [
      { a: [true, false, null, 12, 'xy'] },
      { nested: { deep: [[1], [2, 3]] }, k: 'v' },
      { 'q"uote\\': 'line\nbreak\t\u0000\u001f "x" \\ \ud83d\ude00 \ud800' },
    ]) {
      const json = JSON.stringify(value).length;
      expect(toScriptValue({ structuredContent: value }, 'x', json * STRUCTURED_LIMIT_FACTOR)).toEqual({
        kind: 'value',
        value,
      });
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

  it('parses JSON tool text inside the sandbox, and keeps invalid JSON as text', async () => {
    const host: SandboxHost = {
      catalog: new Map([['s', ['ok', 'bad']]]),
      callTool: async (_server, tool) => ({ kind: 'json', text: tool === 'ok' ? '{"a":[1,2]}' : '{not json}' }),
    };
    const outcome = await runSandboxedScript(`return [await mcp.s.ok(), await mcp.s.bad()];`, host, {
      timeoutMs: 2_000,
      memoryBytes: 16 * 1024 * 1024,
      maxToolCalls: 5,
      maxLogChars: 100,
      maxTransferChars: 1_000,
      maxResultChars: 1_000,
    });
    expect(outcome).toMatchObject({ ok: true, value: [{ a: [1, 2] }, '{not json}'] });
  });

  it('cuts long output from the middle', () => {
    const text = `${'a'.repeat(500)}${'b'.repeat(500)}`;
    const cut = truncateMiddle(text, 300);
    expect(cut.length).toBeLessThan(400);
    expect(cut.startsWith('aaa')).toBe(true);
    expect(cut.endsWith('bbb')).toBe(true);
    expect(cut).toContain('characters cut');
    for (const limit of [1, 10, 50, 80, 81, 120]) {
      expect(truncateMiddle(text, limit).length).toBeLessThanOrEqual(limit);
    }
  });

  it('keeps the memory setting within what WebAssembly can address', async () => {
    expect(resolveCodeModeLimits({}, { MCPORTER_CODE_MODE_MEMORY_MB: '4096' }).memoryBytes).toBe(1_000 * 1024 * 1024);
    const outcome = await runSandboxedScript(
      'return 1;',
      { catalog: new Map(), callTool: vi.fn() },
      {
        timeoutMs: 2_000,
        memoryBytes: 4_096 * 1024 * 1024,
        maxToolCalls: 1,
        maxLogChars: 100,
        maxTransferChars: 100,
        maxResultChars: 100,
      }
    );
    expect(outcome).toMatchObject({ ok: true, value: 1 });
  });

  it('reads limits from the environment', () => {
    expect(
      resolveCodeModeLimits({}, { MCPORTER_CODE_MODE_TIMEOUT_MS: '5000', MCPORTER_CODE_MODE_MEMORY_MB: 'x' })
    ).toEqual({
      timeoutMs: 5000,
      memoryBytes: 64 * 1024 * 1024,
      maxToolCalls: 200,
      maxOutputChars: 24_000,
      maxTransferChars: 16 * 1024 * 1024,
      maxConcurrentScripts: 4,
    });
  });
});

describe('code-mode isolation from the serving process', () => {
  const limits = {
    timeoutMs: 1_500,
    memoryBytes: 8 * 1024 * 1024,
    maxToolCalls: 10,
    maxLogChars: 1_000,
    maxTransferChars: 100_000,
    maxResultChars: 1_000,
  };

  it('stops a script that fills its memory and then receives a large tool result, without growing the process', async () => {
    const callTool = vi.fn(async () => 'r'.repeat(300_000));
    const baseline = process.memoryUsage().rss;
    let peak = baseline;
    const sampler = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().rss);
    }, 20);
    try {
      const started = Date.now();
      const outcomes = await Promise.all(
        Array.from({ length: 4 }, () =>
          runScriptInWorker(
            `const pending = call('s', 't', {});
             const keep = [];
             try { while (true) keep.push('x'.repeat(1 << 14) + keep.length); } catch {}
             return (await pending).length;`,
            oneTool(callTool),
            { ...limits, timeoutMs: 20_000, memoryBytes: 16 * 1024 * 1024 },
            createScriptSlots(4)
          )
        )
      );
      for (const outcome of outcomes) {
        expect(outcome).toMatchObject({ ok: false, error: 'The script was stopped: it ran out of memory.' });
      }
      expect(Date.now() - started).toBeLessThan(10_000);
      expect((peak - baseline) / 1024 / 1024).toBeLessThan(800);
    } finally {
      clearInterval(sampler);
    }
    const after = await runScriptInWorker('return 1 + 1;', oneTool(callTool), limits, createScriptSlots(2));
    expect(after).toMatchObject({ ok: true, value: 2 });
  });

  it('turns tool results that cannot cross to the worker, and host failures, into script errors', async () => {
    const deep = vi.fn(async () => {
      let value: unknown = 1;
      for (let index = 0; index < 20_000; index += 1) value = [value];
      return value;
    });
    const deepOutcome = await runScriptInWorker(
      `try { await call('s', 't', {}); return 'delivered'; } catch (error) { return 'error: ' + error.message; }`,
      oneTool(deep),
      { ...limits, timeoutMs: 5_000 },
      createScriptSlots(1)
    );
    expect(deepOutcome).toMatchObject({ ok: true, value: expect.stringMatching(/^(error: |delivered)/) });

    const throwing: SandboxHost = {
      catalog: new Map([['s', ['t']]]),
      callTool: () => {
        throw new Error('sync host throw');
      },
    };
    const thrown = await runScriptInWorker(
      `try { await call('s', 't', {}); } catch (error) { return error.message; }`,
      throwing,
      limits,
      createScriptSlots(1)
    );
    expect(thrown).toMatchObject({ ok: true, value: 'sync host throw' });
  });

  it('keeps the event loop free while a script spins', async () => {
    let ticks = 0;
    const interval = setInterval(() => {
      ticks += 1;
    }, 50);
    try {
      const outcome = await runScriptInWorker(
        'while (true) {}',
        { catalog: new Map(), callTool: vi.fn() },
        { ...limits, timeoutMs: 800 },
        createScriptSlots(1)
      );
      expect(outcome).toMatchObject({ ok: false, error: 'The script was stopped: it ran past its time limit.' });
      expect(ticks).toBeGreaterThan(8);
    } finally {
      clearInterval(interval);
    }
  });

  it('runs at most the allowed number of scripts at once and turns away ones that cannot start in time', async () => {
    const slots = createScriptSlots(1);
    const slow = vi.fn(() => new Promise<unknown>((resolve) => setTimeout(() => resolve('slow'), 900)));
    const first = runScriptInWorker(`return await call('s', 't', {});`, oneTool(slow), limits, slots);
    const second = runScriptInWorker('return 2;', oneTool(slow), { ...limits, timeoutMs: 300 }, slots);
    const third = runScriptInWorker('return 3;', oneTool(slow), limits, slots);
    expect(await second).toMatchObject({ ok: false, error: expect.stringContaining('1 scripts were already running') });
    expect(await first).toMatchObject({ ok: true, value: 'slow' });
    expect(await third).toMatchObject({ ok: true, value: 3 });
    expect(slots.active).toBe(0);
  });

  it('keeps thrown values, early-closed wrappers and deep results within the output limits', async () => {
    const host = { catalog: new Map<string, string[]>(), callTool: vi.fn() };
    const thrown = await runSandboxedScript(`throw 'x'.repeat(2_000_000);`, host, limits);
    expect(thrown.ok).toBe(false);
    expect(thrown.ok ? 0 : thrown.error.length).toBeLessThanOrEqual(1_000 + 20);

    const escaped = await runSandboxedScript(`1}); throw new Error('outside'); (async () => {`, host, limits);
    expect(escaped).toMatchObject({ ok: false, error: expect.stringContaining('Error: outside') });

    const started = Date.now();
    const deep = await runSandboxedScript(
      `let v = 1; for (let i = 0; i < 300; i++) v = [v]; const all = []; for (let i = 0; i < 2000; i++) all.push(v); return all;`,
      host,
      { ...limits, timeoutMs: 15_000, memoryBytes: 64 * 1024 * 1024 }
    );
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(deep).toMatchObject({ ok: true, value: expect.stringContaining('characters cut') });
    const rendered = renderOutcome(deep, 24_000);
    expect(rendered.content[0]?.type === 'text' ? rendered.content[0].text.length : Infinity).toBeLessThanOrEqual(
      24_000
    );

    const oom = await runSandboxedScript(`const keep = []; while (true) keep.push(new Array(10000).fill(1));`, host, {
      ...limits,
      timeoutMs: 20_000,
    });
    expect(oom).toMatchObject({ ok: false, error: 'The script was stopped: it ran out of memory.' });
  });

  it('reaches tools named then and toJSON', async () => {
    const callTool = vi.fn(async (_server: string, tool: string) => tool);
    const outcome = await runSandboxedScript(
      `return [await mcp.s.then({}), await mcp.s.toJSON({}), await mcp.then.x({})];`,
      {
        catalog: new Map([
          ['s', ['then', 'toJSON']],
          ['then', ['x']],
        ]),
        callTool: asPayload(callTool),
      },
      limits
    );
    expect(outcome).toMatchObject({ ok: true, value: ['then', 'toJSON', 'x'] });
  });

  it('counts lookups against the call budget and keeps huge queries cheap', async () => {
    const lookup = vi.fn(async () => []);
    const started = Date.now();
    const outcome = await runSandboxedScript(
      `const q = 'word '.repeat(1_500); const found = []; for (let i = 0; i < 20; i++) { try { found.push(await searchTools(q)); } catch (e) { return [found.length, e.message]; } } return found.length;`,
      { catalog: new Map(), callTool: vi.fn(), lookup },
      limits
    );
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(outcome).toMatchObject({
      ok: true,
      value: [10, expect.stringContaining('limit of 10 tool calls and lookups')],
    });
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
          arguments: { code: 'return await mcp.healthy.ping();' },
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
      expect(JSON.stringify(first)).toContain('mcp.healthy.ping()');
      fail = true;
      const later = Date.now() + 61_000;
      now.mockImplementation(() => later);
      const second = await client.callTool({ name: 'search_tools', arguments: { query: 'ping' } });
      expect(JSON.stringify(second)).toContain('mcp.healthy.ping()');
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
      expect(limited.content[0]?.text.match(/^mcp\./gm)).toHaveLength(3);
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
      expect(huge.content[0]?.text).toContain('mcp.healthy.tool_');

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
        expect(JSON.stringify(result)).toContain('mcp.healthy.ping()');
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
    const runtime = {
      listTools: vi.fn(async () => [{ name: 'dump', inputSchema: { type: 'object', properties: {} } }]),
      callTool: vi.fn(async () => ({ content: [], structuredContent: { rows } })),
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
    let last = performance.now();
    let worstGap = 0;
    const interval = setInterval(() => {
      const now = performance.now();
      worstGap = Math.max(worstGap, now - last);
      last = now;
    }, 10);
    try {
      const result = (await client.callTool({
        name: 'execute',
        arguments: {
          code: `try { await mcp.healthy.dump(); return 'got it'; } catch (error) { return error.message; }`,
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
      expect(big.length).toBeGreaterThan(8 * 1024 * 1024);
      const result = (await client.callTool({
        name: 'execute',
        arguments: {
          code: `try { await mcp.healthy.dump(); return 'got it'; } catch (error) { return error.message; }`,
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
