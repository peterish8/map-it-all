// Frozen review diff metadata (REV-01, REV-02): renames, deletions, binary, submodule, generated, unusual paths,
// external diff and textconv never run, detached HEAD and shallow clones. Truth IDs (T2..T5) match 05-02-PLAN.md.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { mergeBase } from '../src/gitref.mjs';
import { changedEntries } from '../src/review/diff.mjs';
import { gitFixture, gitRun, removeFixture, write } from './fixtures.mjs';

const SAME = 'export const sameContent = [\n  "line one for rename detection",\n  "line two for rename detection",\n  "line three for rename detection",\n  "line four for rename detection",\n];\n';
const ROUTE = "import { handle } from './handler.mjs';\nexport function route(req) {\n  return handle(req.body);\n}\n";
const PNG_BASE = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const PNG_CHANGED = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]);
const GITLINK_OID = '1'.repeat(40);

/** 05-FIXTURES §4: base on main, head on feature/review. Returns the repo and the two SHAs. */
function reviewRepo() {
  const root = gitFixture({
    files: {
      '.gitattributes': '',
      'src/old-name.mjs': SAME,
      'src/legacy.mjs': 'export const legacy = 1;\n',
      'src/logo.png': PNG_BASE,
      'src/route.mjs': ROUTE,
    },
  });
  const baseSha = gitRun(root, ['rev-parse', 'HEAD']).trim();
  gitRun(root, ['switch', '-q', '-c', 'feature/review']);
  write(root, 'src/new-name.mjs', SAME);
  gitRun(root, ['rm', '-q', 'src/old-name.mjs']);
  gitRun(root, ['rm', '-q', 'src/legacy.mjs']);
  write(root, 'src/logo.png', PNG_CHANGED);
  write(root, 'src/generated/api.generated.ts', 'export const api = 1;\n');
  write(root, 'src/gen-attr.ts', 'export const generatedByAttribute = 1;\n');
  write(root, '.gitattributes', 'src/gen-attr.ts linguist-generated=true\n*.bin diff=evil\n');
  write(root, 'data/trap.bin', 'text that a textconv driver would rewrite\n');
  write(root, 'docs/notes final.md', 'notes with a space\n');
  write(root, 'docs/café.md', 'non-ASCII name\n');
  write(root, "docs/it's here.md", 'an apostrophe in the name\n');
  gitRun(root, ['update-index', '--add', '--cacheinfo', `160000,${GITLINK_OID},src/vendor/lib`]);
  gitRun(root, ['add', '-A']);
  gitRun(root, ['commit', '-q', '-m', 'review head']);
  const headSha = gitRun(root, ['rev-parse', 'HEAD']).trim();
  return { root, baseSha, headSha };
}

/** Arms the two traps: an external diff and a textconv driver that each write a marker file. */
function armTraps(root) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'map-it-all-traps-'));
  const external = path.join(scratch, 'external.mjs').replaceAll('\\', '/');
  const textconv = path.join(scratch, 'textconv.mjs').replaceAll('\\', '/');
  const marker = (name) => path.join(scratch, name).replaceAll('\\', '/');
  writeFileSync(external, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker('marker-external'))}, 'ran');\n`);
  writeFileSync(textconv, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker('marker-textconv'))}, 'ran');\nprocess.stdout.write('rewritten\\n');\n`);
  gitRun(root, ['config', 'diff.external', `node "${external}"`]);
  gitRun(root, ['config', 'diff.evil.textconv', `node "${textconv}"`]);
  return { scratch, markers: [marker('marker-external'), marker('marker-textconv')] };
}

const entryFor = (entries, p) => {
  const found = entries.find((e) => e.path === p);
  assert.ok(found, `an entry exists for ${p}`);
  return found;
};

test('T2 a rename is one read entry with from, to and similarity 100; a deletion is coverage deleted, never read', () => {
  const { root, baseSha, headSha } = reviewRepo();
  try {
    const mb = mergeBase(root, baseSha, headSha);
    const entries = changedEntries(root, { mergeBase: mb, head: headSha });
    const renamed = entries.filter((e) => e.path === 'src/new-name.mjs' || e.from === 'src/old-name.mjs');
    assert.equal(renamed.length, 1, 'T2: one entry for the rename');
    assert.deepEqual(
      { status: renamed[0].status, from: renamed[0].from, to: renamed[0].path, similarity: renamed[0].similarity, coverage: renamed[0].coverage },
      { status: 'R', from: 'src/old-name.mjs', to: 'src/new-name.mjs', similarity: 100, coverage: 'read' },
      'T2: rename fields',
    );
    const deleted = entryFor(entries, 'src/legacy.mjs');
    assert.equal(deleted.status, 'D');
    assert.equal(deleted.coverage, 'deleted', 'T2: a deletion is deleted, not read');
  } finally {
    removeFixture(root);
  }
});

test('T3 binary, submodule and generated paths carry their coverage labels and no content', () => {
  const { root, baseSha, headSha } = reviewRepo();
  try {
    const entries = changedEntries(root, { mergeBase: mergeBase(root, baseSha, headSha), head: headSha });
    const png = entryFor(entries, 'src/logo.png');
    assert.equal(png.binary, true, 'T3: numstat marks the binary file');
    assert.equal(png.coverage, 'binary');
    assert.equal(png.added, null);
    assert.equal(png.deleted, null);
    const gitlink = entryFor(entries, 'src/vendor/lib');
    assert.equal(gitlink.mode.dst, '160000');
    assert.equal(gitlink.coverage, 'submodule', 'T3: a gitlink is a submodule');
    assert.equal(entryFor(entries, 'src/generated/api.generated.ts').coverage, 'generated', 'T3: generated by path rule');
    assert.equal(entryFor(entries, 'src/gen-attr.ts').coverage, 'generated', 'T3: generated by linguist-generated attribute');
    for (const e of entries.filter((x) => x.coverage !== 'read')) {
      assert.equal('text' in e || 'content' in e, false, `T3: ${e.path} carries no bytes`);
    }
  } finally {
    removeFixture(root);
  }
});

test('T4 spaces, an apostrophe and non-ASCII paths round-trip exactly, and the external diff and textconv never run', () => {
  const { root, baseSha, headSha } = reviewRepo();
  const traps = armTraps(root);
  try {
    const entries = changedEntries(root, { mergeBase: mergeBase(root, baseSha, headSha), head: headSha });
    for (const p of ['docs/notes final.md', 'docs/café.md', "docs/it's here.md"]) {
      assert.equal(entryFor(entries, p).coverage, 'read', `T4: ${p} is read`);
    }
    for (const marker of traps.markers) assert.equal(existsSync(marker), false, `T4: ${path.basename(marker)} was not written`);
  } finally {
    removeFixture(root);
    rmSync(traps.scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
  }
});

test('T5 a detached HEAD works with an explicit head SHA, and a shallow clone without a merge base is merge_base_unavailable', () => {
  const { root, baseSha, headSha } = reviewRepo();
  const parent = mkdtempSync(path.join(tmpdir(), 'map-it-all-clone-'));
  try {
    const attached = changedEntries(root, { mergeBase: mergeBase(root, baseSha, headSha), head: headSha });
    gitRun(root, ['checkout', '-q', '--detach', headSha]);
    const detached = changedEntries(root, { mergeBase: mergeBase(root, baseSha, headSha), head: headSha });
    assert.deepEqual(detached, attached, 'T5: detached HEAD gives the same entries');

    const clone = path.join(parent, 'shallow');
    gitRun(parent, ['clone', '-q', '--depth', '1', '--no-single-branch', `file://${root.replaceAll('\\', '/')}`, clone]);
    assert.throws(
      () => mergeBase(clone, baseSha, headSha),
      (error) => error.code === 'merge_base_unavailable' && /fetch more history/.test(error.message),
      'T5: a shallow clone without the common ancestor names the fetch hint',
    );
  } finally {
    removeFixture(root);
    rmSync(parent, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
  }
});

test('changed paths beyond the cap are metadata-only with changed_paths_capped', () => {
  const { root, baseSha, headSha } = reviewRepo();
  try {
    const entries = changedEntries(root, { mergeBase: mergeBase(root, baseSha, headSha), head: headSha, maxPaths: 3 });
    assert.equal(entries.filter((e) => e.coverage !== 'metadata-only').length, 3, 'the first 3 paths keep their coverage');
    const capped = entries.filter((e) => e.coverage === 'metadata-only');
    assert.ok(capped.length > 0 && capped.every((e) => e.reason === 'changed_paths_capped'), 'the rest are capped with a reason');
  } finally {
    removeFixture(root);
  }
});

test('the diff reads no working-tree bytes in commit mode (the head file is never opened)', () => {
  const { root, baseSha, headSha } = reviewRepo();
  try {
    write(root, 'src/route.mjs', 'changed in the working tree only\n');
    const entries = changedEntries(root, { mergeBase: mergeBase(root, baseSha, headSha), head: headSha });
    assert.equal(readFileSync(path.join(root, 'src/route.mjs'), 'utf8'), 'changed in the working tree only\n');
    assert.ok(!entries.some((e) => e.path === 'src/route.mjs'), 'commit mode reports committed changes only');
  } finally {
    removeFixture(root);
  }
});
