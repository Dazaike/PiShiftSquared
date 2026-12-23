/** CLI: `bun run webchat [--cwd dir] [--port n] [--ui url|dir] [--password text] [--no-open]`. */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { startBridge } from "./bridge";

const SERVICE_URL = "http://127.0.0.1:28894";

const { values } = parseArgs({
  options: {
    cwd: { type: "string" },
    port: { type: "string" },
    ui: { type: "string" },
    password: { type: "string" },
    "no-open": { type: "boolean" },
  },
});

const built = join(import.meta.dirname, "ui-dist");

try {
  const bridge = await startBridge({
    cwd: values.cwd ?? process.cwd(),
    port: values.port === undefined ? 4114 : Number(values.port),
    ui: values.ui ?? (existsSync(join(built, "index.html")) ? built : SERVICE_URL),
    token: values.password,
    onShutdown: () => process.exit(0),
  });
  console.log(`webchat: ${bridge.url}`);
  if (!values["no-open"]) {
    const [command, args] =
      process.platform === "win32"
        ? ["cmd", ["/c", "start", "", bridge.url]]
        : [process.platform === "darwin" ? "open" : "xdg-open", [bridge.url]];
    execFile(command, args, (error) => {
      if (error) console.warn(`Could not open a browser: ${error.message}`);
    });
  }
  process.once("SIGINT", () => {
    void bridge.close().then(() => process.exit(0));
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
