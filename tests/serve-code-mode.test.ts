import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import { runSandboxedScript } from '../src/code-sandbox.js';
import type { ServerDefinition } from '../src/config.js';
import type { ServerToolInfo } from '../src/runtime.js';
import { createBridgeServer } from '../src/serve.js';
import { resolveCodeModeLimits, toScriptValue, truncateMiddle } from '../src/serve-code-mode.js';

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

describe('code-mode sandbox', () => {
  const host = { catalog: {}, callTool: vi.fn() };
  const limits = { timeoutMs: 2_000, memoryBytes: 16 * 1024 * 1024, maxToolCalls: 3 };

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
      { catalog: { s: ['t'] }, callTool },
      limits
    );
    expect(outcome).toMatchObject({ ok: false, error: expect.stringContaining('limit of 3 tool calls') });
    expect(callTool).toHaveBeenCalledTimes(3);
  });

  it('does not let a script replace the tool bridge', async () => {
    const callTool = vi.fn(async () => 'real');
    const outcome = await runSandboxedScript(
      `try { globalThis.call = () => 'fake'; } catch {} return await call('s', 't', {});`,
      { catalog: { s: ['t'] }, callTool },
      limits
    );
    expect(outcome).toMatchObject({ ok: true, value: 'real' });
  });
});

describe('code-mode helpers', () => {
  it('turns tool results into script values', () => {
    expect(toScriptValue({ content: [{ type: 'text', text: '{"a":1}' }] }, 'x')).toEqual({ a: 1 });
    expect(toScriptValue({ content: [{ type: 'text', text: 'plain' }] }, 'x')).toBe('plain');
    expect(
      toScriptValue(
        {
          content: [
            { type: 'text', text: 'a' },
            { type: 'text', text: 'b' },
          ],
        },
        'x'
      )
    ).toEqual(['a', 'b']);
    expect(toScriptValue({ content: [], structuredContent: { ok: true } }, 'x')).toEqual({ ok: true });
    expect(toScriptValue({ toolResult: 42 }, 'x')).toBe(42);
    expect(() => toScriptValue({ isError: true, content: [{ type: 'text', text: 'nope' }] }, 's.t')).toThrow(
      's.t failed: nope'
    );
  });

  it('cuts long output from the middle', () => {
    const text = `${'a'.repeat(500)}${'b'.repeat(500)}`;
    const cut = truncateMiddle(text, 300);
    expect(cut.length).toBeLessThan(400);
    expect(cut.startsWith('aaa')).toBe(true);
    expect(cut.endsWith('bbb')).toBe(true);
    expect(cut).toContain('characters cut');
  });

  it('reads limits from the environment', () => {
    expect(
      resolveCodeModeLimits({}, { MCPORTER_CODE_MODE_TIMEOUT_MS: '5000', MCPORTER_CODE_MODE_MEMORY_MB: 'x' })
    ).toEqual({
      timeoutMs: 5000,
      memoryBytes: 64 * 1024 * 1024,
      maxToolCalls: 200,
      maxOutputChars: 24_000,
    });
  });
});
