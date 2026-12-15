#!/usr/bin/env node
// One-time migration utility: imports existing local SQLite data (./data/seo-auditor.sqlite)
// into the Vercel Private Blob store (rocket-seo/state.json).

import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadState, saveState } from '../lib/store.js';

// Load .env.local if present
const envFile = resolve('.env.local');
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}

const sqlitePath = resolve('./data/seo-auditor.sqlite');
if (!existsSync(sqlitePath)) {
  console.log('No local SQLite DB found at', sqlitePath);
  process.exit(0);
}

const db = new DatabaseSync(sqlitePath, { readOnly: true });
const sites = db.prepare('SELECT * FROM sites ORDER BY id ASC').all();
const audits = db.prepare('SELECT * FROM audits ORDER BY id ASC').all();
const approvals = db.prepare('SELECT * FROM approvals ORDER BY id ASC').all();
const chatStates = db.prepare('SELECT * FROM chat_state').all();
const metaRows = db.prepare('SELECT * FROM meta').all();

const existing = await loadState();
if (existing.sites.length > 0 || existing.audits.length > 0) {
  console.log(
    `Cloud Blob already has ${existing.sites.length} site(s), ${existing.audits.length} audit(s), ${existing.approvals.length} approval(s). Skipping overwrite.`
  );
  process.exit(0);
}

const maxId = (rows) => rows.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0);
const nextState = {
  version: 1,
  counters: {
    siteId: maxId(sites),
    auditId: maxId(audits),
    approvalId: maxId(approvals),
  },
  sites,
  audits,
  approvals,
  chat_state: Object.fromEntries(
    chatStates.map((r) => [String(r.chat_id), { pending_action: r.pending_action, updated_at: r.updated_at }])
  ),
  meta: Object.fromEntries(metaRows.map((r) => [r.key, r.value])),
};

await saveState(nextState);
console.log(
  `Migrated ${sites.length} site(s), ${audits.length} audit(s), ${approvals.length} approval(s) to Vercel Private Blob.`
);
