import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MetricsService } from '../services/metrics-service';

/**
 * MetricsService exports getSnapshot and getPrometheusMetrics; neither is named
 * by any test. This test-only file covers the public behaviour with a minimal
 * in-memory schema (only the columns metrics-service.ts reads) and synthetic-run
 * filtering (services/synthetic-runs.ts).
 */
let db: Database.Database;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE loop_runs (
      id TEXT PRIMARY KEY,
      loop_name TEXT NOT NULL DEFAULT 'test-loop',
      status TEXT NOT NULL DEFAULT 'created',
      metadata TEXT
    );
    CREATE TABLE worker_leases (
      id TEXT PRIMARY KEY,
      loop_run_id TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'maker',
      runtime TEXT NOT NULL DEFAULT 'codex',
      status TEXT NOT NULL DEFAULT 'prepared',
      metadata TEXT
    );
  `);
});
afterEach(() => { db.close(); });

function seedRun(id: string, status: string, metadata: Record<string, unknown> = {}): void {
  db.prepare('INSERT INTO loop_runs (id, loop_name, status, metadata) VALUES (?, ?, ?, ?)')
    .run(id, 'test-loop', status, JSON.stringify(metadata));
}

function seedLease(runId: string, status: string, metadata: Record<string, unknown> = {}, leaseId?: string): void {
  db.prepare('INSERT INTO worker_leases (id, loop_run_id, role, runtime, status, metadata) VALUES (?, ?, ?, ?, ?, ?)')
    .run(leaseId ?? `lease-${runId}-${status}`, runId, 'maker', 'codex', status, JSON.stringify(metadata));
}

describe('MetricsService.getSnapshot', () => {
  it('returns zeroed counts for an empty database', () => {
    const svc = new MetricsService(db);
    const snap = svc.getSnapshot();
    expect(snap.loops).toEqual({ total: 0, running: 0, completed: 0, failed: 0, avgDurationMs: 0, successRate: 1 });
    expect(snap.workers).toEqual({ total: 0, running: 0, prepared: 0, failed: 0 });
    expect(snap.tokens).toEqual({ totalUsed: 0, totalCostDollars: 0 });
    expect(snap.governance).toEqual({ monitoredAgents: 0, quarantinedAgents: 0, circuitBreakerTripped: 0 });
    expect(snap.system.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(snap.system.memoryUsageMb).toBeGreaterThan(0);
    expect(snap.system.diskUsagePercent).toBe(0);
  });

  it('counts loop statuses and computes successRate from real runs', () => {
    seedRun('r1', 'running');
    seedRun('r2', 'completed');
    seedRun('r3', 'completed');
    seedRun('r4', 'failed');
    const svc = new MetricsService(db);
    const snap = svc.getSnapshot();
    expect(snap.loops.total).toBe(4);
    expect(snap.loops.running).toBe(1);
    expect(snap.loops.completed).toBe(2);
    expect(snap.loops.failed).toBe(1);
    expect(snap.loops.successRate).toBeCloseTo(2 / 4);
  });

  it('excludes synthetic PR-review runs from loop and worker counts', () => {
    seedRun('real', 'completed');
    seedRun('syn', 'completed', { synthetic: true, synthetic_reason: 'pr_review' });
    seedLease('real', 'prepared');
    seedLease('syn', 'prepared');
    const svc = new MetricsService(db);
    const snap = svc.getSnapshot();
    expect(snap.loops.total).toBe(1);
    expect(snap.loops.completed).toBe(1);
    expect(snap.workers.total).toBe(1);
  });

  it('excludes historical repo-maintenance-loop runs with a manual maker lease', () => {
    db.prepare('INSERT INTO loop_runs (id, loop_name, status, metadata) VALUES (?, ?, ?, ?)')
      .run('hist', 'repo-maintenance-loop', 'completed', '{}');
    db.prepare('INSERT INTO worker_leases (id, loop_run_id, role, runtime, status, metadata) VALUES (?, ?, ?, ?, ?, ?)')
      .run('hist-l', 'hist', 'maker', 'manual', 'prepared', '{}');
    seedRun('real', 'completed');
    const svc = new MetricsService(db);
    const snap = svc.getSnapshot();
    expect(snap.loops.total).toBe(1);
    expect(snap.workers.total).toBe(0);
  });

  it('counts worker statuses from real leases', () => {
    seedRun('r', 'running');
    seedLease('r', 'running', {}, 'l1');
    seedLease('r', 'prepared', {}, 'l2');
    seedLease('r', 'failed', {}, 'l3');
    const svc = new MetricsService(db);
    const snap = svc.getSnapshot();
    expect(snap.workers.total).toBe(3);
    expect(snap.workers.running).toBe(1);
    expect(snap.workers.prepared).toBe(1);
    expect(snap.workers.failed).toBe(1);
  });

  it('sums total_tokens from lease metadata for real leases only', () => {
    seedRun('r', 'completed');
    seedLease('r', 'completed', { total_tokens: 120 }, 'l1');
    seedLease('r', 'completed', { total_tokens: 80 }, 'l2');
    const svc = new MetricsService(db);
    const snap = svc.getSnapshot();
    expect(snap.tokens.totalUsed).toBe(200);
  });

  it('treats leases without total_tokens metadata as zero', () => {
    seedRun('r', 'completed');
    seedLease('r', 'completed', {}, 'l1');
    const svc = new MetricsService(db);
    const snap = svc.getSnapshot();
    expect(snap.tokens.totalUsed).toBe(0);
  });

  it('produces an ISO timestamp', () => {
    const svc = new MetricsService(db);
    const snap = svc.getSnapshot();
    expect(new Date(snap.timestamp).toISOString()).toBe(snap.timestamp);
  });
});

describe('MetricsService.getPrometheusMetrics', () => {
  it('emits HELP/TYPE lines and gauge values for an empty database', () => {
    const svc = new MetricsService(db);
    const out = svc.getPrometheusMetrics();
    expect(out).toContain('# HELP djimitflo_loops_total Total loop runs');
    expect(out).toContain('# TYPE djimitflo_loops_total gauge');
    expect(out).toContain('djimitflo_loops_total{status="all"} 0');
    expect(out).toContain('djimitflo_loops_total{status="completed"} 0');
    expect(out).toContain('# HELP djimitflo_workers_total Total worker leases');
    expect(out).toContain('djimitflo_workers_total{status="all"} 0');
    expect(out).toContain('# HELP djimitflo_system_uptime_seconds System uptime');
    expect(out).toContain('# TYPE djimitflo_system_uptime_seconds counter');
    expect(out).toContain('# HELP djimitflo_system_memory_usage_mb Memory usage');
    expect(out).toContain('djimitflo_loops_success_rate 1');
  });

  it('reflects real loop/worker counts and success rate in the metric lines', () => {
    seedRun('r1', 'completed');
    seedRun('r2', 'failed');
    seedLease('r1', 'prepared');
    seedLease('r2', 'running');
    const svc = new MetricsService(db);
    const out = svc.getPrometheusMetrics();
    expect(out).toContain('djimitflo_loops_total{status="all"} 2');
    expect(out).toContain('djimitflo_loops_total{status="completed"} 1');
    expect(out).toContain('djimitflo_loops_total{status="failed"} 1');
    expect(out).toContain('djimitflo_workers_total{status="all"} 2');
    expect(out).toContain('djimitflo_workers_total{status="running"} 1');
    expect(out).toContain('djimitflo_workers_total{status="prepared"} 1');
    expect(out).toContain('djimitflo_loops_success_rate 0.5');
  });
});
