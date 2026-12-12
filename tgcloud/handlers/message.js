import { api, db, fetch, tasks } from 'sdk';
import { eq, and, desc, sql } from 'sdk/db';
import { sites, audits, approvals, chatState } from '../schema.js';
import { normalizeUrl } from '../lib/evidence.js';
import { isLlmConfigured } from '../lib/prompt.js';
import { SECRETS } from '../lib/secrets.js';
import { escapeHtml, formatGscSummaryMessage, buildAuditKeyboard } from '../lib/format.js';
import { parseRepoSlug, verifyPublicRepo } from '../lib/github.js';
import { ingestGscCsvText } from '../lib/gsc.js';

const HELP_TEXT = [
  '<b>Weekly SEO Auditor (Telegram Serverless)</b>',
  'Evidence-led technical SEO auditing with week-over-week diffs and human-in-the-loop approval.',
  '',
  '<b>Commands</b>',
  '/add &lt;url&gt; — Track a URL for automatic weekly audits + run baseline',
  '/audit &lt;url&gt; — Run a one-off instant audit (or just paste any URL)',
  '/repo &lt;site_id&gt; &lt;owner/repo&gt; — Link a public GitHub repo for human-approved Draft PRs',
  '/gsc &lt;csv_url&gt; — Ingest a Google Search Console CSV (or upload a .csv file)',
  '/status — Check your tracked sites, latest results &amp; pending approvals',
  '/list — List your tracked URLs',
  '/history &lt;site_id&gt; — View recent audit snapshots &amp; diffs',
  '/approvals — View pending human-approval remediation proposals',
  '/mode &lt;site_id&gt; &lt;evidence|llm&gt; — Switch audit mode for a site',
  '/sweep — Run an immediate audit sweep for all your tracked sites',
  '/remove &lt;site_id&gt; — Stop tracking a site',
].join('\n');

const URL_LIKE_RE = /^(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}(\/[^\s]*)?$/i;

async function setPending(chatId, action) {
  await db
    .insert(chatState)
    .values({ chatId, pendingAction: action, updatedAt: sql`(unixepoch())` })
    .onConflictDoUpdate({
      target: chatState.chatId,
      set: { pendingAction: action, updatedAt: sql`(unixepoch())` },
    })
    .run();
}

export default async function (message) {
  const chatId = message?.chat?.id;
  const threadId = message?.message_thread_id ?? null;
  const text = (message?.text || '').trim();
  if (!chatId || !text) return;

  const reply = (payload) =>
    api.sendMessage({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...payload,
    });

  const parts = text.split(/\s+/);
  let cmd = parts[0].startsWith('/') ? parts[0].split('@')[0].toLowerCase() : null;
  let arg1 = parts[1] || null;
  const arg2 = parts[2] || null;

  // Handle multi-step follow-up or bare URL pasted directly in chat
  if (!cmd) {
    const state = await db.select().from(chatState).where(eq(chatState.chatId, chatId)).get();
    if (state?.pendingAction && URL_LIKE_RE.test(parts[0])) {
      cmd = `/${state.pendingAction}`;
      arg1 = parts[0];
      await setPending(chatId, null);
    } else if (URL_LIKE_RE.test(parts[0])) {
      cmd = '/audit';
      arg1 = parts[0];
    } else {
      await reply({ text: 'Paste any URL to audit it, or send /help to see all commands.' });
      return;
    }
  } else {
    await setPending(chatId, null);
  }

  if (cmd === '/start' || cmd === '/help') {
    await reply({ text: HELP_TEXT, parse_mode: 'HTML' });
    return;
  }

  if (cmd === '/add') {
    if (!arg1) {
      await setPending(chatId, 'add');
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

    const existing = await db
      .select()
      .from(sites)
      .where(and(eq(sites.chatId, chatId), eq(sites.url, url), eq(sites.active, 1)))
      .get();

    if (existing) {
      await reply({
        text: `Already tracking ${url} as Site #${existing.id}. Use /audit ${url} for an immediate run.`,
      });
      return;
    }

    const defaultMode = isLlmConfigured(SECRETS) ? 'llm' : 'evidence';
    const [row] = await db
      .insert(sites)
      .values({ chatId, threadId, url, active: 1, mode: defaultMode })
      .returning()
      .run();

    await tasks.enqueue('runAudit', {
      siteId: row.id,
      chatId,
      threadId,
      url: row.url,
      mode: row.mode,
    });

    await reply({
      text: `Tracking Site #${row.id} (${url}) in <b>${defaultMode}</b> mode. Running baseline audit now...`,
      parse_mode: 'HTML',
    });
    return;
  }

  if (cmd === '/audit') {
    if (!arg1) {
      await setPending(chatId, 'audit');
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

    const tracked = await db
      .select()
      .from(sites)
      .where(and(eq(sites.chatId, chatId), eq(sites.url, url), eq(sites.active, 1)))
      .get();

    const mode = tracked?.mode || (isLlmConfigured(SECRETS) ? 'llm' : 'evidence');
    await tasks.enqueue('runAudit', {
      siteId: tracked?.id ?? null,
      chatId,
      threadId,
      url,
      mode,
    });

    await reply({ text: `Queued ${mode} audit for ${url}...` });
    return;
  }

  if (cmd === '/repo') {
    const siteId = Number(arg1);
    if (!Number.isInteger(siteId) || siteId <= 0 || !arg2) {
      await reply({ text: 'Usage: /repo <site_id> <owner/repo or GitHub URL>' });
      return;
    }
    const site = await db
      .select()
      .from(sites)
      .where(and(eq(sites.id, siteId), eq(sites.chatId, chatId), eq(sites.active, 1)))
      .get();
    if (!site) {
      await reply({ text: `Site #${siteId} not found. Run /list to check your site IDs.` });
      return;
    }
    try {
      const slug = parseRepoSlug(arg2);
      const repo = await verifyPublicRepo(slug, fetch, SECRETS.GITHUB_TOKEN);
      await db.update(sites).set({ repoSlug: repo.fullName }).where(eq(sites.id, siteId)).run();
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
      await reply({ text: 'Upload a Google Search Console .csv file directly, or pass a raw CSV URL: /gsc https://.../gsc.csv' });
      return;
    }
    try {
      const csvUrl = normalizeUrl(arg1);
      const res = await fetch(csvUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status} fetching CSV`);
      const csvText = await res.text();
      const gsc = ingestGscCsvText(csvText, { fileName: csvUrl.split('/').pop() || 'gsc.csv' });

      const approvalRecords = [];
      for (const p of gsc.proposals) {
        const [rec] = await db
          .insert(approvals)
          .values({
            auditId: 0,
            siteId: null,
            chatId,
            findingCode: p.findingCode,
            summary: p.summary,
            fixSnippet: p.fixSnippet || null,
            verifyStep: p.verifyStep || null,
            status: 'pending',
          })
          .returning()
          .run();
        approvalRecords.push(rec);
      }
      const replyMarkup = buildAuditKeyboard({ siteId: null, approvalRecords });
      await reply({
        text: formatGscSummaryMessage(gsc),
        parse_mode: 'HTML',
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
    } catch (err) {
      await reply({ text: `GSC CSV error: ${err.message}` });
    }
    return;
  }

  if (cmd === '/status') {
    const activeSites = await db
      .select()
      .from(sites)
      .where(and(eq(sites.chatId, chatId), eq(sites.active, 1)))
      .all();

    const pendingApprovals = await db
      .select()
      .from(approvals)
      .where(and(eq(approvals.chatId, chatId), eq(approvals.status, 'pending')))
      .all();

    const lines = [
      '<b>Your Weekly SEO Auditor Status</b>',
      `• Tracked sites: <b>${activeSites.length}</b>`,
      `• Pending approvals: <b>${pendingApprovals.length}</b>`,
      `• LLM mode available: <b>${isLlmConfigured(SECRETS) ? 'Yes' : 'No (evidence-only)'}</b>`,
      '• Weekly sweep: <b>Mondays 03:00 UTC (09:00 UTC+6)</b>',
    ];

    if (activeSites.length > 0) {
      lines.push('', '<b>Latest per site</b>');
      for (const s of activeSites.slice(0, 10)) {
        const last = await db
          .select()
          .from(audits)
          .where(eq(audits.siteId, s.id))
          .orderBy(desc(audits.id))
          .limit(1)
          .get();
        const statusStr = last
          ? `HTTP ${last.statusCode ?? 'ERR'} · ${last.issueCount} issue(s), ${last.warningCount} warning(s)`
          : 'no audit yet';
        lines.push(`• <b>#${s.id}</b> ${escapeHtml(s.url)} — ${escapeHtml(statusStr)}`);
      }
    } else {
      lines.push('', 'Paste any URL or send /add https://example.com to start tracking.');
    }

    await reply({ text: lines.join('\n'), parse_mode: 'HTML' });
    return;
  }

  if (cmd === '/list') {
    const rows = await db
      .select()
      .from(sites)
      .where(and(eq(sites.chatId, chatId), eq(sites.active, 1)))
      .all();

    if (!rows.length) {
      await reply({ text: 'No sites tracked yet. Add one with /add https://example.com' });
      return;
    }

    const lines = ['<b>Tracked Sites</b>'];
    for (const r of rows) {
      lines.push(`• <b>#${r.id}</b> [${escapeHtml(r.mode)}] ${escapeHtml(r.url)}`);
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
    await db
      .update(sites)
      .set({ active: 0 })
      .where(and(eq(sites.id, siteId), eq(sites.chatId, chatId)))
      .run();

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
        text: 'LLM mode requires OPENAI_API_BASE, OPENAI_API_KEY, and OPENAI_MODEL in tgcloud/lib/secrets.js.',
      });
      return;
    }
    await db
      .update(sites)
      .set({ mode: nextMode })
      .where(and(eq(sites.id, siteId), eq(sites.chatId, chatId)))
      .run();
    await reply({ text: `Updated Site #${siteId} to ${nextMode} mode.` });
    return;
  }

  if (cmd === '/history') {
    const siteId = Number(arg1);
    if (!Number.isInteger(siteId) || siteId <= 0) {
      await reply({ text: 'Usage: /history <site_id>' });
      return;
    }
    const rows = await db
      .select()
      .from(audits)
      .where(and(eq(audits.siteId, siteId), eq(audits.chatId, chatId)))
      .orderBy(desc(audits.id))
      .limit(5)
      .all();

    if (!rows.length) {
      await reply({ text: `No audit history yet for Site #${siteId}.` });
      return;
    }

    const lines = [`<b>Recent Audits for Site #${siteId}</b>`];
    for (const row of rows) {
      lines.push(
        `• Run #${row.id} · HTTP ${row.statusCode ?? 'ERR'} · ${row.issueCount} issue(s), ${row.warningCount} warning(s) · ${escapeHtml(row.diffSummary || '—')}`
      );
    }
    await reply({ text: lines.join('\n'), parse_mode: 'HTML' });
    return;
  }

  if (cmd === '/approvals') {
    const pending = await db
      .select()
      .from(approvals)
      .where(and(eq(approvals.chatId, chatId), eq(approvals.status, 'pending')))
      .orderBy(desc(approvals.id))
      .limit(10)
      .all();

    if (!pending.length) {
      await reply({ text: 'No pending remediation approvals.' });
      return;
    }

    const lines = ['<b>Pending Human Approvals</b>'];
    for (const item of pending) {
      lines.push(`• #${item.id} [<code>${escapeHtml(item.findingCode)}</code>] ${escapeHtml(item.summary)}`);
    }
    await reply({ text: lines.join('\n'), parse_mode: 'HTML' });
    return;
  }

  if (cmd === '/sweep') {
    const rows = await db
      .select()
      .from(sites)
      .where(and(eq(sites.chatId, chatId), eq(sites.active, 1)))
      .all();

    if (!rows.length) {
      await reply({ text: 'No active sites to sweep. Use /add <url> first.' });
      return;
    }
    for (const site of rows) {
      await tasks.enqueue('runAudit', {
        siteId: site.id,
        chatId,
        threadId: threadId ?? site.threadId ?? null,
        url: site.url,
        mode: site.mode,
      });
    }
    await reply({ text: `Queued ${rows.length} audit(s). Reports will arrive shortly.` });
    return;
  }

  await reply({ text: 'Paste any URL to audit it, or send /help to see available commands.' });
}
