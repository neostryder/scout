# Setting up Scout

Scout runs on one computer, the hub machine, and reads every other machine over ssh. Pick the hub machine first. The full feature set targets a Windows hub machine, so read the platform notes at the end of this page before you choose anything else.

## Cogitator model inventory

The `cogmodels` source runs on Windows, macOS, and Linux when it finds a Cogitator folder containing `cogitator.toml`. On Windows the probe looks in `COGITATOR_HOME`, then the folder named by the `Cogitator` scheduled task's command line, then `%LOCALAPPDATA%\Cogitator`, then a `Cogitator` folder at the root of each fixed drive, so an install moved to another drive is found. A top-level `data_dir` in `cogitator.toml` adds that folder's `models` directory to the scan. It reads selected engine and media paths from `cogitator.toml`, optional model lock records and catalog entries, model sidecars, and directory metadata. It skips secret files, peer settings, and key paths. Model files are never hashed; GGUF files receive a header check only.

Hugging Face research works without a token for public repositories. An optional `HF_TOKEN` or `HUGGINGFACE_HUB_TOKEN` grants the API access that token permits. Scout records revisions, variants, and possible successors; it never downloads or updates model weights.

## Prerequisites

On the hub machine:

- Node.js 24 or newer. Scout runs its TypeScript sources directly, so there is no build step.
- pnpm. The repository pins the version in the `packageManager` field of `package.json`, and `npm install -g pnpm` gets you a current one.
- git.
- An OpenSSH client (`ssh`), if you have any remote machines. Windows 10 and 11 include one.
- PowerShell 7 (`pwsh`) on PATH, if the hub machine runs Windows. The Windows probes and the hub's helper scripts call `pwsh`, never Windows PowerShell 5.1.

On each remote machine:

- An ssh server you can log in to with a key.
- zsh or bash. Scout runs every remote command under a login shell so the login PATH is present, using zsh when the remote machine has it and bash otherwise. macOS has zsh by default. Starting, stopping, restarting, enabling, and disabling services from Scout still needs zsh, so on a Linux machine you want to control, install zsh from your package manager.

Check the hub machine with:

```
node --version
pnpm --version
git --version
ssh -V
pwsh --version
```

## Clone and install

```
git clone https://github.com/neostryder/scout.git
cd scout
pnpm install --frozen-lockfile
```

Run `pnpm test` if you want to confirm the install. The tests use recorded fixtures and never touch your machines.

## Catalog scan schedule and machine pause

A hub started with `--production` or `--schedule` scans your machines into the catalog every 6 hours, so you no longer need to run `node packages/cli/src/scan.ts` yourself. The first scans start 3 minutes after the hub starts. From then on, each enabled host is scanned once its last scan is older than the interval, one host at a time and at below-normal priority, so a slow scan does not hold up the hub. Hosts that have never been scanned go first. Running guests such as colima are scanned along with their host. Restarting the hub does not rescan a host that was scanned recently, because the schedule reads the last scan time from the catalog.

To change the interval, start the hub with `--scan-interval HOURS`, using a whole number from 1 to 168. To turn off automatic scans and keep the rest of the scheduled work, add `--no-scan-schedule`. `--no-schedule` turns off all scheduled work, scans included.

A scan counts as failed if it does not exit cleanly or if the host's `last_scan` in the catalog did not move past the scan's start time. An unreachable host fails this way, since its scan finishes without updating `last_scan`. A failed scan is retried after 1 hour, or after the interval if you set it shorter than that. A scan that runs for 45 minutes is stopped.

To see where things stand, call `GET /api/scans`. It returns `intervalSeconds` and, for each machine in `machines`, its `machineId`, `lastScanAt`, `lastRunAt`, `lastOk`, `lastError`, `nextDueAt`, and `running`. To scan right away, send `POST /api/scans/run` with `{}` for every enabled host or `{ "machineId": "mac-mini" }` for one. It answers 202 with the status list, 409 if a scan is already running, and 400 if the machine is unknown or paused. Manual scans work even with automatic scans turned off. The request needs a JSON body and must come from the same origin, and in production it also has to pass Cloudflare Access.

To stop Scout from contacting a remote machine, add `"paused": true` to its entry in `machines.json`. Scout then makes no connection to it at all: no scans, live reads, meters, outage checks, jobs, or control actions. The machine keeps its catalog rows and history. The Services page shows it as Paused, and the Resources page hides its saved meter card. To resume it, remove the flag or set it to false. Its state shows as `unknown` until the next probe. You do not need to restart the hub. Scans pick up the change within a minute, live reads on their next cycle, and jobs and control actions on the next request. Anything already running when you pause a machine can finish. The flag has no effect on the machine that runs the hub.

## Describe your machines

Copy the example and edit it:

```
cp machines.example.json machines.json
```

`machines.json` is git-ignored. It holds one object with a `machines` array:

```json
{
  "machines": [
    {
      "id": "desktop",
      "name": "Desktop",
      "os": "windows",
      "arch": "x64",
      "transport": { "type": "local" },
      "projectRoots": ["C:/Projects/*"]
    },
    {
      "id": "mac-mini",
      "name": "Mac mini",
      "os": "macos",
      "arch": "arm64",
      "address": "192.168.1.20",
      "transport": { "type": "ssh", "target": "user@192.168.1.20", "options": ["-i", "~/.ssh/id_ed25519"] }
    }
  ]
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `id` | yes | A short key such as `desktop` or `mac-mini`. You pass it to the scan command, and the catalog files every row under it, so keep it stable. |
| `name` | yes | The display name on the page and in CLI output. |
| `os` | yes | `windows`, `macos`, or `linux`. It decides which adapters run. |
| `arch` | yes | `x64` or `arm64`. Installer downloads use it to pick the right file. |
| `address` | no | The machine's network address, stored in the catalog for reference. Scout connects through `transport`, not this field. |
| `transport` | yes | `{ "type": "local" }` for the machine Scout runs on, or `{ "type": "ssh", "target": "user@host", "options": [...] }` for a remote. `options` holds extra ssh arguments, such as `["-i", "~/.ssh/id_ed25519"]` or `["-p", "2222"]`. |
| `projectRoots` | no | Folders that hold your projects. A path ending in `/*` means each child folder whose name does not start with `_` or `.`. Scout reads pinned tool versions from these projects, and on the hub machine it also finds launch recipes in them. The `/*` form expands only on the local machine, so list remote project folders one by one. |
| `cloneRoots` | no | Folders scanned for git clones. The probe expands a leading `~` and skips a path that does not exist. When the key is absent, Scout uses `~/Repositories`, `~/repos`, `~/src`, `~/code`, `~/git`, `~/Projects`, `~/projects`, and `~/dev`, plus each `projectRoots` entry with a trailing `/*` removed. An empty array scans no clones. A folder whose name starts with `_` or `.` is entered only when an entry names it. |
| `extraCloneRoots` | no | Folders added to the clone roots, on top of the defaults or on top of an explicit `cloneRoots` list. Use it to opt a folder in, such as `~/_resources`, without giving up the defaults. A folder whose name starts with `_` or `.` is entered when it is named here. |

Exactly one machine should use the `local` transport. That machine is the hub machine: the hub runs there, health checks probe its ports, and launch recipes and stacks start there. Write Windows paths with forward slashes (`C:/Projects/*`) so the JSON needs no escaping.

A Windows machine is read through the local transport, because remote commands need zsh or bash and Windows has neither. In practice the Windows machine is your hub machine, and a second Windows machine cannot be scanned over ssh today.

## SSH access for remote machines

Scout calls ssh with `BatchMode=yes` and an eight-second connect timeout, so a remote must accept your key without any prompt. On a Windows hub machine it uses the ssh that comes with Git for Windows when that is installed, because the ssh bundled with Windows often exits with a crash code after finishing. Set the `SCOUT_SSH` environment variable to the full path of another ssh program to override that choice. It installs nothing on the remote side, and every probe is a read-only command.

1. Turn on the ssh server on the remote. On macOS that is System Settings, General, Sharing, Remote Login. On Linux, install and start `openssh-server` or your distribution's equivalent.
2. Make a key on the hub machine if you do not have one: `ssh-keygen -t ed25519`.
3. Add the public key (`~/.ssh/id_ed25519.pub`) to `~/.ssh/authorized_keys` on the remote. `ssh-copy-id user@host` does this from macOS or Linux. From Windows, copy the file's contents and append them on the remote by hand.
4. Connect once interactively (`ssh user@host`) and accept the host key. Batch mode refuses unknown host keys.
5. Confirm the non-interactive path works:

```
ssh -o BatchMode=yes -i ~/.ssh/id_ed25519 user@host true
ssh -o BatchMode=yes -i ~/.ssh/id_ed25519 user@host 'zsh -lc "command -v brew"'
```

The first command must exit with no output and no prompt. The second shows whether the login shell can find Homebrew on a Mac. If your key has a passphrase, load it into an ssh agent first. A hub started at login needs the agent running with the key loaded.

## The first scan

Scan one machine at a time at first, so a problem on one does not hide in the output of another:

```
pnpm --filter @scout/cli scan desktop
pnpm --filter @scout/cli scan mac-mini
```

With no machine ids, the scan covers every machine in `machines.json`. `--only` limits it to some sources, for example `--only brew,cask` or `--only listeners,services`, and `--db path` points it at a different catalog file. The catalog lives at `.scout-data/catalog.db`, and the whole `.scout-data` folder is git-ignored local state.

A full scan of a Windows machine takes about two and a half minutes. The first scan of any machine takes longer, because it reads every Claude Code and Codex session log once to count which tools AI agents run. Later scans start from a stored checkpoint.

Each source prints one line: what it found and how many rows it added, changed, or removed. `skipped` means the tool is not installed or a guest is not running. Scout never starts a guest or a service to scan it. `unreachable` means the transport failed, and the troubleshooting section covers the usual causes.

`pnpm --filter @scout/cli report` prints the latest result of every source on every machine, and `pnpm --filter @scout/cli list` queries the catalog from the command line.

## Look up versions

```
pnpm --filter @scout/cli research
```

This asks each package's source for its newest version and prints the updates it finds. Only package names leave the machine, and only to public endpoints. A hub started with `--schedule` (or in production mode) refreshes these lookups by itself when each source's cache lapses.

## Start the hub

```
pnpm --filter @scout/hub start -- --live
```

Then open http://127.0.0.1:4870/. The page has Catalog, Updates, Review, Jobs, and Services views. The hub always listens on 127.0.0.1, whatever the mode.

| Flag | Effect |
| --- | --- |
| `--port N` | Listen on another port (default 4870). |
| `--live` | Turn on live reads: listeners and service state every 3 seconds for Windows machines and every 20 seconds for others while a Services page is open, every 2 minutes otherwise, plus the Cloudflare reader if a token is set. |
| `--schedule` | Refresh version lookups on a schedule. Production mode turns this on. |
| `--production` | Require Cloudflare Access on every request (see below). |
| `--no-jobs` | Turn off update jobs. |
| `--no-control` | Turn off start, stop, restart, disable, and enable. |
| `--no-models` | Turn off the AI toolkit even when it is configured. |
| `--schedule-models` | Let release-note summaries and vendor-page reading use the AI toolkit on their own schedule. |
| `--no-cloudflare` | Skip the Cloudflare reader. |
| `--no-health` | Turn off health checks. `--health-interval N` sets their period in seconds (default 120, at least 30). |
| `--no-watch` | Turn off the outage watch. |
| `--no-competitor-watch` | Turn off the competitor watch schedule. Manual checks still work. |
| `--watch-interval N` | Set the outage watch period in seconds (default 120, at least 30). |
| `--db path` | Use another catalog file. |
| `--access path` | Use another Access configuration file in production mode. |

Without `--live` or `--production` the hub opens no ssh connections by itself, which suits a quick look at the catalog.

## Local mode and production mode

Local mode (`--live`) has no sign-in. It answers only requests whose Host is `127.0.0.1`, `localhost`, or `[::1]`, and requests that change anything must carry a JSON content type and, when they carry an Origin, a loopback one. A web page in another browser tab cannot drive it. Use it when you only open Scout on the hub machine itself.

Production mode puts the page on a public hostname behind Cloudflare Access, for example `scout.example.com`. The hub still listens on loopback, and a `cloudflared` tunnel on the same machine carries traffic to it. In this mode the hub answers only the hostname in `access.json`, and every request must carry a valid Access token. The hub checks the token itself: the RS256 signature against your team's published keys, the issuer, the audience, the time window, and the email.

To set it up:

1. In Cloudflare Zero Trust, create a tunnel on the hub machine and route `scout.example.com` to `http://127.0.0.1:4870`.
2. Create a self-hosted Access application for `scout.example.com` with a policy that admits only you. Copy its Application Audience (AUD) tag.
3. Copy `access.example.json` to `access.json` (git-ignored) and fill it in:

```json
{
  "host": "scout.example.com",
  "teamDomain": "your-team.cloudflareaccess.com",
  "aud": "the-application-audience-tag-from-cloudflare-access",
  "allowedEmails": ["you@example.com"]
}
```

`allowedEmails` is optional. When it is set, the token's email must be one of them in addition to passing the Access policy.

4. Start the hub with `pnpm --filter @scout/hub start:production`. That runs `--production --schedule-models`, and production mode turns on the live reads and scheduled lookups as well.

5. To let a phone or an installer save the page as an app with its icon, add a second self-hosted Access application for the same hostname with the action Bypass and these paths as its destinations: `/manifest.webmanifest`, `/icon.svg`, `/icon-192.png`, `/icon-512.png`, `/icon-maskable-512.png`, `/apple-touch-icon.png`, and `/favicon-32.png`. Installers fetch those files without your sign-in. The hub serves exactly those paths to a GET without a token, and every other path still needs one.

In production mode, http://127.0.0.1:4870/ answers `421 misdirected request`. Use the public hostname.

## Using the portal on a phone and offline

The portal works in a phone's browser and as an app saved to the home screen. To save it with its icon, add the Bypass application from step 5 of [Local mode and production mode](#local-mode-and-production-mode).

### On a narrow screen

When the window is narrower than 720 pixels, the top navigation moves to a tab bar along the bottom of the screen. The tabs are Services, Resources, Alerts, Outages, and More, and More opens a sheet with Updates, Claude, Competitors, Catalog, Review queue, Jobs, and Settings. The Alerts tab carries the number of open alerts. The Catalog and Updates tables show each row as a card, and the detail panel takes the whole screen when it opens.

On a narrow screen, Services opens filtered to the hub machine when the link does not name a machine. Choose All machines in the machine menu to see the rest. A link that names a machine opens on that machine.

The density button in the header cycles through Auto, Comfortable, and Compact. Auto gives taller rows and 44-pixel touch targets on a touch screen and the tight desktop rows with a mouse, and each browser remembers its own setting.

### Find a port, machine, or service

Press Ctrl+K (Cmd+K on a Mac), or tap the magnifier in the header, and start typing. The palette matches ports, machines, services, and page names, and a port can be typed as `port 4870`, `:4870`, or `4870`. Choosing a result opens that page or item. Every result is a link, and nothing in the palette starts, stops, or changes anything.

### When the hub is out of reach

As you browse, the service worker keeps a copy of each page file and each successful answer from the hub. If the hub cannot be reached, for example because the hub machine is off or the phone has no signal, the portal shows those saved copies instead. A gold strip then reads "Offline, as of" and a time, which is when the oldest answer on the screen was saved. Buttons that would change something, such as Start and Stop, are dimmed, and the hub refuses the request if one is sent anyway. When the hub answers again, the strip offers a reload.

A page has a saved copy only if you opened it in that browser while the hub was reachable, so open the pages you want on hand before you leave home. Each browser keeps at most 200 saved answers.

## Planning an update window

The "Plan a window" button on the Updates page opens a plan for each machine with pending updates. "Safe to start now" lists updates that close nothing and share nothing with a running program, in the order they should run: a library or runtime goes before the programs that use it. "Better in the quiet window" lists updates that would close or restart a running program, plus anything that shares a library with one, so a library and its dependents are updated together. "Needs you first" lists updates Scout will not put in either list: a blocked or frozen update, one that needs the Windows administrator prompt, and one whose dependents need a check. Each held line gives the reason.

The quiet window is 03:30 to 05:30 on the clock of the computer running the hub. Each list has a Review button that opens the usual confirmation dialog with the updates in plan order, and nothing starts until you confirm.

The "Run the plan automatically in the quiet window" switch is off by default. When it is on, Scout queues the first two lists once, when the window opens, with no confirmation, so updates that close or restart a running program go ahead too. Held updates stay held. A run queues at most 15 updates per machine, keeping a library with the programs that use it, and the rest are planned again the next night. The "Updates per machine each night" box under the switch changes the limit to any whole number from 1 to 100. If any update from a run fails, the switch turns itself off and the panel shows which update failed, so one bad night does not repeat. Scout sends a notice through the Discord webhook and a desktop notice when a run finishes cleanly or pauses. Turning the switch on while the window is open queues the plan at once. If the hub is not running when the window opens, that night is skipped and the next window runs it. The switch and the last run are kept in `.scout-data/update-window.json`. The panel shows when the last run happened and how many updates it queued, and the Jobs page shows the jobs themselves.

Each updatable row on the Updates page has an "Auto" menu with Off, patch, up to minor, and any update. The choice is the biggest version step the automatic run may take for that program on that machine. The "The run applies" menu in the panel chooses what a run takes: "Only programs marked for automatic updates", the default, or "Every planned update", which is how the switch behaved before the menu existed. A switch that was already on keeps running every update until the menu is changed. A library and the programs that use it run together only when all of them are marked, and an update whose step is not classified counts as a major one. The marks live in the catalog and follow a program across scans. `GET /api/updates/auto-updates` lists them, `POST /api/updates/auto-updates` takes an `installId` and a `maxBump` of `patch`, `minor`, `major`, or `null` to clear it, and `POST /api/updates/window/auto` takes a `scope` of `opted-in` or `all`.

## Watching an update

While an update runs, its row on the Updates page and its entry on the Jobs page show the current stage, a progress bar, and the elapsed time as m:ss, refreshed every 1.5 seconds. Updates through winget and the Microsoft Store move through four stages: Downloading the update, Checking the download, Installing, and Finishing up. Updates through brew and brew cask skip Checking the download. Other package managers print no stages, so their jobs show a single moving bar. A queued job reads "Waiting for its turn", a job in preflight reads "Checking the install", and a job whose command has ended reads "Confirming the new version".

A machine-scope winget or Microsoft Store update on the hub computer (the computer running Scout) triggers a Windows administrator (UAC) prompt. Its confirmation dialog has a checkbox, "Windows will ask for administrator permission. I am at this computer and will approve the prompt.", and the update starts only after it is ticked. An API call needs `allowAdmin: true` for the same update, or it fails with "administrator prompt needs confirmation". Remote and SSH machines, and brew or sudo updates that need admin rights, still fail with a needs-admin error. When an update failed because the administrator prompt was needed or declined, and the update is still available, the Updates page shows a Retry with admin prompt button beside Update. The button opens the usual confirmation dialog with the administrator checkbox already ticked, so use it at the computer that runs Scout and press Start updates when you are ready to approve the prompt.

Scout never runs anything as administrator and never answers the prompt. The winget installer raises the Windows prompt, and Scout watches for it. While the prompt is up, the job reads "Windows is asking for permission on <machine>. Approve the prompt to continue.", its status reads "waiting for the Windows prompt", and the browser tab title changes to "Needs you - Scout". If nobody answers within 3 minutes of the prompt appearing, Scout stops the update and fails the job, so one ignored prompt cannot hold up the rest of that machine's queue. A declined prompt fails the job at once, and Stop works the whole time.

Before a winget or Microsoft Store update on the hub computer, Scout records the Windows services that belong to the package, start automatically, and are running. A service belongs to the package when its program sits in the package's install folder or its name matches the package's name or id. When the installer exits, whether it succeeded or failed, Scout starts any of those services that are no longer running and gives up after 60 seconds in all. This keeps an update such as cloudflared from leaving its service stopped. The job shows the work as the `services-before` and `services-restore` steps. If a service will not start, the job keeps a "service" attention note naming it, and the note stays after the job ends. To start the service yourself, run `Start-Service -Name '<name>'` in an elevated PowerShell. Scout runs as the signed-in user and never elevates, so it can start a service that runs as LocalSystem only after an administrator grants that user the right once. To grant it, run `sc.exe sdshow <service>` in an elevated PowerShell, add `(A;;RPWPLCLORC;;;<user SID>)` before the `S:` part of the output, and apply the result with `sc.exe sdset <service> <descriptor>`. In the same prompt, run `sc.exe failure <service> reset= 86400 actions= restart/5000/restart/5000/restart/30000` so Windows restarts the service if it crashes.

Scout finds `npm`, `npx`, and `pnpm` without relying on PATH. It looks beside the Node it runs on, in `PNPM_HOME`, `%APPDATA%\npm`, `%LOCALAPPDATA%\pnpm`, and `%ProgramFiles%\nodejs`, so a hub that its supervisor starts with a short PATH still runs npm and pnpm updates. When a program on the hub computer is briefly locked as it starts (EACCES or EBUSY, which happens when winget updates itself through App Installer), Scout retries up to 5 times, 3 seconds apart, within the command's time limit. If winget still cannot be read after an update, the job reports "could not read the installed version after the update; check it with winget list".

During a local Windows update, Scout also checks every 4 seconds for windows opened by the installer. When one appears, the job reads "The installer opened a window on <machine>: <window title>. It may be waiting for you." and the status reads "installer window open" until the window closes. Scout leaves the window alone, and Stop stays available. If the update then runs into the 20-minute limit, the failure says the installer opened a window and may have been waiting.

The versions in an update plan come from the last scan, and an installed app can move after that scan. Before an update runs, Scout reads the installed version again and continues from what it finds instead of failing.

If the installed version already equals or passes the target, the job finishes as done without running the installer, and the catalog row takes the live version. If the installed version differs from the planned one but is still below the target, the job continues from the live version. Scout rewrites the job's from-version and the catalog row and notes the change in the preflight step.

If Scout cannot read the installed version, the update stops with "could not read the installed version; the package manager did not answer. Retry the update in a minute". For winget and Microsoft Store packages, Scout first tries the check up to 3 more times, 5 seconds apart. Those retries cover the seconds after an App Installer update, when winget does not answer.

Scout previews the update again with the live version twice: once before the update and once just before the installer runs. If a constraint, a hard dependency, or a package winget cannot upgrade refuses the update, the job stops with that reason. If the catalog now offers a newer target that the constraints allow, the job's target moves to it and the preflight step notes the move.

Sometimes winget no longer offers the pinned version. Scout recognizes this from exit code 0x8A150010 or from output that says no version or package matches. When the installed and target versions share a major version, Scout runs the update once more without the pinned version as the `update-latest` step. The result counts only if it is at or above the target and in the same major version. When the major versions differ, the job fails with "winget no longer offers <target>; rescan and retry".

After a successful update of a winget or Microsoft Store package, Scout runs the verify check up to 4 more times, 5 seconds apart, until the version reaches the target. You can change the wait with `retryDelayMs` in the runner's settings. The default is 5000.

At startup the hub rewrites the stored message of any failed update job that still carries an old runner's text. A message of "command exited with code <winget code>" becomes the plain-words message for a code Scout now recognizes. A message of "installed version changed since the plan" becomes "the installed version moved after the last scan; retry the update, which now continues from the version that is installed". Nothing else about the job changes.

When winget exits with a documented code, the failure message says in plain words what happened: the installation was canceled, the app is running, another installation is in progress, or the computer needs a restart to finish. If there is a next step, the message names it, such as closing the app or trying again after the other installation finishes. Winget code 0x8A15002B, which Audacity produces, means the newer version uses a different installer type than the installed one, and the message tells you to uninstall the package and install the newer version. For a package winget cannot upgrade, such as MSYS2, the message points you to the publisher's method, which for MSYS2 is `pacman -Syu` run inside MSYS2. MSI error 1603 from Epic Games Launcher means the update needs an administrator prompt or needs the app closed. Code 0x8A150030 means winget could not remove the installed version first, and unless the old uninstaller returned 1603, the fix is to close the app and try again; jobs that already failed with this code show the new message once the hub starts. Code 0x8A150011 means the downloaded installer did not match its published hash, so try again later, and 0x8A150008 means the download failed, so check the connection and try again. Sometimes winget exits with success while itch or Epic's own updater still holds the old version. The job then finishes as done with "installed; this app finishes updating itself, so Scout shows the new version after its next scan", and the Updates page shows the new version after that scan. If a hub restart interrupts an update job, Scout queues the job once more and starts it again from the beginning. A second interruption of the same job fails it with "interrupted by a restart during <stage>; check the installed version, then retry the update". The failure clears any waiting note and stops the rest of the job's batch. A download job fails the first time a restart interrupts it.
Three packages never reach winget because winget cannot update them. Scout catches them before building a command, so no job is queued: the Updates page shows the reason on the row, the confirm step lists the package as refused, and automatic update windows show it as held. MSYS2 (`MSYS2.MSYS2`) gets "MSYS2 updates through its own package manager; run pacman -Syu in the MSYS2 shell, because winget cannot upgrade it." The version winget reports for MSYS2 is only the installer date. Before this change, itch (`ItchIo.Itch`) updated itself and still showed as outdated. Its row now reads "itch updates itself when it runs, and winget cannot see the new version; open itch to update it." Audacity (`Audacity.Audacity`) is refused only when the new version has a different major version from the installed one, with "this version uses a different installer type; uninstall Audacity and install the new version." Updates within the same major version still run through winget, and if Scout cannot read either version number, the update goes ahead. The check matches these exact winget and Microsoft Store ids and leaves other ecosystems alone. For that case the Cannot update list shows an Uninstall and reinstall button, and it works only at the computer that runs Scout because the uninstall and the install can each raise an administrator prompt. After you tick the checkbox in the confirmation, Scout uninstalls Audacity, installs the new version, and checks the installed version. Settings in your user profile stay, but plug-ins and anything else in the program folder are deleted. If the uninstall fails, nothing is installed, and if the install fails, Audacity stays removed until you run `winget install --id Audacity.Audacity` on that machine.

## Optional integrations

All of these stay off until configured, and the page works without any of them.

### Cloudflare reader

The reader lists your zones, DNS records, tunnels and their ingress rules, Access applications, and Workers routes with GET requests only, and joins each public hostname to the machine and port behind it. It needs a Cloudflare API token with read permission for those areas. A missing permission leaves that part out and marks the read as degraded.

Scout looks for the token in this order: the `SCOUT_CLOUDFLARE_TOKEN` environment variable, then a secret named `CLOUDFLARE_SCOUT_READ` in Bitwarden Secrets Manager through the `bws` CLI (which needs `BWS_ACCESS_TOKEN` in the hub's environment). `--cloudflare-secret NAME` reads a differently named secret. The account comes from a `CLOUDFLARE_ACCOUNT_ID` secret if `bws` has one, otherwise from the first account the token can see. The token stays in memory and is never written to the catalog.

The reader runs with `--live` or `--production`. To run it once from the command line:

```
node packages/cli/src/main.ts cloudflare read
node packages/cli/src/main.ts routes
```

If a tunnel's name does not identify its machine, map it in `.scout-data/tunnel-hosts.json`, a JSON object of tunnel name to machine id.

### GitHub token

Version lookups against GitHub releases work without a token but hit GitHub's anonymous rate limit quickly. Set `SCOUT_GITHUB_TOKEN` to a token with no scopes to raise it.

### AI toolkit

Scout never calls a model API itself. Set `SCOUT_AI_TOOLKIT` to the path of a PowerShell script that runs a model for it. Scout calls it as:

```
pwsh -NoProfile -NonInteractive -File <toolkit> <route> <instruction> -Cwd <folder> -Tools read -NoCharter
```

The prompt is in `prompt.txt` inside that folder, and the instruction tells the model to read it. The script prints the answer, and lines that start with `[ai]` are ignored. `SCOUT_MODEL_ROUTE_PUBLIC` names the route for public text (release notes, vendor pages, and service names), and `SCOUT_MODEL_ROUTE_INTERNAL` names the route for dependency discovery, which sends a stripped copy of your inventory. They default to `public` and `internal`, so point them at a local model if you want your inventory to stay on your own hardware.

With a toolkit set, the page can summarize release notes, describe services from their public names, and propose dependencies between installed programs, each on request. With `--schedule-models`, release-note summaries and vendor-page version reading also run on a schedule. All model use is capped at 30 calls in any rolling hour.

The `enrich` script is separate from the toolkit. `pnpm --filter @scout/cli enrich export` writes batches of package names (no paths or hostnames) to `.scout-data/enrich` for whatever model you choose, and `enrich apply <file>` validates the answers and stores them as descriptions and categories.

### Local AI gateway for project descriptions

Project descriptions can come from an OpenAI-compatible gateway running on the hub machine that publishes a discovery document. Configure it in `.scout-data/cogitator.json` with `gateway` (a loopback URL, `http://127.0.0.1:8470` by default), `role` (default `describe`), and optionally `discoveryFile`, and put its key in `SCOUT_COGITATOR_KEY`. Scout refuses a gateway URL that is not on loopback. This path also needs the AI toolkit to be configured.

## Outage alerts

With `--live` or `--production`, the hub checks for outages every 2 minutes. A machine can hang in a way that still answers ping and accepts TCP connections but sends no data, so the machine check opens a TCP connection to the ssh port and waits up to 8 seconds for the SSH greeting. It never logs in. A machine that sends the greeting is up, one that accepts the connection but sends no greeting is hung, and one that refuses or fails the connection is down.

Everything below is watched by default:

- Every machine in `machines.json`, through its ssh port.
- Every public hostname from the Cloudflare reader that is already a health target and has answered a probe at least once. A hostname that has never answered, such as one used only through Tailscale that returns HTTP 530 from outside, is not watched until its first answer, and any outage already open for it is closed without a notice.
- Every service and listening port seen running that is meant to stay up at all times: Windows services that start automatically or at boot, launchd jobs with KeepAlive set, the ports those services listen on, ports served by a container, and ports that a published Cloudflare hostname points to. An item that stops qualifying has its open outage closed without a notice.

Scheduled tasks, services you start by hand, updater services, system plumbing, essential system services, browser debug ports, and ports opened by dev servers and other apps are not watched, so closing an app on purpose raises no alert. To watch one of them anyway, set it to `true` under `items` in `.scout-data/watch.json`.

An outage is confirmed after 2 failed checks in a row, and its start time is the first failed check, so a quick restart or update raises nothing. One recovery notice follows, with how long the outage lasted. A machine or address that fails 3 separate times within 30 minutes is marked flapping. Service checks count at most once per 2-minute window, even while an open Services page refreshes them more often, and an incomplete read never counts as a failure.

Each outage is stored in the `outages` table of `.scout-data/catalog.db` with what failed, its kind, its state, its start and end, and a detail line. The Outages tab of the Services page lists open and past outages, and each one also appears on the Alerts tab as a high-severity `machine-outage` or `service-outage` alert.

### Notices

Unless the `scout-notify` sender is in `cresset` mode, where the desktop is only a fallback, each confirmed outage and each recovery shows a desktop notification on the hub machine: a tray balloon on Windows, an `osascript` notification on macOS, and `notify-send` on Linux. For a Discord post as well, create a webhook in the Discord channel's settings (Integrations, Webhooks, New Webhook), copy its URL, and set it as `SCOUT_DISCORD_WEBHOOK` in the hub's environment. Scout accepts only `discord.com` and `discordapp.com` webhook addresses, and its posts never mention anyone. Scout reads the address from the environment, and on Windows it also reads `.scout-data/discord-webhook.dpapi` when the variable is unset, a file encrypted for your Windows account that you create yourself (`ConvertTo-SecureString -AsPlainText -Force | ConvertFrom-SecureString`). Scout never writes the address to a file or shows it on the page.

To check the setup, press Send a test notice on the Outages tab. The same tab shows the status of each notice channel.

**Cresset notices.** Scout can also post its notices to Cresset through the Cresset client kit while `~/.cresset/cresset.json` lists a `scout-notify` sender whose mode is `both` or `cresset`. In `both` mode, the desktop notification and Discord run as usual and each notice is also posted to Cresset. In `cresset` mode, Cresset alone gets the notice, and Scout uses the desktop notification and Discord only when the kit cannot hand it over, for example because Cresset cannot be reached. The kit keeps a post it could not deliver and sends it on its next run, so a notice that used the fallback can also show up in Cresset later. In `direct` mode, or with no `scout-notify` sender, nothing goes to Cresset.

### Switches and maintenance

The Outages tab has an on/off switch for each kind of check, each machine, and each item. Turning an item off closes its open outage without a notice. The switches are saved in `.scout-data/watch.json` on the hub machine. Before planned work, pause the watch for 1 or 8 hours from the same tab.

**On-demand services.** Add a rule to the `onDemand` list in `.scout-data/watch.json` for any service or port that a supervisor starts on demand and stops when idle, and the outage watch stops watching it. Each rule names a `machine` and a `port`, a `name`, or both (both must match), plus an optional `reason`, and a name accepts `*` as a wildcard and ignores case. This rule covers the waker container on gamemaster port 31013: `{"onDemand": [{"machine": "gamemaster", "port": 31013, "reason": "Foundry v13 waker container: stopped when idle, started on the next visit"}]}`. A port rule survives a container rename, so it replaces a per-item switch, and setting the item to true under `items` still forces a watch. Cogitator engine ports need no rule because Scout already skips them.

**Health panel and catalog size.** The Health panel on the Services page has a certificate line that names the next certificate to end and counts how many end within 14 days, and the Services table has Last run and Last result columns, with Windows scheduled task result codes shown as words. Once a listener or service row has been gone for two hours, the hub deletes it if it lasted under an hour or sat on an ephemeral port (49152 and up) without a container. Rows marked expected down, rows an unresolved alert targets, rows the outage watch tracks, and any other row that lasted an hour or more stay in the catalog. A long-gone ephemeral port therefore drops out of the catalog, and the events table keeps its history.

The CLI covers the same ground:

```
node packages/cli/src/main.ts outages --state open
node packages/cli/src/main.ts outages --state all --limit 50 --machine mac-mini
node packages/cli/src/main.ts outages pause 60
node packages/cli/src/main.ts outages resume
node packages/cli/src/main.ts outages unwatch machine mac-mini
node packages/cli/src/main.ts outages watch machine mac-mini
```

`--state` takes `open`, `closed`, or `all`, and `--machine` takes a machine id. `outages pause` takes a number of minutes. `watch` and `unwatch` take `machine`, `check`, or `item`, followed by its name.

`--no-watch` turns the watch off, and `--watch-interval N` sets its period in seconds (default 120, at least 30).

### When the hub itself stops

The hub writes `.scout-data/heartbeat.json` every 30 seconds. The watchdog reads it every 60 seconds. When the heartbeat is more than 180 seconds old, the watchdog sends the Discord post and the desktop notification, then a recovery notice with the duration once the heartbeat moves again. When the heartbeat is more than 120 seconds old and the hub's port does not answer an HTTP request within 10 seconds, or the heartbeat is more than 600 seconds old, the watchdog restarts the hub. It reads the process id from `heartbeat.json`, ends that process only if it is the production hub (a `node` command line containing `src/main.ts` and `--production` or `--live`), and on Windows runs the hub's scheduled task named in `.scout-data/install.json`. Scans and updates the hub started keep running, and the new hub requeues or marks interrupted any job that was running. After a restart the watchdog waits 240 seconds for a new heartbeat. After 3 restarts in 30 minutes it sends one "Scout hub keeps hanging" notice and stops restarting until the hub recovers or the window passes. The watchdog never touches the catalog, and apart from the scheduled task it runs the same on Windows, macOS, and Linux. Run it as a second login service ([Run the hub at login](#run-the-hub-at-login)). `--stale <seconds>` changes the notice threshold and `--interval <seconds>` changes how often it checks. `--heal-after <seconds>` changes the restart threshold, `--port` points it at a hub on a port other than 4870, and `--no-heal` turns restarts off.

Each beat is also sent to the `relay-heartbeat` Cloudflare Worker, which can notice when this whole machine is down. The hub makes an empty `POST` to `https://relay-heartbeat.rpgm-tools.workers.dev/beat/scout` with the Bitwarden secret `SCOUT_HEARTBEAT_BEAT_TOKEN` as the bearer token, so the hub process needs the same `bws` login it uses for Cloudflare. The token is read once and held in memory. When a post fails (no network, no token, a refused token), the hub drops it and logs a line the first time, then another when the relay answers again. The next beat tries again; a missing token is looked up again after 5 minutes. The file and the watchdog do not depend on any of this. Start the hub with `--no-relay` to skip the post.

When the hub starts and finds its last heartbeat more than 5 minutes old, it records a `monitor-gap` outage, "Scout was not running", that covers the silence. An outage of the hub machine itself shows up this way once the machine is back. While the whole hub machine is down, nothing can send a notice: the watchdog covers a hub process that hangs or stops.

## Fleet failure alerts

Fleet alerts stay off until the hub finds a config file. Copy `fleet.example.json` from the repo root to `.scout-data/fleet.json`, which git ignores, and fill it in. The file never holds the ingest token or the webhook address. Instead, it names the environment variables that hold them through `ingestTokenEnv` and `urlEnv`, for example `SCOUT_FLEET_INGEST_TOKEN` and `SCOUT_FLEET_WEBHOOK_URL`.

Set the token variable on the hub and on every machine that posts packets. The hub answers 503 while no token is configured and 401 when a machine sends the wrong one.

To watch a job, run it through the shell wrapper at `tools/fleet/scout-run.sh` or the PowerShell wrapper at `tools/fleet/scout-run.ps1`. The wrapper times the command and posts a packet when the command fails or runs past `--timeout-seconds`. With `--expect-output`, a run that prints nothing also counts as a failure. The wrapped command does not inherit the token or the hub address.

```
scout-run.sh --fleet-host <name> --component <name> [--timeout-seconds N] [--expect-output] [--failure-class C] -- <command>
```

A critical incident messages you at once through the notifiers in your config, even during quiet hours (22:00 to 07:00 by default). Warnings and info arrive in a digest at 08:00 and 18:00. An incident resolves after three clean checks in a row, and a critical incident then sends you one recovery message. A warning that recovers sends no message and shows up in the next digest marked "(recovered)". An incident has no daily message limit unless you set one: give `maxNoticesPerDay` a positive number and the incident goes quiet for the rest of the day once it reaches that count, while the digest keeps listing it. To change the clean-check count or the limit, set `resolveAfterCleanChecks` and `maxNoticesPerDay` in the `policy` section of fleet.json. Both keys are optional. Open incidents are listed at `GET /api/fleet/incidents`. To skip notices for problems that clear quickly, set the optional `confirmMinutes` key in the `policy` section of `fleet.json`. A new critical incident then waits that many minutes before its first notice, and if it recovers within the wait, Scout sends neither the incident notice nor the recovery notice. The incident's healer still runs at once. An incident that puts data at risk (failure class `resources`, or a packet that says data is at risk) is not held. The default is 0, which sends the first notice at once. If the hub restarts during the wait, the held notice is lost, but the escalation notice after `escalateAfterMinutes` still goes out.

The Incidents tab on the Services page lists the fleet incidents the hub collects. It shows counts of open, acknowledged, resolved, and open critical incidents, and a chip per host with its open count that filters the table to that host. You can filter by state (open and acknowledged by default, all, or resolved), host, failure class, and a search over component and summary, and the filters stay in the page address so you can share a view. Open critical incidents sort first, then the newest. Opening a row shows the summary, owner chat, runbook, the packet's evidence as plain text, and the latest 200 events, oldest first. Each row has Investigate, Acknowledge, Snooze for 1, 4, or 24 hours, and Mute, which asks for a reason of 1 to 500 characters and stops future notices for that host, component, and failure class. Investigate reports "No investigator is configured on this hub." when `investigator` is not set in `fleet.json`. The tab refreshes every 30 seconds while it is visible and again when you return to the browser tab. The tab is hidden when the hub has no fleet incidents route.

### Reading an alert

Each alert puts one fact on each line, in this order:

- What happened: the incident's summary, or how many clean checks it took to recover.
- What it is: what the component does, if you described it in fleet.json.
- Real or false alarm: why it looks real, whether it keeps clearing and coming back, or why it is probably a false alarm, plus any cause triage left.
- How often: how many times it opened in the last 24 hours and when it was first seen.
- Owner: who owns it, or that no owner is assigned.
- Investigation found: the cause, when an investigation finished with one.
- Next step: what to do, such as a proposed fix, a runbook, or tapping Investigate, Snooze, or Mute.

Recovery messages leave out the Real or false alarm and Investigation found lines.

The What it is line, the false-alarm sentence, and your own next-step wording come from the optional `components` list in fleet.json. Each entry has a `host` and a `component`, both of which accept `*` as a wildcard, plus a `description` and optional `falseAlarm` and `nextStep` text. Scout uses the first entry that matches. The list holds up to 200 entries, and each text field can be up to 600 characters. Without a matching entry, an alert still carries every other line.

```json
"components": [
  {
    "host": "server",
    "component": "backup*",
    "description": "The nightly backup of the documents folder.",
    "falseAlarm": "the machine was asleep at the scheduled time and the job ran a few minutes later",
    "nextStep": "Open the backup log and check the last line for an error."
  }
]
```

### Telegram delivery

To get fleet alerts in Telegram, add this `command` notifier to fleet.json and set `SCOUT_TELEGRAM_TOKEN` and `SCOUT_TELEGRAM_CHAT` in the hub's environment. The flags give the names of the variables, so the bot token and chat id stay out of the repo and fleet.json. If a variable is missing, the notifier exits with code 2 and names the variable.

```json
{ "type": "command", "command": ["node", "tools/fleet/telegram-notify.mjs", "--token-env", "SCOUT_TELEGRAM_TOKEN", "--chat-env", "SCOUT_TELEGRAM_CHAT"] }
```

Each incident message carries Investigate, Snooze, and Mute buttons. Telegram lets only one process poll a bot for updates, so Scout never polls. On a tap, the gateway that already polls your bot runs the relay with the button's callback data: `node tools/fleet/telegram-action.mjs <callback_data> [--hub URL] [--actor NAME] [--token-env NAME]`. The relay sends the action to the hub at `--hub`, which defaults to `http://127.0.0.1:4870`. Put the ingest token in the gateway's environment under `SCOUT_FLEET_INGEST_TOKEN`, or under the name you pass to `--token-env`. The value must match the hub-side variable that `ingestTokenEnv` names in `fleet.json`. A snooze lasts 60 minutes, and Mute records `muted from channel by <actor>`. The relay waits up to 120 seconds for Investigate and 15 seconds for the other buttons, then prints one JSON line `{ok, action, incidentId, message}`. It exits 0 on success, 1 on failure, and 2 on bad usage or an unset token variable. If you see `hub refused the token`, the gateway and hub values differ. If you see `hub has no ingest token configured`, the hub-side variable is unset.

To make Investigate do something, set `investigator` in `fleet.json` to a command. On each Investigate tap the hub runs it and writes one JSON object to its stdin: `{"incident": {id, host, component, failureClass, severity, state, firstSeen, lastSeen, count}, "packet": <the evidence packet>}`. Have the command print `{"ok": true|false, "reference": optional short text, "error": optional text}` as its last line, and the reply reads `Investigation started: <reference>`. If the last line is not JSON, the hub goes by the exit code and uses the first 200 characters of output as the reference. The hub waits at most 90 seconds and reads at most 64 KB of output. It reads the setting on every run, so you can edit `fleet.json` without a restart. Without the setting, Investigate answers `no investigator configured`.

```json
{
  "investigator": { "command": ["program", "arg"] }
}
```

### Headless investigations

When `fleet.json` has an `investigation` section, tapping Investigate in the Incidents tab, on a Telegram button, or through the API starts a background investigation of that incident. The hub answers at once with `Investigation started. The finding will be posted here when it is ready.` When the investigation finishes, the hub stores the finding (cause, evidence, proposed fix) on the incident, shows it in the incident's detail in the Incidents tab, and posts it through every notifier as a notice titled `finding: <host> <component>`. A failed run posts `investigation failed: ...` instead.

The model never runs anything. The hub is the only process that executes commands. It runs the read-only diagnostics you declare in `fleet.json` and, at most, the one healer already configured for that incident. That healer comes from the same `healers` allowlist the automatic heal uses, and its cooldown and daily limit still apply. Anything else the analyst suggests is saved as a proposed action and never run.

The `analyst` command is the only piece that talks to a model. It reads a JSON request on stdin and prints one JSON line. The request is `{ incident: {id, host, component, failureClass, severity, state, firstSeen, lastSeen, count}, packet, diagnostics: [{id, description, args, exitCode, output, error}], available: [{id, description, params}], round, roundsLeft }`. A final reply is `{ "final": true, "cause", "evidence", "proposedFix", "needsHuman", "heal", "proposedActions", "costUsd" }`. A reply that asks for more diagnostics is `{ "final": false, "run": [{ "id", "args": {name: value} }], "costUsd" }`. The hub reads the last non-empty line of at most 64 KB of output. It clips `cause` to 300 characters, `evidence` to 1500, and `proposedFix` to 600, and it keeps at most 5 proposed actions of 200 characters each. All text is redacted before it is stored.

`tools/fleet/investigation-analyst.mjs` is a ready analyst. Run it as `node tools/fleet/investigation-analyst.mjs -- <model command and args>`. It builds the prompt, runs your model command with the prompt on stdin, and turns the answer into the reply above. Your model command prints the answer and can end with an optional line such as `cost-usd: 0.003` to report the cost of the call. If the model command fails, the finding is saved unfinished and marked as needing a human.

Each entry in `diagnostics` has these fields:

- `id`: lowercase letters, digits, and hyphens, at most 64 characters.
- `machine`: an id from machines.json, with the same rule as remote checks.
- `host` (optional): the name incidents are matched against, case-insensitive. It defaults to `machine`.
- `argv`: 1 to 20 strings.
- `params` (optional): a map from param name to regular expression. A value must match the whole expression.
- `components` (optional) and `failureClasses` (optional): limit which incidents the diagnostic applies to.
- `timeoutSeconds` (optional): 1 to 120, default 20.
- `description` (optional).

An `argv` part that is exactly `{name}` is replaced by the validated value of param `name`. Every declared param must appear in `argv`, and every placeholder must be declared. Keep diagnostics read-only, because the hub runs the `argv` exactly as written.

This section uses the bundled analyst and declares one diagnostic without params and one with a `name` param:

```
"investigation": {
  "analyst": { "command": ["node", "tools/fleet/investigation-analyst.mjs", "--", "your-model-command"] },
  "maxPerDay": 10,
  "maxCostUsdPerDay": 1,
  "diagnostics": [
    { "id": "container-list", "machine": "server", "argv": ["docker", "ps", "-a"], "components": ["containers"], "description": "List all containers with their status" },
    { "id": "container-log", "machine": "server", "argv": ["docker", "logs", "--tail", "80", "{name}"], "params": { "name": "^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$" } }
  ]
}
```

The hub first runs every matching diagnostic that has no params, up to 6, and sends the results with the incident. In each round the analyst can ask for up to 4 parameterized diagnostics. The hub does not run a request for an unknown diagnostic, a request with a missing or extra param, or a value that does not match its pattern, and it tells the analyst why. The loop makes at most `maxRounds` analyst calls (default 3, range 1 to 4). If the last call still asks for more, the finding is saved as incomplete.

`maxPerDay` (1 to 100, default 10) caps the investigations started in 24 hours. `maxCostUsdPerDay` (optional, up to 1000) caps the summed `costUsd` the analyst reports over 24 hours. At most 2 investigations run at once, and each analyst call has `timeoutSeconds` (10 to 900, default 240). Each incident is investigated once per time it opens. Tapping Investigate again reports that the investigation is already running or done. You can tap again after a failed investigation.

To switch investigations off, set `enabled` to false in the section or create a file named `investigation.off` next to `fleet.json`. The hub checks for the file on every tap, so you do not need to restart it. While investigations are off, Investigate falls back to the `investigator` command if one is configured. Without one, it answers `investigations are switched off`.

When the analyst sets `heal` to true, the incident is still open, and a healer matches the incident's host, component, and failure class, the hub runs that healer. The finding records the outcome as `ran <healer id>`, `failed <error>`, `skipped: cooldown or daily limit`, `skipped: incident is not open`, or `no healer configured`.

The `investigator` command still works alongside a headless investigation. It runs after the finding is stored and receives two extra keys. `finding` holds status, cause, evidence, proposedFix, needsHuman, heal, proposedActions, costUsd, rounds, and error, and `actor` names who tapped Investigate. With these keys the command can file a note and escalate only when `needsHuman` is true.

In the Incidents tab, the opened incident row shows Investigating while the investigation runs and refreshes every 5 seconds. When the investigation finishes, the row shows the cause, evidence, proposed fix, proposed actions, healer outcome, whether a human is needed, the number of analyst calls, and the cost. `GET /api/fleet/incidents/<id>` also returns `investigation`, which is null or the finding.

### Triage and healers

Two optional settings in `.scout-data/fleet.json` act on fleet packets. `triage` runs your command on each incoming packet to drop noise or correct its failure class and severity. `healers` lists repair commands the hub may run on its own for an exact host, component, and failure class.

```json
{
  "triage": { "command": ["node", "C:/scout-tools/triage.js"] },
  "healers": [
    {
      "id": "restart-backup-agent",
      "command": ["pwsh", "-File", "C:/scout-tools/restart-backup-agent.ps1"],
      "host": "nas-01",
      "component": "backup-agent",
      "failureClass": "dead",
      "cooldownMinutes": 60,
      "maxPerDay": 3,
      "timeoutSeconds": 120
    }
  ]
}
```

The hub runs the triage command for each incoming fleet packet before the packet becomes an incident, with `{"packet": <the evidence packet>}` on stdin. The last line the command prints to stdout must be JSON of this shape: `{"noise": true|false, "failureClass": optional, "severity": optional, "ownerChat": optional text up to 200 characters, "healSafe": optional boolean, "cause": optional text up to 300 characters}`. Only `noise` is required.

With `noise: true` the packet is dropped: no incident opens, and the hub writes one `triage-noise` event with the host, component, and cause. A valid `failureClass` or `severity` replaces the packet's own. A `cause` is saved as a `triage` event on the incident, once per distinct text.

Triage fails open. A non-zero exit, a timeout after 30 seconds, a spawn error, or output that is not a valid verdict leaves the packet treated as not noise, and it goes through unchanged.

Every source sends all its open packets every two minutes, so the hub caches verdicts in memory to keep a slow or paid command from running on every tick. Successful verdicts are kept for 6 hours and failures for 5 minutes. The cache key is the packet's fingerprint plus the first 200 characters of its summary with digit runs replaced by `#`, so a changing count does not start a new run. The cache holds at most 500 entries, overlapping calls for the same key share one run, and the cache is lost when the hub restarts. The hub re-reads the setting when the file changes.

Each `healers` row takes these fields:

- `id`: 1 to 80 characters, unique across rows.
- `command`: a list of strings.
- `host`: exact host text, up to 200 characters.
- `component`: exact component text, up to 180 characters.
- `failureClass`: one of the known failure classes.
- `cooldownMinutes`: optional, 1 to 1440, default 60.
- `maxPerDay`: optional, 1 to 24, default 3.
- `timeoutSeconds`: optional, 1 to 300, default 120.
- `holdMinutes`: optional, 0 to 120, default 10. It sets how many minutes the hub holds a new incident notice while this healer runs first.

Host and component match exactly. Wildcards, regular expressions, or control characters in either field make the file malformed, and so does an unknown key or a missing required key.

A healer runs only after the hub announces an open incident whose host, component, and failureClass all equal the row's values, either as a notify-now or as an escalation. Digests, suppressed incidents, and recovered incidents never start a healer. The hub runs the command with `{"incident": {id, host, component, failureClass, severity, state, firstSeen, lastSeen, count}, "packet": <the packet>}` on stdin. No packet text is passed to the command as arguments.

With a matching healer, the hub runs it when an incident opens, then holds the notice for `holdMinutes` minutes. If the incident is still open then, the notice goes out naming the healer in its first line. If it resolves first, no incident, recovery, or "healed attempt" notice goes out, and the events table shows `notice-held` then `notice-dropped`. If the healer can't run (cooldown, daily limit, another heal running) or fails, the notice goes out at once, plus the usual "heal failed" notice on failure. `holdMinutes` 0 keeps the old order: notice, heal, "healed attempt" notice. Critical incidents never wait either: they get the old order, whatever `holdMinutes` says. Escalations never wait, and held notices live in memory, so a restart mid-hold loses that notice, but the next escalation still sends one.

The command's last stdout line may be `{"ok": true|false, "error": optional text}`. An exit code of 0 with no JSON counts as success. A non-zero exit, a timeout, or `ok: false` counts as a failure.

Rate limits apply per host, component, and class. No new attempt starts within `cooldownMinutes` of the last one, and at most `maxPerDay` attempts run in 24 hours. Hitting the daily limit writes one `heal-skipped` event per incident per day. Only one attempt per incident runs at a time.

Every attempt is written to the fleet events table as `heal-start`, then `heal` or `heal-failed`, and the hub sends a follow-up notice. A successful command sends "healed attempt: <host> <component>" with severity info and no buttons. A failed one sends "heal failed: <host> <component>" with severity warning and the usual buttons. The success notice does not claim the problem is fixed. The next check decides, and the incident resolves with its recovery notice when the condition clears.

Healers are the one case where Scout changes a machine on its own. With no `healers` rows, Scout never runs a control action by itself, and updates never run automatically in any configuration.

### Catalog source

The `sources.catalog` block in `.scout-data/fleet.json` makes the hub open fleet incidents for failed services, scheduled tasks, launchd jobs, and systemd units, using the rows it already scans from each machine. It reads those rows every two minutes and needs no setup on the machines themselves. The block is off until `sources.catalog.enabled` is `true`. By default it skips rows from any machine whose last scan is more than 30 minutes old (`staleScanMinutes`) and any disabled row. It also skips Windows scheduled tasks outside the root task folder, the vendor updaters from Brave, Google, Adobe, CCleaner, Driver Easy, OneDrive, and MicrosoftEdge, and launchd jobs with Apple, application, gui, or user labels. Systemd units and Windows services report nothing until an include pattern names them.

```json
{
  "sources": {
    "catalog": {
      "enabled": true,
      "staleScanMinutes": 30,
      "tasks": { "include": ["^[^\\\\]+$"], "exclude": ["^(Brave|Google|Adobe|CCleaner|Driver Easy|OneDrive|MicrosoftEdge)"] },
      "launchd": { "include": [".*"], "exclude": ["^com\\.apple\\.", "^application\\.", "^gui/", "^user/"] },
      "systemd": { "include": ["^backup\\.service$"], "exclude": [] },
      "windowsServices": { "include": ["^ScoutAgent$"] }
    }
  }
}
```

Each include and exclude entry is a regular expression string, matched without regard to case. A list you supply replaces its default instead of adding to it, so copy any default entries you want to keep. An invalid expression makes the whole fleet file malformed. A Windows scheduled task with a non-zero last result opens a ran-failed warning, except for results that do not mean failure: 267009 (running), 267010, 267011 (not run yet), 267014 (stopped by the user), and 2147946720 while the task is still running, which Task Scheduler reports when it refused a new instance because one was already running. A launchd keep-alive job that is stopped opens a critical dead incident. A launchd job that is not keep-alive, is not running, and exited with a code other than 0, -9, or -15 opens a ran-failed warning. An enabled systemd unit that is stopped or failed opens a critical dead incident, and so does a stopped Windows service set to start automatically. When a reported problem no longer appears in the catalog, the hub sends a recovered packet that resolves its incident.

To get an incident for a Windows scheduled task that is set up but never fires, such as a cleanup whose trigger never ran, add a `neverRan` list to the `sources.catalog` block: `"neverRan": { "tasks": ["^Workspace Audit$", "^WAU\\Winget-AutoUpdate$"] }`. Each entry is a regular expression that Scout matches, ignoring case, against the task name without its leading backslash. This is the same name `tasks.include` matches, so a task in a subfolder also needs a `tasks.include` pattern, because the default pattern covers only the root task folder. When a listed task is enabled and reports result 267011, Task Scheduler's code for "task has not run yet", Scout opens a warning incident of class never-ran, "task has never run". The incident resolves on its own after the task runs and reports a different result. The optional `graceDays` key under `neverRan` holds that incident until Scout has known about the task for at least that many days, counted from when Scout first saw it. If `neverRan` is present and `graceDays` is left out, Scout waits 8 days, enough for a weekly task plus a day. Valid values are whole numbers from 0 to 365, where 0 turns the grace off and any other value makes the fleet file malformed. If you leave the list out, Scout ignores result 267011. The list holds at most 50 entries of at most 200 characters each. An invalid expression, a value that is not a list, or an unknown key makes the fleet file malformed, the same as any other bad catalog setting.

## Resource meters

The Resources view sits beside Services in the page's top navigation and shows how busy each machine is. Each machine gets a card titled with its name, showing its operating system, how old the reading is ("Updated 8 s ago"), and a one-line summary such as "Processor 12%, Memory 38%, Video memory 44%".

Each card lists its meters as rows: Processor, Memory, one row per disk, Video memory and Graphics for each graphics card (NVIDIA cards only), and Network, which shows the download and upload rate. A row has a name, a detail line such as "24.0 GB of 64.0 GB", a bar, a large number, and a line chart of the last half hour. Disk and video memory rows have no chart.

### Local source

The local source runs inside the hub, with no token or scripts to install, and checks the hub's own machine every two minutes for failures the service catalog cannot see. To turn it on, add a `local` block under `sources` in `.scout-data/fleet.json` with `enabled` set to `true` and any of the optional settings below, keeping in mind that an unknown key or bad value makes the fleet file malformed, as with the catalog settings.

```json
{
  "sources": {
    "local": {
      "enabled": true,
      "disk": { "paths": ["C:/", "D:/"] },
      "windowsEvents": [
        { "component": "task-scheduler", "log": "Microsoft-Windows-TaskScheduler/Operational", "ids": [101] }
      ],
      "wsl": { "enabled": true },
      "logs": [
        { "component": "backup", "path": "D:/backup/backup.log", "pattern": "error|failed", "staleAfterMinutes": 1440 }
      ]
    }
  }
}
```

- `host` is the name shown on the incidents, 1 to 64 characters, and defaults to the computer's hostname.
- `disk` watches free space on up to 20 `paths`, by default the system drive root, and reports each one as the component `disk:<path>`. Free space under `warnFreePercent` (default 10) opens a warning incident of class `resources`, and free space under `criticalFreePercent` (default 5) makes it critical. Both take 1 to 90, and the warn value must be higher than the critical one.
- `windowsEvents` takes up to 20 entries, each with a `component` and a `log`, the name of a Windows Event Log channel such as `Microsoft-Windows-TaskScheduler/Operational`. A channel name must start with a letter or digit and use only letters, digits, spaces, dots, dashes, underscores, and slashes. You can narrow the match with `ids` and `levels` (up to 50 positive integers each) and `providers`, and `maxAgeMinutes` (default 30, up to 10080) sets how far back to look. Scout asks `wevtutil.exe` for the newest 20 matching events and opens one incident per entry, with the newest event id and the count in the summary and up to five short event lines as evidence. `failureClass` sets the incident class and defaults to `ran-failed`. If `wevtutil.exe` fails, the entry opens a `watcher-failure` incident instead.
- `tasks` watches Windows scheduled tasks directly. It reads each task's last result and last run time with PowerShell on the same two-minute cycle and needs no administrator rights, while `windowsEvents` sees failed tasks only after an administrator switches on the Task Scheduler Operational log. The block is off unless `enabled` is `true`, and every other setting is optional. A task that last ran within the past 7 days and exited with a failure opens an incident named `task:<path>` of class `ran-failed`, or the class set in `failureClass`, with a summary such as "task exited 0x80070002". The evidence holds the path, state, last run, next run, and the result in hex, and the incident resolves on its own when the task next succeeds. Disabled tasks are skipped. These results do not count as failures: 0, 267008 (ready), 267009 (running), 267010 (disabled), 267011 (has not yet run), 267012 (no more runs), 267014 (terminated by the user), 267015 (queued), and 0x800710E0 (an instance is already running, which minute-by-minute watchdog tasks report as normal). `ignore` takes up to 50 case-insensitive regular expressions of up to 200 characters, matched against the full task path such as `\Microsoft\Windows\Shell\Foo`, and skips the tasks that match. Use `"^\\\\Microsoft\\\\"` in `fleet.json` to skip Windows' own tasks. `expected` takes up to 50 entries of `name` (a task name or full path) and `maxAgeHours` (1 to 8760). An expected task that is missing, or that has not run within its `maxAgeHours`, opens a `never-ran` incident. If the PowerShell read fails or its output cannot be parsed, a `watcher-failure` incident named `tasks` opens. The catalog source's `neverRan` setting is a separate way to watch for tasks that never fire.
- `wsl`, set to `{ "enabled": true }`, runs `wsl.exe --status` and opens a `dead` incident named `wsl` on a failing exit or a timeout. Machines without `wsl.exe` skip the check silently.
- `logs` takes up to 30 entries, each with a `component`, a `path`, and a `pattern`, which is a case-insensitive regular expression of up to 200 characters. Scout reads the last `tailKilobytes` of the file (default 64, up to 512) and keeps lines that match `pattern`, do not match the optional `ignore` expression, and are newer than `maxAgeMinutes` (default 30). Lines that do not start with a timestamp count as current. Matches open one incident per entry with the count and the newest five matching lines, classed by `failureClass` (default `ran-failed`). If you set `staleAfterMinutes` (1 to 10080, or `null` to turn the check off) and the file goes unwritten for that long, Scout opens a critical `wedged` incident. A missing or unreadable file opens a `watcher-failure` incident.

### Remote source

The remote source runs inside the hub and checks the other machines in `machines.json` by running read-only commands over each machine's existing ssh transport. Those machines need no token or script, and nothing is installed on them. To turn it on, add a `remote` block under `sources` in `.scout-data/fleet.json`, set `enabled` to `true`, and add a `checks` list. An unknown key or a bad value makes the fleet file malformed, the same as with the catalog and local settings. The source runs every two minutes along with the catalog and local sources, and at most four checks run at once. Each incident it opens is a fleet incident whose host is the machine id.

```json
{
  "sources": {
    "remote": {
      "enabled": true,
      "checks": [
        { "machine": "studio-mac", "component": "containers", "argv": ["sh", "-c", "docker ps -a --format '{{.Names}} {{.Status}}' 2>&1"], "pattern": "Exited \\((?!0\\))|unhealthy|Restarting", "failureClass": "dead" },
        { "machine": "studio-mac", "component": "colima", "argv": ["sh", "-c", "colima status 2>&1"], "mustMatch": "is running", "failureClass": "dead", "severity": "critical" }
      ]
    }
  }
}
```

The first check lists every container and opens a `dead` incident when one has exited with a non-zero code, is unhealthy, or keeps restarting. The second opens a critical incident when `colima status` no longer says Colima is running.

Each check takes these settings, and the list holds up to 60 checks:

- `machine`: a machine id from `machines.json`, up to 64 lowercase letters, digits, dashes, or underscores.
- `component`: the name shown on the incident, up to 180 characters. Each machine and component pair can appear only once.
- `argv`: the command and its arguments, 1 to 20 strings of up to 500 characters each. For a shell pipeline, use `["sh", "-c", "..."]`.
- `timeoutSeconds`: 1 to 120, default 20.
- `failureClass`: the class of incident the check opens, default `ran-failed`.
- `severity`: optional. It replaces the class's default severity.
- `pattern` and `ignore`: case-insensitive regular expressions of up to 200 characters. A stdout line counts as a problem when it matches `pattern` and does not match `ignore`.
- `mustMatch`: a case-insensitive regular expression of up to 200 characters that at least one stdout line has to match.
- `unreachable`: `report` (the default) or `ignore`.

The hub first looks at whether ssh reached the machine. A timeout or exit code 255 counts as unreachable, because ssh uses 255 for its own connection errors. With `unreachable` set to `report`, the machine gets a single `watcher-failure` incident named `remote:<machine>` and its other checks add nothing. With `ignore`, nothing is reported. A check that names a machine missing from the machine list, or a paused machine, opens the same `remote:<machine>` incident with the summary "machine is not in the machine list".

When the command did run, a non-zero exit opens an incident of the check's class titled "command failed (exit N)", with the exit code, the tail of stderr, and the last five stdout lines. On exit 0, problem lines matching `pattern` open an incident with their count and the newest five of them. If `mustMatch` is set and no stdout line matches it, an incident says the expected output is missing. Any other exit 0 is healthy.

Every open incident is sent again on each tick, so its last-seen time and count keep advancing while the problem lasts, as with the local source. When the condition clears, the incident resolves with a recovery notice. A check that could not run does not resolve anything. If ssh could not reach the machine, an incident already open for that check stays open until the check runs again and passes.

The hub reads at most 64 KB per stream from each command. Summaries stay under 300 characters and excerpts under 1500, and secrets are redacted before anything is stored.

### Checking the fleet file

`check-config` checks the fleet file: `node packages/cli/src/main.ts fleet check-config [path]`, with `path` defaulting to `.scout-data/fleet.json`. It prints `fleet config ok: N remote checks, M local probes enabled` and exits 0, or prints `fleet config invalid: <detail>` to stderr and exits 1. The detail names the entry and the reason without echoing values. Run it before saving edits, because one invalid entry makes the hub ignore the whole file and stops every fleet source. While the file is invalid, the hub logs `fleet file ignored: <detail>` and holds a critical `fleet config` incident for Eru with the summary `fleet.json is invalid and ignored: <detail>`, shown in the Incidents tab and Telegram. The incident resolves with a recovery notice once the file loads cleanly. Each part of a remote check's `argv` must be a single line with no newline or other control character, so join a multi-line script into one line with semicolons.

### Reading a meter

Each bar has a tick at 85 percent. At 70 percent and above, the bar and the number turn amber and the row says "High". At 85 percent and above they turn red, the bar is striped, and the row says "Very high". The number and the word are always shown, so color is never the only signal.

Select the Processor or Memory row to list the five processes using the most of that meter on that machine, by process name. When a process belongs to a running service or an open listener in the catalog, the list shows the service's display name or the listener's script and port instead, with the word "service" or "listener" beside it. Select the row again to close the list. Memory use is the private working set on Windows and resident memory on macOS and Linux.

On a phone-width screen each row shows its name and number with the bar below, and the chart is hidden. Rows are buttons you can reach with the keyboard, and focus stays where it is when the readings refresh.

### How often readings arrive

The hub reads every machine over the connection Scout already uses for it: locally on the hub machine and over ssh for the others. It reads every 60 seconds, and every 10 seconds while the Resources page has asked for data in the last 30 seconds. An open page asks every 10 seconds and stops asking while its browser tab is hidden. A reading older than 150 seconds is marked "Stale".

Network rates come from the byte counters in two readings in a row, so after a reboot or a counter reset the rate is blank for one reading.

`--no-meters` on the hub command line turns metering off. Metering is also off when live reads are off.

### What each system reports

Every machine reports processor, memory, disks, and network. Video memory and Graphics rows come from `nvidia-smi` on Windows and Linux machines that have it. On macOS the volume that holds your data shows as `/`, and system and recovery volumes are left out. On Linux, loop, snap, boot/efi, and container mounts are left out, and loopback, container, bridge, and virtual interfaces do not count toward network.

### If a machine shows Stale

A machine that cannot be read keeps its last reading, the page marks that reading "Stale" once it is older than 150 seconds, and the other machines keep updating. Each failed read adds a line like this to the hub log:

```
meters bilbo       failed  (The meter read failed (exit 255).)
```

Each read has a 45 second limit. The usual causes are that ssh cannot reach the machine, the machine is asleep, or the read ran past that limit. Windows OpenSSH sometimes exits with a crash status such as 3221226356 (0xC0000374) after printing a full reading, and that reading still counts. Only empty or cut-off output counts as a failed read.

### Meter alerts

The hub sends a notice when a disk is nearly full, memory is under pressure, or video memory is nearly used up. Each of the three rules has an on/off switch, a percentage, and a number of minutes, and a notice goes out once a meter has stayed at or over that percentage for that many minutes. The defaults are:

- Disk: 90 percent for 5 minutes, for every disk on every machine, with each disk as its own alert.
- Memory: 92 percent for 10 minutes, for each machine.
- Video memory: 95 percent for 10 minutes, for each graphics card with a video memory reading.

Each episode sends one notice, with no repeats while the meter stays high, and a reading under the threshold before the minutes pass starts the count again. The alert clears when the meter falls to 5 points under the threshold or lower, and one "back to normal" notice follows. A dip that stays inside that 5-point margin neither clears the alert nor restarts the count. Turning a rule off while one of its alerts is up sends one closing notice. Notices go to the same channels as outage notices (see [Notices](#notices)): a desktop notification on the hub machine, and a Discord post when the webhook is set up. A raised alert is a high-severity notice, and a clearing notice is info.

To change the rules, open the Alerts section under the machine cards on the Resources page. It is closed by default, and its title shows how many alerts are up, as in "Alerts (2 up)". Each rule has a row with a checkbox, an "At or over" percent from 50 to 100, and a "For" time in whole minutes from 0 to 1440, where 0 alerts on the first reading. Below the rows are the alerts that are up ("No meter is over its threshold." when there are none), the Save alerts button, and a line saying where notices go. The same settings live in `.scout-data/meter-alerts.json` on the hub machine, which you can edit by hand. It holds `disk`, `memory`, and `vram`, each with `enabled`, `pct`, and `minutes`. Without the file the defaults apply, and when the file is malformed the defaults apply and the Alerts section shows a warning.

A machine whose reading is older than 150 seconds is skipped, so a machine that cannot be read raises and clears nothing. The hub keeps alert state in memory, so after a restart the count starts over, and a meter still over its threshold alerts again after its minutes. Turning metering off with `--no-meters`, or turning live reads off, turns the alerts off too.

### Backup alert

When Galadriel runs on the hub machine, Scout reads the health file it rewrites every minute and raises a "Backup unhealthy" alert on the Alerts tab in two cases. While the file reports a critical level, the alert reads "Backup is critical on <machine>" and repeats Galadriel's reasons, along with how long ago the last complete pass finished. When the file has gone 3 minutes without a rewrite, or cannot be read and has not changed in 3 minutes, the alert reads "Backup service is not running on <machine>". Galadriel's own settings decide what counts as critical. A warn level raises nothing, and a machine without the health file, which means Galadriel is not installed, never sees the alert.

The alert clears when the file reports ok or warn again, and a file caught partway through a rewrite neither raises nor clears it. The hub checks the file every minute while live reads are on (`--live` or `--production`). It sends one high-severity notice to the usual channels (see [Notices](#notices)) when the alert is raised and one "Backup is healthy again" notice when it clears, and a hub that starts while the backup is already critical sends the notice once.

The optional file `.scout-data/backup-health.json` on the hub machine holds `enabled` (true by default), `path` (`C:/ProgramData/Galadriel/health.json` by default), and `staleMinutes`, the number of minutes without a rewrite before the service counts as stopped (1 to 1440, 3 by default). A malformed file falls back to the defaults.

## Provenance flags

The page shows small flags beside installs, services, and listeners. Hover over a flag to see the evidence behind it, or open the detail panel, where the Provenance list shows the same evidence. There are four kinds:

- Odd location: installed in or running from a temp folder, a Downloads or Desktop folder, the shared Public folder, or the Recycle Bin. macOS package receipts are skipped because they record a build prefix instead of where the files live.
- No publisher: a Windows uninstall entry that names no publisher. System components are left out.
- Not signed: a Store-format app package (appx) with no signature at all. Packages signed by their developer are not flagged.
- Mine: the item lives under one of your projects or has a homepage under your GitHub account, or it is a listener or service on a port used by an approved or proposed launch recipe from one of your projects.

A flag is information only. It never starts, stops, disables, or removes anything.

The Mine flag needs a profile. Create `.scout-data/mine.json` with your GitHub account and organization names and the email addresses you commit with:

```json
{
  "owners": ["your-github-account", "your-org"],
  "emails": ["you@example.com"]
}
```

A project counts as yours when the owner of its git remote matches one of the owners, ignoring case, or when its last commit's author email matches one of the emails. Without the file nothing is marked Mine, and the other three flags still work. If the file is malformed, Scout reports the problem and ignores it.

The hub reads each project's git remote and last commit at startup and every 6 hours, in the project folders on the hub machine that launch recipes come from. It keeps only the host, owner, and repository name of the remote, and strips any credentials in the remote URL before anything is stored.

The CLI shows the same information:

```
node packages/cli/src/main.ts provenance
node packages/cli/src/main.ts provenance scan
node packages/cli/src/main.ts provenance flags --machine mac-mini --kind odd-location
```

`provenance` lists your projects with their remote, last author, and whether each one counts as yours, and explains how to add a profile when there is none. `provenance scan` reads the git facts again right away and prints counts. `provenance flags` prints a table of flagged installs with their evidence and a count. `--machine` takes a machine id, and `--kind` takes `odd-location`, `no-publisher`, `unsigned`, or `mine`.

## The tray panel

The tray panel is a small desktop app in `packages/tray` that puts a Scout icon in the Windows system tray or the macOS menu bar. It reaches the hub through its public hostname, so it needs the hub in production mode (see [Local mode and production mode](#local-mode-and-production-mode)) and a Cloudflare Access service token on each device that runs it.

The icon is a small gold-and-amber watchtower with a status dot. The dot is green when everything meant to stay up is up, amber when something changed, and red when something is down. A grey cross takes its place when the hub cannot be reached or the panel is not connected yet. The icon follows the light or dark taskbar.

### What the panel shows

Click the icon to open a 420 by 600 panel. It has a tab for each machine, each with a count badge that turns red or amber when something needs attention, and a Stacks tab. Each row has a state dot, a name, a port, a response-time sparkline when Scout has samples, and a shield when the row is protected. Header pills count what is down and what changed, and the search box and the All, Down, and Mine chips narrow the list.

By default the panel lists the services and listeners that are meant to stay up, by the same rule as the outage watch (Windows services that start automatically, launchd jobs with KeepAlive set, their ports, and container and routed ports), plus stacks and approved launch recipes. A stopped service shows as down only if Scout has seen it running, and as stopped otherwise.

Hover over a row to see Start when it is stopped, or Restart and Stop when it is running. Right-click a launchd job or scheduled task to disable or enable it. Start and Enable run at once, and Stop, Restart, and Disable ask on the row first. Each action goes through the same plan, one-time confirmation, and audit log as the page, so protected rows (ssh, remote access, the tunnel, Scout itself, and DNS and network software) never offer Stop, Restart, or Disable, and the panel shows why. A disabled row does not start; enable it first. When an action needs admin rights, the panel asks you to approve the UAC prompt on the Windows machine, or shows a sudo command to run on the Mac.

Right-click a row for Hide this row, Hide all of its kind, Hide everything from its vendor, Pin to top, and Open in Scout. The footer has Open Scout, a count of rows hidden by rules, and a theme toggle that cycles through system, dark, and light. Right-click the tray icon for Open Scout, Connection settings, Start at login, and Quit. Only one copy of the panel runs at a time.

The panel checks the hub every 30 seconds while it is closed and every 5 seconds while it is open.

The panel first opens on the tab for the computer it runs on, found by matching this computer's short host name against each machine's id or name, and keeps whichever tab you pick after that. When no machine matches, it opens on the tab that most needs a look.

On a Mac, the Keychain asks for permission once after each update to the tray app, since every build has its own signature. Choose Always Allow and it stays quiet until the next update. The panel opens the connection screen by itself when no credentials are saved or when Cloudflare Access refuses the token, and the refusal message appears at the top of that screen. If the saved secret cannot be read, for example while the keychain is locked, the panel tries again every two minutes and writes each result to `panel.log` in the config folder.

Under the machine tabs, a strip shows how busy the selected machine is in up to four small rows: Processor, Memory, Disk, and Video memory. Disk is the busiest disk, labeled with its mount (for example "Disk C:"), and Video memory is the highest of the machine's graphics cards. Each row has a name, a bar, and a percentage, colored as on the Resources page (see [Reading a meter](#reading-a-meter)): amber with the word "High" at 70 percent and above, and red with "Very high" at 85 percent and above. A reading older than 150 seconds is dimmed, and the strip is labeled as out of date for screen readers. The strip is hidden for a machine the hub has not read yet.

When the pointer rests on the tray icon, the tooltip adds one line for each machine that has a reading, for example "Eru 12% CPU 38% RAM 20% VRAM". The VRAM figure appears only for a machine with a graphics card that reports video memory. A Windows tooltip holds at most 127 characters, so a line that would not fit is left out whole. These lines appear only while the hub is reachable.

### Start at login and Quit

The installed panel starts when you sign in and starts again if it crashes. On Windows it registers a per-user scheduled task named "Scout Tray" that runs at logon without admin rights, never starts a second copy, and restarts the panel every minute after a failed exit, up to 999 times. On macOS it writes the LaunchAgent `~/Library/LaunchAgents/dev.neostryder.scout-tray.plist`, which runs at login and restarts the panel after any exit that is not clean, waiting at least 10 seconds between starts. macOS loads the agent at the next login. The panel registers itself each time the installed app starts, and a development build (a cargo debug build or `pnpm --filter @scout/tray dev`) never registers anything.

"Start at login" on the tray icon's right-click menu carries a check mark and is on by default. Uncheck it to remove the scheduled task or LaunchAgent, and the panel saves `autostartDisabled: true` in `config.json` in its config folder. Check it again to register the entry again.

Quit on the same menu opens the panel and asks "Quit Scout?", with the note "The tray stays closed until the next time you sign in." Keep it running has the focus, and Escape does the same thing. Quit Scout exits cleanly, and neither the scheduled task nor the LaunchAgent restarts after a clean exit, so the panel stays closed until your next login or until you start it yourself.

### Hide rules and pins

The rules live on the hub machine in `.scout-data/tray.json`. A rule hides rows by kind (`windows-service`, `launchd`, `scheduled-task`, `listener`, `container`, `recipe`, or `stack`), by class (`essential`, `optional`, or `third-party`), by machine, by vendor (`apple`, `microsoft`, or `other`), or by name with an optional machine. Pins keep chosen rows at the top of their tab. Edit the rules from the panel's right-click menu or on the portal's Settings page, which also imports and exports them as JSON.

Hide rules change only what the panel shows. The outage watch checks and alerts on the same items whether they are hidden or not.

### Create a service token

The hub answers its public hostname only to requests that carry an Access token, so each device that runs the panel needs a service token. One token can serve several devices, and a separate token for each device lets you revoke one without touching the others.

1. In Cloudflare Zero Trust, open Access, Service Auth, Service Tokens, and create a token. Copy the Client ID and the Client Secret. Cloudflare shows the secret only once.
2. Open the self-hosted Access application for Scout and add a policy with the action Service Auth that includes the new token.
3. On the hub machine, add the token's Client ID to the `allowedServiceTokens` list in `access.json`, then restart the hub.

```json
{
  "host": "scout.example.com",
  "teamDomain": "your-team.cloudflareaccess.com",
  "aud": "the-application-audience-tag-from-cloudflare-access",
  "allowedEmails": ["you@example.com"],
  "allowedServiceTokens": ["your-client-id.access"]
}
```

A service token reaches only `/api/tray` and the paths under it, `GET /api/services/actions`, `POST /api/services/actions/plan`, and `POST /api/services/actions/run`. Any other request answers 403, and the hub refuses a token whose Client ID is not in `allowedServiceTokens`.

### Connect the panel

Open the connection screen from the settings button in the panel, or from Connection settings on the tray icon's right-click menu. Enter the hub address (`https://` and the hostname, with no path), the Client ID, and the Client Secret, then save. The panel keeps the secret in the system keychain (Windows Credential Manager or the macOS Keychain) and never writes it to a file.

### Build and run

Install Rust and pnpm, plus the Xcode command line tools on macOS. Build each platform on its own machine. There is no Linux build yet.

```
pnpm install
pnpm --filter @scout/tray build
pnpm --filter @scout/tray exec tauri build --no-bundle
pnpm --filter @scout/tray dev
```

`build` makes an installer, `exec tauri build --no-bundle` makes only the executable (`src-tauri/target/release/scout-tray.exe` on Windows), and `dev` runs the panel from source. The macOS app is not notarized, so the first time you open it, right-click it and choose Open.

If you build the tray yourself on a Mac, run `packages/tray/tools/make-mac-signing-identity.sh` once. It creates a code-signing identity named "Scout Local Signing" in a keychain of its own, with an empty password. Build from the repository root with the two commands below, which open that keychain and sign with the identity. Every build signed this way has the same designated requirement, so Always Allow for the saved hub secret still holds after a rebuild. A build without the identity is signed ad hoc, and the Keychain asks again after each one.

```
security unlock-keychain -p "" ~/Library/Keychains/scout-signing.keychain-db
APPLE_SIGNING_IDENTITY="Scout Local Signing" pnpm --filter @scout/tray exec tauri build
```

To work on the panel's UI in a plain browser, serve `packages/tray` and open `ui/index.html`. It runs against the mock hub in `packages/tray/dev`.

### Troubleshooting the panel

- The icon shows a grey cross: the panel is not connected yet, cannot reach the hub, or had its token refused by Cloudflare Access. The banner in the panel says which.
- The panel says "Cloudflare Access turned down the service token": check the Client ID and secret on the connection screen, the Service Auth policy on the Access application, and `allowedServiceTokens` in `access.json` on the hub machine.

## Competitor watch

The Competitors view sits in the top navigation. On a phone it is in the More sheet, with the same count. The count is how many competitors have a new version. Each row shows the organization, any flags, the last analyzed version and date, the latest version, and the research state in ordinary words. A prerelease that is newer than the stable version shows in quieter text. Search matches the name and the organization. New only starts on when any row is new, and you can turn it off.

Update is there when that competitor has a local mirror or a watch source, and no research run is still going. It asks you to confirm, then pulls the mirror and queues a research request immediately, ignoring the usual wait. Nothing is installed, and the research waits until a person picks it up. A row with neither shows Update disabled, with the reason beside the button. A row with no repository offers Watch a page to set a watch source, and Update rules, beside Check now, edits the research rules. Each row says when the mirror was last synced, or the sync error in plain words. A change the gate is holding says how many commits are waiting. The research state says Auto-queued or Manual. Check now starts a check of the remotes. The time of the last check is under the title.

When competitor watch is not set up, the page says to run the seed command:

```
node packages/cli/src/competitors.ts seed --dossiers <dir> --mirrors <dir>
```

The command writes `.scout-data/competitors.json`, which git ignores. Add `--out <path>` to write somewhere else. Flags on an entry are words such as forge, vault, tome, scroll, quill, atlas, herald, rules, secret, orchestrator, and worlds.

An agent reads the list with `scout_competitors` (at most 200 rows, and an optional status of new, current, or unknown) and the research queue with `scout_competitor_queue` (queued by default, or claimed). The queue fills itself. A queued request includes the analysis the hub already computed. `scout_competitor_claim`, `scout_competitor_complete`, and `scout_competitor_fail` record a claim, a finished analysis, or a failure. Those three change the run's state and leave files, repositories, and machines alone.

## Agents and the command line

You can check on your machines from a terminal, or let an AI agent do it, without opening the Scout page. The commands and the MCP server below read the hub machine's catalog directly (`.scout-data/catalog.db`, or another file with `--db`), so they work even when the hub is stopped. Run them from the Scout install folder on the hub machine, or from the checkout when it holds the live data.

### Check status, ports, and the systems map

```
node packages/cli/src/main.ts status
node packages/cli/src/main.ts whois 5432
node packages/cli/src/main.ts whois postgres
node packages/cli/src/main.ts map --out ~/notes/systems-map.md
```

`status` shows whether everything is up, how many outages are open, and how many rows on each machine are up, changed, down, or stopped, then lists each open outage and everything that is down or changed. It shows the same rows as the tray panel and follows your hide rules, and it also shows open outages for things that have since disappeared from a machine. Add `--json` to get JSON.

`whois` takes a port number or part of a service, process, container, or image name, and shows what matches on every machine and which program is behind it. It searches everything that is present, including rows you have hidden from the tray panel.

`map` writes a markdown document with a table for each machine (name, kind, state, port, whether the row is protected or yours, and a detail), then your stacks and your port registry. The registry part shows each range with how many ports are used and the next free one, each reserved port and what holds it, and any clashes. Without `--out`, it prints to the terminal.

### Keep the map in your notes

With `--out`, `map` saves the file, creates any missing folders, and replaces the old copy in one step. Save it to a notes folder or vault and rerun it from a scheduled task, or by hand, to keep it current.

### Connect an agent

Any agent that supports the Model Context Protocol, such as Claude Desktop or Claude Code, can use Scout's MCP server. Add it to the agent's MCP configuration with the path to your Scout folder:

```json
{
  "mcpServers": {
    "scout": {
      "command": "node",
      "args": ["C:/path/to/scout/packages/mcp/src/main.ts"]
    }
  }
}
```

The agent starts the server on the hub machine and talks to it over standard input and output (JSON-RPC 2.0, one message per line), so the server opens no network port and only that agent can reach it. Add `--db <file>` to the args to use a different catalog. The server needs nothing outside the Scout repository and supports MCP protocol versions 2025-11-25, 2025-06-18, 2025-03-26, and 2024-11-05.

### What an agent can do

An agent can read everything the commands above show. It can also list your services with their ids, ports, protection, and available actions, filtered by machine, state, or name, and it can read outages, alerts, the port registry, and the log of every start, stop, restart, disable, and enable. It can read the competitor list and the research queue. The tools are `scout_status`, `scout_whois`, `scout_services`, `scout_outages`, `scout_alerts`, `scout_ports`, `scout_systems_map`, `scout_action_log`, `scout_competitors`, `scout_competitor_queue`, `scout_competitor_claim`, `scout_competitor_complete`, and `scout_competitor_fail`.

An agent can start a stopped service or listener with `scout_start_service`. Scout plans the start, runs it if the plan allows it, and reports back, using the same checks, one-time token, and audit log as the Scout page and the tray panel. If the service is already running or is protected, Scout refuses and gives the reason. When the start needs admin rights, the agent gets back the sudo command to run, or a note to approve the prompt on that machine. An agent can also move a competitor research run with `scout_competitor_claim`, `scout_competitor_complete`, and `scout_competitor_fail`. Those three change the run's state in the catalog and leave files, repositories, and machines alone.

An agent cannot stop, restart, disable, or enable anything. It can call `scout_plan_action` to learn what a start, stop, restart, disable, or enable would do, whether that action is allowed, and what it would break, but the agent never gets the token needed to run it. For those actions, use the Scout page, the tray panel, or the CLI:

```
node packages/cli/src/main.ts control run <service|listener> <id> <stop|restart|disable|enable> --yes
```

Protected services never offer Stop, Restart, or Disable anywhere in Scout. They include ssh, remote access, the tunnel, Scout itself, and DNS and network software. Enable is always allowed, and a disabled service has to be enabled before it can start. On the Services page, Disable and Enable are in the row's Actions section with the other buttons.

### Who can use it

The MCP server has no sign-in. Anyone who can run it on the hub machine can read the catalog and start services, just as they could with the CLI, so connect it only to agents you would trust with the CLI.

## Competitor watch configuration

The watch reads `.scout-data/competitors.json`. The seed command writes that file and does not change the dossier folders or the mirrors:

```
node packages/cli/src/competitors.ts seed --dossiers <dir> --mirrors <dir>
```

`--out <path>` writes a different file. The default is `.scout-data/competitors.json`. Running the command again adds new entries and keeps each existing baseline.

```json
{
  "dossierRoot": "C:/path/to/dossiers",
  "mirrorRoot": "C:/path/to/mirrors",
  "entries": [
    {
      "id": "acme-tools",
      "name": "Acme Tools",
      "org": "Acme",
      "remoteUrl": "https://github.com/example/acme-tools",
      "mirrorPath": "C:/path/to/mirrors/acme-tools",
      "packageUrl": "https://example.test/packages/acme",
      "dossierDir": "C:/path/to/dossiers/Acme - Acme Tools",
      "dossierReviewed": "2026-05-05",
      "flags": ["forge", "vault"],
      "baseline": { "version": "1.2.0", "commit": "abc123", "at": "2026-05-05", "source": "mirror" }
    }
  ]
}
```

An optional top-level `gate` object, and an optional `gate` on an entry, change when research is queued. The defaults are 5 commits or 3 changed source files, a new stable tag queues on its own, the last commit must be at least 24 hours old, docs-only and dependency-bump-only changes are skipped, and at most 5 runs may be queued or claimed. An entry replaces only the fields it sets. A competitor with no baseline commit, or a watched one with no baseline version, is never queued by the gate.

The gate can be changed in three places, and all three write `competitors.json`, which stays the source of truth. On the Competitors page, Update rules opens a dialog with a scope menu (All competitors, or one competitor) and one field per rule, and a field left empty goes back to the default, which it shows as a placeholder. `GET /api/competitors/gate` returns `{ defaults, global, entries }`, where `entries` lists only the competitors with rules of their own. `POST /api/competitors/gate` takes `{ id?, set?, clear? }` and answers with the same shape: leave out `id` to change the file-wide gate, put field values in `set`, and list the field names to remove in `clear`. The MCP tool `scout_competitor_gate` takes the same arguments and only reads when it gets none. The fields are `enabled` (true by default), `minCommits`, `minSourceFilesChanged`, `onNewTag`, `quietHours`, `ignoreDocsOnly`, `ignoreDependencyBumpOnly`, and `maxQueued`. Numbers are whole numbers from 0 to 100000, or 1 to 100000 for `maxQueued`, and the other fields are true or false. An unknown field or a value of the wrong type is refused, and the file is left as it was. The hub reloads the file as soon as it is saved, so a change applies at the next check, sync, or update. The Update button ignores the gate.

A competitor with no public repository can be watched through a web page or a JSON feed. Add a `watch` object to its entry with a `kind`, an https `url`, and, depending on the kind, a `versionPath` or a `versionPattern`. A `json` watch fetches the URL as JSON and reads the version at `versionPath`, a dotted path such as `latest.version`, which this kind requires. A `page` watch fetches the page, strips the tags, and reads the version from the one capture group in `versionPattern`, or takes the highest version-looking string when there is no pattern. A `hash` watch stores a sha256 of the page text with the tags removed and treats any change to it as an update.

```json
{
  "id": "acme-tools",
  "name": "Acme Tools",
  "org": "Acme",
  "dossierDir": "C:/path/to/dossiers/Acme - Acme Tools",
  "watch": {
    "kind": "page",
    "url": "https://acme.example.com/releases",
    "versionPattern": "Acme Tools ([0-9]+\\.[0-9]+\\.[0-9]+)"
  }
}
```

Watches run on the same 6-hour check as repository remotes, for entries that have no `remoteUrl`. The first reading becomes the baseline, with source `watch`, so a new watch never shows as New on its first check. After that, a higher version marks the competitor New and goes through the same gate and the same one-time notice as a repository. From a `json` or `page` watch, a new version counts as a new stable release and queues research unless the queue is full. A changed `hash` page with no version only waits: the row says the page changed and shows no new version, and research is queued only when someone presses Update. Update on a watched row reads the page right away and queues research with `trigger` set to `manual`. A failed read stores the reason on the row and keeps the earlier version. On the Competitors page, a row with no repository offers Watch a page, or Change source once a watch is set. `POST /api/competitors/<id>/watch` takes `{ "watch": {...} }`, or `{ "watch": null }` to remove the watch, and the MCP tool `scout_competitor_watch` takes `id` and `watch` the same way. Change source opens with the saved path or pattern filled in. Set repository on the same row takes the address, a mirror folder name inside the mirror root, and an optional starting commit and version. The folder must already be a git checkout of that address, and the row drops its watch source when the repository is saved. A row with no repository and no watch also offers Remove, which deletes its entry from the registry and leaves its dossier folder and any clone on disk. `POST /api/competitors/<id>/repo` takes `{ "repo": { remoteUrl, folder?, baseline? } }`, and `POST /api/competitors/<id>/remove` takes an empty body and refuses while research is in progress for that competitor.

The hub fetches these addresses itself, so the URL must use https, carry no credentials, and name a public host. Localhost, IP addresses, single-label names, and names ending in `.local`, `.internal`, `.lan`, `.home`, or `.test` are refused. Redirects are followed for up to 4 hops, and each hop is checked against the same rules. A response is capped at 1.5 MB, and a read times out after 20 seconds. A `hash` watch on a page whose text changes on its own, such as a date, a counter, or a rotating banner, reports changes that are not releases, so use `json` or `page` whenever the page shows a version.

When scheduled work is on, the hub also fast-forwards each local mirror every 12 hours, one mirror at a time, with 2 seconds between mirrors and 120 seconds for each one. It syncs a mirror whose latest commit differs from the last synced commit, and once a week it syncs every mirror that has a path. After a sync, and after a check whose commit the mirror already has, the gate may queue research. The request includes an analysis of commit types, file categories, a 0 to 100 change score, manifest changes, new hosts, new settings, and pricing lines. The score is a log of the changed lines, and docs, lockfiles, assets, and generated files count for little. Update still pulls that one mirror and queues research immediately.

Some upstreams republish their history on every release, for example a public mirror of a private repository. Their mirror ends up ahead of and behind upstream at once, and the sync refuses it. Set `"followUpstream": true` on that entry to let the sync move the mirror to the new tip. The sync first keeps the old tip on a branch named `scout-before-rewrite/<commit>`, and it only does this when the mirror has no uncommitted changes.

A dossier folder is a direct child of the dossier root that contains numbered markdown files such as `01_Notes.md`. Seed reads `Repo`, `Package`, `Last reviewed`, `Organization / creator`, the `#` title, and a `Flags:` or `tags:` line. The known flags are `forge`, `vault`, `tome`, `scroll`, `quill`, `atlas`, `herald`, `rules`, `secret`, `orchestrator`, and `worlds`. Other words are dropped. A mirror is a direct child of the mirror root that has a `.git` entry. Seed matches a mirror to a dossier by the remote, ignoring scheme, a trailing `.git`, and any credentials.

When scheduled work is on, the hub checks those remotes every 6 hours, starting 5 minutes after startup. `--no-competitor-watch` turns that schedule off. `GET /api/competitors` lists them. `POST /api/competitors/check` checks now. `POST /api/competitors/<id>/update` fetches that mirror and queues a research request. `GET /api/competitors/runs?state=queued,claimed` lists queued work. Claim, complete, and fail are `POST /api/competitors/runs/<id>/claim`, `/complete`, and `/fail`.

A session with no MCP connection can run the same competitor tools from the command line. `node packages/cli/src/competitor-run.ts <queue|claim|complete|fail|list|gate|watch|probe> '<json arguments>'` prints the tool's JSON answer, and it reads the catalog and registry of the checkout it runs from. `probe` reads one watch source with the hub's own fetch and version rules and saves nothing, which shows whether a source works before it is set.

## Local state

Everything Scout writes lives in `.scout-data/`:

| File | Contents |
| --- | --- |
| `catalog.db` | The SQLite catalog. |
| `competitors.json` | Competitor watch registry: dossier root, mirror root, an optional gate, and one entry per competitor with its first baseline. The seed command writes it. |
| `protected.json` | Optional. Turns off the remote access, DNS and network, or containers protection groups (`"disable": [...]`), and adds your own protected entries (`"names": [{ "machine", "match", "reason" }]`). |
| `ports.json` | Optional port registry: named `ranges` and `reserved` ports. Port-clash alerts come from it. |
| `stacks.json` | Optional stacks: ordered lists of recipes and services with wait-for-port steps. |
| `alerts.json` | Alert mutes. |
| `watch.json` | Outage watch switches, set from the Outages tab or the `outages watch` and `unwatch` commands. Everything is watched until a switch is turned off. |
| `backup-health.json` | Optional backup alert settings: whether the alert is `enabled`, the `path` to Galadriel's health file, and `staleMinutes`, how long the file can go without a rewrite before the backup service counts as stopped. |
| `mine.json` | Optional profile for the Mine flag: your GitHub account and organization names (`owners`) and git author emails (`emails`). Git ignores it. |
| `heartbeat.json` | The hub's heartbeat, rewritten every 30 seconds. The watchdog reads it, and the hub reads it at startup to record a monitor gap. |
| `tunnel-hosts.json` | Optional tunnel name to machine id map. |
| `cogitator.json` | Optional local AI gateway settings. |
| `hub.log` | Output of the Windows supervisor script. |
| `hub-settings.json` | Optional settings for `tools/run-hub.ps1`: `aiToolkit`, `modelRoutePublic`, and `modelRouteInternal`. |

The page and the CLI write most of these for you. Back up `.scout-data` to keep your descriptions and recipe approvals.

## Run the hub at login

On Windows, `tools/install-app.ps1` installs Scout as a per-user app that starts at logon. Run it from the repository:

```powershell
pwsh -NoProfile -File tools/install-app.ps1
```

The installer stops the Scout tasks and their `node` processes, copies the code to `%LOCALAPPDATA%\Scout` (skipping `node_modules`, `.git`, `.scout-data`, build output, `machines.json`, and `access.json`), and runs `pnpm install --prod --frozen-lockfile` there. On the first install it copies `.scout-data` from the repository, leaving out names that start with an underscore, profiling leftovers, and backup copies, and it copies `machines.json` and `access.json` only when the install folder has none. The repository's `.scout-data` is left as it is.

It then registers and starts two logon tasks, "Scout Hub" for `tools\run-hub.ps1` and "Scout Watchdog" for `tools\run-watchdog.ps1`. Each runs the full `pwsh.exe` path through `conhost.exe --headless`, has no time limit, never runs a second instance, and restarts after a failure, up to 999 times for the hub and 3 for the watchdog. A reinstall keeps the task names an earlier install chose. `.scout-data\install.json` records the source, target, and task names.

`-Target` installs to another folder, `-NoTasks` builds the copy without touching any process or task, `-NoStart` registers the tasks but leaves them stopped, and `-NoData` never copies `.scout-data`.

The install folder owns the live data: the catalog, settings, logs, `machines.json`, and `access.json`. Nothing running from it refers to the repository, so the repository can be moved or deleted. The CLI and the MCP server read the catalog of the folder they run from, so run them from the install folder to see live data.

`tools/run-hub.ps1` finds its folder from its own location, runs the hub in production mode with scheduled models, appends its output to `.scout-data/hub.log`, and restarts the hub 10 seconds after any exit. Each optional setting comes from its environment variable, then `.scout-data/hub-settings.json`, then the default:

```json
{
  "aiToolkit": "C:\\Users\\you\\AppData\\Local\\AiCliToolkit\\ai.ps1",
  "modelRoutePublic": "m3",
  "modelRouteInternal": "luna"
}
```

`aiToolkit` (`SCOUT_AI_TOOLKIT`) is the path to `ai.ps1`, by default `%LOCALAPPDATA%\AiCliToolkit\ai.ps1`. When that file is missing, models stay off and `hub.log` says so. `modelRoutePublic` (`SCOUT_MODEL_ROUTE_PUBLIC`) defaults to `m3`, and `modelRouteInternal` (`SCOUT_MODEL_ROUTE_INTERNAL`) defaults to `luna`.

A logon task does not run your shell profile. The watchdog needs the Discord address to send its post, from `SCOUT_DISCORD_WEBHOOK` or the `.scout-data/discord-webhook.dpapi` file.

On macOS or Linux, have a service manager such as launchd or systemd run `pnpm --filter @scout/hub start:production` and `pnpm --filter @scout/hub watchdog` from the Scout folder and restart them when they exit.

## Updating Scout

On Windows, update the repository and run the installer again:

```
git pull
pnpm install --frozen-lockfile
pwsh -NoProfile -File tools/install-app.ps1
```

The installer replaces the code, keeps the data and settings in the install folder, and restarts both tasks. The catalog upgrades its schema in place the next time it opens.

Without the installer, on macOS, Linux, or a development checkout, run `git pull` and `pnpm install --frozen-lockfile` in the folder the hub runs from, then restart the hub. Under `tools/run-hub.ps1`, stopping the `node` process is enough, and the hub comes back within 10 seconds.

## Troubleshooting

- `machines.json not found`: copy `machines.example.json` to `machines.json` in the repository root.
- A machine prints `unreachable`: run `ssh -o BatchMode=yes <target> true` with the same options as in `machines.json`. A password prompt, an unknown host key, or a locked key all fail in batch mode. On Windows, an `unreachable` hub machine usually means `pwsh` is not on PATH.
- Homebrew sources are `skipped` on a Mac: Scout looks for `brew` under `/opt/homebrew`, `/usr/local`, and `~/.homebrew`. Check that `ssh <target> 'zsh -lc "command -v brew"'` prints a path.
- A guest such as WSL or colima is missing: start it yourself and scan again. Scout reads guests only while they run.
- The Updates view is empty: run `pnpm --filter @scout/cli research`, or start the hub with `--schedule`.
- The page shows `421 misdirected request`: local mode accepts `127.0.0.1` or `localhost`, and production mode accepts only the hostname in `access.json`.
- Production mode refuses every request: the hub log has an `[access] refused` line with the reason, such as `wrong audience` or `email is not allowed`. Compare `access.json` with the Access application.
- The hub prints `cloudflare reader off`: no token was found. Set `SCOUT_CLOUDFLARE_TOKEN`, or make `bws` and `BWS_ACCESS_TOKEN` available to the hub process.
- No Discord post arrives: press Send a test notice on the Outages tab and read the channel status there. `SCOUT_DISCORD_WEBHOOK` must reach the hub process (and the watchdog task), and it must be a `discord.com` or `discordapp.com` webhook address.
- Port 4870 is taken: start the hub with `--port` and another port, and point the tunnel there in production mode.

## Platform notes

The hub and the full feature set target a Windows hub machine. Remote macOS machines are fully supported over ssh: apps, Homebrew, casks, pkgutil, launchd, npm, pipx, uv tools, Go and local binaries, container images, listeners, and usage signals. On Windows, Scout reads the registry, winget, Store apps, services, scheduled tasks, WSL, Docker Sandboxes, Python and Node runtimes, listeners, and usage.

On Linux, Scout reads dpkg and pacman packages, listening TCP sockets through `ss`, published Docker container ports, process and file-access usage, AI tool use counts, project files, and dependency facts. The `ss` reader tries `sudo -n` first, which works only with passwordless sudo and never prompts for a password, and falls back to the plain command if that fails. A socket held by another account, or by a root service read without sudo, is named after the systemd service that owns it, and its PID is left blank. Scout reads systemd service units read-only and lists them in the Services view. Packages that no sync database carries, usually ones built from the AUR or locally, are listed under the "aur" ecosystem. A host with only one of dpkg and pacman reports the other as skipped. Each scan of an Arch machine also runs `checkupdates` and `yay -Qua`, and because Arch updates everything together, pending updates appear as one entry called "Arch system and apps". Updating it runs `omarchy-update -y` if that command exists, or `pacman -Syu` and then `yay -Sua` if it does not. This needs passwordless sudo for the user Scout signs in as. The machine is never rebooted, so reboot it afterward when a kernel or driver has changed. Single pacman and AUR packages cannot be updated one at a time. Linux has no start, stop, restart, or disable control for systemd services. Launch recipes run only on a Windows hub machine, and running the hub itself on Linux has not been tested. Control of systemd services is the most wanted contribution, and [ARCHITECTURE.md](ARCHITECTURE.md) explains how an adapter is built.

Scout reads Flatpak apps and the rpm-ostree image without root and installs nothing on the host. If the `flatpak` or `rpm-ostree` command is missing, the scan reports that source as skipped, so a host with neither shows both as skipped. On a host with `flatpak`, Scout runs `flatpak list --app` and you get one row per app from the system and user installations. The row's location is its installation, and the details give the origin remote and branch. An empty user installation is normal and adds no rows. For updates, Scout runs `flatpak remote-ls --updates --app` against each installation with a 60 second limit. An app shows a newer version only when the remote names a different version from the installed one, so a rebuild of the same version does not count as an update.

On a host with `rpm-ostree`, Scout reads `rpm-ostree status` and you get one row for the booted image. The row is named by the image reference without its tag, such as `ghcr.io/ublue-os/bazzite-deck-nvidia`. Its version is the booted version, such as 43.20260420. The details hold the tag (such as `stable`), the image digest, and whether an update is already staged. If the image carries an `org.opencontainers.image.url` label, that URL becomes the row's homepage link. You see a newer version in two cases: an update is already staged, shown as a deployment listed before the booted one, or the registry's copy of the image has a different `org.opencontainers.image.version` label. Scout reads that label with `skopeo inspect --no-tags --config` and gives it 60 seconds. Without `skopeo` on the host, you only see staged updates. Scout does not run `rpm-ostree upgrade --check` because that command needs privileges the scan does not have. On the Updates page, a Flatpak row with a newer version can be selected and confirmed like any other row. Scout runs `flatpak update -y --noninteractive --system <app id>` through `sudo -n`, so the account Scout connects as needs passwordless sudo on that machine. Apps in the user installation update with `--user` and do not need sudo. Flatpak also installs any runtime the new version needs, and the job finishes once `flatpak info` shows the target version or a newer one. Before the update starts, Scout checks for a game launched by Steam, in Game Mode or on the desktop. If a game is running, the job fails at the game-check step with "a game is running on this machine; Scout does not update Flatpak apps while one is open. Try again after it closes" and nothing on the machine changes. If Scout cannot read the check, for example because the machine has no `pgrep` or the connection drops, the job fails with "could not check whether a game is running, so nothing was updated; retry in a minute". Games started outside Steam are not detected, so close them yourself before you update. Image rows are still refused with "Scout has no updater for ostree installs": an image update replaces the operating system and needs a reboot, and Scout never reboots a machine, so you apply it and reboot yourself.

On Windows, macOS, and Linux, Scout also catalogs git clones in the clone roots. The probe reads git and does not fetch or update a clone. A newer release is looked up for GitHub remotes only.
