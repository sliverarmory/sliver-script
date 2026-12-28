# End-to-end tests

The E2E suite builds the native Sliver server from the repository's pinned
`sliver` submodule, starts that binary with isolated state, and uses its CLI to
create a direct-mTLS multiplayer operator profile on `127.0.0.1`. The compiled
`sliver-script` library authenticates with that profile and controls the real
server, a generated session implant, and a generated beacon implant.

All groups run sequentially in one stateful suite. This lets the expensive
listener and implant setup in group 03 feed the session and beacon groups while
keeping each area of client behavior independently identifiable in diagnostics.

| Group | Coverage |
| --- | --- |
| `00-connectivity` | Profile parsing, authenticated/idempotent client lifecycle, exact Sliver commit and native platform provenance, operator identity, event-stream state, and derived client join/leave events |
| `01-inventory` | Empty fresh-server session, beacon, and managed-job inventories through raw and convenience APIs |
| `02-chat` | Default-channel enrollment and part/rejoin, channel creation and optional-field updates, all message kinds and authenticated chat events, exclusive history/search pagination, private read markers, self-DMs, and away/presence state |
| `02-host-metrics` | Native server metric snapshots, source filtering, watch initialization and cancellation, and active-session clearing |
| `02-server-data` | Compiler, encoder, canary, and WireGuard-IP discovery; core/transform catalogs, planning, builder inventory, YAML profile validation and revision lifecycle; loot, credential, and website-content CRUD, including metadata-only updates and empty-file replacement |
| `03-listener-generation-callbacks` | Loopback mTLS listener start/job event, native session build execution and 10-second beacon profile execution, frozen record/artifact checks, regeneration/staging, real process launch, exact raw and derived callback events, target metadata, and build inventory |
| `04-session-core` | Session inventory, direct and interactive ping, rename/restore, and environment read/set/unset |
| `05-session-filesystem` | Working-directory changes, directory listing and globbing, upload/download ranges, recursive archives and grep, copy/move/timestamps/removal, and Unix permission/ownership calls |
| `06-session-process-network` | Interfaces, live TCP/UDP socket inventory, mounts, basic/full process inventory, synchronous/background execution, child tracking and termination, Linux memfiles, and Windows token/privilege/service reads plus isolated HKCU registry CRUD |
| `06-session-shell` | Native managed shell output and ordered writes, Unix PTY sizing and resize, Windows piped-shell resize rejection, natural exit, disconnect teardown, owned-child cleanup, and client reconnect |
| `07-beacon-core` | Beacon metadata and rename, direct and interactive queued pings, derived task-result events, 10-second reconfiguration, task cancellation, fetch, and history/count reconciliation |
| `08-beacon-filesystem` | Queued working-directory, mkdir, cd, upload/download, list, and recursive removal calls with completed-task verification |
| `09-beacon-process-network` | Queued process, interface, socket, and environment calls plus synchronous/background execution, child tracking, termination, and task-history verification |
| `10-beacon-session-transition` | Opening an mTLS session from the live beacon, callback correlation, ping/close, and confirmation that the beacon remains registered |
| `10-forwarding` | Stateful TCP port forwards carrying HTTP and multi-frame binary traffic, SOCKS5 no-auth and username/password negotiation with IPv4 and domain targets, and server-owned reverse port forwards carrying runner-hosted HTTP and binary traffic |
| `11-lifecycle-cleanup` | Session and beacon kill semantics, disconnect/job-stop events, process exit, beacon removal, generated-build deletion, listener stop, and terminal empty inventories |

Build coverage uses the catalog and neutral build API from the pinned upstream
revision. Group 02 resolves an exact core reference, plans a native executable,
and checks YAML profile validation, canonical import/export, idempotent imports,
revision updates, stale revision rejection, and deletion without compiling a
target. Group 03 executes the session request directly and the beacon request
through a saved YAML profile. It retrieves each immutable build record and
checks the artifact filename, byte count, SHA-256, and core provenance before
launching the existing loopback fixtures. Those fixtures use no transforms.

Beacon process inventory verifies the decoded list contains the fixture PID
when it fits the task-content budget. On a busy host where even the basic list
exceeds that budget, group 09 instead verifies the exact gRPC receive-limit
rejection and the completed `PsReq` task's identity and metadata. It does not
widen the channel limit or fetch the content through another channel.

`npm run build:e2e` compiles the package and all E2E consumers without starting
a server, building targets, or launching processes. Passing that command is a
type check; runtime evidence requires the suite command below.

Run the full suite from the repository root:

```sh
npm run test:e2e
```

The default `pinned` source mode requires the Sliver submodule to be clean and
requires its `HEAD` to match both the parent repository's staged gitlink and
`integration.lock.json`. When upgrading the pin, stage it with `git add sliver`
before testing; the source checkout must still be clean and match the lock.
For an intentional, uncommitted Sliver patch, a local
developer can opt into the fail-closed working-tree mode explicitly:

```sh
SLIVER_E2E_SLIVER_SOURCE=working-tree npm run test:e2e
```

Working-tree mode still requires the submodule `HEAD` to match both pins and
requires at least one non-ignored modification. It fingerprints the complete
binary/full-index tracked diff plus sorted untracked path, mode, and content
with SHA-256, keys compiler assets to that fingerprint, marks the built server
dirty, and verifies that the fingerprint has not changed after the build. The
digest and expected dirty state appear in authenticated-readiness output and
`summary.json`. This mode refuses to run when `CI=true` or
`GITHUB_ACTIONS=true`; hosted workflows leave it unset and therefore retain the
strict clean-pin check.

Select a comma-separated subset with `SLIVER_E2E_GROUPS`:

```sh
SLIVER_E2E_GROUPS=02-server-data,04-session-core npm run test:e2e
```

On PowerShell, set the same variable before invoking npm:

```powershell
$env:SLIVER_E2E_GROUPS = "02-server-data,04-session-core"
npm run test:e2e
```

Groups 04 through 11 depend on the live targets created by group 03. The outer
runner automatically adds `03-listener-generation-callbacks` when any of those
groups is selected, then runs the selected groups in numeric order. Groups 00
through 02 can run independently. An unknown group name fails before server
startup.

The first run may download Sliver's compiler assets and can take substantially
longer than a warm run. Cargo must be available on `PATH` to prepare the locked
Rust dependency archive embedded by the server, even when only Sliver core
fixtures are selected. The runner invokes upstream's `vendor-archive` utility,
which validates its cached archive against the source inputs before reusing it.
The asset stamp ties cached files to the exact Sliver
source identity and required Go version. In default mode, the harness rejects
non-ignored source changes in the submodule. Both modes reject a native
OS/architecture mismatch.

Set `SLIVER_E2E_RESULTS_DIR` to retain local diagnostics outside the temporary
test root:

```sh
SLIVER_E2E_RESULTS_DIR=e2e-results/local npm run test:e2e
```

Diagnostics include `summary.json`, `group-results.json`, `suite.log`, one log
per attempted group, captured daemon output, and the bounded Sliver log when it
exists. GitHub Actions uploads the platform result directory for 14 days even
when a group fails.

The suite confines server state, generated binaries, target homes, temporary
files, registry writes, and filesystem mutations to per-run fixtures. Implants
receive a minimal environment, use only loopback mTLS, and operate on sentinel-
guarded test trees; process termination targets only helper processes spawned by
the suite. The server and operator CLI also receive an allowlisted environment
so diagnostic logs do not inherit unrelated CI secrets. Generated binary bytes
are cleared after being written, and failure cleanup removes profiles, builds,
listeners, sessions, beacons, processes, and the temporary root.

The suite does not run screenshots, process dumps, service mutation, token
mutation, registry-hive export, injection, or arbitrary payload execution.
Interactive shell coverage uses bounded native fixture commands and verifies
cleanup of only the shell children it created. Forwarding coverage uses
deterministic, bounded loopback TCP
fixtures only. In particular, hosted CI does not install an RDP client, use RDP
credentials, or connect to port 3389; RDP interoperability is validated in the
separate Proxmox/GOAD range.

GitHub Actions runs the full suite with a recursive submodule checkout, Node.js
24.21.0/npm 11.19.0, and the Go version declared by `sliver/go.mod` on:

| Platform | Runner |
| --- | --- |
| `linux/amd64` | `ubuntu-24.04` |
| `windows/amd64` | `windows-2025` |
| `darwin/arm64` | `macos-15` |

### Known upstream blocker at the current pin

Native `darwin/arm64` validation against Sliver
`5c1b53c098f6eb07a2f7d7e0948edc12cf4d2232` fails in
`06-session-process-network`: the upstream netstat response omits the live
loopback TCP listener fixture. A focused rerun reproduces the omission. The
client sends the expected protocol, address-family, and listening flags; the
Darwin parser in `implant/sliver/source/netstat/netstat_darwin.go` has record
iteration, packed-layout, and state-filter defects requiring an upstream fix.
The submodule remains pinned to this master commit, and the fixture assertion
remains enforced. A passing package check or separate run of other groups must
not be reported as a passing full native suite.
