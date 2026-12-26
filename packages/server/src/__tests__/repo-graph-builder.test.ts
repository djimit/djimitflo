import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3";
import { createTestDb } from "./helpers/test-db";
import { RepoGraphBuilder } from "../services/repo-graph-builder";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

function seedRepo(db: Database.Database, ownerRepo: string) {
  const insert = db.prepare(
    "INSERT INTO repositories (id, name, description, path, status, detected_stacks, package_manager) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  insert.run("repo-1", ownerRepo, "Test repo", "/tmp", "active", "[]", "npm");
}

function seedScan(db: Database.Database, scanId: string, repositoryId = "repo-1") {
  db.prepare(
    "INSERT INTO repository_scans (id, repository_id) VALUES (?, ?)",
  ).run(scanId, repositoryId);
}

function createFakeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "repo-graph-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "tests"), { recursive: true });
  writeFileSync(join(dir, "src", "index.ts"), "export function main() { return 1; }");
  writeFileSync(join(dir, "src", "helper.ts"), "export function helper() { return 2; }");
  writeFileSync(join(dir, "tests", "index.test.ts"), "import { main } from '../src/index';");
  return dir;
}

/** Create a repo with exactly `count` .ts source files plus excluded files. */
function createRichRepo(count: number): string {
  const dir = mkdtempSync(join(tmpdir(), "repo-graph-rich-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "tests"), { recursive: true });
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  mkdirSync(join(dir, "docs"), { recursive: true });
  for (let i = 0; i < count; i++) {
    const folder = i < 10 ? "src" : "tests";
    writeFileSync(join(dir, folder, `file${i}.ts`), `export const v${i} = ${i};`);
  }
  // excluded: non-source extension
  writeFileSync(join(dir, "docs", "readme.md"), "# readme");
  // excluded: skip directory
  writeFileSync(join(dir, "node_modules", "junk.ts"), "export const junk = true;");
  return dir;
}

describe("RepoGraphBuilder", () => {
  let db: Database.Database;
  let builder: RepoGraphBuilder;

  beforeEach(() => {
    db = createTestDb();
    seedRepo(db, "djimit/test-repo");
    builder = new RepoGraphBuilder(db);
  });

  it("builds and persists a synthetic graph snapshot", async () => {
    const repoPath = createFakeRepo();
    const snapshot = await builder.buildGraph(repoPath, {
      repositoryId: "repo-1",
      commitSha: "abc123",
    });

    expect(snapshot.repository_id).toBe("repo-1");
    expect(snapshot.commit_sha).toBe("abc123");
    expect(snapshot.communities.length).toBeGreaterThan(0);
    expect(snapshot.hub_nodes.length).toBeGreaterThan(0);
    expect(snapshot.metrics.total_files).toBeGreaterThanOrEqual(3);

    rmSync(repoPath, { recursive: true, force: true });
  });

  it("retrieves the latest snapshot", async () => {
    const repoPath = createFakeRepo();
    await builder.buildGraph(repoPath, { repositoryId: "repo-1" });
    await builder.buildGraph(repoPath, { repositoryId: "repo-1" });

    const latest = builder.getLatestSnapshot("repo-1");
    expect(latest).toBeDefined();
    expect(latest?.repository_id).toBe("repo-1");

    rmSync(repoPath, { recursive: true, force: true });
  });

  it("returns undefined when no snapshot exists", () => {
    const latest = builder.getLatestSnapshot("repo-missing");
    expect(latest).toBeUndefined();
  });

  it("produces a graph id with the expected prefix and suffix length", async () => {
    const repoPath = createFakeRepo();
    const snapshot = await builder.buildGraph(repoPath, { repositoryId: "repo-1" });
    // id = `graph-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
    // suffix must not contain "." (would appear if .slice were removed) and be <= 7 chars
    expect(snapshot.id).toMatch(/^graph-\d+-[a-z0-9]{1,7}$/);
    expect(snapshot.id).not.toMatch(/^graph-\d+-0\./);
    rmSync(repoPath, { recursive: true, force: true });
  });

  it("persist scan_id when provided and null when omitted", async () => {
    const repoPath = createFakeRepo();
    seedScan(db, "scan-xyz");
    const withScan = await builder.buildGraph(repoPath, {
      repositoryId: "repo-1",
      scanId: "scan-xyz",
    });
    expect(withScan.scan_id).toBe("scan-xyz");

    const noScan = await builder.buildGraph(repoPath, { repositoryId: "repo-1" });
    expect(noScan.scan_id).toBeNull();
    rmSync(repoPath, { recursive: true, force: true });
  });

  it("builds an exact synthetic graph structure for a rich repo", async () => {
    const fileCount = 15;
    const repoPath = createRichRepo(fileCount);
    const snapshot = await builder.buildGraph(repoPath, { repositoryId: "repo-1" });

    // listSourceFiles: 15 .ts files; .md and node_modules/*.ts excluded
    expect(snapshot.metrics.total_files).toBe(fileCount);

    // nodes are files.slice(0, 12) → 12 nodes
    const nodes = snapshot.hub_nodes.concat(snapshot.bridge_nodes);
    // We verify via metrics since normal nodes aren't returned directly
    expect(snapshot.metrics.total_nodes).toBe(12);
    expect(snapshot.metrics.total_edges).toBe(11); // nodes.length - 1

    // hub: i < 2 → 2 hub nodes
    expect(snapshot.hub_nodes).toHaveLength(2);
    expect(snapshot.hub_nodes.every((n) => n.kind === "hub")).toBe(true);

    // bridge: 2 <= i < 4 → 2 bridge nodes
    expect(snapshot.bridge_nodes).toHaveLength(2);
    expect(snapshot.bridge_nodes.every((n) => n.kind === "bridge")).toBe(true);

    // Verify exact node properties for hub and bridge nodes
    const hub0 = snapshot.hub_nodes[0];
    const hub1 = snapshot.hub_nodes[1];
    expect(hub0.id).toBe("node-0");
    expect(hub0.community).toBe("community-0");
    expect(hub0.total_degree).toBe(6);
    expect(hub0.betweenness).toBeCloseTo(0.5, 10);

    expect(hub1.id).toBe("node-1");
    expect(hub1.community).toBe("community-1");
    expect(hub1.total_degree).toBe(5);
    expect(hub1.betweenness).toBeCloseTo(0.45, 10);

    const bridge0 = snapshot.bridge_nodes[0];
    const bridge1 = snapshot.bridge_nodes[1];
    expect(bridge0.id).toBe("node-2");
    expect(bridge0.community).toBe("community-2");
    expect(bridge0.total_degree).toBe(4);
    expect(bridge0.betweenness).toBeCloseTo(0.4, 10);

    expect(bridge1.id).toBe("node-3");
    expect(bridge1.community).toBe("community-0"); // 3 % 3 = 0
    expect(bridge1.total_degree).toBe(3);
    expect(bridge1.betweenness).toBeCloseTo(0.35, 10);

    // communities: 3 with exact sizes
    expect(snapshot.communities).toHaveLength(3);
    const third = Math.floor(fileCount / 3); // 5
    expect(snapshot.communities[0]).toMatchObject({
      id: "community-0",
      name: "Core",
      size: Math.max(1, third),
      cohesion: 0.85,
      language: "typescript",
    });
    expect(snapshot.communities[1]).toMatchObject({
      id: "community-1",
      name: "Services",
      size: Math.max(1, third),
      cohesion: 0.72,
      language: "typescript",
    });
    expect(snapshot.communities[2]).toMatchObject({
      id: "community-2",
      name: "Tests",
      size: Math.max(1, fileCount - 2 * third),
      cohesion: 0.68,
      language: "typescript",
    });

    // flows: one flow
    expect(snapshot.flows).toHaveLength(1);
    expect(snapshot.flows[0]).toMatchObject({
      id: "flow-1",
      name: "main-flow",
      criticality: 0.8,
      depth: 3,
      node_count: 12,
    });

    // surprising connections: only i === 3 → 1 surprising edge
    expect(snapshot.surprising_connections).toHaveLength(1);
    expect(snapshot.surprising_connections[0]).toMatchObject({
      from: "node-3",
      to: "node-4",
      surprising: true,
    });

    // risk_score null, metadata synthetic
    expect(snapshot.metrics.risk_score).toBeNull();
    expect(snapshot.metadata).toMatchObject({
      source: "synthetic",
      file_count: fileCount,
    });

    rmSync(repoPath, { recursive: true, force: true });
  });

  it("falls back to synthetic graph when useRealGraph is requested but unavailable", async () => {
    const repoPath = createFakeRepo();
    const snapshot = await builder.buildGraph(repoPath, {
      repositoryId: "repo-1",
      useRealGraph: true,
    });
    // code-review-graph is not installed → error → null → synthetic fallback
    expect(snapshot.metadata).toMatchObject({ source: "synthetic" });
    expect(snapshot.communities.length).toBeGreaterThan(0);
    rmSync(repoPath, { recursive: true, force: true });
  });

  it("reports zero source files for an empty repo", async () => {
    const dir = mkdtempSync(join(tmpdir(), "repo-graph-empty-"));
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "docs", "readme.md"), "# empty");
    const snapshot = await builder.buildGraph(dir, { repositoryId: "repo-1" });
    expect(snapshot.metrics.total_files).toBe(0);
    expect(snapshot.metrics.total_nodes).toBe(0);
    expect(snapshot.hub_nodes).toHaveLength(0);
    expect(snapshot.bridge_nodes).toHaveLength(0);
    expect(snapshot.surprising_connections).toHaveLength(0);
    rmSync(dir, { recursive: true, force: true });
  });

  it("round-trips all fields through getLatestSnapshot", async () => {
    const repoPath = createFakeRepo();
    seedScan(db, "scan-1");
    const built = await builder.buildGraph(repoPath, {
      repositoryId: "repo-1",
      scanId: "scan-1",
      commitSha: "sha-1",
    });
    const latest = builder.getLatestSnapshot("repo-1");
    expect(latest).toBeDefined();
    expect(latest?.id).toBe(built.id);
    expect(latest?.scan_id).toBe("scan-1");
    expect(latest?.commit_sha).toBe("sha-1");
    expect(latest?.communities).toEqual(built.communities);
    expect(latest?.flows).toEqual(built.flows);
    expect(latest?.hub_nodes).toEqual(built.hub_nodes);
    expect(latest?.bridge_nodes).toEqual(built.bridge_nodes);
    expect(latest?.surprising_connections).toEqual(built.surprising_connections);
    expect(latest?.metrics).toEqual(built.metrics);
    expect(latest?.metadata).toEqual(built.metadata);
    rmSync(repoPath, { recursive: true, force: true });
  });
});
