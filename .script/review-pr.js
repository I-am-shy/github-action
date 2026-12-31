/**
 * PR 文本审核脚本。
 *
 * 环境变量：
 * - REVIEW_SERVICE_URL：审核服务基础地址（例如 https://local.shyshi.top），由 pr.yml
 *   通过环境变量注入；脚本会向 `${REVIEW_SERVICE_URL}/review` 发起审核请求。
 * - GITHUB_TOKEN：由 GitHub Actions 提供，用于读取 PR diff、创建或更新评论。
 * - REVIEW_API_TOKEN：可选，审核服务开启鉴权时使用。
 */
const fs = require('node:fs');

const REVIEW_MARKER = '<!-- agent-review -->';
const DEFAULT_COMMENT_AUTHOR = 'github-actions[bot]';
const GITHUB_TIMEOUT_MS = 30_000;
const REVIEW_TIMEOUT_MS = 180_000;

function getEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`缺少环境变量 ${name}`);
  }
  return value;
}

function normalizeBaseUrl(value) {
  return value.replace(/\/+$/, '');
}

function readEvent() {
  const eventPath = getEnv('GITHUB_EVENT_PATH');
  let event;
  try {
    event = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
  } catch (error) {
    throw new Error(`无法读取 GitHub 事件文件：${error.message}`);
  }

  const pullRequest = event.pull_request;
  if (!pullRequest || typeof pullRequest !== 'object') {
    throw new Error('当前事件不是 pull_request 事件');
  }
  return { event, pullRequest };
}

function parseRepository(repository) {
  const parts = repository.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`无效的仓库名：${repository}`);
  }
  return { owner: parts[0], repo: parts[1] };
}

async function fetchPullRequestDiff({ apiBase, owner, repo, number, token }) {
  const response = await fetch(`${apiBase}/repos/${owner}/${repo}/pulls/${number}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github.v3.diff',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'agent-review-action',
    },
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
  });
  const text = await response.text();
  if (!response.ok) {
    let detail = text.slice(0, 500) || response.statusText;
    try {
      const data = JSON.parse(text);
      if (data && data.message) {
        detail = data.message;
      }
    } catch {
      // 非 JSON 响应时使用截断后的原始内容。
    }
    throw new Error(`获取 PR diff 失败（HTTP ${response.status}）：${detail}`);
  }
  return text;
}

async function githubRequest({ apiBase, token, path, method = 'GET', body }) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'agent-review-action',
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(`${apiBase}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
  });
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      // 下面根据响应状态决定错误信息。
    }
  }

  if (!response.ok) {
    const detail = data && data.message ? data.message : text.slice(0, 500) || response.statusText;
    throw new Error(`GitHub API 请求失败（HTTP ${response.status}）：${detail}`);
  }
  if (data === null && text) {
    throw new Error('GitHub API 返回了无法解析的 JSON');
  }
  return data;
}

async function findExistingReviewComment({ apiBase, owner, repo, number, token, author }) {
  let page = 1;
  while (true) {
    const comments = await githubRequest({
      apiBase,
      token,
      path: `/repos/${owner}/${repo}/issues/${number}/comments?per_page=100&page=${page}`,
    });
    if (!Array.isArray(comments)) {
      throw new Error('GitHub API 返回的评论列表格式不正确');
    }

    const existing = comments.find((comment) => (
      comment
      && comment.user
      && comment.user.login === author
      && typeof comment.body === 'string'
      && comment.body.includes(REVIEW_MARKER)
    ));
    if (existing) {
      return existing;
    }
    if (comments.length < 100) {
      return null;
    }
    page += 1;
  }
}

async function callReviewService({ serviceUrl, apiToken, payload }) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiToken) {
    headers.Authorization = `Bearer ${apiToken}`;
  }

  let response;
  try {
    response = await fetch(`${serviceUrl}/review`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REVIEW_TIMEOUT_MS),
    });
  } catch (error) {
    if (error && error.name === 'TimeoutError') {
      throw new Error(`调用审核服务超时（${REVIEW_TIMEOUT_MS / 1000} 秒）`);
    }
    throw new Error(`调用审核服务失败：${error.message}`);
  }

  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    // 保留原始响应作为错误信息。
  }

  if (!response.ok) {
    const detail = data && data.error
      ? `${data.error.code || 'ERROR'}：${data.error.message || '未知错误'}`
      : text.slice(0, 500) || response.statusText;
    throw new Error(`审核服务返回 HTTP ${response.status}（${detail}）`);
  }
  if (!data || typeof data.markdown !== 'string' || !data.markdown.trim()) {
    throw new Error('审核服务未返回有效的 markdown');
  }
  return data;
}

async function main() {
  const token = getEnv('GITHUB_TOKEN');
  const repository = getEnv('GITHUB_REPOSITORY');
  const serviceUrl = normalizeBaseUrl(getEnv('REVIEW_SERVICE_URL'));
  const reviewApiToken = process.env.REVIEW_API_TOKEN || '';
  const apiBase = normalizeBaseUrl(process.env.GITHUB_API_URL || 'https://api.github.com');
  const commentAuthor = process.env.REVIEW_COMMENT_AUTHOR || DEFAULT_COMMENT_AUTHOR;
  const { event, pullRequest } = readEvent();
  const { owner, repo } = parseRepository(repository);
  const number = pullRequest.number;

  if (!Number.isInteger(number) || number <= 0) {
    throw new Error('无法从事件中读取 PR 编号');
  }

  const diff = await fetchPullRequestDiff({ apiBase, owner, repo, number, token });
  if (!diff.trim()) {
    throw new Error('PR diff 为空，无法审核');
  }

  const payload = {
    repository,
    pr_number: number,
    pr_url: pullRequest.html_url || `https://github.com/${repository}/pull/${number}`,
    base_ref: pullRequest.base && pullRequest.base.ref ? pullRequest.base.ref : '',
    base_sha: pullRequest.base && pullRequest.base.sha ? pullRequest.base.sha : '',
    head_sha: pullRequest.head && pullRequest.head.sha ? pullRequest.head.sha : '',
    action: event.action || '',
    diff,
  };

  console.log(`PR：${repository}#${number}（${payload.action}）`);
  console.log(`diff 大小：${diff.length} 个字符`);

  const result = await callReviewService({ serviceUrl, apiToken: reviewApiToken, payload });
  const markdown = result.markdown.includes(REVIEW_MARKER)
    ? result.markdown
    : `${REVIEW_MARKER}\n${result.markdown}`;
  const issueCount = Array.isArray(result.issues) ? result.issues.length : 0;
  console.log(`审核完成：${result.summary || '无总结'}（${issueCount} 个问题）`);

  const existing = await findExistingReviewComment({
    apiBase,
    owner,
    repo,
    number,
    token,
    author: commentAuthor,
  });

  if (existing) {
    const comment = await githubRequest({
      apiBase,
      token,
      method: 'PATCH',
      path: `/repos/${owner}/${repo}/issues/comments/${existing.id}`,
      body: { body: markdown },
    });
    console.log(`已更新评论：${comment && comment.html_url ? comment.html_url : existing.html_url}`);
  } else {
    const comment = await githubRequest({
      apiBase,
      token,
      method: 'POST',
      path: `/repos/${owner}/${repo}/issues/${number}/comments`,
      body: { body: markdown },
    });
    console.log(`已创建评论：${comment && comment.html_url ? comment.html_url : '(无 URL)'}`);
  }
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
