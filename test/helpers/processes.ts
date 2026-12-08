/**
 * Run a TypeScript worker in a separate Node process (node --import tsx). Used to put two real SQLite connections in two
 * processes on the same database file, which is the only way to exercise BEGIN IMMEDIATE contention and busy handling
 * for real: node:sqlite is synchronous, so two handles in one thread can only take turns.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const WORKERS = fileURLToPath(new URL("./workers/", import.meta.url));

export interface WorkerResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export function runWorker(script: string, args: readonly string[], timeoutMs = 60_000): Promise<WorkerResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--import", "tsx", `${WORKERS}${script}`, ...args], {
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`worker ${script} timed out; stderr: ${stderr}`));
    }, timeoutMs);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** Run a worker and parse the JSON it prints; fails loudly with its stderr when it does not exit cleanly. */
export async function runJsonWorker<T>(script: string, args: readonly string[]): Promise<T> {
  const r = await runWorker(script, args);
  if (r.code !== 0) throw new Error(`worker ${script} exited with ${r.code}: ${r.stderr}`);
  return JSON.parse(r.stdout) as T;
}
