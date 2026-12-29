import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { JOB_ENV, loadLinux } from "./processes";

test.skipIf(process.platform !== "linux")("a job holds what its omp detached, also once the omp is gone", async () => {
  const os = loadLinux();
  // A shell in omp's place: it detaches a command into its own session and waits.
  const omp = spawn("sh", ["-c", "setsid sleep 60 & echo $!; read line"], {
    env: { ...process.env, [JOB_ENV]: "test-job" },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const [output] = await once(omp.stdout, "data");
  const detached = Number(String(output).trim());
  try {
    const job = os.assign(undefined, omp.pid!)!;
    expect(os.members(job)).toContain(detached);
    omp.stdin.end();
    await once(omp, "exit");
    expect(os.members(job)).toContain(detached);
    // Not the job's, so never killed.
    expect(os.terminate(process.pid, job)).toBe(false);
    expect(os.terminate(detached, job)).toBe(true);
    // The kernel ends it in its own time and it is no child of this process, so there is nothing to await.
    while (os.members(job).includes(detached)) await Bun.sleep(10);
  } finally {
    omp.kill("SIGKILL");
    try {
      process.kill(detached, "SIGKILL");
    } catch {
      // Already killed by the test.
    }
  }
});
