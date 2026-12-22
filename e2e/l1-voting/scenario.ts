/* eslint-disable no-process-env */
// Bridge to the indexer repo's scripted scenario steps
// (packages/e2e/src/scenario/worst-case.ts): each call runs one step there and
// returns what it checked, or throws with the step's error.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export const INDEXER =
  process.env.GOVERNANCE_INDEXER_URL ?? "http://localhost:42069";
export const L1_CHAIN = 1337;
export const L1_RPC = process.env.ARBITRUM_TESTNODE_L1_RPC_URL;

export const INDEXER_REPO = process.env.WORST_CASE_INDEXER_REPO ?? "";
export const RPC_PROXY_CONTROL =
  process.env.WORST_CASE_RPC_CONTROL ?? "http://127.0.0.1:28646";

export type StepResult = {
  step: string;
  ok: boolean;
  seconds: number;
  checks: { check: string; ok: boolean; detail?: unknown }[];
};

export async function scenario(
  step: string,
  ...args: (string | number)[]
): Promise<StepResult> {
  const { stdout } = await run(
    "pnpm",
    ["-s", "scenario", step, ...args.map(String)],
    {
      cwd: `${INDEXER_REPO}/packages/e2e`,
      env: process.env,
      maxBuffer: 64 * 1024 * 1024,
      timeout: 3 * 60 * 60 * 1000,
    }
  ).catch(
    (error: {
      message?: string;
      stdout?: string;
      stderr?: string;
      killed?: boolean;
      signal?: string | null;
    }) => {
      // execFile's `message` is the cause on a spawn failure (ENOENT on a
      // missing repo or pnpm) or maxBuffer, and already ends in stderr on a
      // non-zero exit. A timeout kill reads like any other failure there and
      // only shows in `killed` and `signal`.
      const message = error.message ?? "";
      const killed = error.killed
        ? ` (killed by ${error.signal} at the timeout)`
        : "";
      const stderr =
        error.stderr && !message.includes(error.stderr) ? error.stderr : "";
      throw new Error(
        `scenario ${step} failed${killed}: ${message}\n${stderr}\n${error.stdout ?? ""}`,
        { cause: error }
      );
    }
  );
  const line = stdout.trim().split("\n").at(-1) ?? "";
  const result = JSON.parse(line) as StepResult;
  if (!result.ok) throw new Error(`scenario ${step}: ${line}`);
  return result;
}

export async function scenarioChecks<T = any>(
  step: string,
  ...args: (string | number)[]
) {
  return (await scenario(step, ...args)).checks as unknown as T;
}

export async function scenarioState(): Promise<Record<string, any>> {
  return scenarioChecks("state");
}

/** Take the indexer's Ethereum RPC down or bring it back (the orchestrator's proxy). */
export async function setIndexerL1Rpc(up: boolean): Promise<void> {
  const res = await fetch(`${RPC_PROXY_CONTROL}/${up ? "up" : "down"}`, {
    method: "POST",
  });
  if (!res.ok) throw new Error(`rpc proxy control returned ${res.status}`);
}

/** Only this run's indexer receives the outage signal. Its supervisor restarts it after 45s. */
export async function stopIndexer(): Promise<void> {
  const group = Number(process.env.WORST_CASE_INDEXER_PGID);
  if (!Number.isSafeInteger(group) || group <= 1)
    throw new Error("Run the outage scenario through run-worst-case.sh");
  process.kill(-group, "SIGHUP");
  await eventually(
    "the indexer goes offline",
    async () =>
      fetch(`${INDEXER}/ready`).then(
        () => false,
        () => true
      ),
    30_000
  );
}

export async function api<T = any>(path: string): Promise<T> {
  const res = await fetch(`${INDEXER}${path}`);
  if (!res.ok) throw new Error(`GET ${path} → ${res.status}`);
  return (await res.json()) as T;
}

export async function eventually<T>(
  label: string,
  probe: () => Promise<T | null | false | undefined>,
  timeoutMs = 300_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const v = await probe();
      if (v) return v;
    } catch (error) {
      last = error;
    }
    await new Promise((r) => setTimeout(r, 3_000));
  }
  throw new Error(`timed out: ${label}${last ? ` (${String(last)})` : ""}`);
}
