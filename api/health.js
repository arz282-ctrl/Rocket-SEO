// Vercel Function: Live Health & Cloud Status Endpoint (GET /api/health)

import { getHealthSummary } from '../lib/bot.js';

export async function GET() {
  try {
    const summary = await getHealthSummary();
    return Response.json(summary, {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    return Response.json(
      { ok: false, error: err.message || 'Health check failed' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
