import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  SimulatorSessionIdSchema,
  SIMULATOR_SCHEMA_HASH,
  SimulatorSessionRegistrationSchema,
  type SimulatorSessionRegistration,
} from "@rwmod/schema";
import { loadProjectConfig } from "./config.js";

export interface SimulatorSessionSummary {
  readonly sessionId: string;
  readonly pid: number;
  readonly running: boolean;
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
  return parseRegistration(join(await simulatorSessionDirectory(project), `${id}.json`));
}

export async function readSimulatorSessionSummary(project: string, sessionId: string): Promise<SimulatorSessionSummary | undefined> {
  const id = SimulatorSessionIdSchema.parse(sessionId);
  const registration = await parseSessionSummary(join(await simulatorSessionDirectory(project), `${id}.json`));
  return registration === undefined ? undefined : { ...registration, running: await processIsRunning(registration.pid) };
}

export async function listSimulatorSessions(project: string): Promise<readonly SimulatorSessionSummary[]> {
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
    if (registration === undefined) continue;
    sessions.push({
      ...registration,
      running: await processIsRunning(registration.pid),
    });
  }
  return sessions;
}
