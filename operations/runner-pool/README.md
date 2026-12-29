# Remote runner pool

The Factory's self-hosted runner pool (docs/self-hosted-runners.md) on a machine of its own, away from the runtime
host (software-factory#360). Jobs of private repositories run here only while the Actions budget is used up.

## What runs

| Service              | Role                                                                                   |
| -------------------- | -------------------------------------------------------------------------------------- |
| `agent`              | holds the pool token, claims one-job configurations from the broker, writes them into the slot volumes, reports idle slots |
| `runner-N`           | ephemeral GitHub Actions runner (operations/runner), one job per configuration, wiped after each job |
| `runner-docker-N`    | the slot's own privileged Docker daemon (2 CPUs, 5 GB per slot)                        |

The runners never see the token. A job can take over its slot, so the machine must not hold anything else of value.

## Machine and network

- 4 vCPU, 10–12 GB RAM, 60 GB disk for two slots; Debian 12/13 or Ubuntu 24.04.
- Outbound HTTPS to the internet only. Block every private range (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16,
  169.254.0.0/16, fc00::/7, fe80::/10) except DNS to the resolver, and drop all inbound traffic except SSH from the
  admin network. On Proxmox: VM firewall with input policy DROP and these rules in front of a final outbound ACCEPT.
- No shared folders, no keys or tokens of other systems on the machine.

## Setup and update

```bash
sudo bash setup.sh --ref <release commit>
```

The first run installs Docker from Docker's apt repository, clones software-factory to `/opt/sf-runner-pool`, asks
for the broker URL and the pool token (`FACTORY_RUNNER_POOL_TOKEN` of the broker) and starts the stack. Later runs move
the checkout to the given ref (default `main`) and restart the stack; they do not ask again while `.env` and
`pool-token` exist. The checkout is detached on purpose, so update with `sudo bash
/opt/sf-runner-pool/operations/runner-pool/setup.sh`, not with `git pull`.

setup.sh builds the new image first, then stops the agent (no new jobs), waits up to three hours for running jobs and
only then restarts the slots. If the build fails or jobs do not end, the pool keeps running as it was. `--now` skips the
wait and ends running jobs.

### Automatic updates

GitHub stops giving jobs to a runner that is more than 30 days behind a release, so the pool updates itself. Every
setup.sh run on `main` installs the systemd timer `sf-runner-pool-update` (nightly, 01:30 UTC):

- **Nightly:** if `operations/runner` or `operations/runner-pool` changed on `main`, it updates to that. Otherwise it
  does nothing. New versions reach `main` through Dependabot (docs/self-hosted-runners.md, "Keeping the pool current").
- **Weekly:** it rebuilds the runner image without cache (Ubuntu packages, Chrome), upgrades the machine's packages
  including Docker, and reboots if a new kernel needs it. Do not run `apt upgrade` by hand: upgrading Docker ends
  running jobs.

`setup.sh --ref <commit>` holds the pool at that commit and switches the timer off; setup.sh without `--ref` switches it
on again. State: `systemctl list-timers sf-runner-pool-update.timer`, log: `journalctl -u sf-runner-pool-update`.

### Slots and machines

`.env` sets the size of the pool on this machine; setup.sh (through `slots.sh`) writes `compose.slots.yaml` from it:

| `.env`          | Meaning                                                                                       |
| --------------- | --------------------------------------------------------------------------------------------- |
| `SF_POOL_SLOTS` | number of slots, default 2. Each needs 2 CPUs and 5 GB on top of about 1 GB for the machine.  |
| `SF_POOL_NAME`  | prefix of the slot names (`<name>-1`, …); unset gives `1`, `2`, …                             |

Change the value and run setup.sh again; fewer slots stop the surplus ones. The broker keeps track of handed-out
configurations by slot name, so every machine that joins the pool with the same token needs its own `SF_POOL_NAME`
(for example `nuc` and `vm2`); two machines with the same slot names can get two runners for one job.

## Codex sandbox

Codex runs every shell command in a bubblewrap sandbox. setup.sh (through `sandbox.sh`) opens two things for it:

- **Sysctl** (Ubuntu 24.04 only): `kernel.apparmor_restrict_unprivileged_userns=0` in
  `/etc/sysctl.d/60-sf-runner-pool.conf`, else the sandbox fails with `loopback: Failed RTM_NEWADDR`. It applies to the
  whole machine: every unprivileged process may then use user namespaces fully.
- **Seccomp profile** of the runners: `seccomp-runner.json` (seccomp.sh) is Docker's default profile at a fixed commit
  plus `pivot_root` for containers with `SYS_ADMIN`, else the sandbox fails with `pivot_root: Operation not permitted`.

To undo both, move the pool back to a commit from before these settings (this restarts the runners with Docker's default
profile), then remove the sysctl (only on Ubuntu 24.04):

```bash
sudo bash /opt/sf-runner-pool/operations/runner-pool/setup.sh --ref <commit from before the settings>
sudo rm /etc/sysctl.d/60-sf-runner-pool.conf && sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=1
```

## Checks

- `cd /opt/sf-runner-pool/operations/runner-pool && docker compose logs agent`: `pool-agent-started`, then
  `pool-agent-dispensed` / `pool-agent-released` while jobs run. `pool-agent-claim-failed` with 401 means a wrong token.
  While no job waits the agent logs nothing. `pool-agent-failed` names the network cause (`cause`, e.g. `ENOTFOUND`,
  `DEPTH_ZERO_SELF_SIGNED_CERT` while the gateway has no certificate yet); `pool-agent-recovered` follows once the
  broker answers again. Use `logs --since 10m agent` to see the current state rather than older failures.
- The broker logs `runner-pool-mode`: `draining` while local slots on the runtime host finish their jobs, then `remote`.
