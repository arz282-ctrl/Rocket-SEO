import { db, tasks } from 'sdk';
import { and, eq, gt, asc } from 'sdk/db';
import { sites } from '../schema.js';

const BATCH_SIZE = 10;

// Triggered by the weekly cron schedule in tgcloud.jsonc.
// Uses cursor-based self-enqueueing so large site lists never hit isolate limits.
export default async function ({ cursor = 0 } = {}, ctx) {
  const batch = await db
    .select()
    .from(sites)
    .where(and(eq(sites.active, 1), gt(sites.id, cursor)))
    .orderBy(asc(sites.id))
    .limit(BATCH_SIZE)
    .all();

  for (const site of batch) {
    await tasks.enqueue('runAudit', {
      siteId: site.id,
      chatId: site.chatId,
      threadId: site.threadId ?? null,
      url: site.url,
      mode: site.mode,
    });
    cursor = site.id;
  }

  if (batch.length === BATCH_SIZE) {
    await tasks.enqueue(ctx.task.name, { cursor }, { delay: 5 });
  }
}
