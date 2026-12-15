#!/usr/bin/env node
// Standalone zero-dependency Node.js runner for Weekly SEO Auditor.
// Uses Telegram Bot API long polling + Node's built-in node:sqlite so you can run
// the bot live immediately while waiting for Telegram Serverless waitlist access.
//
// Usage:
//   TELEGRAM_BOT_TOKEN="your_token" node server.js
//
// Optional env vars:
//   GITHUB_TOKEN        Fine-grained PAT (Contents + Pull requests: Read & Write) for Draft PRs
//   OPENAI_API_BASE     OpenAI-compatible endpoint URL for LLM mode
//   OPENAI_API_KEY      API key for LLM mode
//   OPENAI_MODEL        Explicit model ID for LLM mode

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { normalizeUrl, fetchUrlEvidence } from '../tgcloud/lib/evidence.js';
import {
  evaluateDeterministicSignals,
  compareAudits,
  buildRemediationProposals,
} from '../tgcloud/lib/diff.js';
import { isLlmConfigured, runLiveAudit } from '../tgcloud/lib/prompt.js';
import { validateReportShape } from '../tgcloud/lib/validator.js';
import {
  formatAuditMessage,
  formatApprovedActionPack,
  formatGscSummaryMessage,
  buildAuditKeyboard,
  escapeHtml,
} from '../tgcloud/lib/format.js';
import { ingestGscCsvText } from '../tgcloud/lib/gsc.js';
import { parseRepoSlug, verifyPublicRepo, openRemediationPr } from '../tgcloud/lib/github.js';
import { SECRETS as FILE_SECRETS } from '../tgcloud/lib/secrets.js';

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
if (!BOT_TOKEN) {
  console.error('Missing TELEGRAM_BOT_TOKEN environment variable.');
  console.error('Run: TELEGRAM_BOT_TOKEN="your_bot_token" node server.js');
  process.exit(1);
}

const SECRETS = {
  OPENAI_API_BASE: process.env.OPENAI_API_BASE || FILE_SECRETS.OPENAI_API_BASE || '',
  OPENAI_API_KEY: process.env.OPENAI_API_KEY || FILE_SECRETS.OPENAI_API_KEY || '',
  OPENAI_MODEL: process.env.OPENAI_MODEL || FILE_SECRETS.OPENAI_MODEL || '',
  MAX_COMPLETION_TOKENS: Number(
    process.env.MAX_COMPLETION_TOKENS || FILE_SECRETS.MAX_COMPLETION_TOKENS || 3000
  ),
  GITHUB_TOKEN: process.env.GITHUB_TOKEN || FILE_SECRETS.GITHUB_TOKEN || '',
};

const DB_PATH = resolve(process.env.SEO_BOT_DB || './data/seo-auditor.sqlite');
mkdirSync(dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);

db.exec(`
  CREATE TABLE IF NOT EXISTS sites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id INTEGER NOT NULL,
    thread_id INTEGER,
    url TEXT NOT NULL,
    repo_slug TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    mode TEXT NOT NULL DEFAULT 'evidence',
    created_at INTEGER DEFAULT (unixepoch())
  );
  CREATE TABLE IF NOT EXISTS audits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    site_id INTEGER,
    chat_id INTEGER NOT NULL,
    url TEXT NOT NULL,
    status_code INTEGER,
    load_ms INTEGER NOT NULL DEFAULT 0,
    issue_count INTEGER NOT NULL DEFAULT 0,
    warning_count INTEGER NOT NULL DEFAULT 0,
    evidence_json TEXT NOT NULL,
    report_json TEXT,
    validation_json TEXT,
    diff_summary TEXT,
    error TEXT,
    created_at INTEGER DEFAULT (unixepoch())
  );
  CREATE TABLE IF NOT EXISTS approvals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    audit_id INTEGER NOT NULL,
    site_id INTEGER,
    chat_id INTEGER NOT NULL,
    finding_code TEXT NOT NULL,
    summary TEXT NOT NULL,
    fix_snippet TEXT,
    verify_step TEXT,
    pr_url TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    decided_at INTEGER,
    created_at INTEGER DEFAULT (unixepoch())
  );
  CREATE TABLE IF NOT EXISTS chat_state (
    chat_id INTEGER PRIMARY KEY,
    pending_action TEXT,
    updated_at INTEGER DEFAULT (unixepoch())
  );
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

// Safe migrations for existing DBs
for (const ddl of [
  'ALTER TABLE sites ADD COLUMN thread_id INTEGER',
  'ALTER TABLE sites ADD COLUMN repo_slug TEXT',
  'ALTER TABLE approvals ADD COLUMN fix_snippet TEXT',
  'ALTER TABLE approvals ADD COLUMN verify_step TEXT',
  'ALTER TABLE approvals ADD COLUMN pr_url TEXT',
]) {
  try {
    db.exec(ddl);
  } catch {
    // column already exists
  }
}

async function tgApi(method, payload = {}) {
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!data.ok) {
    if (
      method === 'sendMessage' &&
      payload.message_thread_id &&
      /message thread not found/i.test(data.description || '')
    ) {
      const { message_thread_id: _ignored, ...fallbackPayload } = payload;
      return tgApi(method, fallbackPayload);
    }
    throw new Error(`Telegram ${method} failed: ${data.description || res.status}`);
  }
  return data.result;
}

const BOT_COMMANDS = [
  { command: 'start', description: 'Show welcome & command list' },
  { command: 'add', description: 'Track a URL for weekly SEO audits' },
  { command: 'audit', description: 'Run an instant SEO audit on a URL' },
  { command: 'repo', description: 'Link a public GitHub repo for Draft PRs' },
  { command: 'gsc', description: 'Ingest a Google Search Console CSV' },
  { command: 'status', description: 'Check your tracked sites & latest status' },
  { command: 'list', description: 'List tracked URLs' },
  { command: 'history', description: 'View recent audit snapshots & diffs' },
  { command: 'approvals', description: 'View pending remediation approvals' },
  { command: 'mode', description: 'Switch site between evidence & llm mode' },
  { command: 'sweep', description: 'Audit all tracked sites now' },
  { command: 'remove', description: 'Stop tracking a site by ID' },
];

const HELP_TEXT = [
  '<b>Weekly SEO Auditor</b>',
  'Evidence-led technical SEO auditing with week-over-week diffs, GSC CSV ingestion, and human-approved GitHub Draft PRs.',
  '',
  '<b>Commands</b>',
  '/add &lt;url&gt; — Track a URL for automatic weekly audits + run baseline',
  '/audit &lt;url&gt; — Run a one-off instant audit (or paste any URL)',
  '/repo &lt;site_id&gt; &lt;owner/repo&gt; — Link a public GitHub repo for Draft PRs',
  '/gsc &lt;csv_url&gt; — Ingest a GSC CSV (or upload any .csv file directly)',
  '/status — Check your tracked sites, latest results &amp; pending approvals',
  '/list — List your tracked URLs',
  '/history &lt;site_id&gt; — View recent audit snapshots &amp; diffs',
  '/approvals — View pending human-approval remediation proposals',
  '/mode &lt;site_id&gt; &lt;evidence|llm&gt; — Switch audit mode for a site',
  '/sweep — Run an immediate audit sweep for all your tracked sites',
  '/remove &lt;site_id&gt; — Stop tracking a site',
].join('\n');

const URL_LIKE_RE = /^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}(\/[^\s]*)?$/i;

function setPending(chatId, action) {
  db.prepare(
    'INSERT OR REPLACE INTO chat_state (chat_id, pending_action, updated_at) VALUES (?, ?, unixepoch())'
  ).run(chatId, action);
}

async function processGscCsv(csvText, fileName, chatId, reply) {
  const gsc = ingestGscCsvText(csvText, { fileName });
  const approvalRecords = [];
  const insertApproval = db.prepare(`
    INSERT INTO approvals (audit_id, site_id, chat_id, finding_code, summary, fix_snippet, verify_step, status)
    VALUES (0, NULL, ?, ?, ?, ?, ?, 'pending')
  `);
  for (const p of gsc.proposals) {
    const info = insertApproval.run(
      chatId,
      p.findingCode,
      p.summary,
      p.fixSnippet || null,
      p.verifyStep || null
    );
    approvalRecords.push({
      id: Number(info.lastInsertRowid),
      findingCode: p.findingCode,
      summary: p.summary,
    });
  }
  const replyMarkup = buildAuditKeyboard({ siteId: null, approvalRecords });
  await reply({
    text: formatGscSummaryMessage(gsc),
    parse_mode: 'HTML',
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
}

async function runAuditJob({ siteId = null, chatId, threadId = null, url, mode = 'evidence' }) {
  const send = (payload) =>
    tgApi('sendMessage', {
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...payload,
    });

  try {
    const evidence = await fetchUrlEvidence(url, fetch);
    const signals = evaluateDeterministicSignals(evidence);

    let previousEvidence = null;
    if (siteId) {
      const prevRow = db
        .prepare('SELECT evidence_json FROM audits WHERE site_id = ? ORDER BY id DESC LIMIT 1')
        .get(siteId);
      if (prevRow?.evidence_json) {
        try {
          previousEvidence = JSON.parse(prevRow.evidence_json);
        } catch {
          previousEvidence = null;
        }
      }
    }

    const diff = compareAudits(evidence, previousEvidence);

    let report = null;
    let validation = null;
    let llmError = null;
    const effectiveMode = mode === 'llm' && isLlmConfigured(SECRETS) ? 'llm' : 'evidence';

    if (effectiveMode === 'llm' && !evidence.fetch_error) {
      try {
        const live = await runLiveAudit(url, evidence, SECRETS, fetch);
        report = live.report;
        validation = validateReportShape(report, evidence);
      } catch (err) {
        llmError = err.message || String(err);
      }
    }

    const proposals = buildRemediationProposals(signals, validation?.valid ? report : null);

    const insertAudit = db.prepare(`
      INSERT INTO audits (
        site_id, chat_id, url, status_code, load_ms, issue_count, warning_count,
        evidence_json, report_json, validation_json, diff_summary, error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const auditInfo = insertAudit.run(
      siteId,
      chatId,
      evidence.url || url,
      evidence.status_code ?? null,
      evidence.load_ms ?? 0,
      signals.issues.length,
      signals.warnings.length,
      JSON.stringify(evidence),
      report ? JSON.stringify(report) : null,
      validation ? JSON.stringify(validation) : null,
      diff.summary,
      evidence.fetch_error || llmError || null
    );
    const auditId = Number(auditInfo.lastInsertRowid);

    const approvalRecords = [];
    const insertApproval = db.prepare(`
      INSERT INTO approvals (audit_id, site_id, chat_id, finding_code, summary, fix_snippet, verify_step, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')
    `);
    for (const proposal of proposals) {
      const info = insertApproval.run(
        auditId,
        siteId,
        chatId,
        proposal.findingCode,
        proposal.summary,
        proposal.fixSnippet || null,
        proposal.verifyStep || null
      );
      approvalRecords.push({
        id: Number(info.lastInsertRowid),
        findingCode: proposal.findingCode,
        summary: proposal.summary,
      });
    }

    const text = formatAuditMessage({
      url: evidence.url || url,
      siteId,
      mode: effectiveMode,
      evidence,
      signals,
      diff,
      report,
      validation,
      proposals,
      llmError,
    });
    const replyMarkup = buildAuditKeyboard({ siteId, approvalRecords });

    await send({
      text,
      parse_mode: 'HTML',
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  } catch (err) {
    console.error(`Audit job failed for ${url}:`, err);
    await send({ text: `Audit failed for ${url}: ${err.message}` }).catch(() => {});
  }
}

async function handleMessage(message) {
  const chatId = message?.chat?.id;
  const threadId = message?.message_thread_id ?? null;
  if (!chatId) return;

  const reply = (payload) =>
    tgApi('sendMessage', {
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...payload,
    });

  // Handle direct GSC .csv file uploads
  if (message.document && /\.csv$/i.test(message.document.file_name || '')) {
    try {
      await reply({ text: `Ingesting ${message.document.file_name}...` });
      const fileInfo = await tgApi('getFile', { file_id: message.document.file_id });
      const fileRes = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${fileInfo.file_path}`);
      if (!fileRes.ok) throw new Error(`HTTP ${fileRes.status} downloading CSV`);
      const csvText = await fileRes.text();
      await processGscCsv(csvText, message.document.file_name, chatId, reply);
    } catch (err) {
      await reply({ text: `GSC CSV error: ${err.message}` });
    }
    return;
  }

  const text = (message?.text || '').trim();
  if (!text) return;

  const parts = text.split(/\s+/);
  let cmd = parts[0].startsWith('/') ? parts[0].split('@')[0].toLowerCase() : null;
  let arg1 = parts[1] || null;
  const arg2 = parts[2] || null;

  if (!cmd) {
    const state = db.prepare('SELECT pending_action FROM chat_state WHERE chat_id = ?').get(chatId);
    if (state?.pending_action && URL_LIKE_RE.test(parts[0])) {
      cmd = `/${state.pending_action}`;
      arg1 = parts[0];
      setPending(chatId, null);
    } else if (URL_LIKE_RE.test(parts[0])) {
      cmd = '/audit';
      arg1 = parts[0];
    } else {
      await reply({
        text: 'Paste any URL to audit it, upload a GSC .csv file, or send /help to see all commands.',
      });
      return;
    }
  } else {
    setPending(chatId, null);
  }

  if (cmd === '/start' || cmd === '/help') {
    await reply({ text: HELP_TEXT, parse_mode: 'HTML' });
    return;
  }

  if (cmd === '/add') {
    if (!arg1) {
      setPending(chatId, 'add');
      await reply({ text: 'Send the URL you want to track (e.g. https://example.com):' });
      return;
    }
    let url;
    try {
      url = normalizeUrl(arg1);
    } catch (err) {
      await reply({ text: `Invalid URL: ${err.message}` });
      return;
    }

    const existing = db
      .prepare('SELECT id FROM sites WHERE chat_id = ? AND url = ? AND active = 1')
      .get(chatId, url);
    if (existing) {
      await reply({
        text: `Already tracking ${url} as Site #${existing.id}. Use /audit ${url} for an immediate run.`,
      });
      return;
    }

    const defaultMode = isLlmConfigured(SECRETS) ? 'llm' : 'evidence';
    const info = db
      .prepare('INSERT INTO sites (chat_id, thread_id, url, active, mode) VALUES (?, ?, ?, 1, ?)')
      .run(chatId, threadId, url, defaultMode);
    const siteId = Number(info.lastInsertRowid);

    await reply({
      text: `Tracking Site #${siteId} (${url}) in <b>${defaultMode}</b> mode. Running baseline audit now...`,
      parse_mode: 'HTML',
    });
    runAuditJob({ siteId, chatId, threadId, url, mode: defaultMode });
    return;
  }

  if (cmd === '/audit') {
    if (!arg1) {
      setPending(chatId, 'audit');
      await reply({ text: 'Send the URL you want to audit (e.g. https://example.com):' });
      return;
    }
    let url;
    try {
      url = normalizeUrl(arg1);
    } catch (err) {
      await reply({ text: `Invalid URL: ${err.message}` });
      return;
    }

    const tracked = db
      .prepare('SELECT id, mode FROM sites WHERE chat_id = ? AND url = ? AND active = 1')
      .get(chatId, url);
    const mode = tracked?.mode || (isLlmConfigured(SECRETS) ? 'llm' : 'evidence');

    await reply({ text: `Auditing ${url} (${mode} mode)...` });
    runAuditJob({ siteId: tracked?.id ?? null, chatId, threadId, url, mode });
    return;
  }

  if (cmd === '/repo') {
    const siteId = Number(arg1);
    if (!Number.isInteger(siteId) || siteId <= 0 || !arg2) {
      await reply({ text: 'Usage: /repo <site_id> <owner/repo or GitHub URL>' });
      return;
    }
    const site = db
      .prepare('SELECT id, url FROM sites WHERE id = ? AND chat_id = ? AND active = 1')
      .get(siteId, chatId);
    if (!site) {
      await reply({ text: `Site #${siteId} not found. Run /list to check your site IDs.` });
      return;
    }
    try {
      const slug = parseRepoSlug(arg2);
      const repo = await verifyPublicRepo(slug, fetch, SECRETS.GITHUB_TOKEN);
      db.prepare('UPDATE sites SET repo_slug = ? WHERE id = ?').run(repo.fullName, siteId);
      await reply({
        text: `Linked Site #${siteId} to <code>${escapeHtml(repo.fullName)}</code> (default branch: <code>${escapeHtml(repo.defaultBranch)}</code>).\n\nApproved fixes for this site will now show an <b>Open Draft PR</b> button.`,
        parse_mode: 'HTML',
      });
    } catch (err) {
      await reply({ text: `Could not link repo: ${err.message}` });
    }
    return;
  }

  if (cmd === '/gsc') {
    if (!arg1) {
      await reply({
        text: 'Upload a Google Search Console .csv file directly to this chat, or pass a raw CSV URL:\n/gsc https://.../gsc.csv',
      });
      return;
    }
    try {
      const csvUrl = normalizeUrl(arg1);
      const res = await fetch(csvUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status} fetching CSV`);
      const csvText = await res.text();
      await processGscCsv(csvText, csvUrl.split('/').pop() || 'gsc.csv', chatId, reply);
    } catch (err) {
      await reply({ text: `GSC CSV error: ${err.message}` });
    }
    return;
  }

  if (cmd === '/status') {
    const activeSites = db
      .prepare('SELECT id, url, mode, repo_slug FROM sites WHERE chat_id = ? AND active = 1 ORDER BY id ASC')
      .all(chatId);
    const pendingCount =
      db
        .prepare("SELECT COUNT(*) AS cnt FROM approvals WHERE chat_id = ? AND status = 'pending'")
        .get(chatId)?.cnt ?? 0;

    const lines = [
      '<b>Your Weekly SEO Auditor Status</b>',
      `• Tracked sites: <b>${activeSites.length}</b>`,
      `• Pending approvals: <b>${pendingCount}</b>`,
      `• LLM mode available: <b>${isLlmConfigured(SECRETS) ? 'Yes' : 'No (evidence-only)'}</b>`,
      `• GitHub PRs enabled: <b>${SECRETS.GITHUB_TOKEN ? 'Yes' : 'No (set GITHUB_TOKEN)'}</b>`,
      '• Weekly sweep: <b>Mondays 03:00 UTC (09:00 UTC+6)</b>',
    ];

    if (activeSites.length > 0) {
      lines.push('', '<b>Latest per site</b>');
      for (const s of activeSites.slice(0, 10)) {
        const last = db
          .prepare('SELECT status_code, issue_count, warning_count FROM audits WHERE site_id = ? ORDER BY id DESC LIMIT 1')
          .get(s.id);
        const statusStr = last
          ? `HTTP ${last.status_code ?? 'ERR'} · ${last.issue_count} issue(s), ${last.warning_count} suggestion(s)`
          : 'no audit yet';
        const repoStr = s.repo_slug ? ` · repo: ${s.repo_slug}` : '';
        lines.push(`• <b>#${s.id}</b> ${escapeHtml(s.url)} — ${escapeHtml(statusStr)}${escapeHtml(repoStr)}`);
      }
    } else {
      lines.push('', 'Paste any URL or send /add https://example.com to start tracking.');
    }

    await reply({ text: lines.join('\n'), parse_mode: 'HTML' });
    return;
  }

  if (cmd === '/list') {
    const rows = db
      .prepare('SELECT id, url, mode, repo_slug FROM sites WHERE chat_id = ? AND active = 1 ORDER BY id ASC')
      .all(chatId);
    if (!rows.length) {
      await reply({ text: 'No sites tracked yet. Add one with /add https://example.com' });
      return;
    }
    const lines = ['<b>Tracked Sites</b>'];
    for (const r of rows) {
      const repoTag = r.repo_slug ? ` · <code>${escapeHtml(r.repo_slug)}</code>` : '';
      lines.push(`• <b>#${r.id}</b> [${escapeHtml(r.mode)}] ${escapeHtml(r.url)}${repoTag}`);
    }
    await reply({ text: lines.join('\n'), parse_mode: 'HTML' });
    return;
  }

  if (cmd === '/remove') {
    const siteId = Number(arg1);
    if (!Number.isInteger(siteId) || siteId <= 0) {
      await reply({ text: 'Usage: /remove <site_id>' });
      return;
    }
    db.prepare('UPDATE sites SET active = 0 WHERE id = ? AND chat_id = ?').run(siteId, chatId);
    await reply({ text: `Stopped tracking Site #${siteId}.` });
    return;
  }

  if (cmd === '/mode') {
    const siteId = Number(arg1);
    const nextMode = (arg2 || '').toLowerCase();
    if (!Number.isInteger(siteId) || !['evidence', 'llm'].includes(nextMode)) {
      await reply({ text: 'Usage: /mode <site_id> <evidence|llm>' });
      return;
    }
    if (nextMode === 'llm' && !isLlmConfigured(SECRETS)) {
      await reply({
        text: 'LLM mode requires OPENAI_API_BASE, OPENAI_API_KEY, and OPENAI_MODEL (env vars or tgcloud/lib/secrets.js).',
      });
      return;
    }
    db.prepare('UPDATE sites SET mode = ? WHERE id = ? AND chat_id = ?').run(nextMode, siteId, chatId);
    await reply({ text: `Updated Site #${siteId} to ${nextMode} mode.` });
    return;
  }

  if (cmd === '/history') {
    const siteId = Number(arg1);
    if (!Number.isInteger(siteId) || siteId <= 0) {
      await reply({ text: 'Usage: /history <site_id>' });
      return;
    }
    const rows = db
      .prepare(
        'SELECT id, status_code, issue_count, warning_count, diff_summary FROM audits WHERE site_id = ? AND chat_id = ? ORDER BY id DESC LIMIT 5'
      )
      .all(siteId, chatId);
    if (!rows.length) {
      await reply({ text: `No audit history yet for Site #${siteId}.` });
      return;
    }
    const lines = [`<b>Recent Audits for Site #${siteId}</b>`];
    for (const r of rows) {
      lines.push(
        `• Run #${r.id} · HTTP ${r.status_code ?? 'ERR'} · ${r.issue_count} issue(s), ${r.warning_count} suggestion(s) · ${escapeHtml(r.diff_summary || '—')}`
      );
    }
    await reply({ text: lines.join('\n'), parse_mode: 'HTML' });
    return;
  }

  if (cmd === '/approvals') {
    const rows = db
      .prepare(
        "SELECT id, finding_code, summary FROM approvals WHERE chat_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 10"
      )
      .all(chatId);
    if (!rows.length) {
      await reply({ text: 'No pending remediation approvals.' });
      return;
    }
    const lines = ['<b>Pending Human Approvals</b>'];
    for (const r of rows) {
      lines.push(`• #${r.id} [<code>${escapeHtml(r.finding_code)}</code>] ${escapeHtml(r.summary)}`);
    }
    await reply({ text: lines.join('\n'), parse_mode: 'HTML' });
    return;
  }

  if (cmd === '/sweep') {
    const rows = db
      .prepare('SELECT id, thread_id, url, mode FROM sites WHERE chat_id = ? AND active = 1 ORDER BY id ASC')
      .all(chatId);
    if (!rows.length) {
      await reply({ text: 'No active sites to sweep. Use /add <url> first.' });
      return;
    }
    await reply({
      text: `Running ${rows.length} audit(s) sequentially. Reports will arrive shortly.`,
    });
    (async () => {
      for (const s of rows) {
        await runAuditJob({
          siteId: s.id,
          chatId,
          threadId: threadId ?? s.thread_id ?? null,
          url: s.url,
          mode: s.mode,
        });
      }
    })();
    return;
  }

  await reply({
    text: 'Paste any URL to audit it, upload a GSC .csv file, or send /help to see available commands.',
  });
}

async function handleCallbackQuery(callbackQuery) {
  const data = String(callbackQuery?.data || '');
  const chatId = callbackQuery?.message?.chat?.id;
  const threadId = callbackQuery?.message?.message_thread_id ?? null;
  if (!chatId || !data) return;

  const send = (payload) =>
    tgApi('sendMessage', {
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...payload,
    });

  const [action, rawId] = data.split(':');
  const id = Number(rawId);

  if ((action === 'approve' || action === 'reject') && Number.isInteger(id)) {
    const nextStatus = action === 'approve' ? 'approved' : 'rejected';
    const record = db
      .prepare('SELECT id, site_id, finding_code, summary, fix_snippet, verify_step FROM approvals WHERE id = ? AND chat_id = ?')
      .get(id, chatId);
    if (!record) {
      await tgApi('answerCallbackQuery', {
        callback_query_id: callbackQuery.id,
        text: 'Approval item not found.',
      });
      return;
    }

    db.prepare('UPDATE approvals SET status = ?, decided_at = unixepoch() WHERE id = ?').run(
      nextStatus,
      id
    );
    await tgApi('answerCallbackQuery', {
      callback_query_id: callbackQuery.id,
      text: `${record.finding_code} marked ${nextStatus}.`,
    });

    if (nextStatus === 'approved') {
      let linkedRepo = null;
      if (record.site_id) {
        const site = db.prepare('SELECT repo_slug FROM sites WHERE id = ?').get(record.site_id);
        linkedRepo = site?.repo_slug || null;
      }

      const text = formatApprovedActionPack({
        findingCode: record.finding_code,
        summary: record.summary,
        fixSnippet: record.fix_snippet,
        verifyStep: record.verify_step,
      });

      const buttonRow = [];
      if (linkedRepo) {
        buttonRow.push({ text: `Open Draft PR (${linkedRepo})`, callback_data: `openpr:${record.id}` });
      }
      if (record.site_id) {
        buttonRow.push({ text: 'Verify Fix Now', callback_data: `reaudit:${record.site_id}` });
      }

      await send({
        text,
        parse_mode: 'HTML',
        ...(buttonRow.length ? { reply_markup: { inline_keyboard: [buttonRow] } } : {}),
      });
    } else {
      await send({
        text: `Dismissed <code>${escapeHtml(record.finding_code)}</code>: ${escapeHtml(record.summary)}`,
        parse_mode: 'HTML',
      });
    }
    return;
  }

  if (action === 'openpr' && Number.isInteger(id)) {
    const record = db
      .prepare(
        'SELECT id, site_id, finding_code, summary, fix_snippet, verify_step, pr_url FROM approvals WHERE id = ? AND chat_id = ?'
      )
      .get(id, chatId);

    if (!record || !record.site_id) {
      await tgApi('answerCallbackQuery', {
        callback_query_id: callbackQuery.id,
        text: 'Approval or linked site not found.',
      });
      return;
    }

    const site = db
      .prepare('SELECT id, url, repo_slug FROM sites WHERE id = ? AND chat_id = ?')
      .get(record.site_id, chatId);

    if (!site?.repo_slug) {
      await tgApi('answerCallbackQuery', {
        callback_query_id: callbackQuery.id,
        text: 'No GitHub repo linked. Use /repo <site_id> <owner/repo> first.',
      });
      return;
    }

    if (record.pr_url) {
      await tgApi('answerCallbackQuery', {
        callback_query_id: callbackQuery.id,
        text: 'PR already opened for this approval.',
      });
      await send({ text: `Draft PR already open: ${record.pr_url}` });
      return;
    }

    await tgApi('answerCallbackQuery', {
      callback_query_id: callbackQuery.id,
      text: `Opening Draft PR on ${site.repo_slug}...`,
    });

    try {
      const pr = await openRemediationPr(
        {
          slug: site.repo_slug,
          siteUrl: site.url,
          findingCode: record.finding_code,
          summary: record.summary,
          fixSnippet: record.fix_snippet,
          verifyStep: record.verify_step,
          approvalId: record.id,
        },
        SECRETS.GITHUB_TOKEN,
        fetch
      );

      db.prepare('UPDATE approvals SET pr_url = ? WHERE id = ?').run(pr.prUrl, record.id);

      await send({
        text: [
          `<b>Draft PR Opened</b> on <code>${escapeHtml(site.repo_slug)}</code>`,
          `• PR #${pr.prNumber}: ${escapeHtml(pr.prUrl)}`,
          `• Branch: <code>${escapeHtml(pr.branchName)}</code>`,
          `• File: <code>${escapeHtml(pr.targetPath)}</code>`,
          '',
          '<i>Review and merge manually on GitHub when ready.</i>',
        ].join('\n'),
        parse_mode: 'HTML',
      });
    } catch (err) {
      await send({
        text: `Could not open PR on <code>${escapeHtml(site.repo_slug)}</code>:\n${escapeHtml(err.message)}`,
        parse_mode: 'HTML',
      });
    }
    return;
  }

  if (action === 'reaudit' && Number.isInteger(id)) {
    const site = db
      .prepare('SELECT id, thread_id, url, mode FROM sites WHERE id = ? AND chat_id = ?')
      .get(id, chatId);
    if (!site) {
      await tgApi('answerCallbackQuery', {
        callback_query_id: callbackQuery.id,
        text: 'Tracked site not found.',
      });
      return;
    }
    await tgApi('answerCallbackQuery', {
      callback_query_id: callbackQuery.id,
      text: `Re-audit started for Site #${site.id}.`,
    });
    runAuditJob({
      siteId: site.id,
      chatId,
      threadId: threadId ?? site.thread_id ?? null,
      url: site.url,
      mode: site.mode,
    });
  }
}

// Weekly automatic sweep: runs every Monday at 03:00 UTC (09:00 UTC+6), once per week.
function startWeeklyScheduler() {
  setInterval(async () => {
    const now = new Date();
    if (now.getUTCDay() !== 1 || now.getUTCHours() !== 3) return;
    const weekKey = `${now.getUTCFullYear()}-${now.getUTCMonth() + 1}-${now.getUTCDate()}`;
    const lastRun = db.prepare("SELECT value FROM meta WHERE key = 'last_weekly_sweep'").get();
    if (lastRun?.value === weekKey) return;

    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_weekly_sweep', ?)").run(
      weekKey
    );
    const activeSites = db
      .prepare('SELECT id, chat_id, thread_id, url, mode FROM sites WHERE active = 1 ORDER BY id ASC')
      .all();
    console.log(`[weekly-sweep] Running ${activeSites.length} scheduled audit(s) for ${weekKey}`);
    for (const s of activeSites) {
      await runAuditJob({
        siteId: s.id,
        chatId: s.chat_id,
        threadId: s.thread_id ?? null,
        url: s.url,
        mode: s.mode,
      });
    }
  }, 60_000);
}

async function pollLoop() {
  const me = await tgApi('getMe');
  await tgApi('setMyCommands', { commands: BOT_COMMANDS }).catch((err) => {
    console.warn('setMyCommands warning:', err.message);
  });
  console.log(`Weekly SEO Auditor Bot is LIVE as @${me.username} (SQLite: ${DB_PATH})`);
  console.log(
    `LLM mode: ${
      isLlmConfigured(SECRETS)
        ? `enabled (${SECRETS.OPENAI_MODEL})`
        : 'evidence-only (no LLM key configured)'
    } | GitHub Draft PRs: ${SECRETS.GITHUB_TOKEN ? 'enabled' : 'set GITHUB_TOKEN to enable'}`
  );
  startWeeklyScheduler();

  let offset = 0;
  while (true) {
    try {
      const updates = await tgApi('getUpdates', {
        offset,
        timeout: 30,
        allowed_updates: ['message', 'callback_query'],
      });
      for (const update of updates) {
        offset = update.update_id + 1;
        if (update.message) {
          await handleMessage(update.message);
        } else if (update.callback_query) {
          await handleCallbackQuery(update.callback_query);
        }
      }
    } catch (err) {
      console.error('Polling error:', err.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

pollLoop().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
