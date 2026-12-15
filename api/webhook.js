// Vercel Function: Telegram Bot Webhook (POST /api/webhook)
// Verifies Telegram's secret token header and dispatches updates using Fluid Compute waitUntil.

import { waitUntil } from '@vercel/functions';
import { handleUpdate } from '../lib/bot.js';

export async function GET() {
  return Response.json({
    ok: true,
    endpoint: 'telegram-webhook',
    method: 'POST',
    message: 'Rocket-SEO Telegram webhook is active.',
  });
}

export async function POST(request) {
  const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET || '';
  if (expectedSecret) {
    const provided = request.headers.get('x-telegram-bot-api-secret-token') || '';
    if (provided !== expectedSecret) {
      return Response.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
    }
  }

  let update;
  try {
    update = await request.json();
  } catch {
    return Response.json({ ok: false, error: 'Invalid JSON payload' }, { status: 400 });
  }

  try {
    await handleUpdate(update, { waitUntil });
    return Response.json({ ok: true });
  } catch (err) {
    console.error('Webhook handler error:', err);
    // Return 200 to prevent Telegram from infinitely retrying a poisoned update
    return Response.json({ ok: false, error: err.message || 'Internal error' }, { status: 200 });
  }
}
