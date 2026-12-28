import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import type { clientpb as ClientPB } from "../../lib";
import type { E2ESuiteContext, ImplantMode } from "../context";
import { waitForLoopbackTCP } from "../context";
import { nativeBuildProfileYAML, nativeBuildRequest } from "../build";

const sliverScript = require("../../../lib") as typeof import("../../lib");
const { clientpb } = sliverScript;

export const name = "03-listener-generation-callbacks";

const generationTimeoutSeconds = 45 * 60;

export async function run(context: E2ESuiteContext): Promise<void> {
  const { client, environment } = context;
  const port = await context.allocateLoopbackPort();
  const cursor = context.eventCursor();
  const derivedJobEvents: ClientPB.Event[] = [];
  const jobSubscription = client.job$.subscribe((event) => derivedJobEvents.push(event));
  let listener: ClientPB.ListenerJob | undefined;
  try {
    listener = await client.startMTLSListener("127.0.0.1", port, 30);
    assert.ok(Number.isSafeInteger(listener.JobID) && listener.JobID > 0, "mTLS listener job ID");
    context.listener = {
      jobId: listener.JobID,
      port,
      c2Url: `mtls://127.0.0.1:${port}`,
    };

    await Promise.all([
      waitForLoopbackTCP(port),
      context.waitForEvent(
        cursor,
        (event) => event.EventType === "job-started" && event.Job?.ID === listener?.JobID,
        30_000,
        "mTLS listener job-started event",
      ),
    ]);
  } finally {
    jobSubscription.unsubscribe();
  }
  assert.ok(listener, "mTLS listener response");
  assert.ok(
    derivedJobEvents.some((event) => event.EventType === "job-started" && event.Job?.ID === listener.JobID),
    "derived job observable must emit the mTLS start event",
  );
  const jobs = await client.jobs();
  const listedJob = jobs.find((job) => job.ID === listener.JobID);
  assert.ok(listedJob, "job inventory must contain the mTLS listener");
  assert.equal(listedJob.Name.trim().toLowerCase(), "mtls", "mTLS listener inventory name");
  assert.equal(listedJob.Protocol.trim().toLowerCase(), "tcp", "mTLS listener inventory protocol");
  assert.equal(listedJob.Port, port, "mTLS listener inventory port");

  const sessionName = "sliverscripte2esession";
  const builtSession = await buildFixture(context, "session", sessionName);
  const sessionDigest = builtSession.record.FinalArtifact!.SHA256;
  const derivedSessionEvents: ClientPB.Event[] = [];
  const sessionSubscription = client.session$.subscribe((event) => derivedSessionEvents.push(event));
  let session;
  try {
    session = await context.launchBuiltImplant("session", builtSession.record, builtSession.artifact);
  } finally {
    sessionSubscription.unsubscribe();
  }
  assert.ok(session.session?.ID, "session callback must populate the shared fixture");
  assert.ok(
    derivedSessionEvents.some((event) => event.EventType === "session-connected"
      && event.Session?.ID === session.session?.ID),
    "derived session observable must emit the exact callback",
  );

  const regenerated = await client.regenerate(session.buildName, 120);
  try {
    assert.equal(regenerated.ImplantName, session.buildName, "regenerated implant name");
    assert.equal(regenerated.ImplantBuildID, session.buildId, "regenerated implant build ID");
    assert.ok(regenerated.File, "regenerated implant file");
    assert.equal(
      createHash("sha256").update(regenerated.File.Data).digest("hex"),
      sessionDigest,
      "regenerated implant bytes",
    );
  } finally {
    regenerated.File?.Data.fill(0);
  }

  const beaconName = "sliverscripte2ebeacon";
  const builtBeacon = await buildFixture(context, "beacon", beaconName);
  const derivedBeaconEvents: ClientPB.Event[] = [];
  const beaconSubscription = client.beacon$.subscribe((event) => derivedBeaconEvents.push(event));
  let beacon;
  try {
    beacon = await context.launchBuiltImplant("beacon", builtBeacon.record, builtBeacon.artifact);
  } finally {
    beaconSubscription.unsubscribe();
  }
  assert.ok(beacon.beacon?.ID, "beacon callback must populate the shared fixture");
  assert.ok(
    derivedBeaconEvents.some((event) => {
      try {
        return clientpb.Beacon.decode(event.Data).ID === beacon.beacon?.ID;
      } catch {
        return false;
      }
    }),
    "derived beacon observable must emit the exact callback",
  );

  const builds = await client.implantBuilds(30);
  assert.equal(builds.Configs[session.buildName]?.IsBeacon, false, "session build inventory mode");
  assert.equal(builds.Configs[beacon.buildName]?.IsBeacon, true, "beacon build inventory mode");
  assert.equal(builds.Configs[session.buildName]?.GOOS, environment.expectedOS, "session build operating system");
  assert.equal(builds.Configs[beacon.buildName]?.GOARCH, environment.expectedArch, "beacon build architecture");
  assert.deepEqual(builds.CoreSpecs[session.buildName], builtSession.record.Plan?.Steps[0]?.Spec, "session core provenance");
  assert.deepEqual(builds.CoreSpecs[beacon.buildName], builtBeacon.record.Plan?.Steps[0]?.Spec, "beacon core provenance");

  try {
    await client.stageImplantBuild([session.buildName, beacon.buildName], 30);
    const staged = await client.implantBuilds(30);
    assert.equal(staged.staged[session.buildName], true, "session build staged state");
    assert.equal(staged.staged[beacon.buildName], true, "beacon build staged state");
  } finally {
    await client.stageImplantBuild([], 30);
  }
  const unstaged = await client.implantBuilds(30);
  assert.equal(unstaged.staged[session.buildName] ?? false, false, "session build unstaged state");
  assert.equal(unstaged.staged[beacon.buildName] ?? false, false, "beacon build unstaged state");
}

async function buildFixture(
  context: E2ESuiteContext,
  mode: ImplantMode,
  buildName: string,
): Promise<{ record: ClientPB.BuildRecord; artifact: ClientPB.BuildArtifactResponse }> {
  const { client } = context;
  assert.ok(context.listener, "listener fixture");
  const core = await client.getBuildSpec(clientpb.BuildSpecKind.BUILD_SPEC_CORE, { Name: "builtin/sliver" }, 30);
  assert.ok(core.Ref, "installed Sliver core reference");
  const request = nativeBuildRequest(context, buildName, mode, context.listener.c2Url, core.Ref);
  const plan = await client.planBuild(request, 30);
  assert.equal(plan.FinalArtifact?.Kind, "executable", "fixture final artifact kind");
  assert.equal(plan.Steps.length, 1, "fixture only uses the core step");
  context.buildNames.add(buildName);

  let record: ClientPB.BuildRecord;
  if (mode === "beacon") {
    const profileName = `${buildName}profile`;
    await client.importBuildProfile(nativeBuildProfileYAML(profileName, 1, plan), 30);
    context.profileNames.add(profileName);
    try {
      record = await client.executeProfileBuild({ Name: profileName, BuildName: buildName }, generationTimeoutSeconds);
    } finally {
      await client.deleteBuildProfile(profileName, 30);
      context.profileNames.delete(profileName);
    }
  } else {
    record = await client.executeBuild(request, generationTimeoutSeconds);
  }

  assert.equal(record.State, clientpb.BuildRecordState.BUILD_RECORD_SUCCEEDED, `build failed: ${record.Failure?.Message ?? "unknown"}`);
  assert.ok(record.ID, "completed build record ID");
  assert.equal(record.Plan?.Request?.Name, buildName, "completed build name");
  assert.deepEqual(record.Plan?.Steps[0]?.Spec, core.Ref, "completed build core provenance");
  assert.ok(record.FinalArtifact, "completed build metadata");
  const persisted = await client.getBuildRecord(record.ID, 30);
  assert.deepEqual(persisted, record, "persisted immutable build record");
  const artifact = await client.getBuildArtifact(record.ID, 120);
  assert.ok(artifact.File && artifact.Metadata, "completed build artifact");
  assert.deepEqual(artifact.Metadata, record.FinalArtifact, "artifact metadata matches the frozen record");
  assert.equal(artifact.File.Name, record.FinalArtifact.FileName, "artifact filename");
  assert.equal(artifact.Metadata.SizeBytes, String(artifact.File.Data.length), "artifact size");
  assert.equal(createHash("sha256").update(artifact.File.Data).digest("hex"), artifact.Metadata.SHA256, "artifact checksum");
  return { record, artifact };
}
