// Serverless Telegram Bot & Weekly SEO Audit Agent engine for Vercel Functions.
// Reuses the exact deterministic evidence, validation, diffing, GSC, GitHub PR,
// and OpenAI-compatible LLM modules from tgcloud/lib/.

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
import { loadState, mutateState, nextId, nowUnix, getStorageMode } from './store.js';

export const BOT_COMMANDS = [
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

export function getSecrets() {
  return {
    TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN || '',
    OPENAI_API_BASE: process.env.OPENAI_API_BASE || '',
    OPENAI_API_KEY: process.env.OPENAI_API_KEY || '',
    OPENAI_MODEL: process.env.OPENAI_MODEL || '',
    MAX_COMPLETION_TOKENS: Number(process.env.MAX_COMPLETION_TOKENS || 3000),
    GITHUB_TOKEN: process.env.GITHUB_TOKEN || '',
  };
}

export async function tgApi(method, payload = {}) {
  const token = process.env.TELEGRAM_BOT_TOKEN || '';
  if (!token) throw new Error('Missing TELEGRAM_BOT_TOKEN environment variable');

  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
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

async function processGscCsv(csvText, fileName, chatId, reply) {
  const gsc = ingestGscCsvText(csvText, { fileName });
  const approvalRecords = await mutateState((state) => {
    const records = [];
    for (const p of gsc.proposals) {
      const id = nextId(state, 'approvalId');
      state.approvals.push({
        id,
        audit_id: 0,
        site_id: null,
        chat_id: chatId,
        finding_code: p.findingCode,
        summary: p.summary,
        fix_snippet: p.fixSnippet || null,
        verify_step: p.verifyStep || null,
        pr_url: null,
        status: 'pending',
        decided_at: null,
        created_at: nowUnix(),
      });
      records.push({
        id,
        findingCode: p.findingCode,
        summary: p.summary,
      });
    }
    return records;
  });

  const replyMarkup = buildAuditKeyboard({ siteId: null, approvalRecords });
  await reply({
    text: formatGscSummaryMessage(gsc),
    parse_mode: 'HTML',
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
}

export async function runAuditJob({ siteId = null, chatId, threadId = null, url, mode = 'evidence' }) {
  const secrets = getSecrets();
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
      const state = await loadState();
      const prevAudit = [...state.audits]
        .reverse()
        .find((a) => a.site_id === siteId && a.evidence_json);
      if (prevAudit?.evidence_json) {
        try {
          previousEvidence =
            typeof prevAudit.evidence_json === 'string'
              ? JSON.parse(prevAudit.evidence_json)
              : prevAudit.evidence_json;
        } catch {
          previousEvidence = null;
        }
      }
    }

    const diff = compareAudits(evidence, previousEvidence);

    let report = null;
    let validation = null;
    let llmError = null;
    const effectiveMode = mode === 'llm' && isLlmConfigured(secrets) ? 'llm' : 'evidence';

    if (effectiveMode === 'llm' && !evidence.fetch_error) {
      try {
        const live = await runLiveAudit(url, evidence, secrets, fetch);
        report = live.report;
        validation = validateReportShape(report, evidence);
      } catch (err) {
        llmError = err.message || String(err);
      }
    }

    const proposals = buildRemediationProposals(signals, validation?.valid ? report : null);

    const approvalRecords = await mutateState((state) => {
      const auditId = nextId(state, 'auditId');
      state.audits.push({
        id: auditId,
        site_id: siteId,
        chat_id: chatId,
        url: evidence.url || url,
        status_code: evidence.status_code ?? null,
        load_ms: evidence.load_ms ?? 0,
        issue_count: signals.issues.length,
        warning_count: signals.warnings.length,
        evidence_json: JSON.stringify(evidence),
        report_json: report ? JSON.stringify(report) : null,
        validation_json: validation ? JSON.stringify(validation) : null,
        diff_summary: diff.summary,
        error: evidence.fetch_error || llmError || null,
        created_at: nowUnix(),
      });

      const records = [];
      for (const proposal of proposals) {
        const approvalId = nextId(state, 'approvalId');
        state.approvals.push({
          id: approvalId,
          audit_id: auditId,
          site_id: siteId,
          chat_id: chatId,
          finding_code: proposal.findingCode,
          summary: proposal.summary,
          fix_snippet: proposal.fixSnippet || null,
          verify_step: proposal.verifyStep || null,
          pr_url: null,
          status: 'pending',
          decided_at: null,
          created_at: nowUnix(),
        });
        records.push({
          id: approvalId,
          findingCode: proposal.findingCode,
          summary: proposal.summary,
        });
      }
      return records;
    });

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

async function handleMessage(message, scheduleBg) {
  const secrets = getSecrets();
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
    await reply({ text: `Ingesting ${message.document.file_name}...` });
    scheduleBg(
      (async () => {
        try {
          const fileInfo = await tgApi('getFile', { file_id: message.document.file_id });
          const fileRes = await fetch(
            `https://api.telegram.org/file/bot${secrets.TELEGRAM_BOT_TOKEN}/${fileInfo.file_path}`
          );
          if (!fileRes.ok) throw new Error(`HTTP ${fileRes.status} downloading CSV`);
          const csvText = await fileRes.text();
          await processGscCsv(csvText, message.document.file_name, chatId, reply);
        } catch (err) {
          await reply({ text: `GSC CSV error: ${err.message}` });
        }
      })()
    );
    return;
  }

  const text = (message?.text || '').trim();
  if (!text) return;

  const parts = text.split(/\s+/);
  let cmd = parts[0].startsWith('/') ? parts[0].split('@')[0].toLowerCase() : null;
  let arg1 = parts[1] || null;
  const arg2 = parts[2] || null;

  if (!cmd) {
    const state = await loadState();
    const pendingAction = state.chat_state?.[String(chatId)]?.pending_action || null;
    if (pendingAction && URL_LIKE_RE.test(parts[0])) {
      cmd = `/${pendingAction}`;
      arg1 = parts[0];
      await mutateState((s) => {
        s.chat_state[String(chatId)] = { pending_action: null, updated_at: nowUnix() };
      });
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
    const state = await loadState();
    if (state.chat_state?.[String(chatId)]?.pending_action) {
      await mutateState((s) => {
        s.chat_state[String(chatId)] = { pending_action: null, updated_at: nowUnix() };
      });
    }
  }

  if (cmd === '/start' || cmd === '/help') {
    await reply({ text: HELP_TEXT, parse_mode: 'HTML' });
    return;
  }

  if (cmd === '/add') {
    if (!arg1) {
      await mutateState((s) => {
        s.chat_state[String(chatId)] = { pending_action: 'add', updated_at: nowUnix() };
      });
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

    const defaultMode = isLlmConfigured(secrets) ? 'llm' : 'evidence';
    const outcome = await mutateState((state) => {
      const existing = state.sites.find((s) => s.chat_id === chatId && s.url === url && s.active === 1);
      if (existing) return { duplicate: existing.id };
      const id = nextId(state, 'siteId');
      state.sites.push({
        id,
        chat_id: chatId,
        thread_id: threadId,
        url,
        repo_slug: null,
        active: 1,
        mode: defaultMode,
        created_at: nowUnix(),
      });
      return { siteId: id };
    });

    if (outcome.duplicate) {
      await reply({
        text: `Already tracking ${url} as Site #${outcome.duplicate}. Use /audit ${url} for an immediate run.`,
      });
      return;
    }

    await reply({
      text: `Tracking Site #${outcome.siteId} (${url}) in <b>${defaultMode}</b> mode. Running baseline audit now...`,
      parse_mode: 'HTML',
    });
    scheduleBg(runAuditJob({ siteId: outcome.siteId, chatId, threadId, url, mode: defaultMode }));
    return;
  }

  if (cmd === '/audit') {
    if (!arg1) {
      await mutateState((s) => {
        s.chat_state[String(chatId)] = { pending_action: 'audit', updated_at: nowUnix() };
      });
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

    const state = await loadState();
    const tracked = state.sites.find((s) => s.chat_id === chatId && s.url === url && s.active === 1);
    const mode = tracked?.mode || (isLlmConfigured(secrets) ? 'llm' : 'evidence');

    await reply({ text: `Auditing ${url} (${mode} mode)...` });
    scheduleBg(runAuditJob({ siteId: tracked?.id ?? null, chatId, threadId, url, mode }));
    return;
  }

  if (cmd === '/repo') {
    const siteId = Number(arg1);
    if (!Number.isInteger(siteId) || siteId <= 0 || !arg2) {
      await reply({ text: 'Usage: /repo <site_id> <owner/repo or GitHub URL>' });
      return;
    }
    const state = await loadState();
    const site = state.sites.find((s) => s.id === siteId && s.chat_id === chatId && s.active === 1);
    if (!site) {
      await reply({ text: `Site #${siteId} not found. Run /list to check your site IDs.` });
      return;
    }
    try {
      const slug = parseRepoSlug(arg2);
      const repo = await verifyPublicRepo(slug, fetch, secrets.GITHUB_TOKEN);
      await mutateState((s) => {
        const target = s.sites.find((x) => x.id === siteId && x.chat_id === chatId);
        if (target) target.repo_slug = repo.fullName;
      });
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
    let csvUrl;
    try {
      csvUrl = normalizeUrl(arg1);
    } catch (err) {
      await reply({ text: `GSC CSV error: ${err.message}` });
      return;
    }
    await reply({ text: `Fetching GSC CSV from ${csvUrl}...` });
    scheduleBg(
      (async () => {
        try {
          const res = await fetch(csvUrl);
          if (!res.ok) throw new Error(`HTTP ${res.status} fetching CSV`);
          const csvText = await res.text();
          await processGscCsv(csvText, csvUrl.split('/').pop() || 'gsc.csv', chatId, reply);
        } catch (err) {
          await reply({ text: `GSC CSV error: ${err.message}` });
        }
      })()
    );
    return;
  }

  if (cmd === '/status') {
    const state = await loadState();
    const activeSites = state.sites
      .filter((s) => s.chat_id === chatId && s.active === 1)
      .sort((a, b) => a.id - b.id);
    const pendingCount = state.approvals.filter(
      (a) => a.chat_id === chatId && a.status === 'pending'
    ).length;

    const lines = [
      '<b>Your Weekly SEO Auditor Status</b>',
      `• Runtime: <b>Vercel Cloud (${escapeHtml(getStorageMode())})</b>`,
      `• Tracked sites: <b>${activeSites.length}</b>`,
      `• Pending approvals: <b>${pendingCount}</b>`,
      `• LLM mode available: <b>${isLlmConfigured(secrets) ? `Yes (${escapeHtml(secrets.OPENAI_MODEL)})` : 'No (evidence-only)'}</b>`,
      `• GitHub PRs enabled: <b>${secrets.GITHUB_TOKEN ? 'Yes' : 'No (set GITHUB_TOKEN)'}</b>`,
      '• Weekly sweep: <b>Mondays 03:00 UTC (09:00 UTC+6) via Vercel Schedules</b>',
    ];

    if (activeSites.length > 0) {
      lines.push('', '<b>Latest per site</b>');
      for (const s of activeSites.slice(0, 10)) {
        const last = [...state.audits].reverse().find((a) => a.site_id === s.id);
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
    const state = await loadState();
    const rows = state.sites
      .filter((s) => s.chat_id === chatId && s.active === 1)
      .sort((a, b) => a.id - b.id);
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
    await mutateState((state) => {
      const s = state.sites.find((x) => x.id === siteId && x.chat_id === chatId);
      if (s) s.active = 0;
    });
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
    if (nextMode === 'llm' && !isLlmConfigured(secrets)) {
      await reply({
        text: 'LLM mode requires OPENAI_API_BASE, OPENAI_API_KEY, and OPENAI_MODEL environment variables.',
      });
      return;
    }
    await mutateState((state) => {
      const s = state.sites.find((x) => x.id === siteId && x.chat_id === chatId);
      if (s) s.mode = nextMode;
    });
    await reply({ text: `Updated Site #${siteId} to ${nextMode} mode.` });
    return;
  }

  if (cmd === '/history') {
    const siteId = Number(arg1);
    if (!Number.isInteger(siteId) || siteId <= 0) {
      await reply({ text: 'Usage: /history <site_id>' });
      return;
    }
    const state = await loadState();
    const rows = state.audits
      .filter((a) => a.site_id === siteId && a.chat_id === chatId)
      .sort((a, b) => b.id - a.id)
      .slice(0, 5);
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
    const state = await loadState();
    const rows = state.approvals
      .filter((a) => a.chat_id === chatId && a.status === 'pending')
      .sort((a, b) => b.id - a.id)
      .slice(0, 10);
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
    const state = await loadState();
    const rows = state.sites
      .filter((s) => s.chat_id === chatId && s.active === 1)
      .sort((a, b) => a.id - b.id);
    if (!rows.length) {
      await reply({ text: 'No active sites to sweep. Use /add <url> first.' });
      return;
    }
    await reply({
      text: `Running ${rows.length} audit(s) sequentially. Reports will arrive shortly.`,
    });
    scheduleBg(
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
      })()
    );
    return;
  }

  await reply({
    text: 'Paste any URL to audit it, upload a GSC .csv file, or send /help to see available commands.',
  });
}

async function handleCallbackQuery(callbackQuery, scheduleBg) {
  const secrets = getSecrets();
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
    const result = await mutateState((state) => {
      const record = state.approvals.find((a) => a.id === id && a.chat_id === chatId);
      if (!record) return null;
      record.status = nextStatus;
      record.decided_at = nowUnix();
      const site = record.site_id ? state.sites.find((s) => s.id === record.site_id) : null;
      return { record: { ...record }, linkedRepo: site?.repo_slug || null };
    });

    if (!result) {
      await tgApi('answerCallbackQuery', {
        callback_query_id: callbackQuery.id,
        text: 'Approval item not found.',
      });
      return;
    }

    const { record, linkedRepo } = result;
    await tgApi('answerCallbackQuery', {
      callback_query_id: callbackQuery.id,
      text: `${record.finding_code} marked ${nextStatus}.`,
    });

    if (nextStatus === 'approved') {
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
    const state = await loadState();
    const record = state.approvals.find((a) => a.id === id && a.chat_id === chatId);
    if (!record || !record.site_id) {
      await tgApi('answerCallbackQuery', {
        callback_query_id: callbackQuery.id,
        text: 'Approval or linked site not found.',
      });
      return;
    }
    const site = state.sites.find((s) => s.id === record.site_id && s.chat_id === chatId);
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

    scheduleBg(
      (async () => {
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
            secrets.GITHUB_TOKEN,
            fetch
          );
          await mutateState((s) => {
            const target = s.approvals.find((a) => a.id === record.id);
            if (target) target.pr_url = pr.prUrl;
          });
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
      })()
    );
    return;
  }

  if (action === 'reaudit' && Number.isInteger(id)) {
    const state = await loadState();
    const site = state.sites.find((s) => s.id === id && s.chat_id === chatId);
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
    scheduleBg(
      runAuditJob({
        siteId: site.id,
        chatId,
        threadId: threadId ?? site.thread_id ?? null,
        url: site.url,
        mode: site.mode,
      })
    );
  }
}

export async function handleUpdate(update, { waitUntil } = {}) {
  const bgTasks = [];
  const scheduleBg = (promise) => {
    const safePromise = Promise.resolve(promise).catch((err) => {
      console.error('Background task error:', err);
    });
    if (typeof waitUntil === 'function') {
      waitUntil(safePromise);
    } else {
      bgTasks.push(safePromise);
    }
  };

  if (update?.message) {
    await handleMessage(update.message, scheduleBg);
  } else if (update?.callback_query) {
    await handleCallbackQuery(update.callback_query, scheduleBg);
  }

  if (bgTasks.length > 0) {
    await Promise.all(bgTasks);
  }
}

export async function runWeeklySweep(executionId = null) {
  const state = await loadState();
  if (executionId && state.meta?.last_sweep_execution_id === executionId) {
    return { skipped: true, reason: 'duplicate_execution_id', executionId };
  }

  const activeSites = state.sites.filter((s) => s.active === 1).sort((a, b) => a.id - b.id);
  if (executionId) {
    await mutateState((s) => {
      s.meta.last_sweep_execution_id = executionId;
      s.meta.last_sweep_at = new Date().toISOString();
    });
  }

  let completed = 0;
  for (const s of activeSites) {
    await runAuditJob({
      siteId: s.id,
      chatId: s.chat_id,
      threadId: s.thread_id ?? null,
      url: s.url,
      mode: s.mode,
    });
    completed += 1;
  }

  return { skipped: false, executionId, totalSites: activeSites.length, completed };
}

export async function getHealthSummary() {
  const secrets = getSecrets();
  const state = await loadState();
  return {
    ok: true,
    service: 'rocket-seo',
    runtime: 'vercel-fluid-compute',
    storage: getStorageMode(),
    telegramConfigured: Boolean(secrets.TELEGRAM_BOT_TOKEN),
    webhookSecretConfigured: Boolean(process.env.TELEGRAM_WEBHOOK_SECRET),
    llmConfigured: isLlmConfigured(secrets),
    llmModel: isLlmConfigured(secrets) ? secrets.OPENAI_MODEL : null,
    githubConfigured: Boolean(secrets.GITHUB_TOKEN),
    counts: {
      activeSites: state.sites.filter((s) => s.active === 1).length,
      totalAudits: state.audits.length,
      pendingApprovals: state.approvals.filter((a) => a.status === 'pending').length,
    },
    lastWeeklySweepAt: state.meta?.last_sweep_at || null,
    timestamp: new Date().toISOString(),
  };
}
