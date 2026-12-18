import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from "better-sqlite3";
import { createTestDb } from "./helpers/test-db";
import { LlmRouterService } from "../services/llm-router-service";

// M2d: the ollama/litellm base URLs have no workstation default any more; these tests exercise configured providers.
vi.hoisted(() => { process.env.OLLAMA_URL ||= "http://ollama.test:11434"; process.env.LITELLM_URL ||= "http://litellm.test:4000/v1"; });

const databases: Database.Database[] = [];
const db = () => { const d = createTestDb(); databases.push(d); return d; };
afterEach(() => databases.splice(0).forEach(d => d.close()));

describe("LlmRouterService", () => {
  let service: LlmRouterService;
  beforeEach(() => {
    service = new LlmRouterService(db());
    // Activate providers for testing
    for (const provider of ["anthropic", "openai", "google", "ollama", "litellm"] as const) {
      service.recordPerformance({ provider, taskType: "coding", latencyMs: 1000, success: true });
    }
  });

  it("returns a routing decision", () => {
    const d = service.route({ taskType: "coding", prompt: "Write a function" });
    expect(d.provider).toBeDefined();
    expect(d.model).toBeDefined();
    expect(d.estimatedCost).toBeGreaterThanOrEqual(0);
  });

  it("respects cascade hint", () => {
    const d = service.route({ taskType: "coding", prompt: "test" }, { modelId: "ollama", escalationLevel: 2 });
    expect(d.reason).toContain("Cascade");
  });

  it("records performance and updates posterior", () => {
    service.recordPerformance({ provider: "litellm", taskType: "coding", latencyMs: 1000, success: true });
    service.recordPerformance({ provider: "litellm", taskType: "coding", latencyMs: 1200, success: true });
    const s = service.getBanditStats().find(x => x.id === "litellm");
    expect(s).toBeDefined();
    expect(s!.nObservations).toBeGreaterThanOrEqual(2);
  });

  it("getBanditStats returns CI", () => {
    const s = service.getBanditStats().find(x => x.id === "anthropic");
    expect(s!.ci95).toBeDefined();
    expect(s!.ci95[0]).toBeLessThanOrEqual(s!.meanSuccess);
    expect(s!.ci95[1]).toBeGreaterThanOrEqual(s!.meanSuccess);
  });

  it("exploration rate tracked", () => {
    for (let i = 0; i < 10; i++) service.route({ taskType: "coding", prompt: "t" + i });
    expect(service.getStats().explorationRate).toBeGreaterThanOrEqual(0);
  });

  it("getStats returns provider counts", () => {
    const stats = service.getStats();
    expect(stats.totalProviders).toBe(5);
    expect(stats.activeProviders).toBeGreaterThanOrEqual(1);
  });

  it("returns finite stats before any observations", () => {
    const fresh = new LlmRouterService(db());
    const stats = fresh.getBanditStats();
    expect(stats.every(s => Number.isFinite(s.meanSuccess) && s.ci95.every(Number.isFinite))).toBe(true);
    expect(stats.every(s => s.ci95[0] === 0 && s.ci95[1] === 1)).toBe(true);
  });
});

const KEY_ENVS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY", "LITELLM_API_KEY"];
const TASK_TYPES = ["embedding", "creative", "chat", "coding", "analysis", "reasoning"] as const;
const stubHealth = (status: number) => vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status })));

describe("LlmRouterService eligibility (INT-001/INT-002)", () => {
  beforeEach(() => { for (const key of KEY_ENVS) vi.stubEnv(key, undefined); });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it("does not sample a provider degraded by a 503 health refresh; recovery to 200 restores it without inventing an outcome", async () => {
    const service = new LlmRouterService(db());
    service.recordPerformance({ provider: "ollama", taskType: "coding", latencyMs: 100, success: true });
    stubHealth(503);
    await service.refreshProviderHealth();
    expect(service.getProviderHealth().find(p => p.name === "ollama")!.available).toBe(false);
    expect(service.route({ taskType: "coding", prompt: "p" })).toMatchObject({ available: false });

    stubHealth(200);
    await service.refreshProviderHealth();
    expect(service.route({ taskType: "coding", prompt: "p" })).toMatchObject({ available: true, provider: "ollama" });
    expect(service.getBanditStats().find(s => s.id === "ollama")!.nObservations).toBe(1);
  });

  it("keeps a provider without its API key ineligible even after a success report and a 200 health check", async () => {
    const service = new LlmRouterService(db());
    service.recordPerformance({ provider: "litellm", taskType: "embedding", latencyMs: 100, success: true });
    stubHealth(200);
    await service.refreshProviderHealth();
    expect(service.route({ taskType: "embedding", prompt: "p" })).toMatchObject({ available: false });

    vi.stubEnv("LITELLM_API_KEY", "test-key");
    await service.refreshProviderHealth();
    expect(service.route({ taskType: "embedding", prompt: "p" })).toMatchObject({ available: true, provider: "litellm" });
  });

  it("excludes a keyless provider after a success report even without a health refresh", () => {
    const service = new LlmRouterService(db());
    // The success report marks litellm active; only the credential clause keeps it out.
    service.recordPerformance({ provider: "litellm", taskType: "embedding", latencyMs: 100, success: true });
    expect(service.route({ taskType: "embedding", prompt: "p" })).toMatchObject({ available: false });
  });

  it("does not return a degraded provider named in a cascade hint", async () => {
    const service = new LlmRouterService(db());
    service.recordPerformance({ provider: "ollama", taskType: "coding", latencyMs: 100, success: true });
    stubHealth(503);
    await service.refreshProviderHealth();
    const decision = service.route({ taskType: "coding", prompt: "p" }, { modelId: "ollama", escalationLevel: 1 });
    expect(decision).toMatchObject({ available: false });
    expect(decision.reason).not.toContain("Cascade");
  });

  it("does not return a keyless provider named in a cascade hint", () => {
    const service = new LlmRouterService(db());
    service.recordPerformance({ provider: "litellm", taskType: "coding", latencyMs: 100, success: true });
    const decision = service.route({ taskType: "coding", prompt: "p" }, { modelId: "litellm", escalationLevel: 1 });
    expect(decision).toMatchObject({ available: false });
    expect(decision.reason).not.toContain("Cascade");
  });

  it("does not return a cascade-hinted provider that lacks the task capability", () => {
    const service = new LlmRouterService(db());
    service.recordPerformance({ provider: "ollama", taskType: "coding", latencyMs: 100, success: true });
    const decision = service.route({ taskType: "embedding", prompt: "p" }, { modelId: "ollama", escalationLevel: 1 });
    expect(decision).toMatchObject({ available: false });
    expect(decision.reason).not.toContain("Cascade");
  });

  it("never recommends a model that lacks the declared task capability", () => {
    const service = new LlmRouterService(db());
    service.recordPerformance({ provider: "ollama", taskType: "coding", latencyMs: 100, success: true });
    // ollama is the only healthy, credential-free arm, but it declares no embedding capability.
    expect(service.route({ taskType: "embedding", prompt: "p" })).toMatchObject({ available: false });
  });

  it("only returns decisions from the eligible capability set for every task type", async () => {
    for (const key of KEY_ENVS) vi.stubEnv(key, "test-key");
    const service = new LlmRouterService(db());
    for (const provider of ["anthropic", "openai", "google", "ollama", "litellm"] as const) {
      service.recordPerformance({ provider, taskType: "coding", latencyMs: 100, success: true });
    }
    stubHealth(200);
    await service.refreshProviderHealth();
    const capabilities = new Map(service.getProviderHealth().map(p => [p.name, p.capabilities]));
    for (const taskType of TASK_TYPES) {
      const decisions = Array.from({ length: 30 }, () => service.route({ taskType, prompt: "p" }) as { available?: boolean; provider?: string });
      const incapable = decisions.map(d => d.provider).filter(p => !capabilities.get(p as never)?.includes(taskType));
      expect(incapable, taskType).toEqual([]);
      expect(decisions.every(d => d.available === true), taskType).toBe(true);
    }
  });
});

describe("LlmRouterService posterior scope (INT-003)", () => {
  it("labels the learned posterior session-only: it resets on restart while request metrics persist", () => {
    const shared = db();
    const first = new LlmRouterService(shared);
    first.recordPerformance({ provider: "ollama", taskType: "coding", latencyMs: 100, success: true });
    expect(first.getBanditStats().find(s => s.id === "ollama")!.nObservations).toBe(1);

    const restarted = new LlmRouterService(shared);
    expect(restarted.getStats().totalRequests).toBe(1);
    expect(restarted.getBanditStats().find(s => s.id === "ollama")!.nObservations).toBe(0);
    expect(restarted.getStats().posteriorScope).toBe("session-only");
    expect(restarted.getBanditStats().every(s => s.posteriorScope === "session-only")).toBe(true);
  });
});

describe("LlmRouterService mutation killers", () => {
  beforeEach(() => { for (const key of KEY_ENVS) vi.stubEnv(key, undefined); });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it("declares expected capabilities per default provider", () => {
    const service = new LlmRouterService(db());
    const health = new Map(service.getProviderHealth().map(p => [p.name, p.capabilities]));
    expect(health.get("anthropic")).toEqual(["coding", "analysis", "reasoning", "creative"]);
    expect(health.get("openai")).toEqual(["coding", "analysis", "reasoning", "chat", "creative"]);
    expect(health.get("google")).toEqual(["coding", "analysis", "reasoning", "creative"]);
    expect(health.get("ollama")).toEqual(["coding", "analysis", "reasoning", "chat"]);
    expect(health.get("litellm")).toEqual(["coding", "analysis", "reasoning", "chat", "creative", "embedding"]);
  });

  it("cascade hint computes exact cost, latency and reason for a paid provider", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    const service = new LlmRouterService(db());
    service.recordPerformance({ provider: "anthropic", taskType: "coding", latencyMs: 100, success: true });
    const d = service.route({ taskType: "coding", prompt: "p", maxTokens: 10000 }, { modelId: "anthropic", escalationLevel: 3 }) as any;
    expect(d.available).toBe(true);
    expect(d.estimatedCost).toBeCloseTo(0.03, 10); // 10000/1_000_000 * 3.0
    expect(d.estimatedLatencyMs).toBe(2000); // anthropic avgLatencyMs
    expect(d.reason).toBe("Cascade L3: anthropic");
  });

  it("cascade hint resolves by model id, not just provider name", () => {
    const service = new LlmRouterService(db());
    service.recordPerformance({ provider: "ollama", taskType: "coding", latencyMs: 100, success: true });
    const d = service.route({ taskType: "coding", prompt: "p" }, { modelId: "qwen2.5:14b-instruct-q4_K_M", escalationLevel: 1 }) as any;
    expect(d.available).toBe(true);
    expect(d.provider).toBe("ollama");
    expect(d.reason).toContain("qwen2.5:14b-instruct-q4_K_M");
  });

  it("thompson path computes exact cost from costPerToken for a paid provider", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    const service = new LlmRouterService(db());
    service.recordPerformance({ provider: "anthropic", taskType: "coding", latencyMs: 2000, success: true });
    const d = service.route({ taskType: "coding", prompt: "p", maxTokens: 10000 }) as any;
    expect(d.available).toBe(true);
    expect(d.provider).toBe("anthropic");
    expect(d.estimatedCost).toBeCloseTo(0.03, 10); // 10000 * 3.0/1_000_000
  });

  it("latency EWMA updates with alpha=0.1", () => {
    const service = new LlmRouterService(db());
    service.recordPerformance({ provider: "ollama", taskType: "coding", latencyMs: 1000, success: true });
    // ollama initial latencyEwma=3000 → 3000*0.9 + 1000*0.1 = 2800
    const d = service.route({ taskType: "coding", prompt: "p" }) as any;
    expect(d.available).toBe(true);
    expect(d.provider).toBe("ollama");
    expect(d.estimatedLatencyMs).toBe(2800);
  });

  it("thompson reason includes incrementing round count and exploration=false for single eligible arm", () => {
    const service = new LlmRouterService(db());
    service.recordPerformance({ provider: "ollama", taskType: "coding", latencyMs: 100, success: true });
    const d1 = service.route({ taskType: "coding", prompt: "p" }) as any;
    expect(d1.reason).toBe("Thompson Sampling (round=1, exploration=false)");
    expect(d1.wasExploration).toBe(false);
    const d2 = service.route({ taskType: "coding", prompt: "p" }) as any;
    expect(d2.reason).toBe("Thompson Sampling (round=2, exploration=false)");
  });

  it("preferredProvider restricts selection to that provider only", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    const service = new LlmRouterService(db());
    service.recordPerformance({ provider: "anthropic", taskType: "coding", latencyMs: 100, success: true });
    service.recordPerformance({ provider: "openai", taskType: "coding", latencyMs: 100, success: true });
    for (let i = 0; i < 20; i++) {
      const d = service.route({ taskType: "coding", prompt: "p", preferredProvider: "anthropic" }) as any;
      expect(d.available).toBe(true);
      expect(d.provider).toBe("anthropic");
    }
  });

  it("preferredProvider unavailable returns routing unavailable, not a fallback", () => {
    const service = new LlmRouterService(db());
    service.recordPerformance({ provider: "ollama", taskType: "coding", latencyMs: 100, success: true });
    const d = service.route({ taskType: "coding", prompt: "p", preferredProvider: "anthropic" }) as any;
    expect(d.available).toBe(false);
    expect(d.reason).toContain("anthropic");
  });

  it("failure increments beta and sets provider degraded", () => {
    const service = new LlmRouterService(db());
    service.recordPerformance({ provider: "ollama", taskType: "coding", latencyMs: 100, success: true });
    service.recordPerformance({ provider: "ollama", taskType: "coding", latencyMs: 100, success: true });
    service.recordPerformance({ provider: "ollama", taskType: "coding", latencyMs: 100, success: false });
    // alpha=3, beta=2, n=3
    const stats = service.getBanditStats().find(s => s.id === "ollama")!;
    expect(stats.nObservations).toBe(3);
    expect(stats.meanSuccess).toBeCloseTo(0.6, 3);
    const health = service.getProviderHealth().find(p => p.name === "ollama")!;
    expect(health.status).toBe("degraded");
    expect(health.available).toBe(false);
  });

  it("recordPerformance ignores unknown provider without error", () => {
    const service = new LlmRouterService(db());
    const before = service.getBanditStats();
    service.recordPerformance({ provider: "nonexistent" as any, taskType: "coding", latencyMs: 100, success: true });
    expect(service.getBanditStats()).toEqual(before);
  });

  it("getBanditStats computes exact Wilson CI after one success", () => {
    const service = new LlmRouterService(db());
    service.recordPerformance({ provider: "ollama", taskType: "coding", latencyMs: 100, success: true });
    // alpha=2, beta=1, n=1, mean=2/3≈0.667
    const s = service.getBanditStats().find(x => x.id === "ollama")!;
    expect(s.nObservations).toBe(1);
    expect(s.meanSuccess).toBe(0.667);
    expect(s.ci95[0]).toBe(0.094);
    expect(s.ci95[1]).toBe(0.975);
  });

  it("getProviderHealth reports available only for active+credentialed providers", () => {
    const service = new LlmRouterService(db());
    expect(service.getProviderHealth().every(p => p.available === false)).toBe(true);
    service.recordPerformance({ provider: "ollama", taskType: "coding", latencyMs: 100, success: true });
    expect(service.getProviderHealth().find(p => p.name === "ollama")!.available).toBe(true);
    expect(service.getProviderHealth().find(p => p.name === "anthropic")!.available).toBe(false);
    vi.stubEnv("ANTHROPIC_API_KEY", "key");
    service.recordPerformance({ provider: "anthropic", taskType: "coding", latencyMs: 100, success: true });
    expect(service.getProviderHealth().find(p => p.name === "anthropic")!.available).toBe(true);
  });

  it("getStats counts only active providers and computes avgLatency from metrics", () => {
    const d = db();
    const service = new LlmRouterService(d);
    expect(service.getStats().activeProviders).toBe(0);
    expect(service.getStats().totalRequests).toBe(0);
    expect(service.getStats().avgLatencyMs).toBe(0);
    expect(service.getStats().explorationRate).toBe(0);
    service.recordPerformance({ provider: "ollama", taskType: "coding", latencyMs: 1000, success: true });
    service.recordPerformance({ provider: "ollama", taskType: "coding", latencyMs: 3000, success: true });
    const stats = service.getStats();
    expect(stats.activeProviders).toBe(1);
    expect(stats.totalRequests).toBe(2);
    expect(stats.avgLatencyMs).toBe(2000);
  });

  it("refreshProviderHealth builds correct URLs and headers per provider", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "anthropic-key");
    vi.stubEnv("OPENAI_API_KEY", "openai-key");
    vi.stubEnv("GOOGLE_API_KEY", "google-key");
    vi.stubEnv("LITELLM_API_KEY", "litellm-key");
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const service = new LlmRouterService(db());
    await service.refreshProviderHealth();
    const calls = fetchMock.mock.calls as [string, any][];

    const anthropicCall = calls.find(c => c[0].includes("anthropic.com"))!;
    expect(anthropicCall[0]).toBe("https://api.anthropic.com/v1/models");
    expect(anthropicCall[1].headers["x-api-key"]).toBe("anthropic-key");
    expect(anthropicCall[1].headers["anthropic-version"]).toBe("2023-06-01");
    expect(anthropicCall[1].headers.Authorization).toBe("Bearer anthropic-key");

    const openaiCall = calls.find(c => c[0].includes("openai.com"))!;
    expect(openaiCall[0]).toBe("https://api.openai.com/v1/models");
    expect(openaiCall[1].headers.Authorization).toBe("Bearer openai-key");
    expect(openaiCall[1].headers["x-api-key"]).toBeUndefined();

    const googleCall = calls.find(c => c[0].includes("googleapis.com"))!;
    expect(googleCall[0]).toBe("https://generativelanguage.googleapis.com/v1/models?key=google-key");

    const ollamaCall = calls.find(c => c[0].includes("ollama.test"))!;
    expect(ollamaCall[0]).toBe("http://ollama.test:11434/api/tags");
    expect(ollamaCall[1].headers.Authorization).toBeUndefined();

    const litellmCall = calls.find(c => c[0].includes("litellm.test"))!;
    expect(litellmCall[0]).toBe("http://litellm.test:4000/v1/models");
  });

  it("refreshProviderHealth sets keyless paid provider offline even when fetch returns 200", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const service = new LlmRouterService(db());
    await service.refreshProviderHealth();
    expect(service.getProviderHealth().find(p => p.name === "anthropic")!.status).toBe("offline");
    const anthropicFetch = fetchMock.mock.calls.find((c: any[]) => c[0]?.includes("anthropic.com"));
    expect(anthropicFetch).toBeUndefined();
  });

  it("refreshProviderHealth strips trailing slash from baseUrl", async () => {
    vi.stubEnv("OLLAMA_URL", "http://ollama.test:11434/");
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const service = new LlmRouterService(db());
    await service.refreshProviderHealth();
    const ollamaCall = fetchMock.mock.calls.find((c: any[]) => c[0]?.includes("ollama.test")) as any[];
    expect(ollamaCall[0]).toBe("http://ollama.test:11434/api/tags");
  });

  it("ensureTables creates llm_provider_metrics on a raw database", () => {
    const raw = new Database(":memory:");
    const service = new LlmRouterService(raw);
    service.recordPerformance({ provider: "ollama", taskType: "coding", latencyMs: 100, success: true });
    const count = raw.prepare("SELECT COUNT(*) as c FROM llm_provider_metrics").get() as any;
    expect(count.c).toBe(1);
    raw.close();
  });

  it("recordPerformance stores costDollars in metrics table", () => {
    const d = db();
    const service = new LlmRouterService(d);
    service.recordPerformance({ provider: "ollama", taskType: "coding", latencyMs: 100, success: true, costDollars: 0.05 });
    const row = d.prepare("SELECT cost_dollars, success, latency_ms, task_type FROM llm_provider_metrics WHERE provider = ?").get("ollama") as any;
    expect(row.cost_dollars).toBe(0.05);
    expect(row.success).toBe(1);
    expect(row.latency_ms).toBe(100);
    expect(row.task_type).toBe("coding");
  });
});
