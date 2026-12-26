import { randomUUID } from "node:crypto";
import { link, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { sha256, SimulatorAudioPayloadSchema } from "@rwmod/schema";
import { resolveWritableInsideRoot } from "./paths.js";
import type { SimulatorSession } from "./simulator-operation.js";

/** 音频回执与文件分离，只有显式请求试听的宿主才接收音频内容。 */
export async function simulatorAudio(root: string, session: SimulatorSession, input: unknown, timeoutMs: number, signal?: AbortSignal) {
  const payload = SimulatorAudioPayloadSchema.parse(input);
  const { wavBase64, ...report } = await session.execute("audio", payload, { timeoutMs, ...(signal && { signal }) });
  const result = { ...report, sessionId: session.registration.sessionId, engineBuildHash: session.registration.engineBuildHash };
  if (!wavBase64) return { result };
  const bytes = Buffer.from(wavBase64, "base64");
  const clip = report.clip;
  if (payload.action !== "export" || !clip || bytes.length < 48 || bytes.length !== 44 + (clip.endSampleExclusive - clip.startSample) * 4 ||
      bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.readUInt32LE(4) !== bytes.length - 8 ||
      bytes.toString("ascii", 8, 16) !== "WAVEfmt " || bytes.readUInt32LE(16) !== 16 ||
      bytes.readUInt16LE(20) !== 1 || bytes.readUInt16LE(22) !== clip.channels || bytes.readUInt32LE(24) !== clip.sampleRate ||
      bytes.readUInt16LE(34) !== 16 || bytes.toString("ascii", 36, 40) !== "data" || bytes.readUInt32LE(40) !== bytes.length - 44)
    throw new Error("模拟器音频与 PCM 回执不匹配");
  const path = await resolveWritableInsideRoot(root, ".rwmod/simulator/audio/" + randomUUID() + ".wav");
  await mkdir(dirname(path), { recursive: true });
  const temp = path + ".tmp";
  try {
    await writeFile(temp, bytes, { flag: "wx" });
    await link(temp, path);
  } finally { await rm(temp, { force: true }); }
  return { result: { ...result, artifact: { path, bytes: bytes.length, sha256: sha256(bytes) } }, wavBase64 };
}
