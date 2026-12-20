import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  SimulatorSessionIdSchema,
  SIMULATOR_SCHEMA_HASH,
  SimulatorSessionRegistrationSchema,
  type SimulatorSessionRegistration,
} from "@rwmod/schema";
import { openSimulatorSession } from "./simulator-operation.js";
import { resolveWritableInsideRoot } from "./paths.js";
import { loadProjectConfig } from "./config.js";

export interface SimulatorSessionSummary {
  readonly sessionId: string;
  readonly pid: number;
  readonly running: boolean;
  readonly mode?: "gui" | "headless";
  readonly verification?: "verified" | "unreachable" | "incompatible" | "exited";
  readonly inputInstance?: string;
  readonly scope?: "batch" | "standalone" | "unknown";
  readonly supportedRefresh?: string[];
  readonly refreshUnconfirmed?: boolean;
  readonly compatible: boolean;
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly projectId: string;
  readonly map: string;
  readonly seed: number;
  readonly noNukes?: boolean;
  readonly requestedNoNukes?: boolean;
  readonly aiDifficulty?: number;
  readonly projectHash?: string;
  readonly dependencyHash?: string;
  readonly initialStateHash?: string;
  readonly opening?: SimulatorSessionRegistration["opening"];
  readonly engineVersion?: string;
  readonly engineSource?: "classpath" | "jpackage";
  readonly startedAt: string;
  readonly protocolVersion: string;
  readonly schemaHash: string;
  readonly engineBuildHash: string;
  readonly gameVersion: string;
}

export async function simulatorSessionDirectory(project: string): Promise<string> {
  const loaded = await loadProjectConfig(project);
  return join(loaded.root, ".rwmod", "simulator", "sessions");
}

async function processIsRunning(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    if (["ESRCH", "EINVAL"].includes(code)) return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

async function parseRegistration(path: string): Promise<SimulatorSessionRegistration> {
  return SimulatorSessionRegistrationSchema.parse(await readRegistrationJson(path));
}

async function readRegistrationJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`会话登记不是有效 JSON：${path}`, { cause: error });
    }
    throw error;
  }
}

async function parseSessionSummary(path: string): Promise<Omit<SimulatorSessionSummary, "running"> | undefined> {
  let input: unknown;
  try {
    input = await readRegistrationJson(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const candidate = input as Readonly<Record<string, unknown>>;
  if (typeof candidate["protocolVersion"] !== "string") return undefined;
  const listed = SimulatorSessionRegistrationSchema.safeParse({
    schemaVersion: candidate["schemaVersion"],
    sessionId: candidate["sessionId"],
    token: candidate["token"],
    pid: candidate["pid"],
    host: candidate["host"],
    port: candidate["port"],
    protocolVersion: "1.1",
    schemaHash: candidate["schemaHash"],
    engineBuildHash: candidate["engineBuildHash"],
    gameVersion: candidate["gameVersion"],
    projectId: candidate["projectId"],
    map: candidate["map"],
    seed: candidate["seed"],
    noNukes: candidate["noNukes"],
    requestedNoNukes: candidate["requestedNoNukes"],
    aiDifficulty: candidate["aiDifficulty"],
    projectHash: candidate["projectHash"],
    dependencyHash: candidate["dependencyHash"],
    initialStateHash: candidate["initialStateHash"],
    opening: candidate["opening"],
    engineVersion: candidate["engineVersion"],
    engineSource: candidate["engineSource"],
    startedAt: candidate["startedAt"],
  });
  if (!listed.success) return undefined;
  return {
    sessionId: listed.data.sessionId,
    pid: listed.data.pid,
    compatible: candidate["schemaHash"] === SIMULATOR_SCHEMA_HASH && SimulatorSessionRegistrationSchema.safeParse(input).success,
    host: listed.data.host,
    port: listed.data.port,
    projectId: listed.data.projectId,
    map: listed.data.map,
    opening: listed.data.opening,
    seed: listed.data.seed,
    ...(listed.data.requestedNoNukes === undefined ? {} : { requestedNoNukes: listed.data.requestedNoNukes }),
    ...(listed.data.noNukes === undefined ? {} : { noNukes: listed.data.noNukes }),
    ...(listed.data.aiDifficulty === undefined ? {} : { aiDifficulty: listed.data.aiDifficulty }),
    ...(listed.data.projectHash === undefined ? {} : { projectHash: listed.data.projectHash }),
    ...(listed.data.dependencyHash === undefined ? {} : { dependencyHash: listed.data.dependencyHash }),
    ...(listed.data.initialStateHash === undefined ? {} : { initialStateHash: listed.data.initialStateHash }),
    ...(listed.data.engineVersion === undefined ? {} : { engineVersion: listed.data.engineVersion }),
    ...(listed.data.engineSource === undefined ? {} : { engineSource: listed.data.engineSource }),
    startedAt: listed.data.startedAt,
    protocolVersion: candidate["protocolVersion"],
    schemaHash: listed.data.schemaHash,
    engineBuildHash: listed.data.engineBuildHash,
    gameVersion: listed.data.gameVersion,
  };
}

export async function readSimulatorSession(
  project: string,
  sessionId: string,
): Promise<SimulatorSessionRegistration> {
  const id = SimulatorSessionIdSchema.parse(sessionId);
  const registration = await parseRegistration(join(await simulatorSessionDirectory(project), `${id}.json`));
  if (registration.sessionId !== id) throw new Error("会话登记与文件名不匹配：" + id);
  return registration;
}

export async function readSimulatorSessionSummary(project: string, sessionId: string): Promise<SimulatorSessionSummary | undefined> {
  const id = SimulatorSessionIdSchema.parse(sessionId);
  const registration = await parseSessionSummary(join(await simulatorSessionDirectory(project), `${id}.json`));
  return registration === undefined ? undefined : { ...registration, running: await processIsRunning(registration.pid) };
}

async function ownedSnapshots(directory: string) {
  const result = new Map<number, string>();
  const unconfirmed = new Set<string>();
  const parent = await resolveWritableInsideRoot(dirname(dirname(dirname(directory))), ".rwmod/simulator/inputs");
  for (const name of await readdir(parent).catch(() => [])) {
    if (/^[a-f0-9]{32}\.old$/u.test(name)) unconfirmed.add(name.slice(0, 32));
    if (!/^[a-f0-9]{32}$/u.test(name)) continue;
    try {
      const file = await resolveWritableInsideRoot(parent, name + "/owners.json");
      const owners = JSON.parse(await readFile(file, "utf8"));
      if (Array.isArray(owners)) for (const pid of owners) if (Number.isSafeInteger(pid)) result.set(pid, name);
    } catch { /* 快照清理中，不能确认归属。 */ }
  }
  return { result, unconfirmed };
}

export async function listSimulatorSessions(project: string, verify = true): Promise<readonly SimulatorSessionSummary[]> {
  const directory = await simulatorSessionDirectory(project);
  let names: string[];
  try {
    names = (await readdir(directory)).filter((name) => /^[a-f0-9]{32}\.json$/u.test(name)).sort();
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    if (code === "ENOENT") return [];
    throw error;
  }
  const sessions: SimulatorSessionSummary[] = [];
  for (const name of names) {
    const registration = await parseSessionSummary(join(directory, name));
    if (registration === undefined || name !== registration.sessionId + ".json") continue;
    sessions.push({
      ...registration,
      running: await processIsRunning(registration.pid),
    });
  }
  if (!verify || !sessions.length) return sessions;
  const snapshots = await ownedSnapshots(directory);
  return Promise.all(sessions.map(async (entry): Promise<SimulatorSessionSummary> => {
    if (!entry.running || !entry.compatible) return { ...entry, verification: entry.running ? "incompatible" : "exited" };
    const inputInstance = snapshots.result.get(entry.pid);
    const scope = !inputInstance ? "unknown" : inputInstance === entry.sessionId ? "standalone" : "batch";
    const refreshUnconfirmed = snapshots.unconfirmed.has(entry.sessionId);
    const summary = { ...entry, scope, refreshUnconfirmed, ...(inputInstance ? { inputInstance } : {}) } as const;
    try {
      const registration = await parseRegistration(join(directory, entry.sessionId + ".json"));
      if (registration.sessionId !== entry.sessionId || registration.pid !== entry.pid) throw new Error("会话登记变化");
      const status = await openSimulatorSession(registration).execute("status", {}, { timeoutMs: 1500 });
      const supportedRefresh = scope !== "standalone" || refreshUnconfirmed || !status.running || status.failed ? []
        : status.mode === "gui" ? ["reload_units", "quick_reload"] : ["sync", "reload_units", "quick_reload"];
      return { ...summary, verification: "verified", mode: status.mode ?? "headless", supportedRefresh };
    } catch { return { ...summary, verification: "unreachable" }; }
  }));
}
