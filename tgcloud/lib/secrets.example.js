// Copy this file to `tgcloud/lib/secrets.js` (git-ignored) before deploying if you want
// live LLM audits or automated GitHub Draft PR creation.
//
// Telegram Serverless does not expose `process.env` at runtime, so secrets live in this
// git-ignored module and are uploaded securely when you run `npx tgcloud push`.
export const SECRETS = {
  // Optional: OpenAI-compatible Chat Completions endpoint (OpenAI, OpenRouter, Gemini, etc.)
  OPENAI_API_BASE: '',
  OPENAI_API_KEY: '',
  OPENAI_MODEL: '',
  MAX_COMPLETION_TOKENS: 3000,

  // Optional: Fine-grained GitHub PAT (Contents + Pull requests: Read & Write)
  // Used ONLY when a user explicitly taps "Open GitHub PR" after approving a fix.
  GITHUB_TOKEN: '',
};
