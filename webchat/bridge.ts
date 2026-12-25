/** The bridge between OpenCode's web UI and omp. This is what an Electron main process imports. */

import { resolve } from "node:path";
import { resolveOmpPath } from "../src/main/omp-locate";
import { Catalog } from "./catalog";
import { startHttp } from "./http";
import { Live } from "./live";
import { Memory } from "./memory";
import { Processes } from "./processes";
import { createRoutes } from "./routes";
import { DEFAULT_STATE_FILE, Store } from "./store";
import { Updates } from "./updates";

export interface BridgeOptions {
  cwd: string;
  port: number;
  /** A directory of built UI files, or the URL of a server that has them. Without one, only the API is served. */
  ui?: string;
  token?: string;
  ompCommand?: string[];
  stateFile?: string;
  /** Called once `/api/shutdown` has stopped everything and closed the server. */
  onShutdown?: () => void;
}

export interface Bridge {
  url: string;
  /** Stop the omp child holding this session, so something else can open it. */
  releaseSession(ompSessionId: string): Promise<void>;
  close(): Promise<void>;
}

export async function startBridge(options: BridgeOptions): Promise<Bridge> {
  const command = options.ompCommand ?? [resolveOmpPath()];
  const store = new Store(options.stateFile ?? DEFAULT_STATE_FILE);
  const token = options.token ?? store.token;
  const processes = new Processes(command, store);
  const catalog = new Catalog(command, processes);
  const live = new Live({ store, catalog, processes, command });
  const memory = new Memory(command, processes);
  let base = "";
  const updates = new Updates({
    root: resolve(import.meta.dirname, ".."),
    command,
    port: () => Number(new URL(base).port),
    ompUpdated: () => catalog.close(),
  });
  /** Stop everything the omps started, then the bridge itself. */
  const shutdown = async (): Promise<void> => {
    await live.close();
    await catalog.close();
    await memory.close();
    await processes.shutdown();
    // After the answer has gone out.
    setImmediate(() => void close().then(options.onShutdown));
  };
  const routes = createRoutes({ store, catalog, live, processes, memory, shutdown, cwd: resolve(options.cwd), command, urls: () => [base], updates });
  const http = await startHttp({ port: options.port, token, ui: options.ui, store, routes });
  base = `http://127.0.0.1:${http.port}`;

  return {
    url: `${base}/?password=${encodeURIComponent(token)}`,
    async releaseSession(ompSessionId) {
      const record = store.byOmpId(ompSessionId);
      if (!record) return;
      await live.release(record.id);
      store.unload(record);
    },
    close: () => close(),
  };

  async function close(): Promise<void> {
    await live.close();
    await catalog.close();
    await memory.close();
    await http.close();
  }
}
