import { afterEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { UserRole } from '@djimitflo/shared';
import { registerTools } from '../index.js';
import { runWithMcpAuth } from '../auth-context.js';

afterEach(() => vi.unstubAllGlobals());

it('uses current HTTP object authority, never the local evidence snapshot', async () => {
  const db = new Database(':memory:');
  try {
    db.exec("CREATE TABLE tasks(id TEXT, description TEXT); INSERT INTO tasks VALUES ('fixture', 'local-only')");
    const api = vi.fn()
      .mockResolvedValueOnce(new Response('{}', { status: 404 }))
      .mockResolvedValueOnce(Response.json({ task: { id: 'fixture' }, evidence: [] }))
      .mockResolvedValueOnce(new Response('{}', { status: 401 }));
    vi.stubGlobal('fetch', api);
    const server = new McpServer({ name: 'evidence-test', version: '1' });
    registerTools(server, { db, close: () => db.close() });
    const handler = (server as unknown as { _registeredTools: Record<string, { handler(input: object): Promise<unknown> }> })
      ._registeredTools.djimitflo_get_evidence_chain.handler;
    const call = () => runWithMcpAuth({
      token: 'fixture-token',
      payload: { sub: 'actor', email: 'fixture@example.test', role: UserRole.VIEWER, iat: 0, exp: 1 },
    }, () => handler({ taskId: 'fixture' }));
    expect(await call()).toMatchObject({ isError: true });
    expect(await call()).toEqual({ content: [{ type: 'text', text: JSON.stringify({ task: { id: 'fixture' }, evidence: [] }, null, 2) }] });
    expect(await call()).toMatchObject({ isError: true });
    expect(api.mock.calls.every(([url, opts]) =>
      String(url).endsWith('/evidence/chain/fixture') && opts.redirect === 'error' &&
      opts.headers.authorization === 'Bearer fixture-token',
    )).toBe(true);
  } finally { db.close(); }
});
