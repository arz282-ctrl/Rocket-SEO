// Pure-JS GitHub REST API client for linking public repos and opening
// human-approved Draft Pull Requests (works identically in Telegram Serverless
// V8 isolates and standalone Node.js using fetch).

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
  // Works in both Node.js and V8 isolates (standard btoa + TextEncoder fallback)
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

export async function openRemediationPr(
  { slug, siteUrl, findingCode, summary, fixSnippet, verifyStep, approvalId },
  token,
  fetchFn
) {
  if (!token) {
    throw new Error(
      'GITHUB_TOKEN is not configured. Add a fine-grained GitHub token (Contents + Pull requests: Read & Write) to tgcloud/lib/secrets.js or your environment.'
    );
  }

  const repo = await verifyPublicRepo(slug, fetchFn, token);
  const baseBranch = repo.defaultBranch;

  // 1. Resolve HEAD SHA of default branch
  const refRes = await fetchFn(
    `${GITHUB_API}/repos/${slug}/git/ref/heads/${encodeURIComponent(baseBranch)}`,
    { headers: ghHeaders(token) }
  );
  if (!refRes.ok) {
    throw new Error(`Could not read branch ${baseBranch} (HTTP ${refRes.status})`);
  }
  const refData = await refRes.json();
  const baseSha = refData?.object?.sha;
  if (!baseSha) throw new Error(`Missing SHA for branch ${baseBranch}`);

  // 2. Create a dedicated review branch (never push directly to main)
  const safeCode = String(findingCode || 'seo-fix')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-');
  const branchName = `seo-audit/${safeCode}-${approvalId || Date.now()}`;

  const createRefRes = await fetchFn(`${GITHUB_API}/repos/${slug}/git/refs`, {
    method: 'POST',
    headers: { ...ghHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ ref: `refs/heads/${branchName}`, sha: baseSha }),
  });
  if (!createRefRes.ok) {
    const errText = await createRefRes.text().catch(() => '');
    throw new Error(
      `Could not create branch on ${slug} (HTTP ${createRefRes.status}). Check that GITHUB_TOKEN has write permission on this repo. ${errText.slice(0, 120)}`
    );
  }

  // 3. Determine safe target file:
  //    - If ROBOTS-001 and public/ exists without public/robots.txt, add public/robots.txt directly.
  //    - Otherwise commit a reviewable remediation proposal + patch under docs/seo-remediations/
  //      so unknown framework templates are never mutated blindly.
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
    const hasPublicDir = await pathExists(slug, 'public', baseBranch, fetchFn, token);
    const candidate = hasPublicDir ? 'public/robots.txt' : 'robots.txt';
    const alreadyExists = await pathExists(slug, candidate, baseBranch, fetchFn, token);
    if (!alreadyExists) {
      targetPath = candidate;
      fileContent = `${fixSnippet.trim()}\n`;
    }
  }

  const commitRes = await fetchFn(
    `${GITHUB_API}/repos/${slug}/contents/${encodeURIComponent(targetPath).replace(/%2F/g, '/')}`,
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

  // 4. Open Draft Pull Request (human-in-the-loop: never auto-merged)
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
    '> Opened as a **Draft PR** after explicit human approval in Telegram (`Weekly-SEO-Auditor`). Merge and deployment remain human-controlled.',
  ].join('\n');

  const prRes = await fetchFn(`${GITHUB_API}/repos/${slug}/pulls`, {
    method: 'POST',
    headers: { ...ghHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: `SEO Fix (${findingCode}): ${summary.slice(0, 72)}`,
      head: branchName,
      base: baseBranch,
      body: prBody,
      draft: true,
    }),
  });
  if (!prRes.ok) {
    const errText = await prRes.text().catch(() => '');
    throw new Error(`Could not open PR (HTTP ${prRes.status}): ${errText.slice(0, 120)}`);
  }

  const pr = await prRes.json();
  return {
    prUrl: pr.html_url,
    prNumber: pr.number,
    branchName,
    targetPath,
  };
}
