# ADR 0004: Build local Linux boxes first (defer cloud providers)

- **Status:** Accepted
- **Date:** 2026-11-24

## Context

`docs/remote-boxes-plan.md` originally proposed building SSH hosts first and then a paid cloud
adapter (Hetzner or Fly Machines), while ruling out local containers. However, cloud providers
require a paid account/payment method, and a major part of the boxes.dev workflow—isolated Linux
environments where coding agents can install packages, run services, and work safely without
touching the host Mac—can be delivered locally for $0.

## Decision

Build **local Linux boxes** (starting with Docker on macOS, compatible with any Docker-CLI runtime
such as Docker Desktop, OrbStack, or Colima) as the first box provider, and **defer paid cloud
providers** (Hetzner, Fly Machines, etc.) and remote SSH until after local boxes work end to end.

Keep the same `Host` / `Box` / `Provider` / Linux-daemon architecture (ADRs 0001–0003) so that:

- Each local box runs one Kairo Linux daemon inside an isolated Linux environment.
- Boxes support the full lifecycle (`create`, `start`, `stop`, `snapshot`, `restore`, `delete`).
- Remote SSH hosts and cloud providers can plug into the same `Provider` interface later without
  rewriting Kairo's multi-host core.

## Consequences

- **Zero cost & offline-capable:** Users can run isolated agent boxes locally on their Mac without
  a cloud account or credit card.
- **Same foundation for remote later:** Multi-host daemon management in main, the Linux daemon
  bundle (`linux-arm64` / `linux-x64`), remote-style workspace handling, and template snapshots are
  all exercised locally first.
- **Laptop sleep boundary:** Local boxes pause when the Mac sleeps; unattended overnight work while
  the laptop is closed remains a future benefit of adding SSH/cloud providers behind the same
  interface.
- **Updates `docs/remote-boxes-plan.md`:** Supersedes the earlier "Local containers are not a
  feature" decision in that proposal.
