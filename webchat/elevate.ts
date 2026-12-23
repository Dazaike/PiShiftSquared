/**
 * Runs a command as administrator and carries its stdio, as PiShift's elevated tabs do. Windows
 * cannot pipe across the UAC boundary, so two processes talk over loopback:
 *
 *   elevate.ts <command> [args...]        what the bridge spawns; its stdio is the command's
 *   elevate.ts --host <port> <token>      started through the UAC prompt; runs the command
 *
 * The elevated side kills the command when the connection drops, since nothing unelevated can.
 */

import { execFile, spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Absolute, so nothing on PATH can stand in for them. */
const system32 = (...parts: string[]): string => join(process.env.SystemRoot ?? "C:\\Windows", "System32", ...parts);

const STDOUT = 1;
const STDERR = 2;
const EXIT = 3;

interface Spec {
  file: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** A chunk for the launcher: channel, length, bytes. */
function frame(channel: number, data: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt8(channel, 0);
  head.writeUInt32BE(data.length, 1);
  return Buffer.concat([head, data]);
}

/** Splits off the first line of what `socket` sends; the rest stays unread. */
function firstLine(socket: Socket): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  let held = Buffer.alloc(0);
  const read = (data: Buffer): void => {
    held = Buffer.concat([held, data]);
    const end = held.indexOf(10);
    if (end < 0) return;
    socket.off("data", read);
    socket.pause();
    if (held.length > end + 1) socket.unshift(held.subarray(end + 1));
    resolve(held.subarray(0, end).toString("utf8"));
  };
  socket.on("data", read);
  socket.once("error", reject);
  socket.once("close", () => reject(new Error("connection closed")));
  return promise;
}

async function host(port: number, token: string): Promise<void> {
  // Half-open, so closing the command's stdin still leaves the way back for its output and exit.
  const socket = connect({ port, host: "127.0.0.1", allowHalfOpen: true });
  socket.on("error", () => process.exit(1));
  socket.write(`${token}\n`);
  const spec: Spec = JSON.parse(await firstLine(socket));
  const child = spawn(spec.file, spec.args, { cwd: spec.cwd, env: spec.env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const exited = (code: number): void => {
    const status = Buffer.alloc(4);
    status.writeInt32BE(code, 0);
    socket.end(frame(EXIT, status), () => process.exit(0));
  };
  child.on("error", (error) => {
    socket.write(frame(STDERR, Buffer.from(error.message)));
    exited(1);
  });
  child.on("close", (code) => exited(code ?? 1));
  child.stdout.on("data", (data: Buffer) => socket.write(frame(STDOUT, data)));
  child.stderr.on("data", (data: Buffer) => socket.write(frame(STDERR, data)));
  child.stdin.on("error", () => {});
  socket.pipe(child.stdin);
  const kill = (): void => {
    if (child.exitCode !== null || !child.pid) return;
    execFile(system32("taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], () => process.exit(0));
  };
  // A bridge that stops or dies closes its end: give the command time to finish, then make it.
  socket.on("end", () => setTimeout(kill, 4000).unref());
  socket.on("close", kill);
}

function launch(file: string, args: string[]): void {
  const token = randomBytes(24).toString("hex");
  const fail = (message: string): void => {
    process.stderr.write(`${message}\n`, () => process.exit(1));
  };
  let claimed = false;
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", () => {});
    void firstLine(socket).then((offered) => {
      if (claimed || offered.length !== token.length || !timingSafeEqual(Buffer.from(offered), Buffer.from(token))) {
        socket.destroy();
        return;
      }
      claimed = true;
      server.close();
      const env = { ...process.env };
      socket.write(`${JSON.stringify({ file, args, cwd: process.cwd(), env } satisfies Spec)}\n`);
      process.stdin.pipe(socket);
      let held = Buffer.alloc(0);
      let code = 1;
      socket.on("data", (data: Buffer) => {
        held = Buffer.concat([held, data]);
        while (held.length >= 5 && held.length >= 5 + held.readUInt32BE(1)) {
          const channel = held.readUInt8(0);
          const body = held.subarray(5, 5 + held.readUInt32BE(1));
          held = held.subarray(5 + body.length);
          if (channel === STDOUT) process.stdout.write(body);
          else if (channel === STDERR) process.stderr.write(body);
          else if (channel === EXIT) code = body.readInt32BE(0);
        }
      });
      // The command is gone once the other side closes, whether or not the bridge still writes.
      const finish = (): void => void process.stdout.write("", () => process.stderr.write("", () => process.exit(code)));
      socket.on("end", finish);
      socket.on("close", finish);
      socket.resume();
    }, () => socket.destroy());
  });
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (!address || typeof address === "string") return fail("Could not open the elevation channel");
    const quote = (value: string): string => `'"${value.replaceAll("'", "''")}"'`;
    const list = [fileURLToPath(import.meta.url), "--host", String(address.port), token].map(quote).join(",");
    const script = `$ErrorActionPreference='Stop'; Start-Process -FilePath '${process.execPath.replaceAll("'", "''")}' -ArgumentList ${list} -Verb RunAs -WindowStyle Hidden`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    execFile(system32("WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-EncodedCommand", encoded], { windowsHide: true }, (error) => {
      if (error) fail("Administrator elevation was cancelled");
    });
  });
}

const [first, ...rest] = process.argv.slice(2);
if (first === "--host") void host(Number(rest[0]), rest[1] ?? "");
else if (first) launch(first, rest);
