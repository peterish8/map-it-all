// `map-it-all pr ...`: argument checks and output for the PR commands. Exit codes (D-05, D-12):
//   0 ready, 1 evaluated and not ready, 2 usage or configuration, 4 provider unavailable or evidence incomplete.
// Usage is checked before anything is read, so a bad target never reaches a provider.

import { offlineVerdict, collectStatus, DEFAULT_HISTORY } from './status.mjs';
import { renderJson, renderText } from './render.mjs';
import { PrUsageError, parseTarget } from './target.mjs';

const KNOWN_FLAGS = new Set(['json', 'repo', 'history', 'help']);
const MAX_HISTORY = 20;
export const PR_USAGE = 'usage: map-it-all pr status <PR URL | NUMBER --repo OWNER/REPO> [--json] [--history N]';

function historyDepth(value) {
  if (value === undefined) return DEFAULT_HISTORY;
  if (value === true || !/^\d{1,2}$/.test(value) || Number(value) > MAX_HISTORY) {
    throw new PrUsageError(`--history takes a whole number from 0 to ${MAX_HISTORY}.`);
  }
  return Number(value);
}

/** Run one `pr` command. `args` are the words after `pr`; `flags` are the parsed --options. Returns the exit code. */
export function runPr({ args, flags, env = process.env, now, write = (s) => process.stdout.write(s), error = (s) => process.stderr.write(s) }) {
  try {
    const [sub, ...rest] = args;
    if (sub !== 'status') throw new PrUsageError(`unknown pr command${sub ? ` "${sub}"` : ''}. ${PR_USAGE}`);
    for (const key of Object.keys(flags)) {
      if (!KNOWN_FLAGS.has(key)) throw new PrUsageError(`unknown option --${key}. Give the repository as --repo OWNER/REPO. ${PR_USAGE}`);
    }
    if (rest.length > 1) throw new PrUsageError(`unexpected argument "${rest[1]}". ${PR_USAGE}`);
    if (flags.repo === true) throw new PrUsageError('--repo needs a value: OWNER/REPO.');
    const depth = historyDepth(flags.history);
    const target = parseTarget(rest[0], { repo: flags.repo });

    const verdict = env.MAP_IT_ALL_OFFLINE === '1'
      ? offlineVerdict({ target, now })
      : collectStatus({ target, env, historyDepth: depth, now });
    write(flags.json ? renderJson(verdict) : renderText(verdict));
    return verdict.exitCode;
  } catch (failure) {
    if (failure instanceof PrUsageError) {
      // Every usage error names the accepted form: add the usage line unless the message already carries it.
      const hint = /Accepted forms|usage:/.test(failure.message) ? '' : `${PR_USAGE}\n`;
      error(`pr: ${failure.message}\n${hint}`);
      return failure.exitCode;
    }
    throw failure;
  }
}
