#!/usr/bin/env node
// Lastprobe des Ereignisstroms GET /api/hermes/events (Karte t_7bde8a77,
// doc/setup/agent-events.md). Nicht Teil von `npm test`.
//
// Startet die gebaute API (apps/api/dist) in einem Kindprozess mit in-memory-DB
// und COCKPIT_EVENTS_SSE=on, öffnet actors × streams Ströme (je Akteur ein
// Automation-Token mit dem Scope), lässt den Kindprozess rate Statuswechsel je
// Sekunde schreiben und misst CPU-Zeit und RSS des API-Prozesses vorher/nachher
// sowie die Latenz Wechsel → Ereignis (p50/p95/max). Ausgabe: JSON auf stdout.
//
//   npm run build && node test/events-load-probe.mjs [--actors 4] [--streams 4] [--rate 20] [--duration 30]
//
// Schonend fahren, z. B. `nice -n 19 taskset -c 0-1 node test/events-load-probe.mjs`.
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCOPE = "GET /api/hermes/events";
const STATUSES = ["running", "blocked_user_approval", "running", "completed"];

function option(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  const value = index > 0 ? Number(process.argv[index + 1]) : fallback;
  if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name}: expected a positive number`);
  return value;
}

function sample() {
  const cpu = process.cpuUsage();
  return { cpuUserMs: cpu.user / 1000, cpuSystemMs: cpu.system / 1000, rssMiB: Math.round(process.memoryUsage().rss / 1048576 * 10) / 10 };
}

// ── Kindprozess: die API ────────────────────────────────────────────────────
async function server(actors) {
  const dist = new URL("../apps/api/dist/", import.meta.url);
  const { createApp } = await import(new URL("app.js", dist).href);
  const { CockpitDatabase } = await import(new URL("db.js", dist).href);
  const { loadConfig } = await import(new URL("config.js", dist).href);
  const config = loadConfig({
    ...process.env, NODE_ENV: "development", COCKPIT_EVENTS_SSE: "on", COCKPIT_DB_PATH: ":memory:",
    COCKPIT_TMUX_MODE: "disabled", COCKPIT_PLANNER_RUNTIME: "demo-local", COCKPIT_INSTANCE_ROLE: "lab0",
    COCKPIT_EVENTS_MAX_PER_ACTOR: "64", COCKPIT_EVENTS_MAX_TOTAL: "256",
  });
  const database = new CockpitDatabase(":memory:");
  const app = await createApp({ config, database });
  const jobs = [];
  const tokens = [];
  for (let index = 0; index < actors; index += 1) {
    const actor = database.createUser(`probe-${index}`, `unusable-${index}-${Date.now()}`, "automation");
    tokens.push(database.rotateApiToken(actor.id, "probe", [SCOPE]));
    const session = database.upsertSession({ name: `probe-${index}`, ownerId: actor.id, tmuxSessionName: `probe-${index}`, tmuxBackend: "disabled", terminalUrl: null });
    jobs.push(database.createJob({ sessionId: session.id, kind: "runbook", subjectId: "hermes-change", status: "running", requiresApproval: false,
      output: { explanation: { phase: "queued", intent: "probe", reason: "Probe job." }, request: { operation: `probe-${index}` } } }));
  }
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  process.send({ type: "ready", address, tokens });
  process.on("message", (message) => {
    if (message.type !== "start") return;
    const before = sample();
    let changes = 0;
    const ticker = setInterval(() => {
      const job = jobs[changes % jobs.length];
      const status = STATUSES[Math.floor(changes / jobs.length) % STATUSES.length];
      database.updateJob(job.id, { status, output: { ...job.output, explanation: { phase: `p${changes}`, intent: "probe", reason: `Probe change ${changes}.` } } });
      changes += 1;
    }, 1000 / message.rate);
    setTimeout(() => {
      clearInterval(ticker);
      process.send({ type: "done", before, after: sample(), changes });
    }, message.durationMs);
  });
  process.on("disconnect", () => { void app.close().then(() => process.exit(0)); });
}

// ── Elternprozess: Ströme öffnen, messen ───────────────────────────────────
function percentile(sorted, fraction) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)];
}

async function openStream(address, token, latencies, counter) {
  const controller = new AbortController();
  const response = await fetch(`${address}/api/hermes/events`, { headers: { authorization: `Bearer ${token}` }, signal: controller.signal });
  if (response.status !== 200) throw new Error(`stream refused: ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let connected;
  const ready = new Promise((resolve) => { connected = resolve; });
  void (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop();
        for (const block of blocks) {
          if (block.startsWith(": connected")) connected();
          const data = block.split("\n").find((line) => line.startsWith("data: "));
          if (!data || !block.includes("event: job")) continue;
          latencies.push(Date.now() - Date.parse(JSON.parse(data.slice(6)).at));
          counter.events += 1;
        }
      }
    } catch { /* beendet */ }
  })();
  await ready;
  return controller;
}

async function main() {
  const actors = option("actors", 4);
  const streams = option("streams", 4);
  const rate = option("rate", 20);
  const durationMs = option("duration", 30) * 1000;
  if (process.argv[2] === "server") return server(actors);
  const child = fork(fileURLToPath(import.meta.url), ["server", "--actors", String(actors)], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const ready = await new Promise((resolve, reject) => {
    child.once("message", resolve);
    child.once("exit", (code) => reject(new Error(`api exited with ${code}`)));
  });
  const latencies = [];
  const counter = { events: 0 };
  const controllers = [];
  for (const token of ready.tokens) {
    for (let index = 0; index < streams; index += 1) controllers.push(await openStream(ready.address, token, latencies, counter));
  }
  child.send({ type: "start", rate, durationMs });
  const done = await new Promise((resolve) => child.on("message", (message) => message.type === "done" && resolve(message)));
  await new Promise((resolve) => setTimeout(resolve, 500));
  for (const controller of controllers) controller.abort();
  child.disconnect();
  const sorted = [...latencies].sort((a, b) => a - b);
  const cpuMs = (done.after.cpuUserMs + done.after.cpuSystemMs) - (done.before.cpuUserMs + done.before.cpuSystemMs);
  console.log(JSON.stringify({
    probe: "cockpit-event/v1 load", at: new Date().toISOString(),
    parameters: { actors, streamsPerActor: streams, openStreams: controllers.length, changesPerSecond: rate, durationSeconds: durationMs / 1000 },
    api: { before: done.before, after: done.after, cpuMsDuringRun: Math.round(cpuMs), cpuPercentOfOneCore: Math.round(cpuMs / durationMs * 1000) / 10 },
    changes: done.changes, eventsExpected: done.changes * streams, eventsReceived: counter.events,
    latencyMs: { p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), max: sorted.length ? sorted[sorted.length - 1] : null },
  }, null, 2));
}

await main();
