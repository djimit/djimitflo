import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { PluginRegistryService } from '../services/plugin-registry-service';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import { createHash } from 'crypto';

let db: Database.Database;
let registry: PluginRegistryService;

function makeSignature(id: string, name: string, version: string, capabilities: string[]): string {
  const data = `${id}-${name}-${version}-${capabilities.join(',')}`;
  return createHash('sha256').update(data).digest('hex');
}

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(schema);
  runMigrations(db);
  registry = new PluginRegistryService(db);
});

afterEach(() => {
  db?.close();
});

describe('G51: Plugin Registry', () => {
  it('installs plugin with valid signature as inactive (quarantine first)', () => {
    const manifest = {
      id: 'test-plugin',
      name: 'Test Plugin',
      version: '1.0.0',
      capabilities: ['test-cap'],
      dependencies: [],
      permissions: ['spawn_runtime_worker'],
      signature: makeSignature('test-plugin', 'Test Plugin', '1.0.0', ['test-cap']),
      createdAt: new Date().toISOString(),
    };
    registry.installPlugin(manifest);
    // SECURITY: plugins are installed as inactive — explicit enable required
    expect(registry.getPluginStatus('test-plugin')).toBe('inactive');
    registry.enablePlugin('test-plugin');
    expect(registry.getPluginStatus('test-plugin')).toBe('active');
  });

  it('rejects plugin with invalid signature', () => {
    const manifest = {
      id: 'bad-plugin',
      name: 'Bad Plugin',
      version: '1.0.0',
      capabilities: ['bad-cap'],
      dependencies: [],
      permissions: [],
      signature: 'invalid-signature',
      createdAt: new Date().toISOString(),
    };
    expect(() => registry.installPlugin(manifest)).toThrow('Invalid plugin signature');
  });

  it('unloadPlugin sets status to inactive', () => {
    const manifest = {
      id: 'unload-plugin',
      name: 'Unload Plugin',
      version: '1.0.0',
      capabilities: ['unload-cap'],
      dependencies: [],
      permissions: [],
      signature: makeSignature('unload-plugin', 'Unload Plugin', '1.0.0', ['unload-cap']),
      createdAt: new Date().toISOString(),
    };
    registry.installPlugin(manifest);
    registry.unloadPlugin('unload-plugin');
    expect(registry.getPluginStatus('unload-plugin')).toBe('inactive');
  });

  it('loadPlugin sets status to active', () => {
    const manifest = {
      id: 'load-plugin',
      name: 'Load Plugin',
      version: '1.0.0',
      capabilities: ['load-cap'],
      dependencies: [],
      permissions: [],
      signature: makeSignature('load-plugin', 'Load Plugin', '1.0.0', ['load-cap']),
      createdAt: new Date().toISOString(),
    };
    registry.installPlugin(manifest);
    registry.unloadPlugin('load-plugin');
    registry.loadPlugin('load-plugin');
    expect(registry.getPluginStatus('load-plugin')).toBe('active');
  });

  it('listPlugins returns all plugins', () => {
    const m1 = { id: 'p1', name: 'P1', version: '1.0', capabilities: ['c1'], dependencies: [], permissions: [], signature: makeSignature('p1', 'P1', '1.0', ['c1']), createdAt: '' };
    const m2 = { id: 'p2', name: 'P2', version: '1.0', capabilities: ['c2'], dependencies: [], permissions: [], signature: makeSignature('p2', 'P2', '1.0', ['c2']), createdAt: '' };
    registry.installPlugin(m1);
    registry.installPlugin(m2);
    const plugins = registry.listPlugins();
    expect(plugins.length).toBe(2);
  });

  it('getPlugin returns plugin details', () => {
    const manifest = {
      id: 'detail-plugin',
      name: 'Detail Plugin',
      version: '2.0.0',
      capabilities: ['detail-cap'],
      dependencies: [],
      permissions: ['spawn_runtime_worker'],
      signature: makeSignature('detail-plugin', 'Detail Plugin', '2.0.0', ['detail-cap']),
      createdAt: new Date().toISOString(),
    };
    registry.installPlugin(manifest);
    const plugin = registry.getPlugin('detail-plugin');
    expect(plugin).not.toBeNull();
    expect(plugin!.name).toBe('Detail Plugin');
    expect(plugin!.version).toBe('2.0.0');
  });

  it('getPluginStatus returns error for unknown', () => {
    expect(registry.getPluginStatus('nonexistent')).toBe('error');
  });

  it('rejects ed25519 signature without trusted keys configured', () => {
    const manifest = {
      id: 'ed25519-plugin',
      name: 'Ed25519 Plugin',
      version: '1.0.0',
      capabilities: ['ed-cap'],
      dependencies: [],
      permissions: [],
      signature: 'ed25519:abc123',
      createdAt: '',
    };
    // SECURITY: bare ed25519: prefix without trusted keys must be rejected
    expect(() => registry.installPlugin(manifest)).toThrow('Invalid plugin signature');
  });

  it('installPlugin creates capabilities in swarm_capabilities', () => {
    const manifest = {
      id: 'cap-plugin',
      name: 'Cap Plugin',
      version: '1.0.0',
      capabilities: ['new-cap-1', 'new-cap-2'],
      dependencies: [],
      permissions: [],
      signature: makeSignature('cap-plugin', 'Cap Plugin', '1.0.0', ['new-cap-1', 'new-cap-2']),
      createdAt: new Date().toISOString(),
    };
    registry.installPlugin(manifest);
    const cap = db.prepare("SELECT id FROM swarm_capabilities WHERE id = 'new-cap-1'").get();
    expect(cap).toBeDefined();
  });

  it('installPlugin persists plugin row to DB as disabled with timestamps', () => {
    const manifest = {
      id: 'persist-plugin',
      name: 'Persist Plugin',
      version: '3.1.0',
      capabilities: [],
      dependencies: [],
      permissions: [],
      signature: makeSignature('persist-plugin', 'Persist Plugin', '3.1.0', []),
      createdAt: new Date().toISOString(),
    };
    registry.installPlugin(manifest);
    const row = db.prepare("SELECT name, version, enabled, installed_at, updated_at FROM plugins WHERE id = 'persist-plugin'").get() as {
      name: string; version: string; enabled: number; installed_at: string; updated_at: string;
    };
    expect(row.name).toBe('Persist Plugin');
    expect(row.version).toBe('3.1.0');
    expect(row.enabled).toBe(0);
    expect(row.installed_at).toBeTruthy();
    expect(row.updated_at).toBeTruthy();
    const plugin = registry.getPlugin('persist-plugin')!;
    expect(plugin.installedAt).toBeTruthy();
    expect(plugin.enabled).toBe(false);
  });

  it('installPlugin without capabilities does not create swarm_capabilities rows', () => {
    const manifest = {
      id: 'nocap-plugin',
      name: 'NoCap Plugin',
      version: '1.0.0',
      capabilities: [],
      dependencies: [],
      permissions: [],
      signature: makeSignature('nocap-plugin', 'NoCap Plugin', '1.0.0', []),
      createdAt: new Date().toISOString(),
    };
    registry.installPlugin(manifest);
    const count = db.prepare("SELECT COUNT(*) AS n FROM swarm_capabilities WHERE owner = 'nocap-plugin'").get() as { n: number };
    expect(count.n).toBe(0);
  });

  it('installPlugin rejects manifest missing signature', () => {
    const manifest = {
      id: 'nosig-plugin',
      name: 'NoSig Plugin',
      version: '1.0.0',
      capabilities: [],
      dependencies: [],
      permissions: [],
      createdAt: new Date().toISOString(),
    };
    expect(() => registry.installPlugin(manifest as never)).toThrow('missing signature');
  });

  it('installPlugin rejects hash signature that does not match canonical data', () => {
    const manifest = {
      id: 'mismatch-plugin',
      name: 'Mismatch Plugin',
      version: '1.0.0',
      capabilities: ['mcap'],
      dependencies: [],
      permissions: [],
      signature: createHash('sha256').update('wrong-data').digest('hex'),
      createdAt: new Date().toISOString(),
    };
    expect(() => registry.installPlugin(manifest)).toThrow('hash mismatch');
  });

  it('rejects ed25519 signature with trusted keys configured but no matching key', () => {
    const { generateKeyPairSync } = require('crypto');
    const { publicKey } = generateKeyPairSync('ed25519');
    const pubDer = publicKey.export({ type: 'spki', format: 'der' }).toString('hex');
    process.env.PLUGIN_TRUST_KEYS = pubDer;
    const manifest = {
      id: 'ed-bad-plugin',
      name: 'EdBad Plugin',
      version: '1.0.0',
      capabilities: ['ed-bad-cap'],
      dependencies: [],
      permissions: [],
      signature: 'ed25519:' + '00'.repeat(64),
      createdAt: new Date().toISOString(),
    };
    expect(() => registry.installPlugin(manifest)).toThrow(/does not match any trusted key/);
    delete process.env.PLUGIN_TRUST_KEYS;
  });

  it('enablePlugin returns false for unknown plugin', () => {
    expect(registry.enablePlugin('does-not-exist')).toBe(false);
  });

  it('enablePlugin returns true for known plugin and updates DB', () => {
    const manifest = {
      id: 'enable-plugin',
      name: 'Enable Plugin',
      version: '1.0.0',
      capabilities: [],
      dependencies: [],
      permissions: [],
      signature: makeSignature('enable-plugin', 'Enable Plugin', '1.0.0', []),
      createdAt: new Date().toISOString(),
    };
    registry.installPlugin(manifest);
    expect(registry.enablePlugin('enable-plugin')).toBe(true);
    const row = db.prepare("SELECT enabled FROM plugins WHERE id = 'enable-plugin'").get() as { enabled: number };
    expect(row.enabled).toBe(1);
    expect(registry.getPlugin('enable-plugin')!.enabled).toBe(true);
  });

  it('disablePlugin returns false for unknown plugin', () => {
    expect(registry.disablePlugin('does-not-exist')).toBe(false);
  });

  it('disablePlugin sets status to inactive and updates DB', () => {
    const manifest = {
      id: 'disable-plugin',
      name: 'Disable Plugin',
      version: '1.0.0',
      capabilities: [],
      dependencies: [],
      permissions: [],
      signature: makeSignature('disable-plugin', 'Disable Plugin', '1.0.0', []),
      createdAt: new Date().toISOString(),
    };
    registry.installPlugin(manifest);
    registry.enablePlugin('disable-plugin');
    expect(registry.disablePlugin('disable-plugin')).toBe(true);
    expect(registry.getPluginStatus('disable-plugin')).toBe('inactive');
    const row = db.prepare("SELECT enabled FROM plugins WHERE id = 'disable-plugin'").get() as { enabled: number };
    expect(row.enabled).toBe(0);
    expect(registry.getPlugin('disable-plugin')!.enabled).toBe(false);
  });

  it('unloadPlugin and loadPlugin are no-ops for unknown plugin', () => {
    expect(() => registry.unloadPlugin('unknown')).not.toThrow();
    expect(() => registry.loadPlugin('unknown')).not.toThrow();
  });

  it('loadPlugin sets DB enabled to 1', () => {
    const manifest = {
      id: 'lp-plugin',
      name: 'LP Plugin',
      version: '1.0.0',
      capabilities: [],
      dependencies: [],
      permissions: [],
      signature: makeSignature('lp-plugin', 'LP Plugin', '1.0.0', []),
      createdAt: new Date().toISOString(),
    };
    registry.installPlugin(manifest);
    registry.unloadPlugin('lp-plugin');
    registry.loadPlugin('lp-plugin');
    const row = db.prepare("SELECT enabled FROM plugins WHERE id = 'lp-plugin'").get() as { enabled: number };
    expect(row.enabled).toBe(1);
  });

  it('getPlugin returns null for unknown id', () => {
    expect(registry.getPlugin('missing')).toBeNull();
  });

  it('getHooksForEvent returns empty array for unregistered event', () => {
    expect(registry.getHooksForEvent('no-such-event')).toEqual([]);
  });

  it('getPluginTools returns empty array when no tools registered', () => {
    expect(registry.getPluginTools()).toEqual([]);
  });

  it('getStats reports counts after installs and enable/disable', () => {
    const m1 = {
      id: 's1', name: 'S1', version: '1.0', capabilities: [], dependencies: [], permissions: [],
      signature: makeSignature('s1', 'S1', '1.0', []), createdAt: '',
    };
    const m2 = {
      id: 's2', name: 'S2', version: '1.0', capabilities: [], dependencies: [], permissions: [],
      signature: makeSignature('s2', 'S2', '1.0', []), createdAt: '',
    };
    registry.installPlugin(m1);
    registry.installPlugin(m2);
    let stats = registry.getStats();
    expect(stats.totalPlugins).toBe(2);
    expect(stats.enabledPlugins).toBe(0);
    expect(stats.totalHooks).toBe(0);
    expect(stats.totalTools).toBe(0);
    registry.enablePlugin('s1');
    stats = registry.getStats();
    expect(stats.enabledPlugins).toBe(1);
    registry.disablePlugin('s1');
    stats = registry.getStats();
    expect(stats.enabledPlugins).toBe(0);
  });
});
