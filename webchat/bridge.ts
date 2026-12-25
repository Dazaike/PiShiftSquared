/** The bridge between OpenCode's web UI and omp. This is what an Electron main process imports. */

import { dirname, join, resolve } from "node:path";
import { resolveOmpPath } from "../src/main/omp-locate";
import { Catalog } from "./catalog";
import type { Firewall } from "./firewall";
import { startHttp } from "./http";
import { Live } from "./live";
import { Memory } from "./memory";
import { Processes } from "./processes";
import { Remote, type LanAddress } from "./remote";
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
  /** What phone access reads and changes of the system; by default Windows'. */
  firewall?: Firewall;
  lan?: () => Promise<LanAddress | undefined>;
}

export interface Bridge {
  url: string;
  /** Stop the omp child holding this session, so something else can open it. */
  releaseSession(ompSessionId: string): Promise<void>;
  close(): Promise<void>;
}

export async function startBridge(options: BridgeOptions): Promise<Bridge> {
  const command = options.ompCommand ?? [resolveOmpPath()];
  const stateFile = options.stateFile ?? DEFAULT_STATE_FILE;
  const store = new Store(stateFile);
  const token = options.token ?? store.token;
  const processes = new Processes(command, store);
  const catalog = new Catalog(command, processes);
  const live = new Live({ store, catalog, processes, command });
  const memory = new Memory(command, processes);
  const remote = new Remote({
    stateFile: join(dirname(stateFile), "remote.json"),
    web: options.ui !== undefined,
    firewall: options.firewall,
    lan: options.lan,
  });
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
  const urls = (): string[] => [base, remote.url()].filter((url) => url !== undefined);
  const routes = createRoutes({ store, catalog, live, processes, memory, shutdown, cwd: resolve(options.cwd), command, urls, updates, remote });
  const http = await startHttp({ port: options.port, token, ui: options.ui, store, routes, remote });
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
