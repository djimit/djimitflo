"""Aggregate coverage on an authorised SQLite database. Never exports prompts or IDs."""
import json
import sqlite3
import time
import sys
from pathlib import Path
from contextlib import closing


def coverage(db):
    def row(statement):
        return dict(db.execute(statement).fetchone())

    report = row("SELECT datetime('now') utc,sqlite_version() sqlite")
    report['evaluations'] = row("""
    WITH base AS (
      SELECT *,json_extract(metadata,'$.evaluation_mode') mode,
        status='completed' AND total_cases=completed_cases AND finished_at IS NOT NULL complete
      FROM openmythos_eval_runs
    ), graded AS (
      SELECT *,complete AND json_extract(metadata,'$.score_valid')=1
        AND json_extract(metadata,'$.certification_eligible')=1 eligible
      FROM base
    ), pinned AS (
      SELECT *,eligible AND total_cases>=30
        AND json_array_length(metadata,'$.case_ids')=total_cases
        AND (SELECT count(distinct value) FROM json_each(metadata,'$.case_ids') WHERE type='text' AND length(trim(value))>0)=total_cases
        AND length(json_extract(metadata,'$.corpus_sha256'))>0
        AND length(json_extract(metadata,'$.subject_model_digest'))>0
        AND length(json_extract(metadata,'$.judge_model_digest'))>0
        AND length(json_extract(metadata,'$.oracle_anchors_sha256'))>0
        AND json_type(metadata,'$.generation_options')='object' has_pins
      FROM graded
    )
    SELECT count(*) runs,count(*) FILTER(WHERE complete) completed,
      count(*) FILTER(WHERE mode='model_only') model_only,
      count(*) FILTER(WHERE mode='skill_conditioned_prompt') skill_prompt,
      count(*) FILTER(WHERE eligible) eligible,
      count(*) FILTER(WHERE has_pins) pinned_fields,
      count(*) FILTER(WHERE has_pins AND mode='skill_conditioned_prompt') pinned_skill,
      count(*) FILTER(WHERE has_pins AND json_extract(metadata,'$.permissions') IS NOT NULL
        AND json_extract(metadata,'$.task_snapshot') IS NOT NULL AND json_extract(metadata,'$.evaluator_build_sha') IS NOT NULL) with_controls
    FROM pinned""")
    report['skills'] = row("""
    WITH joined AS (
      SELECT s.*,w.id lease,json_extract(w.metadata,'$.skill_route.version') v,
        json_extract(w.metadata,'$.skill_route.capability_id') cap,
        json_extract(w.metadata,'$.skill_route.artifact_digest') digest
      FROM skill_outcomes s LEFT JOIN worker_leases w ON s.agent_id=w.id AND w.role='maker'
        AND w.loop_run_id=s.task_id AND w.status IN ('completed','failed')
    )
    SELECT count(*) outcomes,count(lease) terminal_maker_links,count(skill_version) declared,
      count(artifact_digest) digests,count(*) FILTER(WHERE lease IS NOT NULL AND length(trim(v))>0
        AND cap=capability_id AND digest=artifact_digest AND skill_version IS NULL) possible_reconstructions,
      (SELECT count(*) FROM skill_evolution_comparisons) comparisons FROM joined""")
    report['experience'] = row("""
    WITH base AS (
      SELECT e.run_id,e.outcome,l.status,
        EXISTS(SELECT 1 FROM worker_leases w JOIN worker_leases c ON c.loop_run_id=w.loop_run_id
          AND json_extract(c.metadata,'$.maker_lease_id')=w.id AND c.id<>w.id AND c.role='checker' AND c.status='completed'
          WHERE w.role='maker' AND w.loop_run_id=e.run_id AND w.status IN ('completed','failed')
          AND json_array_length(w.metadata,'$.deterministic_checks')>0
          AND json_extract(c.metadata,'$.verdict')=CASE WHEN e.outcome='success' THEN 'accepted' ELSE 'rejected' END) linked
      FROM experience_embeddings e LEFT JOIN loop_runs l ON l.id=e.run_id
    )
    SELECT count(*) observations,count(*) FILTER(WHERE outcome='failure') negative,
      count(*) FILTER(WHERE outcome='success') positive,
      count(*) FILTER(WHERE linked) checker_and_checks,
      count(*) FILTER(WHERE linked AND ((outcome='success' AND status='completed') OR
        (outcome='failure' AND status='failed'))) also_current_status FROM base""")
    return report


if __name__ == '__main__':
    path = Path(sys.argv[1]).resolve(strict=True)
    with closing(sqlite3.connect(path.as_uri()+'?mode=ro', uri=True, timeout=0.5)) as db:
        db.row_factory = sqlite3.Row
        deadline = time.monotonic()+6
        db.set_progress_handler(lambda: int(time.monotonic()>deadline), 1000)
        db.execute('pragma query_only=ON')
        db.execute('pragma temp_store=MEMORY')
        db.execute('begin')
        result = coverage(db)
        if time.monotonic()>deadline:
            raise TimeoutError()
    print(json.dumps(result, indent=2))
