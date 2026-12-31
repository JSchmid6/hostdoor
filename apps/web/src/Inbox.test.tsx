import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, configure, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Inbox, { countdown, statusLine, type InboxCard } from "./Inbox";

// "Wartet auf dich": auf der Startseite je Aufgabe nur Art, Frist, Absicht und
// "Details"; erst der Dialog zeigt Grund, Befunde, Zeiten und die Knöpfe.
// Grund ist Pflicht; ein abgelaufener Envelope bietet "Neu bestellen lassen"
// statt Freigeben.
// Die Handyansicht prüfen wir an den CSS-Regeln, die sie tragen (jsdom
// rechnet kein Layout): eine Spalte zuerst, große Knöpfe, nichts breiter als
// der Bildschirm.

configure({ asyncUtilTimeout: 5000 });

const status = {
  lastRuns: [{ id: "j0", status: "completed", at: new Date(Date.now() - 2 * 3_600_000).toISOString() }],
  backup: { lastRunEnd: new Date(Date.now() - 5 * 3_600_000).toISOString(), lastRunResult: "success", measuredAt: null },
  disk: { path: "/", freeBytes: 120e9, totalBytes: 400e9 },
};

function hermesCard(overrides: Partial<InboxCard> = {}): InboxCard {
  return {
    id: "job-j1", kind: "hermes-change", title: "Selbstupdate auf PR #25 einspielen.",
    reason: "The update reviewer flagged G1.", createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 20 * 60_000).toISOString(), expired: false,
    link: "/#karte-job-j1", jobId: "j1",
    findings: [{ source: "update-review", title: "Doorkeeper approves root", guarantee: "G1", location: "apps/api/src/host-run.ts:461", severity: "high", detail: "no operator in the loop" }],
    ...overrides,
  };
}

function serve(cards: InboxCard[], answers: Record<string, { status: number; body: unknown }> = {}) {
  let current = cards;
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/inbox") return { ok: true, status: 200, json: async () => ({ generatedAt: new Date().toISOString(), cards: current, reorders: [], status }) };
    const answer = answers[url] ?? { status: 200, body: { ok: true } };
    if (answer.status < 300 && init?.method === "POST") current = [];
    return { ok: answer.status < 300, status: answer.status, json: async () => answer.body };
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** Öffnet die Details der (ersten) Karte und liefert den Dialog. */
async function openDetails(user: ReturnType<typeof userEvent.setup>, index = 0) {
  const buttons = await screen.findAllByRole("button", { name: "Details" });
  await user.click(buttons[index]);
  return screen.getByRole("dialog");
}

function posted(fetchMock: ReturnType<typeof serve>, url: string) {
  const call = fetchMock.mock.calls.find(([target, init]) => String(target) === url && (init as RequestInit | undefined)?.method === "POST");
  return call ? JSON.parse(String((call[1] as RequestInit).body)) : null;
}

beforeEach(() => {
  window.location.hash = "";
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("helpers", () => {
  it("counts down and stops at the deadline", () => {
    const now = Date.parse("2026-10-02T12:00:00.000Z");
    expect(countdown("2026-10-02T12:19:59.000Z", now)).toBe("19:59");
    expect(countdown("2026-10-02T13:05:09.000Z", now)).toBe("1:05:09");
    expect(countdown("2026-10-02T12:00:00.000Z", now)).toBeNull();
    expect(countdown("garbage", now)).toBeNull();
  });

  it("summarizes runs, backup age and disk in one line", () => {
    const now = Date.now();
    expect(statusLine(status, now)).toBe("Letzter Lauf vor 2 h (completed) · Backup vor 5 h (success) · Platte /: 120 GB frei von 400 GB");
    expect(statusLine({ lastRuns: [], backup: null, disk: null }, now)).toBe("Noch keine Läufe · Backup-Alter unbekannt · Plattenplatz unbekannt");
    expect(statusLine({ lastRuns: [{ id: "x", status: "failed", at: new Date(now - 10 * 60_000).toISOString() }], backup: { lastRunEnd: new Date(now - 72 * 3_600_000).toISOString(), lastRunResult: null, measuredAt: null }, disk: { path: "/", freeBytes: 5e9, totalBytes: 50e9 } }, now))
      .toBe("Letzter Lauf vor 10 min (failed) · Backup vor 3 Tagen · Platte /: 5.0 GB frei von 50.0 GB");
  });
});

describe("Wartet auf dich", () => {
  it("says loudly when nothing waits, with the state line below", async () => {
    serve([]);
    render(<Inbox />);
    expect(await screen.findByText("Nichts wartet auf dich")).toBeTruthy();
    expect(screen.getByTestId("inbox-status").textContent).toContain("Backup vor 5 h (success)");
    expect(screen.getByTestId("inbox-status").textContent).toContain("Platte /: 120 GB frei");
  });

  it("shows only kind, deadline, intent and one Details button on the start page", async () => {
    serve([hermesCard(), hermesCard({ id: "job-j2", jobId: "j2", title: "Andere Änderung." })]);
    render(<Inbox />);

    expect(await screen.findByText("Selbstupdate auf PR #25 einspielen.")).toBeTruthy();
    expect(screen.getByRole("heading", { name: /Wartet auf dich\s*\(2\)/ })).toBeTruthy();
    const card = screen.getByText("Selbstupdate auf PR #25 einspielen.").closest("article") as HTMLElement;
    expect(card.textContent).toContain("Änderung von James");
    expect(card.querySelector("[aria-label='Frist']")!.textContent).toMatch(/läuft ab in (19|20):\d\d/);
    // Grund, Befunde, Grund-Feld und Entscheidung stehen nicht auf der Startseite.
    expect(screen.queryByText(/The update reviewer flagged G1\./)).toBeNull();
    expect(screen.queryByText("Doorkeeper approves root")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Freigeben" })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(Array.from(card.querySelectorAll("button")).map((button) => button.textContent)).toEqual(["Details"]);
  });

  it("opens the details of exactly one card as a dialog and closes it with the button or Escape", async () => {
    serve([hermesCard({ intent: "Selbstupdate auf PR #25 einspielen. Danach den Web-Container neu starten." }), hermesCard({ id: "job-j2", jobId: "j2", title: "Andere Änderung." })]);
    const user = userEvent.setup();
    render(<Inbox />);

    const dialog = await openDetails(user);
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.textContent).toContain("Selbstupdate auf PR #25 einspielen.");
    expect(dialog.textContent).toContain("Ganze Absicht: Selbstupdate auf PR #25 einspielen. Danach den Web-Container neu starten.");
    expect(dialog.textContent).toContain("Warum gestoppt: The update reviewer flagged G1.");
    expect(dialog.textContent).toContain("Befunde (1)");
    expect(dialog.textContent).toContain("Job j1");
    expect(dialog.textContent).toContain("Angelegt");
    expect(dialog.textContent).not.toContain("Andere Änderung.");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Schließen" }));

    await user.click(screen.getByRole("button", { name: "Schließen" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    await openDetails(user, 1);
    expect(screen.getByRole("dialog").textContent).toContain("Andere Änderung.");
    expect(screen.getByRole("dialog").textContent).not.toContain("Ganze Absicht");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows reason, collapsed findings and the countdown in the details, and approves only with a reason", async () => {
    const fetchMock = serve([hermesCard()]);
    const onDecided = vi.fn();
    const user = userEvent.setup();
    render(<Inbox onDecided={onDecided} />);

    await openDetails(user);
    expect(screen.getByText(/The update reviewer flagged G1\./)).toBeTruthy();
    expect(screen.getAllByLabelText("Frist")[0].textContent).toMatch(/läuft ab in (19|20):\d\d/);

    // Befund: Titel, Garantie, Datei und Zeile sichtbar; die Begründung ausklappbar.
    const details = screen.getByText("Doorkeeper approves root").closest("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain("Update-Prüfer · G1 · apps/api/src/host-run.ts:461 · high");
    await user.click(screen.getByText("Doorkeeper approves root"));
    expect(details.open).toBe(true);
    expect(details.textContent).toContain("no operator in the loop");

    const approve = screen.getByRole("button", { name: "Freigeben" }) as HTMLButtonElement;
    const reject = screen.getByRole("button", { name: "Ablehnen" }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    expect(reject.disabled).toBe(true);
    await user.type(screen.getByLabelText(/Grund \(Pflicht\)/), "   ");
    expect(approve.disabled).toBe(true);
    await user.type(screen.getByLabelText(/Grund \(Pflicht\)/), "G1 ist gewollt, eine Tür");
    await user.click(approve);

    await waitFor(() => expect(posted(fetchMock, "/api/hermes/jobs/j1/approval")).toEqual({ decision: "approved", reason: "G1 ist gewollt, eine Tür" }));
    expect(await screen.findByText("Freigegeben: Selbstupdate auf PR #25 einspielen.")).toBeTruthy();
    expect(await screen.findByText("Nichts wartet auf dich")).toBeTruthy();
    expect(onDecided).toHaveBeenCalled();
  });

  it("rejects with the reason", async () => {
    const fetchMock = serve([hermesCard()]);
    const user = userEvent.setup();
    render(<Inbox />);
    await openDetails(user);
    await user.type(screen.getByLabelText(/Grund \(Pflicht\)/), "nicht jetzt");
    await user.click(screen.getByRole("button", { name: "Ablehnen" }));
    await waitFor(() => expect(posted(fetchMock, "/api/hermes/jobs/j1/approval")).toEqual({ decision: "rejected", reason: "nicht jetzt" }));
  });

  it("offers a re-order instead of approval once the envelope expired", async () => {
    const fetchMock = serve([hermesCard({ expiresAt: new Date(Date.now() - 60_000).toISOString(), expired: true })]);
    const user = userEvent.setup();
    render(<Inbox />);
    expect(await screen.findByText("Abgelaufen")).toBeTruthy();
    await openDetails(user);
    expect(screen.getByText(/Die Frist ist abgelaufen/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Freigeben" })).toBeNull();
    await user.type(screen.getByLabelText("Notiz an James (optional)"), "bitte frisch prüfen");
    await user.click(screen.getByRole("button", { name: "Neu bestellen lassen" }));
    await waitFor(() => expect(posted(fetchMock, "/api/inbox/jobs/j1/reorder")).toEqual({ note: "bitte frisch prüfen" }));
    expect(await screen.findByText("Neu bestellt: Selbstupdate auf PR #25 einspielen.")).toBeTruthy();
  });

  it("still offers approval after expiry while the server can renew the deadline (13.11.2026)", async () => {
    const fetchMock = serve([hermesCard({ expiresAt: new Date(Date.now() - 60_000).toISOString(), expired: true, approvableAfterExpiry: true })]);
    const user = userEvent.setup();
    render(<Inbox />);
    expect(await screen.findByText("Abgelaufen")).toBeTruthy();
    await openDetails(user);
    expect(screen.getByText(/trotzdem freigeben/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Neu bestellen lassen" })).toBeNull();
    const approve = screen.getByRole("button", { name: "Freigeben (Frist erneuern)" }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    await user.type(screen.getByLabelText(/Grund \(Pflicht\)/), "Go");
    await user.click(approve);
    await waitFor(() => expect(posted(fetchMock, "/api/hermes/jobs/j1/approval")).toEqual({ decision: "approved", reason: "Go" }));
  });

  it("falls back to the re-order when the server refuses the late approval as expired", async () => {
    serve([hermesCard({ expiresAt: new Date(Date.now() - 60_000).toISOString(), expired: true, approvableAfterExpiry: true })],
      { "/api/hermes/jobs/j1/approval": { status: 409, body: { message: "execution envelope expired" } } });
    const user = userEvent.setup();
    render(<Inbox />);
    await openDetails(user);
    await user.type(screen.getByLabelText(/Grund \(Pflicht\)/), "Go");
    await user.click(screen.getByRole("button", { name: "Freigeben (Frist erneuern)" }));
    expect(await screen.findByRole("button", { name: "Neu bestellen lassen" })).toBeTruthy();
  });

  it("decides plan approvals through the approval queue", async () => {
    const fetchMock = serve([{ ...hermesCard(), id: "approval-a1", kind: "approval", jobId: "jx", approvalId: "a1", findings: [] }]);
    const user = userEvent.setup();
    render(<Inbox />);
    expect(await screen.findByText("Freigabe")).toBeTruthy();
    await openDetails(user);
    await user.type(screen.getByLabelText(/Grund \(Pflicht\)/), "ok");
    await user.click(screen.getByRole("button", { name: "Freigeben" }));
    await waitFor(() => expect(posted(fetchMock, "/api/approvals/a1/decision")).toEqual({ decision: "approved", reason: "ok" }));
  });

  it("resumes the retention service only with a 10-character reason, or keeps it halted", async () => {
    const anomaly: InboxCard = { ...hermesCard(), id: "retention-0123456789abcdef", kind: "retention-anomaly", jobId: undefined, anomalyId: "0123456789abcdef", expiresAt: null, title: "Der Aufräum-Dienst auf Lab0 ist angehalten." };
    const fetchMock = serve([anomaly]);
    const user = userEvent.setup();
    render(<Inbox />);
    const dialog = await openDetails(user);
    const field = screen.getByLabelText(/mind\. 10 Zeichen/);
    expect(screen.queryByLabelText("Frist")).toBeNull();
    expect(dialog.textContent).toContain("Fristkeine");
    await user.type(field, "kurz");
    expect((screen.getByRole("button", { name: "Freigeben" }) as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByRole("button", { name: "Ablehnen (angehalten lassen)" }));
    await waitFor(() => expect(posted(fetchMock, "/api/inbox/retention/0123456789abcdef/keep")).toEqual({ reason: "kurz" }));

    cleanup();
    const second = serve([anomaly]);
    render(<Inbox />);
    await openDetails(user);
    await user.type(screen.getByLabelText(/mind\. 10 Zeichen/), "ich habe sie selbst gelöscht");
    await user.click(screen.getByRole("button", { name: "Freigeben" }));
    await waitFor(() => expect(posted(second, "/api/borg/retention/resume")).toEqual({ anomalyId: "0123456789abcdef", approval: { confirmed: true, reason: "ich habe sie selbst gelöscht" } }));
  });

  it("shows the server's refusal on the card and keeps it", async () => {
    serve([hermesCard()], { "/api/hermes/jobs/j1/approval": { status: 409, body: { message: "execution envelope validation failed" } } });
    const user = userEvent.setup();
    render(<Inbox />);
    await openDetails(user);
    await user.type(screen.getByLabelText(/Grund \(Pflicht\)/), "los");
    await user.click(screen.getByRole("button", { name: "Freigeben" }));
    expect((await screen.findByRole("alert")).textContent).toBe("execution envelope validation failed");
    expect(screen.getByRole("dialog").textContent).toContain("Selbstupdate auf PR #25 einspielen.");
  });

  it("offers the re-order when the server refuses an approval as expired", async () => {
    const fetchMock = serve([hermesCard()], { "/api/hermes/jobs/j1/approval": { status: 409, body: { message: "execution envelope expired" } } });
    const user = userEvent.setup();
    render(<Inbox />);
    await openDetails(user);
    await user.type(screen.getByLabelText(/Grund \(Pflicht\)/), "knapp");
    await user.click(screen.getByRole("button", { name: "Freigeben" }));
    expect(await screen.findByRole("button", { name: "Neu bestellen lassen" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Freigeben" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Neu bestellen lassen" }));
    await waitFor(() => expect(posted(fetchMock, "/api/inbox/jobs/j1/reorder")).toEqual({ note: "knapp" }));
  });

  // Fall Job d86b653c: Countdown läuft noch, der Server lehnt aus anderem
  // Grund ab (Drift) — dann steht nirgends "abgelaufen".
  it("never calls a refusal 'expired' while the countdown still runs", async () => {
    serve([hermesCard({ expiresAt: new Date(Date.now() + 12 * 3_600_000).toISOString() })], { "/api/hermes/jobs/j1/approval": { status: 409, body: { message: "execution envelope validation failed", envelopeErrors: ["reviewed plan drift"] } } });
    const user = userEvent.setup();
    render(<Inbox />);
    await openDetails(user);
    await user.type(await screen.findByLabelText(/Grund \(Pflicht\)/), "los");
    await user.click(screen.getByRole("button", { name: "Freigeben" }));
    expect((await screen.findByRole("alert")).textContent).toBe("execution envelope validation failed");
    expect(screen.queryByText(/abgelaufen/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Neu bestellen lassen" })).toBeNull();
    // Die Frist steht auf der Karte und im geöffneten Dialog.
    for (const deadline of screen.getAllByLabelText("Frist")) expect(deadline.textContent).toMatch(/^läuft ab in 1[12]:\d\d:\d\d$/);
  });

  it("tells an expired plan approval to be planned again and only allows rejecting it", async () => {
    serve([{ ...hermesCard(), id: "approval-a1", kind: "approval", jobId: "jx", approvalId: "a1", findings: [], expired: true, expiresAt: new Date(Date.now() - 1000).toISOString() }]);
    const user = userEvent.setup();
    render(<Inbox />);
    await openDetails(user);
    expect(await screen.findByText(/Plane den Lauf unter „Mehr“ neu/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Freigeben" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Neu bestellen lassen" })).toBeNull();
    expect(screen.getByLabelText(/Grund \(Pflicht\)/)).toBeTruthy();
  });

  it("shows a load error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 401, json: async () => ({ message: "authentication required" }) })));
    render(<Inbox />);
    expect((await screen.findByRole("alert")).textContent).toBe("authentication required");
  });

  it("jumps to the card from a direct link, opens its details and says when it no longer waits", async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    window.location.hash = "#karte-job-j1";
    serve([hermesCard(), hermesCard({ id: "job-j2", jobId: "j2", title: "Andere Änderung." })]);
    render(<Inbox />);
    // Die Absicht steht zweimal da: auf der Karte und im geöffneten Dialog.
    const card = (await screen.findAllByText("Selbstupdate auf PR #25 einspielen."))[0].closest("article") as HTMLElement;
    expect(card.id).toBe("karte-job-j1");
    expect(card.className).toContain("inbox-card-highlight");
    await waitFor(() => expect(scroll).toHaveBeenCalled());
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(card.contains(screen.getByRole("dialog"))).toBe(true);
    expect(screen.getByText("Andere Änderung.").closest("article")!.className).not.toContain("inbox-card-highlight");

    cleanup();
    window.location.hash = "#karte-job-gone";
    serve([]);
    render(<Inbox />);
    expect(await screen.findByText(/Die verlinkte Karte wartet nicht mehr/)).toBeTruthy();
  });
});

const decision = {
  was: "Die Werkstatt-VM 140 wird über WireGuard aus dem Container erreichbar.",
  wo: "box (Proxmox-Host)",
  warum: ["Der Browser-Dienst auf VM 140 wird neu aus dem WireGuard-Netz erreichbar.", "Auch die Bildschirm-Fernsteuerung der VM wird erreichbar."],
  schlimmsterFall: "Wer im WireGuard-Netz ist, kann den Browser der VM bedienen.",
  rueckweg: "Die Regeln werden entfernt; box hat vorher einen Snapshot.",
  empfehlung: { aktion: "Freigeben" as const, grund: "bleibt im internen Netz." },
};

function decisionCard(): InboxCard {
  return hermesCard({
    title: "Zielzustand auf dem Box-Host (Proxmox), Karte t_46caf5c5, Spec … Entscheidung 5 und 12.",
    reason: "The doorkeeper found 2 evidenced finding(s): S2:L10 New WireGuard path; S2:L12 New path to port 6080.",
    findings: [
      { source: "doorkeeper", title: "New WireGuard path to the agent-browser service on VM 140", guarantee: "X3", location: "S2:L10", severity: "medium", detail: "VM 140 becomes reachable." },
      { source: "doorkeeper", title: "New WireGuard path to VM 140's remote-desktop port (6080)", guarantee: "X3", location: "S2:L12", severity: "high", detail: "The desktop becomes reachable." },
    ],
    decision,
  });
}

describe("Entscheidungskarte", () => {
  it("shows the plain sentence on the start page instead of the requester's first sentence", async () => {
    serve([decisionCard()]);
    render(<Inbox />);
    expect(await screen.findByText(decision.was)).toBeTruthy();
    expect(screen.queryByText(/Zielzustand auf dem Box-Host/)).toBeNull();
  });

  it("puts what, where, why per finding, worst case, way back and recommendation on top, the buttons right below, the rest collapsed", async () => {
    const fetchMock = serve([decisionCard()]);
    const user = userEvent.setup();
    render(<Inbox />);
    const dialog = await openDetails(user);
    const block = screen.getByTestId("decision-card");
    expect(block.textContent).toContain(`Was: ${decision.was} · box (Proxmox-Host)`);
    const why = Array.from(block.querySelectorAll("li")).map((item) => item.textContent);
    expect(why).toEqual([`${decision.warum[0]} (mittel)`, `${decision.warum[1]} (schwer)`]);
    expect(block.textContent).toContain(`Schlimmstenfalls: ${decision.schlimmsterFall}`);
    expect(block.textContent).toContain(`Rückweg: ${decision.rueckweg}`);
    expect(block.textContent).toContain("Empfehlung: Freigeben — bleibt im internen Netz.");
    // Keine Codes oben; die Befunde im Wortlaut stehen vollständig eingeklappt darunter.
    expect(block.textContent).not.toMatch(/S2:L1|X3/);
    const more = dialog.querySelector("details.inbox-more") as HTMLDetailsElement;
    expect(more.open).toBe(false);
    expect(more.textContent).toContain("New WireGuard path to the agent-browser service on VM 140");
    expect(more.textContent).toContain("New WireGuard path to VM 140's remote-desktop port (6080)");
    expect(more.textContent).toContain("Zielzustand auf dem Box-Host");
    expect(more.textContent).toContain("Job j1");
    // Lesereihenfolge: Karte, Grund-Feld, Knöpfe, dann erst das Eingeklappte.
    const order = Array.from(dialog.querySelectorAll("[data-testid=decision-card], textarea, .inbox-button, details.inbox-more")).map((element) => element.tagName);
    expect(order).toEqual(["DIV", "TEXTAREA", "BUTTON", "BUTTON", "DETAILS"]);
    await user.type(screen.getByLabelText(/Grund \(Pflicht\)/), "passt");
    await user.click(screen.getByRole("button", { name: "Freigeben" }));
    await waitFor(() => expect(posted(fetchMock, "/api/hermes/jobs/j1/approval")).toEqual({ decision: "approved", reason: "passt" }));
  });

  it("keeps the old view for a card without decision", async () => {
    serve([hermesCard()]);
    const user = userEvent.setup();
    render(<Inbox />);
    const dialog = await openDetails(user);
    expect(screen.queryByTestId("decision-card")).toBeNull();
    expect(dialog.querySelector("details.inbox-more")).toBeNull();
    expect(screen.getByText(/The update reviewer flagged G1\./)).toBeTruthy();
  });
});

describe("Handyansicht", () => {
  const css = readFileSync(path.join(__dirname, "styles.css"), "utf8");
  const rule = (selector: string, source = css) => {
    const match = source.match(new RegExp(`(^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`));
    return match ? match[2] : "";
  };
  const rem = (value: string) => Number(value.replace("rem", "")) * 16;

  it("stacks the buttons in one full-width column by default and splits only on wider screens", () => {
    expect(rule(".inbox-actions")).toMatch(/grid-template-columns:\s*1fr;/);
    const wide = css.match(/@media \(min-width: (\d+)rem\) \{\s*\.inbox-actions \{([^}]*)\}/);
    expect(wide).not.toBeNull();
    expect(rem(`${wide![1]}rem`)).toBeGreaterThanOrEqual(600);
    expect(wide![2]).toMatch(/grid-template-columns:\s*1fr 1fr;/);
    expect(rule(".inbox-button")).toMatch(/width:\s*100%;/);
  });

  it("keeps the decision bar under a decision card in view (sticky) with both buttons side by side", () => {
    expect(rule(".inbox-decide-bar .inbox-actions")).toMatch(/grid-template-columns:\s*1fr 1fr;/);
    expect(rule(".inbox-decide-bar")).toMatch(/position:\s*sticky;[\s\S]*bottom:/);
    expect(rule(".inbox-decision")).toContain("overflow-wrap: anywhere");
    expect(rem(rule(".inbox-more summary").match(/min-height:\s*([\d.]+rem)/)![1])).toBeGreaterThanOrEqual(44);
  });

  it("makes the decision buttons and finding rows big enough for a thumb (≥ 44 px)", () => {
    expect(rem(rule(".inbox-button").match(/min-height:\s*([\d.]+rem)/)![1])).toBeGreaterThanOrEqual(44);
    expect(rem(rule(".more-toggle").match(/min-height:\s*([\d.]+rem)/)![1])).toBeGreaterThanOrEqual(44);
    expect(rem(rule(".inbox-close").match(/min-height:\s*([\d.]+rem)/)![1])).toBeGreaterThanOrEqual(44);
    expect(rem(rule(".inbox-finding summary").match(/min-height:\s*([\d.]+rem)/)![1])).toBeGreaterThanOrEqual(44);
  });

  it("never gets wider than the phone", () => {
    expect(rule(".inbox")).toMatch(/width:\s*min\(48rem, 100%\);/);
    // Die Raster hinter "Mehr" dürfen auf 360 px nicht seitlich überlaufen.
    expect(rule(".two-column")).toContain("minmax(min(22rem, 100%), 1fr)");
    expect(rule(".three-column")).toContain("minmax(min(18rem, 100%), 1fr)");
    expect(rule(".inbox-reason,\n.inbox-expired-note")).toContain("overflow-wrap: anywhere");
    // Der Dialog füllt auf dem Handy den Bildschirm und scrollt selbst; erst
    // ab 40rem wird er ein Fenster in der Mitte.
    expect(rule(".inbox-overlay")).toMatch(/position:\s*fixed;[\s\S]*inset:\s*0;/);
    expect(rule(".inbox-dialog")).toMatch(/width:\s*100%;/);
    expect(rule(".inbox-dialog")).toMatch(/overflow-y:\s*auto;/);
    expect(css).toMatch(/@media \(min-width: 40rem\) \{[\s\S]*\.inbox-dialog \{[^}]*width:\s*min\(48rem, 100%\);/);
    const viewport = readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
    expect(viewport).toContain('name="viewport" content="width=device-width, initial-scale=1.0"');
  });

  it("renders every control of the details on a 360 px wide window", async () => {
    window.innerWidth = 360;
    window.dispatchEvent(new Event("resize"));
    serve([hermesCard()]);
    render(<Inbox />);
    const user = userEvent.setup();
    const dialog = await openDetails(user);
    const order = Array.from(dialog.querySelectorAll("h3, .inbox-reason, details, textarea, .inbox-button")).map((element) => element.tagName + (element.className ? `.${element.className.split(" ")[0]}` : ""));
    // Im Dialog: Absicht, Grund, Befunde, dann Grund-Feld und Knöpfe — in Lesereihenfolge.
    expect(order).toEqual(["H3.inbox-title", "P.inbox-reason", "DETAILS", "TEXTAREA", "BUTTON.inbox-button", "BUTTON.inbox-button"]);
  });
});

// Vorrang-Lauf (Karte t_2f6931f2): die Karte zeigt roh, was beim Bestellen lief.
describe("Vorrang-Lauf", () => {
  const force = {
    reason: "beb2bcd3 hängt seit 30.12. 13:08", stops: "beb2bcd3-9215-42e3-8fc0-4140cefa7cb7", readAt: new Date().toISOString(), note: null,
    active: [{ jobId: "beb2bcd3-9215-42e3-8fc0-4140cefa7cb7", intent: "Minecraft sauber stoppen", phase: "running", status: "running", startedAt: "2026-12-30T12:08:00.000Z",
      step: "1 stop minecraft", stepSince: "2026-12-30T12:08:05.000Z", attention: "operator: still runs after 6 h", logChars: 4711,
      lastMarker: "== 2026-12-30T12:08:05.000Z step 1/1: stop minecraft", lastLine: "Waiting for the server to stop...", error: null }],
  };

  it("shows the active run beside the decision card and in the old view", async () => {
    for (const card of [hermesCard({ force }), { ...decisionCard(), force }]) {
      cleanup();
      serve([card]);
      const user = userEvent.setup();
      render(<Inbox />);
      await openDetails(user);
      const block = screen.getByTestId("inbox-force");
      expect(block.textContent).toContain("Vorrang-Lauf: beb2bcd3 hängt seit 30.12. 13:08 — beendet zuerst Job beb2bcd3-9215-42e3-8fc0-4140cefa7cb7");
      expect(block.textContent).toContain("Aktiv: Job beb2bcd3-9215-42e3-8fc0-4140cefa7cb7 Minecraft sauber stoppen");
      expect(block.textContent).toContain("Schritt 1 stop minecraft");
      expect(block.textContent).toContain("Hinweis: operator: still runs after 6 h");
      expect(block.textContent).toContain("Protokoll: 4711 Zeichen; letzte Marke: == 2026-12-30T12:08:05.000Z step 1/1: stop minecraft");
      expect(block.textContent).toContain("letzte Zeile: Waiting for the server to stop...");
    }
  });

  it("says so when no run was active", async () => {
    serve([hermesCard({ force: { ...force, stops: null, active: [], note: "no host run is active" } })]);
    const user = userEvent.setup();
    render(<Inbox />);
    await openDetails(user);
    expect(screen.getByTestId("inbox-force").textContent).toContain("Kein aktiver Lauf beim Bestellen");
  });

  it("has no force block on an ordinary card", async () => {
    serve([hermesCard()]);
    const user = userEvent.setup();
    render(<Inbox />);
    await openDetails(user);
    expect(screen.queryByTestId("inbox-force")).toBeNull();
  });
});
