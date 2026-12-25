import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { UserRole } from '@djimitflo/shared';
import { AuthorizationService } from '../services/authorization-service';

it('requires task ownership and the authoritative tenant for every read of task evidence', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, owner_user_id TEXT, created_by TEXT);
      INSERT INTO users VALUES ('owner', 'org-a'), ('other', 'org-b'), ('peer', 'org-a');
      INSERT INTO tasks VALUES ('sample', 'owner', 'owner'), ('unbound', 'missing', NULL),
        ('conflict', 'owner', 'other'), ('system', NULL, 'system');
    `);
    const canRead = (sub: string, role: UserRole, organization_id: string, taskId = 'sample') =>
      AuthorizationService.canReadTaskEvidence(db, { sub, role, organization_id, email: 'fixture@example.test', iat: 0, exp: 1 }, taskId);
    expect(canRead('owner', UserRole.VIEWER, 'org-a')).toBe(true);
    expect(canRead('owner', UserRole.VIEWER, 'org-b')).toBe(false);
    expect(canRead('peer', UserRole.VIEWER, 'org-a')).toBe(false);
    expect(canRead('other', UserRole.VIEWER, 'org-b')).toBe(false);
    expect(canRead('peer', UserRole.ADMIN, 'org-a')).toBe(true);
    expect(canRead('other', UserRole.ADMIN, 'org-b')).toBe(false);
    expect(canRead('peer', UserRole.ADMIN, 'org-a', 'unbound')).toBe(false);
    expect(canRead('peer', UserRole.ADMIN, 'org-a', 'conflict')).toBe(false);
    expect(canRead('peer', UserRole.ADMIN, 'default', 'system')).toBe(true);
    expect(canRead('peer', UserRole.ADMIN, 'org-a', 'system')).toBe(false);
    expect(canRead('peer', UserRole.ADMIN, 'org-a', 'sampl')).toBe(false);
  } finally { db.close(); }
});
