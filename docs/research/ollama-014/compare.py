"""Loopback only. No raw text or configurable URLs sent to the model."""
import argparse
import http.client
import json
import time
from pathlib import Path

MODEL = 'qwen2.5-coder:latest'
DIGEST = 'dae161e27b0e90dd1856c8bb3209201fd6736d8eb66298e75ed87571486f4364'
LABELS = ['success', 'application_error', 'timeout', 'oom', 'unknown']


def classify(event):
    result = event.get('result')
    code = event.get('exit')
    if type(code) is not int or code < 0:
        return 'unknown'
    if result == 'success' and code == 0 and event.get('verified') is True:
        return 'success'
    if code and event.get('verified') is False:
        return {'timeout':'timeout', 'oom-kill':'oom', 'exit-code':'application_error'}.get(result, 'unknown')
    return 'unknown'


def api(path, body=None):
    conn = http.client.HTTPConnection('127.0.0.1', 11434, timeout=40)
    try:
        conn.request('POST' if body else 'GET', '/api/'+path, json.dumps(body) if body else None,
                     {'Content-Type':'application/json'})
        response = conn.getresponse()
        if response.status != 200:
            raise ValueError('local endpoint unavailable')
        return json.loads(response.read(1048576))
    finally:
        conn.close()


def predict(route, event):
    if route == 'rule':
        return classify(event), 0
    prompt = 'Classify this worker termination. Choose one of '+', '.join(LABELS)+'. '
    if route == 'specialist':
        prompt += ('Interpret systemd Result. Signal alone does not establish cause. '
                   'Require verified completion for success. Nonzero exit-code means application_error. ')
    out = api('generate', dict(model=MODEL, prompt=prompt+json.dumps(event), stream=False,
               options=dict(temperature=0, seed=14, num_predict=24, num_ctx=1024),
               format={'type':'object','properties':{'label':{'type':'string','enum':LABELS}},
                       'required':['label'],'additionalProperties':False}))
    counts = [out.get(key) for key in ('prompt_eval_count','eval_count')]
    tokens = sum(counts) if all(type(x) is int and x >= 0 for x in counts) else None
    try:
        label = json.loads(out['response'])['label']
    except (KeyError, ValueError, TypeError):
        return None, tokens
    valid = out.get('done_reason') == 'stop' and label in LABELS
    return label if valid else None, tokens


def aggregate(rows):
    hits = sum(r['correct'] for r in rows)
    missing = sum(r['tokens'] is None for r in rows)
    return dict(attempts=len(rows), hits=hits, missing_tokens=missing,
                incomplete=sum(r['answer'] is None for r in rows),
                tokens_per_hit=sum(r['tokens'] for r in rows)/hits if hits and not missing else None,
                ms_per_hit=sum(r['ms'] for r in rows)/hits if hits else None,
                euros_per_hit=None)


def main():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument('--apply', action='store_true')
    if not parser.parse_args().apply:
        print('Dry run: GET /api/tags then 30 POST /api/generate on 127.0.0.1:11434')
        return
    data = [json.loads(line) for line in Path('observations.jsonl').read_text().splitlines()]
    if [r['expected'] for r in data] != ['application_error','unknown','timeout','oom','success']*3:
        raise ValueError('incomplete injection sequence')
    if not any(m['name']==MODEL and m['digest']==DIGEST for m in api('tags')['models']):
        raise ValueError('model mismatch')
    rows = {r:[] for r in ('rule','local','specialist')}
    for i, record in enumerate(data):
        event = {k:record['observed'][k] for k in ('result','exit','verified')}
        if (event['result'] not in ('signal','timeout','success','exit-code','oom-kill')
                or type(event['exit']) is not int or not 0 <= event['exit'] <= 255
                or type(event['verified']) is not bool):
            raise ValueError('unexpected input')
        for route in (list(rows) if i%2==0 else list(rows)[::-1]):
            start = time.perf_counter_ns()
            try:
                answer, tokens = predict(route, event)
            except (ValueError, OSError, http.client.HTTPException):
                answer, tokens = None, None
            rows[route].append(dict(answer=answer, correct=answer==record['expected'],
                               tokens=tokens, ms=(time.perf_counter_ns()-start)/1e6))
    print(json.dumps(dict(shared_ms=sum(r['observed']['ms'] for r in data),
                          summary={k:aggregate(v) for k,v in rows.items()}, rows=rows), indent=2))


if __name__ == '__main__':
    main()
