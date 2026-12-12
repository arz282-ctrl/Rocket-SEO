import { api, db, fetch, tasks } from 'sdk';
import { eq, and, sql } from 'sdk/db';
import { approvals, sites } from '../schema.js';
import { escapeHtml, formatApprovedActionPack } from '../lib/format.js';
import { openRemediationPr } from '../lib/github.js';
import { SECRETS } from '../lib/secrets.js';

export default async function (callbackQuery) {
  const data = String(callbackQuery?.data || '');
  const chatId = callbackQuery?.message?.chat?.id;
  const threadId = callbackQuery?.message?.message_thread_id ?? null;
  if (!chatId || !data) return;

  const send = (payload) =>
    api.sendMessage({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...payload,
    });

  const [action, rawId] = data.split(':');
  const id = Number(rawId);

  if ((action === 'approve' || action === 'reject') && Number.isInteger(id)) {
    const nextStatus = action === 'approve' ? 'approved' : 'rejected';

    const record = await db
      .select()
      .from(approvals)
      .where(and(eq(approvals.id, id), eq(approvals.chatId, chatId)))
      .get();

    if (!record) {
      await api.answerCallbackQuery({
        callback_query_id: callbackQuery.id,
        text: 'Approval item not found.',
      });
      return;
    }

    await db
      .update(approvals)
      .set({ status: nextStatus, decidedAt: sql`(unixepoch())` })
      .where(eq(approvals.id, id))
      .run();

    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: `${record.findingCode} marked ${nextStatus}.`,
    });

    if (nextStatus === 'approved') {
      let linkedRepo = null;
      if (record.siteId) {
        const site = await db.select().from(sites).where(eq(sites.id, record.siteId)).get();
        linkedRepo = site?.repoSlug || null;
      }

      const text = formatApprovedActionPack({
        findingCode: record.findingCode,
        summary: record.summary,
        fixSnippet: record.fixSnippet,
        verifyStep: record.verifyStep,
      });

      const buttonRow = [];
      if (linkedRepo) {
        buttonRow.push({ text: `Open Draft PR (${linkedRepo})`, callback_data: `openpr:${record.id}` });
      }
      if (record.siteId) {
        buttonRow.push({ text: 'Verify Fix Now', callback_data: `reaudit:${record.siteId}` });
      }

      await send({
        text,
        parse_mode: 'HTML',
        ...(buttonRow.length ? { reply_markup: { inline_keyboard: [buttonRow] } } : {}),
      });
    } else {
      await send({
        text: `Dismissed <code>${escapeHtml(record.findingCode)}</code>: ${escapeHtml(record.summary)}`,
        parse_mode: 'HTML',
      });
    }
    return;
  }

  if (action === 'openpr' && Number.isInteger(id)) {
    const record = await db
      .select()
      .from(approvals)
      .where(and(eq(approvals.id, id), eq(approvals.chatId, chatId)))
      .get();

    if (!record || !record.siteId) {
      await api.answerCallbackQuery({
        callback_query_id: callbackQuery.id,
        text: 'Approval or linked site not found.',
      });
      return;
    }

    const site = await db
      .select()
      .from(sites)
      .where(and(eq(sites.id, record.siteId), eq(sites.chatId, chatId)))
      .get();

    if (!site?.repoSlug) {
      await api.answerCallbackQuery({
        callback_query_id: callbackQuery.id,
        text: 'No GitHub repo linked. Use /repo <site_id> <owner/repo> first.',
      });
      return;
    }

    if (record.prUrl) {
      await api.answerCallbackQuery({
        callback_query_id: callbackQuery.id,
        text: 'PR already opened for this approval.',
      });
      await send({ text: `Draft PR already open: ${record.prUrl}` });
      return;
    }

    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: `Opening Draft PR on ${site.repoSlug}...`,
    });

    try {
      const pr = await openRemediationPr(
        {
          slug: site.repoSlug,
          siteUrl: site.url,
          findingCode: record.findingCode,
          summary: record.summary,
          fixSnippet: record.fixSnippet,
          verifyStep: record.verifyStep,
          approvalId: record.id,
        },
        SECRETS.GITHUB_TOKEN,
        fetch
      );

      await db.update(approvals).set({ prUrl: pr.prUrl }).where(eq(approvals.id, record.id)).run();

      await send({
        text: [
          `<b>Draft PR Opened</b> on <code>${escapeHtml(site.repoSlug)}</code>`,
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
        text: `Could not open PR on <code>${escapeHtml(site.repoSlug)}</code>:\n${escapeHtml(err.message)}`,
        parse_mode: 'HTML',
      });
    }
    return;
  }

  if (action === 'reaudit' && Number.isInteger(id)) {
    const site = await db
      .select()
      .from(sites)
      .where(and(eq(sites.id, id), eq(sites.chatId, chatId)))
      .get();

    if (!site) {
      await api.answerCallbackQuery({
        callback_query_id: callbackQuery.id,
        text: 'Tracked site not found.',
      });
      return;
    }

    await tasks.enqueue('runAudit', {
      siteId: site.id,
      chatId,
      threadId: threadId ?? site.threadId ?? null,
      url: site.url,
      mode: site.mode,
    });

    await api.answerCallbackQuery({
      callback_query_id: callbackQuery.id,
      text: `Re-audit queued for Site #${site.id}.`,
    });
  }
}
