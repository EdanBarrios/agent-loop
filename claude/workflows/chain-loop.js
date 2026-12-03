// Chain loop: runs a list of waves in order, one wave-loop call per wave, and stops when a wave's result says to.
// Run with the Workflow tool: { name: 'chain-loop', args: { project, waves: [{ wave, tasks, tail }] } }.
// args.project: the parsed .claude/loop.local.json. args.waves: the waves to run, in order, each shaped as for wave-loop.
// args.gates (optional): the parsed gate checklist array, forwarded as args.gates on every wave-loop call.
// Each wave runs through workflow(<wave-loop by script path>, { project, wave, tasks, tail }); nesting is one level, so wave-loop
// itself never calls workflow() and runs exactly as in v1. Chaining follows project.chain (default: chain after wave 1
// when the first-pass merge rate is at least 0.7; chain: false runs one wave and stops).
// Returns { waves: [waveResult...], stoppedBecause, remaining: [wave ids], error? }. stoppedBecause is one of
// complete, chain_off, gate_fail, escalation, reality_gap, first_pass_low, learning_gate, assumptions_cap, child_error.
// assumptions_cap (2.5.10): the assumptions recorded across the chain's waves so far (each wave result's `assumptions`)
// reached project.maxAssumptions (default 5). The chain stops after the wave that reached it; below the cap, assumptions
// never stop the chain.
// A wave-loop call that throws stops the chain and is reported in error; it is never retried.
// All decision logic is in claude/lib/chain.js; this script only wires the runtime's workflow() and log() to it.

export const meta = {
  name: 'chain-loop',
  description: 'Run several waves in order through wave-loop, stopping on a failed gate, an escalation, a reality gap, a low first-pass rate or too many assumptions waiting for a human',
  whenToUse: 'After the learning wave of a project has been read by a human; pass .claude/loop.local.json as args.project and the waves as args.waves.',
  phases: [{ title: 'Waves', detail: 'One wave-loop run per wave, in order; the chain stops as soon as shouldContinue says no' }],
}

const P = args.project || {}
if (!P.name) throw new Error('args.project.name is missing. Read .claude/loop.local.json in the repo and pass it as args.project.')

// The runtime accepts only self-contained scripts, so the libs are bundled here by scripts/bundle-workflows.js.
// Order matters: chain.js needs compareWaves (gates.js), so gates comes first.
// @bundle-start gates
// generated from claude/lib/gates.js by scripts/bundle-workflows.js: do not edit
// Gate checklist: the up-front list of human steps a project spec needs before a wave may start.
// Pure functions; the CLI in scripts/gates.js does the file I/O.

/**
 * @typedef {Object} Gate
 * @property {string} id
 * @property {string} what
 * @property {string} why
 * @property {'human'} owner
 * @property {string} before  wave id the item must be settled before, e.g. '0', '0a', '3'
 * @property {'minutes'|'hours'|'days'} leadTime
 * @property {'open'|'done'|'waived'} status
 * @property {string} evidence
 */

const STATUSES = ['open', 'done', 'waived'];
const LEAD_TIMES = ['minutes', 'hours', 'days'];
const OWNERS = ['human'];
const STRING_FIELDS = ['id', 'what', 'why', 'before', 'evidence'];
// Longest lead time sorts first: those are the items that stall a wave.
const LEAD_RANK = { days: 0, hours: 1, minutes: 2 };

/**
 * Natural sort of wave ids: digit runs compare as numbers, other text as text, and a shorter
 * id sorts before a longer one it prefixes, so 0 < 0a < 0b < 1 < 2 < 10.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareWaves(a, b) {
  const pa = String(a).match(/\d+|\D+/g) ?? [];
  const pb = String(b).match(/\d+|\D+/g) ?? [];
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    const numeric = /^\d/.test(x) && /^\d/.test(y);
    if (numeric) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d < 0 ? -1 : 1;
    } else if (x !== y) {
      // A digit run sorts before a letter run; otherwise plain code-unit order.
      if (/^\d/.test(x)) return -1;
      if (/^\d/.test(y)) return 1;
      return x < y ? -1 : 1;
    }
  }
  return Math.sign(pa.length - pb.length);
}

/**
 * Validate a gate checklist. Every error names the offending item id.
 * @param {string|unknown} json  the parsed array, or its JSON text
 * @returns {Gate[]}
 */
function loadGates(json) {
  let data = json;
  if (typeof json === 'string') {
    try {
      data = JSON.parse(json);
    } catch (err) {
      throw new Error(`gates: invalid JSON: ${/** @type {Error} */ (err).message}`);
    }
  }
  if (!Array.isArray(data)) throw new Error('gates: expected an array of gate items');
  const seen = new Set();
  data.forEach((item, index) => {
    const label = item && typeof item === 'object' && typeof item.id === 'string' && item.id ? item.id : `#${index}`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`gates: item ${label} is not an object`);
    }
    for (const field of [...STRING_FIELDS, 'owner', 'leadTime', 'status']) {
      if (!(field in item)) throw new Error(`gates: item ${label} is missing field "${field}"`);
    }
    for (const field of STRING_FIELDS) {
      if (typeof item[field] !== 'string') throw new Error(`gates: item ${label} field "${field}" must be a string`);
    }
    for (const field of ['id', 'what', 'why', 'before']) {
      if (item[field].trim() === '') throw new Error(`gates: item ${label} field "${field}" must not be empty`);
    }
    if (!OWNERS.includes(item.owner)) {
      throw new Error(`gates: item ${label} has bad owner "${item.owner}" (expected ${OWNERS.join('|')})`);
    }
    if (!LEAD_TIMES.includes(item.leadTime)) {
      throw new Error(`gates: item ${label} has bad leadTime "${item.leadTime}" (expected ${LEAD_TIMES.join('|')})`);
    }
    if (!STATUSES.includes(item.status)) {
      throw new Error(`gates: item ${label} has bad status "${item.status}" (expected ${STATUSES.join('|')})`);
    }
    if (seen.has(item.id)) throw new Error(`gates: duplicate id ${item.id}`);
    seen.add(item.id);
  });
  return /** @type {Gate[]} */ (data);
}

/**
 * Open items that must be settled before `wave` starts (before <= wave), longest lead time first,
 * then by wave, then by id. Done and waived items never block. With no `wave`, every open item.
 * @param {Gate[]} gates
 * @param {string} [wave]
 * @returns {Gate[]}
 */
function openBefore(gates, wave) {
  return gates
    .filter((g) => g.status === 'open' && (wave === undefined || compareWaves(g.before, wave) <= 0))
    .sort(
      (a, b) =>
        LEAD_RANK[a.leadTime] - LEAD_RANK[b.leadTime] ||
        compareWaves(a.before, b.before) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
}
// @bundle-end gates
// @bundle-start chain
// generated from claude/lib/chain.js by scripts/bundle-workflows.js: do not edit
// Chain logic: when a finished wave lets the next one start by itself. Pure functions with the runtime's
// workflow() injected; the chain-loop workflow script only wires them. Bundled into claude/workflows/chain-loop.js.

const DEFAULT_AFTER = '1';
const DEFAULT_MIN_FIRST_PASS_RATE = 0.7;
const DEFAULT_MAX_ASSUMPTIONS = 5;

/**
 * Chain settings with defaults applied. `chain: false` is handled by the caller; any other non-object
 * (undefined, true) means the defaults.
 * @param {any} project
 * @returns {{ after: string, minFirstPassRate: number }}
 */
function chainSettings(project) {
  const c = project && typeof project.chain === 'object' && project.chain !== null ? project.chain : {};
  const after = c.after === undefined || c.after === null || c.after === '' ? DEFAULT_AFTER : String(c.after);
  const rate = typeof c.minFirstPassRate === 'number' && Number.isFinite(c.minFirstPassRate) ? c.minFirstPassRate : DEFAULT_MIN_FIRST_PASS_RATE;
  return { after, minFirstPassRate: rate };
}

/**
 * Share of a wave's tasks whose first review round was MERGE (rounds[0].verdict). A wave with no tasks counts as 1.
 * @param {{ tasks?: Record<string, { rounds?: Array<{ verdict?: string | null }> }> | Array<{ rounds?: Array<{ verdict?: string | null }> }> }} waveResult
 * @returns {number}
 */
function firstPassRate(waveResult) {
  const tasks = waveResult && waveResult.tasks ? Object.values(waveResult.tasks) : [];
  if (tasks.length === 0) return 1;
  const first = tasks.filter((t) => t && Array.isArray(t.rounds) && t.rounds[0] && t.rounds[0].verdict === 'MERGE').length;
  return first / tasks.length;
}

/**
 * 2.5.10: how many assumptions may wait for a human across a chain's waves before it stops: project.maxAssumptions when it
 * is a whole number of at least 1, else 5.
 * @param {any} project
 * @returns {number}
 */
function assumptionsCap(project) {
  const m = project && project.maxAssumptions;
  return Number.isInteger(m) && m >= 1 ? m : DEFAULT_MAX_ASSUMPTIONS;
}

/**
 * 2.5.10: the assumptions recorded across the given wave results, the sum of each result's `assumptions` length (wave-loop
 * 2.5.9: { task, pr, line } per line). A result without the list, or with something else there, counts 0.
 * @param {Array<{ assumptions?: unknown[] }> | undefined} waveResults
 * @returns {number}
 */
function assumptionsWaiting(waveResults) {
  const list = Array.isArray(waveResults) ? waveResults : [];
  return list.reduce((n, r) => n + (r && Array.isArray(r.assumptions) ? r.assumptions.length : 0), 0);
}

/**
 * Whether the chain may start the next wave. Checked in this order, so the reason is the most specific one:
 * chain_off, reality_gap, gate_fail, escalation, learning_gate, first_pass_low, assumptions_cap. The reasons about the
 * wave that just finished come first; assumptions_cap (2.5.10) counts every wave so far, and below the cap assumptions
 * never stop the chain.
 * @param {{ wave?: string, gate?: string, escalations?: Array<{ what?: string }> }} waveResult the wave that just finished
 * @param {{ chain?: false | { after?: string, minFirstPassRate?: number }, maxAssumptions?: number }} project
 * @param {string | null} nextWave the wave that would run next (informational)
 * @param {number} firstPassRate the finished wave's first-pass merge rate
 * @param {number} [assumptions] the assumptions recorded across the chain's waves so far (assumptionsWaiting), default 0
 * @returns {{ go: boolean, reason: string | null }}
 */
function shouldContinue(waveResult, project, nextWave, firstPassRate, assumptions = 0) {
  if (project && project.chain === false) return { go: false, reason: 'chain_off' };
  const { after, minFirstPassRate } = chainSettings(project);
  const escalations = Array.isArray(waveResult && waveResult.escalations) ? waveResult.escalations : [];
  if (escalations.some((e) => e && /reality_gap/.test(String(e.what ?? '')))) return { go: false, reason: 'reality_gap' };
  if (!waveResult || waveResult.gate !== 'PASS') return { go: false, reason: 'gate_fail' };
  if (escalations.length > 0) return { go: false, reason: 'escalation' };
  if (compareWaves(String(waveResult.wave), after) < 0) return { go: false, reason: 'learning_gate' };
  if (!(firstPassRate >= minFirstPassRate)) return { go: false, reason: 'first_pass_low' };
  if (assumptions >= assumptionsCap(project)) return { go: false, reason: 'assumptions_cap' };
  return { go: true, reason: null };
}

/**
 * Run waves in order through the runtime's workflow(waveLoop, ...), one call per wave. A wave-loop call that
 * throws or returns nothing stops the chain and is reported once; it is never retried. `gates` (the parsed gate
 * checklist, an array) is forwarded unchanged on every child call; when it is undefined the child args carry no
 * `gates` key (the v1 shape). The session re-reads the gate file and relaunches the chain to pick up changes.
 * `waveLoop` is what workflow() is called with: the name 'wave-loop' (the default) or `{ scriptPath }`. A name resolves
 * from the session's own .claude/workflows, which can be another copy of the loop (loop 2.3.0). `loopVersion`, when
 * given, must equal every wave result's loopVersion; a wave that reports another one (or none) stops the chain as a
 * child_error that names both versions, so a stale wave-loop never runs a second wave.
 * @param {{ project: any, waves: Array<{ wave: string, tasks: any[], tail?: any }>, workflow: (ref: any, args: any) => Promise<any>, log?: (s: string) => void, gates?: any[], waveLoop?: string | { scriptPath: string }, loopVersion?: string }} io
 * @returns {Promise<{ waves: any[], stoppedBecause: string, remaining: string[], error?: { wave: string, message: string } }>}
 */
async function runChain({ project, waves, workflow, log = () => {}, gates, waveLoop = 'wave-loop', loopVersion }) {
  if (!Array.isArray(waves) || waves.length === 0) throw new Error('args.waves is missing or empty: pass [{ wave, tasks, tail }] in the order to run.');
  waves.forEach((w, i) => {
    if (!w || w.wave === undefined || w.wave === null || w.wave === '') throw new Error(`args.waves[${i}].wave is missing.`);
  });
  const ids = waves.map((w) => String(w.wave));
  /** @type {any[]} */
  const results = [];
  for (let i = 0; i < waves.length; i++) {
    const w = waves[i];
    let result;
    try {
      /** @type {any} */
      const childArgs = { project, wave: ids[i], tasks: w.tasks || [], tail: w.tail ?? null };
      if (gates !== undefined) childArgs.gates = gates;
      result = await workflow(waveLoop, childArgs);
      if (!result || typeof result !== 'object') throw new Error('wave-loop returned nothing');
      if (loopVersion !== undefined && result.loopVersion !== loopVersion) {
        const where = typeof waveLoop === 'string' ? `the workflow named '${waveLoop}'` : `${waveLoop.scriptPath}`;
        throw new Error(`chain-loop is loop ${loopVersion}, but ${where} reported ${result.loopVersion ? `loop ${result.loopVersion}` : 'no loop version'}: another copy of the loop ran this wave. Pass args.waveLoop = { scriptPath: '<the loop checkout>/claude/workflows/wave-loop.js' } or relink the project's .claude/workflows, then relaunch`);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      log(`Chain stopped: wave ${ids[i]} failed to run (${message}); not retried`);
      return { waves: results, stoppedBecause: 'child_error', remaining: ids.slice(i + 1), error: { wave: ids[i], message } };
    }
    results.push(result);
    if (i === waves.length - 1) break;
    const rate = firstPassRate(result);
    // 2.5.10: the assumptions of every wave run so far, this one included; a wave that brings them to the cap is the last.
    const waiting = assumptionsWaiting(results);
    const decision = shouldContinue(result, project, ids[i + 1], rate, waiting);
    // failCause (wave-loop 2.5.6: infra, other or defect) is shown and returned; it never changes the decision.
    const cause = typeof result.failCause === 'string' ? result.failCause : null;
    const assumed = waiting > 0 ? `, ${waiting} assumption(s) waiting (cap ${assumptionsCap(project)})` : '';
    log(`Chain after wave ${ids[i]}: gate ${result.gate}${cause ? ` (cause ${cause})` : ''}, first-pass ${Math.round(rate * 100)}%${assumed}, ${decision.go ? `continue to wave ${ids[i + 1]}` : `stop (${decision.reason})`}`);
    if (!decision.go) return { waves: results, stoppedBecause: String(decision.reason), remaining: ids.slice(i + 1), ...(cause ? { failCause: cause } : {}) };
  }
  return { waves: results, stoppedBecause: 'complete', remaining: [] };
}
// @bundle-end chain

// Loop 2.3.0: wave-loop runs by script path, the copy linked into the project (install.sh links the loop's workflows to
// <repo>/.claude/workflows), not by name: a name resolves from the session's directory, and a session started in the
// loop checkout resolved a pinned old copy. args.waveLoop overrides it (a { scriptPath } or a name). Every wave result
// must report this script's LOOP_VERSION, or the chain stops with an error that names both versions.
const LOOP_VERSION = '2.5.10'
const WAVE_LOOP = args.waveLoop || (P.repo ? { scriptPath: `${P.repo}/.claude/workflows/wave-loop.js` } : 'wave-loop')

phase('Waves')
return await runChain({ project: P, waves: args.waves, workflow, log, gates: args.gates, waveLoop: WAVE_LOOP, loopVersion: LOOP_VERSION })
