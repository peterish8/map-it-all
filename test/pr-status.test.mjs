import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'map-it-all.mjs');
const FIXTURES = path.join(ROOT, 'test', 'fixtures', 'pr', 'stale-sha');
const FAKE_GH = path.join(ROOT, 'test', 'fixtures', 'pr', 'fake-gh.mjs');
const MISSING_GH = path.join(ROOT, 'test', 'fixtures', 'pr', 'no-such-dir', 'gh');
const URL42 = 'https://github.com/fixture-org/fixture-repo/pull/42';
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const D = 'd'.repeat(40);
const BASE = '1'.repeat(40);

const CLEAN_ENV = (() => {
  const env = { ...process.env };
  for (const key of ['MAP_IT_ALL_GH_REPLAY', 'MAP_IT_ALL_GH_BIN', 'MAP_IT_ALL_OFFLINE', 'MAP_IT_ALL_ONLINE', 'FAKE_GH_SCRIPT', 'FAKE_GH_LOG']) delete env[key];
  return env;
})();

// A clean working directory with no map: `pr` must not need one, and must not create one.
const cwdDir = mkdtempSync(path.join(tmpdir(), 'pr-status-cwd-'));
after(() => rmSync(cwdDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }));
const fixture = (name) => path.join(FIXTURES, `${name}.json`);

// `args` are the words after `pr`. A call that names no subcommand gets `status` in front, except the cases that
// deliberately send no subcommand or an unknown one.
function pr(args, { replay, env = {}, cwd = cwdDir } = {}) {
  const words = args.length === 0 || ['status', 'explain', 'frobnicate'].includes(args[0]) ? args : ['status', ...args];
  const merged = { ...CLEAN_ENV, MAP_IT_ALL_GH_BIN: MISSING_GH, ...(replay ? { MAP_IT_ALL_GH_REPLAY: replay } : {}), ...env };
  return spawnSync(process.execPath, [BIN, 'pr', ...words], { encoding: 'utf8', env: merged, cwd, windowsHide: true });
}

// A scratch folder for variant fixtures, removed at the end of the test that made it.
function variant(doc) {
  const dir = mkdtempSync(path.join(tmpdir(), 'pr-variant-'));
  const file = path.join(dir, 'variant.json');
  writeFileSync(file, JSON.stringify(doc, null, 2));
  return { file, cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }) };
}

const s2 = () => JSON.parse(readFileSync(fixture('S2-late-green-old-head'), 'utf8'));

// Copy of S2 whose pull request has moved to `sha`, with that head's (empty) checks and statuses.
function movedHead(doc, sha, committedDate = '2026-11-16T04:25:00Z') {
  const next = structuredClone(doc);
  const body = (headSha) => {
    const b = structuredClone(doc.operations.pullRequest.body);
    const p = b.data.repository.pullRequest;
    p.headRefOid = headSha;
    p.commits.nodes = [{ commit: { oid: headSha, committedDate, statusCheckRollup: null } }];
    return { status: 200, body: b };
  };
  return { body, next };
}

// ---- the stale-SHA scenarios at the CLI boundary -----------------------------------------------------------

// 02-FIXTURES section 5: [scenario, exit code, ready, state]
const TABLE = [
  ['S0-head-a-green', 0, true, 'ready'],
  ['S1-head-b-missing', 1, false, 'observing'],
  ['S2-late-green-old-head', 1, false, 'observing'],
  ['S3a-head-b-ubuntu-fails', 1, false, 'needs_action'],
  ['S3b-head-b-green', 0, true, 'ready'],
  ['APPROVAL', 1, false, 'needs_human'],
  ['INCOMPLETE', 4, false, 'interrupted'],
  ['LEGACY', 1, false, 'observing'],
  ['CONFLICT', 1, false, 'needs_action'],
];

for (const [name, exitCode, ready, state] of TABLE) {
  test(`pr status ${name}: exit ${exitCode}, ready ${ready}, state ${state}, JSON only on stdout, nothing on stderr`, () => {
    const r = pr([URL42, '--json'], { replay: fixture(name) });
    assert.equal(r.status, exitCode, `${name} exit code: ${r.stderr}`);
    assert.equal(r.stderr, '', 'success writes nothing to stderr');
    const v = JSON.parse(r.stdout);
    assert.equal(v.kind, 'pratzystack.pr-status');
    assert.equal(v.schemaVersion, 1);
    assert.equal(v.provider, 'replay');
    assert.equal(v.ready, ready);
    assert.equal(v.state, state);
    assert.equal(v.exitCode, exitCode);
    assert.deepEqual(v.usage, { modelCalls: 0 });
  });
}

// 02-FIXTURES section 6 (normative fields for S2). Listed values must match; key order is the renderer's.
const S2_NORMATIVE = {
  schemaVersion: 1,
  kind: 'pratzystack.pr-status',
  provider: 'replay',
  pr: { repository: 'fixture-org/fixture-repo', repositoryId: 'R_fx_0001', number: 42, url: URL42 },
  snapshot: { headSha: B, baseRef: 'main', baseSha: BASE, observedAt: '2026-11-16T04:31:00Z', reread: 'unchanged' },
  ready: false,
  state: 'observing',
  dimensions: { observation: 'complete', pr: 'open', requiredCi: 'pending', reviews: 'not_required', merge: 'blocked' },
  blockers: [
    { code: 'required_check_missing', kind: 'waiting', context: 'test (ubuntu-latest)', expectedAppId: 15368, headSha: B, pastRegistrationWindow: false },
    { code: 'required_check_missing', kind: 'waiting', context: 'test (windows-latest)', expectedAppId: 15368, headSha: B, pastRegistrationWindow: false },
  ],
  policy: {
    coverage: 'complete',
    sources: ['ruleset:7001', 'branch:main:unprotected'],
    required: [{ context: 'test (ubuntu-latest)', appId: 15368 }, { context: 'test (windows-latest)', appId: 15368 }],
    requiredApprovals: 0,
  },
  checks: {
    current: [],
    historical: [
      { name: 'test (ubuntu-latest)', checkedSha: A, conclusion: 'success', checkRunId: 9101, runId: 61, attempt: 1, jobId: 91, appId: 15368, completedAt: '2026-11-16T04:08:00Z', appliesTo: 'none', reason: 'checked_sha_not_current_head', arrivedAfterHeadChange: false },
      { name: 'test (windows-latest)', checkedSha: A, conclusion: 'success', checkRunId: 9102, runId: 61, attempt: 1, jobId: 92, appId: 15368, completedAt: '2026-11-16T04:09:00Z', appliesTo: 'none', reason: 'checked_sha_not_current_head', arrivedAfterHeadChange: false },
      { name: 'test (ubuntu-latest)', checkedSha: A, conclusion: 'success', checkRunId: 9103, runId: 61, attempt: 2, jobId: 93, appId: 15368, completedAt: '2026-11-16T04:30:00Z', appliesTo: 'none', reason: 'checked_sha_not_current_head', arrivedAfterHeadChange: true },
    ],
  },
  usage: { modelCalls: 0 },
  exitCode: 1,
};

function assertSubset(actual, expected, where = '$') {
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${where} is an array`);
    assert.equal(actual.length, expected.length, `${where} length`);
    expected.forEach((item, i) => assertSubset(actual[i], item, `${where}[${i}]`));
    return;
  }
  if (expected !== null && typeof expected === 'object') {
    for (const [key, value] of Object.entries(expected)) assertSubset(actual?.[key], value, `${where}.${key}`);
    return;
  }
  assert.equal(actual, expected, where);
}

test('S2 JSON matches the normative fields in 02-FIXTURES section 6', () => {
  const r = pr([URL42, '--json'], { replay: fixture('S2-late-green-old-head') });
  assert.equal(r.status, 1, r.stderr);
  assertSubset(JSON.parse(r.stdout), S2_NORMATIVE);
});

// 02-FIXTURES section 7, line by line (trailing spaces ignored). The nine-column detail layout is kept as written.
const S2_TEXT = [
  'PR fixture-org/fixture-repo#42   head bbbbbbb   base main@1111111   observed 2026-11-16T04:31:00Z   (replay)',
  'NOT READY: waiting for required checks on bbbbbbb',
  '  required CI   pending        2 of 2 required checks not reported for head bbbbbbb (within 15 min window)',
  `${' '.repeat(33)}${'test (ubuntu-latest)'.padEnd(24)}missing, expected from app 15368`,
  `${' '.repeat(33)}${'test (windows-latest)'.padEnd(24)}missing, expected from app 15368`,
  '  reviews       not required   ruleset 7001 requires 0 approvals',
  '  merge         blocked        GitHub mergeStateStatus BLOCKED',
  '  history       3 results for older head aaaaaaa did not count (1 arrived after the head changed)',
  'model calls: 0',
];

test('S2 text matches 02-FIXTURES section 7 line by line', () => {
  const r = pr([URL42], { replay: fixture('S2-late-green-old-head') });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stderr, '');
  assert.deepEqual(r.stdout.replace(/\n$/, '').split('\n').map((l) => l.trimEnd()), S2_TEXT);
});

test('two separate processes print byte-identical JSON and text for the same replay', () => {
  const json = [1, 2].map(() => pr([URL42, '--json'], { replay: fixture('S2-late-green-old-head') }).stdout);
  const text = [1, 2].map(() => pr([URL42], { replay: fixture('S2-late-green-old-head') }).stdout);
  assert.ok(json[0].length > 0);
  assert.equal(json[0], json[1], 'JSON bytes match across processes');
  assert.equal(text[0], text[1], 'text bytes match across processes');
});

test('a duplicated check run or a reversed list does not change the output by one byte (02-FIXTURES section 9)', () => {
  const first = pr([URL42, '--json'], { replay: fixture('S2-late-green-old-head') });
  assert.equal(first.status, 1, first.stderr);
  const original = first.stdout;
  assert.ok(original.length > 0, 'the baseline output exists, so the comparison below is not vacuous');
  const doc = s2();
  const runs = doc.operations[`checkRuns:${A}`].body.check_runs;
  const dup = structuredClone(doc);
  dup.operations[`checkRuns:${A}`].body = { total_count: 4, check_runs: [...runs, runs[2]] };
  const reversed = structuredClone(doc);
  reversed.operations[`checkRuns:${A}`].body = { total_count: 3, check_runs: [...runs].reverse() };
  for (const variantDoc of [dup, reversed]) {
    const v = variant(variantDoc);
    try {
      assert.equal(pr([URL42, '--json'], { replay: v.file }).stdout, original);
    } finally { v.cleanup(); }
  }
});

test('a head that moves during collection is reconciled once, and the reconciled head is reported', () => {
  const doc = s2();
  const moved = movedHead(doc, C);
  const next = moved.next;
  next.operations.pullRequest = [doc.operations.pullRequest, moved.body(C), moved.body(C)];
  next.operations.pullRequestCommits = { status: 200, body: [{ sha: A }, { sha: B }, { sha: C }] };
  next.operations[`checkRuns:${C}`] = { status: 200, body: { total_count: 0, check_runs: [] } };
  next.operations[`commitStatuses:${C}`] = { status: 200, body: { state: 'pending', statuses: [] } };
  const v = variant(next);
  try {
    const r = pr([URL42, '--json'], { replay: v.file });
    assert.equal(r.status, 1, `reconciled head is evaluated, and it is not ready: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.snapshot.headSha, C);
    assert.equal(out.snapshot.reread, 'reconciled');
    assert.equal(out.dimensions.observation, 'complete');
    assert.equal(out.checks.historical.every((h) => h.checkedSha !== C), true);
  } finally { v.cleanup(); }
});

test('a head that moves again during the reconcile gives observation partial, exit 4', () => {
  const doc = s2();
  const moved = movedHead(doc, C);
  const next = moved.next;
  next.operations.pullRequest = [doc.operations.pullRequest, moved.body(C), moved.body(C), moved.body(D)];
  next.operations.pullRequestCommits = { status: 200, body: [{ sha: A }, { sha: B }, { sha: C }] };
  next.operations[`checkRuns:${C}`] = { status: 200, body: { total_count: 0, check_runs: [] } };
  next.operations[`commitStatuses:${C}`] = { status: 200, body: { state: 'pending', statuses: [] } };
  const v = variant(next);
  try {
    const r = pr([URL42, '--json'], { replay: v.file });
    assert.equal(r.status, 4);
    const out = JSON.parse(r.stdout);
    assert.equal(out.snapshot.reread, 'changed');
    assert.equal(out.dimensions.observation, 'partial');
    assert.equal(out.ready, false);
    assert.ok(out.blockers.some((b) => b.code === 'observation_incomplete' && b.gap === 'pin_changed'));
  } finally { v.cleanup(); }
});

test('--history 0 turns off the older-head reads, so no historical result is shown', () => {
  const r = pr([URL42, '--json', '--history', '0'], { replay: fixture('S2-late-green-old-head') });
  assert.equal(r.status, 1, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.checks.historical, []);
  assert.equal(out.dimensions.requiredCi, 'pending');
});

test('replay never starts gh: a recording gh is never run, and a missing gh does not matter', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pr-no-gh-'));
  try {
    const log = path.join(dir, 'gh-argv.log');
    const r = pr([URL42, '--json'], {
      replay: fixture('S2-late-green-old-head'),
      env: { MAP_IT_ALL_GH_BIN: FAKE_GH, FAKE_GH_SCRIPT: path.join(dir, 'none.json'), FAKE_GH_LOG: log },
    });
    assert.equal(r.status, 1, r.stderr);
    assert.equal(existsSync(log), false, 'no gh process was started in replay mode');
    const missing = pr([URL42, '--json'], { replay: fixture('S0-head-a-green') });
    assert.equal(missing.status, 0, missing.stderr);
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }); }
});

test('pr status creates no map folder and needs no map', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pr-no-map-'));
  try {
    const r = pr([URL42, '--json'], { replay: fixture('S0-head-a-green'), cwd: dir });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(path.join(dir, '.map-it-all')), false, 'no .map-it-all folder is created');
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }); }
});

test('usage errors exit 2 with the accepted forms on stderr and nothing on stdout', () => {
  const cases = [
    [[], 'pr status'],
    [['status'], 'A pull request is required'],
    [['42'], 'needs --repo'],
    [['-42', '--repo', 'fixture-org/fixture-repo'], 'not a pull request number'],
    [['42', '--repo=-x/y'], 'unknown option --repo=-x/y'],
    [[URL42, '--repo', 'fixture-org/fixture-repo'], 'not both'],
    [[URL42, '--history', '-1'], 'history'],
    [[URL42, '--history', 'abc'], 'history'],
    [[URL42, 'extra'], 'unexpected argument'],
    [['frobnicate', URL42], 'pr status'],
  ];
  for (const [args, text] of cases) {
    const r = pr(args, { replay: fixture('S0-head-a-green') });
    assert.equal(r.status, 2, `${args.join(' ')} exits 2: ${r.stdout}${r.stderr}`);
    assert.equal(r.stdout, '', `${args.join(' ')}: nothing on stdout`);
    assert.match(r.stderr, new RegExp(text), `${args.join(' ')}: names the problem`);
    assert.match(r.stderr, /https:\/\/github\.com\/OWNER\/REPO\/pull\/NUMBER|pr status/, 'names the accepted form or the command');
  }
});

test('MAP_IT_ALL_OFFLINE=1 makes every pr read exit 4 with the reason, even from a replay', () => {
  const r = pr([URL42, '--json'], { replay: fixture('S0-head-a-green'), env: { MAP_IT_ALL_OFFLINE: '1' } });
  assert.equal(r.status, 4, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.exitCode, 4);
  assert.equal(out.ready, false);
  assert.equal(out.dimensions.observation, 'provider_unavailable');
  assert.match(out.gaps[0].message, /MAP_IT_ALL_OFFLINE=1/);
  assert.equal(out.gaps[0].gap, 'offline');
});

test('an unavailable gh is exit 4 with the install hint and no stack trace', () => {
  const r = pr([URL42, '--json'], { env: { MAP_IT_ALL_GH_BIN: MISSING_GH } });
  assert.equal(r.status, 4, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.provider, 'gh');
  assert.equal(out.dimensions.observation, 'provider_unavailable');
  assert.match(out.gaps[0].message, /gh auth login/);
  assert.doesNotMatch(r.stderr, /at .*\.mjs:\d+/, 'no stack trace');
});

test('the help lists pr', () => {
  const help = spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf8', env: CLEAN_ENV });
  assert.match(help.stdout, /^ {2}pr /m);
});
