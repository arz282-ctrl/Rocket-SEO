// Cloud-native state store backed by Vercel Private Blob (@vercel/blob).
// Falls back to a local JSON file when BLOB_READ_WRITE_TOKEN is absent (local dev/tests).

import { put, get } from '@vercel/blob';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const BLOB_PATH = 'rocket-seo/state.json';
const LOCAL_FALLBACK_PATH = resolve(process.env.SEO_BOT_JSON_DB || '/tmp/rocket-seo-state.json');
const MAX_AUDITS_PER_SITE = 30;
const MAX_AD_HOC_AUDITS = 50;
const MAX_APPROVALS = 200;

function createEmptyState() {
  return {
    version: 1,
    counters: { siteId: 0, auditId: 0, approvalId: 0 },
    sites: [],
    audits: [],
    approvals: [],
    chat_state: {},
    meta: {},
  };
}

function useBlob() {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID);
}

async function readStreamToString(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function loadState() {
  if (useBlob()) {
    try {
      const result = await get(BLOB_PATH, { access: 'private', useCache: false });
      if (!result || result.statusCode !== 200 || !result.stream) {
        return createEmptyState();
      }
      const raw = await readStreamToString(result.stream);
      const parsed = JSON.parse(raw);
      return { ...createEmptyState(), ...parsed };
    } catch (err) {
      if (/not found|404|BlobNotFound/i.test(String(err?.message || err))) {
        return createEmptyState();
      }
      throw err;
    }
  }

  try {
    const raw = await readFile(LOCAL_FALLBACK_PATH, 'utf8');
    return { ...createEmptyState(), ...JSON.parse(raw) };
  } catch {
    return createEmptyState();
  }
}

export async function saveState(state) {
  // Trim old audits/approvals so state stays compact and fast
  if (Array.isArray(state.audits) && state.audits.length > 200) {
    const bySite = new Map();
    const adHoc = [];
    for (const a of state.audits) {
      if (a.site_id) {
        if (!bySite.has(a.site_id)) bySite.set(a.site_id, []);
        bySite.get(a.site_id).push(a);
      } else {
        adHoc.push(a);
      }
    }
    const kept = [];
    for (const list of bySite.values()) {
      kept.push(...list.slice(-MAX_AUDITS_PER_SITE));
    }
    kept.push(...adHoc.slice(-MAX_AD_HOC_AUDITS));
    kept.sort((a, b) => a.id - b.id);
    state.audits = kept;
  }

  if (Array.isArray(state.approvals) && state.approvals.length > MAX_APPROVALS) {
    const pending = state.approvals.filter((a) => a.status === 'pending');
    const decided = state.approvals
      .filter((a) => a.status !== 'pending')
      .slice(-Math.max(50, MAX_APPROVALS - pending.length));
    state.approvals = [...pending, ...decided].sort((a, b) => a.id - b.id);
  }

  const body = JSON.stringify(state);
  if (useBlob()) {
    await put(BLOB_PATH, body, {
      access: 'private',
      allowOverwrite: true,
      addRandomSuffix: false,
      contentType: 'application/json',
    });
    return;
  }

  await mkdir(dirname(LOCAL_FALLBACK_PATH), { recursive: true });
  await writeFile(LOCAL_FALLBACK_PATH, body, 'utf8');
}

export async function mutateState(fn) {
  const state = await loadState();
  const result = await fn(state);
  await saveState(state);
  return result;
}

export function getStorageMode() {
  return useBlob() ? 'vercel-blob-private' : 'local-json-fallback';
}

export function nextId(state, key) {
  state.counters[key] = (Number(state.counters[key]) || 0) + 1;
  return state.counters[key];
}

export function nowUnix() {
  return Math.floor(Date.now() / 1000);
}
