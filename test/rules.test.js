import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DEFAULT_RULES, loadRules, checkCommit, checkPush, checkBranchName, checkTransition, checkMerge, checkDeleteBranch } from '../src/rules.js';
import * as git from '../src/git.js';

const rules = (over = {}) => ({
  ...DEFAULT_RULES,
  git: { ...DEFAULT_RULES.git, ...over.git },
  github: { ...DEFAULT_RULES.github, ...over.github },
  projects: { ...DEFAULT_RULES.projects, ...over.projects },
});

test('commit rules', () => {
  assert.match(checkCommit(rules(), 'main', ''), /required/);
  assert.equal(checkCommit(rules(), 'main', 'ok'), null);
  assert.match(checkCommit(rules({ git: { blockDirectCommitToProtected: true } }), 'main', 'x'), /protected/);
  assert.equal(checkCommit(rules({ git: { blockDirectCommitToProtected: true } }), 'feature/a', 'x'), null);
  const r = rules({ git: { commitMessagePattern: '^(feat|fix): ' } });
  assert.match(checkCommit(r, 'b', 'oops'), /pattern/);
  assert.equal(checkCommit(r, 'b', 'feat: thing\n\nbody'), null);
});

test('push, branch and delete rules', () => {
  assert.match(checkPush(rules(), 'feature', true), /Force push/);
  assert.equal(checkPush(rules({ git: { allowForcePush: true } }), 'feature', true), null);
  assert.match(checkPush(rules({ git: { blockDirectPushToProtected: true } }), 'master', false), /protected/);
  assert.match(checkBranchName(rules({ git: { branchNamePattern: '^feature/' } }), 'x'), /pattern/);
  assert.match(checkDeleteBranch(rules(), 'main'), /protected/);
});

test('stage transitions', () => {
  const r = rules({ projects: { transitions: { Todo: ['In Progress'], Done: [], '*': ['Todo'] } } });
  assert.equal(checkTransition(r, 'Todo', 'In Progress'), null);
  assert.match(checkTransition(r, 'Todo', 'Done'), /not allowed/);
  assert.match(checkTransition(r, 'Done', 'Todo'), /final stage/);
  assert.equal(checkTransition(r, 'Review', 'Todo'), null); // via "*"
  assert.equal(checkTransition(rules(), 'Anything', 'Else'), null); // unrestricted by default
});

test('merge rules', () => {
  assert.match(checkMerge(rules({ github: { allowedMergeMethods: ['squash'] } }), 'merge', {}), /not allowed/);
  assert.match(checkMerge(rules({ github: { requireApprovalToMerge: true } }), 'squash', { reviewDecision: 'REVIEW_REQUIRED' }), /approved/);
  assert.equal(checkMerge(rules({ github: { requireApprovalToMerge: true } }), 'squash', { reviewDecision: 'APPROVED' }), null);
});

test('loadRules merges repo file over defaults and git status parses', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-test-'));
  const g = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@example.com');
  g('config', 'user.name', 'T');
  fs.writeFileSync(path.join(dir, 'a b.txt'), 'x');
  g('add', '.');
  g('commit', '-qm', 'init');
  fs.mkdirSync(path.join(dir, '.claude'));
  fs.writeFileSync(path.join(dir, '.claude', 'portal-rules.json'), JSON.stringify({ git: { protectedBranches: ['release'] } }));
  fs.writeFileSync(path.join(dir, 'a b.txt'), 'y');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'z');

  const r = loadRules(dir);
  assert.equal(r.source, '.claude/portal-rules.json'.replace('/', path.sep));
  assert.deepEqual(r.rules.git.protectedBranches, ['release']);
  assert.equal(r.rules.git.pullStrategy, 'ff-only');

  const st = await git.status(dir);
  assert.equal(st.branch, 'main');
  const mod = st.files.find((f) => f.path === 'a b.txt');
  assert.ok(mod && mod.unstaged && !mod.staged);
  assert.ok(st.files.some((f) => f.untracked && f.path === 'new.txt'));
  const log = await git.log(dir, {});
  assert.equal(log.length, 1);
  assert.equal(log[0].subject, 'init');
  fs.rmSync(dir, { recursive: true, force: true });
});
