# Sliver Script

Sliver-script is a TypeScript/JavaScript client library for Sliver, it can be used to automate any operator interaction with Sliver. Sliver-script uses existing Sliver client configuration files and connects to servers using gRPC over Mutual-TLS. It also provides [RxJS](https://www.learnrxjs.io/) abstractions for easy interactions with real-time components.

This library targets modern Sliver protobuf/gRPC APIs and provides a strongly-typed TypeScript-first client.

[![Build Check](https://github.com/sliverarmory/sliver-script/actions/workflows/build-check.yml/badge.svg)](https://github.com/sliverarmory/sliver-script/actions/workflows/build-check.yml)
[![Sliver End-to-End](https://github.com/sliverarmory/sliver-script/actions/workflows/e2e.yml/badge.svg)](https://github.com/sliverarmory/sliver-script/actions/workflows/e2e.yml)
[![npm version](https://img.shields.io/npm/v/sliver-script.svg)](https://www.npmjs.com/package/sliver-script)
[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](https://www.gnu.org/licenses/gpl-3.0)

The standalone package lineage and generic adaptations are pinned in `integration.lock.json`. The canonical Sliver/protobuf source and generated artifacts are pinned in `protobuf.lock.json`, which the integration lock cross-references. Both locks describe only this package and its upstream protocol inputs. The package exposes explicit typed convenience methods and no method-name/request-object dispatcher. For compatibility it still exports the generated `rpcpb` namespace and the existing statically typed `SliverClient.rpc` getter; trusted applications must impose their own narrower capability boundary.

### Install

Node v24 or later is required for this package, and it can be installed via npm:

`npm install sliver-script`

### End-to-end tests

`npm run test:e2e` compiles the server from the pinned Sliver submodule, creates
an isolated multiplayer profile with the server CLI, starts the native server,
and runs the grouped TypeScript client tests against it. GitHub Actions runs the
same path on Linux/amd64, Windows/amd64, and macOS/arm64. See
[`e2e/README.md`](e2e/README.md) for the implemented groups and expansion plan.

### Operator transport

Operator connections use direct mTLS. Configurations containing a WireGuard operator profile are rejected before credentials or channels are created. WireGuard listener and implant C2 APIs remain available.

### Cancellation and deadlines

Existing numeric timeout arguments remain supported. Convenience RPCs, `connect`,
and shell startup also accept `{ timeoutSeconds, signal }` in the same argument
position. Omitting `timeoutSeconds` preserves the method's default; zero disables
the local deadline while still allowing cancellation. `OperationAbortedError`
and `OperationTimeoutError` distinguish caller cancellation from deadline expiry.
Shell startup shares one deadline across tunnel creation, the server's bind
acknowledgement, and shell creation. Cancellation stops waiting and requests
transport cancellation; it does not undo a remote operation already accepted.

```typescript
const controller = new AbortController()
const sessions = await client.getSessions({ timeoutSeconds: 15, signal: controller.signal })
```

### Typed beacon tasks

Existing beacon commands keep their queued-response return values. Attach a
typed handle using the task ID and the generated response codec:

```typescript
import { sliverpb } from "sliver-script"

const queued = await client.pingBeacon(beaconId, 42)
const task = client.beaconTask(queued.Response!.TaskID, sliverpb.Ping, { beaconId })
const result = await task.wait({ timeoutSeconds: 120, signal: controller.signal })
console.log(result.Nonce)
const metadata = await task.status()
```

`wait()` uses events and polling, checks task identity and target errors, and
supports repeated waits or attachment to a persisted ID. A handle created through
`SliverClient.beaconTask` resolves the current channel after reconnect. Canceling
a wait leaves the remote task queued; `task.cancel()` explicitly requests server
cancellation. `InteractiveBeacon.beaconTask` binds the expected beacon ID, and
the existing `lsTask()` handle also exposes `status()` and `cancel()`. Decoded task
responses retain the existing 64 KiB limit.

### Builds, cores, transforms, and profiles

The client targets Sliver's build pipeline at commit
[`c3b2a99293321c73293d9be877e7ff89d016b3f3`](https://github.com/BishopFox/sliver/commit/c3b2a99293321c73293d9be877e7ff89d016b3f3).
Requests use the generated `clientpb` field names. Partial request objects are
accepted and protobuf defaults are filled automatically; responses retain every
field, including artifact history, worker selection, migration errors, and
64-bit integers as decimal strings.

| Methods | Purpose |
| --- | --- |
| `listBuildSpecs(query)`, `getBuildSpec(kind, ref)` | Discover cores and transforms, exact versions/digests, capabilities, and provider availability. |
| `planBuild(request)`, `executeBuild(request)` | Resolve or execute a core with ordered transforms, typed options, provider selection, and per-build inputs. |
| `getBuildRecord(id)`, `getBuildArtifact(id)` | Retrieve the recorded plan, step results, revisions, and current artifact bytes with metadata. |
| `listBuildProfiles()`, `getBuildProfile(name)` | Read canonical server-owned YAML profiles, including legacy migration diagnostics. |
| `validateBuildProfile(yaml)`, `importBuildProfile(yaml)`, `deleteBuildProfile(name)` | Validate without saving, import a revision, or remove a profile. YAML is limited to 1 MiB. |
| `executeProfileBuild(request)` | Execute a saved profile with supported per-build overrides. |
| `builders()`, `registerBuilder(request, options)` | Inspect worker capabilities/status or open a worker registration stream. |
| `updateBuilderStatus(report)`, `getBuilderStep(ref)`, `submitBuilderStep(result)` | Report worker capacity and exchange assigned steps/results. |

```typescript
import { buildOption, clientpb } from "sliver-script"

const { Specs: cores } = await client.listBuildSpecs({
  Kind: clientpb.BuildSpecKind.BUILD_SPEC_CORE,
  Availability: clientpb.BuildSpecAvailability.BUILD_SPEC_AVAILABLE,
})
const { Specs: transforms } = await client.listBuildSpecs({
  Kind: clientpb.BuildSpecKind.BUILD_SPEC_TRANSFORM,
})
// Encode option values declared by the chosen spec without hand-writing JSON bytes.
const option = buildOption("example-option", { enabled: true, count: 0 })
```

`BuildRequest` exposes `Core`, `CoreOutput`, `CoreOptions`, ordered `Transforms`,
`Target`, `Mode`, `Format`, `C2`, `IncludeProtocols`, `C2Settings`,
`BeaconSettings`, `Provider`, and `Inputs`. Spec references identify immutable
definitions using `Name`, `Version`, and `Digest`. The server resolves and
validates the selected route; the client does not maintain a separate catalog
of supported formats or transforms. Per-build input bytes are omitted from
returned plans. Profile revisions are distinct from immutable spec versions.

`executeBuild()` and `executeProfileBuild()` wait for execution to finish. Check
the returned record's `State` and `Failure`: a failed build can resolve normally
with a failed record. There is no early build ID or progress stream. Build
execution, `generate()`, and `generateStage()` have no local deadline by default;
other unary methods default to 30 seconds. All accept a final timeout or
`{ timeoutSeconds, signal }`. Cancellation requests transport cancellation and
does not guarantee rollback of work already accepted by the server.

Build requests and artifact transfers use a dedicated channel capped at 514 MiB
per message, allowing upstream's 512 MiB worker artifact plus framing. Catalog,
record, profile, and worker inventories retain their smaller message budgets.
`getBuildArtifact()` returns the current artifact revision; compare its metadata
with a freshly fetched record when checking a downloaded artifact.

`registerBuilder()` returns a single-use async iterable. Supply a fresh random
32-byte `SessionToken` with immutable spec YAML, references, capabilities, and
status. Iteration opens the registration; keep it open while handling
`builder-ready` and `build-step-assigned` events. An assignment event's `Data`
contains `builderName:assignmentID`. Pass that assignment ID, builder name, and
token to the step RPCs. Breaking iteration, aborting, or disconnecting closes
the registration. The client clears its token copy when the stream closes;
the caller owns the original. Set `hostMetrics: true` and
`onHostMetricsRegistration: (id) => { ... }` to negotiate metrics reporting
without using the raw RPC client. Worker executors themselves remain the
application's responsibility.

This upgrade intentionally changes the convenience API:

- `generate({ Config, Name, SpoofMetadata, RetainWorkspace, BuildRequest })`
  replaces `generateImplant(config, name)` and the file-only `generate(config)`.
  It returns the complete `Generate` response, including `WorkspacePath`.
- `regenerate(name)` returns the complete response and replaces
  `regenerateImplant(name)` and the old file-only result.
- YAML profile methods replace `implantProfiles`, `saveImplantProfile`, and
  `deleteImplantProfile`.
- Upstream removed `GenerateExternal`, `GenerateExternalSaveBuild`,
  `GenerateExternalGetBuildConfig`, `BuilderTrigger`, `ImplantConfig.TemplateName`,
  and `Builder.Templates`; they are absent from the new generated bindings.

`getCompiler`, build inventory/deletion/staging, and the upstream generation
RPCs remain available. The generated `rpcpb` namespace still exposes any legacy
RPCs retained by upstream, but new application code should use the build and
YAML profile methods above.

### Host metrics and active operators

`getHostMetrics()` returns a snapshot of the server, builders, and crackstations.
`watchHostMetrics()` yields an initial snapshot followed by changes; apply both
`Sources` and `RemovedSourceIDs` to maintain an inventory. Optional metric fields
remain `undefined` when unavailable, and 64-bit counters and timestamps remain
strings.

```typescript
import { hostmetricspb } from "sliver-script"

const query = { kinds: [hostmetricspb.HostMetricsKind.SERVER], includeHistory: true }
const snapshot = await client.getHostMetrics(query)
const stop = new AbortController()
for await (const update of client.watchHostMetrics(query, { signal: stop.signal })) {
  console.log(update)
  break // Cancels the watch; stop.abort() or disconnect() also cancels it.
}

await client.setActiveSession(sessionId)
console.log((await client.sessions())[0].ActiveOperators)
await client.setActiveSession("") // Clear this operator's active session.
```

Watch and report streams accept `signal` and `timeoutSeconds` (zero, the default,
means no deadline). `reportHostMetrics(registrationId, readings, options)` sends
an async iterable of `hostmetricspb.HostMetricsReading` values for an existing
builder or crackstation registration. Negotiate that registration using the
exported `HOST_METRICS_CAPABILITY_HEADER` with value `v1` on the generated
`rpc.builderRegister` or `rpc.crackstationRegister` call, then read
`HOST_METRICS_REGISTRATION_HEADER` from its response headers. Keep that
registration stream open while reporting. The server validates ownership and
permissions. Sample producers should observe the same cancellation signal to
stop their own pending I/O; the client requests iterator closure on cancellation.

Website upload calls can replace stored content with an empty file by passing
`clientpb.WebContent.create({ Path: path, Content: Buffer.alloc(0), ReplaceContent: true })`
to `websiteAddContent()`. An empty payload without `ReplaceContent` preserves
existing bytes during metadata updates.

### Stateful forwarding

The client provides stateful TCP port-forward, reverse-port-forward, and SOCKS5
handles. Local port forwards and SOCKS5 listeners are owned by the
`SliverClient` and close when it disconnects. Reverse port forwards are owned by
the teamserver: their handles become `detached` on disconnect and reconcile with
the authoritative server inventory after the client reconnects.

```typescript
const portForward = await client.startPortForward(sessionId, {
  bind: { host: "127.0.0.1", port: 0 }, // zero selects a free local port
  target: { host: "intranet.example", port: 443 },
})

const socks = await client.startSocks5Proxy(sessionId, {
  bind: { host: "127.0.0.1", port: 0 },
  authentication: { username: "operator", password: process.env.SOCKS_PASSWORD! },
})

const reverse = await client.startReversePortForward(sessionId, {
  bind: { host: "127.0.0.1", port: 8080 }, // opened by the implant
  target: { host: "127.0.0.1", port: 3000 }, // opened by the teamserver
})

portForward.connection$.subscribe((connection) => {
  console.log(connection.status, connection.bytesToTarget, connection.bytesFromTarget)
})

await Promise.all([portForward.close(), socks.close(), reverse.close()])
```

Local listeners expose their actual bound address, immutable state snapshots,
state and per-connection observables, bounded connection/buffer controls, and
idempotent `close()`. Use `listPortForwards()` / `stopPortForward(id)` and
`listSocks5Proxies()` / `stopSocks5Proxy(id)` for client-owned inventory. Use
`listReversePortForwards()` / `stopReversePortForward()` for server-owned
inventory, including safe cleanup of legacy listeners whose target metadata is
not trusted. Sliver's generic forwarding protocol currently supports TCP; the
application traffic carried over it can be HTTP, RDP, or any other TCP protocol.
`tunnelStreamState$` reports `idle`, `connecting`, `connected`, `failed`, and
`stopped`, with a stream generation number. After a tunnel transport failure,
existing tunnels fail and a new tunnel starts a fresh stream lazily. Old data is
never replayed. `isConnected` continues to describe the control connection.
Tunnel identities are retained to reject stale handles, bounded to 65,536 IDs
per connection; reaching that limit requires disconnecting and reconnecting.
These tunnels use full-close TCP semantics: a local FIN retires both directions,
so protocols that send a delayed response only after the client half-closes are
not supported. A SOCKS connection's `open` event means its Sliver lifecycle
stream is established; SOCKS authentication and the target `CONNECT` exchange
still occur afterward. Authentication and `CONNECT` rejections are returned in
the SOCKS wire replies and follow the ordinary connection-close lifecycle; the
handle does not parse these negotiation results. A `protocol-error` event means
malformed Sliver SOCKS framing, such as invalid sequence or acknowledgement data.

### Operator chat

The client exposes all chat RPCs as explicit `chat*` methods, and `chat$` emits
typed `chatpb.ChatEvent` values from the existing authenticated event stream.
Call `chatOpen()` explicitly to attempt one-time enrollment in `#default`;
connecting alone does not change chat membership.

```typescript
import { chatpb } from "sliver-script"

const opened = await client.chatOpen()
const channel = opened.DefaultChannel ?? await client.chatCreateChannel("#operations", {
  topic: "Operator coordination",
  inviteOnly: true,
})
const target = { channelId: channel.ID }
const subscription = client.chat$.subscribe((event) => console.log(event))

await client.chatSendMessage(target, "Ready")
await client.chatSendMessage({ operatorName: "Alice" }, "Checking in", chatpb.ChatMessageKind.CHAT_MESSAGE_KIND_NOTICE)
const page = await client.chatGetHistory(target, { limit: 50 })
if (page.Events.length > 0) {
  await client.chatMarkRead(target, page.Events[page.Events.length - 1].ID)
}
const matches = await client.chatSearch("Ready", { target, limit: 50 })
subscription.unsubscribe()
```

Channel methods cover create/list/get/update/join/part, invitations, member roles
(including ownership transfer), kicks, bans, unbans, and ban lists.
`chatSendMessage()` supports messages, notices, and actions for channels or DMs.
`chatListDMs()`, `chatSetAway()`, and `chatGetPresence()` cover conversations and
presence. Operator names retain exact certificate-name case. Responses preserve
pagination and private read-state fields; IDs, unread counts, and Unix-millisecond
timestamps remain decimal strings. Page limits default on the server and are
capped at 200. Channel updates distinguish omitted settings from explicit `false`,
`0`, or empty topic text.

Live delivery is advisory. After an event-stream interruption, refresh channel
state and use `chatGetHistory()` with the last durable event ID as `afterId` to
recover missed events. History pages are chronological; `HasMore` indicates
another page. Channel and DM listings use `NextName`; search uses `NextBeforeID`.
Private read-state events have ID `"0"` and must not advance a history cursor.
All chat methods accept a final whole-second timeout or `{ timeoutSeconds, signal }`, defaulting to 30 seconds.

### Reproducible protobuf generation

The Sliver commit and generator versions for `src/pb` are pinned in `protobuf.lock.json`. The generator reads only the pinned `sliver` submodule; it never selects a neighboring checkout.

From a Git source checkout, install protoc 35.1 after `npm ci`, initialize the pinned submodule, and run:

```sh
git submodule update --init --recursive
npm run protobuf:check
```

`npm run protobuf:generate` rewrites the checked-in protobuf modules only after the source commit, source tree, input hashes, descriptor hash, generator version, and generated byte hashes all match `protobuf.lock.json`.

That command is restorative, not an upgrade command. Advancing Sliver, protoc, or ts-proto requires a deliberate maintainer review that regenerates and updates every source, descriptor, and output hash in the lock together.

The npm tarball carries those generated TypeScript modules and their provenance lock, but deliberately excludes the Sliver submodule and therefore is not a self-contained protobuf regeneration checkout.

Before preparing a package, run `npm run audit:all` and `npm run verify`. Verification audits the exact packed runtime dependency graph, then executes unit tests, protobuf checks, a clean TypeScript build, `npm pack --dry-run`, and CommonJS, ESM, and TypeScript NodeNext smoke tests against the packed tarball in a temporary consumer. The packed tarball includes the TypeScript source and locked protobuf provenance in addition to compiled JavaScript and declarations.

### Publishing releases

Pushing a version tag such as `v2.0.0` starts the npm publishing workflow. Both
Build Check and the full native E2E matrix must pass for that commit before the
validated tarball can be published. Stable versions use npm's `latest` channel;
prereleases such as `v2.0.0-rc.1` use `next`.

The workflow also supports a manual dry-run before creating a tag. See
[`RELEASING.md`](https://github.com/sliverarmory/sliver-script/blob/master/RELEASING.md)
for npm trusted publisher setup, dry-runs, release steps, and retry behavior.


### TypeScript Example

#### Basic

```typescript
import { SliverClient, ParseConfigFile } from 'sliver-script'

(async function() {
    
    const config = await ParseConfigFile('./localhost.cfg')
    const client = new SliverClient(config)

    await client.connect()

    const version = await client.getVersion()
    console.log(version)

    const sessions = await client.sessions()
    console.log(`Sessions: ${sessions.length}`)

    await client.disconnect()

})()
```

#### Monitor Events in Real-time

```typescript
import { SliverClient, ParseConfigFile } from 'sliver-script'

(async function() {

    const config = await ParseConfigFile('./localhost.cfg')

    const client = new SliverClient(config)
    await client.connect()
    client.event$.subscribe((event) => {
        console.log(event)
    })

})()
```

#### Automatically Interact with New Sessions

```typescript
import { SliverClient, ParseConfigFile } from 'sliver-script'


(async function() {

    const config = await ParseConfigFile('./localhost.cfg')
    const client = new SliverClient(config);
    await client.connect()

    console.log('Waiting for new sessions ...')
    client.session$.subscribe(async (event) => {
        console.log(`New session #${event.Session.ID}!`)
        const session = client.interactSession(event.Session.ID)
        const ls = await session.ls('.')
        console.log(`Path: ${ls.Path}`)
        ls.Files.forEach(file => {
            console.log(`Name: ${file.Name} (Size: ${file.Size})`)
        })
    })

})()
```

### JavaScript Example

```javascript
const sliver = require('sliver-script');

;(async function() {

    const config = await sliver.ParseConfigFile('./localhost.cfg')
    const client = new sliver.SliverClient(config)
    await client.connect()

    console.log('Waiting for new sessions ...')

    client.session$.subscribe(async (event) => {

        console.log(`New session #${event.Session.ID}!`)

        const session = client.interactSession(event.Session.ID)
        const ls = await session.ls('.')
        console.log(`Path: ${ls.Path}`)
        ls.Files.forEach(file => {
            console.log(`Name: ${file.Name} (Size: ${file.Size})`)
        })
        
    })

})()
```
