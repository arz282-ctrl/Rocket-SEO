import { table, integer, text, sql } from 'sdk/db';

// Monitored websites per Telegram chat.
// Note: Telegram Serverless SQLite does not use foreign keys.
export const sites = table('sites', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: integer('chat_id').notNull(),
  threadId: integer('thread_id'),
  url: text('url').notNull(),
  repoSlug: text('repo_slug'), // Optional GitHub owner/repo linked to this site
  active: integer('active').notNull().default(1),
  mode: text('mode').notNull().default('evidence'), // 'evidence' | 'llm'
  createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
});

// Stored weekly and on-demand audit snapshots for week-over-week comparison.
export const audits = table('audits', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  siteId: integer('site_id'),
  chatId: integer('chat_id').notNull(),
  url: text('url').notNull(),
  statusCode: integer('status_code'),
  loadMs: integer('load_ms').notNull().default(0),
  issueCount: integer('issue_count').notNull().default(0),
  warningCount: integer('warning_count').notNull().default(0),
  evidenceJson: text('evidence_json').notNull(),
  reportJson: text('report_json'),
  validationJson: text('validation_json'),
  diffSummary: text('diff_summary'),
  error: text('error'),
  createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
});

// Human-in-the-loop remediation approval queue with concrete action patches.
export const approvals = table('approvals', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  auditId: integer('audit_id').notNull(),
  siteId: integer('site_id'),
  chatId: integer('chat_id').notNull(),
  findingCode: text('finding_code').notNull(),
  summary: text('summary').notNull(),
  fixSnippet: text('fix_snippet'),
  verifyStep: text('verify_step'),
  prUrl: text('pr_url'),
  status: text('status').notNull().default('pending'), // 'pending' | 'approved' | 'rejected'
  decidedAt: integer('decided_at', { mode: 'timestamp' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
});

// Lightweight per-chat conversation state (e.g., waiting for URL after /add or /audit).
export const chatState = table('chat_state', {
  chatId: integer('chat_id').primaryKey(),
  pendingAction: text('pending_action'), // 'add' | 'audit' | null
  updatedAt: integer('updated_at', { mode: 'timestamp' }).default(sql`(unixepoch())`),
});
