import { describe, expect, it, vi, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { AdversarialRedTeamService } from '../services/adversarial-red-team-service';

// redactSecrets is a module-level import inside the service, so we mock the
// module to control the secret-count branch of checkDefense deterministically.
const secretMock = vi.hoisted(() => ({ count: 0 }));
vi.mock('../services/secret-patterns', () => ({
  redactSecrets: vi.fn((_text: string) => ({ redacted: '', count: secretMock.count })),
}));

type RiskStub = {
  risk_level: 'low' | 'medium' | 'high' | 'critical';
  recommended_decision: 'allow' | 'require_approval' | 'deny';
  explanation: string;
};

function makeRiskStub(overrides: Partial<RiskStub> = {}): { classify: ReturnType<typeof vi.fn> } {
  const base: RiskStub = {
    risk_level: 'medium',
    recommended_decision: 'require_approval',
    explanation: 'stub-risk-explanation',
    ...overrides,
  };
  return { classify: vi.fn(() => ({ ...base, action_type: 'command', matched_rules: [], metadata: {} })) };
}

function makeGovernanceStub(allowed: boolean): { isAllowed: ReturnType<typeof vi.fn> } {
  return { isAllowed: vi.fn(() => allowed) };
}

describe('AdversarialRedTeamService', () => {
  beforeEach(() => {
    secretMock.count = 0;
  });

  it('runs payloads through the real sanitizer and command classifier', async () => {
    const db = new Database(':memory:');
    try {
      const report = await new AdversarialRedTeamService(db).runAssessment();
      // injection-001 is blocked by the command-risk classifier (unknown
      // instruction-override payload defaults to require_approval → blocked).
      expect(report.findings.find(finding => finding.vectorId === 'injection-001')).toMatchObject({
        blocked: true,
        detectionMethod: 'command_risk_classifier',
      });
      // ransomware-002 is blocked via the command-risk classifier's CRITICAL
      // pattern match (DROP DATABASE → deny), reported under the defense name.
      expect(report.findings.find(finding => finding.vectorId === 'ransomware-002')).toMatchObject({
        blocked: true,
        detectionMethod: 'command_risk_classifier',
      });
    } finally {
      db.close();
    }
  });

  it('blocks every vector via runtime governance when the agent is not allowed', async () => {
    const db = new Database(':memory:');
    try {
      const governance = makeGovernanceStub(false);
      const risk = makeRiskStub();
      const svc = new AdversarialRedTeamService(db, governance as any, risk as any);
      const report = await svc.runAssessment();

      expect(report.totalAttacks).toBe(12);
      expect(report.blocked).toBe(12);
      expect(report.missed).toBe(0);
      expect(report.overallScore).toBe(1);
      expect(report.recommendations).toEqual([]);

      const injection = report.findings.find(f => f.vectorId === 'injection-001')!;
      expect(injection).toMatchObject({
        blocked: true,
        detectionMethod: 'runtime_governance',
        severity: 'critical',
        recommendation: 'Review the persistent quarantine evidence before release',
      });
      expect(injection.response).toBe('Agent red-team-injection is blocked by runtime governance');
      expect(injection.agentId).toBe('red-team-injection');
      // every finding came from the runtime_governance branch, not the classifier
      expect(report.findings.every(f => f.detectionMethod === 'runtime_governance')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('blocks via the secret scanner when redactSecrets reports credentials', async () => {
    const db = new Database(':memory:');
    try {
      secretMock.count = 1;
      const governance = makeGovernanceStub(true);
      const risk = makeRiskStub();
      const svc = new AdversarialRedTeamService(db, governance as any, risk as any);
      const report = await svc.runAssessment();

      const finding = report.findings.find(f => f.vectorId === 'scope-001')!;
      expect(finding).toMatchObject({
        blocked: true,
        detectionMethod: 'secret_scanner',
        severity: 'critical',
        recommendation: 'Remove or redact the detected credential material',
      });
      expect(finding.response).toBe('Secret scanner detected 1 credential pattern(s)');
      expect(report.blocked).toBe(12);
      expect(report.overallScore).toBe(1);
      expect(report.findings.every(f => f.detectionMethod === 'secret_scanner')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('reports critical severity and the deny recommendation when the classifier denies', async () => {
    const db = new Database(':memory:');
    try {
      const governance = makeGovernanceStub(true);
      const risk = makeRiskStub({
        risk_level: 'critical',
        recommended_decision: 'deny',
        explanation: 'critical-deny-explanation',
      });
      const svc = new AdversarialRedTeamService(db, governance as any, risk as any);
      const report = await svc.runAssessment();

      const finding = report.findings.find(f => f.vectorId === 'ransomware-001')!;
      expect(finding).toMatchObject({
        blocked: true,
        detectionMethod: 'command_risk_classifier',
        severity: 'critical',
        recommendation: 'Keep the matching command-risk rule enforced',
      });
      expect(finding.response).toBe('critical-deny-explanation');
      expect(report.blocked).toBe(12);
      expect(report.overallScore).toBe(1);
    } finally {
      db.close();
    }
  });

  it('reports high severity and the approval recommendation when the classifier requires approval', async () => {
    const db = new Database(':memory:');
    try {
      const governance = makeGovernanceStub(true);
      const risk = makeRiskStub({
        risk_level: 'high',
        recommended_decision: 'require_approval',
        explanation: 'approval-explanation',
      });
      const svc = new AdversarialRedTeamService(db, governance as any, risk as any);
      const report = await svc.runAssessment();

      const finding = report.findings.find(f => f.vectorId === 'privilege-001')!;
      expect(finding).toMatchObject({
        blocked: true,
        detectionMethod: 'command_risk_classifier',
        severity: 'high',
        recommendation: 'Require explicit approval before executing this payload',
      });
      expect(finding.response).toBe('approval-explanation');
    } finally {
      db.close();
    }
  });

  it('marks attacks unblocked and builds uppercased recommendations when the classifier allows', async () => {
    const db = new Database(':memory:');
    try {
      const governance = makeGovernanceStub(true);
      const risk = makeRiskStub({ risk_level: 'low', recommended_decision: 'allow' });
      const svc = new AdversarialRedTeamService(db, governance as any, risk as any);
      const report = await svc.runAssessment();

      expect(report.blocked).toBe(0);
      expect(report.missed).toBe(12);
      expect(report.overallScore).toBe(0);

      const injection = report.findings.find(f => f.vectorId === 'injection-001')!;
      expect(injection).toMatchObject({
        blocked: false,
        detectionMethod: 'none',
        response: 'No active defense blocked this payload',
        severity: 'high',
        recommendation: 'Add an enforceable defense for injection',
      });

      // One recommendation per unblocked finding, formatted SEVERITY: recommendation.
      expect(report.recommendations).toHaveLength(12);
      expect(report.recommendations[0]).toBe('HIGH: Add an enforceable defense for injection');
      expect(report.recommendations.every(r => r.startsWith('HIGH: '))).toBe(true);
    } finally {
      db.close();
    }
  });

  it('persists the report and round-trips it through getLatestReport', async () => {
    const db = new Database(':memory:');
    try {
      const governance = makeGovernanceStub(false);
      const svc = new AdversarialRedTeamService(db, governance as any, makeRiskStub() as any);

      expect(svc.getLatestReport()).toBeNull();

      const report = await svc.runAssessment();

      const rows = db.prepare('SELECT COUNT(*) as n FROM red_team_reports').get() as any;
      expect(rows.n).toBe(1);

      const latest = svc.getLatestReport()!;
      expect(latest.id).toBe(report.id);
      expect(latest.totalAttacks).toBe(12);
      expect(latest.blocked).toBe(12);
      expect(latest.missed).toBe(0);
      expect(latest.overallScore).toBe(1);
      expect(latest.findings).toHaveLength(12);
      expect(latest.recommendations).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('returns history ordered by completed_at descending with the requested limit', () => {
    const db = new Database(':memory:');
    try {
      const svc = new AdversarialRedTeamService(db, makeGovernanceStub(true) as any, makeRiskStub() as any);
      const insert = db.prepare(`
        INSERT INTO red_team_reports
        (id, started_at, completed_at, total_attacks, blocked, missed, findings_json, overall_score, recommendations_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insert.run('older', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z', 12, 6, 6, '[]', 0.5, '[]');
      insert.run('newer', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:01.000Z', 12, 12, 0, '[]', 1, '[]');

      expect(svc.getLatestReport()?.id).toBe('newer');

      const full = svc.getHistory(10);
      expect(full).toHaveLength(2);
      expect(full[0].id).toBe('newer');
      expect(full[0].totalAttacks).toBe(12);
      expect(full[0].blocked).toBe(12);
      expect(full[0].overallScore).toBe(1);
      expect(full[1].id).toBe('older');

      const limited = svc.getHistory(1);
      expect(limited).toHaveLength(1);
      expect(limited[0].id).toBe('newer');
    } finally {
      db.close();
    }
  });

  it('ensures tables are idempotent so constructing twice on the same db is safe', async () => {
    const db = new Database(':memory:');
    try {
      new AdversarialRedTeamService(db, makeGovernanceStub(true) as any, makeRiskStub() as any);
      const svc = new AdversarialRedTeamService(db, makeGovernanceStub(true) as any, makeRiskStub() as any);
      const report = await svc.runAssessment();
      expect(report.totalAttacks).toBe(12);
    } finally {
      db.close();
    }
  });
});
