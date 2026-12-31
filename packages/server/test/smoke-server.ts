// The smoke server runs outside Vitest. Give only the deterministic mock a
// current test fixture. Keep the real admission checks and server clock.
import { RUNTIME_ADMISSIONS } from '../src/execution/runtime-admission';

if (process.env.NODE_ENV !== 'test' || process.env.HOST !== '127.0.0.1') {
  throw new Error('Smoke fixture requires a local test server');
}
const mock = RUNTIME_ADMISSIONS.find((entry) => entry.runtime_id === 'mock');
if (!mock) throw new Error('Missing mock assessment');
mock.expires_at = new Date(Date.now() + 600_000).toISOString();
void import('../src/index.js');
