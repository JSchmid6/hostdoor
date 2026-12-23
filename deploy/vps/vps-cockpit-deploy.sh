#!/bin/bash
# vps-cockpit-deploy.sh — the reviewed deploy script of the Cockpit on the VPS
# (Contabo vmd61162, WireGuard 10.0.0.1). Counterpart of Lab0's
# homeserver-cockpit-deploy.sh for the self-update runner.
#
# Called by cockpit-self-update-run (via /etc/wireguard-ops-cockpit/self-update.env,
# COCKPIT_SELF_UPDATE_DEPLOY_SH) with REPO_COMMIT=<sha> and
# COCKPIT_RESTART_MODE=defer, or once by hand as root to install the module.
#
# Contract:
#   * REPO_COMMIT is a full lowercase sha merged into origin/main of the
#     allowlisted repository (the runner verified it and the reviewed diff hash;
#     this script checks the merge again).
#   * It checks the commit out on main, makes sure the pinned Node runtime that
#     commit names in .node-version is installed (when the host lacks it, it
#     installs it from nodejs.org, verified against nodejs.org's SHASUMS256.txt,
#     and never removes another runtime), builds on that runtime, builds the web
#     image (always; the Docker cache makes an unchanged build cheap, and a
#     trigger list would silently miss build inputs), and installs EVERY file of
#     the table below — the complete set of root helpers the executor and the
#     capability sandbox dispatch to, the sudoers file (visudo-checked), the four
#     service units, the web unit, the host-run resume unit, the self-update unit template, self-update.env,
#     the drop-ins (API brokers and plan review, and in the package's borgmatic.service.d the borg lock
#     barrier and the fallback target's ExecStart), the monthly probe of the fallback
#     target (unit + timer, enabled), the ssh time limits for the borg targets in
#     /etc/ssh/ssh_config.d (only when /etc/ssh/ssh_config includes that directory,
#     else exit 72 before the checkout), and this script; plus every helper module
#     the commit carries (each non-executable deploy/helpers/*.mjs, 644, by pattern:
#     a new module arrives with the update that imports it, card t_51bf42a2; a module
#     whose target is a table target stops the deploy with 73 before anything is
#     installed, finding B1, card t_c3cec8d8).
#     Besides the table and the modules it writes only
#     state.json (with the built web image id), the web image, the enable links of the web
#     and runner units, the enable link of the probe timer, the borg state directory
#     /var/lib/wireguard-ops-cockpit/borg (root 0750, created once, never removed), the runner's system account (cockpit-runner, group
#     cockpit-runner-client, no sudo; created once, never removed by a rollback) and a
#     backup directory that it removes on success. Outside the file system it loads
#     the table's AppArmor profile bwrap-userns-restrict into the kernel
#     (apparmor_parser -r; a rollback unloads it again when it was absent before).
#   * It never switches the running web container: the web unit does that when it
#     is restarted, which the runner does together with the four services at the
#     activation (defer), or this script does at the end (mode now).
#   * Before installing, every target is saved (or recorded as absent). Any
#     failure until state.json is written restores exactly those bytes, checks the
#     old commit out again and rebuilds it; each step of that rollback is logged,
#     and the script exits non-zero with the original error code.
#
# Harness hooks (VPS_DEPLOY_ROOT, _REPO, _ORIGIN, _SYSTEMCTL, _VISUDO, _DOCKER,
# _BUILD, _NODE_DIST, _ACCOUNTS, _APPARMOR_PARSER, _DPKG_QUERY) redirect host paths and tools for
# test/vps-cockpit-deploy.test.sh. The self-update runner starts this script with
# a fixed, clean environment (PATH, HOME, REPO_COMMIT, COCKPIT_RESTART_MODE), so
# they never apply on that path.
set -Eeuo pipefail
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH

readonly ROOT="${VPS_DEPLOY_ROOT:-}"
readonly REPO="${VPS_DEPLOY_REPO:-/opt/wireguard-ops-cockpit}"
# Both names of the one repository (renamed wireguard-ops-cockpit -> hostdoor, card
# t_05754d79); the harness override stays exactly one origin.
readonly ORIGIN="${VPS_DEPLOY_ORIGIN:-https://github.com/JSchmid6/hostdoor.git}"
readonly ORIGIN_FORMER="${VPS_DEPLOY_ORIGIN:-https://github.com/JSchmid6/wireguard-ops-cockpit.git}"
readonly SYSTEMCTL="${VPS_DEPLOY_SYSTEMCTL:-systemctl}"
readonly VISUDO="${VPS_DEPLOY_VISUDO:-visudo}"
readonly DOCKER="${VPS_DEPLOY_DOCKER:-docker}"
# getent/groupadd/useradd run through this command when set (harness only).
readonly ACCOUNTS="${VPS_DEPLOY_ACCOUNTS:-}"
readonly APPARMOR_PARSER="${VPS_DEPLOY_APPARMOR_PARSER:-apparmor_parser}"
readonly DPKG_QUERY="${VPS_DEPLOY_DPKG_QUERY:-dpkg-query}"
readonly LIB="$ROOT/usr/local/lib/wireguard-ops-cockpit"
readonly SBIN="$ROOT/usr/local/sbin"
readonly UNITS="$ROOT/etc/systemd/system"
readonly SUDOERS="$ROOT/etc/sudoers.d/cockpit-executor"
readonly SSH_CONFIG="$ROOT/etc/ssh/ssh_config"
readonly SSH_CONFIG_D="$ROOT/etc/ssh/ssh_config.d"
# Zustand des Nachtbackups (nacht.env): angelegt hier, weil borgmatic.service ohne
# CAP_DAC_OVERRIDE im Verzeichnis des Dienstnutzers (wgops, 0750) nichts anlegen kann.
readonly BORG_STATE_DIR="$ROOT/var/lib/wireguard-ops-cockpit/borg"
readonly STATE_DIR="$ROOT/var/lib/wireguard-ops-cockpit/self-update"
readonly CONFIG="$ROOT/etc/wireguard-ops-cockpit/self-update.env"
readonly WEB_URL=http://10.0.0.1:8080
# Ubuntu's AppArmor profile for bwrap under kernel.apparmor_restrict_unprivileged_userns=1
# (card t_79e9f6d6, doc/setup/plan-engine-claude.md): 24.04's apparmor package lacks it,
# so Claude's sandbox could not write its uid_map. A table entry like the others, plus
# loading it into the kernel (and unloading it again on a rollback when it was absent).
readonly BWRAP_PROFILE="$ROOT/etc/apparmor.d/bwrap-userns-restrict"
BWRAP_ABSENT=0   # the profile file did not exist before this deploy
BWRAP_LOADED=0   # this deploy loaded the repository's profile into the kernel
# The pinned Node runtime: its version is the deployed commit's .node-version, the
# same file bin/with-runtime and the systemd units read. The script installs it
# below $NODE_BASE when the host lacks it (see install_runtime).
readonly NODE_BASE="$ROOT/opt"
readonly NODE_DIST="${VPS_DEPLOY_NODE_DIST:-https://nodejs.org/dist}"
readonly SERVICES=(wireguard-ops-cockpit-api wireguard-ops-cockpit-agent wireguard-ops-cockpit-runner wireguard-ops-cockpit-executor wireguard-ops-cockpit-ttyd wireguard-ops-cockpit-web)
readonly COMPOSE=("$DOCKER" compose --env-file .env -f docker-compose.vps.yml)
WEB_IMAGE=""      # the compose image name of the web service
WEB_BEFORE=""     # its image id before this deploy (the rollback target)
WEB_BUILT=""      # its image id after the build (recorded in state.json as web_image)
WEB_CONTAINER=""  # the web container's name; the activation swaps it, the name stays

# source (repo) | target (host) | mode — the whole footprint of this script.
readonly TABLE=(
  "deploy/helpers/cockpit-capability-action|$LIB/cockpit-capability-action.mjs|755"
  "deploy/helpers/cockpit-hermes-skill-action|$LIB/cockpit-hermes-skill-action|644"
  "deploy/helpers/cockpit-email-archive-deploy|$LIB/cockpit-email-archive-deploy|644"
  "deploy/helpers/nextcloud-context-test-file.php|$LIB/nextcloud-context-test-file.php|644"
  "deploy/helpers/nextcloud-exapp-catalog-refresh.php|$LIB/nextcloud-exapp-catalog-refresh.php|644"
  "deploy/helpers/nextcloud-exapp-reinitialize.php|$LIB/nextcloud-exapp-reinitialize.php|644"
  "deploy/helpers/cockpit-self-update-run|$LIB/cockpit-self-update-run|755"
  "ops/cockpit-vps-snapshot|$LIB/cockpit-vps-snapshot|644"
  "deploy/helpers/cockpit-gitlab-runner-rootless-dind|$LIB/cockpit-gitlab-runner-rootless-dind|644"
  "deploy/vps/vps-cockpit-deploy.sh|$LIB/vps-cockpit-deploy.sh|755"
  "deploy/helpers/cockpit-service-action|$SBIN/cockpit-service-action|755"
  "deploy/helpers/cockpit-disk-action|$SBIN/cockpit-disk-action|755"
  "deploy/helpers/cockpit-borg-action|$SBIN/cockpit-borg-action|755"
  "deploy/helpers/cockpit-exact-file-replace|$SBIN/cockpit-exact-file-replace|755"
  "deploy/helpers/cockpit-nextcloud-app-action|$SBIN/cockpit-nextcloud-app-action|755"
  "deploy/helpers/cockpit-nextcloud-context-action|$SBIN/cockpit-nextcloud-context-action|755"
  "deploy/helpers/cockpit-email-archive-auto-deploy|$SBIN/cockpit-email-archive-auto-deploy|755"
  "deploy/helpers/cockpit-dienste-update-action|$SBIN/cockpit-dienste-update-action|755"
  "deploy/helpers/cockpit-self-update-action|$SBIN/cockpit-self-update-action|755"
  "ops/cockpit-wordpress-update|$SBIN/cockpit-wordpress-update|755"
  "deploy/sudoers/cockpit-executor|$SUDOERS|440"
  "deploy/systemd/wireguard-ops-cockpit-api.service|$UNITS/wireguard-ops-cockpit-api.service|644"
  "deploy/systemd/wireguard-ops-cockpit-api-brokers.conf|$UNITS/wireguard-ops-cockpit-api.service.d/brokers.conf|644"
  # Plan-Vorschau vor dem Türsteher (doc/setup/host-run.md 2d). Rückweg ist der Wert off
  # in der Datei, nicht das Streichen dieser Zeile (dann bliebe das Drop-in liegen).
  "deploy/systemd/wireguard-ops-cockpit-api-plan-review.conf|$UNITS/wireguard-ops-cockpit-api.service.d/zz-plan-review.conf|644"
  # Drop-in in einem FREMDEN Verzeichnis: borgmatic.service gehört dem Paket. Der
  # Einzige, der hier etwas anfasst, ist diese Datei — andere Drop-ins
  # (nach-gitlab-backup.conf) bleiben liegen, und der Rückfall entfernt nur sie.
  "deploy/systemd/borgmatic-cockpit-borg-lock.conf|$UNITS/borgmatic.service.d/cockpit-borg-lock.conf|644"
  # Ausweichziel Box (doc/setup/ausweichziel.md): ersetzt nur ExecStart des Nachtbackups
  # durch `cockpit-borg-action nacht`; „zz-“ sortiert es nach dem Hand-Drop-in
  # nur-sichern-und-pruefen.conf. Der Rückfall nimmt nur diese Datei weg.
  "deploy/systemd/borgmatic-cockpit-ausweichziel.conf|$UNITS/borgmatic.service.d/zz-cockpit-ausweichziel.conf|644"
  "deploy/systemd/cockpit-borg-ausweichprobe.service|$UNITS/cockpit-borg-ausweichprobe.service|644"
  "deploy/systemd/cockpit-borg-ausweichprobe.timer|$UNITS/cockpit-borg-ausweichprobe.timer|644"
  # Kurze Netzfristen für jedes ssh zu Lab0 und Box (vorher geprüft: ssh_config lädt das Verzeichnis).
  "deploy/ssh/cockpit-borg-ziele.conf|$SSH_CONFIG_D/cockpit-borg-ziele.conf|644"
  "deploy/systemd/wireguard-ops-cockpit-agent.service|$UNITS/wireguard-ops-cockpit-agent.service|644"
  # The runner (opencode build) under its own identity, home and socket (card t_cb81637b).
  "deploy/systemd/wireguard-ops-cockpit-runner.service|$UNITS/wireguard-ops-cockpit-runner.service|644"
  "deploy/systemd/wireguard-ops-cockpit-executor.service|$UNITS/wireguard-ops-cockpit-executor.service|644"
  "deploy/systemd/wireguard-ops-cockpit-ttyd.service|$UNITS/wireguard-ops-cockpit-ttyd.service|644"
  "deploy/systemd/wireguard-ops-cockpit-self-update@.service|$UNITS/wireguard-ops-cockpit-self-update@.service|644"
  "deploy/systemd/email-archive-auto-deploy.service|$UNITS/email-archive-auto-deploy.service|644"
  "deploy/systemd/email-archive-auto-deploy.timer|$UNITS/email-archive-auto-deploy.timer|644"
  "deploy/vps/wireguard-ops-cockpit-web.service|$UNITS/wireguard-ops-cockpit-web.service|644"
  # The opencode config every role loads (secret-free, same file as Lab0/box) and the
  # .gitignore opencode would otherwise write into its read-only config directory at
  # start (it fails on a read-only directory). Root-owned: the table installs root:root,
  # the directory (0700 cockpit-agent) keeps it unreadable for everyone else. Lab0/box
  # use root:cockpit-agent-client 0640; the VPS file was agent-owned 0600 before.
  "deploy/config/opencode-agent.jsonc|$ROOT/var/lib/wireguard-ops-agent/.config/opencode/opencode.jsonc|644"
  "deploy/config/opencode-config-dir.gitignore|$ROOT/var/lib/wireguard-ops-agent/.config/opencode/.gitignore|644"
  # The runner's config comes from the repository (no secrets in it; root-owned in a
  # home its unit keeps read-only), with the same .gitignore.
  "deploy/config/opencode-agent.jsonc|$ROOT/var/lib/wireguard-ops-runner/.config/opencode/opencode.jsonc|644"
  "deploy/config/opencode-config-dir.gitignore|$ROOT/var/lib/wireguard-ops-runner/.config/opencode/.gitignore|644"
  # The general host door (doc/setup/host-run.md): its root helper and the
  # boot-time continuation of runs that asked for a reboot.
  "deploy/helpers/cockpit-host-run|$LIB/cockpit-host-run.mjs|755"
  # Its modules (state steps, return path, ...) are not listed here: helper_modules
  # adds every non-executable deploy/helpers/*.mjs of the checked-out commit.
  "deploy/systemd/wireguard-ops-cockpit-host-run-resume.service|$UNITS/wireguard-ops-cockpit-host-run-resume.service|644"
  # Instanzrolle der Tür (Netz je Rolle, doc/setup/host-run.md): vps = borg-Frische +
  # Hoster-Snapshot. Ohne diese Datei scheitert jeder verändernde Lauf im Preflight.
  "deploy/vps/instance-role.env|$ROOT/etc/wireguard-ops-cockpit/instance-role.env|600"
  # Byte-identical to Ubuntu's (apparmor 4.1.0~beta5-0ubuntu14.2); skipped while a
  # package owns that path (a later release ships it), see install_table.
  "deploy/apparmor/bwrap-userns-restrict|$ROOT/etc/apparmor.d/bwrap-userns-restrict|644"
)
# What this run saves, installs and restores: the table plus the helper modules
# of the checked-out commit (helper_modules, after the checkout). By pattern, not
# by name: the old stand runs this script for the new one, and a fixed list made
# PR #140 need two self-updates (its new module was not installed by the first).
FOOTPRINT=("${TABLE[@]}")
# A module whose target is already a table target (finding B1, card t_c3cec8d8):
# deploy/helpers/cockpit-host-run.mjs would land on $LIB/cockpit-host-run.mjs, the
# door's root helper that sudo runs through node, and replace it with bytes that
# are no change of deploy/helpers/cockpit-host-run. The deploy stops with 73
# before anything is saved or installed; the ERR trap returns to the old commit.
helper_modules() { # libraries the helpers import: every non-executable deploy/helpers/*.mjs
  local source target entry taken
  for source in deploy/helpers/*.mjs; do
    [ -f "$source" ] && [ ! -x "$source" ] || continue
    target="$LIB/$(basename "$source")"
    for entry in "${TABLE[@]}"; do
      taken="${entry#*|}"; taken="${taken%|*}"
      if [ "$taken" = "$target" ]; then
        log "helper module $source would overwrite $target, installed from ${entry%%|*}; nothing installed"
        return 73
      fi
    done
    FOOTPRINT+=("$source|$target|644")
  done
}

log() { echo "[vps-cockpit-deploy $(date -u +%H:%M:%S)] $*"; }
[ "$(id -u)" -eq 0 ] || { log "needs root"; exit 67; }
[[ "${REPO_COMMIT:-}" =~ ^[a-f0-9]{40}$ ]] || { log "REPO_COMMIT must be a full lowercase 40-hex sha"; exit 64; }
cd "$REPO"
ACTUAL_ORIGIN="$(git remote get-url origin || true)"
[ "$ACTUAL_ORIGIN" = "$ORIGIN" ] || [ "$ACTUAL_ORIGIN" = "$ORIGIN_FORMER" ] || { log "origin is not the allowlisted repository"; exit 65; }
git fetch --quiet origin
git merge-base --is-ancestor "$REPO_COMMIT" refs/remotes/origin/main || { log "$REPO_COMMIT is not merged into origin/main"; exit 65; }
readonly OLD="$(git rev-parse HEAD)"
# Only our own subdirectory: the parent belongs to the service user (wgops, 0750) and holds
# the database and the executor's snapshots — its owner and mode are none of our business.
[ -d "$STATE_DIR" ] || install -d -m 0700 -o root -g root "$STATE_DIR"
BACKUP="$(mktemp -d "$STATE_DIR/deploy-backup.XXXXXX")"
readonly BACKUP
INSTALLED=0

build() {
  # Explicit status: a bare `return` in a function called from the ERR-trap rollback
  # returns the status of the command that fired the trap, not of the last command.
  if [ -n "${VPS_DEPLOY_BUILD:-}" ]; then bash -c "$VPS_DEPLOY_BUILD"; return $?; fi
  bin/with-runtime npm ci --no-audit --no-fund
  bin/with-runtime npm run build
}

# The pinned Node runtime, installed before build() — not after it: bin/with-runtime
# fails closed with 69 when /opt/node-v<version>-linux-x64 is missing, so a host
# without the runtime could never roll itself out (22.23.4 first had to be placed
# by hand, card t_7c8b0c56). Idempotent, bound to nodejs.org's own SHASUMS256.txt
# (no hash is kept in this repository, the tarball is checked where it is packed),
# and it never removes another runtime: the previous version stays installed, which
# is what the rollback's build runs on.
# Returns 70 when it cannot deliver the runtime; the ERR trap then rolls back.
install_runtime() {
  local version dir pkg work
  # Only a clean x.y.z survives: the value becomes a directory name and a URL, and
  # this runs as root — anything else (a range, a suffix, a path) is refused here.
  version="$(sed -nE 's/^[[:space:]]*([0-9]+\.[0-9]+\.[0-9]+)[[:space:]]*$/\1/p' .node-version 2>/dev/null || true)"
  if [ -z "$version" ]; then
    log "FAILED: $REPO/.node-version does not name one Node version (x.y.z)"
    return 70
  fi
  dir="$NODE_BASE/node-v$version-linux-x64"
  if [ -x "$dir/bin/node" ]; then
    log "pinned Node v$version is already installed at $dir"
    return 0
  fi
  pkg="$BACKUP/node-v$version-linux-x64.tar.xz"
  log "installing pinned Node v$version from $NODE_DIST/v$version into $NODE_BASE"
  if ! curl -fsSL --connect-timeout 20 --max-time 300 -o "$pkg" \
      "$NODE_DIST/v$version/node-v$version-linux-x64.tar.xz"; then
    log "FAILED: could not download node-v$version-linux-x64.tar.xz from $NODE_DIST"
    return 70
  fi
  if ! curl -fsSL --connect-timeout 20 --max-time 120 -o "$BACKUP/SHASUMS256.txt" \
      "$NODE_DIST/v$version/SHASUMS256.txt"; then
    log "FAILED: could not download SHASUMS256.txt of v$version"
    return 70
  fi
  # The published list names every artefact of the release; only our tarball counts.
  awk -v f="node-v$version-linux-x64.tar.xz" '$2 == f' "$BACKUP/SHASUMS256.txt" > "$BACKUP/node.sums" || true
  if [ ! -s "$BACKUP/node.sums" ]; then
    log "FAILED: SHASUMS256.txt of v$version has no entry for node-v$version-linux-x64.tar.xz"
    return 70
  fi
  if ! ( cd "$BACKUP" && sha256sum -c node.sums ); then
    log "FAILED: the downloaded tarball does not match nodejs.org's SHASUMS256.txt"
    return 70
  fi
  # Unpack beside the target and move it into place in one step: a half-unpacked
  # directory must never look like an installed runtime to the next run.
  work="$NODE_BASE/.node-v$version.incoming"
  [ -d "$NODE_BASE" ] || install -d -m 0755 "$NODE_BASE"
  rm -rf -- "$work"
  install -d -m 0755 "$work"
  if ! tar -xJf "$pkg" -C "$work"; then
    log "FAILED: could not unpack node-v$version-linux-x64.tar.xz"
    rm -rf -- "$work"
    return 70
  fi
  # A directory without a runnable node is not a runtime. It is moved aside, never
  # deleted: nothing below $NODE_BASE is removed by a deploy.
  if [ -e "$dir" ] && ! mv -- "$dir" "$dir.incomplete.$(date -u +%Y%m%dT%H%M%SZ)"; then
    log "FAILED: $dir exists without a runnable node and could not be moved aside"
    rm -rf -- "$work"
    return 70
  fi
  if ! chown -R root:root -- "$work/node-v$version-linux-x64" \
     || ! mv -- "$work/node-v$version-linux-x64" "$dir"; then
    log "FAILED: could not take ownership of or move the unpacked runtime to $dir"
    rm -rf -- "$work"
    return 70
  fi
  rmdir -- "$work" 2>/dev/null || true
  if ! "$dir/bin/node" --version 2>/dev/null | grep -qx "v$version"; then
    log "FAILED: $dir/bin/node does not report v$version"
    return 70
  fi
  log "pinned Node v$version installed at $dir"
}

# Leftover opencode config the agent broker refuses (assertNoPlantedConfig in
# apps/agent-broker/src/index.mjs, the same names; a test compares the lists): from
# the session root up to / and in the global config directory, for each broker
# home (the plan roles' and the runner's, card t_2a2d8e5b). With one of them in
# place that broker stops EVERY role it serves, planner and doorkeeper or the
# runner, so the Cockpit could neither repair nor roll itself back. Checked before
# the checkout: the deploy stops with 71, touches nothing and the running stand
# stays as it is. Root moves the named paths aside (not delete: they may be
# someone's notes) and deploys again.
# >>> planted-config-preflight
readonly PLANTED_PROJECT_NAMES=(opencode.json opencode.jsonc .opencode AGENTS.md CLAUDE.md CONTEXT.md .claude .agents .git .gitconfig .npmrc)
readonly PLANTED_GLOBAL_NAMES=(opencode.json config.json config AGENTS.md agent agents command commands mode modes plugin plugins tool tools skill skills)
planted_config_preflight() { # planted_config_preflight <host root> <agent home>
  local root="$1" home="$2" dir name found=()
  dir="$home/sessions"
  while :; do
    for name in "${PLANTED_PROJECT_NAMES[@]}"; do
      if [ -e "$root${dir%/}/$name" ] || [ -L "$root${dir%/}/$name" ]; then found+=("${dir%/}/$name"); fi
    done
    [ "$dir" = / ] && break
    dir="$(dirname -- "$dir")"
  done
  for name in "${PLANTED_GLOBAL_NAMES[@]}"; do
    if [ -e "$root$home/.config/opencode/$name" ] || [ -L "$root$home/.config/opencode/$name" ]; then found+=("$home/.config/opencode/$name"); fi
  done
  if [ -e "$root$home/.config/git" ] || [ -L "$root$home/.config/git" ]; then found+=("$home/.config/git"); fi
  [ "${#found[@]}" -eq 0 ] && return 0
  printf 'opencode would load %s into every role\n' "${found[@]}"
  return 1
}
# <<< planted-config-preflight

# cockpit-borg-ziele.conf wirkt nur, wenn /etc/ssh/ssh_config das Verzeichnis lädt
# (Ubuntu: `Include /etc/ssh/ssh_config.d/*.conf` ganz oben). Sonst hielte ein toter
# Lab0 jeden Leser wieder minutenlang an der Repo-Sperre — fail closed vor dem Checkout.
check_ssh_include() {
  if grep -Eiq '^[[:space:]]*Include[[:space:]]+(/etc/ssh/)?ssh_config\.d/\*\.conf([[:space:]]|$)' "$SSH_CONFIG" 2>/dev/null; then
    return 0
  fi
  log "FAILED: ${SSH_CONFIG#"$ROOT"} does not load ${SSH_CONFIG_D#"$ROOT"}/*.conf (Include line missing) — cockpit-borg-ziele.conf would not apply; add 'Include /etc/ssh/ssh_config.d/*.conf' at its top, then deploy again"
  return 72
}

check_planted_config() {
  local report="" part home
  for home in /var/lib/wireguard-ops-agent /var/lib/wireguard-ops-runner; do
    part="$(planted_config_preflight "$ROOT" "$home")" || report+="$part"$'\n'
  done
  [ -z "$report" ] && return 0
  # Both homes share the levels from /var/lib up: name each path once.
  printf '%s' "$report" | awk '!seen[$0]++' | while IFS= read -r line; do log "FAILED: $line"; done
  log "FAILED: the agent or runner broker would refuse every role with these in place; move them aside as root, then deploy again"
  return 71
}

self_update_env() { # the runner's configuration on this host
  printf '%s\n' "# Managed by vps-cockpit-deploy.sh — the runner's settings on the VPS." \
    "COCKPIT_SELF_UPDATE_DEPLOY_SH=/usr/local/lib/wireguard-ops-cockpit/vps-cockpit-deploy.sh" \
    "COCKPIT_SELF_UPDATE_WG_IP=10.0.0.1" \
    "COCKPIT_SELF_UPDATE_SERVICES=${SERVICES[*]}"
}

save_targets() { # every target: its bytes, or the fact that it did not exist
  local entry target index=0
  [ -e "$BWRAP_PROFILE" ] || BWRAP_ABSENT=1
  for entry in "${FOOTPRINT[@]}" "self-update.env|$CONFIG|644"; do
    target="${entry#*|}"; target="${target%|*}"
    if [ -e "$target" ]; then cp -a -- "$target" "$BACKUP/$index"; else : > "$BACKUP/$index.absent"; fi
    index=$((index + 1))
  done
}

account() { # getent/groupadd/useradd, through the harness hook when set
  if [ -n "$ACCOUNTS" ]; then "$ACCOUNTS" "$@"; else "$@"; fi
}

ensure_runner_identity() {
  # The runner's own system identity: its own group, no other group, no sudo, no
  # login, no home created here (the unit keeps it read-only, StateDirectory adds
  # sessions/). The API reaches its socket through SupplementaryGroups in the
  # brokers drop-in. Idempotent; a rollback leaves the account (it grants nothing).
  account getent group cockpit-runner-client >/dev/null || account groupadd --system cockpit-runner-client
  account getent passwd cockpit-runner >/dev/null \
    || account useradd --system --no-create-home -d /var/lib/wireguard-ops-runner -s /usr/sbin/nologin -g cockpit-runner-client cockpit-runner
}

install_table() {
  local entry source rest target mode
  "$VISUDO" -cf deploy/sudoers/cockpit-executor >/dev/null
  ensure_runner_identity
  for entry in "${FOOTPRINT[@]}"; do
    source="${entry%%|*}"; rest="${entry#*|}"; target="${rest%|*}"; mode="${rest##*|}"
    if [ "$target" = "$BWRAP_PROFILE" ] && "$DPKG_QUERY" -S "${BWRAP_PROFILE#"$ROOT"}" >/dev/null 2>&1; then
      log "bwrap-userns-restrict belongs to a package here; left as it is"
      continue
    fi
    install -D -o root -g root -m "$mode" "$source" "$target"
  done
  install -d -m 0755 -o root -g root "$(dirname "$CONFIG")"
  self_update_env > "$BACKUP/self-update.env.new"
  install -o root -g root -m 644 "$BACKUP/self-update.env.new" "$CONFIG"
  "$VISUDO" -c >/dev/null
  "$SYSTEMCTL" daemon-reload
  load_bwrap_profile
  "$SYSTEMCTL" enable --quiet wireguard-ops-cockpit-web.service
  # Started by the restart of SERVICES (now or at the activation) and pulled in by the
  # API (Requires= in brokers.conf); nothing switches before that.
  "$SYSTEMCTL" enable --quiet wireguard-ops-cockpit-runner.service
  # Runs once per boot: continues host runs that stopped for a reboot step.
  "$SYSTEMCTL" enable --quiet wireguard-ops-cockpit-host-run-resume.service
  # Monatsprobe des Ausweichziels: der Timer plant nur, er startet nichts jetzt.
  "$SYSTEMCTL" enable --now --quiet cockpit-borg-ausweichprobe.timer
  [ -d "$BORG_STATE_DIR" ] || install -d -m 0750 -o root -g root "$BORG_STATE_DIR"
  # The runner requires the unit to be active. Start it only when it is not: that is the
  # first install (or a boot where it failed) and happens BEFORE the new web image exists,
  # so it (re)creates the container from the image that is running now.
  "$SYSTEMCTL" is-active --quiet wireguard-ops-cockpit-web.service || "$SYSTEMCTL" start wireguard-ops-cockpit-web.service
}

load_bwrap_profile() { # into the kernel now; apparmor.service loads the file at boot
  # Skipped when a package owns the file (install_table left it): the package loads it.
  "$DPKG_QUERY" -S "${BWRAP_PROFILE#"$ROOT"}" >/dev/null 2>&1 && return 0
  "$APPARMOR_PARSER" -r "$BWRAP_PROFILE"
  BWRAP_LOADED=1
  log "AppArmor profiles bwrap and unpriv_bwrap loaded from $BWRAP_PROFILE"
}

build_web() { # new image under the compose tag; the old id is kept for the rollback
  # Every $(...) ends in `|| true` and is checked afterwards: with set -E the ERR
  # trap is inherited by command substitutions, so a failure inside one would run
  # the rollback twice (once in the subshell, its log swallowed by the assignment).
  local id
  WEB_IMAGE="$("${COMPOSE[@]}" config --images web | head -n 1 || true)"
  [ -n "$WEB_IMAGE" ]
  WEB_BEFORE="$("$DOCKER" image inspect --format '{{.Id}}' "$WEB_IMAGE" 2>/dev/null || true)"
  "${COMPOSE[@]}" build web
  # Recorded so the runner can prove before and after the activation that the web
  # container carries exactly this image (cockpit-self-update-run web_image_check).
  WEB_BUILT="$("$DOCKER" image inspect --format '{{.Id}}' "$WEB_IMAGE" || true)"
  [ -n "$WEB_BUILT" ]
  id="$("${COMPOSE[@]}" ps -a -q web | head -n 1 || true)"
  [ -n "$id" ]
  WEB_CONTAINER="$("$DOCKER" inspect --format '{{.Name}}' "$id" || true)"
  WEB_CONTAINER="${WEB_CONTAINER#/}"
  [ -n "$WEB_CONTAINER" ]
  log "web image $WEB_IMAGE built as $WEB_BUILT (was ${WEB_BEFORE:-none}), container $WEB_CONTAINER"
}

restore_targets() { # exactly the saved bytes back; files that did not exist go away
  local entry target index=0 failures=0
  for entry in "${FOOTPRINT[@]}" "self-update.env|$CONFIG|644"; do
    target="${entry#*|}"; target="${target%|*}"
    if [ -e "$BACKUP/$index.absent" ]; then
      rm -f -- "$target" || { log "rollback: could not remove $target"; failures=$((failures + 1)); }
    elif [ -e "$BACKUP/$index" ]; then
      cp -a -- "$BACKUP/$index" "$target" || { log "rollback: could not restore $target"; failures=$((failures + 1)); }
    fi
    index=$((index + 1))
  done
  return "$failures"
}

rollback() {
  local code=$? step_failed=0
  trap - ERR
  set +e
  log "FAILED (exit $code) — rolling back to $OLD"
  if [ "$INSTALLED" = 1 ]; then
    # A profile this deploy brought and loaded leaves the kernel before its file goes.
    if [ "$BWRAP_LOADED" = 1 ] && [ "$BWRAP_ABSENT" = 1 ]; then
      if "$APPARMOR_PARSER" -R "$BWRAP_PROFILE"; then log "rollback: bwrap profile unloaded"; else log "rollback: unloading the bwrap profile FAILED"; step_failed=1; fi
    fi
    if restore_targets; then log "rollback: installed files restored"; else log "rollback: restoring installed files FAILED"; step_failed=1; fi
    if [ "$BWRAP_LOADED" = 1 ] && [ "$BWRAP_ABSENT" = 0 ]; then
      if "$APPARMOR_PARSER" -r "$BWRAP_PROFILE"; then log "rollback: previous bwrap profile loaded again"; else log "rollback: reloading the previous bwrap profile FAILED"; step_failed=1; fi
    fi
    "$VISUDO" -c >/dev/null 2>&1 || { log "rollback: sudoers check FAILED after restore"; step_failed=1; }
    if [ ! -e "$UNITS/wireguard-ops-cockpit-web.service" ]; then
      rm -f -- "$UNITS/multi-user.target.wants/wireguard-ops-cockpit-web.service" || step_failed=1
    fi
    if [ ! -e "$UNITS/wireguard-ops-cockpit-host-run-resume.service" ]; then
      rm -f -- "$UNITS/multi-user.target.wants/wireguard-ops-cockpit-host-run-resume.service" || step_failed=1
    fi
    if [ ! -e "$UNITS/wireguard-ops-cockpit-runner.service" ]; then
      rm -f -- "$UNITS/multi-user.target.wants/wireguard-ops-cockpit-runner.service" || step_failed=1
    fi
    if [ ! -e "$UNITS/cockpit-borg-ausweichprobe.timer" ]; then
      "$SYSTEMCTL" stop cockpit-borg-ausweichprobe.timer 2>/dev/null || true
      rm -f -- "$UNITS/timers.target.wants/cockpit-borg-ausweichprobe.timer" || step_failed=1
    fi
    "$SYSTEMCTL" daemon-reload || { log "rollback: daemon-reload FAILED"; step_failed=1; }
  fi
  if [ -n "$WEB_IMAGE" ]; then
    if [ -n "$WEB_BEFORE" ] && "$DOCKER" image tag "$WEB_BEFORE" "$WEB_IMAGE"; then
      log "rollback: web image tag back on the previous image"
    elif [ -z "$WEB_BEFORE" ]; then
      log "rollback: there was no web image before; the new one stays unused (web unit not restarted)"
    else
      log "rollback: web image tag could NOT be restored"; step_failed=1
    fi
  fi
  if git checkout -q -B main "$OLD"; then log "rollback: checkout back at $OLD"; else log "rollback: checkout of $OLD FAILED"; step_failed=1; fi
  # The old build needs the old commit's pinned runtime; instant when it is there.
  # Skipped when this run just failed on that very step (nothing to learn from a
  # second identical download), and the old runtime is normally still installed.
  if [ "$code" = 70 ]; then
    log "rollback: pinned runtime step skipped (it is what failed)"
  elif install_runtime; then log "rollback: pinned runtime ok"
  else log "rollback: pinned runtime of $OLD could NOT be installed"; step_failed=1
  fi
  if build >/dev/null 2>&1; then log "rollback: old build ok"; else log "rollback: old build FAILED"; step_failed=1; fi
  [ "$step_failed" = 0 ] && log "rollback complete; running services were not restarted" || log "rollback INCOMPLETE — see the lines above"
  exit "$code"
}
# Before the checkout and the ERR trap: a refusal leaves the working tree the
# services run from untouched and needs no rollback (no rebuild of the old stand).
check_ssh_include || { code=$?; rm -rf -- "$BACKUP"; exit "$code"; }
check_planted_config || { code=$?; rm -rf -- "$BACKUP"; exit "$code"; }
trap rollback ERR

log "deploying $REPO_COMMIT over $OLD (restart mode: ${COCKPIT_RESTART_MODE:-now}, backup $BACKUP)"
git checkout -q -B main "$REPO_COMMIT"
install_runtime
build
helper_modules
save_targets
INSTALLED=1
install_table
build_web

python3 - "$STATE_DIR/state.json" "$REPO_COMMIT" "$OLD" "$WEB_URL" "${COCKPIT_SELF_UPDATE_SOURCE:-manual}" \
  "$WEB_IMAGE" "$WEB_BUILT" "$WEB_CONTAINER" <<'PY'
import json, os, sys, datetime
path, sha, old, web, source, web_name, web_id, web_container = sys.argv[1:9]
os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
try:
    with open(path, encoding="utf-8") as handle:
        state = json.load(handle)
except (FileNotFoundError, ValueError):
    state = {}
state.update({"version": 1, "deployed_commit": sha, "previous_commit": old if old != sha else state.get("previous_commit"),
              "web_url": web, "web_image": {"commit": sha, "name": web_name, "id": web_id, "container": web_container},
              "updated_at": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
              "updated_by": source})
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as handle:
    json.dump(state, handle, indent=1)
os.chmod(tmp, 0o600)
os.replace(tmp, path)
PY
trap - ERR
rm -rf -- "$BACKUP"

if [ "${COCKPIT_RESTART_MODE:-now}" = "defer" ]; then
  log "services and web not restarted (defer): the runner verifies, then restarts ${SERVICES[*]}"
else
  "$SYSTEMCTL" restart "${SERVICES[@]}"
  running="$("$DOCKER" inspect --format '{{.Image}}' "$WEB_CONTAINER" 2>/dev/null || true)"
  if [ "$running" != "$WEB_BUILT" ]; then
    log "FAILED: web container $WEB_CONTAINER runs ${running:-nothing}, not the built $WEB_BUILT"
    exit 68
  fi
  log "services and web restarted (web runs $WEB_BUILT)"
fi
log "done: $REPO_COMMIT"
