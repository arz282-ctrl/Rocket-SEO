import { api, db, tasks } from 'sdk';
import { eq, and, sql } from 'sdk/db';
import { approvals, sites } from '../schema.js';
import { escapeHtml } from '../lib/format.js';

export default async function (callbackQuery) {
  const data = String(callbackQuery?.data || '');
  const chatId = callbackQuery?.message?.chat?.id;
  const threadId = callbackQuery?.message?.message_thread_id ?? null;
  if (!chatId || !data) return;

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

    await api.sendMessage({
      chat_id: chatId,
      ...(threadId ? { message_thread_id: threadId } : {}),
      text: `Human decision recorded: <code>${escapeHtml(record.findingCode)}</code> → <b>${nextStatus.toUpperCase()}</b>\n${escapeHtml(record.summary)}\n\n<i>Reminder: Changes are never auto-deployed without your explicit PR/merge step.</i>`,
      parse_mode: 'HTML',
    });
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
