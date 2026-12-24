# Install

Agentic Filesystem runs as a few Docker containers on the machine whose files it shows. You build the images
from this repository; nothing is pulled from a registry except the base images.

**Requirements**
- Docker Engine 25 or later with Docker Compose 2.24 or later (`docker compose version`). Recursive read-only
  bind mounts need Engine 25 and a Linux kernel 5.12 or later.
- About 1.2 GB of disk for the images (3.6 GB with the GPU worker), plus the models you approve
  (0.7 GB for the CPU photo model, 2.3 GB for the GPU one).
- Optional: an NVIDIA GPU with the NVIDIA Container Toolkit; Ollama for summaries and vision tags; Claude Code
  (or an Anthropic API key) for the agent.

The containers run as uid 1000 and read your files with that uid's rights. The applier writes to the
writable volumes as uid 1000 too (the container) or as your own user (the host service).

## Linux

```sh
git clone https://github.com/keyurgolani/agentic-filesystem.git && cd agentic-filesystem
cp .env.example .env && chmod 600 .env
```

1. **Choose what it may change.** In `.env`, set `AFS_WRITABLE_VOLUMES` to the folders plans may change, for
   example `AFS_WRITABLE_VOLUMES=/srv/media,/srv/photos`. Everything else stays read-only. By default the app
   shows every volume of the machine (`AFS_VOLUME_MODE=host`); to show only some folders, set
   `AFS_VOLUME_MODE=folders` and `AFS_VOLUMES=/srv/media,/srv/photos`.
2. **Give the applier those folders.** The applier container (the default, `COMPOSE_PROFILES=applier`) gets
   exactly the writable volumes, read-write:

   ```sh
   cp compose.override.example.yaml compose.override.yaml    # then list your writable folders under applier
   ```

   Or run the applier as a systemd user service on the host instead (it can then also run the daily
   integrations scan): `scripts/install-applier-service.sh "$PWD"`, remove `applier` from `COMPOSE_PROFILES`,
   and keep it running while you are logged out with `sudo loginctl enable-linger $USER`.
3. **Set a password** (strongly recommended, and required before you bind to the LAN):

   ```sh
   cli/bin/afs set-password      # asks twice, without echo; writes AFS_PASSWORD_HASH to .env
   ```

   To reach the app from other devices, set `AFS_BIND=0.0.0.0` (or the machine's LAN address). Keep it off the
   internet.
4. **Start it:**

   ```sh
   docker compose up -d --build   # the first build takes a few minutes
   ```

   Open http://127.0.0.1:10109 (or `http://<this machine>:10109`). The one-shot `init` service prepares
   `./data` and `./state` (also when Docker created them as root) and the service tokens. The first page is a short
   checklist (places, other apps' folders, photo understanding, names and summaries) and two suggested first
   organizations from a quick look at your folders.
5. **Turn on photo understanding** (optional). On the first page, or in Settings -> AI & Tools, press **Install** on
   *Understand photos* (SigLIP 2: Base/16-256 on a CPU, So400m/16-384 on a GPU). Pressing Install is the consent; the
   installer service (profile `installer`, on by default) downloads only that, from the pinned source, checks every
   file's SHA-256 and shows the progress. Without the service, or when a download keeps failing, the page shows the
   one command to run instead:

   ```sh
   docker compose run --rm installer     # or: cli/bin/afs tools install <id>
   ```

**GPU.** With an NVIDIA GPU and the container toolkit, add `COMPOSE_FILE=compose.yaml:compose.gpu-nvidia.yaml`
(plus `:compose.override.yaml` if you have one) to `.env` and rebuild: the worker uses onnxruntime-gpu.

**Ollama.** Summaries, vision tags and folder naming use Ollama if it runs on the host
(`AFS_OLLAMA_URL=http://host.docker.internal:11434`, the default) or on the LAN. Without it those features are
off and everything else works.

## macOS (Docker Desktop)

Not verified by the maintainers' test runs yet. What is known:

- Docker Desktop runs containers in a VM, so the host's `/` can't be mounted: show chosen folders instead. In
  `.env`: `AFS_VOLUME_MODE=folders`, `AFS_VOLUMES=/Users/<you>/Pictures,/Users/<you>/Documents` and the
  writable ones in `AFS_WRITABLE_VOLUMES`.
- In `compose.override.yaml`, replace the `/` mount of `web` and `worker` with those folders, read-only
  (the commented Docker Desktop block in `compose.override.example.yaml`), and list them read-write under
  `applier`. Folders outside `/Users` must be added in Docker Desktop -> Settings -> Resources -> File sharing.
- When the host's `/` isn't mounted (or is a Docker Desktop file share), the app uses folders mode by itself and
  says why in Settings -> Places; the override is still what makes your folders visible.
- There is no GPU in the VM: the worker uses the CPU model (SigLIP 2 Base/16-256; 6.7 photos a second on a
  12-core desktop CPU in our measurements). Run Ollama natively on the Mac (it uses the Apple GPU) and keep
  `AFS_OLLAMA_URL=http://host.docker.internal:11434`.
- Use the applier container (the host service needs systemd).
- Apple silicon: the images build for arm64 (multi-arch base images; the pinned FFmpeg has an arm64 build).

## Windows (Docker Desktop with WSL 2)

Not verified by the maintainers' test runs yet. Run everything from a WSL 2 distribution:

- Clone the repository inside the WSL file system (for example `~/agentic-filesystem`), not under `/mnt/c`,
  and run `docker compose` from the WSL shell.
- Windows drives appear under `/mnt/c`, `/mnt/d`, ...: use folders mode with those paths
  (`AFS_VOLUMES=/mnt/c/Users/<you>/Pictures`) and the Docker Desktop override, as on macOS.
- Files inside the WSL distribution can be shown with the Linux instructions.
- Reading `/mnt/c` through WSL is much slower than a Linux disk: expect slow first crawls and photo analysis.

## The app on a phone, and the previous design

The app works in a phone's browser on your network (bottom tabs, sheets, a swipe deck for questions; long-press
anything for its menu). Add it to the home screen for a full-screen view.

The new design is the default. The previous design stays available for one release, for everyone on the server:
Settings -> General -> Design -> **Switch back to the previous design** (or `AFS_UI_SHELL=v1` in `.env`, then
`docker compose up -d`); its Settings has **Use the new design** to come back.

## Using it with Claude

The agent is optional: browsing, the organizers, plans and the applier work without it. To let Claude answer
requests from the app, either:

- **Serve interactively:** start Claude Code in this repository with `AFS_HOME=<deployment folder>` (the folder
  with `.env` and `data/`) and ask it to serve the app. The `afs-serve` skill watches the queue with
  `cli/bin/afs-listen` and answers each request. See docs/agent.md.
- **Run the background agent:** a container that answers when no interactive session does. Put one credential
  in `.env` (`AFS_RUNNER_ANTHROPIC_API_KEY`, or `AFS_RUNNER_CLAUDE_OAUTH_TOKEN` from `claude setup-token`), set
  `AFS_RUNNER_ENABLED=true`, add `agent` to `COMPOSE_PROFILES`, then `docker compose build agent && docker
  compose up -d`. It has read-only volumes and spending limits, and it can only propose plans.

`scripts/install-cli.sh <deployment folder>` puts `afs`, `afs-listen` and `afs-apply` on your PATH.

## Upgrade, back up, remove

- **Upgrade:** `git pull && docker compose up -d --build`. Database migrations run by themselves and only go
  forward: back up `data/` first (stop the stack, copy the folder). If the applier runs as the host service, restart
  it too (`systemctl --user restart agentic-filesystem-applier`): it runs from the repository.
- **Back up:** `data/` (the app's state, tokens and keys: keep it private) and `state/` (the undo logs).
- **Remove:** `docker compose down`, then delete `data/` and `state/`. Recycled items stay in each volume's
  `.afs-recycle` folder until you empty it; the app never empties a recycle bin.

## Troubleshooting

- **The web or worker container is unhealthy:** a mount under `/host` is writable (for example a share
  mounted on the host after the container started). `docker compose restart` mounts it read-only again.
- **"pick a folder inside a share":** the organizers work on a folder inside a volume, not on the volume
  itself. Open a subfolder, or point `AFS_VOLUMES` at the parent folder.
- **A host name is refused:** add it to `AFS_ALLOWED_HOSTS` (IP addresses, single-label names and
  `.local`/`.lan`/`.home.arpa` names always work).
- **Approved changes wait:** the applier isn't running (Settings -> About shows it under Health checks). `docker compose ps applier` (or
  `systemctl --user status agentic-filesystem-applier` for the host service) and its logs say why.
- **Everything at once:** `cli/bin/afs doctor` prints host facts (Docker, Compose, GPU, tools) without changing
  anything.
