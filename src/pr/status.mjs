// `pr status`: pin the pull request, collect its facts, re-read the pin, evaluate once, and return one verdict.
// The verdict feeds --json, the text view and `pr explain`, so they cannot disagree. No model call, no write,
// and no clock except the replay's fixed time or the caller's `now`.

import { createHash } from 'node:crypto';
import { GAP } from './contract.mjs';
import { normalize, pullRequestFrom } from './normalize.mjs';
import { derivePolicy, evaluate } from './policy.mjs';
import { createProvider } from './provider.mjs';

export const DEFAULT_HISTORY = 2;
export const REGISTRATION_WINDOW_MINUTES = 15;
const OPTIONAL = /^actionsJob:/;
const PIN_FIELDS = ['repositoryId', 'number', 'headSha', 'baseRef', 'baseSha'];

const pinOf = (pr) => (pr ? Object.fromEntries(PIN_FIELDS.map((k) => [k, pr[k]])) : null);
const samePin = (a, b) => Boolean(a && b) && PIN_FIELDS.every((k) => a[k] === b[k]);
const pinFromBody = (body) => pinOf(pullRequestFrom(body));
const gapEntry = (operation, r) => ({ operation, gap: r.gap, status: r.status ?? null, message: r.message ?? '' });

// One pass: the pin first, then every fact the pin needs. Reads that fail are gaps, not empty answers.
function collectPass({ provider, target, historyDepth, observedAt }) {
  const reads = new Map();
  const read = (op) => {
    const r = provider.read(op);
    reads.set(op, r);
    return r;
  };
  const head = read('pullRequest');
  if (head.gap) return { fatal: true, gap: gapEntry('pullRequest', head) };
  const pr = pullRequestFrom(head.body);
  if (!pr) return { fatal: true, gap: { operation: 'pullRequest', gap: GAP.INVALID, status: head.status, message: 'the answer holds no pull request' } };

  const commitsRead = read('pullRequestCommits');
  const shas = Array.isArray(commitsRead.body) ? commitsRead.body.map((c) => String(c?.sha ?? '').toLowerCase()) : [];
  // History is the commits before the head, most recent first. It is shown, and never feeds a gate.
  const previous = historyDepth > 0 ? shas.filter((s) => s && s !== pr.headSha).slice(-historyDepth).reverse() : [];
  const scanned = [...new Set([pr.headSha, ...previous])];

  const rules = read(`branchRules:${pr.baseRef}`);
  const branch = read(`branch:${pr.baseRef}`);
  const checkRuns = {};
  const commitStatuses = {};
  for (const sha of scanned) {
    checkRuns[sha] = read(`checkRuns:${sha}`).body;
    commitStatuses[sha] = read(`commitStatuses:${sha}`).body;
  }
  const jobs = {};
  for (const body of Object.values(checkRuns)) {
    for (const run of Array.isArray(body?.check_runs) ? body.check_runs : []) {
      const jobId = String(run?.details_url ?? '').match(/\/job\/(\d+)$/)?.[1];
      if (jobId && !(jobId in jobs)) jobs[jobId] = read(`actionsJob:${jobId}`).body;
    }
  }

  const normalized = normalize({ target, observedAt, pullRequest: head.body, commits: commitsRead.body, rules, branch, checkRuns, commitStatuses, jobs });
  const gaps = [...reads].filter(([op, r]) => r.gap && !OPTIONAL.test(op)).map(([op, r]) => gapEntry(op, r));
  return { pr, pin: pinOf(pr), normalized, gaps, policy: derivePolicy(normalized.policyInputs) };
}

function unavailableVerdict({ name, target, gap, observedAt, registrationWindowMinutes }) {
  const observation = gap.gap === GAP.RATE_LIMITED ? 'rate_limited' : 'provider_unavailable';
  return {
    schemaVersion: 1,
    kind: 'pratzystack.pr-status',
    provider: name,
    pr: { repository: target.repository, repositoryId: null, number: target.number, url: target.url, mergeStateStatus: null, reviewDecision: null },
    snapshot: { id: null, headSha: null, baseRef: null, baseSha: null, observedAt, reread: 'not_checked' },
    ready: false,
    state: 'interrupted',
    dimensions: { observation, pr: 'unknown', requiredCi: 'unknown', reviews: 'unknown', merge: 'unknown' },
    blockers: [{ code: 'observation_incomplete', kind: 'unknown', operation: gap.operation, gap: gap.gap, status: gap.status ?? null }],
    warnings: [],
    gaps: [gap],
    policy: { coverage: 'unknown', sources: [], required: [], requiredApprovals: null, outcomes: [], registrationWindowMinutes },
    checks: { basis: 'head_committed_date', current: [], historical: [] },
    usage: { modelCalls: 0 },
    exitCode: 4,
  };
}

function assemble({ name, pr, pass, core, gaps, reread, observedAt, registrationWindowMinutes }) {
  const observation = core.dimensions.observation;
  const exitCode = observation !== 'complete' ? 4 : (core.ready ? 0 : 1);
  const observationIds = pass.normalized.observations.map((o) => o.id).sort();
  const id = createHash('sha256').update(JSON.stringify({ pin: pinOf(pr), observations: observationIds })).digest('hex').slice(0, 16);
  return {
    schemaVersion: 1,
    kind: 'pratzystack.pr-status',
    provider: name,
    pr: {
      repository: pr.repository,
      repositoryId: pr.repositoryId,
      number: pr.number,
      url: pr.url,
      mergeStateStatus: pr.mergeStateStatus,
      reviewDecision: pr.reviewDecision,
    },
    snapshot: { id, headSha: pr.headSha, baseRef: pr.baseRef, baseSha: pr.baseSha, observedAt, reread },
    ready: core.ready,
    state: core.state,
    dimensions: core.dimensions,
    blockers: core.blockers,
    warnings: core.warnings,
    gaps,
    policy: {
      coverage: pass.policy.coverage,
      sources: pass.policy.sources,
      required: pass.policy.required,
      requiredApprovals: pass.policy.requiredApprovals,
      outcomes: core.requiredChecks,
      registrationWindowMinutes,
    },
    checks: core.checks,
    usage: { modelCalls: 0 },
    exitCode,
  };
}

/** The verdict for a run that makes no provider call (MAP_IT_ALL_OFFLINE=1). Exit 4 with the reason. */
export function offlineVerdict({ target, now, registrationWindowMinutes = REGISTRATION_WINDOW_MINUTES }) {
  const gap = { operation: 'pr reads', gap: 'offline', status: null, message: 'MAP_IT_ALL_OFFLINE=1 is set, so pr reads are off. Unset it to read GitHub.' };
  return unavailableVerdict({ name: 'offline', target, gap, observedAt: now ?? new Date().toISOString(), registrationWindowMinutes });
}

/**
 * Collect and evaluate one pull request. The pin is read before the facts and again after them. A change
 * triggers one reconcile (beginReconcile, then a fresh pass). A second change, or a failed re-read, is
 * observation partial.
 */
export function collectStatus({ target, env = process.env, historyDepth = DEFAULT_HISTORY, now, registrationWindowMinutes = REGISTRATION_WINDOW_MINUTES }) {
  const provider = createProvider({ target, env });
  const observedAt = provider.now ?? now ?? new Date().toISOString();
  let pass = collectPass({ provider, target, historyDepth, observedAt });
  if (pass.fatal) return unavailableVerdict({ name: provider.name, target, gap: pass.gap, observedAt, registrationWindowMinutes });

  let reread = 'unchanged';
  const extra = [];
  const again = provider.read('pullRequest');
  if (again.gap) {
    reread = 'unverified';
    extra.push(gapEntry('pullRequest (re-read)', again));
  } else if (!samePin(pass.pin, pinFromBody(again.body))) {
    provider.beginReconcile();
    pass = collectPass({ provider, target, historyDepth, observedAt });
    if (pass.fatal) return unavailableVerdict({ name: provider.name, target, gap: pass.gap, observedAt, registrationWindowMinutes });
    const third = provider.read('pullRequest');
    if (third.gap) {
      reread = 'unverified';
      extra.push(gapEntry('pullRequest (re-read after reconcile)', third));
    } else if (!samePin(pass.pin, pinFromBody(third.body))) {
      reread = 'changed';
      extra.push({ operation: 'pullRequest', gap: 'pin_changed', status: 200, message: 'the pull request changed again while it was being read' });
    } else {
      reread = 'reconciled';
    }
  }

  const gaps = [...pass.gaps, ...extra];
  const core = evaluate({
    pr: pass.pr,
    policy: pass.policy,
    observations: pass.normalized.observations,
    now: observedAt,
    observation: gaps.length ? 'partial' : 'complete',
    gaps,
    options: { registrationWindowMinutes },
  });
  return assemble({ name: provider.name, pr: pass.pr, pass, core, gaps, reread, observedAt, registrationWindowMinutes });
}
