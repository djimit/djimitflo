import { useEffect, useState, type FormEvent } from 'react';
import { PlugZap, Circle } from 'lucide-react';
import type { MCPServer } from '@djimitflo/shared';
import { api, type MCPRefreshScope } from '../lib/api';
import { ACTION_PERMISSIONS as P, needsText, permissionError, useCan } from '../lib/permissions';
import { fmtDate, since } from '../lib/format';

type MCPServerView = MCPServer & {
  effective_status?: MCPServer['status'] | 'catalog' | 'stale' | 'policy_blocked';
  tool_count?: number;
  approval_gate_count?: number;
};

const STATUS_DOT: Record<string, string> = {
  running: 'bg-green-500',
  stopped: 'bg-gray-500',
  error: 'bg-red-500',
  unknown: 'bg-yellow-500',
  stale: 'bg-yellow-500',
  policy_blocked: 'bg-blue-500',
  catalog: 'bg-green-500',
};

const STATUS_LABEL: Record<string, string> = {
  running: 'text-green-400',
  stopped: 'text-gray-400',
  error: 'text-red-400',
  unknown: 'text-yellow-400',
  stale: 'text-yellow-400',
  policy_blocked: 'text-blue-400',
  catalog: 'text-green-400',
};

const STATUS_TEXT: Record<string, string> = {
  policy_blocked: 'Policy isolated',
  stale: 'Stale',
  catalog: 'Catalog synced',
};

// mcp_servers timestamps are ISO or SQLite datetime('now') ("YYYY-MM-DD HH:MM:SS", UTC without a zone)
const storedTime = (value: string) => {
  const ms = Date.parse(/[zZ]$|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(' ', 'T')}Z`);
  return Number.isFinite(ms) ? ms : null;
};

export function MCPPermissionsPage() {
  const canAdd = useCan(P.mcpCreateServer);
  const canRefresh = useCan(P.mcpRefreshServers);
  const [servers, setServers] = useState<MCPServerView[]>([]);
  const [permissions, setPermissions] = useState<Array<Record<string, unknown>>>([]);
  const [serverId, setServerId] = useState('');
  const [decision, setDecision] = useState('');
  const [riskLevel, setRiskLevel] = useState('');
  const [query, setQuery] = useState('');
  const [serversLoading, setServersLoading] = useState(true);
  const [permissionsLoading, setPermissionsLoading] = useState(true);
  const [showAddServer, setShowAddServer] = useState(false);
  const [newServerName, setNewServerName] = useState('');
  const [newServerUrl, setNewServerUrl] = useState('');
  const [newServerDescription, setNewServerDescription] = useState('');
  const [addServerError, setAddServerError] = useState<string | null>(null);
  const [addingServer, setAddingServer] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshScope, setRefreshScope] = useState<MCPRefreshScope | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [serversError, setServersError] = useState<string | null>(null);
  const [permissionsError, setPermissionsError] = useState<string | null>(null);
  // L6-08: opening the page only reads stored status; probing is the explicit Refresh status button.
  useEffect(() => {
    loadServers();
  }, []);

  function loadServers() {
    setServersLoading(true);
    setServersError(null);
    return api.getMCPServers()
      .then((serversResult) => {
        setServers(serversResult.servers);
      })
      .catch((error) => {
        setServersError(`Could not load MCP servers: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => setServersLoading(false));
  }

  function handleAddServer(event: FormEvent) {
    event.preventDefault();
    setAddServerError(null);
    setAddingServer(true);
    api.createMCPServer({ name: newServerName.trim(), description: newServerDescription.trim(), command: '', url: newServerUrl.trim() || undefined })
      .then(() => {
        setNewServerName('');
        setNewServerUrl('');
        setNewServerDescription('');
        setShowAddServer(false);
        return loadServers();
      })
      .catch((error) => {
        setAddServerError(error instanceof Error ? error.message : 'Failed to add server');
      })
      .finally(() => setAddingServer(false));
  }

  function probeServers() {
    setRefreshing(true);
    setRefreshError(null);
    api.refreshMCPServers()
      .then((result) => {
        setServers(result.servers);
        setRefreshScope(result.refresh);
      })
      .catch((error) => setRefreshError(permissionError(error, P.mcpRefreshServers, 'Refresh failed')))
      .finally(() => setRefreshing(false));
  }

  // Truth audit 2026-11-12: the runtime catalog is written only by the explicit djimitflo_sync_mcp_catalog MCP tool (not on
  // boot or deploy), so tools added to the MCP server since then are missing here. Say how old it is.
  const runtimeSync = servers.find((server) => server.id === 'djimitflo-runtime')?.last_ping_at;
  const runtimeSyncedAt = runtimeSync ? storedTime(runtimeSync) : null;
  const catalogAgeDays = runtimeSyncedAt === null ? null : Math.max(0, Math.floor((Date.now() - runtimeSyncedAt) / 86_400_000));

  const asOf = servers.map((server) => server.last_ping_at).filter((value): value is string => Boolean(value)).sort().pop();

  useEffect(() => {
    let current = true;
    setPermissionsLoading(true);
    setPermissionsError(null);
    api.getMCPPermissions({ serverId, decision, riskLevel, q: query.trim() })
      .then((permissionsResult) => {
        if (current) setPermissions(permissionsResult.permissions);
      })
      .catch((error) => {
        if (current) setPermissionsError(`Could not load MCP permissions: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => { if (current) setPermissionsLoading(false); });
    return () => { current = false; };
  }, [serverId, decision, riskLevel, query]);

  return (
    <div className="p-8 space-y-8">
      <div>
        <h1 className="text-3xl font-bold text-foreground">MCP Permissions</h1>
        <p className="text-foreground-secondary mt-2">
          MCP server status and catalogued tool decisions.
        </p>
        {/* AUTHZ-F7: verified 2026-10-22 — no live code path calls an external MCP tool and the djimitflo MCP server checks
            roles, not this table, so these decisions are a catalog. Do not read them as an enforced control. */}
        <p role="note" className="mt-3 text-sm text-foreground-secondary border border-border rounded-md px-3 py-2">
          Catalog only — not enforced. Djimitflo does not call external MCP tools, and its own MCP server checks user roles,
          not these decisions. &quot;Allowed&quot;, &quot;Requires approval&quot; and &quot;Denied&quot; are recorded here but gate no call.
        </p>
        {!serversLoading && !serversError && (
          <p data-testid="catalog-age" className={`mt-3 text-sm rounded-md px-3 py-2 border ${catalogAgeDays === null || catalogAgeDays >= 7 ? 'border-status-warning/40 bg-status-warning/10 text-status-warning' : 'border-border text-foreground-secondary'}`}>
            {catalogAgeDays === null ? 'Runtime tool catalog sync time unknown.' : `Runtime tool catalog last synced ${catalogAgeDays === 0 ? 'today' : `${catalogAgeDays} d ago`}.`}
            {' '}Preview missing tools with <code>djimitflo_sync_mcp_catalog</code> and <code>apply: false</code>.
            {' '}An operator with <code>manage:config</code> can apply the sync. Existing decisions are preserved.
          </p>
        )}
      </div>

      {/* MCP Servers */}
      <section className="space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold text-foreground">
            Servers
            <span className="ml-2 text-sm font-normal text-foreground-secondary">
              ({servers.length})
            </span>
          </h2>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={probeServers}
              disabled={!canRefresh || refreshing}
              title={canRefresh ? 'Probe every registered server URL now' : needsText(P.mcpRefreshServers)}
              className="text-sm px-3 py-1.5 rounded-md border border-border text-foreground-secondary hover:text-foreground hover:border-accent disabled:opacity-50"
            >
              Refresh status
            </button>
            <button
              type="button"
              onClick={() => setShowAddServer((value) => !value)}
              disabled={!canAdd}
              title={canAdd ? undefined : needsText(P.mcpCreateServer)}
              className="text-sm px-3 py-1.5 rounded-md border border-border text-foreground-secondary hover:text-foreground hover:border-accent"
            >
              {showAddServer ? 'Cancel' : 'Add server'}
            </button>
          </div>
        </div>

        <p className="text-xs text-foreground-tertiary">
          Stored status, as of {asOf ? `the latest recorded check (${fmtDate(asOf)})` : 'no recorded check'}. Opening this page does not probe.
        </p>
        {refreshScope && (
          <p className="text-xs text-foreground-secondary">
            Probed {refreshScope.probed.length} server{refreshScope.probed.length === 1 ? '' : 's'}, skipped {refreshScope.skipped.length}
            {refreshScope.skipped.length > 0 && ` (${refreshScope.skipped.map((entry) => `${entry.id}: ${entry.reason.replace('_', ' ')}`).join(', ')})`}
            {' '}at {new Date(refreshScope.refreshed_at).toLocaleTimeString()}.
          </p>
        )}
        {refreshError && <p className="text-xs text-red-400">{refreshError}</p>}

        {showAddServer && (
          <form onSubmit={handleAddServer} className="bg-background-secondary border border-border rounded-lg p-4 space-y-3">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <input
                required
                value={newServerName}
                onChange={(event) => setNewServerName(event.target.value)}
                placeholder="Name (e.g. my-tool-server)"
                className="bg-background border border-border rounded-md px-3 py-2 text-sm text-foreground placeholder:text-foreground-tertiary"
              />
              <input
                value={newServerUrl}
                onChange={(event) => setNewServerUrl(event.target.value)}
                placeholder="URL (optional)"
                className="bg-background border border-border rounded-md px-3 py-2 text-sm text-foreground placeholder:text-foreground-tertiary"
              />
            </div>
            <input
              required
              value={newServerDescription}
              onChange={(event) => setNewServerDescription(event.target.value)}
              placeholder="Description"
              className="w-full bg-background border border-border rounded-md px-3 py-2 text-sm text-foreground placeholder:text-foreground-tertiary"
            />
            {addServerError && <p className="text-xs text-red-400">{addServerError}</p>}
            <button
              type="submit"
              disabled={addingServer}
              className="text-sm px-3 py-1.5 rounded-md bg-accent text-white disabled:opacity-50"
            >
              {addingServer ? 'Adding…' : 'Add server'}
            </button>
          </form>
        )}

        {serversLoading ? (
          <div className="bg-background-secondary border border-border rounded-lg p-6 text-foreground-secondary text-sm">
            Loading…
          </div>
        ) : serversError ? (
          <p role="alert" className="text-sm text-status-error">{serversError}</p>
        ) : servers.length === 0 ? (
          <div className="bg-background-secondary border border-border rounded-lg p-8 text-center text-foreground-secondary text-sm">
            No MCP servers registered.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {servers.map((server) => {
              const status = server.effective_status || server.status;
              const dot = STATUS_DOT[status] ?? 'bg-gray-500';
              const label = STATUS_LABEL[status] ?? 'text-gray-400';
              return (
                <div
                  key={server.id}
                  className="bg-background-secondary border border-border rounded-lg p-4"
                >
                  <div className="flex items-start justify-between mb-2">
                    <div className="flex items-center gap-2">
                      <PlugZap className="w-4 h-4 text-accent shrink-0" />
                      <span className="text-sm font-semibold text-foreground truncate">
                        {server.name}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <span className={`w-2 h-2 rounded-full ${dot}`} />
                      <span className={`text-xs font-medium capitalize ${label}`}>
                        {STATUS_TEXT[status] || status}
                      </span>
                    </div>
                  </div>
                  {server.description && (
                    <p className="text-xs text-foreground-secondary mb-2 line-clamp-2">
                      {server.description}
                    </p>
                  )}
                  {server.url && (
                    <div className="text-xs text-foreground-tertiary truncate">{server.url}</div>
                  )}
                  {server.last_ping_at && status !== 'policy_blocked' && (
                    <div className="text-xs text-foreground-tertiary mt-1">
                      {status === 'catalog' ? 'Catalog synced' : 'Last probe'}: {fmtDate(server.last_ping_at)} ({since(server.last_ping_at)})
                    </div>
                  )}
                  <div className="text-xs text-foreground-tertiary mt-2">
                    Registered tools: {server.tool_count ?? 'unknown'}
                    <span className="mx-1">·</span>
                    Marked requires approval (not enforced): {server.approval_gate_count ?? 'unknown'}
                  </div>
                  {server.metadata?.catalog_only === true && (
                    <div className="text-xs text-foreground-tertiary mt-1">Service dependency — no direct MCP tools</div>
                  )}
                  {server.error_message && (
                    <div className={`mt-2 text-xs truncate ${status === 'policy_blocked' ? 'text-blue-400' : 'text-red-400'}`}>{server.error_message}</div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Tool Permissions */}
      <section className="space-y-4">
        <h2 className="text-lg font-semibold text-foreground">
          Tool Permissions
          <span className="ml-2 text-sm font-normal text-foreground-secondary">
            ({permissionsLoading || permissionsError ? '…' : permissions.length})
          </span>
        </h2>
        <div className="flex flex-wrap gap-3">
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search tools"
            className="bg-background-secondary border border-border rounded-md px-3 py-2 text-sm text-foreground placeholder:text-foreground-tertiary"
          />
          <select
            value={serverId}
            onChange={(event) => setServerId(event.target.value)}
            className="bg-background-secondary border border-border rounded-md px-3 py-2 text-sm text-foreground"
          >
            <option value="">All servers</option>
            {servers.map((server) => (
              <option key={server.id} value={server.id}>{server.name}</option>
            ))}
          </select>
          <select
            value={decision}
            onChange={(event) => setDecision(event.target.value)}
            className="bg-background-secondary border border-border rounded-md px-3 py-2 text-sm text-foreground"
          >
            <option value="">All decisions</option>
            <option value="allowed">Allowed</option>
            <option value="requires_approval">Requires approval</option>
            <option value="denied">Denied</option>
          </select>
          <select
            value={riskLevel}
            onChange={(event) => setRiskLevel(event.target.value)}
            className="bg-background-secondary border border-border rounded-md px-3 py-2 text-sm text-foreground"
          >
            <option value="">All risk levels</option>
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
            <option value="critical">Critical</option>
          </select>
        </div>

        {permissionsLoading ? (
          <div className="bg-background-secondary border border-border rounded-lg p-6 text-foreground-secondary text-sm">
            Loading…
          </div>
        ) : permissionsError ? (
          <p role="alert" className="text-sm text-status-error">{permissionsError}</p>
        ) : permissions.length === 0 ? (
          <div className="bg-background-secondary border border-border rounded-lg p-8 text-center">
            <Circle className="w-8 h-8 text-foreground-tertiary mx-auto mb-2" />
            <p className="text-foreground-secondary text-sm">
              {query.trim() || serverId || decision || riskLevel ? 'No catalogued decisions match these filters.' : 'No tool decisions have been catalogued.'}
            </p>
          </div>
        ) : (
          <div className="bg-background-secondary border border-border rounded-lg overflow-hidden">
            <table className="w-full text-sm">
              <thead className="bg-background-elevated text-left text-foreground-secondary">
                <tr>
                  <th className="px-4 py-3">Server</th>
                  <th className="px-4 py-3">Tool</th>
                  <th className="px-4 py-3">Catalog decision</th>
                  <th className="px-4 py-3">Bundled handler role check</th>
                  <th className="px-4 py-3">Risk</th>
                  <th className="px-4 py-3">Reason</th>
                </tr>
              </thead>
              <tbody>
                {permissions.map((permission) => (
                  <tr key={String(permission.id)} className="border-t border-border">
                    <td className="px-4 py-3 text-foreground-secondary">
                      {String(permission.server_name || permission.server_id || '-')}
                    </td>
                    <td className="px-4 py-3 text-foreground">
                      {String(permission.tool_name || permission.tool_id || 'Unknown')}
                    </td>
                    <td className="px-4 py-3 text-foreground-secondary">
                      {String(permission.decision || '-')}
                    </td>
                    <td className="px-4 py-3 text-foreground-secondary">
                      {String(permission.handler_role_check ?? 'Not catalogued')}
                    </td>
                    <td className="px-4 py-3 text-foreground-secondary">
                      {String(permission.risk_level || '-')}
                    </td>
                    <td className="px-4 py-3 text-foreground-secondary">
                      {String(permission.reason || '-')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
