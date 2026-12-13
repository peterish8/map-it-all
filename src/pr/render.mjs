// One verdict, two views: JSON for tools and the text view for people. Both read the same object and both
// strip control characters from every string, so provider text cannot move the terminal or hide a line.

const CONTROL = /[\x00-\x1f\x7f]/g;

export function stripControls(value) {
  if (typeof value === 'string') return value.replace(CONTROL, ' ');
  if (Array.isArray(value)) return value.map(stripControls);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stripControls(v)]));
  return value;
}

export function renderJson(verdict) {
  return `${JSON.stringify(stripControls(verdict), null, 2)}\n`;
}

const short = (sha) => (typeof sha === 'string' && sha.length >= 7 ? sha.slice(0, 7) : 'unknown');
const gateLine = (label, value, detail) => `  ${label.padEnd(14)}${value.padEnd(15)}${detail}`;
const noteLine = (label, detail) => `  ${label.padEnd(14)}${detail}`;
const subLine = (context, detail) => `${' '.repeat(33)}${context.padEnd(24)}${detail}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function rulesetPhrase(sources) {
  const ruleset = sources.find((s) => s.startsWith('ruleset:'));
  if (ruleset) return `ruleset ${ruleset.slice('ruleset:'.length)}`;
  return sources.some((s) => s.endsWith(':protected')) ? 'branch protection' : 'policy';
}

function headline(v) {
  const head = short(v.snapshot.headSha);
  if (v.state === 'merged') return `MERGED: ${v.pr.repository}#${v.pr.number}`;
  if (v.state === 'closed') return `CLOSED: ${v.pr.repository}#${v.pr.number}`;
  if (v.ready) return `READY: every gate is satisfied on ${head}`;
  if (v.snapshot.headSha === null) {
    const message = v.gaps[0]?.message || v.gaps[0]?.gap || 'the pull request could not be read';
    return `NOT READY: could not read the pull request (${message})`;
  }
  if (v.state === 'interrupted') return `NOT READY: evidence is incomplete for ${head}`;
  if (v.state === 'needs_action') {
    const first = v.blockers.find((b) => b.kind === 'action');
    return `NOT READY: action needed on ${head}: ${first ? first.code.replace(/_/g, ' ') : 'see the blockers'}`;
  }
  if (v.state === 'needs_human') return `NOT READY: a person must decide on ${head}`;
  if (v.dimensions.requiredCi === 'pending') return `NOT READY: waiting for required checks on ${head}`;
  return `NOT READY: waiting on ${head}`;
}

function requiredCiLines(v) {
  const d = v.dimensions.requiredCi;
  const total = v.policy.required.length;
  const head = short(v.snapshot.headSha);
  const outcomes = v.policy.outcomes ?? [];
  const unsatisfied = outcomes.filter((o) => o.outcome !== 'passed');
  const window = v.policy.registrationWindowMinutes;
  let detail;
  if (d === 'green') detail = `${total} of ${total} required checks passed for head ${head}`;
  else if (d === 'no_required_checks') detail = 'no required checks are configured, so nothing here is a pass';
  else if (d === 'unknown') {
    const op = v.blockers.find((b) => b.code === 'policy_unreadable')?.operation ?? 'the policy';
    detail = `${op} could not be read, so required checks are unknown`;
  } else {
    const notReported = unsatisfied.length > 0 && unsatisfied.every((o) => o.outcome === 'missing' || o.outcome === 'wrong_source');
    const past = v.blockers.some((b) => b.pastRegistrationWindow === true);
    const verb = notReported ? 'not reported' : 'not passing';
    const windowPart = unsatisfied.some((o) => o.outcome === 'missing') ? ` (${past ? 'past' : 'within'} ${window} min window)` : '';
    detail = `${unsatisfied.length} of ${total} required checks ${verb} for head ${head}${windowPart}`;
  }
  const lines = [gateLine('required CI', d.replace(/_/g, ' '), detail)];
  for (const o of unsatisfied) {
    const blocker = v.blockers.find((b) => b.context === o.context && b.code.startsWith('required_check'));
    const run = blocker && blocker.runId !== undefined
      ? `run ${blocker.runId ?? 'unknown'}, attempt ${blocker.attempt ?? 'unknown'}, job ${blocker.jobId ?? 'unknown'}`
      : '';
    let text;
    if (o.outcome === 'missing') text = o.appId === null ? 'missing, any source' : `missing, expected from app ${o.appId}`;
    else if (o.outcome === 'wrong_source') text = `seen from app ${blocker?.seenAppId ?? 'unknown'}, expected ${o.appId ?? 'any source'}`;
    else if (o.outcome === 'running') text = `running in ${run}`;
    else if (o.outcome === 'failed') text = `${blocker?.conclusion ?? 'failed'} in ${run}`;
    else if (o.outcome === 'cancelled') text = `cancelled in ${run}`;
    else text = `result unknown${run ? ` in ${run}` : ''}`;
    lines.push(subLine(o.context, text));
  }
  return lines;
}

function reviewLine(v) {
  const phrase = rulesetPhrase(v.policy.sources);
  const needed = v.policy.requiredApprovals;
  const decision = v.pr.reviewDecision ?? 'null';
  const r = v.dimensions.reviews;
  let detail;
  if (r === 'not_required') detail = `${phrase} requires ${needed ?? 0} approvals`;
  else if (r === 'waiting') detail = `${phrase} requires ${plural(needed, 'approval')}; GitHub reviewDecision ${decision}`;
  else if (r === 'satisfied') detail = `approval requirement met (GitHub reviewDecision ${decision})`;
  else if (r === 'actionable') detail = `changes requested (GitHub reviewDecision ${decision})`;
  else detail = 'policy could not be read, so the approval requirement is unknown';
  return gateLine('reviews', r.replace(/_/g, ' '), detail);
}

function mergeLine(v) {
  const m = v.dimensions.merge;
  const state = v.pr.mergeStateStatus ?? 'unknown';
  let detail;
  if (m === 'conflicting') detail = 'the base branch conflicts with this change';
  else if (m === 'computing') detail = 'GitHub is still computing mergeability';
  else if (m === 'queued') detail = 'the pull request is in the merge queue';
  else detail = `GitHub mergeStateStatus ${state}`;
  return gateLine('merge', m, detail);
}

function historyLine(v) {
  const older = v.checks.historical;
  if (older.length === 0) return noteLine('history', 'no older results');
  const shas = [...new Set(older.map((h) => h.checkedSha))];
  const late = older.filter((h) => h.arrivedAfterHeadChange).length;
  const count = plural(older.length, 'result');
  return noteLine('history', `${count} for older head${shas.length > 1 ? 's' : ''} ${shas.map(short).join(', ')} did not count (${late} arrived after the head changed)`);
}

function extraNotes(v) {
  const notes = [];
  for (const b of v.blockers) {
    if (b.code === 'draft') notes.push(noteLine('pull request', 'it is a draft, so it cannot be ready'));
    else if (b.code === 'merge_blocked_unexplained') notes.push(noteLine('merge', 'GitHub says BLOCKED and no evidence explains it'));
    else if (b.code === 'unresolved_threads') notes.push(noteLine('reviews', `${b.count} unresolved review thread(s)`));
    else if (b.code === 'behind_base') notes.push(noteLine('merge', 'the branch is behind its base and the policy requires up to date'));
  }
  for (const g of v.gaps) {
    notes.push(noteLine('provider', `${g.operation}: ${g.gap}${g.status ? ` (HTTP ${g.status})` : ''}${g.message ? ` - ${g.message}` : ''}`));
  }
  for (const w of v.warnings) {
    if (w.code === 'required_check_missing_past_window') notes.push(noteLine('warning', `${w.context} has not reported for head ${short(w.headSha)} past the ${w.registrationWindowMinutes} min window`));
  }
  return notes;
}

/** The text view of a verdict: a headline, then one line per gate, then notes. Same facts as --json. */
export function renderText(v) {
  const head = short(v.snapshot.headSha);
  const lines = [
    `PR ${v.pr.repository}#${v.pr.number}   head ${head}   base ${v.snapshot.baseRef ?? 'unknown'}@${short(v.snapshot.baseSha)}   observed ${v.snapshot.observedAt}   (${v.provider})`,
    headline(v),
  ];
  if (v.snapshot.headSha !== null) {
    lines.push(...requiredCiLines(v), reviewLine(v), mergeLine(v), historyLine(v));
  }
  lines.push(...extraNotes(v));
  lines.push(`model calls: ${v.usage.modelCalls}`);
  return `${stripControls(lines).join('\n')}\n`;
}
