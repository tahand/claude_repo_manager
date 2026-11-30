import { config } from './config.js';
import { run, HttpError } from './exec.js';
import { audited, record, commandLine } from './audit.js';

const gh = (cwd, args, opts) => run(config.settings.ghBin, args, { cwd, timeoutMs: 60_000, ...opts });

async function ghJson(cwd, args) {
  const r = await gh(cwd, args);
  if (r.code !== 0) throw new HttpError(502, (r.stderr || r.stdout || 'gh failed').trim());
  return r.stdout.trim() ? JSON.parse(r.stdout) : null;
}

const repoCache = new Map(); // path -> { at, info }

/** owner/name of the GitHub repo behind a local clone, or null when it has no GitHub remote. */
export async function repoInfo(cwd, { refresh = false } = {}) {
  const c = repoCache.get(cwd);
  if (!refresh && c && Date.now() - c.at < 5 * 60_000) return c.info;
  const r = await gh(cwd, ['repo', 'view', '--json', 'name,owner,url,description,defaultBranchRef,visibility,isPrivate,viewerPermission']);
  let info = null;
  if (r.code === 0) {
    const j = JSON.parse(r.stdout);
    info = {
      owner: j.owner.login,
      name: j.name,
      url: j.url,
      description: j.description,
      defaultBranch: j.defaultBranchRef?.name,
      visibility: j.visibility,
      permission: j.viewerPermission,
    };
  } else {
    info = { error: (r.stderr || 'Not a GitHub repository').trim() };
  }
  repoCache.set(cwd, { at: Date.now(), info });
  return info;
}

async function requireRepo(cwd) {
  const info = await repoInfo(cwd);
  if (!info || info.error) throw new HttpError(400, info?.error || 'This repository has no GitHub remote.');
  return info;
}

export async function pullRequests(cwd, state = 'open') {
  await requireRepo(cwd);
  return ghJson(cwd, [
    'pr', 'list', '--state', state, '--limit', '50',
    '--json', 'number,title,state,author,headRefName,baseRefName,url,updatedAt,isDraft,reviewDecision,mergeable,labels',
  ]);
}

export async function pullRequest(cwd, number) {
  await requireRepo(cwd);
  return ghJson(cwd, [
    'pr', 'view', String(Number(number)),
    '--json', 'number,title,body,state,author,headRefName,baseRefName,url,isDraft,reviewDecision,mergeable,mergeStateStatus,additions,deletions,changedFiles,commits,comments,reviews,statusCheckRollup,labels,createdAt,updatedAt',
  ]);
}

export async function issues(cwd, state = 'open') {
  await requireRepo(cwd);
  return ghJson(cwd, ['issue', 'list', '--state', state, '--limit', '50', '--json', 'number,title,state,author,labels,assignees,url,updatedAt,comments']);
}

export async function workflowRuns(cwd) {
  await requireRepo(cwd);
  return ghJson(cwd, ['run', 'list', '--limit', '20', '--json', 'databaseId,displayTitle,workflowName,headBranch,status,conclusion,event,url,createdAt']);
}

/* ---------------- mutations (all audited) ---------------- */

const mutate = (repo, cwd, action, args, params) =>
  audited({ repo, repoPath: cwd, kind: 'github', action, cmd: config.settings.ghBin, args, params, timeoutMs: 120_000 });

export async function createPr(repo, cwd, { title, body = '', base, head, draft }) {
  await requireRepo(cwd);
  if (!title) throw new HttpError(400, 'Title is required');
  const args = ['pr', 'create', '--title', title, '--body', body];
  if (base) args.push('--base', base);
  if (head) args.push('--head', head);
  if (draft) args.push('--draft');
  return mutate(repo, cwd, 'pr.create', args, { title, base, head, draft: !!draft });
}

export async function mergePr(repo, cwd, number, { method, deleteBranch }) {
  const args = ['pr', 'merge', String(Number(number)), `--${method}`];
  if (deleteBranch) args.push('--delete-branch');
  return mutate(repo, cwd, 'pr.merge', args, { number, method, deleteBranch });
}

export async function createIssue(repo, cwd, { title, body = '' }) {
  await requireRepo(cwd);
  if (!title) throw new HttpError(400, 'Title is required');
  return mutate(repo, cwd, 'issue.create', ['issue', 'create', '--title', title, '--body', body], { title });
}

export async function comment(repo, cwd, { type, number, body }) {
  if (!['pr', 'issue'].includes(type)) throw new HttpError(400, 'type must be pr or issue');
  if (!body) throw new HttpError(400, 'Comment body is required');
  return mutate(repo, cwd, `${type}.comment`, [type, 'comment', String(Number(number)), '--body', body], { number, body });
}

export async function setIssueState(repo, cwd, { number, state }) {
  const verb = state === 'closed' ? 'close' : 'reopen';
  return mutate(repo, cwd, `issue.${verb}`, ['issue', verb, String(Number(number))], { number });
}

/* ---------------- GitHub Projects (v2) ---------------- */

const PROJECT_FIELDS = `
  id number title url closed shortDescription
  fields(first: 50) {
    nodes { ... on ProjectV2SingleSelectField { id name options { id name color } } }
  }
  items(first: 100) {
    totalCount
    nodes {
      id type isArchived
      content {
        ... on Issue { number title url state repository { nameWithOwner } assignees(first: 5) { nodes { login } } labels(first: 5) { nodes { name color } } }
        ... on PullRequest { number title url state repository { nameWithOwner } assignees(first: 5) { nodes { login } } }
        ... on DraftIssue { title body }
      }
      fieldValues(first: 30) {
        nodes {
          ... on ProjectV2ItemFieldSingleSelectValue { name optionId field { ... on ProjectV2SingleSelectField { id name } } }
        }
      }
    }
  }`;

// Projects linked to the repo, plus the owner's (user or org) projects, which are
// kept when they contain at least one item from this repo.
const PROJECTS_QUERY = `
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    projectsV2(first: 20) { nodes { ${PROJECT_FIELDS} } }
  }
  repositoryOwner(login: $owner) {
    ... on User { projectsV2(first: 20) { nodes { ${PROJECT_FIELDS} } } }
    ... on Organization { projectsV2(first: 20) { nodes { ${PROJECT_FIELDS} } } }
  }
}`;

function shapeProject(p, linked) {
  const selectFields = p.fields.nodes.filter((f) => f && f.options);
  return {
    id: p.id,
    number: p.number,
    title: p.title,
    url: p.url,
    closed: p.closed,
    description: p.shortDescription,
    linked,
    fields: selectFields,
    totalItems: p.items.totalCount,
    items: p.items.nodes
      .filter((i) => !i.isArchived)
      .map((i) => {
        const values = {};
        for (const v of i.fieldValues.nodes) if (v?.field?.name) values[v.field.name] = { name: v.name, optionId: v.optionId };
        const c = i.content || {};
        return {
          id: i.id,
          type: i.type,
          title: c.title || '(untitled)',
          number: c.number,
          url: c.url,
          state: c.state,
          repo: c.repository?.nameWithOwner,
          body: c.body,
          assignees: c.assignees?.nodes?.map((a) => a.login) || [],
          labels: c.labels?.nodes || [],
          values,
        };
      }),
  };
}

export async function projects(cwd) {
  const info = await requireRepo(cwd);
  const r = await gh(cwd, ['api', 'graphql', '-f', `query=${PROJECTS_QUERY}`, '-f', `owner=${info.owner}`, '-f', `name=${info.name}`]);
  let data = null;
  try {
    data = JSON.parse(r.stdout);
  } catch {
    /* handled below */
  }
  if (!data?.data) {
    const msg = (r.stderr || r.stdout).trim();
    if (/scope|INSUFFICIENT_SCOPES/i.test(msg)) {
      throw new HttpError(403, 'Your gh token is missing the "project" scope. Run: gh auth refresh -s project');
    }
    throw new HttpError(502, msg || 'GitHub projects query failed');
  }
  const full = `${info.owner}/${info.name}`.toLowerCase();
  const linked = data.data.repository?.projectsV2?.nodes || [];
  const owned = data.data.repositoryOwner?.projectsV2?.nodes || [];
  const seen = new Set();
  const out = [];
  for (const p of linked) {
    if (!p || seen.has(p.id)) continue;
    seen.add(p.id);
    out.push(shapeProject(p, true));
  }
  for (const p of owned) {
    if (!p || seen.has(p.id)) continue;
    const shaped = shapeProject(p, false);
    if (!shaped.items.some((i) => i.repo?.toLowerCase() === full)) continue;
    seen.add(p.id);
    out.push(shaped);
  }
  // For each project, mark which items belong to this repo so the UI can filter.
  for (const p of out) for (const i of p.items) i.thisRepo = !i.repo || i.repo.toLowerCase() === full;
  return out;
}

const MOVE_MUTATION = `
mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) {
  updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) {
    projectV2Item { id }
  }
}`;

export async function moveProjectItem(repo, cwd, { projectId, itemId, fieldId, optionId, from, to, title }) {
  const args = ['api', 'graphql', '-f', `query=${MOVE_MUTATION}`, '-f', `project=${projectId}`, '-f', `item=${itemId}`, '-f', `field=${fieldId}`, '-f', `option=${optionId}`];
  const res = await run(config.settings.ghBin, args, { cwd, timeoutMs: 60_000 });
  const ok = res.code === 0;
  const id = record({
    repo,
    kind: 'project',
    action: 'item.move',
    command: commandLine(config.settings.ghBin, ['api', 'graphql', 'updateProjectV2ItemFieldValue']),
    params: { source: 'github', projectId, itemId, title, from, to },
    status: ok ? 'ok' : 'error',
    durationMs: res.durationMs,
    output: res.stdout,
    error: ok ? null : res.stderr,
  });
  if (!ok) throw new HttpError(502, res.stderr.trim(), { transactionId: id });
  return { transactionId: id };
}
