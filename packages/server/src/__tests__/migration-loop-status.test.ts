import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { runMigrations, runPreSchemaMigrations } from '../database/migrate';
import { explainerSchema, schema } from '../database/schema';

function legacyDatabase() {
  const db = new Database(':memory:');
  boot(db);
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'loop_runs'").get() as { sql: string };
  db.pragma('foreign_keys = OFF');
  db.exec(`DROP TABLE loop_runs; ${sql.replace(", 'interrupted'", '')}`);
  if (!(db.pragma('table_info(loop_runs)') as Array<{ name: string }>).some(column => column.name === 'organization_id')) {
    db.exec("ALTER TABLE loop_runs ADD COLUMN organization_id TEXT NOT NULL DEFAULT 'default'");
  }
  // A deployed legacy table can already have columns, indices and triggers
  // newer than the CHECK clause. Rebuild only the constraint that changed.
  db.exec(`
    ALTER TABLE loop_runs ADD COLUMN custom_marker TEXT;
    CREATE INDEX legacy_marker ON loop_runs(custom_marker);
    CREATE TRIGGER legacy_guard BEFORE UPDATE OF custom_marker ON loop_runs
      BEGIN SELECT RAISE(ABORT, 'marker immutable'); END;
    INSERT INTO loop_runs (id, loop_name, mode, status, organization_id, custom_marker)
      VALUES ('r', 'legacy', 'closed', 'running', 'org-b', 'keep');
    CREATE TABLE legacy_child (run_id TEXT REFERENCES loop_runs(id) ON DELETE CASCADE);
    INSERT INTO legacy_child VALUES ('r');
  `);
  db.pragma('foreign_keys = ON');
  return db;
}

function boot(db: Database.Database) {
  runPreSchemaMigrations(db);
  db.exec(schema);
  db.exec(explainerSchema);
  runMigrations(db);
}

describe('legacy loop status migration', () => {
  it('keeps content, indices, triggers and references, including on the next boot', () => {
    const db = legacyDatabase();
    try {
      boot(db);
      db.exec("UPDATE loop_runs SET status = 'interrupted' WHERE id = 'r'");
      boot(db);
      expect(db.prepare('SELECT status, organization_id, custom_marker FROM loop_runs').all()).toEqual([
        { status: 'interrupted', organization_id: 'org-b', custom_marker: 'keep' },
      ]);
      expect(db.prepare('SELECT * FROM legacy_child').all()).toEqual([{ run_id: 'r' }]);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'legacy_marker'").get()).toBeDefined();
      expect(() => db.exec("UPDATE loop_runs SET custom_marker = 'lost'")).toThrow('marker immutable');
      expect(db.pragma('foreign_key_check')).toEqual([]);
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    } finally { db.close(); }
  });

  it('rolls back after a failed relational integrity check and refuses the next boot too', () => {
    const db = legacyDatabase();
    try {
      db.pragma('foreign_keys = OFF');
      db.exec("UPDATE loop_runs SET goal_id = 'missing'");
      db.pragma('foreign_keys = ON');
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(() => boot(db)).toThrow();
        expect(db.prepare('SELECT id, goal_id, custom_marker FROM loop_runs').all()).toEqual([
          { id: 'r', goal_id: 'missing', custom_marker: 'keep' },
        ]);
        expect(db.prepare('SELECT * FROM legacy_child').all()).toEqual([{ run_id: 'r' }]);
        expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
      }
    } finally { db.close(); }
  });
});
