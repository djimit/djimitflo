/**
 * Database initialization and connection
 */

import Database from 'better-sqlite3';
import { join } from 'path';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, unlinkSync } from 'fs';
import { createHash } from 'node:crypto';
import { schema, explainerSchema } from './schema';
import { runMigrations } from './migrate';
import { runPreSchemaMigrations } from './migrate';
import { monorepoRoot, resolveBackupDir, resolveDbPath } from './path';
import { ensureDatabaseInstanceId } from './provenance';

const MONOREPO_ROOT = monorepoRoot();
const DATA_DIR = join(MONOREPO_ROOT, '.data');
const DB_PATH = resolveDbPath();
const BACKUP_DIR = resolveBackupDir();

// Ensure data directory exists only when using the default path
if (!process.env.DB_PATH) {
  if (!existsSync(DATA_DIR)) {
    mkdirSync(DATA_DIR, { recursive: true });
  }
} else {
  const dbDir = join(DB_PATH, '..');
  if (!existsSync(dbDir)) {
    mkdirSync(dbDir, { recursive: true });
  }
}

// Ensure backup directory exists
if (!existsSync(BACKUP_DIR)) {
  mkdirSync(BACKUP_DIR, { recursive: true });
}

let restoreApplied = false;
let restoreMarkerInfo: { actorId?: string; actorEmail?: string; safetyBackupFilename?: string; restoreFrom?: string } | null = null;

function applyStagedRestore(): boolean {
  const restoreMarkerPath = join(BACKUP_DIR, 'restore-pending.json');
  if (!existsSync(restoreMarkerPath)) return false;

  try {
    const marker = JSON.parse(readFileSync(restoreMarkerPath, 'utf-8'));

    const normalizedTarget = DB_PATH;
    const normalizedStaged = DB_PATH + '.restore-pending';
    if (marker.targetDbPath !== normalizedTarget || marker.stagedDbPath !== normalizedStaged ||
        typeof marker.stagedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(marker.stagedSha256) ||
        !lstatSync(normalizedStaged).isFile()) {
      throw new Error('Pending restore lacks valid database path or digest');
    }
    const fd = openSync(normalizedStaged, 'r');
    try {
      const hash = createHash('sha256');
      const buf = Buffer.alloc(64 * 1024);
      let bytes: number;
      while ((bytes = readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, bytes));
      if (hash.digest('hex') !== marker.stagedSha256) throw new Error('Staged restore database digest mismatch');
    } finally { closeSync(fd); }
    // Never let journal files from another database replay onto the restored file.
    if (['-wal', '-shm', '-journal'].some(suffix => existsSync(normalizedTarget + suffix))) {
      console.error('Restore deferred: the target has SQLite journal files; pending restore retained');
      return false;
    }

    renameSync(normalizedStaged, normalizedTarget);
    unlinkSync(restoreMarkerPath);

    restoreMarkerInfo = marker;
    restoreApplied = true;
    console.log('✅ Restore applied from staged backup');
    if (marker.safetyBackupFilename) {
      console.log(`   Safety backup: ${marker.safetyBackupFilename}`);
    }
    return true;
  } catch (err) {
    console.error('❌ Restore failed, keeping current database:', err);
    try { renameSync(restoreMarkerPath, restoreMarkerPath + '.failed'); } catch {}
    return false;
  }
}

export function initializeDatabase(): Database.Database {
  applyStagedRestore();

  console.log(`📦 Opening database at ${DB_PATH}`);
  
  const db = new Database(DB_PATH, {
    verbose: process.env.NODE_ENV === 'development' ? console.log : undefined,
  });
  
  // Enable foreign keys
  db.pragma('foreign_keys = ON');
  
  // Enable WAL mode for better concurrency
  db.pragma('journal_mode = WAL');
  
  // Run schema
  console.log('📋 Applying database schema...');
  // Add columns referenced by schema indexes to pre-existing stale tables
  // before applying the schema (CREATE TABLE IF NOT EXISTS won't alter them).
  runPreSchemaMigrations(db);
  db.exec(schema);
  db.exec(explainerSchema);
  runMigrations(db);
  ensureDatabaseInstanceId(db);
  
  console.log('✅ Database initialized');

  if (restoreApplied && restoreMarkerInfo) {
    try {
      const { AuditEventType } = require('@djimitflo/shared');
      const { AuditService } = require('../services/audit-service');
      const auditService = new AuditService(db);
      auditService.record({
        event_type: AuditEventType.BACKUP_RESTORE_COMPLETED,
        action: 'restore_completed',
        resource_type: 'backup',
        resource_id: restoreMarkerInfo.restoreFrom || 'unknown',
        risk_level: 'high',
        user_id: restoreMarkerInfo.actorId || 'system',
        metadata: {
          safetyBackupFilename: restoreMarkerInfo.safetyBackupFilename,
          actorEmail: restoreMarkerInfo.actorEmail,
        },
      });
      console.log('📝 Restore completion audit event recorded');
    } catch (err) {
      console.error('⚠️  Could not record restore_completed audit event:', err instanceof Error ? err.message : String(err));
    }
    restoreApplied = false;
    restoreMarkerInfo = null;
  }
  
  return db;
}

export { Database, BACKUP_DIR, DB_PATH };
