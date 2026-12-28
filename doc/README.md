# Documentation index

This repository uses `/doc` as the implementation planning hub.

## Setup

- `setup/project-charter.md` - product scope, constraints, assumptions, and open decisions
- `setup/copilot-squad-adoption.md` - Copilot Squad fit, caveats, and cloud-agent preparation
- `setup/dev-environment.md` - Codespaces/devcontainer role and how it complements cloud-agent setup
- `setup/agent-stack.md` - project-specific agents, skills, MCP strategy, and model guidance
- `setup/vps-handover.md` - VPS-local bring-up instructions, deployment files, and Copilot handover prompt
- `setup/borg-maintenance.md` - borg on the VPS: `cockpit-borg-action` (status, check, repair, DB access, backup sources), the DATEN block the cockpit reads
- `setup/notkopie.md` - the append-only second borg repository on a disk at box (own SSH and repository key, never prune/compact/delete)
- `setup/ausweichziel.md` - box as the nightly backup's fallback target: written only when Lab0 is unavailable (`cockpit-borg-action nacht`), status and the 30 h return path follow the target of the last successful run, monthly probe of box
- `setup/borg-retention.md` - the backup cleanup service on Lab0 (prune + compact, fixed bounds set in the cockpit, foreign deletions halt it until Jochen approves)
- `setup/wartet-auf-dich.md` - the start page after login: everything Jochen must decide as phone-friendly cards (approve/reject with a mandatory reason, countdown to envelope expiry, "re-order" once expired), everything else behind "Mehr"; James forwards the direct link via Telegram
- `setup/agent-events.md` - job events for agents as Server-Sent Events (`GET /api/hermes/events`, `cockpit-event/v1`): switch, format, kinds, filters, Last-Event-ID/resync, limits, proxy settings
- `setup/telegram-freigabe.md` - Jochens Ja per Telegram for class A on box (throwaway guests and ports only inside the workshop network vmbr1): the Cockpit's own bot offers the stopped run, his tap approves exactly that plan once; on VPS and Lab0 the same for a stopped self-update with a verified Opus second review whose findings are all quoted from the reviewed material, the diff or its unchanged context (never G6, G10, injection); everything else stays the Cockpit click
- `setup/host-run.md` - the general host door: shell steps as root behind lock (signed envelope), doorkeeper (isolated reviewer) and safety net (borg + machine snapshot) — per instance role vps, lab0 or box; section 2d: static syntax test, plan preview and the orderer's plan review before the doorkeeper (`COCKPIT_PLAN_REVIEW`, default off in the code; on the hosts set by the API drop-in `zz-plan-review.conf` of both deploys, not by `api.env`)
- `setup/box-bootstrap.md` - instance box (Proxmox host): first install through the signed one-time door, planner key encrypted to the box certificate, James' bearer from a hash

## Services

- `services/target-architecture.md` - components, trust boundaries, security model, runtime topology
- `services/execution-control-model.md` - multi-agent planning, safety review, hooks, and bounded execution model

## Migration

- `migration/implementation-plan.md` - phased rollout plan, milestones, and acceptance goals
- `migration/copilot-cloud-agent-brief.md` - implementation brief for GitHub Copilot cloud agent
