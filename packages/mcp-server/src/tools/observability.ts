/**
 * Read-only operational readiness and trace-health summary.
 *
 * This is deliberately an aggregation façade over existing DjimitFlo tables.
 * It does not create a second control plane, probe external services, or
 * mutate work, approval, lease, MCP, or evidence state.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { dataLabel, databaseProvenance, type DbHandle } from '../db.js';

type TableRow = { name: string };

function tableExists(db: DbHandle, name: string): boolean {
  return Boolean(db.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function columns(db: DbHandle, name: string): Set<string> {
  if (!tableExists(db, name)) return new Set();
  return new Set((db.db.pragma(`table_info("${name.replaceAll('"', '""')}")`) as TableRow[]).map((row) => row.name));
}

function count(db: DbHandle, table: string, where?: string, params: unknown[] = []): number | null {
  if (!tableExists(db, table)) return null;
  try {
    const row = db.db.prepare(`SELECT COUNT(*) AS count FROM "${table}"${where ? ` WHERE ${where}` : ''}`).get(...params) as { count: number };
    return row.count;
  } catch {
    return null;
  }
}

function recentErrors(db: DbHandle, limit: number) {
  if (!tableExists(db, 'loop_events')) return null;
  const cols = columns(db, 'loop_events');
  const level = cols.has('level') ? 'level' : cols.has('severity') ? 'severity' : null;
  if (!level || !cols.has('created_at')) return null;
  const message = cols.has('message') ? 'message' : 'NULL';
  const eventType = cols.has('event_type') ? 'event_type' : 'NULL';
  return db.db.prepare(`
    SELECT ${eventType} AS event_type, ${message} AS message, ${level} AS level, created_at
    FROM loop_events
    WHERE ${level} IN ('error', 'critical') AND julianday(created_at) >= julianday('now', '-1 day')
    ORDER BY julianday(created_at) DESC
    LIMIT ?
  `).all(limit);
}

function staleLeases(db: DbHandle, staleAfterMinutes: number) {
  if (!tableExists(db, 'worker_leases')) return null;
  const cols = columns(db, 'worker_leases');
  if (!['id', 'loop_run_id', 'status', 'runtime', 'updated_at'].every((name) => cols.has(name))) return null;
  const cutoff = new Date(Date.now() - staleAfterMinutes * 60_000).toISOString();
  return db.db.prepare(`
    SELECT COUNT(*) OVER () AS matching_count, id, loop_run_id, status, runtime, updated_at
    FROM worker_leases
    WHERE status IN ('prepared', 'running') AND julianday(updated_at) < julianday(?)
    ORDER BY updated_at ASC
    LIMIT 50
  `).all(cutoff) as Array<{ matching_count: number; id: string }>;
}

function staleMcpServers(db: DbHandle, staleAfterMinutes: number) {
  if (!tableExists(db, 'mcp_servers')) return null;
  const cols = columns(db, 'mcp_servers');
  if (!['id', 'name', 'status', 'last_ping_at', 'error_message'].every((name) => cols.has(name))) return null;
  const cutoff = new Date(Date.now() - staleAfterMinutes * 60_000).toISOString();
  return db.db.prepare(`
    SELECT COUNT(*) OVER () AS matching_count, id, name, status, last_ping_at, error_message
    FROM mcp_servers
    WHERE id <> 'djimitflo-runtime' AND status = 'running' AND (julianday(last_ping_at) IS NULL OR julianday(last_ping_at) < julianday(?))
    ORDER BY last_ping_at ASC
    LIMIT 50
  `).all(cutoff) as Array<{ matching_count: number; id: string }>;
}

export function registerObservabilityTools(server: McpServer, db: DbHandle): void {
  if (process.env.MCP_OBSERVABILITY_MODE !== 'shadow') return;
  server.registerTool(
    'djimitflo_get_operational_readiness',
    {
      description: 'Read-only readiness summary for DjimitFlo control, leases, approvals, MCP sidecars, evidence, and recent trace errors. Missing tables or fields are reported as unknown, never as zero.',
      inputSchema: {
        staleAfterMinutes: z.number().int().min(1).max(24 * 60).default(30).describe('Age after which prepared/running leases or running MCP servers are reported as stale'),
        recentErrorLimit: z.number().int().min(1).max(50).default(10).describe('Maximum recent error events to include'),
      },
    },
    async ({ staleAfterMinutes = 30, recentErrorLimit = 10 }) => {
      const staleLeaseRows = staleLeases(db, staleAfterMinutes);
      const staleMcpRows = staleMcpServers(db, staleAfterMinutes);
      const errors = recentErrors(db, recentErrorLimit);
      const approvalsStatusAvailable = tableExists(db, 'approvals') && columns(db, 'approvals').has('status');
      const unknownSignals = [
        staleLeaseRows === null ? 'worker_leases.updated_at/status unavailable' : null,
        staleMcpRows === null ? 'mcp_servers.last_ping_at/status unavailable' : null,
        errors === null ? 'loop_events.level/severity unavailable' : null,
        !approvalsStatusAvailable ? 'approvals.status unavailable' : null,
      ].filter((value): value is string => value !== null);

      const signals = {
        active_loops: count(db, 'loop_runs', "status IN ('running', 'verifying')"),
        pending_goals: count(db, 'goals', "status IN ('created', 'decomposed')"),
        running_workers: count(db, 'worker_leases', "status = 'running'"),
        pending_approvals: approvalsStatusAvailable ? count(db, 'approvals', "status = 'pending'") : null,
        execution_evidence: count(db, 'execution_evidence'),
        recent_error_events: errors === null ? null : errors.length,
        stale_leases: staleLeaseRows === null ? null : (staleLeaseRows[0]?.matching_count ?? 0),
        stale_mcp_servers: staleMcpRows === null ? null : (staleMcpRows[0]?.matching_count ?? 0),
      };

      for (const key of ['active_loops', 'pending_goals', 'running_workers', 'execution_evidence'] as const) {
        if (signals[key] === null) unknownSignals.push(`${key} unavailable`);
      }

      const attention = [
        ...(staleLeaseRows || []).map((row: any) => `stale_lease:${row.id}`),
        ...(staleMcpRows || []).map((row: any) => `stale_mcp_server:${row.id}`),
        ...(errors || []).map((row: any) => `recent_error:${row.event_type || 'loop_event'}`),
      ];

      const body = {
        status: unknownSignals.length > 0 ? 'insufficient' : attention.length > 0 ? 'needs_attention' : 'ok',
        database: databaseProvenance(db),
        data: dataLabel(db),
        thresholds: { stale_after_minutes: staleAfterMinutes, recent_error_limit: recentErrorLimit, recent_error_hours: 24 },
        signals,
        attention,
        recent_errors: errors,
        stale_leases: staleLeaseRows,
        stale_mcp_servers: staleMcpRows,
        unknown_signals: unknownSignals,
        read_only: true,
      };

      return { content: [{ type: 'text' as const, text: JSON.stringify(body, null, 2) }] };
    },
  );

  server.registerTool(
    'djimitflo_get_trace_health',
    {
      description: 'Read-only trace and MCP usage health summary. Reports tool success/failure rates, trace table coverage, and token usage data-quality gaps without making routing or promotion decisions.',
      inputSchema: {
        limit: z.number().int().min(1).max(100).default(20).describe('Maximum MCP tool usage rows to return'),
      },
    },
    async ({ limit = 20 }) => {
      const toolColumns = columns(db, 'mcp_tools');
      const hasUsage = ['name', 'server_id', 'total_calls', 'successful_calls', 'failed_calls'].every((name) => toolColumns.has(name));
      const mcpToolUsage = hasUsage
        ? db.db.prepare(`
            SELECT name, server_id, total_calls, successful_calls, failed_calls,
                   CASE WHEN total_calls > 0 THEN ROUND(CAST(failed_calls AS REAL) / total_calls, 4) ELSE NULL END AS failure_rate
            FROM mcp_tools
            ORDER BY failed_calls DESC, total_calls DESC
            LIMIT ?
          `).all(limit)
        : null;

      const tokenColumns = columns(db, 'token_usage_log');
      const tokenUsage = tokenColumns.has('id')
        ? {
            rows: count(db, 'token_usage_log'),
            missing_model: tokenColumns.has('model') ? count(db, 'token_usage_log', "model IS NULL OR TRIM(model) = ''") : null,
            missing_provider: tokenColumns.has('provider') ? count(db, 'token_usage_log', "provider IS NULL OR TRIM(provider) = ''") : null,
            negative_tokens: tokenColumns.has('total_tokens') ? count(db, 'token_usage_log', 'total_tokens < 0') : null,
            negative_cost: tokenColumns.has('cost') ? count(db, 'token_usage_log', 'cost < 0') : null,
          }
        : null;

      const traceTables = Object.fromEntries([
        'authority_events', 'execution_events', 'execution_summaries', 'execution_evidence', 'loop_events',
      ].map((table) => [table, count(db, table)]));
      const unknownSignals = [
        !hasUsage ? 'mcp_tools usage columns unavailable' : null,
        tokenUsage === null ? 'token_usage_log unavailable' : null,
        ...Object.entries(tokenUsage ?? {}).filter(([, value]) => value === null).map(([key]) => `token_usage_quality.${key} unavailable`),
        ...Object.entries(traceTables).filter(([, value]) => value === null).map(([table]) => `${table} unavailable`),
      ].filter((value): value is string => value !== null);
      const usageRows = Array.isArray(mcpToolUsage) ? mcpToolUsage as Array<{ failed_calls: number }> : [];
      const failedCalls = usageRows.reduce((sum, row) => sum + Number(row.failed_calls || 0), 0);

      const invalidUsage = Object.entries(tokenUsage ?? {}).some(([key, value]) => key !== 'rows' && value !== null && value > 0);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({
          status: unknownSignals.length > 0 ? 'insufficient' : failedCalls > 0 || invalidUsage ? 'needs_attention' : 'ok',
          database: databaseProvenance(db),
          data: dataLabel(db),
          mcp_tool_usage: mcpToolUsage,
          token_usage_quality: tokenUsage,
          trace_tables: traceTables,
          unknown_signals: unknownSignals,
          read_only: true,
        }, null, 2) }],
      };
    },
  );
}
