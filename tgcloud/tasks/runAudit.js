import { api, db, fetch } from 'sdk';
import { eq, desc } from 'sdk/db';
import { audits, approvals } from '../schema.js';
import { fetchUrlEvidence } from '../lib/evidence.js';
import { evaluateDeterministicSignals, compareAudits, buildRemediationProposals } from '../lib/diff.js';
import { isLlmConfigured, runLiveAudit } from '../lib/prompt.js';
import { validateReportShape } from '../lib/validator.js';
import { formatAuditMessage, buildAuditKeyboard } from '../lib/format.js';
import { SECRETS } from '../lib/secrets.js';

export default async function ({ siteId = null, chatId, threadId = null, url, mode = 'evidence' }) {
  if (!chatId || !url) return;

  const evidence = await fetchUrlEvidence(url, fetch);
  const signals = evaluateDeterministicSignals(evidence);

  let previousEvidence = null;
  if (siteId) {
    const prevRow = await db
      .select()
      .from(audits)
      .where(eq(audits.siteId, siteId))
      .orderBy(desc(audits.id))
      .limit(1)
      .get();
    if (prevRow?.evidenceJson) {
      try {
        previousEvidence = JSON.parse(prevRow.evidenceJson);
      } catch {
        previousEvidence = null;
      }
    }
  }

  const diff = compareAudits(evidence, previousEvidence);

  let report = null;
  let validation = null;
  let llmError = null;
  const effectiveMode = mode === 'llm' && isLlmConfigured(SECRETS) ? 'llm' : 'evidence';

  if (effectiveMode === 'llm' && !evidence.fetch_error) {
    try {
      const live = await runLiveAudit(url, evidence, SECRETS, fetch);
      report = live.report;
      validation = validateReportShape(report, evidence);
    } catch (err) {
      llmError = err.message || String(err);
    }
  }

  const proposals = buildRemediationProposals(signals, validation?.valid ? report : null);

  const [auditRow] = await db
    .insert(audits)
    .values({
      siteId,
      chatId,
      url: evidence.url || url,
      statusCode: evidence.status_code ?? null,
      loadMs: evidence.load_ms ?? 0,
      issueCount: signals.issues.length,
      warningCount: signals.warnings.length,
      evidenceJson: JSON.stringify(evidence),
      reportJson: report ? JSON.stringify(report) : null,
      validationJson: validation ? JSON.stringify(validation) : null,
      diffSummary: diff.summary,
      error: evidence.fetch_error || llmError || null,
    })
    .returning()
    .run();

  const approvalRecords = [];
  for (const proposal of proposals) {
    const [rec] = await db
      .insert(approvals)
      .values({
        auditId: auditRow.id,
        siteId,
        chatId,
        findingCode: proposal.findingCode,
        summary: proposal.summary,
        fixSnippet: proposal.fixSnippet || null,
        verifyStep: proposal.verifyStep || null,
        status: 'pending',
      })
      .returning()
      .run();
    approvalRecords.push(rec);
  }

  const text = formatAuditMessage({
    url: evidence.url || url,
    siteId,
    mode: effectiveMode,
    evidence,
    signals,
    diff,
    report,
    validation,
    proposals,
    llmError,
  });

  const replyMarkup = buildAuditKeyboard({ siteId, approvalRecords });

  await api.sendMessage({
    chat_id: chatId,
    ...(threadId ? { message_thread_id: threadId } : {}),
    text,
    parse_mode: 'HTML',
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
}
