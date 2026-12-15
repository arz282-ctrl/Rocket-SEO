// Vercel Schedule: Private scheduled function for Weekly SEO Sweep.
// Runs every Monday at 03:00 UTC (09:00 UTC+6) via Vercel Schedules (schedule/v1beta).

import { handleSchedule } from '@vercel/schedules';
import { runWeeklySweep } from '../lib/bot.js';

export const POST = handleSchedule(async (metadata) => {
  console.log(
    `[weekly-seo-sweep] Triggered ${metadata.name} execution=${metadata.executionId} scheduledAt=${metadata.scheduledAt.toISOString()}`
  );
  const result = await runWeeklySweep(metadata.executionId);
  console.log('[weekly-seo-sweep] Completed:', JSON.stringify(result));
});
