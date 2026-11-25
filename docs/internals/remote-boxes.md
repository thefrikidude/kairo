# Sandboxed boxes

Agents get isolated Linux **boxes** managed from Kairo: free local Docker boxes first, with SSH
servers and cloud providers able to plug in later. A hosted Kairo service (accounts, billing, our
own backend) is out of scope. Terms are defined in [GLOSSARY.md](../../GLOSSARY.md).

**Built so far:** the Linux daemon bundle (`pnpm daemon:bundle:linux`), `hostId` on workspaces
(always `local`) and the host and cached workspace tables. Everything else below is not built.

## Decisions

### Local Docker boxes first

The `docker` provider comes first and works with any Docker CLI runtime (Docker Desktop, OrbStack,
Colima). Cloud providers need a paid account, while most of the value (an isolated Linux machine
where agents can install packages and run services) is free locally. SSH hosts and cloud providers
are deferred until local boxes work end to end. The catch: a local box pauses when the Mac sleeps.

### Prebuilt daemon bundles

Kairo ships self-contained `linux-arm64` and `linux-x64` bundles with Node.js, `node-pty` and
`better-sqlite3`. Compiling on the target was rejected because a fresh machine would need Node and
C++ build tools. Other platforms get an "unsupported platform" error, and Kairo has to build and
publish the Linux bundles alongside macOS builds.

### One daemon per host

Main keeps one daemon client, token and database per `hostId`, as `local` does today. Several
daemons per machine would add socket discovery and lifecycles for little gain; stronger isolation
comes from a separate box. The catch: restarting the daemon on a shared SSH host affects
everything on that host.

### Sign in inside the box

Agent CLIs sign in through a terminal on the host where they run. Kairo never copies credential
files from the Mac: formats differ per CLI and macOS Keychain does not map to Linux storage. A
template snapshot carries the sign-in to boxes made from it.

### Code lives inside the box

Repositories sit on the box's own filesystem, with no bind mounts of Mac folders. Agents cannot
touch the user's files, Git and installs run at native Linux speed, and macOS and Linux
dependencies never collide. So "Open in Cursor", "Reveal in Finder" and local folder pickers are
unavailable for box workspaces.

### Cache workspace metadata locally

The Mac's database keeps the host list and a little metadata per workspace (id, name, branch, host,
last active), refreshed on each connection, so a stopped box still shows what is in it. Code,
terminal output and chat history stay in the box's own database.

## Design

- **Host:** any machine running a Kairo daemon. **Box:** a host Kairo created.
- **Provider:** the adapter for lifecycle and reaching the daemon. `docker` maps snapshots to
  images (`docker commit`) and labels everything it creates, so it only touches its own resources.
- **Reaching the daemon:** it listens on its Unix socket as on macOS, with the same token
  handshake. The provider bridges to it (for example over `docker exec`), so it is never exposed to
  the network.
- **Starting work:** `/sandbox <prompt>`, or a Sandbox option in the composer, makes a fresh box for
  that task, so parallel tasks never clash on ports, packages or databases.
- **First run:** with no template yet, the user signs in once in a base box, which is saved as the
  template.
- **Moving code:** the current branch goes in as a `git bundle`, so unpushed commits work. Work
  leaves by pushing from the box or pulling the branch back to the Mac.
- **Managing boxes:** a short list for stopping, starting, deleting and updating the template.

Terminals, chats, Git review, file browsing and the daemon protocol do not change; they run on
whichever host owns the workspace.

## Remaining build order

1. Replace main's single daemon client with a map by host, with only `local` registered and no
   behaviour change.
2. The Docker provider (`create`, `start`, `stop`, `delete`) and the daemon bridge.
3. `/sandbox`, the Git bundle transfer and the stopped-box interface.
4. The template box and sign-in flow.
5. Later: SSH and cloud providers.

## Risks

- Docker may be missing or not running; the message must say what to do.
- Private repositories need an explicit way to authenticate inside a box.
- Images and snapshots grow, so deleting old ones must be easy.
