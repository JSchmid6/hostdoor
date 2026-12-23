import { vi } from "vitest";

// Zeitlimit je Datei für Fälle, die echte Arbeit leisten (Karte t_139daeea).
// Kein Ersatz für Ereignisse statt Wartezeiten: Wer auf etwas wartet, wartet auf
// einen Zustand oder Marker, nicht auf die Uhr. Gemessen auf dem Prüfhost
// (8 vCPU, Last 20-34, `vitest run` mit 7 Workern): Das Standardlimit von 5 s
// reicht dort für diese Dateien nicht, obwohl kein Fall auf die Wanduhr wartet.

// Dateien, die je Fall eine ganze API bauen (SQLite, createApp, Login) und Jobs
// durch Planung, Türsteher, Start und Prüfung schicken. Ein solcher Fall braucht
// allein ~0,5 s CPU je Instanz, der erste je Datei mehr (kaltes app.ts); unter
// Last liefen Fälle mit mehreren Instanzen 5-6,5 s.
export function useApiInstanceTimeout(): void {
  vi.setConfig({ testTimeout: 15_000 });
}

// Dateien, die einen Helfer aus deploy/helpers je Fall mehrmals als eigenen
// Prozess starten (node bzw. python3, dazu Stubs, tar/gzip). Unter Last kostet ein
// python3-Start ~1,6 s, ein node-Start ~0,3 s; Fälle liefen bis 11 s.
export function useHelperProcessTimeout(): void {
  vi.setConfig({ testTimeout: 30_000 });
}
