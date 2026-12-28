import assert from "node:assert/strict";

import type { clientpb as ClientPB } from "../lib";
import type { E2ESuiteContext, ImplantMode } from "./context";

const { clientpb } = require("../../lib") as typeof import("../lib");

/** Native executable fixture using only the core and a loopback mTLS endpoint. */
export function nativeBuildRequest(
  context: E2ESuiteContext,
  name: string,
  mode: ImplantMode,
  c2Url: string,
  core: ClientPB.BuildSpecRef,
): ClientPB.BuildRequest {
  return clientpb.BuildRequest.create({
    Name: name,
    Target: { GOOS: context.environment.expectedOS, GOARCH: context.environment.expectedArch },
    Mode: mode,
    Format: "exe",
    Core: core,
    C2: [{ Protocol: "mtls", Address: c2Url }],
    CoreOptions: [
      { Name: "debug", ValueJSON: Buffer.from("false") },
      { Name: "obfuscateSymbols", ValueJSON: Buffer.from("false") },
      { Name: "netgo", ValueJSON: Buffer.from("true") },
    ],
    C2Settings: {
      ConnectionStrategy: "sequential",
      ReconnectSeconds: "1",
      PollTimeoutSeconds: "1",
      MaxConnectionErrors: 20,
      HTTPC2Profile: "default",
    },
    BeaconSettings: mode === "beacon" ? { IntervalSeconds: "10", JitterSeconds: "0" } : undefined,
    Provider: { Mode: "automatic" },
  });
}

/** Author YAML against the exact core and artifact types returned by planning. */
export function nativeBuildProfileYAML(name: string, revision: number, plan: ClientPB.BuildPlan): string {
  const request = plan.Request;
  const core = plan.Steps[0]?.Spec;
  const coreOutput = plan.Steps[0]?.Output;
  const finalOutput = plan.FinalArtifact;
  assert.ok(request?.Target && core && coreOutput && finalOutput, "complete native build plan");
  assert.equal(plan.Steps.length, 1, "fixture has no transforms");

  // JSON flow mappings are valid YAML and safely quote values from the server.
  const artifact = (value: ClientPB.BuildArtifactType) => JSON.stringify({
    kind: value.Kind,
    container: value.Container,
    ...(value.GoBuildMode ? { goBuildMode: value.GoBuildMode } : {}),
    ...(value.EntrySymbols.length ? { entrySymbols: value.EntrySymbols } : {}),
  });
  return [
    "apiVersion: sliver.bishopfox.com/v1alpha1",
    "kind: BuildProfile",
    `metadata: ${JSON.stringify({ name, revision })}`,
    `target: ${JSON.stringify({ os: request.Target.GOOS, arch: request.Target.GOARCH })}`,
    `mode: ${JSON.stringify(request.Mode)}`,
    `c2: ${JSON.stringify({
      endpoints: request.C2.map((endpoint) => ({ protocol: endpoint.Protocol, address: endpoint.Address })),
      connectionStrategy: "sequential",
      reconnectSeconds: 1,
      pollTimeoutSeconds: 1,
      maxConnectionErrors: 20,
      httpC2Profile: "default",
    })}`,
    ...(request.Mode === "beacon" ? ["beacon: {intervalSeconds: 10, jitterSeconds: 0}"] : []),
    `core: ${JSON.stringify({ name: core.Name, version: core.Version, digest: core.Digest })}`,
    `coreOutput: ${artifact(coreOutput)}`,
    `coreOptions: ${JSON.stringify(request.CoreOptions.map((option) => ({
      name: option.Name, value: JSON.parse(option.ValueJSON.toString("utf8")) as unknown,
    })))}`,
    "transforms: []",
    "finalOutput:",
    "  format: exe",
    `  artifact: ${artifact(finalOutput)}`,
    "provider: {policy: automatic}",
    "",
  ].join("\n");
}
