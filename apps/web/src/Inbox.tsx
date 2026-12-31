import { useCallback, useEffect, useRef, useState } from "react";
import { request } from "./lib";

/**
 * "Wartet auf dich": die Startseite nach dem Login (doc/setup/wartet-auf-dich.md).
 *
 * Zeigt nur, was Jochen entscheiden muss: je Aufgabe Art, Frist und die
 * Absicht in einem Satz, dazu "Details". Erst der Dialog zeigt den Grund des
 * Stopps, die Befunde des Prüfers (ausklappbar), Zeiten, Kennung und die
 * Knöpfe mit Pflichtfeld Grund. Trägt der Job eine Entscheidungskarte des
 * Erklärers (Klartext: was, wo, warum je Befund, schlimmster Fall, Rückweg,
 * Empfehlung), steht sie oben, die Knöpfe direkt darunter und alles Weitere
 * eingeklappt; ohne sie bleibt die bisherige Ansicht. Gebaut für das Handy: schmale Breite zuerst,
 * große Knöpfe, der Dialog füllt dort den Bildschirm. Ob eine Entscheidung gilt,
 * entscheidet der Server; diese Seite ruft nur die bestehenden Wege auf.
 */

interface Finding {
  source: "doorkeeper" | "update-review" | "retention";
  title: string;
  guarantee: string;
  location: string;
  severity: string;
  detail: string;
}

// Die Entscheidungskarte (apps/api/src/decision-card.ts); `warum` folgt den Befunden Satz für Satz.
export interface Decision {
  was: string;
  wo: string;
  warum: string[];
  schlimmsterFall: string;
  rueckweg: string;
  empfehlung: { aktion: "Freigeben" | "Ablehnen" | "Einengen"; grund: string };
}

export interface InboxCard {
  id: string;
  kind: "hermes-change" | "approval" | "retention-anomaly";
  title: string;
  reason: string;
  findings: Finding[];
  createdAt: string;
  expiresAt: string | null;
  expired: boolean;
  // Abgelaufen, aber noch freigebbar: die Freigabe erneuert die Frist (≤ 72 h nach Anlage).
  approvableAfterExpiry?: boolean;
  link: string;
  intent?: string;
  decision?: Decision;
  // Vorrang-Lauf (force): was beim Bestellen auf dem Host lief (forceContext).
  force?: ForceContext;
  jobId?: string;
  approvalId?: string;
  anomalyId?: string;
}

export interface ForceContext {
  reason: string;
  stops: string | null;
  readAt: string;
  note: string | null;
  active: Array<{
    jobId: string; intent: string; phase: string; status: string; startedAt: string | null;
    step: string | null; stepSince: string | null; attention: string | null; logChars: number | null;
    lastMarker: string | null; lastLine: string | null; error: string | null;
  }>;
}

// Rohdaten zum hängenden Lauf; kein Schwellwert urteilt „hängt“ — Jochen liest selbst.
function ForceBlock({ force }: { force: ForceContext }) {
  return (
    <div className="inbox-force" data-testid="inbox-force">
      <p className="inbox-reason">
        <strong>Vorrang-Lauf:</strong> {force.reason}
        {force.stops ? <> — beendet zuerst Job {force.stops}</> : null}
      </p>
      {force.active.length === 0 ? (
        <p className="inbox-reason">Kein aktiver Lauf beim Bestellen ({when(force.readAt)}){force.note ? `: ${force.note}` : ""}</p>
      ) : (
        <ul className="inbox-findings">
          {force.active.map((run) => (
            <li key={run.jobId}>
              <strong>Aktiv: Job {run.jobId}</strong> {run.intent}
              {run.error ? <div>Status nicht lesbar: {run.error}</div> : (
                <div>
                  Phase {run.phase}, seit {run.startedAt ? when(run.startedAt) : "?"}; Schritt {run.step ?? "–"}{run.stepSince ? ` seit ${when(run.stepSince)}` : ""}
                  {run.attention ? <div>Hinweis: {run.attention}</div> : null}
                  <div>Protokoll: {run.logChars ?? "?"} Zeichen; letzte Marke: {run.lastMarker ?? "–"}</div>
                  {run.lastLine && run.lastLine !== run.lastMarker ? <div>letzte Zeile: {run.lastLine}</div> : null}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface InboxStatus {
  lastRuns: Array<{ id: string; status: string; at: string }>;
  backup: { lastRunEnd: string | null; lastRunResult: string | null; measuredAt: string | null } | null;
  disk: { path: string; freeBytes: number; totalBytes: number } | null;
}

interface InboxView {
  generatedAt: string;
  cards: InboxCard[];
  status: InboxStatus;
}

const KIND_LABELS: Record<InboxCard["kind"], string> = {
  "hermes-change": "Änderung von James",
  approval: "Freigabe",
  "retention-anomaly": "Aufräum-Dienst",
};

const SOURCE_LABELS: Record<Finding["source"], string> = {
  doorkeeper: "Türsteher",
  "update-review": "Update-Prüfer",
  retention: "Aufräum-Dienst",
};

const SEVERITY_LABELS: Record<string, string> = { high: "schwer", medium: "mittel", low: "leicht" };

const POLL_MS = 30_000;

/** Countdown "mm:ss" bzw. "h:mm:ss"; null, wenn die Frist vorbei ist. */
export function countdown(expiresAt: string, now: number): string | null {
  const left = Math.floor((Date.parse(expiresAt) - now) / 1000);
  if (Number.isNaN(left) || left <= 0) return null;
  const h = Math.floor(left / 3600);
  const m = Math.floor((left % 3600) / 60);
  const s = left % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function age(iso: string | null, now: number): string {
  if (!iso) return "unbekannt";
  const minutes = Math.round((now - Date.parse(iso)) / 60_000);
  if (Number.isNaN(minutes)) return "unbekannt";
  if (minutes < 60) return `vor ${Math.max(minutes, 0)} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `vor ${hours} h` : `vor ${Math.round(hours / 24)} Tagen`;
}

function gigabytes(bytes: number): string {
  return `${(bytes / 1e9).toFixed(bytes >= 1e11 ? 0 : 1)} GB`;
}

export function statusLine(status: InboxStatus, now: number): string {
  const parts: string[] = [];
  const last = status.lastRuns[0];
  parts.push(last ? `Letzter Lauf ${age(last.at, now)} (${last.status})` : "Noch keine Läufe");
  parts.push(status.backup?.lastRunEnd
    ? `Backup ${age(status.backup.lastRunEnd, now)}${status.backup.lastRunResult ? ` (${status.backup.lastRunResult})` : ""}`
    : "Backup-Alter unbekannt");
  parts.push(status.disk ? `Platte ${status.disk.path}: ${gigabytes(status.disk.freeBytes)} frei von ${gigabytes(status.disk.totalBytes)}` : "Plattenplatz unbekannt");
  return parts.join(" · ");
}

function FindingItem({ finding }: { finding: Finding }) {
  return (
    <li className="inbox-finding">
      <details>
        <summary>
          <strong>{finding.title}</strong>
          <span className="inbox-finding-meta">
            {SOURCE_LABELS[finding.source]}
            {finding.guarantee ? ` · ${finding.guarantee}` : ""}
            {finding.location ? ` · ${finding.location}` : ""}
            {finding.severity ? ` · ${finding.severity}` : ""}
          </span>
        </summary>
        {finding.detail ? <pre>{finding.detail}</pre> : <p>Keine Begründung gespeichert.</p>}
      </details>
    </li>
  );
}

/** Die Entscheidungskarte: höchstens eine Zeile je Feld, je Befund ein Satz mit seiner Schwere. */
function DecisionBlock({ decision, findings }: { decision: Decision; findings: Finding[] }) {
  return (
    <div className="inbox-decision" data-testid="decision-card">
      <p><strong>Was:</strong> {decision.was} <span className="inbox-decision-where">· {decision.wo}</span></p>
      <div>
        <strong>Warum du gefragt wirst:</strong>
        <ul className="inbox-decision-why">
          {decision.warum.map((line, index) => {
            const severity = findings[index]?.severity ?? "";
            return (
              <li key={index}>
                {line}
                {severity ? <span className={`inbox-severity inbox-severity-${severity}`}> ({SEVERITY_LABELS[severity] ?? severity})</span> : null}
              </li>
            );
          })}
        </ul>
      </div>
      <p><strong>Schlimmstenfalls:</strong> {decision.schlimmsterFall}</p>
      <p><strong>Rückweg:</strong> {decision.rueckweg}</p>
      <p className="inbox-recommendation"><strong>Empfehlung:</strong> <span className={`inbox-action inbox-action-${decision.empfehlung.aktion.toLowerCase()}`}>{decision.empfehlung.aktion}</span> — {decision.empfehlung.grund}</p>
    </div>
  );
}

function when(iso: string): string {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? iso : new Date(time).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "medium" });
}

/**
 * Eine Aufgabe auf der Startseite: nur Art, Frist, Absicht und "Details".
 * Alles Weitere — Grund des Stopps, Befunde, Zeiten, Kennung und die
 * Entscheidung mit Pflichtgrund — steht erst im Dialog.
 */
function Card({ card, now, highlighted, onDone }: { card: InboxCard; now: number; highlighted: boolean; onDone: (message: string) => Promise<void> }) {
  const [open, setOpen] = useState(highlighted);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Kam die Freigabe knapp zu spät (Handyuhr, letzte Sekunden), lehnt der
  // Server sie ab; die Karte bleibt und bietet dann "Neu bestellen lassen".
  const [refusedAsExpired, setRefusedAsExpired] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const left = card.expiresAt ? countdown(card.expiresAt, now) : null;
  const expired = card.expired || refusedAsExpired || (card.expiresAt !== null && left === null);
  // Nur die Frist ist abgelaufen: Freigeben geht trotzdem, der Server erneuert
  // die Frist mit demselben Inhalt. Lehnt er doch als abgelaufen ab (älter als
  // 72 h), bleibt nur „Neu bestellen lassen“.
  const approvableExpired = expired && card.approvableAfterExpiry === true && !refusedAsExpired;
  const trimmed = reason.trim();
  // Der Aufräum-Dienst verlangt für die Freigabe mindestens 10 Zeichen (borg-retention.ts).
  const minLength = card.kind === "retention-anomaly" ? 10 : 1;
  const reasonOk = trimmed.length >= minLength;
  const dialogId = `details-${card.id}`;

  // Direktlink aus Telegram: die verlinkte Karte öffnet gleich ihre Details.
  useEffect(() => {
    if (highlighted) setOpen(true);
  }, [highlighted]);

  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  async function act(kind: "approve" | "reject" | "reorder") {
    setBusy(true);
    setError("");
    try {
      if (card.jobId && card.kind !== "approval") {
        if (kind === "reorder") {
          await request(`/inbox/jobs/${card.jobId}/reorder`, { method: "POST", body: JSON.stringify({ note: trimmed || null }) });
        } else {
          await request(`/hermes/jobs/${card.jobId}/approval`, { method: "POST", body: JSON.stringify({ decision: kind === "approve" ? "approved" : "rejected", reason: trimmed }) });
        }
      } else if (card.approvalId) {
        await request(`/approvals/${card.approvalId}/decision`, { method: "POST", body: JSON.stringify({ decision: kind === "approve" ? "approved" : "rejected", reason: trimmed }) });
      } else if (card.anomalyId) {
        if (kind === "approve") {
          await request("/borg/retention/resume", { method: "POST", body: JSON.stringify({ anomalyId: card.anomalyId, approval: { confirmed: true, reason: trimmed } }) });
        } else {
          await request(`/inbox/retention/${card.anomalyId}/keep`, { method: "POST", body: JSON.stringify({ reason: trimmed }) });
        }
      }
      const labels = { approve: "Freigegeben", reject: "Abgelehnt", reorder: "Neu bestellt" };
      await onDone(`${labels[kind]}: ${card.title}`);
    } catch (nextError) {
      const message = nextError instanceof Error ? nextError.message : "Die Entscheidung ging nicht durch.";
      // Nur ein Ablauf macht die Karte zu "abgelaufen"; eine andere Ablehnung
      // (Signatur, Drift) zeigt der Server mit eigenem Grund — sonst stünde
      // "Frist abgelaufen" da, obwohl der Countdown noch läuft.
      if (kind === "approve" && /\bexpired\b/i.test(message)) setRefusedAsExpired(true);
      setError(message);
    } finally {
      setBusy(false);
    }
  }

  const deadline = card.expiresAt ? (
    expired
      ? <span className="inbox-deadline inbox-deadline-expired">Abgelaufen</span>
      : <span className="inbox-deadline" aria-label="Frist">läuft ab in {left}</span>
  ) : null;
  const reference = card.jobId ? `Job ${card.jobId}` : card.approvalId ? `Freigabe ${card.approvalId}` : card.anomalyId ? `Anomalie ${card.anomalyId}` : card.id;
  // Was die bisherige Ansicht zeigt; mit Entscheidungskarte eingeklappt darunter.
  const details = (
    <>
      {card.decision ? <p className="inbox-reason"><strong>Absicht:</strong> {card.title}</p> : null}
      {card.intent ? <p className="inbox-reason"><strong>Ganze Absicht:</strong> {card.intent}</p> : null}
      <p className="inbox-reason"><strong>Warum gestoppt:</strong> {card.reason}</p>
      {card.findings.length > 0 ? (
        <div>
          <strong>Befunde ({card.findings.length})</strong>
          <ul className="inbox-findings">
            {card.findings.map((finding, index) => <FindingItem key={index} finding={finding} />)}
          </ul>
        </div>
      ) : null}
      <dl className="inbox-facts">
        <dt>Angelegt</dt>
        <dd>{when(card.createdAt)}</dd>
        <dt>Frist</dt>
        <dd>{card.expiresAt ? <>{when(card.expiresAt)} {deadline}</> : "keine"}</dd>
        <dt>Kennung</dt>
        <dd>{reference}</dd>
      </dl>
    </>
  );

  // Entscheiden: Fristhinweis, Grund und Knöpfe — mit Entscheidungskarte direkt unter ihr.
  const decide = (
    <>
      {expired ? (
        <p className="inbox-expired-note">
          {card.kind === "approval"
            ? "Die Frist ist abgelaufen: Diese Freigabe gilt nicht mehr. Plane den Lauf unter „Mehr“ neu; hier kannst du sie nur noch ablehnen."
            : approvableExpired
              ? "Die Frist ist abgelaufen, der geprüfte Plan ist unverändert: Du kannst ihn trotzdem freigeben — die Frist wird dabei erneuert."
              : "Die Frist ist abgelaufen: Diese Freigabe gilt nicht mehr. Lass James die Änderung neu bestellen — dann wird sie frisch geprüft."}
        </p>
      ) : null}
      <label className="inbox-reason-field">
        {expired && card.kind !== "approval" && !approvableExpired ? "Notiz an James (optional)" : `Grund (Pflicht${minLength > 1 ? `, mind. ${minLength} Zeichen` : ""})`}
        <textarea value={reason} rows={card.decision ? 1 : 2} onChange={(event) => setReason(event.target.value)} />
      </label>
      <div className="inbox-actions">
        {approvableExpired ? (
          <button className="inbox-button inbox-button-primary" disabled={busy || !reasonOk} onClick={() => act("approve")}>
            Freigeben (Frist erneuern)
          </button>
        ) : expired && card.jobId && card.kind !== "approval" ? (
          <button className="inbox-button inbox-button-primary" disabled={busy} onClick={() => act("reorder")}>
            Neu bestellen lassen
          </button>
        ) : !expired ? (
          <button className="inbox-button inbox-button-primary" disabled={busy || !reasonOk} onClick={() => act("approve")}>
            Freigeben
          </button>
        ) : null}
        <button className="inbox-button inbox-button-danger" disabled={busy || !trimmed} onClick={() => act("reject")}>
          {card.kind === "retention-anomaly" ? "Ablehnen (angehalten lassen)" : "Ablehnen"}
        </button>
      </div>
      {error ? <p className="error" role="alert">{error}</p> : null}
    </>
  );

  return (
    <article id={`karte-${card.id}`} className={`inbox-card${highlighted ? " inbox-card-highlight" : ""}${expired ? " inbox-card-expired" : ""}`} data-testid="inbox-card">
      <div className="inbox-card-head">
        <span className="step-badge">{KIND_LABELS[card.kind]}</span>
        {deadline}
      </div>
      <h3 className="inbox-title">{card.decision?.was ?? card.title}</h3>
      <button className="inbox-button" aria-haspopup="dialog" aria-expanded={open} aria-controls={dialogId} onClick={() => setOpen(true)}>
        Details
      </button>
      {open ? (
        <div className="inbox-overlay" onClick={(event) => { if (event.target === event.currentTarget) setOpen(false); }}>
          <div id={dialogId} className="inbox-dialog" role="dialog" aria-modal="true" aria-labelledby={`${dialogId}-title`}>
            <div className="inbox-dialog-head">
              <span className="step-badge">{KIND_LABELS[card.kind]}</span>
              <button ref={closeRef} className="inbox-close" aria-label="Schließen" onClick={() => setOpen(false)}>✕</button>
            </div>
            {card.decision ? (
              <>
                <h3 id={`${dialogId}-title`} className="inbox-visually-hidden">{card.decision.was}</h3>
                <DecisionBlock decision={card.decision} findings={card.findings} />
                {card.force ? <ForceBlock force={card.force} /> : null}
                {/* Klebt am unteren Rand des Dialogs: der Knopf bleibt ohne Scrollen sichtbar. */}
                <div className="inbox-decide-bar">{decide}</div>
                <details className="inbox-more">
                  <summary>Alles Weitere (Absicht, Grund, Befunde im Wortlaut, Kennung)</summary>
                  {details}
                </details>
              </>
            ) : (
              <>
                <h3 id={`${dialogId}-title`} className="inbox-title">{card.title}</h3>
                {card.force ? <ForceBlock force={card.force} /> : null}
                {details}
                {decide}
              </>
            )}
          </div>
        </div>
      ) : null}
    </article>
  );
}

export default function Inbox({ refreshKey = 0, onDecided }: { refreshKey?: number; onDecided?: () => void | Promise<void> }) {
  const [view, setView] = useState<InboxView | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [hash, setHash] = useState(() => (typeof window !== "undefined" ? window.location.hash : ""));

  const load = useCallback(async () => {
    try {
      setView(await request<InboxView>("/inbox"));
      setError("");
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : "Die Liste konnte nicht geladen werden.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  useEffect(() => {
    const poll = setInterval(() => void load(), POLL_MS);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    const onHash = () => setHash(window.location.hash);
    window.addEventListener("hashchange", onHash);
    return () => {
      clearInterval(poll);
      clearInterval(tick);
      window.removeEventListener("hashchange", onHash);
    };
  }, [load]);

  // Direktlink aus Telegram (#karte-<id>): zur Karte springen, sobald sie da ist.
  const target = hash.startsWith("#karte-") ? hash.slice("#karte-".length) : "";
  useEffect(() => {
    if (!target || !view) return;
    const element = document.getElementById(`karte-${target}`);
    if (element && typeof element.scrollIntoView === "function") element.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [target, view]);

  async function done(message: string) {
    setNotice(message);
    await load();
    if (onDecided) await onDecided();
  }

  const cards = view?.cards ?? [];
  const missingTarget = Boolean(target && view && !cards.some((card) => card.id === target));

  return (
    <section className="inbox" aria-labelledby="inbox-heading">
      <h2 id="inbox-heading" className="inbox-heading">
        Wartet auf dich{cards.length > 0 ? <span className="inbox-count"> ({cards.length})</span> : null}
      </h2>
      {notice ? <p className="inbox-notice" role="status">{notice}</p> : null}
      {error ? <p className="error" role="alert">{error}</p> : null}
      {missingTarget ? <p className="inbox-notice">Die verlinkte Karte wartet nicht mehr — schon entschieden oder neu bestellt.</p> : null}
      {!view && !error ? <p>Lade …</p> : null}
      {view && cards.length === 0 ? (
        <div className="inbox-empty">
          <p className="inbox-empty-title">Nichts wartet auf dich</p>
          <p className="inbox-empty-status" data-testid="inbox-status">{statusLine(view.status, now)}</p>
        </div>
      ) : null}
      {cards.map((card) => (
        <Card key={card.id} card={card} now={now} highlighted={card.id === target} onDone={done} />
      ))}
    </section>
  );
}
