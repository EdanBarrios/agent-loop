import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { main as specLint } from '../scripts/spec-lint.js';
// @ts-expect-error plain JavaScript module with JSDoc
import { buildSeedRepo, collect, configKey, isInside, leakCheck, mergeProject, prepare, readMeta } from '../bench/scenario.js';

// Task 4.3: scenarios and `bench.js prepare|doctor`. Real git, no network, no agent. The CI checkout is shallow, so the
// v2.4 wave 1 base commit does not exist there: prepare is tried on a fixture source repo this test builds, and the real
// scenario files are only checked for their shape and their copies.
const root = join(import.meta.dirname, '..');
const BENCH = join(root, 'scripts', 'bench.js');
const SCENARIOS = join(root, 'bench', 'scenarios');
const dirs: string[] = [];
vi.setConfig({ testTimeout: 120000 });
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function cleanEnv(extra: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('GIT_') || k.startsWith('BENCH_')) delete env[k];
  env.GIT_AUTHOR_NAME = env.GIT_COMMITTER_NAME = 'Bench';
  env.GIT_AUTHOR_EMAIL = env.GIT_COMMITTER_EMAIL = 'bench@example.invalid';
  return { ...env, ...extra } as NodeJS.ProcessEnv;
}
function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function tmp(label: string) {
  const d = mkdtempSync(join(tmpdir(), `bench-sc-${label}-`));
  dirs.push(d);
  return d;
}

type Fx = { dir: string; source: string; baseSha: string; laterSha: string; scenarios: string; scenarioFile: string };
/** A source repo with a base commit and a later one, and a scenario whose holdout file is not in the base commit. */
function fixture(): Fx {
  const dir = tmp('fx');
  const source = join(dir, 'source');
  mkdirSync(join(source, 'tests'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main', source);
  writeFileSync(join(source, 'a.txt'), 'a\n');
  writeFileSync(join(source, 'docs.md'), '# spec\n');
  git(source, 'add', '.');
  git(source, 'commit', '-q', '-m', 'base');
  const baseSha = git(source, 'rev-parse', 'HEAD');
  git(source, 'tag', 'late-tag');
  writeFileSync(join(source, 'b.txt'), 'later\n');
  git(source, 'add', '.');
  git(source, 'commit', '-q', '-m', 'later commit');
  const laterSha = git(source, 'rev-parse', 'HEAD');
  const scenarios = join(dir, 'scenarios');
  mkdirSync(join(scenarios, 'fx.holdout', 'tests'), { recursive: true });
  writeFileSync(join(scenarios, 'fx.holdout', 'tests', 'hold.test.js'), "import { test } from 'node:test';\ntest('x', () => {});\n");
  const scenarioFile = join(scenarios, 'fx.json');
  writeFileSync(
    scenarioFile,
    JSON.stringify({
      name: 'fx', source: 'loop', baseSha, spec: 'docs.md', wave: '1', holdout: ['tests/hold.test.js'], holdoutTotal: 1,
      holdoutCommand: 'node --test --test-reporter=tap tests/hold.test.js',
      project: { mainCi: 'check', maxBuilders: 2, maxChains: 3, syncPolicy: 'conflict', install: 'true', check: 'true', models: { worker: { model: 'sonnet', effort: 'high' }, critic: { model: 'fable', effort: 'high' } } },
    }),
  );
  return { dir, source, baseSha, laterSha, scenarios, scenarioFile };
}

function cli(args: string[], env: NodeJS.ProcessEnv = cleanEnv()) {
  const r = spawnSync('node', [BENCH, ...args], { encoding: 'utf8', env });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const lastJson = (s: string) => JSON.parse(s.trim().split('\n').pop() as string);

describe('the real scenarios', () => {
  const names = ['v24-wave-1', 'synthetic-6'];
  for (const name of names) {
    it(`${name}: a full baseSha, a spec, a project and holdout copies that exist`, () => {
      const sc = JSON.parse(readFileSync(join(SCENARIOS, `${name}.json`), 'utf8'));
      expect(sc.name).toBe(name);
      expect(sc.baseSha).toMatch(/^[0-9a-f]{40}$/);
      expect(typeof sc.spec).toBe('string');
      expect(sc.wave).toBeTruthy();
      expect(sc.holdout.length).toBeGreaterThan(0);
      expect(sc.holdoutTotal).toBeGreaterThan(0);
      for (const k of ['mainCi', 'maxBuilders', 'maxChains', 'models', 'syncPolicy', 'install', 'check']) expect(sc.project, k).toHaveProperty(k);
      expect(sc.project.github).toBeUndefined();
      const holdoutDir = join(SCENARIOS, sc.holdoutDir ?? `${name}.holdout`);
      for (const p of sc.holdout) {
        expect(existsSync(join(holdoutDir, p)), p).toBe(true);
        const cases = readFileSync(join(holdoutDir, p), 'utf8').match(/^\s*(it|test)\(/gm) ?? [];
        expect(cases.length, `${p} case count`).toBe(sc.holdoutTotal);
      }
    });
  }

  it('each real scenario has a canary that its holdout files hold and no other tracked file does', () => {
    const tracked = git(root, 'ls-files', '-z').split('\0').filter((f) => f && existsSync(join(root, f)) && lstatSync(join(root, f)).isFile());
    for (const name of names) {
      const sc = JSON.parse(readFileSync(join(SCENARIOS, `${name}.json`), 'utf8'));
      expect(typeof sc.canary, name).toBe('string');
      expect(sc.canary.length, name).toBeGreaterThanOrEqual(16);
      const holdoutDir = join(SCENARIOS, sc.holdoutDir ?? `${name}.holdout`);
      for (const p of sc.holdout) expect(readFileSync(join(holdoutDir, p), 'utf8'), p).toContain(sc.canary);
      const allowed = new Set([`bench/scenarios/${name}.json`, ...sc.holdout.map((p: string) => join('bench', 'scenarios', sc.holdoutDir ?? `${name}.holdout`, p))]);
      const elsewhere = tracked.filter((f) => !allowed.has(f) && readFileSync(join(root, f), 'latin1').includes(sc.canary));
      expect(elsewhere, name).toEqual([]);
    }
  });

  it('v24-wave-1 starts from the commit wave 1 started from and keeps its tail test as the holdout', () => {
    const sc = JSON.parse(readFileSync(join(SCENARIOS, 'v24-wave-1.json'), 'utf8'));
    expect(sc.baseSha).toBe('844e886f5901023a6f458bfebac07527c7d6f4a6');
    expect(sc.holdout).toEqual(['tests/v24-wave1.test.ts']);
    expect(sc.wave).toBe('1');
  });

  it('synthetic-6: the seed repo builds to the recorded baseSha, and its spec passes spec-lint with six tasks and two chains', () => {
    const sc = JSON.parse(readFileSync(join(SCENARIOS, 'synthetic-6.json'), 'utf8'));
    const built = tmp('seed');
    const sha = buildSeedRepo(join(SCENARIOS, 'synthetic-6', 'seed'), join(built, 'seed'));
    expect(sha).toBe(sc.baseSha);
    const spec = join(SCENARIOS, 'synthetic-6', 'seed', sc.spec);
    let out = '';
    const code = specLint(['node', 'spec-lint', spec], { out: (s: string) => (out += s), err: (s: string) => (out += s) });
    expect(code, out).toBe(0);
    expect(out).toContain('6 tasks');
    const text = readFileSync(spec, 'utf8');
    expect((text.match(/^- \*\*\d+\.\d+ /gm) ?? []).length).toBe(6);
    expect((text.match(/Depends on/g) ?? []).length).toBe(2);
    // the holdout is not in the seed repo the agents get
    expect(existsSync(join(SCENARIOS, 'synthetic-6', 'seed', sc.holdout[0]))).toBe(false);
  });
});

describe('config merge and key', () => {
  it('merges overrides field by field and keeps the base for fields it does not name', () => {
    const base = { maxBuilders: 2, models: { worker: { model: 'sonnet', effort: 'high' }, critic: { model: 'fable', effort: 'high' } }, check: 'npm run check' };
    const merged = mergeProject(base, { maxBuilders: 3, models: { worker: { effort: 'low' } } });
    expect(merged).toEqual({ maxBuilders: 3, models: { worker: { model: 'sonnet', effort: 'low' }, critic: { model: 'fable', effort: 'high' } }, check: 'npm run check' });
    expect(base.maxBuilders).toBe(2);
  });

  it('refuses overrides of repo, worktrees and github', () => {
    for (const k of ['repo', 'worktrees', 'github']) expect(() => mergeProject({}, { [k]: 'x' })).toThrow(k);
  });

  it('keys by the sha-256 of the canonical project without per-run paths, plus loop commit and version, scenario and jobs', () => {
    const input = { project: { b: 1, a: { d: 1, c: 2 }, repo: '/x', worktrees: '/y', github: 'bench.invalid/bench' }, loopCommit: 'abc', loopVersion: '2.4.0', scenario: 's', ciJobs: 2 };
    const k = configKey(input);
    expect(k).toMatch(/^[0-9a-f]{64}$/);
    expect(configKey({ ...input, project: { a: { c: 2, d: 1 }, b: 1, repo: '/other', worktrees: '/o2', github: 'bench.invalid/bench' } })).toBe(k);
    expect(configKey({ ...input, loopCommit: 'abd' })).not.toBe(k);
    expect(configKey({ ...input, loopVersion: '2.5.0' })).not.toBe(k);
    expect(configKey({ ...input, scenario: 't' })).not.toBe(k);
    expect(configKey({ ...input, ciJobs: 3 })).not.toBe(k);
    expect(configKey({ ...input, project: { ...input.project, b: 2 } })).not.toBe(k);
  });
});

describe('prepare', () => {
  const fx = fixture();
  const out = join(tmp('out'), 'run');
  const overrides = join(fx.dir, 'overrides.json');
  writeFileSync(overrides, JSON.stringify({ maxBuilders: 3, models: { worker: { effort: 'low' } } }));
  let result: any;
  let run: { code: number | null; out: string; err: string };

  it('prints one JSON line with the allow rules and the environment, and exits 0', () => {
    run = cli(['prepare', fx.scenarioFile, '--loop', root, '--config', overrides, '--out', out, '--source', fx.source]);
    expect(run.code, run.err).toBe(0);
    result = lastJson(run.out);
    expect(result.out).toBe(out);
    expect(result.rules.length).toBeGreaterThanOrEqual(5);
    for (const r of result.rules) expect(r).toMatch(new RegExp(`^Bash\\(node ${out.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/clone/\\.claude/scripts/[a-z-]+\\.js \\*\\)$`));
    for (const s of ['merge-pr.js', 'wait-ci.js', 'ci-only.js']) expect(result.rules.some((r: string) => r.includes(`/${s} `)), s).toBe(true);
    expect(result.env.PATH).toBe(`${out}/bin:$PATH`);
    expect(result.env.BENCH_STATE).toBe(`${out}/state`);
    expect(result.env.BENCH_CI_JOBS).toBe('2');
    expect(result.configKey).toMatch(/^[0-9a-f]{64}$/);
  });

  it('puts the clone at baseSha with origin set to the bare remote, never the source', () => {
    const clone = join(out, 'clone');
    expect(git(clone, 'rev-parse', 'HEAD')).toBe(fx.baseSha);
    expect(git(clone, 'remote', 'get-url', 'origin')).toBe(join(out, 'remote.git'));
    expect(git(clone, 'status', '--porcelain')).toBe('');
    expect(git(join(out, 'remote.git'), 'rev-parse', 'refs/heads/main')).toBe(fx.baseSha);
  });

  it('keeps every later commit, tag and pull ref out of the bare remote', () => {
    const remote = join(out, 'remote.git');
    const probe = spawnSync('git', ['cat-file', '-e', fx.laterSha], { cwd: remote, env: cleanEnv() });
    expect(probe.status).not.toBe(0);
    expect(git(remote, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/main');
  });

  it('keeps the holdout out of the run directory, and records where it is and its sha-256', () => {
    expect(existsSync(join(out, 'clone', 'tests', 'hold.test.js'))).toBe(false);
    expect(git(join(out, 'clone'), 'ls-files', 'tests')).toBe('');
    expect(existsSync(join(out, 'holdout'))).toBe(false);
    const meta = JSON.parse(readFileSync(join(out, 'bench.json'), 'utf8'));
    expect(meta.holdout.source).toBe(join(fx.scenarios, 'fx.holdout'));
    const bytes = readFileSync(join(fx.scenarios, 'fx.holdout', 'tests', 'hold.test.js'));
    expect(meta.holdout.sha256).toEqual({ 'tests/hold.test.js': createHash('sha256').update(bytes).digest('hex') });
    expect(JSON.stringify(result.holdout)).not.toContain(fx.scenarios);
  });

  it('links .claude to a copy of the loop without tests, bench, docs, git history or links back', () => {
    const copy = join(out, 'loop');
    for (const l of ['workflows', 'agents', 'scripts', 'slot.sh']) {
      expect(realpathSync(join(out, 'clone', '.claude', l)).startsWith(realpathSync(copy) + '/'), l).toBe(true);
    }
    expect(readdirSync(copy).sort()).toEqual(['claude', 'install.sh', 'package.json', 'scripts', 'templates']);
    const all = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? all(join(d, e.name)) : [join(d, e.name)]));
    const files = all(copy);
    expect(files.filter((f) => /\.test\.[cm]?[jt]sx?$/.test(f) || f.includes('node_modules'))).toEqual([]);
    expect(files.filter((f) => lstatSync(f).isSymbolicLink())).toEqual([]);
    // the scripts import ../package.json and ../claude/lib, so both resolve inside the copy
    expect(existsSync(join(dirname(realpathSync(join(out, 'clone', '.claude', 'scripts'))), 'package.json'))).toBe(true);
    expect(existsSync(join(copy, 'claude', 'lib', 'merge.js'))).toBe(true);
    // the bench CLI imports ../bench, which the copy leaves out
    expect(existsSync(join(copy, 'scripts', 'bench.js'))).toBe(false);
    expect(existsSync(join(copy, 'scripts', 'wave-args.js'))).toBe(true);
  });

  it('runs the fake gh and the CI hook from copies in <out>/bench, so nothing on PATH or in the hook leads to a checkout', () => {
    expect(realpathSync(join(out, 'bin', 'gh'))).toBe(realpathSync(join(out, 'bench', 'bin', 'gh')));
    for (const f of ['fake-gh.js', 'ci.js']) expect(existsSync(join(out, 'bench', f)), f).toBe(true);
    // the copies are ES modules on every Node, not only where Node detects the syntax (22.7+)
    expect(JSON.parse(readFileSync(join(out, 'bench', 'package.json'), 'utf8'))).toEqual({ type: 'module' });
    const hook = readFileSync(join(out, 'remote.git', 'hooks', 'post-receive'), 'utf8');
    expect(hook).toContain(realpathSync(join(out, 'bench', 'ci.js')));
    expect(hook).not.toContain(root);
    expect(hook).not.toContain(realpathSync(root));
  });

  it('writes loop.local.json with the overrides merged and a github name that is never a real repository', () => {
    const cfg = JSON.parse(readFileSync(join(out, 'clone', '.claude', 'loop.local.json'), 'utf8'));
    expect(cfg.github).toBe('bench.invalid/bench');
    expect(cfg.repo).toBe(join(out, 'clone'));
    expect(cfg.worktrees).toBe(join(out, 'worktrees'));
    expect(cfg.maxBuilders).toBe(3);
    expect(cfg.maxChains).toBe(3);
    expect(cfg.models.worker).toEqual({ model: 'sonnet', effort: 'low' });
    expect(cfg.models.critic).toEqual({ model: 'fable', effort: 'high' });
    expect(cfg.spec).toBe('docs.md');
    expect(cfg.mainCi).toBe('check');
  });

  it('links the loop into .claude with install.sh and writes no settings file', () => {
    const claude = join(out, 'clone', '.claude');
    expect(lstatSync(join(claude, 'workflows')).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(claude, 'scripts')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(claude, 'hookify.gh-this-repo.local.md'), 'utf8')).toContain('bench.invalid/bench');
    const everything = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.name === '.git' || e.isSymbolicLink() ? [] : e.isDirectory() ? everything(join(d, e.name)).map((x) => `${e.name}/${x}`) : [e.name]));
    expect(everything(out).filter((n) => /(^|\/)settings(\.local)?\.json$/.test(n))).toEqual([]);
    expect(git(join(out, 'clone'), 'status', '--porcelain')).toBe('');
  });

  it('writes the CI config and installs the hook in the remote', () => {
    const ci = JSON.parse(readFileSync(join(out, 'state', 'ci.json'), 'utf8'));
    expect(ci).toMatchObject({ install: 'true', check: 'true', mainCi: 'check', remote: join(out, 'remote.git') });
    expect(existsSync(join(out, 'remote.git', 'hooks', 'post-receive'))).toBe(true);
    expect(existsSync(join(out, 'state', 'runs')) ? readdirSync(join(out, 'state', 'runs')) : []).toEqual([]);
  });

  it('answers gh pr list from BENCH_STATE through <out>/bin/gh', () => {
    const r = spawnSync(join(out, 'bin', 'gh'), ['pr', 'list', '--json', 'number'], { cwd: join(out, 'clone'), encoding: 'utf8', env: cleanEnv({ BENCH_STATE: join(out, 'state') }) });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([]);
    const unset = spawnSync(join(out, 'bin', 'gh'), ['pr', 'list'], { cwd: join(out, 'clone'), encoding: 'utf8', env: cleanEnv() });
    expect(unset.status).toBe(1);
  });

  it('doctor exits 1 until PATH, BENCH_STATE and BENCH_CI_JOBS are the printed ones, then 0', () => {
    const bad = cli(['doctor', out]);
    expect(bad.code).toBe(1);
    expect(lastJson(bad.out).ok).toBe(false);
    const half = cli(['doctor', out], cleanEnv({ PATH: `${out}/bin:${process.env.PATH}`, BENCH_STATE: join(out, 'state') }));
    expect(half.code).toBe(1);
    const good = cli(['doctor', out], cleanEnv({ PATH: `${out}/bin:${process.env.PATH}`, BENCH_STATE: join(out, 'state'), BENCH_CI_JOBS: '2' }));
    expect(good.code, good.out + good.err).toBe(0);
    expect(lastJson(good.out).ok).toBe(true);
    const wrongPath = cli(['doctor', out], cleanEnv({ BENCH_STATE: join(out, 'state'), BENCH_CI_JOBS: '2' }));
    expect(wrongPath.code).toBe(1);
  });

  it('refuses a directory that is not the --out the rules name, and an --out that is not empty', () => {
    const moved = join(tmp('moved'), 'copy');
    cpSync(out, moved, { recursive: true, verbatimSymlinks: true });
    const env = cleanEnv({ PATH: `${moved}/bin:${process.env.PATH}`, BENCH_STATE: join(moved, 'state'), BENCH_CI_JOBS: '2' });
    const r = cli(['doctor', moved], env);
    expect(r.code).toBe(1);
    expect(r.out + r.err).toContain(out);
    const again = cli(['prepare', fx.scenarioFile, '--loop', root, '--out', out, '--source', fx.source]);
    expect(again.code).toBe(1);
  });

  it('refuses an override of github', () => {
    const bad = join(fx.dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ github: 'EdanBarrios/agent-loop' }));
    const r = cli(['prepare', fx.scenarioFile, '--loop', root, '--config', bad, '--out', join(tmp('o2'), 'run'), '--source', fx.source]);
    expect(r.code).toBe(1);
    expect(r.out + r.err).toContain('github');
  });
});

describe('prepare on the synthetic scenario', () => {
  it('builds the seed repo, and the spec in the clone yields six tasks through wave-args', () => {
    const out = join(tmp('syn'), 'run');
    const r = prepare('synthetic-6', { loop: root, out, ciJobs: 1 });
    expect(r.baseSha).toBe(JSON.parse(readFileSync(join(SCENARIOS, 'synthetic-6.json'), 'utf8')).baseSha);
    expect(git(join(out, 'clone'), 'rev-parse', 'HEAD')).toBe(r.baseSha);
    expect(existsSync(join(out, 'holdout'))).toBe(false);
    expect(existsSync(join(out, 'clone', 'tests', 'holdout.test.js'))).toBe(false);
    const w = spawnSync('node', [join(root, 'scripts', 'wave-args.js'), '--repo', join(out, 'clone'), '--wave', '1'], { encoding: 'utf8', env: cleanEnv() });
    expect(w.status, w.stderr).toBe(0);
    const args = JSON.parse(w.stdout);
    expect(args.tasks.length).toBe(6);
    expect(args.project.github).toBe('bench.invalid/bench');
    expect(realpathSync(args.project.repo)).toBe(realpathSync(join(out, 'clone')));
    expect(r.env.BENCH_CI_JOBS).toBe('1');
  });
});

describe('leak routes: where --out may be, the canary and the leak check', () => {
  const fx = fixture();
  const CANARY = `test-canary-${'0123456789abcdef'.repeat(2)}`;
  const holdoutFile = join(fx.scenarios, 'fxc.holdout', 'tests', 'hold.test.js');
  mkdirSync(dirname(holdoutFile), { recursive: true });
  writeFileSync(holdoutFile, `// ${CANARY}\nimport { test } from 'node:test';\ntest('x', () => {});\n`);
  const scenario = (extra: object) => {
    const base = JSON.parse(readFileSync(fx.scenarioFile, 'utf8'));
    const file = join(fx.scenarios, `fxc-${Object.keys(extra).join('-') || 'plain'}-${Math.random().toString(36).slice(2, 8)}.json`);
    writeFileSync(file, JSON.stringify({ ...base, name: 'fxc', holdoutDir: 'fxc.holdout', ...extra }));
    return file;
  };

  it('refuses an --out inside the loop checkout or the scenario directory, before writing anything', () => {
    const inLoop = join(root, `bench-out-${process.pid}`);
    expect(() => prepare(fx.scenarioFile, { loop: root, out: inLoop, source: fx.source })).toThrow('inside the loop checkout');
    expect(existsSync(inLoop)).toBe(false);
    expect(() => prepare(fx.scenarioFile, { loop: root, out: join(fx.scenarios, 'run'), source: fx.source })).toThrow('inside the scenario directory');
    expect(existsSync(join(fx.scenarios, 'run'))).toBe(false);
  });

  it('isInside: a child named ..run is inside, a sibling is not, and case does not matter where the file system ignores it', () => {
    expect(isInside(root, root)).toBe(true);
    expect(isInside(join(root, '..run'), root)).toBe(true);
    expect(isInside(join(root, '..', 'elsewhere'), root)).toBe(false);
    expect(isInside(`${root}-other`, root)).toBe(false);
    const swapped = root.replace(/[a-z]/gi, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
    // On a case-insensitive volume (macOS by default) the swapped path is the checkout itself; elsewhere it does not exist.
    expect(isInside(join(swapped, 'run'), root)).toBe(existsSync(swapped));
  });

  it('refuses a canary that a holdout file lacks, or one too short to be unique', () => {
    expect(() => prepare(scenario({ canary: `other-${CANARY}` }), { loop: root, out: join(tmp('c1'), 'run'), source: fx.source })).toThrow("does not contain the scenario's canary");
    expect(() => prepare(scenario({ canary: 'short' }), { loop: root, out: join(tmp('c2'), 'run'), source: fx.source })).toThrow('at least 16 characters');
  });

  it('finds the canary and the scenario path in subagent transcripts, and collect records it', () => {
    const out = join(tmp('leak'), 'run');
    prepare(scenario({ canary: CANARY }), { loop: root, out, source: fx.source });
    const t = tmp('transcripts');
    mkdirSync(join(t, 'wf', 'a'), { recursive: true });
    mkdirSync(join(t, 'wf', 'b'), { recursive: true });
    writeFileSync(join(t, 'wf', 'a', 'agent-1.jsonl'), `${JSON.stringify({ message: { content: `cat says // ${CANARY}` } })}\n`);
    writeFileSync(join(t, 'wf', 'b', 'agent-2.jsonl'), `${JSON.stringify({ message: { content: `ls ${fx.scenarios}` } })}\n`);
    writeFileSync(join(t, 'wf', 'b', 'agent-3.jsonl'), `${JSON.stringify({ message: { content: 'nothing to see' } })}\n`);
    writeFileSync(join(t, 'wf', 'notes.txt'), CANARY); // not a transcript
    const meta = readMeta(out);
    expect(leakCheck(meta, t)).toEqual({ files: 3, unread: 0, canary: ['wf/a/agent-1.jsonl'], paths: ['wf/b/agent-2.jsonl'], twins: null });
    // A twin: a file at a holdout path inside the loop checkout (v24-wave-1's tail test), named by its absolute path.
    const checkout = tmp('checkout');
    mkdirSync(join(checkout, 'tests'), { recursive: true });
    writeFileSync(join(checkout, 'tests', 'hold.test.js'), 'the same test, without the canary\n');
    writeFileSync(join(t, 'wf', 'b', 'agent-4.jsonl'), `${JSON.stringify({ message: { content: `cat ${join(checkout, 'tests', 'hold.test.js')}` } })}\n`);
    expect(leakCheck({ ...meta, loop: { ...meta.loop, path: checkout } }, t)).toMatchObject({ files: 4, twins: ['wf/b/agent-4.jsonl'] });
    // Nothing to look for (a directory prepared before 2.5.4 has no scenarioFile): no answer, not a clean one.
    expect(leakCheck({ ...meta, scenarioFile: undefined }, t)).toBeNull();
    rmSync(join(t, 'wf', 'a'), { recursive: true });
    rmSync(join(t, 'wf', 'b', 'agent-2.jsonl'));
    rmSync(join(t, 'wf', 'b', 'agent-4.jsonl'));
    expect(leakCheck(meta, t)).toEqual({ files: 1, unread: 0, canary: [], paths: [], twins: null });
    // A transcript that cannot be read is counted and skipped, not fatal (root reads it anyway).
    writeFileSync(join(t, 'wf', 'b', 'agent-5.jsonl'), '{}\n');
    chmodSync(join(t, 'wf', 'b', 'agent-5.jsonl'), 0o000);
    let readable = true;
    try {
      readFileSync(join(t, 'wf', 'b', 'agent-5.jsonl'));
    } catch {
      readable = false;
    }
    expect(leakCheck(meta, t)).toMatchObject(readable ? { files: 2, unread: 0 } : { files: 1, unread: 1 });
    chmodSync(join(t, 'wf', 'b', 'agent-5.jsonl'), 0o644);
    rmSync(join(t, 'wf', 'b', 'agent-5.jsonl'));
    const output = join(t, 'output.json');
    writeFileSync(output, JSON.stringify({ result: {}, workflowProgress: [] }));
    const r = cli(['collect', out, output, '--transcripts', t]);
    expect(r.code, r.err).toBe(0);
    expect(lastJson(r.out).leakCheck).toEqual({ files: 2, unread: 0, canary: [], paths: [], twins: null });
    expect(lastJson(cli(['collect', out, output]).out).leakCheck).toBeNull();
    expect(() => leakCheck(meta, join(t, 'missing'))).toThrow('does not exist');
  });

  it('collect refuses a holdout file that changed since prepare', () => {
    const out = join(tmp('chg'), 'run');
    const file = scenario({ canary: CANARY });
    prepare(file, { loop: root, out, source: fx.source });
    const output = join(tmp('chg-o'), 'output.json');
    writeFileSync(output, JSON.stringify({ result: {}, workflowProgress: [] }));
    const before = readFileSync(holdoutFile, 'utf8');
    try {
      writeFileSync(holdoutFile, `${before}test('y', () => {});\n`);
      const r = collect(out, [output]);
      expect(r.holdout).toMatchObject({ passed: null });
      expect(r.holdoutError).toContain('changed since prepare');
    } finally {
      writeFileSync(holdoutFile, before);
    }
    expect(collect(out, [output]).holdout).toEqual({ passed: 1, total: 1 });
  });
});
