// Pure-JS GitHub REST API client for linking public repos and opening
// human-approved Draft Pull Requests (works identically in Telegram Serverless
// V8 isolates and standalone Node.js using fetch).
//
// Supports BOTH:
// 1) Direct branch PRs when GITHUB_TOKEN has push access (e.g. your own repos)
// 2) Automatic fork-based cross-repo Draft PRs for ANY user's public repo
//    (users never need to share a GitHub token).

const GITHUB_API = 'https://api.github.com';

export function parseRepoSlug(input) {
  const raw = String(input || '').trim().replace(/\.git$/i, '');
  if (!raw) throw new Error('Repository cannot be empty');

  const urlMatch = raw.match(/^https?:\/\/github\.com\/([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)\/?$/i);
  if (urlMatch) {
    return `${urlMatch[1]}/${urlMatch[2]}`;
  }

  const slugMatch = raw.match(/^([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)$/);
  if (slugMatch) {
    return `${slugMatch[1]}/${slugMatch[2]}`;
  }

  throw new Error('Use owner/repo or https://github.com/owner/repo');
}

function ghHeaders(token = '') {
  return {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'Weekly-SEO-Auditor-Bot/1.0',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

function toBase64Utf8(str) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(str, 'utf-8').toString('base64');
  }
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function sleepIfSupported(ms) {
  if (typeof setTimeout === 'function') {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  return Promise.resolve();
}

export async function verifyPublicRepo(slug, fetchFn, token = '') {
  const res = await fetchFn(`${GITHUB_API}/repos/${slug}`, {
    headers: ghHeaders(token),
  });
  if (!res.ok) {
    throw new Error(`GitHub repo "${slug}" not accessible (HTTP ${res.status})`);
  }
  const repo = await res.json();
  return {
    fullName: repo.full_name,
    defaultBranch: repo.default_branch || 'main',
    isPrivate: Boolean(repo.private),
    canPush: Boolean(repo.permissions?.push),
    htmlUrl: repo.html_url,
    description: repo.description || '',
  };
}

async function pathExists(slug, path, branch, fetchFn, token) {
  const res = await fetchFn(
    `${GITHUB_API}/repos/${slug}/contents/${encodeURIComponent(path).replace(/%2F/g, '/')}?ref=${encodeURIComponent(branch)}`,
    { headers: ghHeaders(token) }
  );
  return res.ok;
}

async function getBranchSha(slug, branch, fetchFn, token) {
  const res = await fetchFn(
    `${GITHUB_API}/repos/${slug}/git/ref/heads/${encodeURIComponent(branch)}`,
    { headers: ghHeaders(token) }
  );
  if (!res.ok) return null;
  const data = await res.json();
  return data?.object?.sha || null;
}

async function ensureFork(upstreamSlug, baseBranch, fetchFn, token) {
  const forkRes = await fetchFn(`${GITHUB_API}/repos/${upstreamSlug}/forks`, {
    method: 'POST',
    headers: { ...ghHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ default_branch_only: true }),
  });
  if (!forkRes.ok) {
    const errText = await forkRes.text().catch(() => '');
    throw new Error(
      `Could not fork ${upstreamSlug} (HTTP ${forkRes.status}). Make sure GITHUB_TOKEN has public_repo / fork permission. ${errText.slice(0, 120)}`
    );
  }
  const fork = await forkRes.json();
  const forkSlug = fork.full_name;
  const forkOwner = fork.owner?.login;
  if (!forkSlug || !forkOwner) {
    throw new Error('GitHub fork response missing owner/full_name');
  }

  // Wait briefly for GitHub to finish initializing the fork ref
  let forkSha = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    forkSha = await getBranchSha(forkSlug, baseBranch, fetchFn, token);
    if (forkSha) break;
    await sleepIfSupported(1500);
  }
  if (!forkSha) {
    throw new Error(
      `Fork ${forkSlug} is still initializing on GitHub. Tap "Open Draft PR" again in a few seconds.`
    );
  }

  // Best-effort sync fork with upstream so the PR diff stays clean
  await fetchFn(`${GITHUB_API}/repos/${forkSlug}/merge-upstream`, {
    method: 'POST',
    headers: { ...ghHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ branch: baseBranch }),
  }).catch(() => {});

  const refreshedSha = (await getBranchSha(forkSlug, baseBranch, fetchFn, token)) || forkSha;
  return { forkSlug, forkOwner, baseSha: refreshedSha };
}

export async function openRemediationPr(
  { slug, siteUrl, findingCode, summary, fixSnippet, verifyStep, approvalId },
  token,
  fetchFn
) {
  if (!token) {
    throw new Error(
      'GITHUB_TOKEN is not configured on the bot. Set a bot-owned GITHUB_TOKEN (public_repo) in tgcloud/lib/secrets.js or env to enable automatic fork-based Draft PRs for all users.'
    );
  }

  const repo = await verifyPublicRepo(slug, fetchFn, token);
  const baseBranch = repo.defaultBranch;

  // Decide direct branch vs. fork-based cross-repo PR
  let workSlug = repo.fullName;
  let prHeadPrefix = '';
  let baseSha = null;
  let mode = 'direct';

  if (repo.canPush) {
    baseSha = await getBranchSha(workSlug, baseBranch, fetchFn, token);
    if (!baseSha) {
      throw new Error(`Could not read branch ${baseBranch} on ${workSlug}`);
    }
  } else {
    if (repo.isPrivate) {
      throw new Error(`Cannot fork private repo ${slug} without push access.`);
    }
    const forkInfo = await ensureFork(repo.fullName, baseBranch, fetchFn, token);
    workSlug = forkInfo.forkSlug;
    prHeadPrefix = `${forkInfo.forkOwner}:`;
    baseSha = forkInfo.baseSha;
    mode = 'fork';
  }

  // 1. Create a dedicated review branch on workSlug (never push directly to main)
  const safeCode = String(findingCode || 'seo-fix')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-');
  const branchName = `seo-audit/${safeCode}-${approvalId || Date.now()}`;

  const createRefRes = await fetchFn(`${GITHUB_API}/repos/${workSlug}/git/refs`, {
    method: 'POST',
    headers: { ...ghHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ ref: `refs/heads/${branchName}`, sha: baseSha }),
  });
  if (!createRefRes.ok) {
    const errText = await createRefRes.text().catch(() => '');
    throw new Error(
      `Could not create branch on ${workSlug} (HTTP ${createRefRes.status}): ${errText.slice(0, 120)}`
    );
  }

  // 2. Commit safe remediation file (or public/robots.txt if missing for ROBOTS-001)
  let targetPath = `docs/seo-remediations/${safeCode}-${approvalId || Date.now()}.md`;
  let fileContent = [
    `# SEO Remediation Proposal: ${findingCode}`,
    '',
    `- **Site:** ${siteUrl || 'N/A'}`,
    `- **Approval ID:** #${approvalId || 'manual'}`,
    `- **Finding:** ${summary}`,
    '',
    '## Recommended Patch',
    '',
    '```',
    fixSnippet || summary,
    '```',
    '',
    '## Post-Fix Verification',
    '',
    verifyStep || 'Re-run Weekly SEO Auditor after merging and deploying.',
    '',
    '## Rollback',
    '',
    'Revert this pull request commit if any unexpected indexing or rendering change occurs.',
    '',
  ].join('\n');

  if (findingCode === 'ROBOTS-001' && fixSnippet) {
    const hasPublicDir = await pathExists(repo.fullName, 'public', baseBranch, fetchFn, token);
    const candidate = hasPublicDir ? 'public/robots.txt' : 'robots.txt';
    const alreadyExists = await pathExists(repo.fullName, candidate, baseBranch, fetchFn, token);
    if (!alreadyExists) {
      targetPath = candidate;
      fileContent = `${fixSnippet.trim()}\n`;
    }
  }

  const commitRes = await fetchFn(
    `${GITHUB_API}/repos/${workSlug}/contents/${encodeURIComponent(targetPath).replace(/%2F/g, '/')}`,
    {
      method: 'PUT',
      headers: { ...ghHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: `chore(seo): ${findingCode} remediation proposal`,
        content: toBase64Utf8(fileContent),
        branch: branchName,
      }),
    }
  );
  if (!commitRes.ok) {
    const errText = await commitRes.text().catch(() => '');
    throw new Error(`Could not commit ${targetPath} (HTTP ${commitRes.status}): ${errText.slice(0, 120)}`);
  }

  // 3. Open Draft Pull Request back to the user's upstream repo
  const prBody = [
    `### Evidence-Led SEO Remediation (${findingCode})`,
    '',
    `**Site:** ${siteUrl || 'N/A'}`,
    `**Summary:** ${summary}`,
    '',
    '#### Proposed Patch',
    '```',
    fixSnippet || summary,
    '```',
    '',
    '#### Post-Fix Verification',
    verifyStep || 'Re-run Weekly SEO Auditor after deploying.',
    '',
    `> Opened as a **Draft PR** (${mode === 'fork' ? `via fork \`${workSlug}\`` : 'direct branch'}) after explicit human approval in Telegram (\`Weekly-SEO-Auditor\`). Merge and deployment remain human-controlled.`,
  ].join('\n');

  const prRes = await fetchFn(`${GITHUB_API}/repos/${repo.fullName}/pulls`, {
    method: 'POST',
    headers: { ...ghHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: `SEO Fix (${findingCode}): ${summary.slice(0, 72)}`,
      head: `${prHeadPrefix}${branchName}`,
      base: baseBranch,
      body: prBody,
      draft: true,
    }),
  });
  if (!prRes.ok) {
    const errText = await prRes.text().catch(() => '');
    throw new Error(`Could not open PR on ${repo.fullName} (HTTP ${prRes.status}): ${errText.slice(0, 120)}`);
  }

  const pr = await prRes.json();
  return {
    prUrl: pr.html_url,
    prNumber: pr.number,
    branchName,
    targetPath,
    mode,
    workSlug,
  };
}
