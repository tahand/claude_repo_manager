import fs from 'node:fs';
import path from 'node:path';

/**
 * Per-repo rules live in <repo>/.claude/portal-rules.json (committed with the repo so
 * everybody, and Claude Code, works to the same rules). Anything not specified falls
 * back to these defaults.
 */
export const RULES_FILE = path.join('.claude', 'portal-rules.json');

export const DEFAULT_RULES = {
  git: {
    protectedBranches: ['main', 'master'],
    blockDirectCommitToProtected: false,
    blockDirectPushToProtected: false,
    allowForcePush: false,
    commitMessagePattern: null,
    branchNamePattern: null,
    pullStrategy: 'ff-only', // ff-only | rebase | merge
    requireCleanTreeToSwitch: false,
  },
  github: {
    mergeMethod: 'squash', // squash | merge | rebase
    allowedMergeMethods: ['squash', 'merge', 'rebase'],
    requireApprovalToMerge: false,
    deleteBranchOnMerge: true,
  },
  projects: {
    statusField: 'Status',
    // Map of stage -> stages it may move to. "*" as a key applies to any stage.
    // Omit (null) to allow any move.
    transitions: null,
    localStages: ['Backlog', 'Todo', 'In Progress', 'In Review', 'Done'],
  },
  claude: {
    permissionMode: 'acceptEdits',
    allowedPermissionModes: ['plan', 'default', 'acceptEdits'],
    allowedTools: [],
    disallowedTools: [],
    model: null,
    appendSystemPrompt: null,
  },
};

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
function merge(base, over) {
  if (!isObj(over)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = isObj(v) && isObj(base[k]) ? merge(base[k], v) : v;
  return out;
}

function readIfExists(p, max = 100_000) {
  try {
    const t = fs.readFileSync(p, 'utf8');
    return t.length > max ? t.slice(0, max) + '\n…[truncated]' : t;
  } catch {
    return null;
  }
}

export function loadRules(repoPath) {
  const file = path.join(repoPath, RULES_FILE);
  const raw = readIfExists(file);
  let custom = null;
  let error = null;
  if (raw) {
    try {
      custom = JSON.parse(raw);
    } catch (e) {
      error = `Could not parse ${RULES_FILE}: ${e.message}`;
    }
  }
  return {
    rules: merge(DEFAULT_RULES, custom),
    source: custom ? RULES_FILE : 'defaults',
    raw,
    error,
    claudeMd: readIfExists(path.join(repoPath, 'CLAUDE.md')),
    claudeSettings: readIfExists(path.join(repoPath, '.claude', 'settings.json')),
  };
}

export function saveRules(repoPath, rules) {
  fs.mkdirSync(path.join(repoPath, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(repoPath, RULES_FILE), JSON.stringify(rules, null, 2) + '\n');
}

/* ------------- checks: return a reason string when blocked, else null ------------- */

const isProtected = (rules, branch) => !!branch && rules.git.protectedBranches.includes(branch);

export function checkCommit(rules, branch, message) {
  if (!message || !message.trim()) return 'Commit message is required.';
  if (rules.git.blockDirectCommitToProtected && isProtected(rules, branch)) {
    return `Direct commits to protected branch "${branch}" are not allowed by this repo's rules. Create a branch first.`;
  }
  const pat = rules.git.commitMessagePattern;
  if (pat && !new RegExp(pat).test(message.split('\n')[0])) {
    return `Commit message does not match the repo's required pattern: ${pat}`;
  }
  return null;
}

export function checkPush(rules, branch, force) {
  if (force && !rules.git.allowForcePush) return 'Force push is disabled by this repo\'s rules.';
  if (rules.git.blockDirectPushToProtected && isProtected(rules, branch)) {
    return `Pushing directly to protected branch "${branch}" is not allowed. Push a feature branch and open a pull request.`;
  }
  return null;
}

export function checkBranchName(rules, name) {
  const pat = rules.git.branchNamePattern;
  if (pat && !new RegExp(pat).test(name)) return `Branch name must match the repo's pattern: ${pat}`;
  return null;
}

export function checkDeleteBranch(rules, name) {
  if (isProtected(rules, name)) return `"${name}" is a protected branch and cannot be deleted from the portal.`;
  return null;
}

export function checkSwitch(rules, status) {
  if (rules.git.requireCleanTreeToSwitch && !status.clean) {
    return 'This repo requires a clean working tree before switching branches. Commit or stash your changes first.';
  }
  return null;
}

export function checkTransition(rules, from, to) {
  const t = rules.projects.transitions;
  if (!t || from === to) return null;
  const allowed = t[from ?? 'No Status'] ?? t['*'];
  if (!allowed) return null;
  if (!allowed.includes(to)) {
    return `Moving from "${from ?? 'No Status'}" to "${to}" is not allowed. Allowed: ${allowed.length ? allowed.join(', ') : '(none — final stage)'}`;
  }
  return null;
}

export function checkMerge(rules, method, pr) {
  if (!rules.github.allowedMergeMethods.includes(method)) {
    return `Merge method "${method}" is not allowed. Allowed: ${rules.github.allowedMergeMethods.join(', ')}`;
  }
  if (rules.github.requireApprovalToMerge && pr?.reviewDecision !== 'APPROVED') {
    return 'This repo requires an approved review before merging.';
  }
  return null;
}

export function checkPermissionMode(rules, mode) {
  if (!rules.claude.allowedPermissionModes.includes(mode)) {
    return `Permission mode "${mode}" is not allowed for this repo. Allowed: ${rules.claude.allowedPermissionModes.join(', ')}`;
  }
  return null;
}
