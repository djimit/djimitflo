import { afterEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { createTestDb } from './helpers/test-db';
import { JudgeService, type ExpertAnswer, type JudgeVerdict } from '../services/judge-service';

const databases: Database.Database[] = [];
const db = () => {
  const database = createTestDb();
  databases.push(database);
  return database;
};

afterEach(() => databases.splice(0).forEach((database) => database.close()));

describe('JudgeService', () => {
  const sampleAnswers: ExpertAnswer[] = [
    {
      domain: 'security',
      content: 'The system implements end-to-end encryption using AES-256. This ensures data confidentiality.',
      source: 'arxiv',
      confidence: 0.9,
      evidence_refs: ['ref1', 'ref2', 'ref3'],
    },
    {
      domain: 'privacy',
      content: 'User data is encrypted at rest and in transit. No plaintext storage is used.',
      source: 'wikipedia',
      confidence: 0.8,
      evidence_refs: ['ref4'],
    },
  ];

  it('returns empty verdict for no answers', () => {
    const service = new JudgeService(db());
    const verdict = service.evaluate([]);
    expect(verdict.score).toBe(0);
    expect(verdict.confidence).toBe(0);
    expect(verdict.verification_status).toBe('unverifiable');
    expect(verdict.promotion_decision).toBe('INSUFFICIENT_EVIDENCE');
    expect(verdict.contradictions).toEqual([]);
    expect(verdict.recommendations).toEqual(['Provide at least one expert answer']);
    expect(verdict.reasoning).toBe('No expert answers to evaluate.');
    expect(verdict.sub_scores).toEqual({ evidence: 0, source: 0, consistency: 0, uncertainty: 0 });
    expect(verdict.score_kind).toBe('heuristic');
  });

  it('produces score between 0 and 100', () => {
    const service = new JudgeService(db());
    const verdict = service.evaluate(sampleAnswers);
    expect(verdict.score).toBeGreaterThanOrEqual(0);
    expect(verdict.score).toBeLessThanOrEqual(100);
  });

  it('includes sub-scores', () => {
    const service = new JudgeService(db());
    const verdict = service.evaluate(sampleAnswers);
    expect(verdict.sub_scores).toBeDefined();
    expect(verdict.sub_scores!.evidence).toBeGreaterThan(0);
  });

  it('penalizes internally repetitive answers', () => {
    const service = new JudgeService(db());
    const sentence = 'This control must be reviewed before deployment';
    const repetitive = service.evaluate([{
      domain: 'governance',
      content: Array(8).fill(sentence).join('. '),
      source: 'okf',
      confidence: 0.9,
    }]);
    const varied = service.evaluate([{
      domain: 'governance',
      content: [
        sentence,
        'The reviewer records evidence and a bounded decision',
        'Failed controls return to the owner with corrective actions',
        'Successful validation produces an auditable release record',
      ].join('. '),
      source: 'okf',
      confidence: 0.9,
    }]);
    expect(repetitive.sub_scores!.consistency).toBeLessThan(varied.sub_scores!.consistency);
    expect(repetitive.score).toBeLessThan(varied.score);
  });

  it('labels the score as heuristic', () => {
    const service = new JudgeService(db());
    const verdict = service.evaluate(sampleAnswers);
    expect(verdict.score_kind).toBe('heuristic');
    expect(verdict.reasoning).toContain('external verification required');
  });

  it('detects contradictions between opposite claims', () => {
    const service = new JudgeService(db());
    const contradictory: ExpertAnswer[] = [
      { domain: 'a', content: 'The system supports encryption at rest for all user data and ensures confidentiality through AES-256.', source: 'arxiv', confidence: 0.9, evidence_refs: ['r1'] },
      { domain: 'b', content: 'The system does not support encryption at rest for user data which means data is stored in plaintext.', source: 'wikipedia', confidence: 0.8, evidence_refs: ['r2'] },
    ];
    const verdict = service.evaluate(contradictory);
    expect(verdict.contradictions.length).toBeGreaterThan(0);
    expect(verdict.verification_status).toBe('contradicted');
    expect(verdict.promotion_decision).toBe('CONTRADICTED');
  });

  it('keeps consistent high-quality answers pending external verification', () => {
    const service = new JudgeService(db());
    const verdict = service.evaluate(sampleAnswers);
    expect(verdict.verification_status).toBe('pending');
    expect(verdict.promotion_decision).toBe('HUMAN_REVIEW_REQUIRED');
  });

  it('getApprovalAction returns auto_approve for high scores without contradictions', () => {
    const service = new JudgeService(db());
    const verdict = service.evaluate(sampleAnswers);
    if (verdict.score >= 80 && verdict.contradictions.length === 0) {
      expect(service.getApprovalAction(verdict)).toBe('auto_approve');
    }
  });

  it('stores and retrieves verdicts from database', () => {
    const service = new JudgeService(db());
    const verdict = service.evaluate(sampleAnswers);
    const retrieved = service.getVerdict(verdict.id);
    expect(retrieved).not.toBeNull();
    expect(retrieved!.score).toBe(verdict.score);
    expect(retrieved!.score_kind).toBe('heuristic');
  });

  it('getCalibrationError returns NaN with no reviews', () => {
    const service = new JudgeService(db());
    expect(Number.isNaN(service.getCalibrationError())).toBe(true);
  });

  it('recordCalibration enables ECE computation', () => {
    const service = new JudgeService(db());
    const verdict = service.evaluate(sampleAnswers);
    service.recordCalibration(verdict.id, 0.85);
    const ece = service.getCalibrationError();
    expect(Number.isNaN(ece)).toBe(false);
    expect(ece).toBeGreaterThanOrEqual(0);
  });

  it('rejects calibration outcomes outside the probability range', () => {
    const service = new JudgeService(db());
    const verdict = service.evaluate(sampleAnswers);
    expect(() => service.recordCalibration(verdict.id, 85)).toThrow('ACTUAL_OUTCOME_MUST_BE_BETWEEN_0_AND_1');
  });

  it('verdict history returns most recent first', () => {
    const service = new JudgeService(db());
    service.evaluate(sampleAnswers);
    service.evaluate([sampleAnswers[0]]);
    const history = service.getVerdictHistory(5);
    expect(history.length).toBe(2);
  });

  // --- scoreEvidence boundary tests ---

  it('scores evidence 1.5 per answer when 3+ refs are present', () => {
    const service = new JudgeService(db());
    const v = service.evaluate([{ domain: 'x', content: 'Short content here.', source: 'arxiv', confidence: 0.9, evidence_refs: ['r1', 'r2', 'r3'] }]);
    expect(v.sub_scores!.evidence).toBe(150);
  });

  it('scores evidence 1.0 per answer when exactly 1 ref is present', () => {
    const service = new JudgeService(db());
    const v = service.evaluate([{ domain: 'x', content: 'Short content here.', source: 'arxiv', confidence: 0.9, evidence_refs: ['r1'] }]);
    expect(v.sub_scores!.evidence).toBe(100);
  });

  it('scores evidence 0.6 when no refs but content exceeds 200 chars', () => {
    const service = new JudgeService(db());
    const v = service.evaluate([{ domain: 'x', content: 'A'.repeat(210), source: 'arxiv', confidence: 0.9, evidence_refs: [] }]);
    expect(v.sub_scores!.evidence).toBe(60);
  });

  it('scores evidence 0.3 when no refs and short content', () => {
    const service = new JudgeService(db());
    const v = service.evaluate([{ domain: 'x', content: 'Short.', source: 'arxiv', confidence: 0.9, evidence_refs: [] }]);
    expect(v.sub_scores!.evidence).toBe(30);
  });

  it('treats missing evidence_refs as zero refs', () => {
    const service = new JudgeService(db());
    const v = service.evaluate([{ domain: 'x', content: 'A'.repeat(210), source: 'arxiv', confidence: 0.9 }]);
    expect(v.sub_scores!.evidence).toBe(60);
  });

  // --- scoreSources weight tests ---

  it('weights arxiv source at 1.0', () => {
    const service = new JudgeService(db());
    const v = service.evaluate([{ domain: 'x', content: 'Short content here.', source: 'arxiv', confidence: 0.9, evidence_refs: ['r1'] }]);
    expect(v.sub_scores!.source).toBe(100);
  });

  it('weights wikipedia source at 0.8', () => {
    const service = new JudgeService(db());
    const v = service.evaluate([{ domain: 'x', content: 'Short content here.', source: 'wikipedia', confidence: 0.8, evidence_refs: ['r1'] }]);
    expect(v.sub_scores!.source).toBe(80);
  });

  it('weights okf source at 0.7', () => {
    const service = new JudgeService(db());
    const v = service.evaluate([{ domain: 'x', content: 'Short content here.', source: 'okf', confidence: 0.8, evidence_refs: ['r1'] }]);
    expect(v.sub_scores!.source).toBe(70);
  });

  it('weights unknown source at 0.4', () => {
    const service = new JudgeService(db());
    const v = service.evaluate([{ domain: 'x', content: 'Short content here.', source: 'mystery', confidence: 0.8, evidence_refs: ['r1'] }]);
    expect(v.sub_scores!.source).toBe(40);
  });

  // --- scoreBundleSources tests ---

  it('uses bundle facts with file_line type at full weight', () => {
    const service = new JudgeService(db());
    const v = service.evaluate(
      [{ domain: 'x', content: 'Short content.', source: 'arxiv', confidence: 0.9, evidence_refs: ['ref1'] }],
      [{ source_ref: 'ref1', source_type: 'file_line', confidence: 1.0 }],
    );
    expect(v.sub_scores!.source).toBe(100);
  });

  it('uses bundle facts with readme_heading type at 0.75 weight', () => {
    const service = new JudgeService(db());
    const v = service.evaluate(
      [{ domain: 'x', content: 'Short content.', source: 'arxiv', confidence: 0.9, evidence_refs: ['ref1'] }],
      [{ source_ref: 'ref1', source_type: 'readme_heading', confidence: 1.0 }],
    );
    expect(v.sub_scores!.source).toBe(75);
  });

  it('uses bundle facts with unknown source_type at 0.6 default', () => {
    const service = new JudgeService(db());
    const v = service.evaluate(
      [{ domain: 'x', content: 'Short content.', source: 'arxiv', confidence: 0.9, evidence_refs: ['ref1'] }],
      [{ source_ref: 'ref1', source_type: 'mystery', confidence: 1.0 }],
    );
    expect(v.sub_scores!.source).toBe(60);
  });

  it('assigns 0.5 for bundle refs with no matching fact', () => {
    const service = new JudgeService(db());
    const v = service.evaluate(
      [{ domain: 'x', content: 'Short content.', source: 'arxiv', confidence: 0.9, evidence_refs: ['refX'] }],
      [{ source_ref: 'ref1', source_type: 'file_line', confidence: 1.0 }],
    );
    expect(v.sub_scores!.source).toBe(50);
  });

  it('assigns 0.3 for bundle answers with no refs', () => {
    const service = new JudgeService(db());
    const v = service.evaluate(
      [{ domain: 'x', content: 'Short content.', source: 'arxiv', confidence: 0.9, evidence_refs: [] }],
      [{ source_ref: 'ref1', source_type: 'file_line', confidence: 1.0 }],
    );
    expect(v.sub_scores!.source).toBe(30);
  });

  it('scales bundle score by fact confidence', () => {
    const service = new JudgeService(db());
    const v = service.evaluate(
      [{ domain: 'x', content: 'Short content.', source: 'arxiv', confidence: 0.9, evidence_refs: ['ref1'] }],
      [{ source_ref: 'ref1', source_type: 'file_line', confidence: 0.5 }],
    );
    expect(v.sub_scores!.source).toBe(50);
  });

  // --- calculateConfidence tests ---

  it('computes confidence as average of answer confidences', () => {
    const service = new JudgeService(db());
    const v = service.evaluate([{ domain: 'x', content: 'Short content here.', source: 'arxiv', confidence: 0.9, evidence_refs: ['r1'] }]);
    expect(v.confidence).toBeCloseTo(0.9, 10);
  });

  it('computes confidence for multiple answers', () => {
    const service = new JudgeService(db());
    const v = service.evaluate([
      { domain: 'a', content: 'Short content here.', source: 'arxiv', confidence: 0.9, evidence_refs: ['r1'] },
      { domain: 'b', content: 'Other content here.', source: 'arxiv', confidence: 0.7, evidence_refs: ['r2'] },
    ]);
    expect(v.confidence).toBeCloseTo(0.8, 10);
  });

  // --- scoreUncertainty tests ---

  it('penalizes low confidence answers in uncertainty sub-score', () => {
    const service = new JudgeService(db());
    const v = service.evaluate([{ domain: 'x', content: 'Short.', source: 'unknown', confidence: 0.2 }]);
    expect(v.sub_scores!.uncertainty).toBe(135);
  });

  it('keeps uncertainty low for high confidence answers', () => {
    const service = new JudgeService(db());
    const v = service.evaluate([{ domain: 'x', content: 'Short content here.', source: 'arxiv', confidence: 0.9, evidence_refs: ['r1', 'r2', 'r3'] }]);
    expect(v.sub_scores!.uncertainty).toBe(7);
  });

  // --- generateRecommendations tests ---

  it('emits "Knowledge verified" when all quality gates pass', () => {
    const service = new JudgeService(db());
    const v = service.evaluate([
      { domain: 'a', content: 'The system implements end-to-end encryption using AES-256. This ensures data confidentiality.', source: 'arxiv', confidence: 0.9, evidence_refs: ['r1', 'r2', 'r3'] },
      { domain: 'b', content: 'User data is encrypted at rest and in transit. No plaintext storage is used.', source: 'wikipedia', confidence: 0.8, evidence_refs: ['r4'] },
      { domain: 'c', content: 'Regular audits verify the encryption implementation and key management practices.', source: 'okf', confidence: 0.85, evidence_refs: ['r5', 'r6'] },
    ]);
    expect(v.recommendations).toEqual(['Knowledge verified — safe to integrate into graph']);
  });

  it('recommends more domains when fewer than 3 answers', () => {
    const service = new JudgeService(db());
    const v = service.evaluate(sampleAnswers);
    expect(v.recommendations).toContain('Consider adding more expert domains for broader coverage');
  });

  it('recommends seeking evidence when score is low', () => {
    const service = new JudgeService(db());
    const v = service.evaluate([{ domain: 'x', content: 'Short.', source: 'unknown', confidence: 0.2 }]);
    expect(v.recommendations).toContain('Evidence quality is low — seek additional sources');
  });

  it('recommends verifying sources when confidence is low', () => {
    const service = new JudgeService(db());
    const v = service.evaluate([{ domain: 'x', content: 'Short.', source: 'unknown', confidence: 0.2 }]);
    expect(v.recommendations).toContain('1 expert(s) with low confidence — verify sources');
  });

  it('flags contradictions in recommendations', () => {
    const service = new JudgeService(db());
    const v = service.evaluate([
      { domain: 'a', content: 'The system supports encryption at rest for all user data and ensures confidentiality through AES-256.', source: 'arxiv', confidence: 0.9, evidence_refs: ['r1'] },
      { domain: 'b', content: 'The system does not support encryption at rest for user data which means data is stored in plaintext.', source: 'wikipedia', confidence: 0.8, evidence_refs: ['r2'] },
    ]);
    expect(v.recommendations.some(r => r.includes('contradiction(s) detected'))).toBe(true);
  });

  // --- decidePromotion tests ---

  it('decidePromotion returns CONTRADICTED when contradictions exist', () => {
    const service = new JudgeService(db());
    const decision = service.decidePromotion(90, ['contradiction'], sampleAnswers);
    expect(decision).toBe('CONTRADICTED');
  });

  it('decidePromotion returns INSUFFICIENT_EVIDENCE when no answers have evidence', () => {
    const service = new JudgeService(db());
    const answers: ExpertAnswer[] = [
      { domain: 'x', content: 'Short content here.', source: 'none', confidence: 0.9, evidence_refs: [] },
    ];
    expect(service.decidePromotion(90, [], answers)).toBe('INSUFFICIENT_EVIDENCE');
  });

  it('decidePromotion returns INSUFFICIENT_EVIDENCE when source is none despite refs', () => {
    const service = new JudgeService(db());
    const answers: ExpertAnswer[] = [
      { domain: 'x', content: 'Short content here.', source: 'none', confidence: 0.9, evidence_refs: ['r1'] },
    ];
    expect(service.decidePromotion(90, [], answers)).toBe('INSUFFICIENT_EVIDENCE');
  });

  it('decidePromotion returns HUMAN_REVIEW_REQUIRED when evidenced and score >= 50', () => {
    const service = new JudgeService(db());
    expect(service.decidePromotion(50, [], sampleAnswers)).toBe('HUMAN_REVIEW_REQUIRED');
  });

  it('decidePromotion returns UNVERIFIABLE when evidenced but score < 50', () => {
    const service = new JudgeService(db());
    expect(service.decidePromotion(49, [], sampleAnswers)).toBe('UNVERIFIABLE');
  });

  // --- getApprovalAction tests ---

  const mkVerdict = (score: number, contradictions: string[] = []): JudgeVerdict => ({
    id: 'test', score, confidence: 0.5, reasoning: '', contradictions, recommendations: [],
    verification_status: 'pending', promotion_decision: 'HUMAN_REVIEW_REQUIRED',
    created_at: '', score_kind: 'heuristic',
  });

  it('getApprovalAction auto-approves score 80 with no contradictions', () => {
    const service = new JudgeService(db());
    expect(service.getApprovalAction(mkVerdict(80))).toBe('auto_approve');
  });

  it('getApprovalAction does not auto-approve score 80 with contradictions', () => {
    const service = new JudgeService(db());
    expect(service.getApprovalAction(mkVerdict(80, ['c']))).toBe('human_review');
  });

  it('getApprovalAction human-reviews score 60', () => {
    const service = new JudgeService(db());
    expect(service.getApprovalAction(mkVerdict(60))).toBe('human_review');
  });

  it('getApprovalAction human-reviews score 79 with no contradictions', () => {
    const service = new JudgeService(db());
    expect(service.getApprovalAction(mkVerdict(79))).toBe('human_review');
  });

  it('getApprovalAction rejects score 59', () => {
    const service = new JudgeService(db());
    expect(service.getApprovalAction(mkVerdict(59))).toBe('reject');
  });

  // --- recordCalibration boundary tests ---

  it('accepts calibration outcome of 0', () => {
    const service = new JudgeService(db());
    const v = service.evaluate(sampleAnswers);
    expect(() => service.recordCalibration(v.id, 0)).not.toThrow();
  });

  it('accepts calibration outcome of 1', () => {
    const service = new JudgeService(db());
    const v = service.evaluate(sampleAnswers);
    expect(() => service.recordCalibration(v.id, 1)).not.toThrow();
  });

  it('rejects NaN calibration outcome', () => {
    const service = new JudgeService(db());
    const v = service.evaluate(sampleAnswers);
    expect(() => service.recordCalibration(v.id, NaN)).toThrow('ACTUAL_OUTCOME_MUST_BE_BETWEEN_0_AND_1');
  });

  it('rejects negative calibration outcome', () => {
    const service = new JudgeService(db());
    const v = service.evaluate(sampleAnswers);
    expect(() => service.recordCalibration(v.id, -0.1)).toThrow('ACTUAL_OUTCOME_MUST_BE_BETWEEN_0_AND_1');
  });

  it('rejects calibration outcome above 1', () => {
    const service = new JudgeService(db());
    const v = service.evaluate(sampleAnswers);
    expect(() => service.recordCalibration(v.id, 1.1)).toThrow('ACTUAL_OUTCOME_MUST_BE_BETWEEN_0_AND_1');
  });

  // --- getCalibrationError ECE computation tests ---

  it('computes exact ECE for a single calibrated verdict', () => {
    const service = new JudgeService(db());
    const v = service.evaluate(sampleAnswers);
    service.recordCalibration(v.id, 1.0);
    const ece = service.getCalibrationError();
    expect(ece).toBeCloseTo(Math.abs(1.0 - v.score / 100), 10);
  });

  it('computes ECE of 0 when outcome matches predicted score fraction', () => {
    const service = new JudgeService(db());
    const v = service.evaluate(sampleAnswers);
    service.recordCalibration(v.id, v.score / 100);
    expect(service.getCalibrationError()).toBeCloseTo(0, 10);
  });

  // --- getVerdict / getVerdictHistory edge cases ---

  it('getVerdict returns null for unknown id', () => {
    const service = new JudgeService(db());
    expect(service.getVerdict('nonexistent')).toBeNull();
  });

  it('getVerdictHistory respects limit', () => {
    const service = new JudgeService(db());
    for (let i = 0; i < 5; i++) service.evaluate(sampleAnswers);
    expect(service.getVerdictHistory(3).length).toBe(3);
    expect(service.getVerdictHistory(10).length).toBe(5);
  });

  // --- reasoning content ---

  it('reasoning includes sub-score percentages and answer count', () => {
    const service = new JudgeService(db());
    const v = service.evaluate(sampleAnswers);
    expect(v.reasoning).toContain('Heuristic triage of 2 expert answer(s)');
    expect(v.reasoning).toContain('Evidence: 125');
    expect(v.reasoning).toContain('Source: 90');
  });
});
