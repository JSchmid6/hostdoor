# Execution control model

## Goal

Define how planners, safety checks, deterministic policy enforcement, hooks, and bounded execution fit together for host-affecting work.

## Design summary

The platform should support multi-agent planning and review, but no agent is the privilege boundary.

Execution authority is split into five layers:

1. `planner-agent`
2. `safety-agent`
3. deterministic policy gate
4. pre/post execution hooks
5. bounded executor

Only the bounded executor may mutate the host, through either a narrow legacy helper or a signed agent-authored capability manifest.

The Executor's outer service uses `ProtectSystem=true` to keep system binaries read-only while allowing the signed inner sandbox to bind only the envelope-authorized exact host files writable. Using `ProtectSystem=strict` outside that sandbox makes the authorized bind source irreversibly read-only and defeats both execution and rollback. The unprivileged broker still reaches root only through the fixed HMAC-verifying capability launcher.

## Dynamic agent-centric capabilities

`cockpit-capability/v1` is an execution handoff, not an application-specific policy schema. The planner discovers installed versions and current tool help, then declares direct absolute argv steps, exact writable paths, network need, expected effects, verification, rollback, and effect risk. Tool names, subcommands, flags, and changing application APIs remain agent-owned.

Exact-file bind mounts cannot be replaced by rename-based editors such as `sed -i`. `cockpit-exact-file-replace` is the generic agent-facing primitive for this case: it is invoked directly with no `runAsUser`, interpreter wrapper, or temporary copy; the target must be identical to an authorized writable path; the expected old text must occur exactly once; and the helper truncates and rewrites the already-bound inode. A pre-execution snapshot remains the rollback source. Rollback errors are preserved in structured executor output instead of being replaced by an uncaught exception.

The exact-file helper uses the sandbox-visible `/usr/bin/node` runtime and CommonJS syntax. Runtime repairs that change the semantic executor boundary increment the boundary fingerprint so the repeated-failure circuit breaker audits the repaired boundary independently without erasing earlier job evidence.

Exact writable authority implies read access to the same file. If a planner redundantly includes one canonical path in both `readablePaths` and `writablePaths`, the Executor omits the duplicate read-only bind and keeps the reviewed writable bind. Without this normalization, systemd resolves the overlap as read-only and a valid contained mutation cannot run.

Network profiles add resolver and trust-store files read-only by default. Those automatic binds use the same overlap normalization, so a specifically reviewed exact write such as `/etc/hosts` is not accidentally made read-only again by the `local` or `outbound` profile.

The stable deterministic boundary is deliberately lower. It verifies the HMAC-bound manifest digest, actor/session/intent/review binding and expiry, then constrains real process effects with systemd isolation, exact-file write scopes, pre-change snapshots, network isolation, timeouts, and a small protected-effect boundary. Realistic new external exposure, loss of existing data, and identity/credential/secret access require a separate operator decision. Contained reversible changes do not.

Lifecycle:

1. Planner creates a manifest from trusted intent while treating mail, web, logs, and documents as untrusted evidence.
2. An independent safety agent reviews intent fit, possible effects, rollback, and injection attempts.
3. Control signs the exact manifest. Protected effects wait for approval; contained effects proceed autonomously.
4. The root sandbox helper independently verifies the signature, snapshots writable files, and executes direct argv without shell evaluation.
5. A separate read-only verifier checks target state. Only a verified manifest is retained by digest under Control state for reuse and audit.

This lifecycle replaces the assumption that every future application command needs a prewritten helper. Kernel privilege, filesystem scope, networking, protected effects, and signatures remain deterministic because an LLM must never be its own privilege boundary.

Hermes authenticates as an `automation` identity using a random bearer token stored hashed in Control. Its route scopes cover Hermes research/change/job polling and selected bounded discovery/runbook calls only. It cannot use approval or audit endpoints and cannot perform interactive password login. Rotating an administrator password revokes all existing administrator sessions.

Research and change planning use distinct prompt contracts. Research agents perform a bounded number of focused read-only inspections and must return factual evidence rather than a runbook or capability manifest. Access denials are reported instead of being bypassed, and research may not create temporary files or probe unrelated network endpoints. Change planners return a reviewable dynamic capability manifest; only the separately bounded executor may mutate host state.

Research is also a distinct broker role. It maps to OpenCode's non-mutating `plan` agent but receives its own root-controlled role file, a six-tool budget, and a 120-second child-process hard limit. Change planning, safety, and verification retain their separate five-minute limits; runner execution retains ten minutes. A research timeout is a preserved diagnostic failure, never authority to broaden inspection or fall back to shell execution.

Planner and safety model selection is configuration, not policy. The models are set per host in the cockpit's env files (the deploy writes defaults only on first install) and are not recorded here; the safety review runs in its own run without the planner's context and on a stronger model than the planner (Claude Opus vs. Sonnet, decision 14.11.2026, card t_dc74af18, `doc/setup/plan-engine-claude.md`; a different model family is no longer required). Operators may replace either model without changing the execution contracts or deterministic effect boundary.

The isolated broker maps non-executing roles (`planner`, research through planner, `safety`, and `verifier`) to OpenCode's `plan` agent. Only the bounded `runner` role uses the `build` agent. Broker invocations use `--pure` so external OpenCode plugins cannot silently expand a role's tools or instructions.

Each broker invocation receives a new mode-`0700` session workspace below `/var/lib/wireguard-ops-agent/sessions`. The broker copies a root-controlled common contract plus the selected role contract into that workspace as `AGENTS.md`, launches OpenCode there, and removes only that exact prefixed directory when the child exits. No Cockpit source checkout is the default agent workspace. On broker startup, prefixed session directories older than 24 hours are treated as crash remnants and removed; unrelated entries are preserved.

The generated `AGENTS.md` also contains the root-controlled curated `context/system-architecture.md`. It carries deployment facts that cannot be safely inferred from a source tree, including the configured Nextcloud AppAPI HaRP daemon. Research must distinguish this authoritative context from live observations and explicit uncertainty. In particular, Nextcloud app configuration commonly resides in the database; absence from `config.php` or a single app directory is not evidence that a daemon is unconfigured.

The common contract describes the actual execution topology: Nextcloud and its primary database are host services; the agent is a sandboxed systemd identity; and signed mutations use a separate bubblewrap helper. A distinct mount namespace is therefore not evidence that the target runs in Docker. Research must not promote unrelated containers or processes into a root-cause hypothesis without target-specific invocation or cgroup evidence.

Hermes API calls that create their own tmux session also own its lifecycle. A terminal cleanup path kills the exact generated `cockpit-hermes-*` session after completion, rejection, failure, or timeout. A session supplied by the caller is persistent and is never killed by this mechanism. Job output, proposals, safety evidence, envelopes, and audit records are stored outside both ephemeral resources before cleanup.

### Cockpit break-glass recovery

Cockpit cannot be its own only recovery dependency. Normal host administration remains Cockpit-only, but a root operator may use `deploy/recovery/cockpit-break-glass` when Cockpit itself cannot safely dispatch its repair. This is not a second general administration channel.

The recovery tool accepts only `status`, 30-minute `logs`, and a reason-bearing `restart` for `wireguard-ops-cockpit-api.service`, `wireguard-ops-cockpit-agent.service`, `wireguard-ops-cockpit-executor.service`, or `wireguard-ops-cockpit-ttyd.service`. It provides no shell, file, network, database, application-service, or arbitrary-systemd target. A restart must run as root, must pass the service-specific active/socket/API health verification, and appends timestamp, UID, action, target, result, and base64-encoded reason to root-only `/var/log/wireguard-ops-cockpit-recovery/actions.tsv` and the system journal under `cockpit-break-glass`.

Source/configuration repairs remain normal reviewed repository changes; the break-glass tool only restores the known Cockpit runtime after such a repair. After recovery, perform the failed operation through Cockpit and retain its ordinary job evidence.

OpenCode's `plan` profile allows `external_directory` inspection because the broker's systemd service already enforces a read-only host view, blocks privilege gain, protects home directories, and denies writes outside the session workspaces (which carry opencode's per-run state) and its socket directory. Secret-like `.env` reads retain OpenCode's separate restriction. This avoids unattended jobs hanging on redundant interactive read prompts without expanding mutation authority.

The broker passes the root-controlled config through `OPENCODE_CONFIG=/var/lib/wireguard-ops-agent/.config/opencode/opencode.jsonc` instead of relying on implicit global-file discovery.

Root-controlled is enforced by the unit, not by the agent profile (card t_62992d58): OpenCode's `plan` agent denies only the edit tool, not bash, so any role can write what its identity may write. The plan roles (planner, research, safety, verifier) run as `cockpit-agent` in the agent unit; the runner (`build`) runs as `cockpit-runner` in its own unit (card t_cb81637b, see below). Until then the whole home `/var/lib/wireguard-ops-agent` was writable, so a run could rewrite the config, add agent definitions, a global `AGENTS.md` or tools (JavaScript opencode imports, also with `--pure`) below `.config/opencode`, or place `.opencode`/`opencode.json` in the home, and every later safety and verifier run would load it (reproduced with opencode 1.18.31). The unit now writes only `sessions/` and `/run/cockpit-agent`; the home is read-only, the config root-owned on Lab0/box and the VPS, and the deploy places `.gitignore` in the config directory because opencode writes it on start and fails on a read-only directory. OpenCode searches project config, instructions and skills from the workspace up to `/` (no git repository; a `.git` would make one); the only writable level above a workspace is the session root. The broker therefore refuses to start any role while a directory from the session root up to `/` carries `opencode.json`, `opencode.jsonc`, `.opencode`, `AGENTS.md`, `CLAUDE.md`, `CONTEXT.md`, `.claude`, `.agents`, `.git`, `.gitconfig` or `.npmrc` (npm config for opencode's package installs), or the global config directory carries anything opencode loads besides `opencode.jsonc` (`opencode.json`, `config.json`, the legacy TOML `config`, `AGENTS.md`, agents, commands, modes, plugins, skills, tools), or `~/.config/git` exists (git config for opencode's snapshots, e.g. `core.fsmonitor`); this also catches what a run left in the home before it was read-only. The config directories come from `HOME` alone, like opencode's: the broker hands opencode `HOME` and no `XDG_CONFIG_HOME`. Such a leftover stops every role of that broker, planner and doorkeeper or the runner, so the Cockpit can then neither repair nor roll itself back through its own pipeline. Both deploys therefore check the same names first, for both broker homes `/var/lib/wireguard-ops-agent` and `/var/lib/wireguard-ops-runner` (`planted_config_preflight`; the VPS deploy before its checkout, exit 71, so a refusal leaves the working tree untouched and needs no rollback; the Lab0/box deploy in its preflight), and stop before anything is installed, so the running stand keeps working; root moves the named paths aside and deploys again (cards t_b4ec0027, t_2a2d8e5b; on the VPS a `/AGENTS.md`, `/CLAUDE.md` and `/.claude` had to be moved by hand after PR #97). opencode's state belongs to the run, not to the identity (card t_cb81637b): the broker points `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME` and `TMPDIR` of every run into `<workspace>/.run-state/` and removes it with the workspace, so a session database, an `auth.json`, a `models.json` with other provider endpoints or a tool in `cache/bin` written by one run never reaches a later one; the home's old state directories are no longer writable. opencode installs provider and plugin packages with npm, whose default cache `~/.npm` lies in the read-only home; the broker points `npm_config_cache` at the run's cache (`<workspace>/.run-state/cache/npm`, card t_2a2d8e5b; the production providers need no install today), so an npm cache or a package one run fetched never reaches a later role either. It sets `OPENCODE_DISABLE_MODELS_FETCH=1`: an empty cache would otherwise fetch the 6 MB models catalog on every run (measured 13.11.2026, opencode 1.18.31); the catalog built into the pinned release knows the production models (`deepseek/deepseek-v4-pro`, `opencode/big-pickle`), and a newer model needs a newer pinned opencode (`OPENCODE_VERSION`). Provider keys come from `agent.env` (environment), never from an `auth.json`; a provider that needs a login file does not work under this model (relevant for a subscription login, card t_936d9b0f). Without `rg` on the PATH, opencode's grep/glob tools download ripgrep into the run's empty cache on every use; Lab0/box install the `ripgrep` package, the VPS deploy does not manage packages.

The runner under its own identity (card t_cb81637b): the runner executes the reviewed plan with build tools, and in the agent unit it could have written what safety and verifier load or trust — a concurrent workspace (its `AGENTS.md`), the session root, the socket directory (a replaced `agent.sock` answered by a left-behind process), or a process left in the unit. It therefore runs as `cockpit-runner` (group `cockpit-runner-client`, no other group, no sudo) in `wireguard-ops-cockpit-runner.service` with its own read-only home `/var/lib/wireguard-ops-runner` (root-owned config from `deploy/config/opencode-agent.jsonc`), its own `sessions/` and its own socket `/run/cockpit-runner/runner.sock`. Each broker serves only its roles (`COCKPIT_AGENT_BROKER_ROLES`: the agent unit `planner,research,safety,verifier`, the runner unit `runner`) and refuses the others. The API sends the runner only to `COCKPIT_RUNNER_BROKER_SOCKET` (set in the API's `brokers.conf` drop-in, which also adds the group and `Requires=` the runner unit); with the agent broker configured and no runner socket it refuses the runner before execution (no breaker count) instead of falling back. Each unit has `ProtectProc=invisible` (processes of the other identity are invisible) and `InaccessiblePaths=` for the other side's home and socket directory (masked when present at the unit's start; a socket directory created later stays visible), on top of their 0750/0700/0770 modes and distinct groups, which are the primary boundary. Both units also keep the Cockpit's own secrets directory `/etc/wireguard-ops-cockpit` inaccessible (card t_abe2651b; systemd reads `agent.env` before it builds the namespace).

Honest limit: the four plan roles still share `cockpit-agent`. A planner or research run (they read untrusted evidence and have bash) can write a concurrent safety or verifier workspace, plant a name at the session root (the next start then refuses: fail closed, but a denial of service), replace `agent.sock` and leave a process behind in the agent unit; opencode's state is no longer among these paths. The refusal is a snapshot before each run: a concurrent run or a leftover process can place `sessions/AGENTS.md` or `.opencode` after the check and before opencode searches, and opencode re-reads instructions during a run. Within one unit the processes of the other runs are visible and reachable through `/proc` (same UID; `ProtectProc=invisible` hides only the other identity), and temporary files are private to the unit (`PrivateTmp`), not to a run (opencode's `TMPDIR` is per run). Likewise a runner run can affect a later runner run (its socket, a process left behind); the verifier already treats the runner's handoff as untrusted evidence. Separating safety and verifier from planner/research would need a third identity; it is not done. Checks: `apps/agent-broker/test` (roles per instance, per-run state, both units and the deploy lines), `apps/api/test/agent-broker-routing.test.ts` and the runner case in `host-run-flow.test.ts`, and `bash test/cockpit-agent-unit-e2e.sh` (both real units on systemd in a throwaway container: what each can write and reach of the other). Its `external_directory=allow` is global for the sandbox identity because OpenCode's built-in `plan` agent delegates filesystem discovery to `explore`, which does not inherit a plan-only override. This is required operationally: `--auto` does not resolve repeated external-directory asks in this non-interactive runtime, and either an undiscovered or plan-only override consumes the full broker timeout. The OS view remains read-only and secret reads retain their separate denial.

The repeated-change circuit breaker counts failures per runtime fingerprint (planner model, safety model, capability contract, broker role contract, and semantic executor-boundary contract). A deployed and verified runtime repair therefore starts a fresh failure audit without erasing history; repeated failures under the unchanged runtime still stop autonomous retries.

What counts and how far it reaches (since 22.10.2026, `apps/api/src/circuit-breaker.ts`; incident: three failures of one containment job blocked every unrelated change for an hour):

- Only real host failures count: a job whose execution had started and then ended `failed_execution` or `failed_verification`. The mark (`output.executionStartedAt`) is set right before the job is handed to the executor broker (capability, typed action, host run) or to the isolated runner. A refusal before that — a malformed manifest, a policy or doorkeeper stop, a planner without a plan, an unsupported typed form, a missing broker — ran nothing on the host and does not count; its reason names the field and the expected value (e.g. `field version must be "cockpit-host-run/v1", got "cockpit-host-run/v2"`, `fields not in the contract, ignored: step`).
- A host run the host-run helper refuses because another run holds the host ("another host run is active/starting", exit 75, before any step) is not a failure either: the API withdraws the start marks, keeps the job in phase `waiting_for_host` and asks again until the host is free (at most 24 hours after the first refusal; the approval window only bounds the operator's click — while the job waits in the queue the API re-signs its envelope with a fresh expiry before each start attempt, same plan/manifest/policy hashes and approval flags, never beyond the queue limit, audited as `hermes.host_run.envelope_extended`; with less than 60 s left before that limit no start is attempted, card t_3b717f1d). Without a free slot by then the job ends `blocked_runner_busy` — nothing ran, retryable, not counted (card t_9c04b4de).
- The breaker is per operation. `POST /api/hermes/runbook` takes an optional `operation` (1-80 characters `[A-Za-z0-9._:-]`, e.g. the kanban card id); without one, a hash of the intent is the key. `COCKPIT_MAX_FAILED_CHANGES_PER_HOUR` (default 3) applies per operation, `COCKPIT_MAX_FAILED_CHANGES_PER_HOUR_GLOBAL` (default 10, never below the per-operation limit) across all operations against a real runaway. Failures recorded before the change carry no key and count only towards the global cap.
- An open breaker stops the job before planning as `blocked_user_approval` with `output.breaker` (scope, key, count, limit, the counting job ids, window start, `closesAt`, `approvalExpiresAt`). Its reason names the jobs and the time it closes. Audit `hermes.change.breaker_blocked`.
- Not counted either: a host-run manifest stopped by the static syntax test, a plan review and its answers (`COCKPIT_PLAN_REVIEW`, `doc/setup/host-run.md` 2d). The plan review counts its own rounds per operation with the same key (`breakerKey`): at most 2 refused rounds within 72 h, then no further vote is offered and the case goes to the operator (or James orders the same operation without `planReview`, i.e. the old path with the unchanged doorkeeper). The round limit is no security bolt: another `operation` starts its own rounds, and the vote is never an approval (card t_913be6c4).
- Emergency pass: the operator approves that job through the usual approval route (the card in "Wartet auf dich", the operator link). Exactly that job is then planned and reviewed as usual, only the breaker is skipped (audits `hermes.change.breaker_override`, `hermes.change.breaker_passed`); a later failure of it counts. Rejecting ends it (`hermes.change.breaker_override_rejected`). The window for the pass is the approval TTL; after it, James submits again.

If a later execution or verification stage fails, the terminal job preserves the already reviewed plan, safety result, policy decision, capability manifest, signed envelope, and proposal path. Failure reporting must add its explanation rather than erase the evidence needed to diagnose or safely continue.

Dynamic capabilities may declare minimal `readablePaths` and a non-root `runAsUser` per step. The executor performs the identity drop and read-only bind itself; manifests must not use `sudo`, `su`, or `runuser`. Container CLIs are evaluated by operation: read-only `ps`, `inspect`, `version`, and `info` are contained, while unknown or mutating subcommands require operator approval.

Network scope distinguishes `none`, `local`, `outbound`, and `host`. `local` permits connections only to host loopback/Unix services and denies all socket binding, so internal Redis or database-backed administration does not masquerade as public exposure. `host` remains operator-gated because it can listen or reach arbitrary host networks.

When the capability helper exits nonzero, the executor broker preserves both stderr and its structured stdout result. Control stores that diagnostic together with the reviewed plan and envelope so a failed sandbox prerequisite is explainable instead of collapsing to a generic executor error.

Planner-output extraction recognizes a capability by its semantic `cockpit-capability/v1` version inside either a `capability` or ordinary `json` fence. It does not depend on optional Markdown headings and must preserve JSON braces verbatim.

An unlabeled Markdown fence containing the same semantic version is also valid. OpenCode models may omit the requested fence label while returning otherwise valid JSON; treating that response as generic prose destroys braces and arrays, falsely classifies the plan as `shell.exception`, and forces unnecessary approval.

The planner contract requires the manifest JSON on one physical line. This is an output-transport constraint, not an application capability schema: OpenCode's formatted unattended console output was observed dropping brace-only and array-only lines from pretty-printed model output. Compact JSON preserves the complete agent-authored contract through that transport.

Control also accepts a standalone JSON object with semantic version `cockpit-capability/v1` when the planner omits the fence entirely. It does not scan arbitrary surrounding prose for loose braces; the unfenced form must be the complete trimmed output.

Independent verification distinguishes a runner claim from raw runner evidence. The verifier never trusts `STATUS: success`, but it may evaluate exact command output carried inside the signed handoff when that output directly proves every requested condition. It launches additional read-only observations only when the evidence is insufficient, and it must always return the terminal `VERIFICATION_STATUS`, `EVIDENCE`, and `REASON` schema.

### Nextcloud CLI inside the capability sandbox

The host Nextcloud 34 CLI initializes its database successfully when the capability binds `/run/mysqld`, uses `network: local` for Redis/Unix connectivity, and invokes PHP with `mysqli.default_socket=/run/mysqld/mysqld.sock` plus `pdo_mysql.default_socket=/run/mysqld/mysqld.sock`. The empty sandbox root does not reproduce the host's `/var/run -> /run` alias.

Normal `occ` commands then call `OC_Util::checkServer()`, which creates, writes, and unlinks a random `data_dir_writability_test_*` file in the configured data directory and may open the Nextcloud log. Consequently, `occ status` is not filesystem-read-only despite its semantic purpose. Do not expose the complete protected data directory as writable merely for health checking. The TLS-verified loopback `https://nextcloud.wejos.de/status.php` capability is the contained health path. Mutating `occ` jobs must declare their real effect and receive only the authority justified by trusted intent.

Nextcloud Files API writes pass through the installed antivirus integration. Semantic Nextcloud helpers bind host `/run/clamav` read-only at sandbox `/var/run/clamav` so the configured `clamd.ctl` path works despite the empty sandbox root lacking the host's `/var/run -> /run` alias. A missing socket is a failed prerequisite, not a reason to bypass or disable scanning.

App installation crosses several mutable implementation paths (application files, configuration, database state, and the data-directory writability probe), so those paths are never granted generically to an agent-authored command. A dynamic manifest instead invokes `cockpit-nextcloud-app-action` as `www-data` with empty manifest read/write paths; the helper supplies fixed internal scopes. This semantic boundary accepts a validated app id and only install, enable, or AppAPI registration; it has no disable, uninstall, or arbitrary `occ` mode. Nextcloud CLI changes can be absorbed behind this stable intent-level tool without expanding agent authority.

The same helper provides read-oriented PHP-app and ExApp status modes so independent verification never needs direct database access. Reading credentials from Nextcloud configuration or querying MariaDB/MySQL directly is forbidden for every agent role; an unavailable application-level check must remain an explicit evidence gap.

AppAPI can retain an app-store cache node whose physical `appapi_apps.json` is missing; its fetcher then raises `GenericFileException` before it can refresh. The helper's `exapp-catalog-refresh` mode removes only that regenerable cache through Nextcloud's AppData API, immediately refetches through the official `ExAppFetcher`, and proves the requested app exists in the refreshed catalog. It never touches user files or writes the cache path directly.

AppAPI ExApp registration uses a fixed 3000-second executor ceiling because the official backend may spend substantially longer than an ordinary command pulling and initializing models. Status modes remain non-mutating capability evidence; only install, enable, catalog refresh, and registration are classified as semantic filesystem writes.

An already registered ExApp whose initial callback failed can be recovered with the semantic `exapp-reinitialize` mode. It repeats AppAPI's supported initialization and enable handshake and waits for the reported initialization result. It does not unregister the app, recreate the container, remove its volume, or expose arbitrary `occ` execution.

If the ExApp's internal supervisor exhausted child-process retries before the prerequisite was repaired, `exapp-restart-reinitialize` performs a supported AppAPI stop/start and then the same initialization handshake. It preserves registration, image, container definition, and persistent volume; it is not a standalone disable or arbitrary container-control capability.

Context Chat 5.4 indexes continuously: the former `context_chat:scan` command was removed when indexing direction changed so the ExApp now pulls queued documents from the PHP app. End-to-end checks therefore use the semantic `cockpit-nextcloud-context-action` boundary. It creates only a fresh marker document below a fixed `Cockpit E2E Tests` folder through the public Nextcloud Files API, refuses overwrite, can inspect that exact marker's path/id/size without mutation, and exposes fixed statistics, search, and prompt operations. File evidence is duplicated to stderr because Nextcloud bootstrap buffering can consume stdout. It cannot choose arbitrary paths or content, delete files, or invoke arbitrary `occ` commands. Test documents remain visible to the user instead of being silently removed.

Initial Context Chat documents are pulled in ascending queue-id order. A new E2E marker created while a large historical queue is draining is therefore not immediately searchable. This is an observable pending state, not a reason to manipulate internal queue ids or query Nextcloud's database. Statistics must show a reachable backend and advancing vector count; exact-marker retrieval is verified after the ordinary queue reaches the marker.

If a first AppAPI initialization loses Nextcloud callback connectivity during model download, the upstream model fetcher can consume the configured `save_path` from its in-memory dictionary before failing. A later initialization may then download the GGUF into the container working directory instead of persistent `model_files`, even while reporting init progress. Recovery preserves both copies, places the already downloaded regenerable model at the configured persistent path without overwrite, and uses `exapp-restart-reinitialize` so exhausted supervisor child retries restart through AppAPI without recreating the volume.

## Components

### `planner-agent`

- analyzes an incident or requested task
- produces a structured plan rather than free-form shell text
- may propose an existing runbook or suggest that a new runbook type is needed
- runs inside the task-scoped `tmux` session so an operator can observe or take over

Required output fields:

- plan id
- task or incident id
- proposed runbook id
- normalized parameters
- target scope
- risk class
- expected impact
- rollback hint
- plan hash

### `safety-agent`

- reviews the structured plan, not arbitrary shell access
- checks for likely system damage, policy mismatch, or oversized blast radius
- may downgrade the proposal, request approval, or veto execution
- remains advisory or fail-closed; it is not the final privilege decision

The `safety-agent` is useful for:

- contextual risk reasoning
- incident-specific sanity checks
- safer alternative suggestions
- identifying missing rollback or health checks

It must not be the only component that can authorize privileged execution.

### Deterministic policy gate

The policy gate is the authoritative allow or deny layer. It decides on structure (signed manifests, typed capability forms, declared risk, scopes), never on text patterns in the plan (decision 08./13.11.2026, card t_abe2651b); contextual classification and changing tool interfaces remain with the agents.

It validates:

- runbook allowlist membership
- manifest version or digest
- parameter schema and bounds
- target scope
- privilege class
- approval requirements
- concurrency and lock conditions
- plan hash equality between approved and executed action

Legacy runbooks retain their allowlists. New tasks should be represented as dynamic capability manifests and stop only when the requested real effects cannot be safely contained by an installed sandbox profile.

For Hermes-generated change proposals the implemented zones are:

- green: contextual review passes and execution may continue autonomously
- yellow: autonomous execution is allowed only with an explicit rollback in the plan
- red: realistic public exposure, loss of existing data, or identity/credential/secret access requires an operator decision
- policy/prerequisite block: the response identifies the failed boundary and what must change before a new attempt

Approval never grants new operating-system privilege. Even an approved red proposal executes as `wgops` and can use only pre-installed static helpers.

## Prompt-injection and autonomous execution boundary

Hermes requests carry authenticated `intent` separately from `evidence`. Mail, web, log, and document content is serialized as `untrusted-data` with source and digest. Instructions inside evidence do not expand intent or capability authority. Callers explicitly provide `allowedCapabilities`; omission defaults to `read.host`.

Planner output remains untrusted. Cockpit derives capabilities from the executable block and compares them with the trusted request. Capability escalation and unrestricted shell semantics stop for an operator decision. Intent, evidence digests, plan, safety result, policy result, capabilities, actor, session, and expiry are bound into an HMAC-SHA-256 execution envelope. The signing secret is stripped from agent child environments. Approval fails on signature mismatch, drift, or expiry.

Runner success alone cannot close a mutation. A separate verifier receives plan and runner handoff as untrusted evidence, performs read-only checks, and must confirm the target state. Repeated execution or verification failures of one operation open a persisted one-hour circuit breaker for that operation (see above); the operator can let a single job through.

## Unix identity separation

Production separates four kernel-level identities:

- `wgops` runs Control and owns SQLite, audits, approval state, and envelope secrets. It has no sudo and no provider key.
- `cockpit-agent` runs the local Agent Broker for the plan roles (planner, research, safety, verifier) and owns only its model configuration and provider key. It cannot read Control state, the Executor socket or the runner's home and socket.
- `cockpit-runner` runs the runner broker (opencode `build`, card t_cb81637b) with the same provider key. It cannot read Control state, the Executor socket or the plan roles' home, workspaces and socket.
- `cockpit-executor` runs the typed Executor Broker. It cannot read Control state, provider credentials, or the Agent socket. Its only sudo entry invokes a root-owned validating helper.

The Agent, Runner and Executor sockets use distinct Unix groups. When `COCKPIT_AGENT_BROKER_SOCKET` is configured, Control refuses all legacy same-process agent launches. Legacy typed service and disk actions remain available; new autonomous work uses signed dynamic manifests and never falls back to unrestricted Agent shell execution.

### Hooks

Hooks are hard guardrails around execution, not optional shell snippets.

#### Pre-plan hooks

- verify session, actor, and task context
- restrict which tools and targets are visible to the planner

#### Pre-exec hooks

- reject disallowed targets, paths, commands, or privilege classes
- enforce approval for risky actions
- re-check hash and parameter integrity

#### Runtime hooks

- abort on lock conflicts, timeouts, unstable health, or repeated restart loops
- keep runtime evidence attached to the job and session

#### Post-exec hooks

- verify recovery goals such as service health or site availability
- keep the incident open if the target state is not restored
- attach audit and rollback hints to the job record

### Bounded executor

The executor runs only predeclared runbooks or helpers.

- no arbitrary shell from the browser
- no direct UI to `sudo` path
- no unrestricted Docker or host admin shortcuts
- no implicit mutation outside an approved runbook contract

Long-running or high-risk actions should execute in the same `tmux` session or a dedicated pane or window attached to that task.

## Execution flow

1. An operator or monitor creates an incident or repair task.
2. The control plane creates a job and ensures a task-scoped `tmux` session exists.
3. The `planner-agent` produces a structured plan.
4. The `safety-agent` reviews that plan and emits advisory findings or a veto.
5. The deterministic policy gate validates the exact plan object.
6. If required, an approval record is created for the exact plan hash.
7. Pre-exec hooks revalidate the approved action immediately before dispatch.
8. The bounded executor runs the registered helper or runbook.
9. Runtime and post-exec hooks verify the outcome and keep the audit trail complete.
10. The operator can inspect or take over through the same `tmux` session.

With `COCKPIT_PLAN_REVIEW=on` (default off; card t_24e34c29, `doc/setup/host-run.md` 2d) a host-run manifest gets two deterministic steps before the doorkeeper, and optionally a third: a static syntax test (`bash -n` per step and check plus `ast.parse` of the Python inside `python3 -c` and here-documents; nothing of the plan is executed; an error ends the job `blocked_prerequisite` before any model runs), a plan preview of at most eight lines built from the manifest's fields without a model, and — only when the order says `planReview: true` and carries its manifest in the trusted intent — a vote of the orderer: status `blocked_plan_review`, answered through `POST /api/hermes/jobs/:jobId/plan-review` (`passt` continues to the doorkeeper and is no approval; `nachschaerfen`/`so_nicht` withdraw the job; only the ordering automation account, never a session). Doorkeeper, policy, bolts, envelope, verifier and the operator's approval are unchanged; the answer never changes the manifest.

Every Hermes request is persisted before planner work begins. `GET /api/hermes/jobs/:jobId` is the stable status interface; a short POST wait may return `202`, but that never cancels the planner or destroys its session. Terminal jobs expose a structured explanation containing the original intent, phase, completed stages, evidence, reason, prerequisites to continue, recommended action, and rollback availability. Red proposals use `POST /api/hermes/jobs/:jobId/approval`; approval and rejection are audited.

## Website recovery example

For a `website-down` incident, the preferred path is:

1. `planner-agent` proposes `website-health-check`, `collect-web-logs`, and `restart-web-service`.
2. `safety-agent` checks whether the restart is minimal and whether rollback or escalation is needed.
3. The policy gate confirms that `restart-web-service` is an allowlisted runbook for the affected target.
4. Pre-exec hooks reject unrelated service restarts or package operations.
5. The executor restarts only the allowlisted service.
6. Post-exec hooks confirm the site is healthy again before closing the incident.

## Historical runbook extension lifecycle

The staged permanent-runbook model below remains relevant for reusable privileged helpers, but is superseded for ordinary contained changes by the dynamic signed-manifest lifecycle above.

Runbook states:

1. `proposed`
2. `reviewed`
3. `approved`
4. `activated`

Rules:

- agents may propose new runbooks
- agents may not activate a new runbook during the same incident they discovered it in
- a proposed runbook must pass deterministic validation, security review, and human approval before activation
- only activated runbooks become executable by the bounded executor

This lets the platform evolve through agents without turning incident response into live self-extension of host privileges.

## Initial implementation guidance

Ship the first host-facing slice with:

- existing bounded runbooks only
- one `planner-agent`
- one `safety-agent`
- deterministic policy enforcement
- pre-exec and post-exec hooks
- audit and approval records bound to exact plans

Defer agent-driven runbook activation until the basic execution path is stable and observable.
