// cockpit-return-path — die Rückweg-Regel der allgemeinen Tür auf dem VPS
// (doc/setup/host-run.md, „Netz je Instanzrolle“).
//
// Diese Datei ist die eine Quelle der Regel: die API (apps/api/src/host-run.ts,
// hostRunPolicy) entscheidet damit schon beim Planen, ob ein ändernder Lauf
// ohne jungen Rückweg auf die Freigabe des Operators wartet; der Root-Helfer
// (deploy/helpers/cockpit-host-run, installiert daneben als
// cockpit-return-path.mjs) prüft dasselbe vor dem ersten Schritt noch einmal.
//
// Rückweg statt letzter Lauf (Jochen 28.10.2026, Karte t_30c9ea52): verlangt
// wird das Archiv der letzten Nacht. Ohne Rückweg (Jochen 16.12.2026) startet
// ein ändernder Lauf nur mit der Freigabe des Operators (operatorApproved) oder
// als eine der zwei festen Ausnahmen unten; ein altes oder unlesbares Backup
// verhindert also nur die automatische Freigabe.

// 24 h Takt des Timers plus 6 h für dessen Streuung und die Laufzeit (Start
// 00:07–02:26, Dauer bis ~1 h): der Ausfall einer Nacht sperrt also spätestens
// am Morgen danach, nicht erst Tage später.
export const RETURN_PATH_MAX_AGE_HOURS = 30;

// Der Rückweg ist das jüngste erfolgreich abgeschlossene Backup: lastRunEnd ist
// die jüngste "Finished borgmatic…"-Zeile, die systemd nur schreibt, wenn die
// oneshot-Unit erfolgreich endete (borgmatic exit 0: Dumps, Archiv und Prüfung
// durch). Ein späterer gescheiterter Lauf (lastRunResult) nimmt diesen Rückweg
// nicht weg — er steht im Protokoll, sperrt aber nicht (Jochen 28.10.2026).
export function returnPathAge(lastRunEnd, lastRunResult, nowMs = Date.now()) {
  const end = typeof lastRunEnd === "string" ? lastRunEnd : "";
  const result = typeof lastRunResult === "string" ? lastRunResult : "";
  const ended = Date.parse(end);
  if (!Number.isFinite(ended)) return { ok: false, why: "no successfully finished borg backup is known (no return path)" };
  const ageHours = (nowMs - ended) / 3600000;
  const record = { lastRunEnd: end, lastRunResult: result, ageHours: Math.round(ageHours * 10) / 10 };
  if (ageHours > RETURN_PATH_MAX_AGE_HOURS) {
    const last = result && result !== "success" ? `; the last borg run did not succeed (${result})` : "";
    return { ok: false, why: `the last successful borg backup is ${record.ageHours} h old (limit ${RETURN_PATH_MAX_AGE_HOURS} h)${last} — no return path`, record };
  }
  return { ok: true, record };
}

// Wohin das jüngste erfolgreiche Backup ging (Ausweichziel, doc/setup/ausweichziel.md,
// Karte t_c0f49629): Lab0 oder die Box-Platte, aus `last_run_target` von
// `cockpit-borg-action status`. Die Regel oben zählt beide gleich — das frischeste
// verfügbare Ziel (Jochen 17.12.2026); das Ziel steht nur im Datensatz und im Protokoll.
export function returnPathTarget(value) {
  return value === "lab0" || value === "box" ? value : "unknown";
}

export function returnPathTargetLabel(target) {
  if (target === "box") return "box, fallback target";
  if (target === "lab0") return "lab0";
  return "target unknown";
}

// ── Ausnahmen vom Rückweg (Jochen 28.10.2026, Karte t_30c9ea52) ─────────────
// Ohne jungen Rückweg dürfen genau zwei Arten Lauf trotzdem ohne Freigabe
// starten, damit die Sperre sich nicht selbst festhält: (a) Notfall-Abschalten
// — ein vHost aus (a2dissite) oder ein Dienst gestoppt, jeweils mit dem
// passenden Rückweg; (b) die Reparatur des Backups selbst (DB-Zugang des
// Backups über cockpit-borg-action db-access, danach ein Backup-Lauf). Die
// dritte, die Notkopie (15.12.2026), ist seit 16.12.2026 entfallen: jeder
// andere Lauf ohne Rückweg wartet auf den Operator. Erkannt wird nur, was
// VOLLSTÄNDIG in der festen Grammatik steht: jede Zeile jedes Schritts, jeder
// Prüfung und jedes Rückwegs ist genau eine der Formen unten — ganze Zeile,
// keine Shell-Zeichen, keine Variablen. Ein einziger fremder Befehl, und der
// Lauf ist ein gewöhnlicher Lauf. Schloss, Türsteher, Risiko-Riegel und der
// Maschinen-Snapshot bleiben bei beiden unverändert.
export const BORG_ACTION_BIN = "/usr/local/sbin/cockpit-borg-action";
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9@._-]{0,79}$/;
const OTHER_UNIT_TYPE = /\.(?:socket|device|mount|automount|swap|target|path|timer|slice|scope)$/;
// Was ein Notfall stoppen darf, ist eine Positivliste (Zweitprüfung B3,
// 28.10.2026): nur Dienste, die eine einzelne Anwendung tragen — PHP-FPM-Pools
// (WordPress, Nextcloud), Collabora (coolwsd), notify_push und die
// nextcloud-*-Hilfsdienste. Zugang, Netz, Firewall, Schutz- und Protokolldienste,
// das Cockpit, die Sicherung und was alle Seiten trägt (Apache, Datenbank,
// Docker, GitLab), stehen nie darin; für sie bleibt der gewöhnliche Lauf mit Rückweg.
const UNIT_EMERGENCY = /^(?:php[0-9]+(?:\.[0-9]+)?-fpm|coolwsd|notify_push|nextcloud-[A-Za-z0-9._-]{1,60})$/;
function unitArg(name) {
  if (!NAME_RE.test(name) || OTHER_UNIT_TYPE.test(name)) return null;
  const unit = name.replace(/\.service$/, "");
  return UNIT_EMERGENCY.test(unit) ? unit : null;
}
function siteArg(name) {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(name) && !name.endsWith(".") ? name.replace(/\.conf$/, "") : null;
}
const APACHE_READ = /^(?:apache2ctl|apachectl) (?:configtest|-t|-S)$/;
const RELOAD_APACHE = /^systemctl reload apache2(?:\.service)?$/;

function emergencyLine(line, where) {
  let m;
  if (APACHE_READ.test(line)) return { ok: true };
  if (where === "step") {
    if (RELOAD_APACHE.test(line)) return { ok: true };
    if ((m = line.match(/^a2dissite (?:-q )?(\S+)$/)) && siteArg(m[1])) return { ok: true, off: `site ${siteArg(m[1])}` };
    if ((m = line.match(/^systemctl stop (\S+)$/)) && unitArg(m[1])) return { ok: true, off: `unit ${unitArg(m[1])}` };
  } else if (where === "check") {
    if ((m = line.match(/^(?:! )?systemctl is-active --quiet (\S+)$/)) && NAME_RE.test(m[1])) return { ok: true };
    if ((m = line.match(/^test (?:! )?-e \/etc\/apache2\/sites-enabled\/(\S+)\.conf$/)) && siteArg(m[1])) return { ok: true };
  } else {
    if (RELOAD_APACHE.test(line)) return { ok: true };
    if ((m = line.match(/^a2ensite (?:-q )?(\S+)$/)) && siteArg(m[1])) return { ok: true, back: `site ${siteArg(m[1])}` };
    if ((m = line.match(/^systemctl start (\S+)$/)) && unitArg(m[1])) return { ok: true, back: `unit ${unitArg(m[1])}` };
  }
  return { ok: false };
}

function repairLine(line, where) {
  const dbAccess = (verbs) => verbs.some((verb) => line === `${BORG_ACTION_BIN} db-access ${verb}`);
  if (where === "step") {
    if (dbAccess(["ensure", "adopt"])) return { ok: true, ensure: true };
    if (dbAccess(["status", "check"]) || line === "systemctl start borgmatic.service" || line === `${BORG_ACTION_BIN} status`) return { ok: true };
  } else if (where === "check") {
    if (dbAccess(["status", "check"]) || line === `${BORG_ACTION_BIN} status`) return { ok: true };
    if (line === "! systemctl is-failed --quiet borgmatic.service" || line === "systemctl is-active --quiet borgmatic.timer") return { ok: true };
  } else if (dbAccess(["restore"])) return { ok: true };
  return { ok: false };
}

// { kind, why } für einen ändernden Lauf, der ganz in einer Ausnahme-Grammatik
// steht, sonst null. Ein Rückweg-Eintrag darf mehrere Formen mit " && " reihen
// ("a2ensite x && systemctl reload apache2"); Schritte und Prüfungen je Zeile.
export function netException(manifest) {
  if (!manifest?.mutates || manifest.steps.some((step) => step.reboot === true)) return null;
  if (manifest.rollback.some((entry) => typeof entry !== "string")) return null;
  const split = (text) => String(text ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
  const all = [
    ...manifest.steps.flatMap((step) => split(step.run).map((line) => ["step", line])),
    ...manifest.checks.flatMap((check) => split(check.run).map((line) => ["check", line])),
    ...manifest.rollback.flatMap((entry) => split(entry).flatMap((line) => line.split(/\s+&&\s+/)).map((line) => ["rollback", line])),
  ];
  if (!all.some(([where]) => where === "rollback")) return null;
  const emergency = all.map(([where, line]) => emergencyLine(line, where));
  if (emergency.every((hit) => hit.ok)) {
    const off = new Set(emergency.filter((hit) => hit.off).map((hit) => hit.off));
    const back = new Set(emergency.filter((hit) => hit.back).map((hit) => hit.back));
    if (off.size > 0 && [...off].every((what) => back.has(what))) {
      return { kind: "emergency-shutdown", why: `emergency shutdown (${[...off].join(", ")}) with its way back` };
    }
  }
  const repair = all.map(([where, line]) => repairLine(line, where));
  if (repair.every((hit) => hit.ok) && repair.some((hit) => hit.ensure)) {
    return { kind: "backup-repair", why: "repair of the backup's database access (cockpit-borg-action db-access ensure|adopt), then a backup run" };
  }
  return null;
}
