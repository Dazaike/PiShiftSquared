/** CLI: `bun run webchat [--cwd dir | --no-project] [--port n] [--ui url|dir] [--password text] [--state file] [--no-open]`. */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { startBridge } from "./bridge";
import { NO_PROJECT_DIR } from "./routes";
const { values } = parseArgs({
  options: {
    cwd: { type: "string" },
    port: { type: "string" },
    ui: { type: "string" },
    password: { type: "string" },
    // Where chats' state is kept, for a second bridge (`native.ps1 -Dev`) to keep its own.
    state: { type: "string" },
    "no-open": { type: "boolean" },
    // The desktop app: what nothing has picked a folder for runs in a temporary one, in no project.
    "no-project": { type: "boolean" },
  },
});

// The web app paired phones open (`app/scripts/web.ps1` builds it); the desktop app uses the API alone.
const built = join(import.meta.dirname, "ui-dist");
const ui = values.ui ?? (existsSync(join(built, "index.html")) ? built : undefined);

try {
  if (values["no-project"]) mkdirSync(NO_PROJECT_DIR, { recursive: true });
  const bridge = await startBridge({
    cwd: values["no-project"] ? NO_PROJECT_DIR : (values.cwd ?? process.cwd()),
    port: values.port === undefined ? 4114 : Number(values.port),
    ui,
    token: values.password,
    stateFile: values.state,
    onShutdown: () => process.exit(0),
  });
  console.log(`webchat: ${bridge.url}`);
  if (ui && !values["no-open"]) {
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
