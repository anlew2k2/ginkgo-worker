// Secret redaction (R-20, X-13): provider stderr and error text reach the server (failure details, release reasons)
// and the log. Common credential shapes are replaced by `[REDACTED]`, keeping a recognisable prefix where it is not
// itself secret, so a leaked token never persists in attempts.md or a log file. A heuristic: unknown formats pass.

const REDACTED = "[REDACTED]";

const PATTERNS: readonly (readonly [RegExp, string])[] = [
  // GitHub: classic personal, OAuth, user-to-server, server-to-server and refresh tokens, and fine-grained tokens.
  [/\b(gh[pousr]_)[A-Za-z0-9]{16,}/g, `$1${REDACTED}`],
  [/\b(github_pat_)[A-Za-z0-9_]{16,}/g, `$1${REDACTED}`],
  // Anthropic before the generic `sk-` keys (OpenAI and others).
  [/\b(sk-ant-)[A-Za-z0-9_-]{8,}/g, `$1${REDACTED}`],
  [/\b(sk-)(?!ant-)[A-Za-z0-9_-]{16,}/g, `$1${REDACTED}`],
  // Ginkgo user and worker tokens.
  [/\b(gk_[uw]_)[A-Za-z0-9_-]{6,}/g, `$1${REDACTED}`],
  // Slack bot, user, app and other tokens.
  [/\b(xox[abposr]-)[A-Za-z0-9-]{8,}/g, `$1${REDACTED}`],
  // AWS access key ids.
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED],
  // HTTP authorization headers and the like: a token-like value (20+ characters with a digit), not "Bearer token".
  [/\b(Bearer\s+)(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{20,}/gi, `$1${REDACTED}`],
];

/** `text` with common token patterns replaced by `[REDACTED]`. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}
