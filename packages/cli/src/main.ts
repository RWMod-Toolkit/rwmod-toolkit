import { resolve } from "node:path";
import { parseArguments, assertNoUnknownOptions, option, type ParsedArguments, CliUsageError } from "./args.js";
import { failureEnvelope, renderOutput, successEnvelope } from "./output.js";
import { CLI_HELP, commandHelp } from "./help.js";

const GROUPS = new Set(["kb", "project", "change", "hooks", "history", "probe", "skill", "sim", "mcp"]);

export const CLI_COMMANDS = Object.keys(CLI_HELP);

export interface CliStreams {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const PROCESS_STREAMS: CliStreams = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

interface ParsedCommand {
  readonly command: string;
  readonly subcommand: string | undefined;
  readonly label: string;
  readonly json: boolean;
  readonly arguments: ParsedArguments;
}

function parseCommand(rawArguments: readonly string[]): ParsedCommand {
  const json = rawArguments.includes("--json");
  if (rawArguments.includes("--help") || rawArguments.includes("-h")) {
    const filtered = rawArguments.filter((argument) => argument !== "--json" && argument !== "--help" && argument !== "-h");
    const requestedCommand = filtered.shift();
    const requestedSubcommand = requestedCommand !== undefined && GROUPS.has(requestedCommand)
      ? filtered.shift()
      : undefined;
    const topic = requestedCommand === undefined
      ? undefined
      : requestedSubcommand === undefined ? requestedCommand : `${requestedCommand} ${requestedSubcommand}`;
    return {
      command: "help",
      subcommand: topic,
      label: topic === undefined ? "help" : `help ${topic}`,
      json,
      arguments: parseArguments(json ? ["--json"] : []),
    };
  }
  const filtered = rawArguments.filter((argument) => argument !== "--json");
  const command = filtered.shift() ?? "help";
  const subcommand = GROUPS.has(command) ? filtered.shift() : undefined;
  const parsed = parseArguments(filtered);
  const arguments_: ParsedArguments = json
    ? { ...parsed, flags: new Set([...parsed.flags, "json"]) }
    : parsed;
  return {
    command,
    subcommand,
    label: subcommand === undefined ? command : `${command} ${subcommand}`,
    json,
    arguments: arguments_,
  };
}

async function dispatch(parsed: ParsedCommand, streams: CliStreams): Promise<unknown> {
  switch (parsed.command) {
    case "help":
      assertNoUnknownOptions(parsed.arguments, [], ["help"]);
      return commandHelp(parsed.subcommand) ?? (() => { throw new CliUsageError(`未知帮助主题：${parsed.subcommand ?? ""}`); })();
    case "kb": {
      const { runKbCommand } = await import("./knowledge.js");
      return runKbCommand(parsed.subcommand, parsed.arguments);
    }
    case "search": {
      const { runSearchCommand } = await import("./knowledge.js");
      return runSearchCommand(parsed.arguments);
    }
    case "get": {
      const { runGetCommand } = await import("./knowledge.js");
      return runGetCommand(parsed.arguments);
    }
    case "project": {
      const { runProjectCommand } = await import("./project.js");
      return runProjectCommand(parsed.subcommand, parsed.arguments);
    }
    case "hooks": {
      const { runHooksCommand } = await import("./hooks.js");
      return runHooksCommand(parsed.subcommand,parsed.arguments,streams.stderr);
    }
    case "change": {
      const { runChangeCommand } = await import("./mutations.js");
      return runChangeCommand(parsed.subcommand, parsed.arguments);
    }
    case "history": {
      const { runHistoryCommand } = await import("./mutations.js");
      return runHistoryCommand(parsed.subcommand, parsed.arguments);
    }
    case "pack": {
      const { runPackCommand } = await import("./mutations.js");
      return runPackCommand(parsed.arguments);
    }
    case "probe": {
      const { runProbeCommand } = await import("./mutations.js");
      return runProbeCommand(parsed.subcommand, parsed.arguments);
    }
    case "skill": {
      const { runSkillCommand } = await import("./skills.js");
      return runSkillCommand(parsed.subcommand, parsed.arguments);
    }
    case "sim": {
      const { runSimulatorCommand } = await import("./simulator.js");
      return runSimulatorCommand(parsed.subcommand, parsed.arguments, streams.stderr);
    }
    default:
      throw new CliUsageError(`未知命令：${parsed.command}`);
  }
}

async function runMcp(parsed: ParsedCommand): Promise<void> {
  const simulator = parsed.subcommand === "simulator";
  if (!simulator && parsed.subcommand !== "stdio") throw new CliUsageError("mcp 支持 stdio 或 simulator");
  assertNoUnknownOptions(parsed.arguments, simulator ? ["project", "local-config"] : ["config"]);
  if (parsed.arguments.positionals.length) throw new CliUsageError("mcp 不接受位置参数");
  const { serveRwmodStdio, serveSimulatorStdio } = await import("@rwmod/mcp");
  const handle = simulator
    ? serveSimulatorStdio(resolve(option(parsed.arguments, "project") ?? "."), option(parsed.arguments, "local-config"))
    : await serveRwmodStdio(resolve(option(parsed.arguments, "config") ?? process.env["RWMOD_MCP_CONFIG"] ?? "rwmod.mcp.json"));
  await new Promise<void>((finish) => {
    let completed = false;
    const done = (): void => {
      if (completed) return;
      completed = true;
      finish();
    };
    process.stdin.once("end", done);
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
  });
  await handle.close();
}

export async function runCli(
  rawArguments: readonly string[],
  streams: CliStreams = PROCESS_STREAMS,
): Promise<number> {
  let parsed: ParsedCommand;
  try {
    parsed = parseCommand(rawArguments);
  } catch (error) {
    const json = rawArguments.includes("--json");
    const envelope = failureEnvelope("unknown", error);
    (json ? streams.stdout : streams.stderr)(renderOutput(envelope, json));
    return 2;
  }

  try {
    if (parsed.command === "mcp") {
      await runMcp(parsed);
      return 0;
    }
    const envelope = successEnvelope(parsed.label, await dispatch(parsed, streams));
    streams.stdout(renderOutput(envelope, parsed.json));
    return 0;
  } catch (error) {
    const envelope = failureEnvelope(parsed.label, error);
    (parsed.json ? streams.stdout : streams.stderr)(renderOutput(envelope, parsed.json));
    return error instanceof CliUsageError ? 2 : 1;
  }
}
