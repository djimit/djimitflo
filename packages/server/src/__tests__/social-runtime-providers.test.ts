import { tmpdir } from 'os';
import { describe, expect, it } from 'vitest';
import { chat, DEFAULT_MODELS, isRuntimeConfigured, parseResidentRuntimes, parseRuntimeSpec, providerEnvFromEnv } from '../services/social-runtime-providers';

const env = providerEnvFromEnv({
  OLLAMA_URL: 'http://ollama.test/', ANTHROPIC_API_KEY: 'a-key', OPENAI_API_KEY: 'o-key', GEMINI_API_KEY: 'g-key', OPENROUTER_API_KEY: 'r-key',
});

function fakeFetch(body: unknown, capture: { url?: string; init?: RequestInit } = {}): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    capture.url = String(url);
    capture.init = init;
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
}

function errorFetch(body: unknown, status = 400): typeof fetch {
  return (async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch;
}

describe('social runtime providers', () => {
  it('parses runtime specs and per-resident overrides', () => {
    const fallback = { runtime: 'ollama' as const, model: 'qwen2.5:3b' };
    expect(parseRuntimeSpec('anthropic:claude-opus-5', fallback)).toEqual({ runtime: 'anthropic', model: 'claude-opus-5' });
    expect(parseRuntimeSpec('anthropic', fallback)).toEqual({ runtime: 'ollama', model: 'anthropic' });
    expect(parseRuntimeSpec('ollama:qwen2.5:14b', fallback)).toEqual({ runtime: 'ollama', model: 'qwen2.5:14b' });
    expect(parseRuntimeSpec('gemini:', fallback)).toEqual({ runtime: 'gemini', model: DEFAULT_MODELS.gemini });
    const residents = parseResidentRuntimes('commons-scout=anthropic:claude-opus-5, commons-muse=gemini:gemini-2.5-flash,broken', fallback);
    expect([...residents.entries()]).toEqual([
      ['commons-scout', { runtime: 'anthropic', model: 'claude-opus-5' }],
      ['commons-muse', { runtime: 'gemini', model: 'gemini-2.5-flash' }],
    ]);
  });

  it('knows which runtimes have credentials', () => {
    expect(isRuntimeConfigured({ runtime: 'anthropic', model: 'x' }, env)).toBe(true);
    expect(isRuntimeConfigured({ runtime: 'anthropic', model: 'x' }, providerEnvFromEnv({}))).toBe(false);
    expect(env.compatibleBaseUrl).toBe('https://openrouter.ai/api/v1');
    expect(env.ollamaUrl).toBe('http://ollama.test');
  });

  it('shapes the Anthropic Messages request and reads text blocks and usage', async () => {
    const capture: { url?: string; init?: RequestInit } = {};
    const result = await chat({ runtime: 'anthropic', model: 'claude-opus-5' }, env, 'sys', 'hi', undefined,
      fakeFetch({ id: 'msg_1', stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '{"answer":"a"}' }], usage: { input_tokens: 10, output_tokens: 5 } }, capture));
    expect(capture.url).toBe('https://api.anthropic.com/v1/messages');
    const headers = capture.init?.headers as Record<string, string>;
    expect(headers['x-api-key']).toBe('a-key');
    expect(headers['anthropic-version']).toBe('2023-06-01');
    const body = JSON.parse(String(capture.init?.body));
    expect(body).toMatchObject({ model: 'claude-opus-5', system: 'sys', fallbacks: 'default', messages: [{ role: 'user', content: 'hi' }] });
    expect(body.thinking).toBeUndefined();
    expect(result).toEqual({ content: '{"answer":"a"}', run_id: 'msg_1', usage: { input_tokens: 10, output_tokens: 5 } });
  });

  it('treats an Anthropic refusal as a failure instead of a reply', async () => {
    await expect(chat({ runtime: 'anthropic', model: 'claude-opus-5' }, env, 'sys', 'hi', undefined,
      fakeFetch({ id: 'msg_2', stop_reason: 'refusal', content: [], usage: {} }))).rejects.toThrow('SOCIAL_RUNTIME_ANTHROPIC_REFUSAL');
  });

  it('uses JSON mode for OpenAI-style and Gemini endpoints', async () => {
    const openai: { url?: string; init?: RequestInit } = {};
    const viaOpenai = await chat({ runtime: 'openai', model: 'gpt-5' }, env, 'sys', 'hi', undefined,
      fakeFetch({ id: 'chatcmpl-1', choices: [{ message: { content: '{"answer":"o"}' } }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }, openai));
    expect(openai.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(JSON.parse(String(openai.init?.body)).response_format).toEqual({ type: 'json_object' });
    expect((openai.init?.headers as Record<string, string>).Authorization).toBe('Bearer o-key');
    expect(viaOpenai.content).toBe('{"answer":"o"}');

    const compat: { url?: string; init?: RequestInit } = {};
    await chat({ runtime: 'openai-compatible', model: 'openai/gpt-5' }, env, 'sys', 'hi', undefined, fakeFetch({ choices: [{ message: { content: '{}' } }] }, compat));
    expect(compat.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect((compat.init?.headers as Record<string, string>).Authorization).toBe('Bearer r-key');

    const gemini: { url?: string; init?: RequestInit } = {};
    const viaGemini = await chat({ runtime: 'gemini', model: 'gemini-2.5-flash' }, env, 'sys', 'hi', undefined,
      fakeFetch({ responseId: 'r1', candidates: [{ content: { parts: [{ text: '{"answer":"g"}' }] } }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 3 } }, gemini));
    expect(gemini.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
    expect((gemini.init?.headers as Record<string, string>)['x-goog-api-key']).toBe('g-key');
    expect(JSON.parse(String(gemini.init?.body)).generationConfig.responseMimeType).toBe('application/json');
    expect(viaGemini).toEqual({ content: '{"answer":"g"}', run_id: 'r1', usage: { promptTokenCount: 4, candidatesTokenCount: 3 } });
  });

  it('disables hidden thinking on Ollama and honours a caller-supplied output budget', async () => {
    const capture: { url?: string; init?: RequestInit } = {};
    await chat({ runtime: 'ollama', model: 'qwen3.5:cloud' }, env, 'sys', 'ask', undefined, fakeFetch({ message: { content: '{}' } }, capture), undefined, { maxTokens: 4096 });
    const body = JSON.parse(String(capture.init?.body));
    expect(body.think).toBe(false);
    expect(body.options.num_predict).toBe(4096);
    await chat({ runtime: 'ollama', model: 'qwen2.5:3b' }, env, 'sys', 'ask', undefined, fakeFetch({ message: { content: '{}' } }, capture));
    expect(JSON.parse(String(capture.init?.body)).options.num_predict).toBe(700);
  });

  it('surfaces HTTP failures with the provider name', async () => {
    const failing = (async () => new Response('nope', { status: 429 })) as unknown as typeof fetch;
    await expect(chat({ runtime: 'ollama', model: 'm' }, env, 's', 'p', undefined, failing)).rejects.toThrow('SOCIAL_RUNTIME_OLLAMA_HTTP_429');
  });

  it('falls back on defaults and strips all trailing slashes from URLs', () => {
    const e = providerEnvFromEnv({
      OLLAMA_URL: 'http://ollama.test//', ANTHROPIC_BASE_URL: 'https://api.anthropic.com/',
      GEMINI_API_KEY: 'g', SOCIAL_COMPAT_API_KEY: 'compat-key', SOCIAL_COMPAT_BASE_URL: 'http://compat/v1/',
    });
    expect(e.ollamaUrl).toBe('http://ollama.test');
    expect(e.anthropicBaseUrl).toBe('https://api.anthropic.com');
    expect(e.compatibleApiKey).toBe('compat-key');
    expect(e.compatibleBaseUrl).toBe('http://compat/v1');
    expect(e.geminiApiKey).toBe('g');
    expect(providerEnvFromEnv({ GOOGLE_API_KEY: 'goog' }).geminiApiKey).toBe('goog');
    const lit = providerEnvFromEnv({ LITELLM_API_KEY: 'lit', LITELLM_URL: 'http://lit:4000/v1' });
    expect(lit.compatibleApiKey).toBe('lit');
    expect(lit.compatibleBaseUrl).toBe('http://lit:4000/v1');
    const def = providerEnvFromEnv({});
    expect(def.ollamaUrl).toBe('http://127.0.0.1:11434');
    expect(def.openaiBaseUrl).toBe('https://api.openai.com/v1');
    expect(def.geminiBaseUrl).toBe('https://generativelanguage.googleapis.com/v1beta');
    expect(def.compatibleBaseUrl).toBe('http://127.0.0.1:4000/v1');
    expect(def.cliBins['claude-cli']).toBe('claude');
    expect(def.cliBins['codex-cli']).toBe('codex');
    expect(def.cliBins['gemini-cli']).toBe('gemini');
    expect(def.cliCwd).toBe(tmpdir());
    expect(def.cliPreferSubscription).toBe(true);
    expect(providerEnvFromEnv({ SOCIAL_CLI_PREFER_SUBSCRIPTION: '0' }).cliPreferSubscription).toBe(false);
  });

  it('reports configured status for every runtime kind with fall-through sensitivity', () => {
    const full = providerEnvFromEnv({
      OLLAMA_URL: 'http://x', ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o', GEMINI_API_KEY: 'g',
      SOCIAL_COMPAT_BASE_URL: 'http://c/v1',
    });
    expect(isRuntimeConfigured({ runtime: 'ollama', model: 'x' }, full)).toBe(true);
    expect(isRuntimeConfigured({ runtime: 'anthropic', model: 'x' }, full)).toBe(true);
    expect(isRuntimeConfigured({ runtime: 'openai', model: 'x' }, full)).toBe(true);
    expect(isRuntimeConfigured({ runtime: 'gemini', model: 'x' }, full)).toBe(true);
    expect(isRuntimeConfigured({ runtime: 'openai-compatible', model: 'x' }, full)).toBe(true);
    expect(isRuntimeConfigured({ runtime: 'anthropic', model: 'x' }, providerEnvFromEnv({ ANTHROPIC_API_KEY: 'a' }))).toBe(true);
    expect(isRuntimeConfigured({ runtime: 'openai', model: 'x' }, providerEnvFromEnv({ OPENAI_API_KEY: 'o' }))).toBe(true);
    expect(isRuntimeConfigured({ runtime: 'ollama', model: 'x' }, providerEnvFromEnv({}))).toBe(true);
    expect(isRuntimeConfigured({ runtime: 'openai', model: 'x' }, providerEnvFromEnv({}))).toBe(false);
    expect(isRuntimeConfigured({ runtime: 'gemini', model: 'x' }, providerEnvFromEnv({}))).toBe(false);
    expect(isRuntimeConfigured({ runtime: 'openai-compatible', model: 'x' }, providerEnvFromEnv({ CLAUDE_BIN_PATH: 'missing' }))).toBe(true);
    expect(isRuntimeConfigured({ runtime: 'unknown' as any, model: 'x' }, full)).toBe(false);
  });

  it('parses empty and whitespace-only specs as fallback', () => {
    const fallback = { runtime: 'ollama' as const, model: 'qwen2.5:3b' };
    expect(parseRuntimeSpec('', fallback)).toEqual(fallback);
    expect(parseRuntimeSpec('   ', fallback)).toEqual(fallback);
    expect(parseRuntimeSpec(undefined, fallback)).toEqual(fallback);
  });

  it('reads Ollama content, run_id and numeric usage while filtering non-numbers', async () => {
    const result = await chat({ runtime: 'ollama', model: 'm' }, env, 'sys', 'ask', undefined,
      fakeFetch({ message: { content: '{"a":1}' }, created_at: '2026-01-01', prompt_eval_count: 5, eval_count: 3, total_duration: 1000, junk: 'no' }));
    expect(result).toEqual({ content: '{"a":1}', run_id: '2026-01-01', usage: { prompt_eval_count: 5, eval_count: 3, total_duration: 1000 } });
  });

  it('surfaces provider error reasons from JSON error bodies', async () => {
    await expect(chat({ runtime: 'anthropic', model: 'm' }, env, 's', 'p', undefined, errorFetch({ error: 'rate limited' }))).rejects.toThrow('SOCIAL_RUNTIME_ANTHROPIC_HTTP_400: rate limited');
    await expect(chat({ runtime: 'anthropic', model: 'm' }, env, 's', 'p', undefined, errorFetch({ error: { message: 'invalid model' } }))).rejects.toThrow('SOCIAL_RUNTIME_ANTHROPIC_HTTP_400: invalid model');
    await expect(chat({ runtime: 'openai', model: 'm' }, env, 's', 'p', undefined, errorFetch({ error: { message: 'quota exceeded' } }))).rejects.toThrow('SOCIAL_RUNTIME_OPENAI_HTTP_400: quota exceeded');
    await expect(chat({ runtime: 'openai-compatible', model: 'm' }, env, 's', 'p', undefined, errorFetch({ error: 'bad' }))).rejects.toThrow('SOCIAL_RUNTIME_OPENAI_COMPATIBLE_HTTP_400: bad');
  });

  it('reads OpenAI array content and empty content', async () => {
    const arr = await chat({ runtime: 'openai', model: 'gpt-5' }, env, 'sys', 'hi', undefined,
      fakeFetch({ id: 'x', choices: [{ message: { content: [{ text: 'part1' }, { text: 'part2' }] } }] }));
    expect(arr.content).toBe('part1part2');
    expect(arr.run_id).toBe('x');
    const empty = await chat({ runtime: 'openai', model: 'gpt-5' }, env, 'sys', 'hi', undefined,
      fakeFetch({ id: 'y', choices: [{ message: {} }] }));
    expect(empty.content).toBe('');
    expect(empty.run_id).toBe('y');
  });

  it('handles empty Gemini candidates and reads responseId', async () => {
    const r = await chat({ runtime: 'gemini', model: 'm' }, env, 'sys', 'hi', undefined,
      fakeFetch({ responseId: 'r2', candidates: [] }));
    expect(r).toEqual({ content: '', run_id: 'r2', usage: {} });
  });

  it('throws SOCIAL_RUNTIME_UNKNOWN for an unrecognised runtime', async () => {
    await expect(chat({ runtime: 'unknown' as any, model: 'm' }, env, 's', 'p')).rejects.toThrow('SOCIAL_RUNTIME_UNKNOWN');
  });
});

describe('subscription CLI runtimes (claude-cli, codex-cli, gemini-cli)', async () => {
  const { CLI_KINDS, PROVIDER_KINDS, cliArgs, cliAvailable, parseCliOutput } = await import('../services/social-runtime-providers');
  const { EventEmitter } = await import('events');

  function fakeSpawn(stdout: string, code = 0, capture: { bin?: string; args?: string[]; env?: NodeJS.ProcessEnv } = {}) {
    return ((bin: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
      capture.bin = bin; capture.args = args; capture.env = options.env;
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      setImmediate(() => { child.stdout.emit('data', Buffer.from(stdout)); child.emit('close', code); });
      return child;
    }) as unknown as typeof import('child_process').spawn;
  }

  it('is a provider kind with headless, tool-free, ephemeral argv per CLI', () => {
    expect(PROVIDER_KINDS).toEqual(expect.arrayContaining(CLI_KINDS));
    expect(parseRuntimeSpec('codex-cli:', { runtime: 'ollama', model: 'x' })).toEqual({ runtime: 'codex-cli', model: '' });
    expect(cliArgs('claude-cli', 'sonnet', 'SYS', 'ASK', '/w')).toEqual(['-p', 'ASK', '--output-format', 'json', '--bare', '--no-session-persistence', '--tools', '', '--system-prompt', 'SYS', '--model', 'sonnet']);
    expect(cliArgs('codex-cli', '', 'SYS', 'ASK', '/w')).toEqual(['exec', '--json', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only', '-C', '/w', 'SYSTEM INSTRUCTIONS:\nSYS\n\nTASK:\nASK']);
    expect(cliArgs('gemini-cli', 'gemini-2.5-flash', 'SYS', 'ASK', '/w')).toEqual(['-p', 'SYSTEM INSTRUCTIONS:\nSYS\n\nTASK:\nASK', '-o', 'json', '-m', 'gemini-2.5-flash']);
    const probe = ((bin: string) => ({ status: bin === 'present' ? 0 : 1, error: bin === 'missing' ? new Error('ENOENT') : undefined })) as unknown as typeof import('child_process').spawnSync;
    expect(cliAvailable('present', probe)).toBe(true);
    expect(cliAvailable('missing', probe)).toBe(false);
  });

  it('parses the real output shapes of each CLI and surfaces their errors', () => {
    const codex = ['{"type":"thread.started","thread_id":"t-1"}', '{"type":"item.completed","item":{"type":"error","message":"mcp auth"}}', '{"type":"item.completed","item":{"type":"agent_message","text":"{\\"ok\\":true}"}}', '{"type":"turn.completed","usage":{"input_tokens":25,"output_tokens":14}}'].join('\n');
    expect(parseCliOutput('codex-cli', codex)).toEqual({ content: '{"ok":true}', run_id: 't-1', usage: { input_tokens: 25, output_tokens: 14 } });
    expect(() => parseCliOutput('codex-cli', '{"type":"turn.started"}')).toThrow('SOCIAL_RUNTIME_CODEX_CLI_ERROR: no agent_message');
    const claude = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '{"ok":true}', session_id: 's-1', total_cost_usd: 0.01, usage: { input_tokens: 3, output_tokens: 5, iterations: [] } });
    expect(parseCliOutput('claude-cli', claude)).toEqual({ content: '{"ok":true}', run_id: 's-1', usage: { input_tokens: 3, output_tokens: 5, total_cost_usd: 0.01 } });
    expect(() => parseCliOutput('claude-cli', JSON.stringify({ type: 'result', is_error: true, result: 'Not logged in · Please run /login' }))).toThrow('SOCIAL_RUNTIME_CLAUDE_CLI_ERROR: Not logged in');
    expect(() => parseCliOutput('claude-cli', JSON.stringify({ type: 'result', is_error: true, result: 'API Error: 400 You have reached your specified API usage limits.' }))).toThrow('usage limits');
    const gemini = JSON.stringify({ response: '{"ok":true}', stats: { models: { 'gemini-2.5-flash': { tokens: { prompt: 10, candidates: 4, total: 14 } } } } });
    expect(parseCliOutput('gemini-cli', gemini)).toEqual({ content: '{"ok":true}', run_id: '', usage: { prompt: 10, candidates: 4, total: 14 } });
    expect(() => parseCliOutput('gemini-cli', JSON.stringify({ error: { message: 'IneligibleTierError' } }))).toThrow('IneligibleTierError');
  });

  it('runs the CLI without stdin or the Anthropic API key so the subscription seat answers', async () => {
    const capture: { bin?: string; args?: string[]; env?: NodeJS.ProcessEnv } = {};
    const cliEnv = providerEnvFromEnv({ CLAUDE_BIN_PATH: '/opt/claude', SOCIAL_CLI_CWD: '/tmp/commons' });
    process.env.ANTHROPIC_API_KEY = 'must-not-leak';
    const stdout = JSON.stringify({ type: 'result', is_error: false, result: '{"reply":"hi"}', session_id: 's-9', usage: { output_tokens: 2 } });
    const result = await chat({ runtime: 'claude-cli', model: 'sonnet' }, cliEnv, 'SYS', 'ASK', undefined, fetch, fakeSpawn(stdout, 0, capture));
    expect(result).toEqual({ content: '{"reply":"hi"}', run_id: 's-9', usage: { output_tokens: 2, total_cost_usd: 0 } });
    expect(capture.bin).toBe('/opt/claude');
    expect(capture.args).toContain('--no-session-persistence');
    expect(capture.env?.ANTHROPIC_API_KEY).toBeUndefined();
    delete process.env.ANTHROPIC_API_KEY;
    await expect(chat({ runtime: 'codex-cli', model: '' }, cliEnv, 'SYS', 'ASK', undefined, fetch, fakeSpawn('', 2))).rejects.toThrow('SOCIAL_RUNTIME_CODEX_CLI_EXIT_2');
  });

  it('caches CLI availability per binary for the process lifetime', () => {
    let calls = 0;
    const probe = (() => { calls++; return { status: 0 }; }) as unknown as typeof import('child_process').spawnSync;
    const bin = 'cache-probe-bin';
    expect(cliAvailable(bin, probe)).toBe(true);
    expect(cliAvailable(bin, probe)).toBe(true);
    expect(calls).toBe(1);
    const failNoError = (() => ({ status: 1 })) as unknown as typeof import('child_process').spawnSync;
    expect(cliAvailable('no-err-fail', failNoError)).toBe(false);
  });

  it('skips non-JSON and whitespace-prefixed lines in codex JSONL output', () => {
    const codex = [
      'some non-json log line',
      '  {"type":"thread.started","thread_id":"t-2"}',
      '{"type":"item.completed","item":{"type":"agent_message","text":"{\\"ok\\":true}"}}',
      '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}',
    ].join('\n');
    expect(parseCliOutput('codex-cli', codex)).toEqual({ content: '{"ok":true}', run_id: 't-2', usage: { input_tokens: 1, output_tokens: 1 } });
  });

  it('resolves codex-cli on non-zero exit when agent_message is present', async () => {
    const cliEnv = providerEnvFromEnv({ CODEX_BIN_PATH: '/opt/codex' });
    const stdout = '{"type":"item.completed","item":{"type":"agent_message","text":"partial"}}';
    const r = await chat({ runtime: 'codex-cli', model: '' }, cliEnv, 'SYS', 'ASK', undefined, fetch, fakeSpawn(stdout, 1));
    expect(r.content).toBe('partial');
  });

  it('keeps the Anthropic API key for non-claude CLI runtimes', async () => {
    process.env.ANTHROPIC_API_KEY = 'keep-me';
    const capture: { env?: NodeJS.ProcessEnv } = {};
    const cliEnv = providerEnvFromEnv({ CODEX_BIN_PATH: '/opt/codex' });
    const stdout = ['{"type":"thread.started","thread_id":"t"}', '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}', '{"type":"turn.completed","usage":{}}'].join('\n');
    await chat({ runtime: 'codex-cli', model: '' }, cliEnv, 'SYS', 'ASK', undefined, fetch, fakeSpawn(stdout, 0, capture));
    expect(capture.env?.ANTHROPIC_API_KEY).toBe('keep-me');
    delete process.env.ANTHROPIC_API_KEY;
  });

  it('surfaces a spawn error from the CLI child process', async () => {
    const cliEnv = providerEnvFromEnv({ CLAUDE_BIN_PATH: '/opt/claude' });
    function errorSpawn() {
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      setImmediate(() => child.emit('error', new Error('ENOENT')));
      return child;
    }
    await expect(chat({ runtime: 'claude-cli', model: 'sonnet' }, cliEnv, 'SYS', 'ASK', undefined, fetch, errorSpawn as unknown as typeof import('child_process').spawn)).rejects.toThrow('SOCIAL_RUNTIME_CLAUDE_CLI_SPAWN: ENOENT');
  });

  it('parses claude-cli output with prefix text and gemini-cli without stats', () => {
    const prefixed = 'log prefix ' + JSON.stringify({ type: 'result', is_error: false, result: '{"ok":true}', session_id: 's-1', usage: { input_tokens: 1 } });
    expect(parseCliOutput('claude-cli', prefixed)).toEqual({ content: '{"ok":true}', run_id: 's-1', usage: { input_tokens: 1, total_cost_usd: 0 } });
    expect(() => parseCliOutput('claude-cli', 'no json here at all')).toThrow('SOCIAL_RUNTIME_CLAUDE_CLI_ERROR: no json here at all');
    expect(parseCliOutput('gemini-cli', JSON.stringify({ response: 'ok' }))).toEqual({ content: 'ok', run_id: '', usage: {} });
    expect(parseCliOutput('gemini-cli', JSON.stringify({ response: 42 }))).toEqual({ content: '', run_id: '', usage: {} });
  });
});
