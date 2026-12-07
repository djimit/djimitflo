import { afterEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { UserRole } from '@djimitflo/shared';
import { schema } from '../../../server/src/database/schema';
import { runMigrations } from '../../../server/src/database/migrate';
import { FleetMeshService } from '../../../server/src/services/fleet-mesh-service';
import { registerTools } from '../index.js';
import { runWithMcpAuth } from '../auth-context.js';

afterEach(() => vi.unstubAllGlobals());

function fixture() {
  const db = new Database(':memory:');
  db.exec(schema);
  runMigrations(db);
  new FleetMeshService(db);
  db.exec(`CREATE TABLE IF NOT EXISTS system_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO system_state(key,value,updated_at) VALUES ('database_instance_id','audit-fixture',datetime('now')); `);
  const server = new McpServer({ name: 'fixture', version: '1' });
  registerTools(server, { db, mode: 'live', expectedInstanceId: 'audit-fixture', close: () => db.close() });
  const tools = (server as unknown as { _registeredTools: Record<string, { handler(input: object): Promise<{ isError?: boolean; content: Array<{ text: string }> }> }> })._registeredTools;
  const call = (name: string, input: object) => runWithMcpAuth({
    token: 'fixture-token',
    payload: { sub: 'fixture', email: 'fixture@example.test', role: UserRole.ADMIN, iat: 0, exp: 1 },
  }, () => tools[name].handler(input));
  return { db, call };
}

it('reads persisted severity and creates a single pending handoff using the migrated schemas', async () => {
  const { db, call } = fixture();
  try {
    db.exec(`
      INSERT INTO loop_runs (id,loop_name,mode,status) VALUES ('run','fixture','closed','interrupted');
      INSERT INTO loop_events (id,loop_run_id,event_type,level,message) VALUES ('evt','run','fixture','warning','fixture');
      INSERT INTO worker_leases (id,loop_run_id,role,runtime,status) VALUES ('lease','run','maker','mock','prepared');
      INSERT INTO fleet_nodes(id,name,endpoint) VALUES ('one','one','fixture://one'),('two','two','fixture://two');
      INSERT INTO agents(id,name,description,status,capabilities) VALUES ('agent','agent','','idle','[]');
    `);
    const status = await call('djimitflo_get_loop_status', { runId: 'run' });
    expect(JSON.parse(status.content[0].text).recentEvents).toMatchObject([{ severity: 'warning' }]);
    expect((await call('djimitflo_get_loop_status', { runId: 'missing' })).isError).toBe(true);
    const input = { from_node_id: 'one', to_node_id: 'two', agent_id: 'agent', lease_id: 'lease', summary: 'fixture', artifacts: [] };
    expect((await call('djimitflo_handoff_agent', { ...input, lease_id: 'missing' })).isError).toBe(true);
    expect(db.prepare('SELECT * FROM fleet_handoffs').all()).toHaveLength(0);
    expect((await call('djimitflo_handoff_agent', input)).isError).toBeFalsy();
    expect(db.prepare('SELECT status, lease_id FROM fleet_handoffs').all()).toEqual([{ status: 'pending', lease_id: 'lease' }]);
  } finally { db.close(); }
});

it('keeps operator decisions across valid sidecar syncs and refuses incomplete responses', async () => {
  const { db, call } = fixture();
  try {
    db.prepare(`INSERT INTO mcp_servers(id,name,description,command,args,env,url,status,metadata)
      VALUES ('fixture-sidecar','fixture','fixture','','[]','{}','http://sidecar.invalid','running','{"openapi_path":"/openapi.json"}')`).run();
    const openapi = { openapi: '3.1.0', paths: { '/status': { get: { summary: 'One' } } } };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(openapi)).mockResolvedValueOnce(Response.json(openapi))
      .mockResolvedValueOnce(Response.json({ openapi: '3.1.0' }));
    vi.stubGlobal('fetch', fetch);
    const sync = () => call('djimitflo_sync_http_sidecar_catalog', { apply: true, serverId: 'fixture-sidecar' });
    await sync();
    db.prepare("UPDATE mcp_tool_permissions SET decision = 'denied', reason = 'operator' WHERE tool_id LIKE 'fixture-sidecar:%'").run();
    await sync();
    expect(db.prepare("SELECT decision, reason FROM mcp_tool_permissions WHERE tool_id LIKE 'fixture-sidecar:%'").all())
      .toEqual([{ decision: 'denied', reason: 'operator' }]);
    const invalid = await sync();
    expect(invalid.isError).toBe(true);
    expect(db.prepare("SELECT id FROM mcp_tools WHERE server_id = 'fixture-sidecar'").all()).toHaveLength(1);
  } finally { db.close(); }
});
