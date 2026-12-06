import { Router } from 'express';
import { randomUUID } from 'crypto';
import rateLimit from 'express-rate-limit';
import type { Database } from 'better-sqlite3';
import { AuthTokenPayload } from '@djimitflo/shared';
import { AuthorizationService } from '../services/authorization-service';
import type { AuthMiddleware } from '../middleware/auth';
import { openApiUrl, syncOpenApiCatalog } from '../services/mcp-openapi-catalog';

// express-rate-limit (rather than the in-repo RateLimiter) so CodeQL's
// js/missing-rate-limiting recognizes it, same reasoning as metricsRateLimiter
// in routes/metrics.ts. This is an admin-gated write, so a tighter budget
// than a public read endpoint is appropriate.
const createServerRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: false,
  legacyHeaders: false,
});
// Same budget for the explicit probe (POST /servers/refresh), counted separately from creates.
const refreshServersRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: false,
  legacyHeaders: false,
});

function sanitizeMCPServer(server: any, isAdmin: boolean): any {
  if (isAdmin) return server;
  return {
    ...server,
    command: null,
    args: [],
    env: {},
    url: null,
  };
}

function metadata(server: any): Record<string, any> {
  if (server.metadata && typeof server.metadata === 'object') return server.metadata;
  try {
    return JSON.parse(server.metadata || '{}');
  } catch {
    return {};
  }
}

function probeSpec(server: any) {
  const meta = metadata(server);
  const url = String(meta.probe_url || new URL(String(meta.probe_path || ''), String(server.url)).toString());
  const accept = Array.isArray(meta.probe_accept_statuses)
    ? meta.probe_accept_statuses.map(Number)
    : [];
  return {
    url,
    accepts: (status: number) => (accept.length > 0 ? accept.includes(status) : status >= 200 && status < 400),
  };
}

function queryString(value: unknown): string {
  if (Array.isArray(value)) return queryString(value[0]);
  return typeof value === 'string' ? value : '';
}

function withEffectiveStatus(server: any, now = Date.now()): any {
  const meta = metadata(server);
  const catalog = server.id === 'djimitflo-runtime';
  const policyBlocked = meta.known_unreachable === true
    || /OUTBOUND_DENY_HOSTS|Blocked by policy|never calls the workstation/i.test(String(server.error_message || ''));
  const ttlMs = Math.max(1_000, Number(process.env.MCP_STATUS_TTL_MS || 300_000));
  const verifiedAt = server.last_ping_at ? Date.parse(server.last_ping_at) : Number.NaN;
  const stale = !catalog && server.status === 'running' && (!Number.isFinite(verifiedAt) || now - verifiedAt > ttlMs);
  return {
    ...server,
    effective_status: catalog ? 'catalog' : policyBlocked ? 'policy_blocked' : stale ? 'stale' : server.status,
    status_stale: stale,
    last_verified_at: server.last_ping_at || null,
  };
}

// Explicit role checks in the bundled MCP handlers. Forwarded API checks are outside this inventory.
const runtimeHandlerChecks: Record<string, string> = {
  djimitflo_approve_action: 'create:task',
  djimitflo_authority_emit: 'write:evidence',
  djimitflo_authority_stats: 'read:audit',
  djimitflo_authority_trace: 'read:audit',
  djimitflo_handoff_agent: 'write:swarm_action',
  djimitflo_probe_mcp_sidecars: 'manage:config (apply=true)',
  djimitflo_scan_repository: 'create:task + execute:task',
  djimitflo_spawn_agent: 'write:swarm_action',
  djimitflo_sync_http_sidecar_catalog: 'manage:config (apply=true)',
  djimitflo_sync_mcp_catalog: 'manage:config (apply=true)',
  explainer_create_task: 'write:governance',
  explainer_run_task: 'write:governance',
  notebook_add_source: 'write:evidence',
  notebook_create: 'write:evidence',
  notebook_delete: 'write:evidence',
  notebook_download: 'write:evidence',
  notebook_generate: 'write:evidence',
  notebook_notes: 'write:evidence (create)',
  notebook_research: 'write:evidence',
};

export function createMCPRoutes(db: Database, auth?: AuthMiddleware): Router {
  const router = Router();
  router.use(rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: 'draft-8', legacyHeaders: false })); // per-router limiter CodeQL can see; /api also caps 300/min
  const requireAuth = auth?.requireAuth ?? ((_req: any, _res: any, next: any) => next());
  const requirePermission = auth?.requirePermission ?? ((_perm: string) => (_req: any, _res: any, next: any) => next());

  function getUser(req: any): AuthTokenPayload {
    return (req as any).user;
  }

  const selectServers = () => db.prepare(`
    SELECT s.*,
      (SELECT COUNT(*) FROM mcp_tools t WHERE t.server_id = s.id) AS tool_count,
      (SELECT COUNT(*) FROM mcp_tools t
        JOIN mcp_tool_permissions p ON p.tool_id = t.id
        WHERE t.server_id = s.id AND p.decision = 'requires_approval') AS approval_gate_count
    FROM mcp_servers s
    ORDER BY s.created_at DESC
  `).all() as any[];

  const serverList = (servers: any[], isAdmin: boolean) => servers.map((server: any) => {
    const result = {
      ...server,
      args: JSON.parse(server.args || '[]'),
      env: JSON.parse(server.env || '{}'),
      metadata: JSON.parse(server.metadata || '{}'),
    };
    return sanitizeMCPServer(withEffectiveStatus(result), isAdmin);
  });

  // GET /api/mcp/servers - List all MCP servers. Passive (L6-08): reads stored state only — no probe, no write —
  // whatever the query string says; `last_verified_at` is the as-of time. Probing is POST /servers/refresh.
  router.get('/servers', requireAuth, (req, res, next) => {
    try {
      res.json({ servers: serverList(selectServers(), AuthorizationService.isAdmin(getUser(req))) });
    } catch (error) {
      next(error);
    }
  });

  // POST /api/mcp/servers/refresh - explicit probe of every registered server URL; persists status/last_ping_at and
  // a first OpenAPI tool import. It writes the same table as POST /servers, so it needs the same manage:config.
  router.post('/servers/refresh', refreshServersRateLimiter, requireAuth, requirePermission('manage:config'), async (req, res, next) => {
    try {
      const servers = selectServers();
      const refreshedAt = new Date().toISOString();
      const probed: string[] = [];
      const skipped: Array<{ id: string; reason: 'no_url' | 'known_unreachable' }> = [];
      await Promise.all(servers.map(async (server) => {
        if (!server.url) {
          skipped.push({ id: server.id, reason: 'no_url' });
          return;
        }
        const now = refreshedAt;
        const meta = metadata(server);
        // Some servers are known-unreachable from this deployment (e.g. a port
        // that's firewalled even over the network path that otherwise works) —
        // probing them just repaints the same alarming 'error' state forever.
        // Skip the probe and surface the documented reason as a calmer 'stopped' status instead.
        if (meta.known_unreachable) {
          skipped.push({ id: server.id, reason: 'known_unreachable' });
          db.prepare('UPDATE mcp_servers SET status = ?, error_message = ?, updated_at = ? WHERE id = ?')
            .run('stopped', String(meta.known_unreachable_reason || 'Known unreachable from this deployment.'), now, server.id);
          return;
        }
        probed.push(server.id);
        const probe = probeSpec(server);
        try {
          const response = await fetch(probe.url, { signal: AbortSignal.timeout(1_500) });
          const running = probe.accepts(response.status);
          db.prepare('UPDATE mcp_servers SET status = ?, last_ping_at = ?, error_message = ?, updated_at = ? WHERE id = ?')
            .run(running ? 'running' : 'error', now, running ? null : `HTTP ${response.status} from ${probe.url}`, now, server.id);
          // First import of a reachable sidecar's OpenAPI operations. Only while it has no tools, so an operator's
          // permission changes are never overwritten by a later refresh.
          if (running && openApiUrl(server.url, meta) && !db.prepare('SELECT 1 FROM mcp_tools WHERE server_id = ? LIMIT 1').get(server.id)) {
            const synced = await syncOpenApiCatalog(db, { id: server.id, url: server.url, metadata: meta });
            if (typeof synced === 'string') db.prepare('UPDATE mcp_servers SET error_message = ? WHERE id = ?').run(`tool catalog not synced: ${synced}`, server.id);
          }
        } catch (error) {
          // the outbound guard refused the host (e.g. a sidecar registered on the workstation): policy, not an outage
          const denied = (error as { cause?: { code?: string } })?.cause?.code === 'OUTBOUND_DENIED';
          db.prepare('UPDATE mcp_servers SET status = ?, last_ping_at = ?, error_message = ?, updated_at = ? WHERE id = ?')
            .run(denied ? 'stopped' : 'error', now, denied
              ? 'Blocked by policy: the control plane never calls this host (OUTBOUND_DENY_HOSTS). Point it at a reachable host or use it from that host.'
              : error instanceof Error ? error.message : 'Health probe failed', now, server.id);
        }
      }));
      res.json({
        servers: serverList(selectServers(), AuthorizationService.isAdmin(getUser(req))),
        refresh: { refreshed_at: refreshedAt, probed: probed.sort(), skipped: skipped.sort((a, b) => a.id.localeCompare(b.id)) },
      });
    } catch (error) {
      next(error);
    }
  });

  // POST /api/mcp/servers - Register a new MCP server. Previously there was no
  // way to add one at all outside hardcoding database/seed-mcp-servers.ts and
  // redeploying (MCPServerCreateInput existed in @djimitflo/shared but nothing
  // ever used it).
  router.post('/servers', createServerRateLimiter, requirePermission('manage:config'), (req, res, next) => {
    try {
      const { name, description, command, args, env, version, author, url, metadata: inputMetadata } = req.body || {};
      if (typeof name !== 'string' || !name.trim()) {
        res.status(400).json({ message: 'name is required' });
        return;
      }
      if (typeof description !== 'string' || !description.trim()) {
        res.status(400).json({ message: 'description is required' });
        return;
      }
      const existing = db.prepare('SELECT id FROM mcp_servers WHERE name = ?').get(name.trim());
      if (existing) {
        res.status(409).json({ message: `An MCP server named "${name.trim()}" already exists` });
        return;
      }
      const id = randomUUID();
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO mcp_servers (id, name, description, status, command, args, env, version, author, url, metadata, created_at, updated_at)
        VALUES (?, ?, ?, 'unknown', ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        name.trim(),
        description.trim(),
        typeof command === 'string' ? command : '',
        JSON.stringify(Array.isArray(args) ? args : []),
        JSON.stringify(env && typeof env === 'object' ? env : {}),
        typeof version === 'string' ? version : null,
        typeof author === 'string' ? author : null,
        typeof url === 'string' ? url : null,
        JSON.stringify(inputMetadata && typeof inputMetadata === 'object' ? inputMetadata : {}),
        now,
        now
      );
      const row = db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(id) as any;
      res.status(201).json({
        server: {
          ...row,
          args: JSON.parse(row.args || '[]'),
          env: JSON.parse(row.env || '{}'),
          metadata: JSON.parse(row.metadata || '{}'),
        },
      });
    } catch (error) {
      next(error);
    }
  });

  // GET /api/mcp/tools - List all MCP tools
  router.get('/tools', requireAuth, requirePermission('read:repository'), (req, res, next) => {
    try {
      const serverId = queryString(req.query.server_id);
      const riskLevel = queryString(req.query.risk_level);
      const permission = queryString(req.query.permission);
      const q = queryString(req.query.q);

      let query = `
        SELECT t.*, s.name AS server_name, p.decision AS effective_decision
        FROM mcp_tools t
        LEFT JOIN mcp_servers s ON s.id = t.server_id
        LEFT JOIN mcp_tool_permissions p ON p.tool_id = t.id
      `;
      const params: any[] = [];
      const filters: string[] = [];

      if (serverId) {
        filters.push('t.server_id = ?');
        params.push(serverId);
      }
      if (riskLevel) {
        filters.push('t.risk_level = ?');
        params.push(riskLevel);
      }
      if (permission) {
        filters.push('t.permission = ?');
        params.push(permission);
      }
      if (q) {
        const term = `%${String(q)}%`;
        filters.push('(t.name LIKE ? OR t.description LIKE ? OR s.name LIKE ?)');
        params.push(term, term, term);
      }

      if (filters.length > 0) {
        query += ` WHERE ${filters.join(' AND ')}`;
      }

      query += ' ORDER BY t.created_at DESC';

      const tools = db.prepare(query).all(...params);

      const parsed = tools.map((tool: any) => ({
        ...tool,
        input_schema: JSON.parse(tool.input_schema || '{}'),
        metadata: JSON.parse(tool.metadata || '{}'),
      }));

      res.json({ tools: parsed });
    } catch (error) {
      next(error);
    }
  });

  router.get('/permissions', requireAuth, requirePermission('read:repository'), (req, res, next) => {
    try {
      const serverId = queryString(req.query.server_id);
      const riskLevel = queryString(req.query.risk_level);
      const decision = queryString(req.query.decision);
      const q = queryString(req.query.q);
      const params: any[] = [];
      const filters: string[] = [];
      if (serverId) {
        filters.push('t.server_id = ?');
        params.push(serverId);
      }
      if (riskLevel) {
        filters.push('p.risk_level = ?');
        params.push(riskLevel);
      }
      if (decision) {
        filters.push('p.decision = ?');
        params.push(decision);
      }
      if (q) {
        const term = `%${String(q)}%`;
        filters.push('(t.name LIKE ? OR t.description LIKE ? OR s.name LIKE ? OR p.reason LIKE ?)');
        params.push(term, term, term, term);
      }
      const where = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';
      const permissions = db.prepare(`
        SELECT p.*, t.name as tool_name, t.server_id, t.description as tool_description, s.name as server_name
        FROM mcp_tool_permissions p
        JOIN mcp_tools t ON t.id = p.tool_id
        LEFT JOIN mcp_servers s ON s.id = t.server_id
        ${where}
        ORDER BY t.name ASC
      `).all(...params);
      res.json({ permissions: (permissions as Array<Record<string, unknown>>).map((row) => ({
        ...row,
        handler_role_check: row.server_id === 'djimitflo-runtime' && Object.hasOwn(runtimeHandlerChecks, String(row.tool_name))
          ? runtimeHandlerChecks[String(row.tool_name)] : null,
      })) });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/permissions/:toolId', requirePermission('manage:config'), (req, res, next) => {
    try {
      const { toolId } = req.params;
      const tool = db.prepare('SELECT * FROM mcp_tools WHERE id = ?').get(toolId) as any;
      if (!tool) {
        res.status(404).json({ message: 'MCP tool not found' });
        return;
      }
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO mcp_tool_permissions (id, tool_id, policy_id, decision, risk_level, reason, last_seen_at, metadata, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tool_id) DO UPDATE SET
          policy_id = excluded.policy_id,
          decision = excluded.decision,
          risk_level = excluded.risk_level,
          reason = excluded.reason,
          last_seen_at = excluded.last_seen_at,
          metadata = excluded.metadata,
          updated_at = excluded.updated_at
      `).run(
        `mcp-perm-${toolId}`,
        toolId,
        req.body.policy_id || null,
        req.body.decision || tool.permission,
        req.body.risk_level || tool.risk_level,
        req.body.reason || null,
        now,
        JSON.stringify(req.body.metadata || {}),
        now,
        now
      );
      db.prepare('UPDATE mcp_tools SET permission = ?, risk_level = ?, updated_at = ? WHERE id = ?').run(
        req.body.decision || tool.permission,
        req.body.risk_level || tool.risk_level,
        now,
        toolId
      );
      const permission = db.prepare('SELECT * FROM mcp_tool_permissions WHERE tool_id = ?').get(toolId);
      res.json({ permission });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
