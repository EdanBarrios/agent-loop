import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const run = promisify(execFile);
const script = join(import.meta.dirname, '..', 'scripts', 'run-records.py');
const scratch = mkdtempSync(join(tmpdir(), 'run-records-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const projects = join(scratch, 'projects');
const proj = join(projects, '-Users-x-dev-demo');
const sess = join(proj, 'sess1');
const FINISHED = 'wf_1234abcd-0ab';
const UNFINISHED = 'wf_5678abcd-0cd';
const RESEARCH = 'wf_9999abcd-0ef';
const TOKEN = `ghp_${'A'.repeat(36)}`;

const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const lines = (path: string) => readFileSync(path, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const usage = (input: number, write: number, read: number, output: number) => ({
  input_tokens: input, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: output,
});

function writeRun(id: string, agents: Record<string, { label: string; records: unknown[] }>, runFile?: unknown, at = sess) {
  const dir = join(at, 'subagents', 'workflows', id);
  mkdirSync(dir, { recursive: true });
  const journal: unknown[] = [{ type: 'launched' }];
  for (const [aid, a] of Object.entries(agents)) {
    journal.push({ type: 'started', agentId: aid, label: a.label, phase: 'Build' });
    writeFileSync(join(dir, `agent-${aid}.jsonl`), jsonl(a.records));
    writeFileSync(join(dir, `agent-${aid}.meta.json`), JSON.stringify({ agentType: 'workflow-subagent', workflowPhase: 'Build' }));
    journal.push({ type: 'result', agentId: aid, result: { status: 'ran' } });
  }
  writeFileSync(join(dir, 'journal.jsonl'), jsonl(journal));
  if (runFile) {
    mkdirSync(join(at, 'workflows'), { recursive: true });
    writeFileSync(join(at, 'workflows', `${id}.json`), JSON.stringify(runFile));
  }
}

async function records(args: string[]): Promise<string> {
  const { stdout } = await run('python3', ['-I', script, ...args]);
  return stdout;
}

beforeAll(() => {
  mkdirSync(sess, { recursive: true });
  // The orchestrating session: a human message before the run, one during it, a notification during it, two launches.
  writeFileSync(join(proj, 'sess1.jsonl'), jsonl([
    { type: 'user', timestamp: '2026-12-01T09:00:00.000Z', message: { role: 'user', content: 'run wave 1' } },
    { type: 'assistant', timestamp: '2026-12-01T09:59:00.000Z', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_1', name: 'Workflow', input: { name: 'wave-loop', args: { project: { name: 'Demo' }, wave: '1' } } }] } },
    { type: 'user', timestamp: '2026-12-01T09:59:01.000Z', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_1', content: `Workflow launched. Run id: ${FINISHED}` }] } },
    { type: 'assistant', timestamp: '2026-12-01T09:59:30.000Z', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_2', name: 'Workflow', input: { scriptPath: '/x/wave-loop.js', args: { project: { name: 'Demo' }, wave: '2' } } }] } },
    { type: 'user', timestamp: '2026-12-01T09:59:31.000Z', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_2', content: [{ type: 'text', text: `launched ${UNFINISHED}` }] }] } },
    { type: 'user', timestamp: '2026-12-01T10:00:30.000Z', message: { role: 'user', content: 'answer: use the second reading' } },
    { type: 'user', timestamp: '2026-12-01T10:00:40.000Z', message: { role: 'user', content: '<task-notification>done</task-notification>' } },
  ]));
  writeRun(FINISHED, {
    a1: { label: 'worker:1.1', records: [
      // One API response split over two records: its usage must count once.
      { type: 'assistant', timestamp: '2026-12-01T10:00:00.000Z', message: { id: 'm1', model: 'claude-sonnet-5-5', usage: usage(10, 1000, 5000, 200),
        content: [{ type: 'thinking', thinking: '' }] } },
      { type: 'assistant', timestamp: '2026-12-01T10:00:00.000Z', permissionDecision: { decision: 'accept', source: 'config' },
        message: { id: 'm1', model: 'claude-sonnet-5-5', usage: usage(10, 1000, 5000, 200),
          content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: `GH_TOKEN=${TOKEN} gh pr list` } }] } },
      { type: 'user', timestamp: '2026-12-01T10:00:02.500Z', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: true, content: 'boom' }] } },
      { type: 'assistant', timestamp: '2026-12-01T10:01:00.000Z', message: { id: 'm2', model: 'claude-sonnet-5-5', usage: usage(0, 0, 6000, 100),
        content: [{ type: 'text', text: 'PR opened' }] } },
    ] },
    a2: { label: 'critic:1.1 r1', records: [
      { type: 'assistant', timestamp: '2026-12-01T10:02:00.000Z', message: { id: 'm3', model: 'claude-unknown-9', usage: usage(5, 5, 5, 5),
        content: [{ type: 'text', text: 'MERGE' }] } },
    ] },
  }, { workflowName: 'wave-loop', status: 'completed', script: '// the workflow source', args: { project: { name: 'Demo' }, wave: '1' },
    result: { project: 'Demo', wave: '1', gate: 'PASS', loopVersion: '2.5.1' } });
  // Cut short: no run file, so the project comes from the session's launch of this run id.
  writeRun(UNFINISHED, { b1: { label: 'worker:2.1', records: [
    { type: 'assistant', timestamp: '2026-12-01T11:00:00.000Z', message: { id: 'm4', model: 'claude-haiku-5-5', usage: usage(1, 1, 1, 1), content: [] } },
  ] } });
  // Not a loop run.
  writeRun(RESEARCH, { c1: { label: 'research:topic', records: [] } });
});

describe('run-records extract', () => {
  let out: string;
  let first: Record<string, number>;
  beforeAll(async () => {
    out = join(scratch, 'out');
    first = JSON.parse(await records(['--out', out, '--projects', projects]));
  });

  it('takes loop runs only, finished and cut short', () => {
    expect(first).toMatchObject({ extracted: 2, unchanged: 0, notLoopRuns: 1 });
    expect(readdirSync(join(out, 'demo')).sort()).toEqual([FINISHED, UNFINISHED]);
  });

  it('counts a split API response once and prices it', () => {
    const [worker] = lines(join(out, 'demo', FINISHED, 'agents.jsonl')).filter((a) => a.role === 'worker');
    expect(worker).toMatchObject({ task: '1.1', round: null, calls: 2, usage: { fresh: 10, cacheWrite: 1000, cacheRead: 11000, output: 300 },
      peakContext: 6010, tools: { Bash: 1 }, toolErrors: 1, permission: { accept: 1 }, lastText: 'PR opened', phase: 'Build', seconds: 60 });
    // These calls carry no 5m/1h split, so the writes are a range. m1: 10*2 + 1000*2.5 (or *4) + 5000*0.1 + 200*10;
    // m2: 6000*0.1 + 100*10 (per million).
    expect(worker.usage).toMatchObject({ cacheWrite1h: 0, cacheWriteUnsplit: 1000 });
    expect(worker.cost.low).toBeCloseTo(0.00662, 6);
    expect(worker.cost.high).toBeCloseTo(0.00812, 6);
  });

  it('leaves the cost of an unpriced model null and reads the round from the label', () => {
    const [critic] = lines(join(out, 'demo', FINISHED, 'agents.jsonl')).filter((a) => a.role === 'critic');
    expect(critic).toMatchObject({ task: '1.1', round: 1, cost: null });
  });

  it('writes a redacted timeline with the time to each result', () => {
    const [call] = lines(join(out, 'demo', FINISHED, 'timeline.jsonl'));
    expect(call).toMatchObject({ tool: 'Bash', error: true, ms: 2500, resultChars: 4, label: 'worker:1.1' });
    expect(call.what).toContain('[REDACTED]');
    expect(readFileSync(join(out, 'demo', FINISHED, 'timeline.jsonl'), 'utf8')).not.toContain(TOKEN);
  });

  it('keeps the run file without the workflow source', () => {
    const r = JSON.parse(readFileSync(join(out, 'demo', FINISHED, 'run.json'), 'utf8'));
    expect(r.script).toBeUndefined();
    expect(r.scriptBytes).toBe('// the workflow source'.length);
    expect(r.scriptSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.result.gate).toBe('PASS');
  });

  it('counts human messages sent while the run was going, not notifications or earlier ones', () => {
    const m = JSON.parse(readFileSync(join(out, 'demo', FINISHED, 'manifest.json'), 'utf8'));
    expect(m).toMatchObject({ project: 'Demo', status: 'completed', wave: '1', gate: 'PASS', loopVersion: '2.5.1', agents: 2,
      toolCalls: 1, humanMessagesDuring: 1, start: '2026-12-01T10:00:00.000Z', end: '2026-12-01T10:02:00.000Z' });
    const cut = JSON.parse(readFileSync(join(out, 'demo', UNFINISHED, 'manifest.json'), 'utf8'));
    expect(cut).toMatchObject({ project: 'Demo', status: 'unfinished', agents: 1 });
  });

  it('keeps the session record: human messages and launches with their run ids', () => {
    const rows = lines(join(out, '_sessions', '-Users-x-dev-demo', 'sess1.jsonl'));
    expect(rows.filter((r) => r.kind === 'workflow').map((r) => [r.runId, r.wave])).toEqual([[FINISHED, '1'], [UNFINISHED, '2']]);
    expect(rows.filter((r) => r.kind === 'human').map((r) => r.text)).toEqual(['run wave 1', 'answer: use the second reading']);
    expect(rows.filter((r) => r.kind === 'notification')).toHaveLength(1);
  });

  it('skips runs whose sources did not change', async () => {
    expect(JSON.parse(await records(['--out', out, '--projects', projects]))).toMatchObject({ extracted: 0, unchanged: 2 });
  });

  it('re-extracts a run that never finished when its session grows, but not a finished one', async () => {
    appendFileSync(join(proj, 'sess1.jsonl'), jsonl([
      { type: 'user', timestamp: '2026-12-01T12:00:00.000Z', message: { role: 'user', content: 'a later message' } },
    ]));
    expect(JSON.parse(await records(['--out', out, '--projects', projects]))).toMatchObject({ extracted: 1, unchanged: 1 });
  });

  it('takes every run with --all, filed under unknown when no project is known', async () => {
    const all = join(scratch, 'all');
    expect(JSON.parse(await records(['--out', all, '--projects', projects, '--all']))).toMatchObject({ extracted: 3, notLoopRuns: 0 });
    expect(readdirSync(join(all, 'unknown'))).toEqual([RESEARCH]);
  });

  it('summarises tokens and cost per role', async () => {
    const md = await records(['--summary', join(out, 'demo', FINISHED)]);
    expect(md).toContain('Human messages during the runs: 1.');
    expect(md).toMatch(/\| worker \| 1 \| 2 \| 10 \| 1,000 \| 11,000 \| 300 \| 1 \| 0\.01 \| 100\.0% \|/);
    expect(md).toContain('1 agent(s) used a model with no price in the table');
  });

  it('keeps a cut-short run whose agent file was swept, and does not report it again as its session grows', async () => {
    rmSync(join(sess, 'subagents', 'workflows', UNFINISHED, 'agent-b1.jsonl'));
    expect(JSON.parse(await records(['--out', out, '--projects', projects]))).toMatchObject({ extracted: 0, keptFuller: 1, unchanged: 1 });
    appendFileSync(join(proj, 'sess1.jsonl'), jsonl([
      { type: 'user', timestamp: '2026-12-01T13:00:00.000Z', message: { role: 'user', content: 'later still' } },
    ]));
    expect(JSON.parse(await records(['--out', out, '--projects', projects]))).toMatchObject({ extracted: 0, keptFuller: 0, unchanged: 2 });
    expect(JSON.parse(readFileSync(join(out, 'demo', UNFINISHED, 'manifest.json'), 'utf8')).agents).toBe(1);
  });
});

describe('run-records usage', () => {
  it('exits 2 without --out or --summary', async () => {
    await expect(run('python3', ['-I', script])).rejects.toMatchObject({ code: 2 });
  });

  it('prices Opus 4.8, the model the 2.5.1 critic fallback alias resolved to, at its legacy rates', async () => {
    // One million tokens of each kind: input $5, 5-minute write $6.25, 1-hour write $10, read $0.50, output $25.
    const code = [
      'import importlib.util, json, sys',
      "spec = importlib.util.spec_from_file_location('rr', sys.argv[1])",
      'm = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(m)',
      "u = {'input_tokens': 10**6, 'cache_creation_input_tokens': 2 * 10**6, 'cache_read_input_tokens': 10**6, 'output_tokens': 10**6,",
      "     'cache_creation': {'ephemeral_5m_input_tokens': 10**6, 'ephemeral_1h_input_tokens': 10**6}}",
      "print(json.dumps([m.price('claude-opus-4-8', u), m.PRICES_AS_OF]))",
    ].join('\n');
    const { stdout } = await run('python3', ['-I', '-c', code, script]);
    const [[low, high], asOf] = JSON.parse(stdout);
    expect(low).toBeCloseTo(46.75, 6);
    expect(high).toBeCloseTo(46.75, 6);
    expect(asOf).toBe('2026-12-02');
  });
});

describe('run-records pricing, redaction and bad input', () => {
  const projects2 = join(scratch, 'projects2');
  const sessB = join(projects2, '-Users-x-dev-edge', 'sessB');
  const out2 = join(scratch, 'out2');
  const E1 = 'wf_aaaa0000-001';
  const E2 = 'wf_bbbb0000-002';
  const E3 = 'wf_cccc0000-003';
  const split = (w5: number, w1: number) => ({ ...usage(0, w5 + w1, 0, 0), cache_creation: { ephemeral_5m_input_tokens: w5, ephemeral_1h_input_tokens: w1 } });
  // Each marker is the secret part of one shape; none may reach any record file.
  const SECRETS: Record<string, string> = {
    redisNoUser: 'redis://:hunter2secret@cache.example:6379',
    bearer: 'curl -H "Authorization: Bearer opaqueBearerValue123" https://api.example',
    httpsUserinfo: 'git clone https://deploy:webpass99@git.example/repo.git',
    stripe: `STRIPE=sk_live_${'Z'.repeat(24)}`,
    passwordWithAt: 'psql postgres://u:pa@sstail@db.example/app',
    openai: `OPENAI_API_KEY=sk-proj-${'Q'.repeat(30)}`,
    // Built at run time so a secret scanner does not flag the fixture.
    pem: ['-----BEGIN RSA ', 'PRIVATE KEY-----\nMIIsecretbody\n-----END RSA ', 'PRIVATE KEY-----'].join(''),
    passwordWithSlash: 'psql postgres://u:slashpw/tail@db.example/app',
  };
  const MARKERS = ['slashpw', 'hunter2secret', 'opaqueBearerValue123', 'webpass99', 'Z'.repeat(24), 'sstail', 'Q'.repeat(30), 'MIIsecretbody', 'ghp_'];
  const KEEP = [
    'curl http://host:8080/path@x',
    'curl http://localhost:3000?email=a@b.com',
    'npm view https://registry.example:4873/pkg@1.2.3',
    'echo uses bearer authentication for the API',
    'pip install sk-learn-is-a-python-package-name-here',
  ];
  const hashes = (dir: string): Record<string, string> => {
    const h: Record<string, string> = {};
    for (const name of readdirSync(dir, { recursive: true }) as string[]) {
      const p = join(dir, name);
      if (statSync(p).isFile()) h[name] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
    return h;
  };
  const allText = (dir: string) => (readdirSync(dir, { recursive: true }) as string[])
    .map((n) => join(dir, n)).filter((p) => statSync(p).isFile()).map((p) => readFileSync(p, 'utf8')).join('\n');
  let before: Record<string, string>;
  let first: Record<string, number>;

  beforeAll(async () => {
    mkdirSync(sessB, { recursive: true });
    writeFileSync(`${sessB}.jsonl`, jsonl([
      { type: 'user', timestamp: '2026-12-01T09:00:00.000Z', message: { role: 'user', content: `use ${SECRETS.redisNoUser}` } },
      123,
    ]));
    const cmds = Object.values(SECRETS).map((c, i) => ({ type: 'assistant', timestamp: '2026-12-01T10:00:00.000Z',
      message: { id: `s${i}`, model: 'claude-sonnet-5-5', usage: usage(0, 0, 0, 0), content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: c } }] } }));
    writeRun(E1, {
      x1: { label: 'worker:1.1', records: [
        ...cmds,
        { type: 'assistant', timestamp: '2026-12-01T10:00:01.000Z', message: { id: 'u1', model: 'claude-sonnet-5-5', usage: usage(0, 0, 0, 0),
          // An unknown tool keeps 120 characters of its input: the token sits across that cut.
          content: [{ type: 'tool_use', id: 'tu-x', name: 'mcp__x__y', input: { pad: 'p'.repeat(88), token: `ghp_${'B'.repeat(36)}` } }] } },
        { type: 'assistant', timestamp: '2026-12-01T10:00:02.000Z', message: { id: 'p1', model: 'claude-sonnet-5-5', usage: split(1_000_000, 0),
          content: [{ type: 'text', text: `done; key ${SECRETS.pem} and ${SECRETS.stripe}` }] } },
        123,
        null,
        { type: 'assistant', timestamp: '2026-12-01T10:00:03.000Z', message: { id: 'ok', model: 'claude-sonnet-5-5', usage: usage(0, 0, 0, 0),
          content: [{ type: 'tool_use', id: 'tu-ok', name: 'Bash', input: { command: 'ls -la /tmp/work' } }] } },
        // Not secrets: these must come through unchanged.
        ...KEEP.map((c, i) => ({ type: 'assistant', timestamp: '2026-12-01T10:00:04.000Z', message: { id: `k${i}`, model: 'claude-sonnet-5-5',
          usage: usage(0, 0, 0, 0), content: [{ type: 'tool_use', id: `tk${i}`, name: 'Bash', input: { command: c } }] } })),
      ] },
      x2: { label: 'critic:1.1 r1', records: [
        { type: 'assistant', timestamp: '2026-12-01T10:01:00.000Z', message: { id: 'p2', model: 'claude-sonnet-5-5', usage: split(0, 1_000_000), content: [] } },
      ] },
      x3: { label: 'ci:1.1', records: [
        // Over 100,000 prompt tokens: Haiku's long-prompt tier. 50000*0.5 + 60000*0.05 + 1000*2.5 = 30500 per million.
        { type: 'assistant', timestamp: '2026-12-01T10:02:00.000Z', message: { id: 'h1', model: 'claude-haiku-5-5',
          usage: { ...usage(50_000, 0, 60_000, 1000), cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 } }, content: [] } },
      ] },
    }, { workflowName: 'wave-loop', status: 'completed', script: '//', args: { project: { name: 'Edge' }, wave: '1', notes: SECRETS.bearer },
      result: { project: 'Edge', wave: '1', note: SECRETS.httpsUserinfo } }, sessB);
    appendFileSync(join(sessB, 'subagents', 'workflows', E1, 'journal.jsonl'), '42\n["not", "an", "object"]\n');
    // args is a string, and the writes carry no split: the run must still be extracted, and so must the run after it.
    writeRun(E2, { y1: { label: 'worker:2.1', records: [
      { type: 'assistant', timestamp: '2026-12-01T11:00:00.000Z', message: { id: 'q1', model: 'claude-sonnet-5-5', usage: usage(0, 1_000_000, 0, 0), content: [] } },
    ] } }, { workflowName: 'wave-loop', status: 'completed', args: 'not an object', result: 'nor this' }, sessB);
    writeRun(E3, {
      z1: { label: 'worker:3.1', records: [{ type: 'assistant', timestamp: '2026-12-01T12:00:00.000Z', message: { id: 'r1', model: 'claude-sonnet-5-5', usage: usage(1, 0, 0, 1), content: [] } }] },
      z2: { label: 'critic:3.1 r1', records: [{ type: 'assistant', timestamp: '2026-12-01T12:01:00.000Z', message: { id: 'r2', model: 'claude-sonnet-5-5', usage: usage(1, 0, 0, 1), content: [] } }] },
    }, { workflowName: 'wave-loop', status: 'completed', args: { project: { name: 'Edge' }, wave: '3' } }, sessB);
    before = hashes(projects2);
    first = JSON.parse(await records(['--out', out2, '--projects', projects2]));
  });

  it('extracts every run despite non-object lines and a string args, and never changes the sources', () => {
    expect(first).toMatchObject({ extracted: 3, unchanged: 0 });
    expect(JSON.parse(readFileSync(join(out2, 'unknown', E2, 'manifest.json'), 'utf8'))).toMatchObject({ status: 'completed', wave: null });
    expect(hashes(projects2)).toEqual(before);
  });

  it('prices each cache write at the rate its call recorded, and Haiku long prompts at the long tier', () => {
    const byRole = Object.fromEntries(lines(join(out2, 'edge', E1, 'agents.jsonl')).map((a) => [a.role, a]));
    expect(byRole.worker.cost).toEqual({ low: 2.5, high: 2.5 });
    expect(byRole.worker.usage).toMatchObject({ cacheWrite: 1_000_000, cacheWrite1h: 0, cacheWriteUnsplit: 0 });
    expect(byRole.critic.cost).toEqual({ low: 4, high: 4 });
    expect(byRole.ci.cost.low).toBeCloseTo(0.0305, 6);
    expect(byRole.ci.cost.high).toBeCloseTo(0.0305, 6);
  });

  it('redacts every secret shape in every record file, before shortening', () => {
    const text = allText(out2);
    for (const m of MARKERS) expect(text, m).not.toContain(m);
    expect(text).toContain('ls -la /tmp/work');
    for (const k of KEEP) expect(text, k).toContain(k);
    expect(text).toContain('redis://:[REDACTED]@cache.example');
    expect(text).toContain('postgres://u:[REDACTED]@db.example');
  });

  it('summarises exact cost as one figure and unsplit writes as a range', async () => {
    const exact = await records(['--summary', join(out2, 'edge', E1)]);
    expect(exact).toMatch(/\| critic \| 1 \| 1 \| 0 \| 1,000,000 \| 0 \| 0 \| \d+ \| 4\.00 \| 61\.\d% \|/);
    expect(exact).toMatch(/\| worker \| 1 \| \d+ \| 0 \| 1,000,000 \| 0 \| 0 \| \d+ \| 2\.50 \|/);
    expect(exact).not.toContain('no 5-minute/1-hour split');
    const range = await records(['--summary', join(out2, 'unknown', E2)]);
    expect(range).toContain('| 2.50 to 4.00 |');
    expect(range).toContain('1,000,000 cache-write tokens carry no 5-minute/1-hour split');
  });

  it('leaves a missing directory out of the summary', async () => {
    const md = await records(['--summary', join(out2, 'nope'), join(out2, 'edge', E1)]);
    expect(md).toContain('Runs: 1.');
  });

  it('re-extracts a changed run, keeps the fuller record when agent files are swept, and --force redoes all', async () => {
    appendFileSync(join(sessB, 'subagents', 'workflows', E3, 'agent-z1.jsonl'), jsonl([{ type: 'user', timestamp: '2026-12-01T12:00:05.000Z', message: { content: 'x' } }]));
    expect(JSON.parse(await records(['--out', out2, '--projects', projects2]))).toMatchObject({ extracted: 1, unchanged: 2 });
    rmSync(join(sessB, 'subagents', 'workflows', E3, 'agent-z2.jsonl'));
    expect(JSON.parse(await records(['--out', out2, '--projects', projects2]))).toMatchObject({ extracted: 0, keptFuller: 1, unchanged: 2 });
    expect(JSON.parse(readFileSync(join(out2, 'edge', E3, 'manifest.json'), 'utf8')).agents).toBe(2);
    // The next run counts the kept record as unchanged instead of reporting it again.
    expect(JSON.parse(await records(['--out', out2, '--projects', projects2]))).toMatchObject({ extracted: 0, keptFuller: 0, unchanged: 3 });
    expect(JSON.parse(await records(['--out', out2, '--projects', projects2, '--force']))).toMatchObject({ extracted: 3 });
  });

  it('explains the range of records written by extractor 1', async () => {
    const d = join(scratch, 'v1-record');
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'agents.jsonl'), jsonl([{ role: 'worker', calls: 1, usage: {}, cost: { cache1h: 2, cache5m: 1 } }]));
    const md = await records(['--summary', d]);
    expect(md).toContain('| 1.00 to 2.00 |');
    expect(md).toContain('1 agent(s) come from records written by extractor 1');
  });

  // Runs after the --force above: E3's record has one agent (z1) and z2 is gone.
  it('marks a kept record by replacing its manifest, and warns instead of stopping when it cannot', async () => {
    const src = join(sessB, 'subagents', 'workflows', E3);
    const dest = join(out2, 'edge', E3);
    const manifest = join(dest, 'manifest.json');
    const extract = () => run('python3', ['-I', script, '--out', out2, '--projects', projects2]);
    rmSync(join(src, 'agent-z1.jsonl'));
    // A manifest file that cannot be opened for writing: only a write in place fails on it, a rename does not.
    chmodSync(manifest, 0o444);
    let r = await extract();
    expect(JSON.parse(r.stdout)).toMatchObject({ extracted: 0, keptFuller: 1 });
    expect(r.stderr).not.toContain('could not mark');
    expect(JSON.parse(await records(['--out', out2, '--projects', projects2]))).toMatchObject({ keptFuller: 0, unchanged: 3 });
    // A records directory that cannot be written: the run is still kept, with a warning, and the extraction goes on.
    // (Root can write into a 0o555 directory; the probe says whether this run can test the warning at all.)
    chmodSync(dest, 0o555);
    let writable = true;
    try {
      try {
        writeFileSync(join(dest, 'probe'), '');
        rmSync(join(dest, 'probe'));
      } catch {
        writable = false;
      }
      appendFileSync(join(src, 'journal.jsonl'), jsonl([{ type: 'note' }]));
      r = await extract();
    } finally {
      chmodSync(dest, 0o755);
    }
    expect(JSON.parse(r.stdout)).toMatchObject({ extracted: 0, keptFuller: 1, unchanged: 2 });
    if (!writable) expect(r.stderr).toContain('could not mark');
    expect(JSON.parse(readFileSync(manifest, 'utf8')).agents).toBe(1);
    expect(readdirSync(dest).filter((n) => n.includes('.tmp-'))).toEqual([]);
  });
});
