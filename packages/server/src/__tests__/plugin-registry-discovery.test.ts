import Database from 'better-sqlite3';
import { it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

it('discovers two quarantined plugins sharing a hook and keeps activation scoped to one id', async () => {
  const root = mkdtempSync(join(tmpdir(), 'registry-fixture-'));
  const db = new Database(':memory:');
  vi.stubEnv('DJIMFLO_PLUGINS_DIR', root);
  vi.resetModules();
  try {
    mkdirSync(join(root, 'empty'));
    writeFileSync(join(root, 'ignored.txt'), 'ignored');
    for (const id of ['one', 'two']) {
      mkdirSync(join(root, id));
      writeFileSync(join(root, id, 'plugin.json'), JSON.stringify({
        id: 'ignored', name: id, version: '1', enabled: true, description: 'fixture', author: 'test', license: 'MIT', hooks: ['start'], tools: ['read'],
      }));
    }
    const { PluginRegistryService: Registry } = await import('../services/plugin-registry-service');
    const r = new Registry(db);
    expect(r.getStats()).toEqual({ totalPlugins: 2, totalHooks: 2, totalTools: 2, enabledPlugins: 0 });
    expect(r.getPlugin('one')).toMatchObject({ enabled: false, installedAt: expect.any(String) });
    expect(r.getPlugin('ignored')).toBeNull();
    expect(r.getHooksForEvent('start').map(h => h.name).sort()).toEqual(['one:start', 'two:start']);
    expect(r.getHooksForEvent('other')).toEqual([]);
    expect(r.getPluginTools().map(t => t.pluginId).sort()).toEqual(['one', 'two']);
    expect(r.enablePlugin('missing')).toBe(false);
    expect(r.disablePlugin('missing')).toBe(false);
    const enabled = () => db.prepare('SELECT id FROM plugins WHERE enabled=1').all();
    expect(db.prepare('SELECT id, enabled FROM plugins ORDER BY id').all()).toEqual([
      { id: 'one', enabled: 0 }, { id: 'two', enabled: 0 },
    ]);
    expect(r.enablePlugin('one')).toBe(true);
    expect(enabled()).toEqual([{ id: 'one' }]);
    expect(r.getStats().enabledPlugins).toBe(1);
    expect(r.disablePlugin('one')).toBe(true);
    expect(r.getPluginStatus('one')).toBe('inactive');
    expect(enabled()).toEqual([]);
  } finally {
    db.close();
    vi.unstubAllEnvs();
    vi.resetModules();
    rmSync(root, { recursive: true, force: true });
  }
});
