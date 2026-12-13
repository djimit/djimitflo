import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import { ExecutionEngine } from '../execution/execution-engine';
import { operatorIdentity, waitForOperator } from '../scripts/project-room-approval';
import { AuthService } from '../services/auth-service';

it.each(['approve', 'deny'])('local operator can %s only the waiting task via its authenticated route', async (action) => {
  vi.stubEnv('JWT_SECRET', '');
  const dir = mkdtempSync(path.join(tmpdir(), 'abc-auth-'));
  const usersFile = path.join(dir, 'accounts.sqlite');
  const accounts = new Database(usersFile);
  accounts.exec(schema); runMigrations(accounts);
  const credentials = { email: 'operator@fixture.invalid', password: 'local-fixture-only' };
  const operator = new AuthService(accounts).createUser(credentials.email, credentials.password, 'admin');
  const identity = operatorIdentity(usersFile);
  const db = new Database(':memory:');
  db.exec(schema); runMigrations(db); db.pragma('foreign_keys=OFF');
  db.exec("INSERT INTO tasks(id,title,description,status,priority,risk_level,execution_mode) VALUES('t','Review','Local experiment','awaiting_approval','low','low','local')");
  db.prepare("INSERT INTO approvals(id,task_id,status,risk_level,request_type,request_message,request_data,requested_by,expires_at,metadata) VALUES('a','t','pending','medium','high_risk_action','Review','{}','maker',?,?)")
    .run(new Date(Date.now() + 15000).toISOString(), '{"executorKind":"codex"}');
  const dispatch = vi.spyOn(ExecutionEngine.prototype, 'executeTask').mockResolvedValue({
    status: 'started', completion: Promise.resolve({ status: 'completed', message: 'observed' }),
  });
  let listening!: (url: string) => void;
  const ready = new Promise<string>((resolve) => { listening = resolve; });
  const result = waitForOperator(db, identity.service, 't', 'a', listening);
  try {
    const url = await ready;
    const post = (target: string, token?: string, body = {}) => fetch(target, { method: 'POST',
      headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) });
    expect((await post(url + '/approve')).status).toBe(401);
    const login = await post(new URL('/api/auth/login', url).href, undefined, credentials);
    expect(login.status).toBe(200);
    const { token } = await login.json() as { token: string };
    expect((await post(url + '-other/approve', token)).status).toBe(404);
    expect(dispatch).not.toHaveBeenCalled();
    expect((await post(url + '/' + action, token)).status).toBe(200);
    const resumed = await result;
    expect(db.prepare('SELECT decided_by FROM approvals').pluck().get()).toBe(operator.id);
    expect(resumed.status).toBe(action === 'approve' ? 'started' : 'denied');
    expect(dispatch).toHaveBeenCalledTimes(action === 'approve' ? 1 : 0);
    if (action === 'approve') expect(await resumed.completion).toMatchObject({ message: 'observed' });
  } finally {
    await result;
    dispatch.mockRestore(); identity.close(); db.close(); accounts.close();
    rmSync(dir, { recursive: true, force: true }); vi.unstubAllEnvs();
  }
}, 25000);
