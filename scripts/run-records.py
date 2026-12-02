#!/usr/bin/env python3
"""Run records: copy what a Workflow run left in Claude Code's transcripts into a durable folder, before Claude Code
deletes the transcripts (`cleanupPeriodDays`, 30 days by default).

  python3 -I scripts/run-records.py --out <dir> [--projects <dir>] [--run <wf id>]... [--all] [--force]
  python3 -I scripts/run-records.py --summary <run records dir>...

Extract mode finds every Workflow run under <projects> (default ~/.claude/projects): a run is a directory
<project>/<session>/subagents/workflows/wf_*/ holding journal.jsonl and one agent-<id>.jsonl per agent, plus the run
file <project>/<session>/workflows/wf_*.json when the run finished. Only loop runs are taken (wave-loop, spec-review,
chain-loop, or a journal with loop role labels) unless --all is given. Each run is written to
<out>/<project>/<run id>/, where <project> is the run's args.project.name, or the project named by the session's
Workflow launch, or "unknown":

  run.json        the run file without the workflow source (scriptSha256 and scriptBytes instead); absent for a run that
                  never finished
  journal.jsonl   the Workflow journal (agent starts and their structured results)
  agents.jsonl    one line per agent: label, role, task, round, phase, models, start and end, seconds, API calls, usage
                  by kind (fresh input, cache write, cache read, output), peak context, priced cost, tool calls by name,
                  tool errors, permission decisions, and the agent's last text (at most 4000 characters)
  timeline.jsonl  one line per tool call: time, agent, tool, what (the command, path or pattern; at most 300
                  characters), milliseconds to its result, error, result size
  manifest.json   the sources, the extractor version, the price table date, counts, and the human messages sent in the
                  run's session while the run was going (interventions)

The orchestrating session's own record goes to <out>/_sessions/<claude project dir>/<session id>.jsonl: the human
messages (time, text at most 2000 characters) and every Workflow launch with the run id it returned.

Nothing else is kept: no prompts, no tool output, no file contents. Every string written passes through a redaction of
the secret shapes the hookify rules block (API keys, GitHub tokens, AWS keys, JWTs, database URLs with a password).
A run whose sources have not changed since its last extraction is skipped unless --force is given, so the command can
run after every wave and on a schedule.

Summary mode prints, for one or more run records directories, tokens and priced cost per role and the totals. Cost is
API-equivalent dollars from the price table below, with cache writes at the 1-hour rate and, in brackets, the 5-minute
rate (the transcripts do not say which applied). On a subscription read it as a share of usage, not as a bill.

Why tokens are counted here and not taken from the run file: a Workflow agent's `tokens` is the size of its last API
call's context, not what it processed, so it under-counts long agents by 10x or more and over-weights short relays.

Exit codes: 0 done, 2 bad usage.
"""
import argparse
import glob
import hashlib
import json
import os
import re
import sys
from datetime import datetime, timezone

VERSION = 1
# $ per million tokens: base input, 5-minute cache write, 1-hour cache write, cache read, output.
# Source: platform.claude.com/docs/en/about-claude/pricing, read 2026-12-01. Haiku 5.5 has a second tier for prompts
# over 100,000 tokens. A model not in the table gets cost null.
PRICES_AS_OF = '2026-12-01'
PRICES = {
    'claude-haiku-5-5': (0.10, 0.125, 0.20, 0.01, 0.50),
    'claude-sonnet-5-5': (2.0, 2.5, 4.0, 0.10, 10.0),
    'claude-opus-5-5': (4.0, 5.0, 8.0, 0.20, 20.0),
    'claude-fable-5-1': (10.0, 12.5, 20.0, 0.25, 50.0),
    'claude-fable-5-2': (8.0, 10.0, 16.0, 0.20, 40.0),
}
HAIKU_LONG = (0.50, 0.625, 1.0, 0.05, 2.50)
HAIKU_LONG_OVER = 100_000

LOOP_WORKFLOWS = {'wave-loop', 'spec-review', 'chain-loop'}
LOOP_ROLES = {'worker', 'critic', 'merge', 'ci', 'preflight', 'impact', 'test-edits', 'integration', 'reviewer',
              'adversary', 'spike', 'reality', 'main', 'dep-state', 'isolation', 'writer'}
USAGE_KEYS = ('input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens')
USAGE_NAMES = ('fresh', 'cacheWrite', 'cacheRead', 'output')

SECRETS = [
    re.compile(r'sk-ant-[A-Za-z0-9_\-]{8,}'),
    re.compile(r'\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}'),
    re.compile(r'\bgithub_pat_[A-Za-z0-9_]{20,}'),
    re.compile(r'\b(?:AKIA|ASIA)[A-Z0-9]{16}\b'),
    re.compile(r'\beyJ[A-Za-z0-9_\-]{8,}\.eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}'),
    re.compile(r'\bsb_(?:secret|publishable)_[A-Za-z0-9_\-]{8,}'),
    re.compile(r'\bxox[abprs]-[A-Za-z0-9\-]{10,}'),
]
DB_URL = re.compile(r'\b((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis)://[^:/\s@]+:)[^@\s]+@')


def redact(s):
    if not isinstance(s, str):
        return s
    for p in SECRETS:
        s = p.sub('[REDACTED]', s)
    return DB_URL.sub(r'\1[REDACTED]@', s)


def redact_deep(v):
    if isinstance(v, str):
        return redact(v)
    if isinstance(v, list):
        return [redact_deep(x) for x in v]
    if isinstance(v, dict):
        return {k: redact_deep(x) for k, x in v.items()}
    return v


def read_jsonl(path):
    out = []
    try:
        with open(path, encoding='utf-8', errors='replace') as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    out.append(json.loads(line))
                except ValueError:
                    continue
    except OSError:
        pass
    return out


def ts(s):
    try:
        return datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp()
    except (AttributeError, ValueError):
        return None


def slug(name):
    s = re.sub(r'[^a-z0-9]+', '-', str(name).lower()).strip('-')
    return s or 'unknown'


def parse_label(label):
    role, _, rest = (label or '?').partition(':')
    role = role.split(' ')[0]
    parts = rest.split()
    task = parts[0] if parts else None
    rnd = None
    for p in parts[1:]:
        m = re.fullmatch(r'r(\d+)', p)
        if m:
            rnd = int(m.group(1))
    return role, task, rnd


def price(model, u):
    """(cost with 1-hour writes, cost with 5-minute writes) for one API call, or None for an unpriced model."""
    p = PRICES.get(model)
    if p is None:
        return None
    fresh, write, read, out = (u.get(k) or 0 for k in USAGE_KEYS)
    if model == 'claude-haiku-5-5' and fresh + write + read > HAIKU_LONG_OVER:
        p = HAIKU_LONG
    base = fresh * p[0] + read * p[3] + out * p[4]
    return ((base + write * p[2]) / 1e6, (base + write * p[1]) / 1e6)


def text_of(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return '\n'.join(b.get('text', '') for b in content if isinstance(b, dict) and b.get('type') == 'text')
    return ''


def tool_what(name, inp):
    if not isinstance(inp, dict):
        return ''
    if name == 'Bash':
        s = inp.get('command', '')
    elif name in ('Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'):
        s = inp.get('file_path') or inp.get('notebook_path') or ''
    elif name in ('Glob', 'Grep'):
        s = ' '.join(str(x) for x in (inp.get('pattern'), inp.get('path')) if x)
    elif name == 'StructuredOutput':
        s = 'keys: ' + ','.join(sorted(inp.keys()))
    elif name in ('Agent', 'Task'):
        s = inp.get('description') or ''
    else:
        s = json.dumps(inp)[:120]
    return redact(str(s))[:300]


def result_chars(content):
    if isinstance(content, str):
        return len(content)
    if isinstance(content, list):
        return sum(len(b.get('text', '')) for b in content if isinstance(b, dict))
    return 0


def read_agent(path, label):
    """One agent's record line and its timeline lines from its transcript."""
    role, task, rnd = parse_label(label)
    aid = os.path.basename(path)[len('agent-'):-len('.jsonl')]
    meta = {}
    try:
        with open(path[:-len('.jsonl')] + '.meta.json') as f:
            meta = json.load(f)
    except (OSError, ValueError):
        pass
    usage = dict.fromkeys(USAGE_NAMES, 0)
    cost1h = cost5m = 0.0
    priced = True
    seen, models, tools, decisions = set(), {}, {}, {}
    calls = peak = errors = 0
    first = last = None
    last_text = ''
    pending, timeline = {}, []
    for e in read_jsonl(path):
        t = e.get('timestamp')
        if t:
            first = first or t
            last = t
        pd = e.get('permissionDecision')
        if isinstance(pd, dict) and pd.get('decision'):
            decisions[pd['decision']] = decisions.get(pd['decision'], 0) + 1
        m = e.get('message') if isinstance(e.get('message'), dict) else {}
        content = m.get('content')
        if e.get('type') == 'assistant':
            u, mid, model = m.get('usage'), m.get('id'), m.get('model')
            if isinstance(u, dict) and mid not in seen and model != '<synthetic>':
                seen.add(mid)
                calls += 1
                for k, n in zip(USAGE_KEYS, USAGE_NAMES):
                    usage[n] += u.get(k) or 0
                peak = max(peak, sum((u.get(k) or 0) for k in USAGE_KEYS[:3]))
                if model:
                    models[model] = models.get(model, 0) + 1
                c = price(model, u)
                if c is None:
                    priced = False
                else:
                    cost1h += c[0]
                    cost5m += c[1]
            if isinstance(content, list):
                for b in content:
                    if not isinstance(b, dict):
                        continue
                    if b.get('type') == 'text' and b.get('text', '').strip():
                        last_text = b['text']
                    elif b.get('type') == 'tool_use':
                        name = b.get('name', '?')
                        tools[name] = tools.get(name, 0) + 1
                        line = {'t': t, 'agent': aid, 'label': label, 'tool': name, 'what': tool_what(name, b.get('input')),
                                'ms': None, 'error': False, 'resultChars': None}
                        pending[b.get('id')] = line
                        timeline.append(line)
        elif e.get('type') == 'user' and isinstance(content, list):
            for b in content:
                if isinstance(b, dict) and b.get('type') == 'tool_result':
                    line = pending.pop(b.get('tool_use_id'), None)
                    if line is None:
                        continue
                    t0, t1 = ts(line['t']), ts(t)
                    line['ms'] = round((t1 - t0) * 1000) if t0 is not None and t1 is not None else None
                    line['error'] = bool(b.get('is_error'))
                    line['resultChars'] = result_chars(b.get('content'))
                    errors += line['error']
    f0, f1 = ts(first), ts(last)
    agent = {
        'agentId': aid, 'label': label, 'role': role, 'task': task, 'round': rnd,
        'agentType': meta.get('agentType'), 'phase': meta.get('workflowPhase'),
        'models': models, 'start': first, 'end': last,
        'seconds': round(f1 - f0) if f0 is not None and f1 is not None else None,
        'calls': calls, 'usage': usage, 'peakContext': peak,
        # null when any call used a model with no price, so a partial sum is never mistaken for the whole
        'cost': {'cache1h': round(cost1h, 6), 'cache5m': round(cost5m, 6)} if priced else None,
        'tools': tools, 'toolErrors': errors, 'permission': decisions,
        'lastText': redact(last_text)[:4000],
    }
    return agent, timeline


def is_loop_run(run_file, labels):
    if run_file and run_file.get('workflowName') in LOOP_WORKFLOWS:
        return True
    return any(parse_label(l)[0] in LOOP_ROLES for l in labels)


def session_record(session_path):
    """Human messages and Workflow launches (with the run id each returned) from a session transcript."""
    out, launches = [], {}
    for e in read_jsonl(session_path):
        m = e.get('message') if isinstance(e.get('message'), dict) else {}
        content, t = m.get('content'), e.get('timestamp')
        if e.get('type') == 'user' and not e.get('isMeta') and not e.get('isSidechain'):
            if isinstance(content, list) and any(isinstance(b, dict) and b.get('type') == 'tool_result' for b in content):
                for b in content:
                    if isinstance(b, dict) and b.get('type') == 'tool_result' and b.get('tool_use_id') in launches:
                        found = re.search(r'\bwf_[0-9a-f]{8}-[0-9a-f]{3}\b', text_of(b.get('content')) or json.dumps(b.get('content')))
                        launches[b['tool_use_id']]['runId'] = found.group(0) if found else None
                continue
            text = text_of(content)
            if not text.strip():
                continue
            kind = 'notification' if re.match(r'\s*<(task-notification|system-reminder|local-command|command-)', text) else 'human'
            out.append({'t': t, 'kind': kind, 'text': redact(text)[:2000]})
        elif e.get('type') == 'assistant' and isinstance(content, list):
            for b in content:
                if isinstance(b, dict) and b.get('type') == 'tool_use' and b.get('name') == 'Workflow':
                    inp = b.get('input') if isinstance(b.get('input'), dict) else {}
                    args = inp.get('args') if isinstance(inp.get('args'), dict) else {}
                    proj = args.get('project') if isinstance(args.get('project'), dict) else {}
                    rec = {'t': t, 'kind': 'workflow', 'name': inp.get('name'), 'scriptPath': inp.get('scriptPath'),
                           'resumeFromRunId': inp.get('resumeFromRunId'), 'project': proj.get('name'),
                           'wave': args.get('wave'), 'runId': None}
                    launches[b.get('id')] = rec
                    out.append(rec)
    return out


def source_signature(paths):
    h = hashlib.sha256()
    for p in sorted(paths):
        try:
            st = os.stat(p)
        except OSError:
            continue
        h.update(f'{p}\0{st.st_size}\0{int(st.st_mtime)}\n'.encode())
    return h.hexdigest()


def write_jsonl(path, rows):
    with open(path, 'w', encoding='utf-8') as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + '\n')


def extract(args):
    projects = os.path.expanduser(args.projects)
    out_root = os.path.expanduser(args.out)
    sessions_cache, done, skipped, ignored = {}, 0, 0, 0
    for run_dir in sorted(glob.glob(os.path.join(projects, '*', '*', 'subagents', 'workflows', 'wf_*'))):
        run_id = os.path.basename(run_dir)
        if args.run and run_id not in args.run:
            continue
        journal_path = os.path.join(run_dir, 'journal.jsonl')
        if not os.path.exists(journal_path):
            continue
        session_dir = os.path.dirname(os.path.dirname(os.path.dirname(run_dir)))
        proj_dir = os.path.dirname(session_dir)
        session_id = os.path.basename(session_dir)
        run_path = os.path.join(session_dir, 'workflows', run_id + '.json')
        run_file = None
        if os.path.exists(run_path):
            try:
                with open(run_path, encoding='utf-8') as f:
                    run_file = json.load(f)
            except (OSError, ValueError):
                run_file = None
        journal = read_jsonl(journal_path)
        labels = {e['agentId']: e.get('label', '?') for e in journal if e.get('type') == 'started' and e.get('agentId')}
        if not args.all and not is_loop_run(run_file, labels.values()):
            ignored += 1
            continue
        session_path = session_dir + '.jsonl'
        if session_path not in sessions_cache:
            sessions_cache[session_path] = session_record(session_path) if os.path.exists(session_path) else []
        sess = sessions_cache[session_path]
        project = None
        if isinstance(run_file, dict):
            a = run_file.get('args') if isinstance(run_file.get('args'), dict) else {}
            p = a.get('project') if isinstance(a.get('project'), dict) else {}
            r = run_file.get('result') if isinstance(run_file.get('result'), dict) else {}
            project = p.get('name') or r.get('project')
        if not project:
            project = next((r['project'] for r in sess if r.get('kind') == 'workflow' and r.get('runId') == run_id and r.get('project')), None)
        dest = os.path.join(out_root, slug(project or 'unknown'), run_id)
        agent_files = sorted(glob.glob(os.path.join(run_dir, 'agent-*.jsonl')))
        sig = source_signature([journal_path, run_path] + agent_files)
        manifest_path = os.path.join(dest, 'manifest.json')
        if not args.force and os.path.exists(manifest_path):
            try:
                with open(manifest_path) as f:
                    if json.load(f).get('sourceSignature') == sig:
                        skipped += 1
                        continue
            except (OSError, ValueError):
                pass
        os.makedirs(dest, exist_ok=True)
        agents, timeline = [], []
        for path in agent_files:
            aid = os.path.basename(path)[len('agent-'):-len('.jsonl')]
            a, tl = read_agent(path, labels.get(aid, 'unlabelled'))
            agents.append(a)
            timeline.extend(tl)
        agents.sort(key=lambda a: a['start'] or '')
        timeline.sort(key=lambda r: r['t'] or '')
        write_jsonl(os.path.join(dest, 'agents.jsonl'), agents)
        write_jsonl(os.path.join(dest, 'timeline.jsonl'), timeline)
        write_jsonl(os.path.join(dest, 'journal.jsonl'), [redact_deep(e) for e in journal])
        if isinstance(run_file, dict):
            slim = {k: v for k, v in run_file.items() if k != 'script'}
            script = run_file.get('script') if isinstance(run_file.get('script'), str) else ''
            slim['scriptSha256'] = hashlib.sha256(script.encode()).hexdigest() if script else None
            slim['scriptBytes'] = len(script.encode())
            with open(os.path.join(dest, 'run.json'), 'w', encoding='utf-8') as f:
                json.dump(redact_deep(slim), f, ensure_ascii=False)
        starts = sorted((ts(a['start']), a['start']) for a in agents if ts(a['start']) is not None)
        ends = sorted((ts(a['end']), a['end']) for a in agents if ts(a['end']) is not None)
        window = (starts[0][0], ends[-1][0]) if starts and ends else None
        during = [r for r in sess if r.get('kind') == 'human' and window and ts(r['t']) is not None
                  and window[0] <= ts(r['t']) <= window[1]]
        result = run_file.get('result') if isinstance(run_file, dict) and isinstance(run_file.get('result'), dict) else {}
        manifest = {
            'runId': run_id, 'project': project, 'session': session_id, 'claudeProjectDir': os.path.basename(proj_dir),
            'workflowName': (run_file or {}).get('workflowName'), 'status': (run_file or {}).get('status', 'unfinished'),
            'wave': result.get('wave') or ((run_file or {}).get('args') or {}).get('wave'), 'gate': result.get('gate'),
            'loopVersion': result.get('loopVersion'),
            'start': starts[0][1] if window else None, 'end': ends[-1][1] if window else None,
            'agents': len(agents), 'toolCalls': len(timeline), 'humanMessagesDuring': len(during),
            'extractor': VERSION, 'pricesAsOf': PRICES_AS_OF, 'extractedAt': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'),
            'sources': {'journal': journal_path, 'runFile': run_path if run_file is not None else None, 'agentFiles': len(agent_files),
                        'session': session_path if os.path.exists(session_path) else None},
            'sourceSignature': sig,
        }
        with open(manifest_path, 'w', encoding='utf-8') as f:
            json.dump(manifest, f, indent=1)
        done += 1
    for session_path, rows in sessions_cache.items():
        if not rows:
            continue
        d = os.path.join(out_root, '_sessions', os.path.basename(os.path.dirname(session_path)))
        os.makedirs(d, exist_ok=True)
        write_jsonl(os.path.join(d, os.path.basename(session_path)), rows)
    print(json.dumps({'extracted': done, 'unchanged': skipped, 'notLoopRuns': ignored, 'out': out_root}))


def summary(dirs):
    roles, totals = {}, {'agents': 0, 'calls': 0, 'fresh': 0, 'cacheWrite': 0, 'cacheRead': 0, 'output': 0, 'minutes': 0.0,
                         'cache1h': 0.0, 'cache5m': 0.0}
    unpriced, human = 0, 0
    for d in dirs:
        try:
            with open(os.path.join(d, 'manifest.json')) as f:
                human += json.load(f).get('humanMessagesDuring') or 0
        except (OSError, ValueError):
            pass
        for a in read_jsonl(os.path.join(d, 'agents.jsonl')):
            r = roles.setdefault(a.get('role') or '?', {k: 0 for k in totals})
            for row in (r, totals):
                row['agents'] += 1
                row['calls'] += a.get('calls') or 0
                for k in USAGE_NAMES:
                    row[k] += (a.get('usage') or {}).get(k) or 0
                row['minutes'] += (a.get('seconds') or 0) / 60
                if a.get('cost'):
                    row['cache1h'] += a['cost']['cache1h']
                    row['cache5m'] += a['cost']['cache5m']
            if a.get('calls') and not a.get('cost'):
                unpriced += 1
    print(f'Runs: {len(dirs)}. Human messages during the runs: {human}.')
    print('Cost is API-equivalent $ (1-hour cache writes; 5-minute in brackets), prices as of ' + PRICES_AS_OF + '.\n')
    head = ['role', 'agents', 'calls', 'fresh in', 'cache write', 'cache read', 'output', 'agent min', 'cost $', 'share']
    print('| ' + ' | '.join(head) + ' |')
    print('|' + '---|' * len(head))
    tot = totals['cache1h'] or 1
    for name, r in sorted(roles.items(), key=lambda kv: -kv[1]['cache1h']) + [('TOTAL', totals)]:
        print(f"| {name} | {r['agents']} | {r['calls']} | {r['fresh']:,} | {r['cacheWrite']:,} | {r['cacheRead']:,} | "
              f"{r['output']:,} | {r['minutes']:.0f} | {r['cache1h']:.2f} ({r['cache5m']:.2f}) | {100 * r['cache1h'] / tot:.1f}% |")
    if unpriced:
        print(f'\n{unpriced} agent(s) used a model with no price in the table; their cost is left out.')


def main(argv):
    ap = argparse.ArgumentParser(description='Keep Workflow run records before Claude Code deletes its transcripts.')
    ap.add_argument('--out')
    ap.add_argument('--projects', default='~/.claude/projects')
    ap.add_argument('--run', action='append')
    ap.add_argument('--all', action='store_true')
    ap.add_argument('--force', action='store_true')
    ap.add_argument('--summary', nargs='+')
    args = ap.parse_args(argv)
    if args.summary:
        summary(args.summary)
        return 0
    if not args.out:
        ap.print_usage(sys.stderr)
        print('run-records: --out <dir> or --summary <dir>... is required', file=sys.stderr)
        return 2
    extract(args)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
