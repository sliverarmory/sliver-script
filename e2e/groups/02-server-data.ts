import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isIP } from "node:net";

import type { clientpb as ClientPB } from "../../lib";

import type { E2ESuiteContext } from "../context";
import { nativeBuildProfileYAML, nativeBuildRequest } from "../build";

// This module is emitted below e2e/dist/groups, so its runtime package path
// differs from the source-level path used for declaration checking.
const sliverScript = require("../../../lib") as typeof import("../../lib");
const { clientpb, commonpb } = sliverScript;

export const name = "02-server-data";

const RPC_TIMEOUT_SECONDS = 30;

export async function run(context: E2ESuiteContext): Promise<void> {
  await verifyCompiler(context);
  await verifyServerInventories(context);

  const suffix = `${process.pid}${Date.now().toString(36)}`;
  await verifyProfileLifecycle(context, `sliverscripte2eprofile${suffix}`);
  await verifyLootLifecycle(context, `sliver-script-e2e-loot-${suffix}`);
  await verifyCredentialLifecycle(context, suffix);
  await verifyWebsiteLifecycle(context, `sliver-script-e2e-site-${suffix}`);
}

async function verifyServerInventories(context: E2ESuiteContext): Promise<void> {
  const canaries = await context.client.canaries(RPC_TIMEOUT_SECONDS);
  assert.ok(Array.isArray(canaries.Canaries), "DNS canary inventory must contain an array");
  assert.deepEqual(canaries.Canaries, [], "fresh server DNS canary inventory");

  const encoders = await context.client.getShellcodeEncoderMap(RPC_TIMEOUT_SECONDS);
  const architectures = Object.entries(encoders.Encoders);
  assert.ok(architectures.length > 0, "shellcode encoder map must advertise at least one architecture");
  for (const [architecture, encoderMap] of architectures) {
    assert.ok(architecture.trim(), "shellcode encoder architecture");
    assert.ok(Object.keys(encoderMap.Encoders).length > 0, `${architecture} shellcode encoders`);
    for (const name of Object.keys(encoderMap.Encoders)) {
      assert.ok(encoderMap.Descriptions[name]?.trim(), `${architecture}/${name} encoder description`);
    }
  }

  const uniqueIP = await context.client.generateUniqueIP(RPC_TIMEOUT_SECONDS);
  assert.equal(isIP(uniqueIP.IP), 4, "generated WireGuard peer address must be IPv4");
}

async function verifyCompiler(context: E2ESuiteContext): Promise<void> {
  const compiler: ClientPB.Compiler = await context.client.getCompiler(RPC_TIMEOUT_SECONDS);

  assert.equal(compiler.GOOS, context.environment.expectedOS, "compiler operating system");
  assert.equal(compiler.GOARCH, context.environment.expectedArch, "compiler architecture");
  assert.ok(Array.isArray(compiler.Targets), "compiler targets must be an array");
  assert.ok(Array.isArray(compiler.CrossCompilers), "cross compilers must be an array");
  assert.ok(Array.isArray(compiler.UnsupportedTargets), "unsupported targets must be an array");
  assert.ok(
    compiler.Targets.some((target) =>
      target.GOOS === context.environment.expectedOS
      && target.GOARCH === context.environment.expectedArch
      && target.Format === clientpb.OutputFormat.EXECUTABLE
    ),
    "compiler must advertise the native executable target",
  );
}

async function verifyProfileLifecycle(
  context: E2ESuiteContext,
  profileName: string,
): Promise<void> {
  const { client } = context;
  const query = {
    Kind: clientpb.BuildSpecKind.BUILD_SPEC_CORE,
    Name: "builtin/sliver",
    TargetGOOS: context.environment.expectedOS,
    TargetGOARCH: context.environment.expectedArch,
    Availability: clientpb.BuildSpecAvailability.BUILD_SPEC_AVAILABLE,
  };
  const catalog = await client.listBuildSpecs(query, RPC_TIMEOUT_SECONDS);
  const listedCore = catalog.Specs.find((spec) => spec.Ref?.Name === "builtin/sliver");
  assert.ok(listedCore?.Ref, "installed Sliver core must support the native target");
  assert.match(listedCore.Ref.Digest, /^sha256:[0-9a-f]{64}$/, "immutable core digest");
  const core = await client.getBuildSpec(query.Kind, listedCore.Ref, RPC_TIMEOUT_SECONDS);
  assert.deepEqual(core.Ref, listedCore.Ref, "exact core lookup");
  assert.ok(core.YAML.length > 0, "core definition YAML");

  const transforms = await client.listBuildSpecs(
    { Kind: clientpb.BuildSpecKind.BUILD_SPEC_TRANSFORM }, RPC_TIMEOUT_SECONDS,
  );
  assert.ok(transforms.Specs.length > 0, "transform catalog inventory");
  assert.ok(transforms.Specs.every((spec) => spec.Kind === clientpb.BuildSpecKind.BUILD_SPEC_TRANSFORM));
  const builders = await client.builders(RPC_TIMEOUT_SECONDS);
  assert.ok(Array.isArray(builders.Builders), "builder inventory");

  const request = nativeBuildRequest(context, profileName, "session", "mtls://127.0.0.1:65534", listedCore.Ref);
  const plan = await client.planBuild(request, RPC_TIMEOUT_SECONDS);
  assert.match(plan.PlanSHA256, /^[0-9a-f]{64}$/, "plan digest");
  assert.deepEqual(plan.Steps[0]?.Spec, listedCore.Ref, "planned immutable core");
  assert.equal(plan.FinalArtifact?.Kind, "executable", "planned final artifact");
  assert.deepEqual(plan.Request?.Inputs, [], "plan contains no per-build input bytes");

  const yaml = nativeBuildProfileYAML(profileName, 1, plan);
  const validated = await client.validateBuildProfile(yaml, RPC_TIMEOUT_SECONDS);
  assert.equal(validated.Name, profileName, "validated profile name");
  assert.equal(validated.Revision, "1", "validated profile revision");
  assert.deepEqual(validated.FinalArtifact, plan.FinalArtifact, "profile resolves the planned artifact");
  assert.equal(
    (await client.listBuildProfiles(RPC_TIMEOUT_SECONDS)).Profiles.some((profile) => profile.Name === profileName),
    false,
    "validation must not persist the profile",
  );

  let created = false;
  try {
    const saved = await client.importBuildProfile(yaml, RPC_TIMEOUT_SECONDS);
    created = true;
    context.profileNames.add(profileName);
    assert.equal(saved.Name, profileName, "saved profile name");
    assert.equal(saved.Revision, "1", "saved profile revision");
    assert.equal(saved.Migrated, false, "authored profile is not a migration");
    assert.equal(saved.MigrationError, "", "authored profile has no migration error");
    assert.deepEqual(await client.getBuildProfile(profileName, RPC_TIMEOUT_SECONDS), saved, "profile lookup");
    assert.deepEqual(await client.importBuildProfile(saved.YAML, RPC_TIMEOUT_SECONDS), saved, "idempotent import");

    const updated = await client.importBuildProfile(nativeBuildProfileYAML(profileName, 2, plan), RPC_TIMEOUT_SECONDS);
    assert.equal(updated.Revision, "2", "updated profile revision");
    assert.equal(saved.Revision, "1", "prior response remains immutable");
    const listed = (await client.listBuildProfiles(RPC_TIMEOUT_SECONDS)).Profiles.find((profile) => profile.Name === profileName);
    assert.deepEqual(listed, updated, "profile inventory reflects the latest revision");
    await assert.rejects(client.importBuildProfile(yaml, RPC_TIMEOUT_SECONDS), "stale profile revision must be rejected");
  } finally {
    if (created) {
      await client.deleteBuildProfile(profileName, RPC_TIMEOUT_SECONDS);
      context.profileNames.delete(profileName);
    }
  }

  assert.equal(
    (await client.listBuildProfiles(RPC_TIMEOUT_SECONDS)).Profiles.some((profile) => profile.Name === profileName),
    false,
    "deleted profile must not be listed",
  );
}

async function verifyLootLifecycle(
  context: E2ESuiteContext,
  lootName: string,
): Promise<void> {
  const payload = Buffer.from("sliver-script real-server loot fixture\n", "utf8");
  const updatedName = `${lootName}-updated`;
  let lootId: string | undefined;

  try {
    const added: ClientPB.Loot = await context.client.lootAdd(
      clientpb.Loot.create({
        Name: lootName,
        FileType: clientpb.FileType.TEXT,
        File: commonpb.File.create({ Name: "e2e-loot.txt", Data: payload }),
      }),
      RPC_TIMEOUT_SECONDS,
    );
    lootId = added.ID;

    assert.match(added.ID, UUID_PATTERN, "added loot id");
    assert.equal(added.Name, lootName, "added loot name");
    assert.equal(added.FileType, clientpb.FileType.TEXT, "added loot file type");
    assert.equal(added.Size, String(payload.length), "added loot size");

    const listed = await context.client.lootAll(RPC_TIMEOUT_SECONDS);
    assert.ok(Array.isArray(listed), "loot helper must return an array");
    const listedLoot = listed.find((loot) => loot.ID === added.ID);
    assert.ok(listedLoot, "added loot must be listed");
    assert.equal(listedLoot.Name, lootName, "listed loot name");
    assert.equal(listedLoot.File?.Name, "e2e-loot.txt", "listed loot file name");
    assert.equal(listedLoot.File?.Data.length, 0, "loot listing must omit content bytes");

    const content: ClientPB.Loot = await context.client.lootContent(added.ID, RPC_TIMEOUT_SECONDS);
    assert.equal(content.ID, added.ID, "loot content id");
    assert.equal(content.File?.Name, "e2e-loot.txt", "loot content file name");
    assert.deepEqual(content.File?.Data, payload, "loot content bytes");

    const updated: ClientPB.Loot = await context.client.lootUpdate(
      clientpb.Loot.create({ ID: added.ID, Name: updatedName }),
      RPC_TIMEOUT_SECONDS,
    );
    assert.equal(updated.ID, added.ID, "updated loot id");
    assert.equal(updated.Name, updatedName, "updated loot name");

    await context.client.lootRemove(added.ID, RPC_TIMEOUT_SECONDS);
    lootId = undefined;
    const afterDelete = await context.client.lootAll(RPC_TIMEOUT_SECONDS);
    assert.equal(
      afterDelete.some((loot) => loot.ID === added.ID),
      false,
      "removed loot must not be listed",
    );
  } finally {
    if (lootId !== undefined) {
      await context.client.lootRemove(lootId, RPC_TIMEOUT_SECONDS);
    }
  }
}

async function verifyCredentialLifecycle(
  context: E2ESuiteContext,
  suffix: string,
): Promise<void> {
  const username = `sliver-script-e2e-user-${suffix}`;
  const collection = `sliver-script-e2e-${suffix}`;

  try {
    await context.client.credentialAdd(
      clientpb.Credential.create({
        Username: username,
        Plaintext: "sliver-script-e2e-password",
        HashType: clientpb.HashType.MD5,
        Collection: collection,
      }),
      RPC_TIMEOUT_SECONDS,
    );

    const credentials: ClientPB.Credential[] = await context.client.credentialsAll(RPC_TIMEOUT_SECONDS);
    assert.ok(Array.isArray(credentials), "credentials helper must return an array");
    const stored = credentials.find((credential) =>
      credential.Username === username && credential.Collection === collection
    );
    assert.ok(stored, "added credential must be listed");
    assert.match(stored.ID, UUID_PATTERN, "added credential id");
    assert.equal(stored.Plaintext, "sliver-script-e2e-password", "stored credential plaintext");
    assert.equal(stored.Hash, "", "stored credential hash");
    assert.equal(stored.IsCracked, false, "plaintext-only credential cracked state");

    const fetched = await context.client.credentialById(stored.ID, RPC_TIMEOUT_SECONDS);
    assert.deepEqual(fetched, stored, "credential lookup by id");

    const sniffed = await context.client.credentialSniffHashType(
      "$2a$10$sliverscripte2efixture",
      RPC_TIMEOUT_SECONDS,
    );
    assert.equal(sniffed, clientpb.HashType.BCRYPT_UNIX, "credential hash type detection");

    await context.client.credentialRemove(stored.ID, RPC_TIMEOUT_SECONDS);
    const afterDelete = await context.client.credentialsAll(RPC_TIMEOUT_SECONDS);
    assert.equal(
      afterDelete.some((credential) => credential.ID === stored.ID),
      false,
      "removed credential must not be listed",
    );
  } finally {
    const remaining = (await context.client.credentialsAll(RPC_TIMEOUT_SECONDS)).filter((credential) =>
      credential.Username === username && credential.Collection === collection
    );
    for (const credential of remaining) {
      await context.client.credentialRemove(credential.ID, RPC_TIMEOUT_SECONDS);
    }
  }
}

async function verifyWebsiteLifecycle(
  context: E2ESuiteContext,
  websiteName: string,
): Promise<void> {
  const path = "/index.html";
  const payload = Buffer.from("<p>sliver-script real-server fixture</p>\n", "utf8");
  const sha256 = createHash("sha256").update(payload).digest("hex");

  try {
    const added: ClientPB.Website = await context.client.websiteAddContent(
      websiteName,
      {
        [path]: clientpb.WebContent.create({
          Path: path,
          ContentType: "text/html; charset=utf-8",
          Content: payload,
        }),
      },
      RPC_TIMEOUT_SECONDS,
    );

    assert.match(added.ID, UUID_PATTERN, "added website id");
    assert.equal(added.Name, websiteName, "added website name");
    assert.equal(added.Contents[path]?.WebsiteID, added.ID, "added website content owner");
    assert.equal(added.Contents[path]?.Path, path, "added website content path");
    assert.equal(added.Contents[path]?.ContentType, "text/html; charset=utf-8", "added website content type");
    assert.equal(added.Contents[path]?.Size, String(payload.length), "added website content size");
    assert.equal(added.Contents[path]?.Sha256, sha256, "added website content digest");
    assert.deepEqual(added.Contents[path]?.Content, payload, "added website content bytes");

    const websites: ClientPB.Website[] = await context.client.websites(RPC_TIMEOUT_SECONDS);
    assert.ok(Array.isArray(websites), "websites helper must return an array");
    const listed = websites.find((website) => website.Name === websiteName);
    assert.ok(listed, "added website must be listed");
    assert.equal(listed.ID, added.ID, "listed website id");
    assert.deepEqual(listed.Contents[path]?.Content, payload, "listed website content bytes");

    const fetched: ClientPB.Website = await context.client.website(websiteName, RPC_TIMEOUT_SECONDS);
    assert.equal(fetched.ID, added.ID, "fetched website id");
    assert.deepEqual(fetched.Contents[path]?.Content, payload, "fetched website content bytes");

    const existingContent = added.Contents[path];
    assert.ok(existingContent, "added website content");
    const updated: ClientPB.Website = await context.client.websiteUpdateContent(
      websiteName,
      {
        [path]: clientpb.WebContent.create({
          ...existingContent,
          ContentType: "application/xhtml+xml",
          Content: Buffer.alloc(0),
        }),
      },
      RPC_TIMEOUT_SECONDS,
    );
    assert.equal(updated.Contents[path]?.ContentType, "application/xhtml+xml", "updated website content type");
    assert.deepEqual(updated.Contents[path]?.Content, payload, "metadata-only update preserves website bytes");

    await context.client.websiteAddContent(
      websiteName,
      { [path]: clientpb.WebContent.create({
        Path: path,
        ContentType: "application/xhtml+xml",
        Content: Buffer.alloc(0),
        ReplaceContent: true,
      }) },
      RPC_TIMEOUT_SECONDS,
    );
    const emptied = await context.client.website(websiteName, RPC_TIMEOUT_SECONDS);
    assert.deepEqual(emptied.Contents[path]?.Content, Buffer.alloc(0), "explicit zero-byte replacement");
    assert.equal(emptied.Contents[path]?.Size, "0", "empty replacement size");
    assert.equal(emptied.Contents[path]?.Sha256, createHash("sha256").digest("hex"), "empty replacement digest");

    const withoutContent: ClientPB.Website = await context.client.websiteRemoveContent(
      websiteName,
      [path],
      RPC_TIMEOUT_SECONDS,
    );
    assert.deepEqual(withoutContent.Contents, {}, "website content removal");

    await context.client.websiteRemove(websiteName, RPC_TIMEOUT_SECONDS);
    const afterDelete = await context.client.websites(RPC_TIMEOUT_SECONDS);
    assert.equal(
      afterDelete.some((website) => website.Name === websiteName),
      false,
      "removed website must not be listed",
    );
  } finally {
    const remaining = await context.client.websites(RPC_TIMEOUT_SECONDS);
    if (remaining.some((website) => website.Name === websiteName)) {
      await context.client.websiteRemove(websiteName, RPC_TIMEOUT_SECONDS);
    }
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
