import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { cpus, loadavg } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { GatewayClient } from "../../packages/gateway-client/src/client.ts";
import { PROTOCOL_VERSION } from "../../packages/gateway-protocol/src/version.ts";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { stopChild } from "../lib/gateway-bench-child.ts";
import { getFreePort } from "../lib/gateway-bench-probes.ts";
import {
  BASE_GATEWAY_BENCH_CONFIG,
  buildGatewayBenchChildArgs,
  createGatewayBenchEnv,
  gatewayBenchCpuProfileArgs,
  summarizeNumbers,
  waitForInitialProbe,
} from "../lib/gateway-bench-runtime.ts";
import { runManagedCommand } from "../lib/managed-child-process.mts";
import { parseStrictIntegerOption } from "../lib/strict-integer-option.ts";

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const preloadPath = fileURLToPath(
  new URL("./sandbox-workspace-selection-gateway-preload.mjs", import.meta.url),
);

const SESSION_KEY = "agent:main:sandbox-workspace-proof";
const SESSION_ID = "sandbox-workspace-proof";
const FILE_NAME = "README.md";
const CONTAINER_FILE_PATH = `/workspace/${FILE_NAME}`;
const EXPECTED_FILE_CONTENT = "sandbox-workspace-selection-proof\n";
const SELECTED_CONTAINER = "synthetic-runtime-0";
const SELECTED_BROWSER = "synthetic-browser-0";
const SELECTED_CONTAINER_ID = "a".repeat(63) + "0";
const SELECTED_BROWSER_ID = "b".repeat(63) + "0";
const MALFORMED_CONTAINER = "synthetic-malformed-container";
const MALFORMED_BROWSER = "synthetic-malformed-browser";

const { values } = parseArgs({
  options: {
    "seed-fixture": { type: "boolean", default: false },
    "state-dir": { type: "string" },
    port: { type: "string" },
    token: { type: "string" },
    base: { type: "string" },
    candidate: { type: "string" },
    output: { type: "string" },
    pairs: { type: "string", default: "5" },
    containers: { type: "string", default: "512" },
    browsers: { type: "string", default: "128" },
    agents: { type: "string", default: "40" },
    warmup: { type: "string", default: "10" },
    iterations: { type: "string", default: "100" },
    "profile-iterations": { type: "string", default: "150" },
    "settle-ms": { type: "string", default: "2500" },
  },
});

type FixtureMetadata = {
  configPath: string;
  homeDir: string;
  tmpDir: string;
  dockerBinDir: string;
  inspectedLogPath: string;
  sessionKey: string;
  filePath: string;
  expectedContent: string;
  selectedContainer: string;
  selectedBrowser: string;
  containers: number;
  browsers: number;
  malformedRows: number;
};

type GatewaySnapshot = {
  totalCpuUs: number;
  mainCpuUs: number;
  workerCpuUs: number;
  workerCount: number;
  workerJsonParseCalls: number;
  registryEntryJsonParseCalls: number;
  rssBytes: number;
  heapUsedBytes: number;
  maxRssKiB: number;
};

type TimingRunResult = {
  pair: number;
  orderIndex: number;
  side: "base" | "candidate";
  loadBefore: number[];
  loadAfter: number[];
  startupReadyMs: number;
  cold: {
    wallMs: number;
    processCpuMs: number;
    mainCpuMs: number;
    workerCpuMs: number;
    workerJsonParseCalls: number;
    registryEntryJsonParseCalls: number;
  };
  warm: {
    iterations: number;
    totalWallMs: number;
    medianMs: number;
    p95Ms: number;
    minMs: number;
    maxMs: number;
    iqrMs: number;
    processCpuMs: number;
    processCpuUsPerRpc: number;
    mainCpuMs: number;
    mainCpuUsPerRpc: number;
    workerCpuMs: number;
    workerCpuUsPerRpc: number;
    workerJsonParseCalls: number;
    workerJsonParsePerRpc: number;
    registryEntryJsonParseCalls: number;
    registryEntryJsonParsePerRpc: number;
  };
  memory: {
    rssEndMiB: number;
    heapBeforeWarmMiB: number;
    heapEndMiB: number;
    warmHeapDeltaMiB: number;
    maxRssMiB: number;
  };
  selectedIdentities: string[];
  identityInspectCalls: number;
};

type ThreadProfileSummary = {
  profileFile: string;
  role: "main" | "sqlite-worker" | "other";
  totalSampledMs: number;
  sampleCount: number;
  callStatementSelfMs: number;
  callStatementSharePct: number;
  jsonParseSelfMs: number;
  jsonParseSharePct: number;
  registryKernelSelfMs: number;
  registryKernelSharePct: number;
  topFunctions: Array<{
    fn: string;
    file: string;
    selfMs: number;
    sharePct: number;
  }>;
};

type CpuProfileArmSummary = {
  side: "base" | "candidate";
  iterations: number;
  instrumented: false;
  loadBefore: number[];
  loadAfter: number[];
  coldWallMs: number;
  warmMedianMs: number;
  warmP95Ms: number;
  selectedIdentities: string[];
  threads: ThreadProfileSummary[];
};

const ZERO_SNAPSHOT: GatewaySnapshot = {
  totalCpuUs: 0,
  mainCpuUs: 0,
  workerCpuUs: 0,
  workerCount: 0,
  workerJsonParseCalls: 0,
  registryEntryJsonParseCalls: 0,
  rssBytes: 0,
  heapUsedBytes: 0,
  maxRssKiB: 0,
};

const round = (value: number, digits = 3) => Number(value.toFixed(digits));

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}

function summarizeSpread(valuesList: readonly number[]) {
  const stats = summarizeNumbers([...valuesList]);
  assert(stats, "Expected non-empty numeric samples");
  const sorted = [...valuesList].toSorted((a, b) => a - b);
  const q1 = percentile(sorted, 25);
  const q3 = percentile(sorted, 75);
  return {
    median: round(stats.p50, 3),
    p95: round(stats.p95, 3),
    min: round(stats.min, 3),
    max: round(stats.max, 3),
    iqr: round(q3 - q1, 3),
    mean: round(stats.avg, 3),
  };
}

async function runSeedFixture() {
  assert(values["state-dir"], "--state-dir is required for --seed-fixture");
  assert(values.port, "--port is required for --seed-fixture");
  assert(values.token, "--token is required for --seed-fixture");
  const containers = parseStrictIntegerOption({
    raw: values.containers,
    label: "--containers",
    min: 1,
    fallback: 512,
  });
  const browsers = parseStrictIntegerOption({
    raw: values.browsers,
    label: "--browsers",
    min: 1,
    fallback: 128,
  });
  const agents = parseStrictIntegerOption({
    raw: values.agents,
    label: "--agents",
    min: 1,
    fallback: 40,
  });
  const port = parseStrictIntegerOption({
    raw: values.port,
    label: "--port",
    min: 1024,
    fallback: 40000,
  });

  const stateDir = path.resolve(values["state-dir"]);
  const homeDir = path.join(stateDir, "home");
  const tmpDir = path.join(stateDir, "tmp");
  const agentWorkspaceDir = path.join(stateDir, "workspace");
  const sandboxesDir = path.join(stateDir, "sandboxes");
  const dockerBinDir = path.join(stateDir, "bin");
  for (const dir of [stateDir, homeDir, tmpDir, agentWorkspaceDir, sandboxesDir, dockerBinDir]) {
    mkdirSync(dir, { recursive: true });
  }

  const configPath = path.join(stateDir, "openclaw.json");
  const config: OpenClawConfig = {
    ...BASE_GATEWAY_BENCH_CONFIG,
    logging: { file: path.join(stateDir, "gateway.log"), level: "silent", consoleLevel: "silent" },
    plugins: { enabled: false },
    cron: { enabled: false },
    gateway: {
      ...BASE_GATEWAY_BENCH_CONFIG.gateway,
      auth: { mode: "token", token: values.token },
      controlUi: { enabled: false, allowedOrigins: [`http://127.0.0.1:${port}`] },
    },
    agents: {
      defaults: {
        model: { primary: "synthetic/model" },
        sandbox: {
          mode: "all",
          backend: "docker",
          workspaceAccess: "none",
          workspaceRoot: sandboxesDir,
        },
      },
      entries: {
        main: { workspace: agentWorkspaceDir },
      },
    },
  };
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);

  process.env = {
    ...createGatewayBenchEnv(homeDir, configPath, {
      startupTrace: false,
      caseEnv: {
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_SKIP_CHANNELS: "1",
        TMPDIR: tmpDir,
      },
    }),
  };

  const { setRuntimeConfigSnapshot } = await import("../../src/config/runtime-snapshot.js");
  setRuntimeConfigSnapshot(config);

  const { resolveSandboxConfigForAgent } = await import("../../src/agents/sandbox/config.js");
  const { resolveSandboxRuntimeStatus } =
    await import("../../src/agents/sandbox/runtime-status.js");
  const { resolveSandboxWorkspaceLayoutPaths } = await import("../../src/agents/sandbox/shared.js");
  const { upsertSessionEntryCore } = await import("../../src/config/sessions/session-accessor.js");
  const { updateRegistry, updateBrowserRegistry } =
    await import("../../src/agents/sandbox/registry.js");
  const { openNodeSqliteDatabase } = await import("../../src/infra/node-sqlite.js");
  const { closeOpenClawStateDatabaseAsync } = await import("../../src/state/openclaw-state-db.js");
  const { resolveOpenClawStateSqlitePath } =
    await import("../../src/state/openclaw-state-db.paths.js");

  const sessionEntry = {
    sessionId: SESSION_ID,
    updatedAt: 1,
    sandbox: "required" as const,
    sessionRoot: agentWorkspaceDir,
  };
  await upsertSessionEntryCore({ agentId: "main", sessionKey: SESSION_KEY }, sessionEntry);

  const runtime = resolveSandboxRuntimeStatus({
    cfg: config,
    agentId: "main",
    sessionKey: SESSION_KEY,
    preparedSessionEntry: sessionEntry,
  });
  const sandbox = resolveSandboxConfigForAgent(config, "main");
  const layout = resolveSandboxWorkspaceLayoutPaths({
    cfg: runtime.sandboxRequired
      ? { ...sandbox, scope: "agent", workspaceAccess: runtime.workspaceAccess }
      : sandbox,
    agentId: "main",
    rawSessionKey: SESSION_KEY,
    isolationSubject: runtime.isolationSubject,
    workspaceDir: agentWorkspaceDir,
  });

  mkdirSync(layout.workspaceDir, { recursive: true });
  writeFileSync(path.join(layout.workspaceDir, FILE_NAME), EXPECTED_FILE_CONTENT);

  const makeEntry = (index: number) => ({
    containerName: `synthetic-runtime-${index}`,
    backendId: "docker",
    sessionKey: `agent:synthetic-${index % agents}:synthetic-${index}`,
    workspaceDir:
      index === 0 ? layout.workspaceDir : path.join(stateDir, "projections", String(index)),
    createdAtMs: 1_800_000_000_000,
    lastUsedAtMs: 1_800_000_000_001,
    image: "synthetic-sandbox:fixture",
    configHash: `synthetic-configuration-${index}`,
  });

  for (let index = 0; index < containers; index++) {
    await updateRegistry(makeEntry(index));
  }
  for (let index = 0; index < browsers; index++) {
    await updateBrowserRegistry({
      ...makeEntry(index),
      containerName: `synthetic-browser-${index}`,
      cdpPort: 41000 + index,
    });
  }
  await closeOpenClawStateDatabaseAsync();

  const dbPath = resolveOpenClawStateSqlitePath();
  {
    using db = openNodeSqliteDatabase(dbPath);
    const insertMalformed = db.prepare(
      `INSERT INTO sandbox_registry_entries (
         registry_kind, container_name, session_key, backend_id, image,
         created_at_ms, last_used_at_ms, entry_json, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertMalformed.run(
      "container",
      MALFORMED_CONTAINER,
      "agent:synthetic:malformed-container",
      "docker",
      "synthetic-sandbox:fixture",
      1_800_000_000_000,
      1_800_000_000_001,
      "{malformed-json",
      1_800_000_000_002,
    );
    insertMalformed.run(
      "browser",
      MALFORMED_BROWSER,
      "agent:synthetic:malformed-browser",
      null,
      "synthetic-sandbox:fixture",
      1_800_000_000_000,
      1_800_000_000_001,
      "{malformed-json",
      1_800_000_000_002,
    );
  }

  const inspectedLogPath = path.join(stateDir, "docker-inspected.log");
  writeFileSync(inspectedLogPath, "");
  const mountPayload = JSON.stringify({
    Mounts: [{ Type: "bind", Source: layout.workspaceDir, Destination: "/workspace", RW: true }],
    Tmpfs: {},
  });
  const escapedLog = inspectedLogPath.replaceAll("'", "'\\''");
  const escapedMounts = mountPayload.replaceAll("'", "'\\''");
  const dockerShimPath = path.join(dockerBinDir, "docker");
  writeFileSync(
    dockerShimPath,
    [
      "#!/bin/sh",
      'if [ "$1" = "inspect" ] && [ "$2" = "-f" ]; then',
      '  target="$4"',
      `  printf '%s\\n' "$target" >> '${escapedLog}'`,
      `  case "$target" in`,
      `    '${SELECTED_CONTAINER}') printf '%s false false\\n' '${SELECTED_CONTAINER_ID}'; exit 0 ;;`,
      `    '${SELECTED_BROWSER}') printf '%s false false\\n' '${SELECTED_BROWSER_ID}'; exit 0 ;;`,
      "    *) printf 'unexpected container identity: %s\\n' \"$target\" >&2; exit 1 ;;",
      "  esac",
      'elif [ "$1" = "inspect" ] && [ "$2" = "--format" ]; then',
      '  target="$4"',
      '  case "$target" in',
      `    '${SELECTED_CONTAINER_ID}'|'${SELECTED_BROWSER_ID}') printf '%s\\n' '${escapedMounts}'; exit 0 ;;`,
      "    *) printf 'unexpected mount inspect target: %s\\n' \"$target\" >&2; exit 1 ;;",
      "  esac",
      "fi",
      'printf "unsupported docker invocation: %s\\n" "$*" >&2',
      "exit 1",
      "",
    ].join("\n"),
  );
  chmodSync(dockerShimPath, 0o755);

  const metadata: FixtureMetadata = {
    configPath,
    homeDir,
    tmpDir,
    dockerBinDir,
    inspectedLogPath,
    sessionKey: SESSION_KEY,
    filePath: CONTAINER_FILE_PATH,
    expectedContent: EXPECTED_FILE_CONTENT,
    selectedContainer: SELECTED_CONTAINER,
    selectedBrowser: SELECTED_BROWSER,
    containers,
    browsers,
    malformedRows: 2,
  };
  writeFileSync(path.join(stateDir, "fixture.json"), `${JSON.stringify(metadata, null, 2)}\n`);
}

function requestSnapshot(
  child: ChildProcess,
  channelName: string,
  id: string,
): Promise<GatewaySnapshot> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for Gateway snapshot ${id}`));
    }, 10_000);
    const cleanup = () => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
    };
    const onExit = () => {
      cleanup();
      reject(new Error(`Gateway exited before returning snapshot ${id}`));
    };
    const onMessage = (message: unknown) => {
      const reply = message as {
        channel?: string;
        id?: string;
        error?: string;
        snapshot?: GatewaySnapshot;
      };
      if (reply?.channel !== channelName || reply.id !== id) {
        return;
      }
      cleanup();
      if (reply.error || !reply.snapshot) {
        reject(new Error(reply.error ?? "Missing Gateway snapshot"));
      } else {
        resolve(reply.snapshot);
      }
    };
    child.on("message", onMessage);
    child.once("exit", onExit);
    child.send({ channel: channelName, id }, (error) => {
      if (error) {
        cleanup();
        reject(error);
      }
    });
  });
}

function summarizeCpuProfile(profileDir: string): ThreadProfileSummary[] {
  const files = readdirSync(profileDir)
    .filter((name) => name.endsWith(".cpuprofile"))
    .toSorted();
  const summaries: ThreadProfileSummary[] = [];
  for (const name of files) {
    const raw = JSON.parse(readFileSync(path.join(profileDir, name), "utf8")) as {
      nodes?: Array<{
        id: number;
        callFrame?: { functionName?: string; url?: string; lineNumber?: number };
      }>;
      samples?: number[];
      timeDeltas?: number[];
    };
    const nodes = new Map<number, { fn: string; file: string; rawUrl: string }>();
    let hasRegistryKernel = false;
    let hasGatewayServer = false;
    for (const node of raw.nodes ?? []) {
      const fn = node.callFrame?.functionName?.trim() || "(anonymous)";
      const rawUrl = node.callFrame?.url ?? "";
      const file = rawUrl ? path.basename(rawUrl) : "(native)";
      if (
        rawUrl.includes("registry.kernel") ||
        rawUrl.includes("openclaw-state-read-worker") ||
        rawUrl.includes("shared-worker-host-pool-state")
      ) {
        hasRegistryKernel = true;
      }
      if (rawUrl.includes("gateway") || rawUrl.includes("entry.js") || rawUrl.includes("server")) {
        hasGatewayServer = true;
      }
      nodes.set(node.id, { fn, file, rawUrl });
    }
    const samples = raw.samples ?? [];
    const timeDeltas = raw.timeDeltas ?? [];
    const byKey = new Map<string, { fn: string; file: string; selfUs: number }>();
    let totalUs = 0;
    let callStatementUs = 0;
    let jsonParseUs = 0;
    let registryKernelUs = 0;
    for (let index = 0; index < samples.length; index++) {
      const nodeId = samples[index]!;
      const delta = Math.max(0, timeDeltas[index] ?? 0);
      totalUs += delta;
      const frame = nodes.get(nodeId);
      if (!frame) {
        continue;
      }
      if (frame.fn === "(idle)" || frame.fn === "(program)") {
        continue;
      }
      if (frame.fn === "callStatement") {
        callStatementUs += delta;
      }
      if (frame.fn === "parse" && (frame.file === "(native)" || frame.rawUrl === "")) {
        jsonParseUs += delta;
      }
      if (frame.rawUrl.includes("registry.kernel")) {
        registryKernelUs += delta;
      }
      const key = `${frame.fn}\u0000${frame.file}`;
      const existing = byKey.get(key);
      if (existing) {
        existing.selfUs += delta;
      } else {
        byKey.set(key, { fn: frame.fn, file: frame.file, selfUs: delta });
      }
    }
    const activeUs = [...byKey.values()].reduce((sum, item) => sum + item.selfUs, 0);
    const denom = activeUs > 0 ? activeUs : Math.max(totalUs, 1);
    const topFunctions = [...byKey.values()]
      .toSorted((a, b) => b.selfUs - a.selfUs)
      .slice(0, 8)
      .map((item) => ({
        fn: item.fn,
        file: item.file,
        selfMs: round(item.selfUs / 1000, 3),
        sharePct: round((item.selfUs / denom) * 100, 2),
      }));
    const tidMatch = /\.(\d+)\.\d+\.cpuprofile$/.exec(name);
    const tid = tidMatch ? Number(tidMatch[1]) : undefined;
    const role: ThreadProfileSummary["role"] =
      tid === 0
        ? "main"
        : registryKernelUs > 0 || callStatementUs > 0
          ? "sqlite-worker"
          : hasGatewayServer && tid === undefined
            ? "main"
            : hasRegistryKernel && tid === undefined
              ? "sqlite-worker"
              : "other";
    summaries.push({
      profileFile: name,
      role,
      totalSampledMs: round(activeUs / 1000, 3),
      sampleCount: samples.length,
      callStatementSelfMs: round(callStatementUs / 1000, 3),
      callStatementSharePct: round((callStatementUs / denom) * 100, 2),
      jsonParseSelfMs: round(jsonParseUs / 1000, 3),
      jsonParseSharePct: round((jsonParseUs / denom) * 100, 2),
      registryKernelSelfMs: round(registryKernelUs / 1000, 3),
      registryKernelSharePct: round((registryKernelUs / denom) * 100, 2),
      topFunctions,
    });
  }
  const rank: Record<ThreadProfileSummary["role"], number> = {
    main: 0,
    "sqlite-worker": 1,
    other: 2,
  };
  return summaries.toSorted(
    (a, b) => rank[a.role] - rank[b.role] || b.totalSampledMs - a.totalSampledMs,
  );
}

type BuildDescriptor = {
  root: string;
  entry: string;
  entrySha256: string;
  buildInfo: { version?: string; commit?: string; buildId?: string };
  registryKernelSha256: Record<string, string>;
};

function fingerprintBuild(directory: string): BuildDescriptor {
  const buildRoot = realpathSync(directory);
  const entry = path.join(buildRoot, "dist/entry.js");
  const buildInfo = JSON.parse(
    readFileSync(path.join(buildRoot, "dist/build-info.json"), "utf8"),
  ) as {
    version?: string;
    commit?: string;
    buildId?: string;
  };
  const registryKernelSha256 = Object.fromEntries(
    readdirSync(path.join(buildRoot, "dist"))
      .filter((name) => /^registry\.kernel-[\w-]+\.mjs$/.test(name))
      .toSorted()
      .map((name) => [
        name,
        createHash("sha256")
          .update(readFileSync(path.join(buildRoot, "dist", name)))
          .digest("hex"),
      ]),
  );
  return {
    root: buildRoot,
    entry,
    entrySha256: createHash("sha256").update(readFileSync(entry)).digest("hex"),
    buildInfo,
    registryKernelSha256,
  };
}

async function runSingleGatewayPass(params: {
  build: BuildDescriptor;
  side: "base" | "candidate";
  runDir: string;
  containers: number;
  browsers: number;
  agents: number;
  warmup: number;
  iterations: number;
  settleMs: number;
  profileDir?: string;
}) {
  mkdirSync(params.runDir, { recursive: true });
  const stateDir = path.join(params.runDir, "state");
  const port = await getFreePort();
  const token = `synthetic-sandbox-proof-token-${port}`;
  const fixtureLogPath = path.join(params.runDir, "fixture.log");
  const fixtureLog = openSync(fixtureLogPath, "wx", 0o600);
  try {
    const code = await runManagedCommand({
      bin: process.execPath,
      args: [
        "--import",
        "./scripts/tsx.mjs",
        scriptPath,
        "--seed-fixture",
        "--state-dir",
        stateDir,
        "--port",
        String(port),
        "--token",
        token,
        "--containers",
        String(params.containers),
        "--browsers",
        String(params.browsers),
        "--agents",
        String(params.agents),
      ],
      cwd: repoRoot,
      stdio: ["ignore", fixtureLog, fixtureLog],
    });
    assert.equal(code, 0, `Fixture seeding failed; inspect ${fixtureLogPath}`);
  } finally {
    closeSync(fixtureLog);
  }

  const fixture = JSON.parse(
    readFileSync(path.join(stateDir, "fixture.json"), "utf8"),
  ) as FixtureMetadata;
  const isProfilePass = Boolean(params.profileDir);
  const channelName = `openclaw-sandbox-bench-${process.pid}-${port}`;
  const nodeArgs = isProfilePass
    ? gatewayBenchCpuProfileArgs(params.profileDir!)
    : ["--import", preloadPath];
  const gatewayLogPath = path.join(params.runDir, "gateway.log");
  const gatewayLog = openSync(gatewayLogPath, "wx", 0o600);
  const loadBefore = loadavg().map((v) => round(v, 2));
  const startedAt = performance.now();
  const childEnv = createGatewayBenchEnv(fixture.homeDir, fixture.configPath, {
    startupTrace: false,
    caseEnv: {
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_GATEWAY_TOKEN: token,
      OPENCLAW_SKIP_CHANNELS: "1",
      OPENCLAW_PATH_BOOTSTRAPPED: "1",
      ...(isProfilePass ? {} : { OPENCLAW_SANDBOX_BENCH_CHANNEL: channelName }),
      TMPDIR: fixture.tmpDir,
    },
  });
  childEnv.PATH = `${fixture.dockerBinDir}${path.delimiter}${childEnv.PATH ?? process.env.PATH ?? ""}`;

  const child = spawn(
    process.execPath,
    buildGatewayBenchChildArgs(params.build.entry, port, nodeArgs, "token"),
    {
      cwd: params.build.root,
      detached: true,
      env: childEnv,
      stdio: isProfilePass
        ? ["ignore", gatewayLog, gatewayLog]
        : ["ignore", gatewayLog, gatewayLog, "ipc"],
    },
  );

  let childError: Error | undefined;
  child.once("error", (error) => {
    childError = error;
  });

  let client: GatewayClient | undefined;
  try {
    console.error(`[${params.side}] waiting for /readyz on port ${port}...`);
    const probe = await waitForInitialProbe({
      deadlineAt: startedAt + 120_000,
      startAt: startedAt,
      path: "/readyz",
      port,
      isDone: () =>
        child.exitCode !== null || child.signalCode !== null || childError !== undefined,
    });
    assert.equal(probe.status, 200, `Gateway failed /readyz; inspect ${gatewayLogPath}`);
    const startupReadyMs = round(probe.ms ?? performance.now() - startedAt, 2);
    console.error(`[${params.side}] /readyz OK in ${startupReadyMs}ms; connecting WS...`);

    const connected = Promise.withResolvers<void>();
    let isConnected = false;
    const connectTimer = setTimeout(() => {
      if (!isConnected) {
        connected.reject(new Error(`Gateway WebSocket connect timed out on ${params.side}`));
      }
    }, 30_000);
    client = new GatewayClient({
      url: `ws://127.0.0.1:${port}`,
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      clientName: "gateway-client",
      clientDisplayName: "sandbox-workspace-selection-gateway-measure",
      platform: process.platform,
      mode: "backend",
      role: "operator",
      scopes: ["operator.admin", "operator.read"],
      token,
      caps: [],
      deviceIdentity: null,
      requestTimeoutMs: 30_000,
      onHelloOk: () => {
        isConnected = true;
        clearTimeout(connectTimer);
        connected.resolve();
      },
      onConnectError: (error) => {
        clearTimeout(connectTimer);
        connected.reject(error);
      },
      onClose: (code, reason) => {
        if (!isConnected) {
          clearTimeout(connectTimer);
          connected.reject(
            new Error(
              `Gateway WebSocket closed before hello (${code}): ${reason || "(no reason)"}`,
            ),
          );
        }
      },
    });
    client.start();
    await connected.promise;
    if (params.settleMs > 0) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, params.settleMs);
      });
    }
    console.error(
      `[${params.side}] WS connected; running cold + ${params.warmup} warmup + ${params.iterations} warm RPCs...`,
    );

    const readFileRpc = async () => {
      const response = await client!.request<{
        file?: { content?: string; workspacePath?: string };
      }>("sessions.files.get", {
        sessionKey: fixture.sessionKey,
        path: fixture.filePath,
      });
      assert.equal(
        response?.file?.content,
        fixture.expectedContent,
        `Unexpected sessions.files.get content on ${params.side}`,
      );
      return response;
    };

    const takeSnapshot = async (id: string) =>
      isProfilePass ? ZERO_SNAPSHOT : await requestSnapshot(child, channelName, id);

    const beforeCold = await takeSnapshot("before-cold");
    const coldStart = performance.now();
    await readFileRpc();
    const coldWallMs = performance.now() - coldStart;
    const afterCold = await takeSnapshot("after-cold");

    for (let index = 0; index < params.warmup; index++) {
      await readFileRpc();
    }

    const beforeWarm = await takeSnapshot("before-warm");
    const warmStart = performance.now();
    const warmLatenciesMs: number[] = [];
    for (let index = 0; index < params.iterations; index++) {
      const rpcStart = performance.now();
      await readFileRpc();
      warmLatenciesMs.push(performance.now() - rpcStart);
    }
    const warmTotalWallMs = performance.now() - warmStart;
    const afterWarm = await takeSnapshot("after-warm");
    const loadAfter = loadavg().map((v) => round(v, 2));

    client.stop();
    client = undefined;
    await stopChild(child, { teardownGraceMs: params.profileDir ? 10_000 : 4_000 });
    const warmSpread = summarizeSpread(warmLatenciesMs);
    console.error(
      `[${params.side}] pass complete (cold=${round(coldWallMs, 2)}ms, warmMedian=${warmSpread.median}ms)`,
    );

    const inspectedLines = readFileSync(fixture.inspectedLogPath, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const uniqueIdentities = [...new Set(inspectedLines)].toSorted();
    const expectedIdentities = [fixture.selectedBrowser, fixture.selectedContainer].toSorted();
    assert.deepEqual(
      uniqueIdentities,
      expectedIdentities,
      `Selected identities drifted on ${params.side}: ${uniqueIdentities.join(", ")}`,
    );
    const totalRpcs = 1 + params.warmup + params.iterations;
    assert.equal(
      inspectedLines.length,
      totalRpcs * 2,
      `Expected ${totalRpcs * 2} runtime identity inspects, got ${inspectedLines.length}`,
    );

    const warmProcessCpuUs = afterWarm.totalCpuUs - beforeWarm.totalCpuUs;
    const warmMainCpuUs = afterWarm.mainCpuUs - beforeWarm.mainCpuUs;
    const warmWorkerCpuUs = afterWarm.workerCpuUs - beforeWarm.workerCpuUs;
    const warmWorkerJsonParses = afterWarm.workerJsonParseCalls - beforeWarm.workerJsonParseCalls;
    const warmRegistryJsonParses =
      afterWarm.registryEntryJsonParseCalls - beforeWarm.registryEntryJsonParseCalls;

    return {
      loadBefore,
      loadAfter,
      startupReadyMs,
      cold: {
        wallMs: round(coldWallMs, 3),
        processCpuMs: round((afterCold.totalCpuUs - beforeCold.totalCpuUs) / 1000, 3),
        mainCpuMs: round((afterCold.mainCpuUs - beforeCold.mainCpuUs) / 1000, 3),
        workerCpuMs: round((afterCold.workerCpuUs - beforeCold.workerCpuUs) / 1000, 3),
        workerJsonParseCalls: afterCold.workerJsonParseCalls - beforeCold.workerJsonParseCalls,
        registryEntryJsonParseCalls:
          afterCold.registryEntryJsonParseCalls - beforeCold.registryEntryJsonParseCalls,
      },
      warm: {
        iterations: params.iterations,
        totalWallMs: round(warmTotalWallMs, 2),
        medianMs: warmSpread.median,
        p95Ms: warmSpread.p95,
        minMs: warmSpread.min,
        maxMs: warmSpread.max,
        iqrMs: warmSpread.iqr,
        processCpuMs: round(warmProcessCpuUs / 1000, 3),
        processCpuUsPerRpc: round(warmProcessCpuUs / params.iterations, 1),
        mainCpuMs: round(warmMainCpuUs / 1000, 3),
        mainCpuUsPerRpc: round(warmMainCpuUs / params.iterations, 1),
        workerCpuMs: round(warmWorkerCpuUs / 1000, 3),
        workerCpuUsPerRpc: round(warmWorkerCpuUs / params.iterations, 1),
        workerJsonParseCalls: warmWorkerJsonParses,
        workerJsonParsePerRpc: round(warmWorkerJsonParses / params.iterations, 2),
        registryEntryJsonParseCalls: warmRegistryJsonParses,
        registryEntryJsonParsePerRpc: round(warmRegistryJsonParses / params.iterations, 2),
      },
      memory: {
        rssEndMiB: round(afterWarm.rssBytes / (1024 * 1024), 1),
        heapBeforeWarmMiB: round(beforeWarm.heapUsedBytes / (1024 * 1024), 1),
        heapEndMiB: round(afterWarm.heapUsedBytes / (1024 * 1024), 1),
        warmHeapDeltaMiB: round(
          (afterWarm.heapUsedBytes - beforeWarm.heapUsedBytes) / (1024 * 1024),
          1,
        ),
        maxRssMiB: round(afterWarm.maxRssKiB / 1024, 1),
      },
      selectedIdentities: uniqueIdentities,
      identityInspectCalls: inspectedLines.length,
    };
  } finally {
    client?.stop();
    await stopChild(child).catch(() => {});
    closeSync(gatewayLog);
  }
}

function formatDeltaPct(baseValue: number, candidateValue: number): string {
  if (baseValue === 0) {
    return "n/a";
  }
  const pct = ((candidateValue - baseValue) / baseValue) * 100;
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

async function runBenchmark() {
  assert(
    values.base && values.candidate && values.output,
    "--base, --candidate and --output are required",
  );
  const pairs = parseStrictIntegerOption({
    raw: values.pairs,
    label: "--pairs",
    min: 1,
    fallback: 5,
  });
  const containers = parseStrictIntegerOption({
    raw: values.containers,
    label: "--containers",
    min: 1,
    fallback: 512,
  });
  const browsers = parseStrictIntegerOption({
    raw: values.browsers,
    label: "--browsers",
    min: 1,
    fallback: 128,
  });
  const agents = parseStrictIntegerOption({
    raw: values.agents,
    label: "--agents",
    min: 1,
    fallback: 40,
  });
  const warmup = parseStrictIntegerOption({
    raw: values.warmup,
    label: "--warmup",
    min: 0,
    fallback: 10,
  });
  const iterations = parseStrictIntegerOption({
    raw: values.iterations,
    label: "--iterations",
    min: 1,
    fallback: 100,
  });
  const profileIterations = parseStrictIntegerOption({
    raw: values["profile-iterations"],
    label: "--profile-iterations",
    min: 0,
    fallback: 150,
  });
  const settleMs = parseStrictIntegerOption({
    raw: values["settle-ms"],
    label: "--settle-ms",
    min: 0,
    fallback: 2500,
  });

  const outputDir = path.resolve(values.output);
  mkdirSync(path.dirname(outputDir), { recursive: true });
  mkdirSync(outputDir, { mode: 0o700 });

  const builds = {
    base: fingerprintBuild(values.base),
    candidate: fingerprintBuild(values.candidate),
  };

  const runs: TimingRunResult[] = [];
  let orderIndex = 0;
  for (let pair = 0; pair < pairs; pair++) {
    const order: ReadonlyArray<"base" | "candidate"> =
      pair % 2 === 0 ? ["base", "candidate"] : ["candidate", "base"];
    for (const side of order) {
      orderIndex += 1;
      const runDir = path.join(outputDir, `pair-${pair + 1}-${side}`);
      const measured = await runSingleGatewayPass({
        build: builds[side],
        side,
        runDir,
        containers,
        browsers,
        agents,
        warmup,
        iterations,
        settleMs,
      });
      runs.push({
        pair: pair + 1,
        orderIndex,
        side,
        ...measured,
      });
    }
  }

  const cpuProfiles: CpuProfileArmSummary[] = [];
  if (profileIterations > 0) {
    for (const side of ["base", "candidate"] as const) {
      const runDir = path.join(outputDir, `profile-${side}`);
      const profileDir = path.join(runDir, "cpu-profiles");
      const measured = await runSingleGatewayPass({
        build: builds[side],
        side,
        runDir,
        containers,
        browsers,
        agents,
        warmup,
        iterations: profileIterations,
        settleMs,
        profileDir,
      });
      cpuProfiles.push({
        side,
        iterations: profileIterations,
        instrumented: false,
        loadBefore: measured.loadBefore,
        loadAfter: measured.loadAfter,
        coldWallMs: measured.cold.wallMs,
        warmMedianMs: measured.warm.medianMs,
        warmP95Ms: measured.warm.p95Ms,
        selectedIdentities: measured.selectedIdentities,
        threads: summarizeCpuProfile(profileDir),
      });
    }
  }

  const summarizeSide = (side: "base" | "candidate") => {
    const sideRuns = runs.filter((run) => run.side === side);
    return {
      runs: sideRuns.length,
      coldWallMs: summarizeSpread(sideRuns.map((r) => r.cold.wallMs)),
      coldWorkerCpuMs: summarizeSpread(sideRuns.map((r) => r.cold.workerCpuMs)),
      coldRegistryJsonParses: summarizeSpread(
        sideRuns.map((r) => r.cold.registryEntryJsonParseCalls),
      ),
      warmMedianMs: summarizeSpread(sideRuns.map((r) => r.warm.medianMs)),
      warmP95Ms: summarizeSpread(sideRuns.map((r) => r.warm.p95Ms)),
      warmProcessCpuUsPerRpc: summarizeSpread(sideRuns.map((r) => r.warm.processCpuUsPerRpc)),
      warmMainCpuUsPerRpc: summarizeSpread(sideRuns.map((r) => r.warm.mainCpuUsPerRpc)),
      warmWorkerCpuUsPerRpc: summarizeSpread(sideRuns.map((r) => r.warm.workerCpuUsPerRpc)),
      warmRegistryJsonParsePerRpc: summarizeSpread(
        sideRuns.map((r) => r.warm.registryEntryJsonParsePerRpc),
      ),
      warmWorkerJsonParsePerRpc: summarizeSpread(sideRuns.map((r) => r.warm.workerJsonParsePerRpc)),
      maxRssMiB: summarizeSpread(sideRuns.map((r) => r.memory.maxRssMiB)),
      heapEndMiB: summarizeSpread(sideRuns.map((r) => r.memory.heapEndMiB)),
      warmHeapDeltaMiB: summarizeSpread(sideRuns.map((r) => r.memory.warmHeapDeltaMiB)),
      selectedIdentities: sideRuns[0]?.selectedIdentities ?? [],
    };
  };

  const summary = {
    schema: "openclaw.sandbox-workspace-selection-gateway-measure.v1",
    environment: {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      cpuCount: cpus().length,
    },
    fixture: {
      rpc: "sessions.files.get",
      transport: "loopback-websocket",
      containers,
      browsers,
      malformedRows: 2,
      selectedIdentities: [SELECTED_BROWSER, SELECTED_CONTAINER],
      pairs,
      warmupPerRun: warmup,
      warmIterationsPerRun: iterations,
      profileIterations,
    },
    builds: {
      base: {
        commit: builds.base.buildInfo.commit ?? "unknown",
        entrySha256: builds.base.entrySha256,
        registryKernelSha256: builds.base.registryKernelSha256,
      },
      candidate: {
        commit: builds.candidate.buildInfo.commit ?? "unknown",
        entrySha256: builds.candidate.entrySha256,
        registryKernelSha256: builds.candidate.registryKernelSha256,
      },
    },
    aggregate: {
      base: summarizeSide("base"),
      candidate: summarizeSide("candidate"),
    },
    runs,
    cpuProfiles,
  };

  writeFileSync(path.join(outputDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);

  const baseAgg = summary.aggregate.base;
  const candAgg = summary.aggregate.candidate;
  const lines = [
    "=== Sandbox Workspace Selection Gateway Benchmark ===",
    `Host: ${summary.environment.platform}/${summary.environment.arch} Node ${summary.environment.nodeVersion} (${summary.environment.cpuCount} CPUs)`,
    `RPC: ${summary.fixture.rpc} over ${summary.fixture.transport}`,
    `Fixture: ${containers} containers + ${browsers} browsers + 2 malformed rows | selected: ${summary.fixture.selectedIdentities.join(", ")}`,
    `Schedule: ${pairs} serial interleaved pairs (${runs.map((r) => r.side[0]).join("")}) | cold=1, warmup=${warmup}, warm=${iterations} RPCs/run`,
    `Base build:      commit=${summary.builds.base.commit.slice(0, 12)} entry=${summary.builds.base.entrySha256.slice(0, 12)}`,
    `Candidate build: commit=${summary.builds.candidate.commit.slice(0, 12)} entry=${summary.builds.candidate.entrySha256.slice(0, 12)}`,
    "",
    `Aggregate across ${pairs} interleaved runs (median [min..max], IQR):`,
    `- Cold RPC wall (ms):            base ${baseAgg.coldWallMs.median} [${baseAgg.coldWallMs.min}..${baseAgg.coldWallMs.max}] (IQR ${baseAgg.coldWallMs.iqr}) -> cand ${candAgg.coldWallMs.median} [${candAgg.coldWallMs.min}..${candAgg.coldWallMs.max}] (IQR ${candAgg.coldWallMs.iqr}) (${formatDeltaPct(baseAgg.coldWallMs.median, candAgg.coldWallMs.median)})`,
    `- Cold worker CPU (ms):          base ${baseAgg.coldWorkerCpuMs.median} -> cand ${candAgg.coldWorkerCpuMs.median} (${formatDeltaPct(baseAgg.coldWorkerCpuMs.median, candAgg.coldWorkerCpuMs.median)})`,
    `- Cold registry JSON.parse/RPC:  base ${baseAgg.coldRegistryJsonParses.median} -> cand ${candAgg.coldRegistryJsonParses.median} (${formatDeltaPct(baseAgg.coldRegistryJsonParses.median, candAgg.coldRegistryJsonParses.median)})`,
    `- Warm RPC median (ms):          base ${baseAgg.warmMedianMs.median} [${baseAgg.warmMedianMs.min}..${baseAgg.warmMedianMs.max}] (IQR ${baseAgg.warmMedianMs.iqr}) -> cand ${candAgg.warmMedianMs.median} [${candAgg.warmMedianMs.min}..${candAgg.warmMedianMs.max}] (IQR ${candAgg.warmMedianMs.iqr}) (${formatDeltaPct(baseAgg.warmMedianMs.median, candAgg.warmMedianMs.median)})`,
    `- Warm RPC p95 (ms):             base ${baseAgg.warmP95Ms.median} [${baseAgg.warmP95Ms.min}..${baseAgg.warmP95Ms.max}] (IQR ${baseAgg.warmP95Ms.iqr}) -> cand ${candAgg.warmP95Ms.median} [${candAgg.warmP95Ms.min}..${candAgg.warmP95Ms.max}] (IQR ${candAgg.warmP95Ms.iqr}) (${formatDeltaPct(baseAgg.warmP95Ms.median, candAgg.warmP95Ms.median)})`,
    `- Warm process CPU (us/RPC):     base ${baseAgg.warmProcessCpuUsPerRpc.median} [${baseAgg.warmProcessCpuUsPerRpc.min}..${baseAgg.warmProcessCpuUsPerRpc.max}] -> cand ${candAgg.warmProcessCpuUsPerRpc.median} [${candAgg.warmProcessCpuUsPerRpc.min}..${candAgg.warmProcessCpuUsPerRpc.max}] (${formatDeltaPct(baseAgg.warmProcessCpuUsPerRpc.median, candAgg.warmProcessCpuUsPerRpc.median)})`,
    `- Warm SQLite worker CPU (us/RPC): base ${baseAgg.warmWorkerCpuUsPerRpc.median} [${baseAgg.warmWorkerCpuUsPerRpc.min}..${baseAgg.warmWorkerCpuUsPerRpc.max}] -> cand ${candAgg.warmWorkerCpuUsPerRpc.median} [${candAgg.warmWorkerCpuUsPerRpc.min}..${candAgg.warmWorkerCpuUsPerRpc.max}] (${formatDeltaPct(baseAgg.warmWorkerCpuUsPerRpc.median, candAgg.warmWorkerCpuUsPerRpc.median)})`,
    `- Warm main-thread CPU (us/RPC): base ${baseAgg.warmMainCpuUsPerRpc.median} -> cand ${candAgg.warmMainCpuUsPerRpc.median} (${formatDeltaPct(baseAgg.warmMainCpuUsPerRpc.median, candAgg.warmMainCpuUsPerRpc.median)})`,
    `- Warm registry JSON.parse/RPC:  base ${baseAgg.warmRegistryJsonParsePerRpc.median} -> cand ${candAgg.warmRegistryJsonParsePerRpc.median} (${formatDeltaPct(baseAgg.warmRegistryJsonParsePerRpc.median, candAgg.warmRegistryJsonParsePerRpc.median)})`,
    `- Warm total worker JSON.parse:  base ${baseAgg.warmWorkerJsonParsePerRpc.median} -> cand ${candAgg.warmWorkerJsonParsePerRpc.median} (${formatDeltaPct(baseAgg.warmWorkerJsonParsePerRpc.median, candAgg.warmWorkerJsonParsePerRpc.median)})`,
    `- Peak RSS (MiB):                base ${baseAgg.maxRssMiB.median} -> cand ${candAgg.maxRssMiB.median} (${formatDeltaPct(baseAgg.maxRssMiB.median, candAgg.maxRssMiB.median)})`,
    `- End heapUsed (MiB):            base ${baseAgg.heapEndMiB.median} -> cand ${candAgg.heapEndMiB.median} (${formatDeltaPct(baseAgg.heapEndMiB.median, candAgg.heapEndMiB.median)})`,
    `- Warm heap delta (MiB):         base ${baseAgg.warmHeapDeltaMiB.median} -> cand ${candAgg.warmHeapDeltaMiB.median}`,
    "",
    "Per-run trace (order, pair, side, load1m before->after, cold ms, warm med/p95 ms, proc/worker CPU us/RPC, parses/RPC, maxRSS MiB):",
    ...runs.map(
      (r) =>
        `  #${r.orderIndex} pair=${r.pair} ${r.side.padEnd(9)} load=${r.loadBefore[0]}->${r.loadAfter[0]} cold=${r.cold.wallMs}ms warm=${r.warm.medianMs}/${r.warm.p95Ms}ms cpu=${r.warm.processCpuUsPerRpc}/${r.warm.workerCpuUsPerRpc}us parses=${r.warm.registryEntryJsonParsePerRpc} rss=${r.memory.maxRssMiB}MiB ids=${r.selectedIdentities.join("+")}`,
    ),
  ];

  if (cpuProfiles.length > 0) {
    lines.push(
      "",
      `Per-thread node --cpu-prof pass (uninstrumented, ${profileIterations} warm RPCs/arm):`,
    );
    for (const prof of cpuProfiles) {
      lines.push(
        `  [${prof.side}] load=${prof.loadBefore[0]}->${prof.loadAfter[0]} cold=${prof.coldWallMs}ms warm=${prof.warmMedianMs}/${prof.warmP95Ms}ms`,
      );
      const focusThreads = prof.threads.filter((t) => t.role !== "other");
      const otherThreads = prof.threads.filter((t) => t.role === "other");
      for (const thread of focusThreads) {
        lines.push(
          `    thread=${thread.role} (${thread.profileFile}) active=${thread.totalSampledMs}ms samples=${thread.sampleCount} callStatement=${thread.callStatementSelfMs}ms (${thread.callStatementSharePct}%) JSON.parse=${thread.jsonParseSelfMs}ms (${thread.jsonParseSharePct}%) registry.kernel=${thread.registryKernelSelfMs}ms (${thread.registryKernelSharePct}%)`,
        );
        for (const fn of thread.topFunctions.slice(0, 5)) {
          lines.push(`      - ${fn.fn} [${fn.file}]: ${fn.selfMs}ms (${fn.sharePct}%)`);
        }
      }
      if (otherThreads.length > 0) {
        const otherActiveMs = round(
          otherThreads.reduce((sum, t) => sum + t.totalSampledMs, 0),
          3,
        );
        const otherJsonMs = round(
          otherThreads.reduce((sum, t) => sum + t.jsonParseSelfMs, 0),
          3,
        );
        lines.push(
          `    other-workers=${otherThreads.length} combinedActive=${otherActiveMs}ms combinedJsonParse=${otherJsonMs}ms`,
        );
      }
    }
  }

  const report = `${lines.join("\n")}\n`;
  writeFileSync(path.join(outputDir, "summary.txt"), report);
  process.stdout.write(report);
}

if (values["seed-fixture"]) {
  await runSeedFixture();
} else {
  await runBenchmark();
}
