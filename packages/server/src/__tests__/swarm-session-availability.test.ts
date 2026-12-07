import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { SwarmOrchestrationService } from '../services/swarm-orchestration-service';

it('reports planning-only sessions as unavailable for execution before an execute call', () => {
  const db = new Database(':memory:');
  try {
    const service = new SwarmOrchestrationService(db);
    const session = service.createSession('verify a session');
    const execution = { available: false, reason: 'SWARM_RUNTIME_EXECUTOR_NOT_CONFIGURED' };
    expect(session).toMatchObject({ status: 'planning', execution });
    expect(service.listSessions()).toMatchObject([{ id: session.id, execution }]);
    expect(service.getProgress(session.id)).toMatchObject({ running: 0, execution });
    expect(() => service.executeSession(session.id)).toThrow(execution.reason);
    expect(service.getProgress(session.id).status).toBe('planning');
  } finally { db.close(); }
});
