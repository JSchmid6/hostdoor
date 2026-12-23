import { vi } from "vitest";

// Passwort-Hashing in den Tests billiger (Karte t_139daeea). auth.ts ruft
// scryptSync mit den Standardwerten (N=16384, 16 MiB); unter Last kostet ein
// Aufruf auf dem Prüfhost ~500 ms, und jedes setup() der API-Flows hasht
// mehrmals (seedAdmin, createUser, authenticateUser, Login) — Fälle mit
// mehreren setup() liefen so allein dafür über das Zeitlimit. Hier nur der
// Arbeitsfaktor kleiner (N=1024); Salz, Schlüssellänge, Vergleich und jede
// Zusicherung bleiben. auth.test.ts nimmt das Mock zurück und prüft den
// Standardaufwand weiter.
vi.mock("node:crypto", async (importOriginal) => {
  const crypto = await importOriginal<typeof import("node:crypto")>();
  const scryptSync = ((password, salt, keylen, options) => crypto.scryptSync(password, salt, keylen, { N: 1024, ...options })) as typeof crypto.scryptSync;
  return { ...crypto, default: { ...crypto, scryptSync }, scryptSync };
});
