// Pure-JS Google Search Console CSV ingestion & quick-win analyzer
// ported from scripts/gsc_ingest.py for Telegram Serverless & standalone Node.js.

const HEADER_ALIASES = {
  query: ['query', 'queries', 'top query', 'top queries', 'search query'],
  page: ['page', 'pages', 'top page', 'top pages', 'landing page', 'landing page url', 'url'],
  clicks: ['clicks', 'click'],
  impressions: ['impressions', 'impression'],
  ctr: ['ctr', 'click through rate', 'clickthrough rate', 'click through percentage'],
  position: ['position', 'average position', 'avg position'],
  country: ['country', 'countries'],
  device: ['device', 'devices'],
  date: ['date', 'day'],
  search_appearance: ['search appearance', 'search appearances', 'appearance'],
};

const REQUIRED_METRICS = ['clicks', 'impressions', 'ctr', 'position'];
const DIMENSIONS = ['query', 'page'];
const OPTIONAL_DIMENSIONS = ['country', 'device', 'date', 'search_appearance'];
const BLANK_VALUES = new Set(['', '-', '—', 'n/a', 'na', 'null', 'none']);

const ALIAS_TO_CANONICAL = new Map();
for (const [canonical, aliases] of Object.entries(HEADER_ALIASES)) {
  for (const alias of aliases) {
    ALIAS_TO_CANONICAL.set(alias, canonical);
  }
}

function headerKey(value) {
  return String(value || '')
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function parseCsvRows(csvText) {
  const text = String(csvText || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      if (row.some((cell) => cell.trim() !== '')) {
        rows.push(row);
      }
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((cell) => cell.trim() !== '')) {
    rows.push(row);
  }
  return rows;
}

export function normalizeGscHeaders(headers) {
  const mapping = {};
  const duplicates = [];

  for (let i = 0; i < headers.length; i++) {
    const raw = headers[i];
    const canonical = ALIAS_TO_CANONICAL.get(headerKey(raw));
    if (!canonical) continue;
    if (canonical in mapping) {
      duplicates.push(canonical);
    } else {
      mapping[canonical] = { raw, index: i };
    }
  }

  if (duplicates.length > 0) {
    const unique = Array.from(new Set(duplicates)).sort();
    throw new Error(`Duplicate canonical columns: ${unique.join(', ')}`);
  }

  const missing = REQUIRED_METRICS.filter((m) => !(m in mapping));
  if (!DIMENSIONS.some((d) => d in mapping)) {
    missing.push('page_or_query');
  }
  return { mapping, missing };
}

export function parseGscNumeric(value, { percentage = false } = {}) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (BLANK_VALUES.has(text.toLowerCase())) return null;

  const hadPercent = text.endsWith('%');
  const cleaned = text.replace(/,/g, '').replace(/\s+/g, '').replace(/%$/, '');
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`Invalid numeric value: ${JSON.stringify(value)}`);
  }
  return percentage && hadPercent ? num / 100 : num;
}

export function ingestGscCsvText(csvText, { fileName = 'gsc.csv', siteUrl = null } = {}) {
  const matrix = parseCsvRows(csvText);
  if (matrix.length < 1) {
    throw new Error('CSV input does not contain a header row.');
  }

  const rawHeaders = matrix[0];
  const { mapping, missing } = normalizeGscHeaders(rawHeaders);
  if (missing.length > 0) {
    throw new Error(`CSV is missing required columns: ${missing.join(', ')}`);
  }

  const rows = [];
  for (let i = 1; i < matrix.length; i++) {
    const cells = matrix[i];
    const rowNumber = i + 1;
    if (cells.length > rawHeaders.length) {
      throw new Error(`Row ${rowNumber} contains more cells than the header row.`);
    }

    const item = {};
    for (const dim of DIMENSIONS) {
      if (mapping[dim]) {
        const val = (cells[mapping[dim].index] ?? '').trim();
        item[dim] = val || null;
      }
    }
    for (const dim of OPTIONAL_DIMENSIONS) {
      if (mapping[dim]) {
        const val = (cells[mapping[dim].index] ?? '').trim();
        if (val && !BLANK_VALUES.has(val.toLowerCase())) {
          item[dim] = val;
        }
      }
    }
    for (const metric of REQUIRED_METRICS) {
      const rawVal = cells[mapping[metric].index];
      try {
        item[metric] = parseGscNumeric(rawVal, { percentage: metric === 'ctr' });
      } catch {
        throw new Error(`Row ${rowNumber} has an invalid ${metric} value: ${JSON.stringify(rawVal)}`);
      }
    }
    rows.push(item);
  }

  const totalClicks = rows.reduce((sum, r) => sum + (r.clicks || 0), 0);
  const totalImpressions = rows.reduce((sum, r) => sum + (r.impressions || 0), 0);
  const overallCtr = totalImpressions > 0 ? totalClicks / totalImpressions : 0;

  // Identify actionable quick-win opportunities
  // 1) High impressions with low CTR (snippet/title optimization)
  const lowCtrWins = rows
    .filter((r) => (r.impressions || 0) >= 50 && (r.ctr ?? 1) < 0.025)
    .sort((a, b) => (b.impressions || 0) - (a.impressions || 0))
    .slice(0, 5);

  // 2) Striking-distance rankings (positions 4–20 with real impressions)
  const strikingDistance = rows
    .filter((r) => (r.impressions || 0) >= 30 && r.position !== null && r.position >= 4 && r.position <= 20)
    .sort((a, b) => (b.impressions || 0) - (a.impressions || 0))
    .slice(0, 5);

  const proposals = [];
  if (lowCtrWins.length > 0) {
    const top = lowCtrWins[0];
    const target = top.query || top.page || 'top landing page';
    proposals.push({
      findingCode: 'GSC-CTR-001',
      summary: `[meta_titles] Low CTR (${((top.ctr || 0) * 100).toFixed(2)}%) on "${target}" despite ${Math.round(top.impressions)} impressions — optimize title & meta description.`,
      fixSnippet: `Target: ${target}\nAction: Rewrite <title> (30-60 chars) and <meta name="description"> (120-155 chars) to match search intent and highlight a clear differentiator.`,
      verifyStep: 'Monitor CTR for this query/page in Search Console over 14-28 days after updating.',
    });
  }
  if (strikingDistance.length > 0) {
    const top = strikingDistance[0];
    const target = top.query || top.page || 'striking-distance page';
    proposals.push({
      findingCode: 'GSC-POS-001',
      summary: `[internal_links] Striking-distance rank #${top.position.toFixed(1)} for "${target}" (${Math.round(top.impressions)} impr.) — strengthen internal links & on-page depth.`,
      fixSnippet: `Target: ${target}\nAction: Add 2-3 descriptive internal links from high-authority pages and expand H2/FAQ coverage for closely related intent.`,
      verifyStep: 'Track average position and clicks in Search Console over 21-28 days.',
    });
  }

  return {
    fileName,
    siteUrl,
    rowCount: rows.length,
    summary: {
      clicks: Math.round(totalClicks * 100) / 100,
      impressions: Math.round(totalImpressions * 100) / 100,
      overallCtr,
    },
    lowCtrWins,
    strikingDistance,
    proposals,
  };
}
