// Copy this file to `tgcloud/lib/secrets.js` (git-ignored) before deploying if you want
// live LLM audits in addition to deterministic evidence-only audits.
//
// Telegram Serverless does not expose `process.env` at runtime, so secrets live in this
// git-ignored module and are uploaded securely when you run `npx tgcloud push`.
export const SECRETS = {
  // OpenAI-compatible Chat Completions endpoint (e.g. OpenAI, OpenRouter, Gemini OpenAI-compat)
  OPENAI_API_BASE: '', // e.g. 'https://api.openai.com/v1' or 'https://openrouter.ai/api/v1'
  OPENAI_API_KEY: '',
  OPENAI_MODEL: '', // Must be an explicit model ID supported by your provider
  MAX_COMPLETION_TOKENS: 3000,
};
