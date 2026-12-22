// Schwärzt Schlüssel, Tokens und Passwörter in Ausgaben, die das Cockpit
// weitergibt (Agenten-Antworten, Host-Lauf-Meldungen, Ereignisstrom).
export function filterSensitiveContent(text: string): string {
  // Remove API keys, tokens, passwords, and debug noise from output
  return text
    .replace(/sk-ant-[A-Za-z0-9_-]{20,}/g, "[REDACTED:CLAUDE_LOGIN]")
    .replace(/sk-[a-zA-Z0-9]{20,}/g, "[REDACTED:API_KEY]")
    .replace(/glpat-[a-zA-Z0-9_.-]{20,}/g, "[REDACTED:TOKEN]")
    .replace(/eyJ[a-zA-Z0-9_-]{20,}\.[a-zA-Z0-9_-]{20,}\.[a-zA-Z0-9_-]{20,}/g, "[REDACTED:JWT]")
    .replace(/password[=:]\s*\S+/gi, "password=[REDACTED]")
    .replace(/passphrase[=:]\s*\S+/gi, "passphrase=[REDACTED]")
    .replace(/timestamp=.*level=.*/g, "")  // Remove debug log lines
    .replace(/^\s*\n/gm, "");              // Remove blank lines from removed logs
}
