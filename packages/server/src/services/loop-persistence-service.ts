/**
 * LoopPersistenceService — handles loop state persistence and git operations.
 *
 * Extracted from LoopService to isolate filesystem and git operations
 * into a single testable service.
 */

import fs from 'fs';
import path from 'path';
import type { LoopFinding, LoopGate, LoopName } from './loop-types';
import type { GoalRecord } from './goal-service';
import { safeGit } from './safe-git';

export interface LoopStateInput {
  loopName: LoopName;
  runId: string;
  goal: GoalRecord | null;
  repositoryPath: string;
  findings: LoopFinding[];
  plan: Record<string, unknown>;
  gates: LoopGate[];
  nextActions: string[];
  createdAt: string;
}

export class LoopPersistenceService {
  constructor(
    private evidenceRoot: string,
  ) {}

  /**
   * The maker's full working-tree change: tracked edits plus NEW (untracked) files. `git diff` alone omits new files, so a
   * test-only change showed up as "No diff available" to the checkers (prod 2026-09-23) and as 0 lines to the diff budget
   * gate. Read-only: untracked files are rendered with `git diff --no-index`, the index is never touched.
   */
  workingTreeDiff(repositoryPath: string, maxNewFiles = 50, onPatch?: (patch: string) => void): string {
    const tracked = this.gitOutput(repositoryPath, ['diff', '--', '.']);
    const untracked = this.git(repositoryPath, ['ls-files', '--others', '--exclude-standard', '--', '.']).split('\n').filter(Boolean);
    const added = untracked.slice(0, maxNewFiles).map((file) => {
      // worktrees carry untracked symlinks (node_modules) that `git diff --no-index` cannot render: note them, never fail
      let stat: fs.Stats;
      try { stat = fs.lstatSync(path.join(repositoryPath, file)); } catch { return `# new entry: ${file} (unreadable)`; }
      if (!stat.isFile()) return `# new ${stat.isSymbolicLink() ? 'symlink' : 'entry'}: ${file}`;
      try {
        return safeGit(repositoryPath, ['diff', '--no-index', '--', '/dev/null', file]);
      } catch (error) {
        // exit 1 = "files differ", which is the expected outcome here
        const out = (error as { stdout?: Buffer | string }).stdout?.toString() || '';
        return (error as { status?: number }).status === 1 && out ? out : `# new file: ${file} (diff unavailable)`;
      }
    });
    if (untracked.length > maxNewFiles) added.push(`# ${untracked.length - maxNewFiles} more new file(s) not shown`);
    // One Git read feeds two consumers. Only the historical display and budget trim each part.
    const parts = [tracked, ...added].filter(Boolean);
    if (onPatch) onPatch(parts.map(part => part.endsWith('\n') ? part : part + '\n').join(''));
    return parts.map(part => part.trim()).join('\n');
  }

  /**
   * Execute a git command in a repository (D3: through safe-git — maker/checker worktrees are maker-controlled).
   */
  git(repositoryPath: string, args: string[]): string {
    return this.gitOutput(repositoryPath, args).trim();
  }

  private gitOutput(repositoryPath: string, args: string[]): string {
    try {
      return safeGit(repositoryPath, args);
    } catch (error) {
      const stderr = (error as { stderr?: Buffer | string }).stderr?.toString() || '';
      throw new Error(stderr.trim() || `git ${args.join(' ')} failed`, { cause: error });
    }
  }

  /**
   * Write loop state to a markdown file.
   */
  writeLoopState(runId: string, input: LoopStateInput): string {
    const runDir = path.join(this.evidenceRoot, runId);
    fs.mkdirSync(runDir, { recursive: true });
    const statePath = path.join(runDir, 'LOOP_STATE.md');
    const lines = [
      `# ${input.loopName}`,
      '',
      `Run ID: ${input.runId}`,
      `Created: ${input.createdAt}`,
      `Repository: ${input.repositoryPath}`,
      `Goal: ${input.goal?.objective || `ad-hoc ${input.loopName} scan`}`,
      '',
      '## Gates',
      '',
      ...input.gates.map((gate) => `- ${gate.name}: ${gate.status} - ${gate.evidence}`),
      '',
      '## Findings',
      '',
      ...(input.findings.length
        ? input.findings.map((finding) => `- ${finding.type} ${finding.file}${finding.line ? `:${finding.line}` : ''} - ${finding.message}`)
        : ['- None']),
      '',
      '## Next Actions',
      '',
      ...input.nextActions.map((action) => `- ${action}`),
      '',
      '## Plan',
      '',
      '```json',
      JSON.stringify(input.plan, null, 2),
      '```',
      '',
    ];
    fs.writeFileSync(statePath, lines.join('\n'), 'utf8');
    return statePath;
  }

  /**
   * Generate a human-readable title for a finding.
   */
  titleForFinding(finding: LoopFinding): string {
    if (finding.type === 'missing_script_reference') return `Fix stale npm script reference in ${finding.file}`;
    if (finding.type === 'broken_relative_link') return `Fix broken Markdown link in ${finding.file}`;
    if (finding.type === 'draft_loop_skill') return `Validate loop skill ${path.basename(finding.file, '.md')}`;
    if (finding.type.includes('security')) return `Review security finding in ${finding.file}`;
    if (finding.type.includes('mcp')) return `Validate MCP connector finding in ${finding.file}`;
    if (finding.type.includes('okf')) return `Synchronize OKF finding in ${finding.file}`;
    if (finding.type.includes('policy')) return `Review policy drift in ${finding.file}`;
    if (finding.type.includes('skill')) return `Validate skill finding in ${finding.file}`;
    return `Resolve loop finding in ${finding.file}`;
  }

  /**
   * Get the evidence directory for a run.
   */
  getEvidenceDir(runId: string): string {
    return path.join(this.evidenceRoot, runId);
  }

  /**
   * Check if a run's state file exists.
   */
  stateFileExists(runId: string): boolean {
    return fs.existsSync(path.join(this.evidenceRoot, runId, 'LOOP_STATE.md'));
  }

  /**
   * Read a run's state file.
   */
  readStateFile(runId: string): string | null {
    const statePath = path.join(this.evidenceRoot, runId, 'LOOP_STATE.md');
    if (!fs.existsSync(statePath)) return null;
    return fs.readFileSync(statePath, 'utf8');
  }

  /**
   * Delete a run's evidence directory.
   */
  deleteEvidence(runId: string): void {
    const runDir = path.join(this.evidenceRoot, runId);
    if (fs.existsSync(runDir)) {
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  }
}
