# Scout architecture

Scout is a pnpm workspace of TypeScript packages that Node 24 runs directly, with no build step. `pnpm test` runs `node --test` in every package and `pnpm typecheck` runs `tsc` over the workspace. Code rules are in [CONVENTIONS.md](../CONVENTIONS.md).

## Cogitator models

`adapters/cogitator-models` inventories engine paths and media folders from Cogitator's standard data directory on each host. The probes emit selected config fields, optional lock and catalog records, sidecars, and file metadata. They omit peer settings and key paths, never read secret files, never hash weights, and read only the GGUF header from a model file. Traversal stops at depth 4, 2000 files, or 20 seconds; incomplete output becomes a partial scan.

The Hugging Face researcher stores revision assertions and source intel with a 24-hour cache. It queries repository metadata, quantizations, fine-tunes, and the publisher's family matches in sequence, at least 250 ms apart. Successor candidates include the rule that identified them and remain possible successors. Scout never downloads or changes model weights.

## Packages

```mermaid
flowchart TD
  AD["adapters/*<br/>probes and parse"] -->|"Depends only on"| CORE["packages/core<br/>schema, store, transports and identity"]
  RESEARCH["packages/research<br/>version lookup"] --> CORE
  OPS["packages/ops<br/>updates, control, health and meters"] --> CORE
  HUB["packages/hub<br/>HTTP, schedules and SSE<br/>127.0.0.1 port 4870"] --> CORE
  HUB --> OPS
  HUB --> RESEARCH
  CLI["packages/cli"] --> CORE
  CLI --> OPS
  CLI --> RESEARCH
  MCP["packages/mcp"] --> CORE
  MCP --> OPS
  CORE --> DB["SQLite catalog"]
  WEB["packages/web<br/>static page files"] -->|"JSON API and SSE"| HUB
  TRAY["packages/tray<br/>Tauri shell"] -->|"Only tray and service action routes"| HUB
```

*Source of truth: `docs/ARCHITECTURE.md` and each package's `package.json`. The tray restricts its requests in `packages/tray/src-tauri/src/hub.rs`.*

| Package | Holds |
| --- | --- |
| `packages/core` | Catalog schema and SQLite store (`node:sqlite`), the adapter contract, transports, identity rules, and the query layers the CLI and hub share. |
| `packages/ops` | Everything that acts: update planner and runner, dependency guard, service control, Cloudflare reader, health probes, secret lookup. |
| `packages/research` | Version sources and the runner that caches their answers. |
| `packages/hub` | HTTP server, schedules, event stream, Cloudflare Access verification. |
| `packages/cli` | `scan`, `report`, `list`, `research`, `enrich`, and the `main.ts` commands. |
| `packages/web` | The page as static files in `public/`, with no framework. `dev/mock-hub.ts` serves it against a mock API. |
| `adapters/*` | One package per source, each depending only on `@scout/core`. |

## Adapters and fixtures

An adapter never touches a machine. `probes(ctx, location)` returns the fixed commands for one source as argument arrays, never shell strings, and nothing in them comes from user or page input. `parse(outputs, location)` is a pure function from the recorded output of those commands to a `ScanResult`. The transport runs the probes as local processes, over ssh under `zsh -lc`, or through a running guest's CLI, and hands back exit codes and output.

`parse` never throws: bad output becomes `partial` or `failed` with a message, and a missing tool is `skipped`. Each install is identified by `(ecosystem, key)`, such as `("winget", "Git.Git")`. Adapters report versions as the source prints them and never merge across ecosystems.

Each adapter is tested against `fixtures/<sourceKind>/<case>/`, where `outputs.json` is probe output recorded from a real machine and `expected.json` is the exact parse. `tools/record-pwsh.mjs` and `tools/record-mac.mjs` record cases, and `tools/redact-fixtures.mjs` strips usernames. A new platform starts here: pacman, systemd, and `ss` adapters for Arch Linux would follow the shape of `adapters/services` and `adapters/listeners`.

## Local git clones

The gitclone adapter lists clones under the machine's clone roots. The probe walks each root to depth 3, records a directory whose `.git` entry is a directory, and skips a `.git` file, `node_modules`, and any directory whose name starts with `_` or `.`. An explicit root is entered even when its own name starts with `_` or `.`. Each repository gets 20 seconds. The probe runs `git -C` read commands only, with `GIT_OPTIONAL_LOCKS=0`, and does not fetch or update the clone. A clone with no remote is counted and not stored. The package key is the remote reduced to `host/owner/repo`, so the https and ssh forms of one repository are one package. Credentials in a remote URL are removed before the row is stored.

The gitclone researcher asks the GitHub API only when the key starts with `github.com/`. It stores the default branch, the branch head, and the latest release in `source_intel`, plus a map from clone commit to how far that commit is behind the default branch. The map keeps at most 20 commits. Other forges stay in the catalog and are not looked up. When a release exists, Scout records it as a stable assertion with `installable` false.

Click an install that has upstream facts and the pane adds an Upstream section. The hub attaches those facts to the install detail, and skips one when its JSON is over 64 KB. The pane then says that record is too large to show. Clone facts name the default branch, the date of the branch head, and the latest release. They also say how many commits this checkout is behind, plus a line when a newer release exists and a line when the upstream repository is archived. Model facts name the latest Hugging Face revision, twelve characters, and the date it changed. They say whether this copy is that revision, list the quantizations the repository offers, and list at most eight related models with download counts. Possible successors appear with the reason Scout stored. A repository Hugging Face does not list, or one that asks you to sign in, is that one sentence. A source the pane has no layout for is collapsed JSON, cut after 4 KB.

## The catalog

```mermaid
erDiagram
  machines ||--o{ sources : "machine_id"
  machines ||--o{ installs : "machine_id"
  sources ||--o{ installs : "source_id"
  packages ||--o{ installs : "package_id"
  packages ||--o| item_links : "package_id"
  items ||--o{ item_links : "item_id"
  packages ||--o{ assertions : "package_id"
  packages ||--o{ source_intel : "package_id"
  machines ||--o{ jobs : "machine_id"
  installs |o--o{ jobs : "install_id"
  jobs ||--o{ job_steps : "job_id"
  machines ||--o{ launch_recipes : "machine_id"
  machines ||--o{ actions : "machine_id"
  machines ||--o{ project_git : "machine_id"
  packages {
    integer id PK
    text ecosystem
    text key
  }
  installs {
    integer id PK
    integer package_id FK
    integer source_id FK
    text machine_id FK
    text removed_at
  }
  item_links {
    integer package_id PK, FK
    integer item_id FK
    text basis
  }
  actions {
    integer id PK
    text action
    text state
  }
```

*Source of truth: `packages/core/src/schema.ts` (a subset of schema version 3). Flags like Mine are computed at read time.*

```mermaid
erDiagram
  machines ||--o{ listeners : "machine_id"
  machines ||--o{ services : "machine_id"
  machines ||..o{ meter_samples : "machine_id"
  machines |o..o{ alerts : "machine_id"
  machines |o..o{ outages : "machine_id"
  machines |o..o{ watch_state : "machine_id"
  alerts }o..o| alert_mutes : "key"
  cf_zones ||..o{ cf_dns : "name to zone"
  cf_zones ||..o{ cf_worker_routes : "name to zone"
  cf_tunnels ||..o{ cf_ingress : "tunnel_id"
  alerts {
    integer id PK
    text key
    text machine_id
    text state
  }
  watch_state {
    text key PK
    text machine_id
    integer failures
  }
  cf_access_apps {
    text id PK
    text domain
    integer policies
  }
  cf_zones {
    text id PK
    text name
  }
  cf_tunnels {
    text id PK
    text status
  }
```

*Source of truth: `packages/core/src/schema.ts` and `packages/ops/src/cloudflare.ts`. Dotted edges are column associations with no declared foreign key.*

Scans write into `.scout-data/catalog.db`, diffing each result against the last so rows are added, updated, or marked removed. Core then links installs across ecosystems by fixed rules (a winget id to its registry key, a cask to its app bundle), queues merges it cannot prove for the Review page, records version pins found in your projects as advisory constraints, and applies category rules. The schema upgrades in place on open.

**Retention.** `pruneShortLived` in `packages/core/src/retention.ts` runs one BEGIN IMMEDIATE transaction with two DELETE statements, one for listeners and one for services, and removes a row that has been gone for two hours and either lasted under an hour or, for listeners, has port 49152 or higher with no container. It keeps rows with `expected_down = 1`, rows an unresolved alert targets, and rows whose watch key is in `watch_state`. The alert and `watch_state` exclusions are uncorrelated NOT IN subqueries because a correlated NOT EXISTS ran more than two minutes on the catalog on Eru, and the NOT IN form runs in about one second. `packages/hub/src/main.ts` calls it 30 seconds after start and every 15 minutes.

## The hub and its schedules

```mermaid
flowchart TD
  LIVE["--live or --production<br/>without --no-live"] --> READ["LiveSchedule<br/>listeners and services"]
  READ --> WATCHERS{"Services page watching"}
  WATCHERS -->|"yes"| FAST["Windows every 3 seconds<br/>other systems every 20 seconds"]
  WATCHERS -->|"no"| SLOW["Every 2 minutes"]
  LIVE --> WATCH["HubWatch<br/>every 2 minutes unless --no-watch"]
  WATCH --> SSH["SSH connection and greeting<br/>8-second limits<br/>up, hung or down"]
  WATCH --> OBS["Health targets and watched services<br/>outage after 2 consecutive failures"]
  WATCH --> HEART["heartbeat.json<br/>every 30 seconds"]
  HEART --> DOG["watchdog.ts<br/>check every 60 seconds<br/>stale after 180 seconds<br/>restart hub after 120 seconds"]
  LIVE --> METERS["MeterSchedule<br/>unless --no-meters"]
  METERS --> RESOURCE{"Resources page active"}
  RESOURCE -->|"yes"| M10["Every 10 seconds"]
  RESOURCE -->|"no"| M60["Every 60 seconds"]
  LIVE --> BACKUP["HubBackupWatch<br/>Galadriel health file every minute"]
  SCHEDULE["--production or --schedule<br/>without --no-schedule"] --> SCAN["ScanSchedule<br/>unless --no-scan-schedule"]
  SCHEDULE --> RESEARCH["Research schedule"]
  TRAY["Tray panel"] --> OPEN{"Panel open"}
  OPEN -->|"yes"| T5["Poll every 5 seconds"]
  OPEN -->|"no"| T30["Poll every 30 seconds"]
```

![What the Scout hub runs on a timer, dark-skin view](img/scout-hub-schedules.png)

*Source of truth: `packages/hub/src/main.ts` and the watcher modules beside it. Live reads back off after failures.*

The hub serves the page and a JSON API on 127.0.0.1, port 4870 by default, and pushes changes to the page over server-sent events. With `--live` or `--production`, it re-reads listeners and service state every 3 seconds for Windows machines and every 20 seconds for others while a Services page is open, every 2 minutes otherwise, and runs the Cloudflare reader when a token exists. The research schedule refreshes each version source when its cache lapses, and health probes run every 2 minutes.

The Services page keeps its last full read in browser storage under `scout.services.snapshot` (`packages/web/public/services-snapshot.js`). That read covers the overview, descriptions, edge overview, routes, and atlas. It is saved at most once a minute, and only when every part is present and the total stays under 1.5 million characters. When the page opens, a saved view no more than 7 days old is drawn first, with its machines marked stale and a note beside the counts that gives its age. The first live overview replaces it. The service worker's offline cache is separate and serves API reads only when the network fails.

When a language runtime owns a port, the listener reader names the program running inside it. The probe sends the command line only for node, bun, deno, python, ruby, java, php, and perl processes, and the adapter pulls out the script the runtime was started with, which for Python can be a module given with -m and for Java a jar. Every other argument is dropped there, so flags and tokens never reach the catalog. A script under node_modules is recorded as its package name, which is why a Vite dev server shows as "node: vite". A relative path is resolved against the process's working directory. On Windows the probe gets that directory from each process with a small helper it compiles at run time, and the extra step brings a listeners probe to about 1.6 seconds, 0.4 seconds more than before. The result lives in the nullable `script_path` column on listeners, which the catalog adds the first time Scout starts, and the row name takes the form "runtime: script". If Scout is not allowed to inspect a process, as with a service running as administrator, it records no script path and the row keeps the plain runtime name.

A normal session cannot inspect processes that run as administrator, as the system, or under another account, so each platform probe names their listeners from a source that needs no special rights. On Windows, the probe reads the socket owner table (GetExtendedTcpTable with owner-module information), which gives a service name or executable path per listening socket. It also reads the service table: the only process of a service takes that service's display name, a process started by a single-service host such as shawl takes the service name plus " service", and a few system owners such as File sharing (SMB) and Service Control Manager (RPC) get fixed names. Shared svchost hosts never name a row, since one process hosts many services. The owner table supplies the rows because Get-NetTCPConnection drops loopback listeners or reports owner process 0 on some builds, and Get-NetTCPConnection only fills gaps. On macOS, a netstat -anv -p tcp section lists every listening socket with name:pid for all accounts, and the adapter adds each one lsof missed, keyed by port, pid, and bind address. On Linux, the adapter runs `ss -ltnpe` through `sudo -n` first, falls back to the plain command, and takes the process name and PID from the `users:` field. When the account cannot see the owning process, the row is named after the systemd service in the socket's `cgroup:` field and the PID stays blank. For a socket shared by several processes, the leader is the master process, so an nginx master is shown instead of its workers. The result is stored in the nullable `owner` column on the listeners table (added on first start), names the row when no better name exists, and is searchable. The Listeners table on the Services page shows each listener's PID next to its name and port. The systemd adapter runs a single probe whose output has two sections split by a marker line. One section comes from `systemctl show` and covers loaded service units. The other comes from `systemctl list-unit-files` and covers units that are installed but not loaded. If the probe exits with code 127 or prints nothing, systemd is not the running init, and the adapter reports itself as skipped. Every systemd row belongs to the systemd-state origin, so no other reader can retire those rows.

## Scheduled catalog scans and paused machines

```mermaid
flowchart TD
  CONFIG["machines.json<br/>local hub and remote hosts"] --> LOAD["loadMachines<br/>skip paused remote hosts"]
  LOAD --> SCHED["ScanSchedule<br/>default every 6 hours"]
  SCHED --> CHILD["One scan.ts child at a time<br/>one due host and its running guests"]
  CHILD --> PROBE["Adapter.probes<br/>fixed command arrays"]
  PROBE --> RUN["Transport<br/>local, ssh or running guest"]
  RUN --> PARSE["Adapter.parse<br/>ScanResult"]
  PARSE --> OK{"status"}
  OK -->|"ok or partial"| UPSERT["recordScan<br/>upsert by ecosystem and key"]
  UPSERT --> COMPLETE{"status is ok"}
  COMPLETE -->|"yes"| RETIRE["Mark unseen installs removed"]
  COMPLETE -->|"no"| COVER["Record coverage"]
  RETIRE --> COVER
  OK -->|"failed or skipped"| COVER
  COVER --> DB[".scout-data/catalog.db"]
  DB --> ID["linkIdentity and proposeMerges"]
  ID --> PINS["deriveConstraints<br/>record project version pins"]
  PINS --> SCANASSERT["deriveScanAssertions<br/>winget and Store upgrade answers"]
  RESEARCH["packages/research<br/>Homebrew, npm, PyPI, GitHub<br/>Go proxy, crates.io and Sparkle"] --> ASSERT["assertions and source_intel"]
  DB --> RESEARCH
  SCANASSERT --> ASSERT
```

*Source of truth: `packages/hub/src/scan-schedule.ts`, `packages/cli/src/scan.ts`, and `packages/core/src/store.ts`. Only a fully ok scan retires missing installs.*

The hub keeps the catalog current on its own schedule, so nobody has to run `node packages/cli/src/scan.ts` by hand. The schedule is `ScanSchedule` in `packages/hub/src/scan-schedule.ts`, and it runs whenever the hub runs scheduled work (`--production` or `--schedule`, unless `--no-schedule` is set). `--no-scan-schedule` turns off only the scans. `--scan-interval HOURS` sets the interval as an integer from 1 to 168, and the default is 6.

Three minutes after startup, the schedule begins scanning each enabled host whose catalog `machines.last_scan` is older than the interval. Hosts that have never been scanned go first, then the rest in order of oldest `machines.last_scan`. Scans run one host at a time, each in its own Node child process at below-normal priority, so a slow scan cannot block the hub. A host's running guests, such as colima, are scanned with the host. Due times come from the catalog, so restarting the hub does not rescan a host that was scanned recently.

A run succeeds only when the child exits 0 and the host's `last_scan` has reached the run's start time. The timestamp check catches unreachable hosts, because the scan exits 0 for them without updating `last_scan`. A failed run retries after 1 hour, or after the interval when that is shorter. A scan still running at 45 minutes is stopped, and on Windows the hub kills the whole child process tree.

`GET /api/scans` returns `intervalSeconds` and a `machines` list with `machineId`, `lastScanAt`, `lastRunAt`, `lastOk`, `lastError`, `nextDueAt`, and `running` for each machine. `POST /api/scans/run` scans every enabled host when the body is `{}`, or one host when it is `{ "machineId": "mac-mini" }`. It answers 202 with the status list, 409 while a scan is already running, and 400 for an unknown or paused machine. Manual runs work even when automatic scans are off. The POST needs a JSON body and passes the usual same-origin check, and production also requires Cloudflare Access.

A remote entry in `machines.json` with `"paused": true` gets no connection of any kind: no scans, live reads, meters, outage checks, jobs, or control actions. The shared reader `loadMachines` in `packages/ops/src/runner.ts` skips paused machines. `loadAllMachines` returns all of them, and `pausedMachineIds` lists the paused ones. The local hub machine ignores the flag. A paused machine keeps its catalog rows and history, and `machines.state` stores it as `paused`. The Services page shows a Paused live state, and the Resources page leaves out the machine's saved meter card. Removing the flag or setting it to false resumes the machine, and its state is `unknown` until the next probe. The change needs no restart. The scan schedule re-reads `machines.json` at least every minute, live reads pick it up on each cycle, and jobs and control actions pick it up on each request. Work already in progress can finish.

## Competitor watch

The hub checks competitor repositories for a version newer than the last analysis. Identity and the first baseline live in `.scout-data/competitors.json`. The catalog tables `competitors` and `competitor_runs` hold the live check and the research runs. A missing file turns the feature off, and `GET /api/competitors` then returns `configured: false` and an empty list.

`packages/hub/src/competitor-schedule.ts` runs the check when the hub runs scheduled work, unless `--no-competitor-watch` is set. The first check waits 5 minutes after startup. After that, one check runs every 6 hours, one competitor at a time. Each check calls `git ls-remote` for tags and `HEAD` on https and ssh remotes at GitHub, GitLab, Codeberg, and Bitbucket. Any other remote is stored as `latest_error` with the text "unsupported remote". A failed check stores the reason and leaves the previous versions in place. Notice text never includes a URL that carries credentials.

Status is `new` when the latest stable tag compares higher than the baseline version, or when neither side has a usable version and the latest commit differs from the baseline commit (`newBasis` is `version` or `commits`). Status is `current` when a baseline exists and the competitor is not new. Status is `unknown` when there is no baseline or a check has never succeeded. When a check turns a competitor to `new` and that version has not been announced, the hub sends one notice through the same desktop notification and Discord webhook as the other alerts: `<name>: new version <latest> since the last analysis (<baseline>)`. A later version sends another notice.

Update inserts a run in state `pulling`, then fetches the local mirror and fast-forwards it. The mirror path has to resolve to one folder directly under the file's `mirrorRoot`, with an origin, a clean work tree, and no merge or rebase in progress. The commands are `git fetch --tags origin` and `git merge --ff-only`. Scout does not reset, clean, checkout, stash, rebase, push, or prune. A mirror with local commits fails the run with "the mirror has local commits; fetched only" after the fetch. A competitor with neither a mirror nor a watch source is refused. After a fast-forward the run moves to `queued` with a research request. Scout does not run the research, edit a dossier, or push.

The same schedule syncs each local mirror every 12 hours, starting 5 minutes after startup. It syncs one mirror at a time and waits 2 seconds between mirrors. Each mirror has 120 seconds. A mirror is synced when the latest checked commit differs from the commit stored at the last sync. Once a week the schedule syncs every mirror that has a path, including one that has not moved. The sync uses the same fetch and fast-forward as Update. A refusal stores `sync_error` in plain words and leaves `synced_at` and `sync_head` as they were. A success stores `synced_at` and `sync_head` and clears `sync_error`. `--no-competitor-watch` turns the sync off with the check.

After a successful sync, and after a check whose commit is already the mirror's synced commit and is not the baseline, `evaluateResearchGate` in `packages/core/src/competitors.ts` returns queue, wait, or skip. The defaults are 5 commits or 3 changed source files, a new stable tag queues on its own, the last commit must be at least 24 hours old, docs-only and dependency-bump-only changes are skipped, and at most 5 runs may be queued or claimed. `competitors.json` may set a top-level `gate`, and an entry may replace single fields. A competitor with no baseline commit, or a watched one with no baseline version, is never queued by the gate. Queue inserts a run in state `queued` with `trigger` `auto` and a research request that already holds `analysis`. Wait stores `pending_json` on the row. A change with nothing new clears that note. Update ignores the gate and the quiet period and sets `trigger` to `manual`. One automatic queue sends one notice: `<name>: research queued automatically (<n> commits, <reason>)`. The new-version notice still goes out on its own.

`packages/ops/src/competitor-analysis.ts` builds `analysis` from the git log, the numstat, the name-status, and the diff. It counts conventional commit types, files by category, a 0 to 100 change score, manifest version and dependency changes, new outbound hosts, new settings keys, added and removed paths, changelog text, and pricing lines. The score is `round(100 * log10(1 + weighted churn) / log10(1 + 5000))`. Source lines count in full. Tests count 0.35, config 0.25, manifests and other files 0.2, docs, assets, and generated files 0.05, and lockfiles 0.02. Flags say whether the change is docs only, a dependency bump only, a large rewrite (score 70 or more), mostly minified, or worth a closer look at the shipped code. The serialized analysis stays under 64 KB.

`GET /api/competitors` returns the list, new first, then by name. The list has `mirrorPresent` and does not include absolute paths. `POST /api/competitors/check` starts a check and answers 202, or 409 while one is already running. `POST /api/competitors/<id>/update` answers 202 with the run and continues the pull after the response. It answers 409 when a run is already active and 400 for an unknown id or a competitor with no mirror. `GET /api/competitors/runs?state=queued,claimed` returns those runs with the parsed request, including absolute `mirrorPath` and `dossierDir`, for the research session on the hub machine. `POST /api/competitors/runs/<id>/claim`, `/complete`, and `/fail` move the run. Complete sets the baseline from the analyzed version, or from the run's target version when none is sent. Fail leaves the baseline unchanged. A queued or claimed run older than 14 days has `stale: true`. POST bodies are JSON and follow the same loopback and Access checks as the other routes.

An entry with a `watch` object and no `remoteUrl` is checked by reading a URL instead of running `git ls-remote`. `packages/core/src/competitors.ts` parses the watch, applies the host rules, seeds the baseline, and holds the gate edits and the page-change wait. `packages/ops/src/competitor-watch.ts` fetches the URL and reads the version. `packages/hub/src/competitor-schedule.ts` runs the watches in the same 6-hour loop as the remotes and rewrites the registry file. The routes are in `packages/hub/src/competitors-api.ts`, and `scout_competitor_gate` and `scout_competitor_watch` are in `packages/mcp/src/tools.ts`. `scout_competitor_repo` sits beside them and calls `applyRepoChange` in `packages/core/src/competitors.ts`. It registers a checkout that already exists under the mirror root and drops the entry's watch, because an entry with a `remoteUrl` is never watched.

`kind` is `json`, `page`, or `hash`. A `json` watch parses the response and reads `versionPath`, a required dotted path. A `page` watch strips the tags and takes the single capture group of `versionPattern`, or the highest version-looking string when no pattern is set. A `hash` watch stores a sha256 of the tag-stripped text, and its baseline goes in the commit columns as `page:` followed by 16 hex characters. The URL must be https, carry no credentials, and name a public host, so localhost, IP addresses, single-label names, and names ending in `.local`, `.internal`, `.lan`, `.home`, or `.test` are refused. Redirects are followed by hand for at most 4 hops, and each hop goes through the host check again. The body is capped at 1.5 MB and the request at 20 seconds. A failed read stores the reason on the row and keeps the earlier version.

The first successful reading becomes the baseline with source `watch`, so a new watch never reads as `new`. A higher version later sets status `new`, sends the one-time notice, and goes through the same gate as a repository change. From a `json` or `page` watch it counts as a new stable tag, so it queues research unless `maxQueued` runs are already queued or claimed. A `hash` change with no version stores a waiting note, which the page shows as "Waiting: the page changed and shows no new version", and queues nothing on its own. Update on a watched row needs no mirror. It reads the URL at once and inserts a `queued` run with `trigger` `manual`, and the request has `mirrorPath: null`, an empty commit list, `analysis.source` set to `watch`, an excerpt of the page text in `notes`, and `reaRecommended` set to false.

`GET /api/competitors/gate` returns `{ defaults, global, entries }`, and `entries` holds only the competitors that carry their own `gate`. `POST /api/competitors/gate` takes `{ id?, set?, clear? }` and answers with the same shape. A missing `id` targets the top-level gate, `set` holds field values, and `clear` lists the fields to remove. An unknown field, a wrong type, or a number outside 0 to 100000 (1 to 100000 for `maxQueued`) is refused, and the file stays untouched. A valid edit is written to a temporary file that is then renamed over `competitors.json`, and the hub reloads the registry at once, so the change applies at the next check, sync, or update. `POST /api/competitors/<id>/watch` takes `{ "watch": {...} }`, or `{ "watch": null }` to remove the watch, and rewrites the same file. Both MCP tools write, and `scout_competitor_gate` with no arguments only reads.

### From queue to research

Scout never starts an agent. The hub inserts a run in state `queued` with its request, and the run stays there until a person starts a Claude session that runs the competitor-update skill. That session lists the queue with `scout_competitor_queue`, claims a run with `scout_competitor_claim`, and reads the competitor's dossier. It then runs a research pass in ChatGPT in the browser, and it runs a code comparison only when `analysis.flags.reaRecommended` is true. The findings go into the dossier. The session finishes with `scout_competitor_complete`, which moves the baseline to the analyzed version and turns the row Up to date, or with `scout_competitor_fail`, which puts the reason on the row. Nothing schedules the pickup yet, so a queued run waits, and after 14 days it shows as Stale.

```mermaid
flowchart TD
  Check[Scheduled check or mirror sync] --> Gate{Research gate}
  Watch[Watch read finds a new version] --> Gate
  Gate -->|queue| Queued[Run queued]
  Gate -->|wait| Waiting[Waiting note on the row]
  Gate -->|skip| Skipped[Nothing queued]
  Update[Update button] --> Queued
  Queued -->|a person starts a session| Claim[Claude session claims the run]
  Claim --> Research[Research pass and dossier update]
  Research --> Result{Result}
  Result -->|complete| Done[Baseline moves and the row is Up to date]
  Result -->|fail| Failed[Row shows the reason]
```

*Source of truth: `packages/hub/src/competitor-schedule.ts`, `packages/core/src/competitors.ts`, and `packages/mcp/src/tools.ts`.*

## Updates

`planUpdate` turns an install and its newer version into an exact winget, Store, brew, cask, npm, pipx, or uv command. The pacman adapter adds one synthetic `arch-system` install per Arch machine, whose version is the time of the last full upgrade and whose scan details carry `availableVersion` when `checkupdates` or `yay -Qua` reports anything; its plan runs the whole-system updater, and plain pacman and AUR installs are refused. The flatpak and ostree adapters report `availableVersion` in their scan details, and `deriveScanAssertions` turns it into `flatpak-scan` and `ostree-scan` assertions the same way it produces `pacman-scan`. The `flatpak` case in `planUpdate` builds `flatpak update -y --noninteractive` with `--system` under `sudo -n` or with `--user`, depending on the scan row's location, and it is the only plan that sets the `guard` field (an argv, the exit code that means busy, and the refusal text), while ostree rows still get the standard refusal, "Scout has no updater for ostree installs". The runner executes the guard after the preflight and the plan recheck, right before the update command, and the Flatpak guard is a fixed `/bin/sh -c` script that exits 10 when a Steam game is running, 0 when none is, and 2 when pgrep is missing, with a bracket in its pattern so pgrep does not match the shell running the script. The dependency guard refuses an update that would break a runtime requirement or a library other programs use, and asks for an extra confirmation on softer risks. A confirmed batch runs preflight, update, and verify one job at a time per machine and stops at the first failure.

`planWindows` in `packages/ops/src/window.ts` splits each machine's pending updates into a batch for now, a batch for the quiet window, and a held list (`GET /api/updates/window`, built by `windowResponse` in `packages/hub/src/jobs-api.ts`). It settles the set to a fixed point first: each candidate gets a `previewUpdate` with the others as `alsoUpdating`, and an update that is refused, needs the administrator prompt, or needs a soft confirmation moves to the held list, which can in turn refuse a partner. `packages/core/src/update-window.ts` then groups what is left by dependency edge, and a group goes to the quiet window as a whole if any member is disruptive (an app, or running now). Each batch is ordered with what an install uses first, and a dependency cycle falls back to the input order. `quietWindow` is fixed at 03:30 to 05:30 on the hub's local clock. The plan itself only reads: the page's Review buttons call the normal `POST /api/jobs` path, so every safety flag still applies. `enqueueBatch` keeps the given order and `claimNext` runs one job per machine in id order, so the order a batch is queued in is the order it runs.

`WindowRun` in `packages/hub/src/update-window-schedule.ts` is the optional automatic run. It checks once a minute, and while its switch is on and the quiet window is open it plans each machine and queues the first two lists through `createJobsResponse` with `allowDisruptive` true. It never sets `allowAdmin` or `confirmSoft`, so held items stay held. The window's start is written to `.scout-data/update-window.json` before anything is queued, so a window runs once, a restart inside it does not queue the same updates again, and a window the hub was down for is skipped. `POST /api/updates/window/auto` with `{ "enabled": true }` or `{ "enabled": false }` flips the switch, which is off by default, and `GET /api/updates/window` returns it as `autoRun`. A run queues at most `cap` updates per machine (15 until it is changed; `POST /api/updates/window/auto` accepts `{ "cap": 1 to 100 }` on its own or with `enabled`, and the value is kept in the state file) through `capInstalls`, which keeps each dependency group whole, and the remainder is counted in `lastDeferred` and planned again at the next window. The batches a run queued are kept in `batchIds`. Each tick reviews them: the first failed job sets `enabled` to false and `pausedReason`, and when every job has finished a summary goes out, in both cases through the hub's `Notifier` (Discord webhook and desktop notice). A window that opens while the last run is still going is skipped. The timer runs only where scheduled work runs.

`runWatched` in `packages/ops/src/runner.ts` runs each update command and receives its output line by line, along with the child process id, from the exec layer. `packages/ops/src/progress.ts` turns those lines into a stage: four stages for winget and Microsoft Store, three for brew and brew cask, and none for other ecosystems, whose jobs show a single moving bar. `packages/ops/src/observe.ts` holds the observer and the attention tracker. For a real exec on a local Windows machine, the observer runs a hidden, read-only PowerShell check every 4 seconds that looks for the Windows consent process and for visible windows owned by the installer's process tree. The attention tracker turns each check into the job's attention state, runs the prompt timer (`promptTimeoutMs`, 3 minutes) only while the consent prompt is showing, and clears the state when the prompt or window goes away. Remote machines and tests never start the observer. The `jobs` table stores the stage in `phase` and the attention state in `attention`, and a migration adds both columns to an existing database in place. `runJob` treats the scan's from and target versions as hints. It reads the live version, finishes when the target is already installed, rewrites the job's from-version when the installed version differs, re-resolves the target through `previewUpdate` before running and again before the installer starts, and verifies the result with retries. `failInterruptedJobs` queues an interrupted update job once, marked by a `requeued` step, and fails it on the second interruption, and `rewriteLegacyFailures` rewrites stale failure messages when the hub starts.

## Control: plan, token, audit

```mermaid
sequenceDiagram
  actor Operator
  participant Ops as packages/ops
  participant Catalog as SQLite catalog
  participant Machine as Target transport
  alt Update an install
    Operator->>Ops: Preview update
    Ops->>Ops: planUpdate and dependency guard
    alt Hard dependency break
      Ops-->>Operator: Refuse update
    else Allowed or soft risk
      Ops-->>Operator: Exact command and extra confirmation for soft risk
      Operator->>Ops: Confirm batch
      Ops->>Catalog: Queue jobs
      loop One job at a time per machine
        Ops->>Machine: Preflight, update, verify
        Machine-->>Ops: Exit status and installed version
        Ops->>Catalog: Record job and job_steps
        opt Job fails
          Ops->>Catalog: Stop queued jobs in this batch
        end
      end
    end
  else Control a service or listener
    Operator->>Ops: Plan start, stop, restart, disable or enable
    Ops->>Ops: Check target support and protection
    alt Forbidden action
      Ops-->>Operator: Refuse with reason
    else Allowed plan
      Ops-->>Operator: Exact command and one-time token valid for 2 minutes
      Operator->>Ops: Confirm and run token
      Ops->>Ops: Consume token and recheck live target fingerprint
      Ops->>Catalog: Insert actions audit row
      Ops->>Machine: Execute command
      Ops->>Machine: Read state until confirmation or timeout
      Ops->>Catalog: Finish actions audit row
    end
  end
  Note over Operator,Ops: scout_start_service uses ControlRunner, MCP offers no stop or restart runner
  Note over Operator,Ops: Uninstall returns instructions only
```

*Source of truth: `packages/ops/src/control.ts`, `packages/ops/src/runner.ts`, and `packages/core/src/jobs.ts`. Protection blocks stop, restart, and disable; start and enable skip that check.*

Start, stop, and restart for Windows services, scheduled tasks, launchd jobs, and listening processes go through `packages/ops/src/control.ts`. A plan names the exact action, or refuses it when the row is in a protected group (essential, Scout itself, cloudflared, ssh, the local AI gateway, remote access, DNS and network, containers). An allowed plan carries a random one-time token that expires after two minutes. Running it re-checks the target against the plan, writes an audit row, and records the result there. Uninstall produces text instructions only.

Disable and Enable are two more actions on the same plan and audit path, for launchd jobs and scheduled tasks only: on launchd a disable runs `launchctl disable` then `launchctl bootout` and an enable runs `launchctl enable`, then `launchctl bootstrap` when the plist path is known, while a scheduled task gets `Disable-ScheduledTask` (which also stops a running instance) or `Enable-ScheduledTask`. A row's enabled state decides which of the two is offered, and a launchd job that `launchctl print-disabled` does not list counts as enabled. The run is confirmed by reading the row back until its enabled state matches. Protection blocks Disable but never Enable, Start is refused while a row is disabled, and the audit table's CHECK on the action column accepts both actions (an older catalog's audit table is upgraded in place on first start, keeping its rows).

## Recipes and stacks

On a Windows hub machine, package scripts, launch configurations, and compose files under `projectRoots` become proposed launch recipes. Each is approved once for its exact command. Only node, npm, npx, pnpm, yarn, python, python3, py, uv, docker, deno, bun, and dotnet can launch, values reach the shell through environment variables, and arguments must match a strict character set. A stack in `.scout-data/stacks.json` lists up to 12 recipes and services in order, with optional ports to wait for, and each member runs through the control pipeline. The launcher resolves each program name to an `.exe`, `.cmd`, `.bat`, or `.com` file on PATH and never starts a `.ps1` script, so a program that exists only as a script is not launched. A recipe with no port to confirm is checked about 3 and 8 seconds after launch, and Scout stops watching the process after the second check.

## Alerts and health

Alerts cover new listeners and daemons, public listeners that disappear, stopped services, domain origins that are down, widened exposure, unhealthy endpoints, certificates expiring within 14 days, crash loops, and port clashes against `.scout-data/ports.json`. They have stable keys, resolve when the condition clears, and can be acknowledged or muted. Health checks probe public hostnames from the Cloudflare reader and web ports on the hub machine, read certificate expiry from the TLS handshake, and keep 7 days of samples.

Nothing persistent should run from the Repositories folder. A full scan of a machine also runs one workspace probe per operating system: on Windows it checks service paths, scheduled-task actions (program, arguments, and working directory), the registry Run keys, and the Startup folders; on macOS it reads the launchd plists in the two LaunchAgents folders and LaunchDaemons; on Linux it reads systemd unit files and autostart entries. The probe filters on the machine and reports only entries that mention a `Repositories` or `_worktrees` folder. Core's `workspacePathIn` extracts the first such path, replaces the user name with `USER`, and the `workspace_installs` table keeps that path with the entry's kind, name, and location. An entry that disappears from a complete read is marked gone, and a partial or failed read retires nothing. The Health tab lists the rows through `GET /api/services/workspace-installs`, optionally limited with `?machine=`.

The backup alert reads the health file that Galadriel rewrites every minute, `C:/ProgramData/Galadriel/health.json` by default. `packages/core/src/backup-health.ts` holds the alert's settings from `.scout-data/backup-health.json`, the reader for the health file, and the alert's title and detail text. `evaluateAlerts` reads the file through its `loadBackup` option and raises `backup-unhealthy:galadriel` on the hub machine when the level is critical or the `updated` stamp is older than the stale limit, while a missing file raises nothing and an unreadable file written within the stale limit leaves the alert as it was. `HubBackupWatch` in `packages/hub/src/backup-watch.ts` checks the file every minute while live reads are on, re-evaluates alerts when the reading changes, and sends one notice when the alert is raised and one when it clears, including a single notice at startup when the backup is already critical.

Each machine gets an update risk score from 0 to 100 in packages/core/src/machine-risk.ts, where scoreRisk is pure and machineRisks reads the catalog. The score is round(100 x the weighted sum) of three parts, each between 0 and 1. Pending updates (0.45) is 1 - exp(-sum / 4), where sum adds each updatable install's update priority divided by 100, so a few urgent updates count heavily and many trivial ones do not saturate it. Dependency breaks (0.25) counts 1 per hard break and 0.25 per soft break, divided by 5 and capped at 1. Health (0.30) adds 0.5 per open unmuted high alert, 0.2 per warning, 0.1 per high alert resolved in the last 7 days, and 0.3 while a crash loop or machine outage alert is open, capped at 1. The four levels are bands split at 25, 50, and 75. GET /api/risk returns `{ machines: [{ machineId, score, level, parts: [{ name, value, weight, detail }] }], generatedAt }` from the catalog without contacting any machine. The Services page draws the score as a 36 px SVG ring (28 px on phones) on each island, with the level written beside it.

Scout tags release note lines that read like breaking changes and raises an alert when a LAN listener disappears. The matcher in packages/core/src/breaking-lines.ts scans an update's summary line by line using plain patterns, with no model or network calls. Its browser copy is packages/web/public/breaking-lines.js, and a test runs both against the same fixtures to check that they agree. Marking happens before any dependency graph is consulted and does not change update priority. When a listener open to the LAN or all interfaces drops out of a machine's newest scan, Scout raises `listener-gone` at warn, or high if a public route targets it. A listener bound to loopback only still raises `service-down`. The new alert resolves itself when the listener returns and is skipped on a machine's first scan, for paused, unreachable, or stopped machines, and for listeners marked expected down. A flap guard stops it after 3 disappearances in an hour.

## Fleet incidents

Any host or program reports a failure to the hub as a packet, which is one JSON record per incident update. Packets are validated in `packages/core/src/fleet-packet.ts`. Each packet carries host, component, severity (`info`, `warning`, `critical`), one of 12 failure classes, first and last seen, count, fingerprint, summary, evidence, the redaction applied, owner, runbook hint, and a recovered flag. Before a packet leaves its host, `fleet-redact.ts` strips tokens, bearer strings, `key=value` secrets, URLs with credentials, and long hex or base64 runs. Packets that cannot be delivered go to a capped `packets.jsonl` spool (`fleet-spool.ts`) and replay when the hub answers.

`packages/core/src/fleet-incidents.ts` keeps incidents in catalog tables created by `schema.ts` and moves them through open, acknowledged, and resolved. A packet with a known fingerprint updates its incident in place and bumps the count. A recovered packet counts one clean check in `clean_checks`, any non-recovered packet resets that count to zero, and the incident resolves after `resolveAfterCleanChecks` clean checks in a row. Resolving a `critical` incident returns a recovery decision, and resolving a `warning` incident queues it for the digest. An incident that reopens 3 times inside 60 minutes is held quiet for 60 minutes. An open, unacknowledged `critical` incident escalates after 30 minutes and then every 2 hours. `warning` and `info` incidents wait for the 08:00 and 18:00 digest, and quiet hours (22:00 to 07:00 by default) hold everything except `critical`. `finish()` counts an incident's notices since local midnight in the quiet-hours timezone, and, when `maxNoticesPerDay` is above 0 (the default of 0 means no limit), past that count it returns a `capped` decision once and then `suppressed` with reason `daily-cap` for the rest of the day. Capped and suppressed incidents still queue for the digest.

`packages/core/src/fleet-explain.ts` builds the alert message body with `explainIncident`. Its inputs are the incident, its events, the latest finished row in `fleet_investigations`, the latest `triage` event, and the `components` notes parsed by `fleet-ports.ts`. `findNote` picks an incident's note by matching host and component with `globMatch`, and the first matching note wins. The hub's `noticeFor` in `packages/hub/src/fleet.ts` calls `explainIncident` for every notice kind (incident, escalation, recovered, flapping, and capped), so notifiers receive finished text and do no composing of their own. The digest appends "(recovered)" to the summary of a resolved incident.

`fleet-expected.ts` lists jobs that must report on a schedule. A job still silent at the end of its grace period becomes a `never-ran` or `wedged` packet, and heartbeat packets keep the table fresh.

The catalog source turns scanned catalog rows into fleet incidents without per-machine code. Its rules live in core in `fleet-catalog-source.ts` as pure functions. `catalogPackets` classifies rows, and `reconcileCatalog` builds recovery packets. In the hub, `fleet-catalog.ts` runs these rules on a two-minute timer and sends the packets through `FleetService.accept`. It stores the previous packets in the meta table under `fleet_catalog_state`. Because that state persists, a problem that clears while the hub is down still gets its recovery packet after a restart.

Resolution needs several clean checks, so a source that reports recovery has to keep reporting it until the incident resolves. `reconcileCatalog` takes an optional `stillOpen` check. While the incident is open or acknowledged, `reconcileCatalog` re-sends the recovery packet every sweep and keeps the item in the saved state, and once the incident is resolved it drops the item. The catalog, local, and remote sources pass `incidentIsOpen`. When a remote check could not run, the remote source holds a recovering item unchanged for that sweep, so the missed check does not count as clean. The fleet-config check and the expected-job sweep already repeat their recovery on each tick.

Delivery and actions go through the ports in `fleet-ports.ts`. The hub's `commandTriage` and healer runner live in `packages/hub/src/fleet.ts` and are driven by the `triage` and `healers` settings. The private config names the commands they run. Personal notifiers and secrets belong in the private config, never in the repo.

`tools/fleet/telegram-notify.mjs` is a `command` notifier that reads one notice as JSON on stdin and posts it to the Telegram Bot API, adding buttons with callback data `scout:<action>:<incidentId>` when the notice has an incident id and actions. `tools/fleet/telegram-action.mjs` posts each button tap to `POST /api/fleet/actions`, which takes the bearer ingest token used by `POST /api/fleet/packets` in place of a Cloudflare Access sign-in and accepts a loopback Host header even when Access is configured. For Investigate, the hub runs the `investigator` command from `fleet.json` and passes the incident and its evidence packet to it as JSON on stdin. When `fleet.json` has an `investigation` section, the hub also runs headless investigations in the background, and the table `fleet_investigations` holds one row per fingerprint and incident open cycle. The hub executes the configured read-only diagnostics and at most the incident's own healer. The analyst command only returns JSON and never executes anything.

`packages/core/src/fleet-local-source.ts` holds the local source as pure functions that turn disk, Event Log, WSL, and log-file observations into fleet incident packets. `packages/hub/src/fleet-local.ts` is the hub class that runs the probes on each tick, passes the observations to those functions, and reconciles open incidents into recovery notices when their conditions clear. `packages/core/src/fleet-remote-source.ts` holds the pure function that turns command results into incident packets. `packages/hub/src/fleet-remote.ts` is the hub class that runs the checks over each machine's transport, at most four at a time, and reconciles incidents.

Routes in `packages/hub/src/fleet.ts`:
- `POST /api/fleet/packets` takes one packet or up to 100 with a bearer ingest token, and it skips Cloudflare Access so headless machines can post.
- `GET /api/fleet/incidents` lists incidents filtered by state.
- `GET /api/fleet/incidents/<id>` returns `{incident, events}` for one incident, with its latest 200 events in chronological order, behind the same Cloudflare Access gate as the other fleet routes.
- `POST /api/fleet/incidents/<id>/ack`, `/snooze`, `/mute`, `/investigate` act on one incident.

Without a fleet config the routes answer 404 or 503.

## Outage watch

With `--live` or `--production`, the hub runs an outage watch every 2 minutes. The machine probe opens a TCP connection to each machine's ssh port and waits up to 8 seconds for the SSH greeting, which separates up, hung (connected but silent), and down. The watch also takes the health results for public hostnames that are health targets and the live reads for services and ports seen running that are meant to stay up (automatic and boot-start Windows services, KeepAlive launchd jobs, ports those services own by process id or program path, container ports, and ports behind a published Cloudflare route) or are set to `true` in `.scout-data/watch.json`. Counters for each target confirm an outage after 2 consecutive failures and date its start from the first one. A target with 3 separate failures within 30 minutes is marked flapping, service checks count once per 2-minute window, and incomplete reads never count. Outages are rows in the catalog's `outages` table, beside a `watch_state` table, and each confirmed one also raises a `machine-outage` or `service-outage` alert. The notifier sends a desktop notification and, when `SCOUT_DISCORD_WEBHOOK` is set, a Discord post for each outage and recovery. The hub writes `.scout-data/heartbeat.json` every 30 seconds and sends the same beat to the `relay-heartbeat` Worker (`packages/hub/src/relay.ts`). A failed send is dropped and logged once, and the file write never waits on it. A separate process, `packages/hub/src/watchdog.ts`, sends a notice when that file goes stale, and at startup the hub records a `monitor-gap` outage when the previous heartbeat is more than 5 minutes old.

**On-demand rules and Cresset.** `onDemandRule` in `packages/core/src/watch-file.ts` matches a row by machine plus port, name, or both, and `serviceObservations` in `packages/core/src/outages.ts` skips a matching row unless `items[key]` is true. The notifier in `packages/hub/src/notify.ts` hands each notice to the Cresset kit (`~/.cresset/cresset-notify.mjs`) when the `scout-notify` sender is in `both` or `cresset` mode. In `both` mode the hand-off comes after the other channels. In `cresset` mode it comes first, and the other channels run only if the kit does not report that Cresset took the post. `packages/hub/src/cresset-beat.ts` posts the five-minute heartbeat through the same kit. `cresset-beat.ts` never starts a beat while one is in flight, and it logs only the kind of an error because the error text can quote the command line.

## Resource meters

Metering has three layers. `packages/core/src/meters.ts` parses the script output and stores readings, `packages/ops/src/meters.ts` holds the scripts and runs the read cycle, and `packages/hub/src/meters.ts` runs the schedule. Each operating system has one fixed read-only script, run locally on the hub machine and over ssh for every other machine through the connection Scout already uses for it. The Windows script is pwsh with CIM counters, plus `nvidia-smi` when it exists. The macOS script uses `sysctl`, `vm_stat`, `top`, `df`, `netstat`, and `ps`, and the Linux script reads `/proc/meminfo`, `/proc/stat`, and `/proc/net/dev` and calls `df`, `ps`, and `nvidia-smi` when it exists. Copies of the scripts live in `tools/probes/windows/meters.ps1`, `tools/probes/macos/meters.sh`, and `tools/probes/linux/meters.sh`, and a test fails if a copy drifts from the script in `packages/ops/src/meters.ts`.

The schedule reads every 60 seconds, and every 10 seconds while the Resources page has asked for data in the last 30 seconds. Machines are read in parallel, one read at a time per machine, with a 45 second limit on each. A failed read leaves the machine's last reading in place and logs a line such as `meters bilbo       failed  (The meter read failed (exit 255).)`, and other machines are not affected. Windows OpenSSH sometimes exits with a crash status such as 3221226356 (0xC0000374) after the remote command has printed everything, so the reader accepts a crash-status exit when the command printed output and that output parses. Empty or cut-off output still counts as a failed read. Network rates come from the byte counters in two consecutive readings of the same machine and are blank for one reading after a reboot or counter reset. `--no-meters` on the hub command line turns metering off, and metering is also off when live reads are off.

Readings land in the catalog's `meter_samples` table (id, machine_id, at, data as JSON), which is created additively the next time the catalog opens. Samples older than 7 days are deleted when a new one lands, and each machine keeps at most 2000. `GET /api/resources` returns, for each machine, the newest reading with percentages, the five biggest users by processor and by memory (each named after the running service or open listener in the catalog that owns its pid, when there is one), and the last half hour of readings thinned to at most 60 points, plus `intervalSeconds`, the cadence in effect. Each call also moves the schedule to the 10 second cadence, and the endpoint sits behind the same Cloudflare Access gate as the rest of the hub API. The page is `packages/web/public/resources.js`, with its pure helpers in `resources-model.js` and styles in `resources.css`. It polls at the hub's cadence, stops while the browser tab is hidden, and marks a reading older than 150 seconds as stale.

Meter alerts run on top of the readings. `packages/core/src/meter-alerts.ts` holds the settings and their validation, the reader and writer for `.scout-data/meter-alerts.json`, and `MeterAlertTracker`. `HubMeterAlerts` in `packages/hub/src/meter-alerts.ts` runs after each meter cycle through the schedule's `afterCycle` hook in `packages/hub/src/meters.ts` and sends notices through the existing notifier, so they reach the same desktop notification and Discord webhook as outage notices. The file holds three rules, `disk`, `memory`, and `vram`, each with `enabled`, `pct` (50 to 100), and `minutes` (a whole number from 0 to 1440), and the defaults are 90 percent for 5 minutes, 92 percent for 10 minutes, and 95 percent for 10 minutes. A missing file means the defaults, and a malformed one means the defaults plus a warning in the page's Alerts section. The disk rule tracks every disk on every machine as its own alert, the memory rule tracks each machine, and the video memory rule tracks each graphics card with a video memory reading. An alert raises one high-severity notice once its meter has stayed at or over the threshold for the rule's minutes (0 raises on the first reading), and a reading under the threshold before then resets the count. It clears with one info notice when the meter falls to 5 points under the threshold or lower, and a dip inside that margin neither clears it nor restarts the count. Turning a rule off while one of its alerts is up sends one closing notice. Readings older than 150 seconds are skipped, so a machine that cannot be read raises and clears nothing. The tracker keeps its state in memory, so after a hub restart the count starts again and a meter still over its threshold alerts again after its minutes. `GET /api/resources/alerts` returns the settings, the notice channels, and the alerts that are up. `POST /api/resources/alerts` takes a body naming any of the three rules, such as `{"memory": {"pct": 88}}`, keeps the rest, and answers 400 with the field named when a value is out of range. Both sit behind the same Cloudflare Access gate as the rest of the hub API. The Alerts section of the page is in `packages/web/public/resources.js`, with helpers in `resources-model.js`, and the alerts are off whenever metering is off.

The Claude page lists the Claude Code sessions running on the hub machine. `ClaudeMonitor` in `packages/core/src/claude-sessions.ts` finds each session in the process table by the `--resume` or `--session-id` argument on a Claude command line, which is also the file name of the session's transcript under `~/.claude/projects`. The hub's process lister in `packages/hub/src/claude-processes.ts` runs `pwsh` with `Get-CimInstance Win32_Process` on Windows and `ps` elsewhere, and keeps only Claude command lines. For each session the monitor reads the last 256 KB of the transcript, or up to 2 MB when that holds no complete message, and decides the state from the tool calls that have no result yet. An unresolved `AskUserQuestion` or `ExitPlanMode` means the session is waiting on a person, any other unresolved tool call means it is running, and with none in flight the newest message decides. A session whose last message is its own text is idle, unless it left an unanswered question set in `~/.claude/state/pending-asks`, in which case it is waiting. The desktop app's session records in its `claude-code-sessions` folder tie a pending question set to its Claude Code session. Memory is the session process plus everything below it in the process tree. Sessions sort waiting first, then running, then idle, and the newest activity comes first inside each group. Reads share one result for 3 seconds, so several open pages cost one pass over the process table. `GET /api/claude` returns the sessions and the counts per state, answers 404 when the hub starts with `--no-claude`, and answers 503 with the reason when the process table cannot be read. It sits behind the same Cloudflare Access gate as the rest of the hub API. The page is `packages/web/public/claude.js`, with its helpers in `claude-model.js` and its styles in `claude.css`. It polls every 10 seconds, stops while the browser tab is hidden, and flags a running session that has written nothing for 15 minutes.

## Provenance flags

Flags are computed each time the API reads installs, services, and listeners, by pure functions over rows the catalog already holds plus the `project_git` table, and the flags themselves are never stored. Each one is a `{kind, label, evidence}` entry in the `flags` array of rows from `/api/installs`, `/api/installs/:id`, `/api/services`, and `/api/listeners`. Odd location matches install and executable paths against temp, Downloads, Desktop, the shared Public folder, and the Recycle Bin, and skips macOS package receipts because their path is a build prefix. No publisher applies to Windows uninstall entries that are not system components, and Not signed applies to appx packages with no signature. Mine matches a path under one of your projects, a homepage under one of your GitHub owners, or, for listeners and services, a port used by an approved or proposed launch recipe from one of your projects. At startup and every 6 hours the hub runs git with fixed arguments in each project folder on the hub machine (the same folders the recipe scanner reads) to get `remote.origin.url` and the last commit's author email and date. `project_git` stores the remote as host, owner, and repository only, with any credentials stripped from the URL first. A project is yours when its remote owner matches an owner in `.scout-data/mine.json`, ignoring case, or its last author email matches one of the emails there. `GET /api/provenance` returns that profile and each project with its remote, its author, and the reason it counts as yours, or null.

## The tray panel

`packages/tray` is a Tauri 2 app with a Rust shell and a UI of plain web components. It puts the Scout icon in the Windows system tray or the macOS menu bar, keeps the service token's secret in the system keychain, allows one running instance, and polls the hub every 30 seconds while the panel is closed and every 5 seconds while it is open. Every request carries a Cloudflare Access service token, and the hub admits one only when its Client ID is in `allowedServiceTokens` in `access.json` and the request is for `/api/tray` or a path under it, `GET /api/services/actions`, or `POST /api/services/actions/plan` or `/run`. Anything else gets 403.

`GET /api/tray` returns the rows the panel lists: the services and listeners the outage watch covers, plus stacks and approved launch recipes, with the hide rules and pins from `.scout-data/tray.json` applied. It sends an ETag and answers 304 when nothing changed. `GET` and `PUT /api/tray/rules` read and replace the rules, and `POST /api/tray/hide` adds one. The rules shape only this list and never what the outage watch checks. Start, stop, and restart from the panel go through the same plan, one-time token, and audit row as the page (see [Control: plan, token, audit](#control-plan-token-audit)).

Each machine in the `GET /api/tray` response carries a `meters` object with `ageSeconds`, `cpuPct`, `memPct`, `diskPct`, `diskMount`, `vramPct`, and `netBps` (download plus upload in bytes per second, which the panel does not show yet), or `null` when the hub has no reading, and stacks carry `meters: null`. `packages/core/src/tray.ts` computes it from the machine's newest `meter_samples` row with `trayMeters` in `packages/core/src/meters.ts`. `meterStrip` in `packages/tray/ui/model.js` turns it into the strip under the machine tabs: Processor, Memory, the busiest disk labeled with its mount, and the highest video memory among the machine's graphics cards, with the Resources page's tones (amber and "High" at 70 percent, red and "Very high" at 85 percent). A reading older than 150 seconds dims the strip and labels it as out of date for screen readers, and a machine the hub has not read yet gets no strip. `meter_lines` in `packages/tray/src-tauri/src/lib.rs` adds a line per machine with a reading to the tray tooltip, such as `Eru: 12% processor, 38% memory`, only while the hub is reachable, and drops whole lines that would push the tooltip past the 127-character limit of a Windows tooltip.

`packages/tray/src-tauri/src/autostart.rs` starts the tray at login and restarts it after a crash. The installed app registers it each time it starts, and a development build (a cargo debug build or `pnpm --filter @scout/tray dev`) never registers anything. On Windows it writes the task XML for a per-user scheduled task named "Scout Tray" that runs at logon without admin rights, never starts a second copy, and restarts every minute, up to 999 times, after a failed exit. Registering and removing the task runs `schtasks.exe` with no console window. On macOS it writes the plist for `~/Library/LaunchAgents/dev.neostryder.scout-tray.plist`, a LaunchAgent that runs at login, restarts the tray after any exit that is not clean with at least 10 seconds between starts, and loads at the next login. The "Start at login" item on the tray icon's right-click menu is checked by default and calls `set_autostart` in `packages/tray/src-tauri/src/lib.rs`. Unchecking it removes the task or LaunchAgent and saves `autostartDisabled: true` in `config.json` in the app's config folder, and checking it registers the entry again. Quit opens the panel on the "Quit Scout?" confirmation that `renderQuit` in `packages/tray/ui/panel.js` draws, where Keep it running has focus and Escape also keeps it running. Quit Scout calls `quit_app` in `lib.rs`, a clean exit that neither the task nor the LaunchAgent restarts. Unit tests cover the task XML and the plist, and an ignored Windows test registers the generated task under a probe name, reads it back, and removes it (`cargo test --lib -- --ignored the_scheduler`).

## Competitor watch page

The Competitors page is `packages/web/public/competitors.js`. The words for each status and run state live in `competitors-model.js`, and the layout lives in `competitors.css`. The page's code loads the first time it opens, the same way the Resources page does. `GET /api/competitors` supplies the rows, already ordered with a new version first. The page shows the name and organization, any flags, whether a newer version has shipped, the last analyzed version and date, the latest version, a newer prerelease when there is one, and the research run in ordinary words. A queued or claimed run older than 14 days is marked stale. The count in the navigation is how many rows are new.

Update posts to `POST /api/competitors/<id>/update` after a confirmation, and Check now posts to `POST /api/competitors/check`. Both send a JSON body, the same way the other page actions do. A missing registry answers `{ configured: false }`, and the page tells you to run the seed command. The page shows no dossier text and no absolute mirror path. Each row also says when the mirror was last synced, or the sync error in plain words, and a waiting line when the gate is holding the change. The research state says Auto-queued or Manual. The update confirmation says the pull ignores the usual wait, nothing is installed, and no research runs until a Claude session picks it up. Update rules opens a dialog over `GET` and `POST /api/competitors/gate`. A row with no repository shows what it watches in place of the mirror sync line, offers Watch a page through `POST /api/competitors/<id>/watch`, and keeps Update ready without a mirror. The same row offers Set repository through `POST /api/competitors/<id>/repo`, which builds the mirror path from the mirror root and a folder name and refuses until that folder is a git checkout, and Remove through `POST /api/competitors/<id>/remove` for a row with neither a repository nor a watch.

`scout_competitors` and `scout_competitor_queue` read through `listCompetitors` and `listCompetitorRuns`. The queue fills itself. A queued request includes `analysis`, which the hub computed ahead of time. The list and the queue include mirror sync, any pending gate, and the run's trigger. `scout_competitor_claim`, `scout_competitor_complete`, and `scout_competitor_fail` call `claimCompetitorRun`, `completeCompetitorRun`, and `failCompetitorRun`. Those three change the run's state in the catalog. They do not read or write files, repositories, or machines. The functions live in `packages/core/src/competitors.ts`. The list tool returns at most 200 rows.

## The MCP server and the command line

The `status`, `whois`, and `map` commands in `packages/cli/src/insight.ts` and the tools in `packages/mcp` read the catalog directly instead of calling the hub. `packages/ops/src/local.ts` builds the tray panel's read model from the local catalog and the rules files in `.scout-data` (`localTray`, `localStatus`, and `localMapInput`), so the CLI and the MCP server see the same rows as the panel. `packages/core/src/systems-map.ts` holds three pure functions over that data: `whoIs`, `statusSummary`, and `systemsMapMarkdown`.

`@scout/mcp` has no external dependencies and does not use the official MCP SDK, which keeps the repository's runtime dependency count at zero. `server.ts` is a small JSON-RPC 2.0 layer over standard input and output that handles `initialize`, `ping`, `tools/list`, and `tools/call`, and `tools.ts` defines the tools. Each tool call opens the catalog, answers, and closes it. `scout_start_service` goes through `ControlRunner` (plan, one-time token, run, wait) the same way the hub's action endpoints do (see [Control: plan, token, audit](#control-plan-token-audit)). `scout_plan_action` returns a plan without its token, and no tool runs a stop or a restart. `scout_competitor_claim`, `scout_competitor_complete`, and `scout_competitor_fail` change a research run's state and do not touch files, repositories, or machines. `scout_competitor_gate` and `scout_competitor_watch` rewrite the competitor registry file and nothing else.

## The hub machine

`configureHubMachine` makes the one machine with the `local` transport in `machines.json` the hub machine. Health probes, launch recipes, stacks, and Scout's own protected entry all ask core for its id instead of assuming a name.
