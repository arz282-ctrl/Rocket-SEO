// Telegram message & inline keyboard formatters (respects 4096-char limit).

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function formatAuditMessage({
  url,
  siteId,
  mode,
  evidence,
  signals,
  diff,
  report,
  validation,
  proposals,
  llmError,
}) {
  const lines = [];
  const statusBadge =
    evidence.status_code && evidence.status_code < 400
      ? `HTTP ${evidence.status_code}`
      : `HTTP ${evidence.status_code ?? 'ERR'}`;

  lines.push(`<b>Weekly SEO Audit</b> · <code>${escapeHtml(url)}</code>`);
  lines.push(
    `Score: <b>${signals.score ?? 0}/100 (${escapeHtml(signals.grade || '—')})</b> · ${statusBadge} · ${
      evidence.load_ms ?? 0
    }ms · Mode: <b>${escapeHtml(mode)}</b>${siteId ? ` · Site #${siteId}` : ''}`
  );
  lines.push('');

  // Observed Evidence
  lines.push('<b>Observed Evidence</b>');
  lines.push(`• Title: ${evidence.title ? escapeHtml(evidence.title.slice(0, 80)) : '<i>missing</i>'}`);
  lines.push(
    `• Meta desc: ${
      evidence.meta_description ? `${evidence.meta_description.length} chars` : '<i>missing</i>'
    }`
  );
  lines.push(
    `• Canonical: ${evidence.canonical ? escapeHtml(evidence.canonical.slice(0, 80)) : '<i>missing</i>'}`
  );
  lines.push(
    `• H1s: ${evidence.h1_count ?? 0} · Images missing alt: ${evidence.images_missing_alt ?? 0}/${
      evidence.image_count ?? 0
    }`
  );
  lines.push(
    `• JSON-LD: ${evidence.json_ld_count ?? 0} block(s)${
      evidence.json_ld_types?.length ? ` (${escapeHtml(evidence.json_ld_types.join(', '))})` : ''
    }${evidence.json_ld_errors?.length ? ` · <b>${evidence.json_ld_errors.length} error(s)</b>` : ''}`
  );

  // Week-over-Week Diff
  if (diff) {
    lines.push('');
    lines.push('<b>Week-over-Week</b>');
    if (diff.isBaseline) {
      lines.push(`• ${escapeHtml(diff.summary)}`);
    } else if (!diff.regressions.length && !diff.improvements.length && !diff.changes.length) {
      lines.push('• No regressions or metadata changes since last audit.');
    } else {
      for (const r of diff.regressions.slice(0, 4)) lines.push(`• Regression: ${escapeHtml(r)}`);
      for (const imp of diff.improvements.slice(0, 3)) lines.push(`• Resolved: ${escapeHtml(imp)}`);
      for (const c of diff.changes.slice(0, 3)) lines.push(`• Changed: ${escapeHtml(c)}`);
    }
  }

  // Deterministic Issues & Warnings
  if (signals.issues.length || signals.warnings.length) {
    lines.push('');
    lines.push(
      `<b>Findings</b> (${signals.issues.length} issue(s), ${signals.warnings.length} suggestion(s))`
    );
    for (const item of signals.issues.slice(0, 4)) {
      lines.push(`• [<code>${escapeHtml(item.code)}</code>] ${escapeHtml(item.summary)}`);
    }
    for (const item of signals.warnings.slice(0, 4)) {
      lines.push(`• [<code>${escapeHtml(item.code)}</code>] ${escapeHtml(item.summary)}`);
    }
  }

  // LLM Summary & Validation Gate
  if (llmError) {
    lines.push('');
    lines.push(`<b>LLM Note:</b> ${escapeHtml(llmError)} (fell back to deterministic evidence)`);
  } else if (report) {
    const execSummary =
      typeof report.executive_summary === 'string'
        ? report.executive_summary
        : report.executive_summary?.overall_assessment || '';
    if (execSummary) {
      lines.push('');
      lines.push(`<b>LLM Summary:</b> ${escapeHtml(String(execSummary).slice(0, 350))}`);
    }
    if (validation) {
      const gate = validation.valid ? 'PASS' : `FAILED (${validation.errors.length} error(s))`;
      lines.push(`<b>Contract Gate:</b> ${escapeHtml(gate)}`);
      if (!validation.valid) {
        for (const err of validation.errors.slice(0, 2)) {
          lines.push(`• ${escapeHtml(err)}`);
        }
      }
    }
  }

  // Human-in-the-loop action proposals
  if (proposals.length > 0) {
    lines.push('');
    lines.push('<b>Recommended Actions (Tap Approve for Patch &amp; Verification)</b>');
    for (const p of proposals) {
      lines.push(`• <code>${escapeHtml(p.findingCode)}</code>: ${escapeHtml(p.summary)}`);
    }
  } else {
    lines.push('');
    lines.push('<b>Recommended Actions:</b> None right now — all checked technical signals look healthy.');
  }

  lines.push('');
  lines.push(
    '<i>Not verified: CrUX/RUM field Core Web Vitals and Search Console data require authorized integrations.</i>'
  );

  const text = lines.join('\n');
  return text.length > 3950 ? `${text.slice(0, 3940)}\n...(truncated)` : text;
}

export function formatApprovedActionPack({ findingCode, summary, fixSnippet, verifyStep }) {
  const lines = [
    `<b>Action Approved · <code>${escapeHtml(findingCode)}</code></b>`,
    escapeHtml(summary),
  ];
  if (fixSnippet) {
    lines.push('', '<b>Ready-to-Apply Patch</b>', `<pre>${escapeHtml(fixSnippet)}</pre>`);
  }
  if (verifyStep) {
    lines.push('', `<b>Post-Fix Verification:</b> ${escapeHtml(verifyStep)}`);
  }
  lines.push(
    '',
    '<i>Apply the patch to your site/repo, then tap Verify Fix Now to confirm the improvement.</i>'
  );
  return lines.join('\n');
}

export function formatGscSummaryMessage(gsc) {
  const lines = [
    `<b>Google Search Console Ingestion</b> · <code>${escapeHtml(gsc.fileName)}</code>`,
    `Rows: <b>${gsc.rowCount}</b> · Clicks: <b>${gsc.summary.clicks}</b> · Impressions: <b>${gsc.summary.impressions}</b> · Avg CTR: <b>${(
      gsc.summary.overallCtr * 100
    ).toFixed(2)}%</b>`,
  ];

  if (gsc.lowCtrWins.length > 0) {
    lines.push('', '<b>High-Impression, Low-CTR Quick Wins</b>');
    for (const r of gsc.lowCtrWins.slice(0, 4)) {
      const label = r.query || r.page || '(row)';
      lines.push(
        `• <code>${escapeHtml(label.slice(0, 60))}</code> — ${Math.round(r.impressions)} impr., ${(
          (r.ctr || 0) * 100
        ).toFixed(2)}% CTR, pos ${r.position?.toFixed(1) ?? '—'}`
      );
    }
  }

  if (gsc.strikingDistance.length > 0) {
    lines.push('', '<b>Striking-Distance Rankings (Pos 4–20)</b>');
    for (const r of gsc.strikingDistance.slice(0, 4)) {
      const label = r.query || r.page || '(row)';
      lines.push(
        `• <code>${escapeHtml(label.slice(0, 60))}</code> — pos ${r.position?.toFixed(1) ?? '—'}, ${Math.round(
          r.impressions
        )} impr., ${Math.round(r.clicks || 0)} clicks`
      );
    }
  }

  if (gsc.proposals.length > 0) {
    lines.push('', '<b>Recommended Actions (Tap Approve for Patch)</b>');
    for (const p of gsc.proposals) {
      lines.push(`• <code>${escapeHtml(p.findingCode)}</code>: ${escapeHtml(p.summary)}`);
    }
  }

  lines.push(
    '',
    '<i>Note: Search Console performance metrics are kept separate from Core Web Vitals field evidence.</i>'
  );
  return lines.join('\n');
}

export function buildAuditKeyboard({ siteId, approvalRecords }) {
  const rows = [];
  for (const rec of approvalRecords) {
    rows.push([
      { text: `Approve ${rec.findingCode}`, callback_data: `approve:${rec.id}` },
      { text: `Dismiss ${rec.findingCode}`, callback_data: `reject:${rec.id}` },
    ]);
  }
  if (siteId) {
    rows.push([{ text: 'Re-run Audit Now', callback_data: `reaudit:${siteId}` }]);
  }
  return rows.length ? { inline_keyboard: rows } : undefined;
}
