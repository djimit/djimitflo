import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { schema } from '../database/schema';
import { runMigrations } from '../database/migrate';
import { SpecialistPanelService } from '../services/specialist-panel-service';
import { SelfImprovementAgentReviewService } from '../services/self-improvement-agent-review-service';
import { SelfImprovementService } from '../services/self-improvement-service';

// Prod 2026-12: 10 of 21 grounded Commons children were parked before the #758 retry existed, on panels without one valid
// review. The retry only looks at 'proposed', so nothing ever judged those ideas; the operator sends them back once.
let db: Database.Database;
let svc: SelfImprovementService;
let panels: SpecialistPanelService;
beforeEach(() => {
  db = new Database(':memory:'); db.pragma('foreign_keys = ON'); db.exec(schema); runMigrations(db);
  svc = new SelfImprovementService(db); panels = new SpecialistPanelService(db);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); db.close(); });

const good = JSON.stringify({ stance: 'support', confidence: 0.9, findings: ['checked the rationale'], evidence_refs: ['context:rationale'] });
const review = async (panelId: string, answer: string) => {
  const reviewer = new SelfImprovementAgentReviewService(db, async () => answer);
  await reviewer.reviewMissingSpecialists(panelId, 'run-a');
  await reviewer.reviewMissingSpecialists(panelId, 'run-b');
};
const setStatus = (id: string, status: string) => db.prepare('UPDATE self_improvements SET status = ? WHERE id = ?').run(status, id);
/** A proposal parked the legacy way: every seat failed, and the proposal was put on needs_more_evidence anyway. */
const legacyParked = async (text = 'Fix error handling in the loop worker') => {
  const [p] = svc.generateFromReflection({ whatFailed: [], lessonsLearned: [], proposedImprovements: [text] });
  await review(p.panelId!, 'garbage');
  setStatus(p.id, 'needs_more_evidence');
  return p;
};
const who = ['dennis', 'panel never produced a valid review'] as const;

it('sends a parked proposal with a machine-failed panel back to the panel, audited, and the panel then decides', async () => {
  const p = await legacyParked();
  expect(svc.repanelMachineFailed(p.id, ...who).status).toBe('proposed');
  expect(panels.closedSeats(p.panelId!).size).toBe(0);
  expect(panels.getPanel(p.panelId!).status).toBe('planned');
  const record = db.prepare("SELECT decision, reason FROM judgments WHERE judgment = 'panel_failed' AND subject_id = ?").get(p.id) as { decision: string; reason: string };
  expect(record.decision).toBe('infra');
  expect(record.reason).toContain('by dennis: panel never produced a valid review');
  await review(p.panelId!, good);
  expect(panels.getPanel(p.panelId!).status).toBe('consensus_ready');
  expect(svc.agentApproveIfReady(p.id, 'tick-1')!.status).not.toBe('infra_failed');
});

it('counts as the one retry: a second all-failure panel ends as infra_failed, and a second re-panel is refused', async () => {
  const p = await legacyParked();
  svc.repanelMachineFailed(p.id, ...who);
  await review(p.panelId!, 'garbage');
  expect(svc.agentApproveIfReady(p.id, 'tick-1')!.status).toBe('infra_failed');
  setStatus(p.id, 'needs_more_evidence');
  expect(() => svc.repanelMachineFailed(p.id, ...who)).toThrow('SELF_IMPROVEMENT_REPANEL_ALREADY_RETRIED');
});

it('reopens a proposal queue hygiene archived as parked, but no other archived proposal', async () => {
  const p = await legacyParked();
  setStatus(p.id, 'archived');
  expect(() => svc.repanelMachineFailed(p.id, ...who)).toThrow('SELF_IMPROVEMENT_REPANEL_STATUS_NOT_ALLOWED');
  db.prepare("UPDATE self_improvements SET evidence_refs_json = json_insert(evidence_refs_json, '$[#]', 'hygiene:parked_14d') WHERE id = ?").run(p.id);
  expect(svc.repanelMachineFailed(p.id, ...who).status).toBe('proposed');
});

it('refuses a panel that reached a real verdict, an open proposal, and a missing actor or reason', async () => {
  const [judged] = svc.generateFromReflection({ whatFailed: [], lessonsLearned: [], proposedImprovements: ['Refactor the retry helper'] });
  await review(judged.panelId!, JSON.stringify({ stance: 'needs_evidence', confidence: 0.7, findings: ['no test named'], evidence_refs: ['context:rationale'] }));
  setStatus(judged.id, 'needs_more_evidence');
  expect(() => svc.repanelMachineFailed(judged.id, ...who)).toThrow('SELF_IMPROVEMENT_REPANEL_PANEL_HAS_VERDICT');
  expect(svc.getImprovement(judged.id).status).toBe('needs_more_evidence');

  const p = await legacyParked();
  expect(() => svc.repanelMachineFailed(p.id, ' ', who[1])).toThrow('SELF_IMPROVEMENT_REPANEL_ACTOR_REQUIRED');
  expect(() => svc.repanelMachineFailed(p.id, 'dennis', 'no')).toThrow('SELF_IMPROVEMENT_REPANEL_REASON_REQUIRED');
  setStatus(p.id, 'proposed');
  expect(() => svc.repanelMachineFailed(p.id, ...who)).toThrow('SELF_IMPROVEMENT_REPANEL_STATUS_NOT_ALLOWED');
  expect(() => svc.repanelMachineFailed('missing', ...who)).toThrow('SELF_IMPROVEMENT_NOT_FOUND');
});

it('leaves everything untouched when an active proposal already holds the same fingerprint', async () => {
  const p = await legacyParked();
  db.prepare("UPDATE self_improvements SET fingerprint = 'same' WHERE id = ?").run(p.id);
  db.prepare(`INSERT INTO self_improvements (id, type, title, description, rationale, source, status, fingerprint, evidence_refs_json, created_at, updated_at)
    VALUES ('active', 'bug_fix', 't', 'd', 'r', 'reflection', 'proposed', 'same', '[]', '2026-12-01', '2026-12-01')`).run();
  expect(() => svc.repanelMachineFailed(p.id, ...who)).toThrow('SELF_IMPROVEMENT_REPANEL_DUPLICATE_ACTIVE');
  expect(svc.getImprovement(p.id).status).toBe('needs_more_evidence');
  expect(panels.closedSeats(p.panelId!).size).toBeGreaterThan(0);
  expect(db.prepare("SELECT COUNT(*) AS n FROM judgments WHERE judgment = 'panel_failed'").get()).toEqual({ n: 0 });
});
