/**
 * Phone access: a second listener on this machine's LAN address, open only while the user has it
 * on. It takes paired devices' own credentials, which can be revoked, never the desktop's password.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createSocket } from "node:dgram";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import { networkInterfaces } from "node:os";
import { dirname } from "node:path";
import { windowsFirewall, type Firewall, type FirewallState } from "./firewall";
import { HttpError } from "./routes";

const CODE_SECONDS = 300;
/** How often the LAN address is looked at again, as it changes with the network. */
const REFRESH_MS = 5000;
const FIREWALL_TTL_MS = 15_000;
const SEEN_SAVE_MS = 60_000;

export interface LanAddress {
  address: string;
  netmask: string;
}

export interface Device {
  id: string;
  name: string;
  created: number;
  seen: number;
}

/** Why a device can't reach this machine although phone access is on. */
export type Problem = "no-web-app" | "no-network" | "listen-failed" | "public-network" | "firewall-blocked" | "firewall";

export interface RemoteStatus {
  enabled: boolean;
  /** Where devices reach this machine, while the listener is open. */
  url?: string;
  problem?: Problem;
  devices: Device[];
}

export interface RemoteOptions {
  stateFile: string;
  /** Whether there is a web app to give a device. */
  web: boolean;
  firewall?: Firewall;
  /** The address to listen on; by default this machine's private address. */
  lan?: () => Promise<LanAddress | undefined>;
}

interface State {
  enabled: boolean;
  /** `hash` is the SHA-256 of the device's token, which is kept nowhere. */
  devices: (Device & { hash: string })[];
}

type Listener =
  | { status: "closed" | "no-network" | "failed" }
  | { status: "open"; server: Server; at: LanAddress };

const sha256 = (value: string): Buffer => createHash("sha256").update(value).digest();
const isPrivate = (address: string): boolean => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address);
const bits = (address: string): number => address.split(".").reduce((all, part) => ((all << 8) | Number(part)) >>> 0, 0);

/** The source address of the default route. Connecting a datagram socket sends nothing. */
function routedAddress(): Promise<string | undefined> {
  const { promise, resolve } = Promise.withResolvers<string | undefined>();
  const socket = createSocket("udp4");
  const done = (address?: string): void => {
    socket.close();
    resolve(address);
  };
  socket.once("error", () => done());
  // Offline, the callback gets the error instead.
  socket.connect(9, "192.0.2.1", (error?: Error) => done(error ? undefined : socket.address().address));
  return promise;
}

/** The private address other devices here reach this machine at. */
async function lanAddress(): Promise<LanAddress | undefined> {
  const found = Object.values(networkInterfaces())
    .flatMap((list) => list ?? [])
    // A /32 is a tunnel's end, with no subnet of devices behind it.
    .filter((card) => card.family === "IPv4" && !card.internal && isPrivate(card.address) && card.netmask !== "255.255.255.255");
  // Virtual machines' host-only adapters have private addresses too: the routed one is the network's.
  if (found.length < 2) return found[0];
  const routed = await routedAddress();
  return found.find((card) => card.address === routed) ?? found[0];
}

/** What the device list calls a browser. */
function deviceName(agent: string): string {
  const system =
    ["iPad", "iPhone", "Android", "Windows", "Mac", "Linux"].find((name) => agent.includes(name)) ?? "Device";
  const browser = [
    ["SamsungBrowser", "Samsung Internet"],
    ["Edg", "Edge"],
    ["Firefox", "Firefox"],
    ["FxiOS", "Firefox"],
    ["Chrome", "Chrome"],
    ["CriOS", "Chrome"],
    ["Safari", "Safari"],
  ].find(([mark]) => agent.includes(mark!));
  return browser ? `${system} (${browser[1]})` : system;
}

export class Remote {
  private readonly state: State;
  private readonly firewall: Firewall;
  private readonly findAddress: () => Promise<LanAddress | undefined>;
  private listener: Listener = { status: "closed" };
  /** The one code a device can pair with now. */
  private code?: { hash: Buffer; expires: number };
  private checked?: { at: number; address: string; state: Promise<FirewallState | undefined> };
  private served?: { handler: RequestListener; port: number };
  /** Listener changes run one after another. */
  private queue: Promise<void> = Promise.resolve();
  private timer?: NodeJS.Timeout;
  private seenSaved = 0;
  private readonly revoked = new Set<(device: string) => void>();

  constructor(private readonly options: RemoteOptions) {
    this.firewall = options.firewall ?? windowsFirewall;
    this.findAddress = options.lan ?? lanAddress;
    let stored: Partial<State> = {};
    try {
      stored = JSON.parse(readFileSync(options.stateFile, "utf8")) as Partial<State>;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    this.state = { enabled: stored.enabled === true, devices: stored.devices ?? [] };
  }

  /** Serves `handler` on the LAN at `port`, now and whenever phone access is turned on. */
  async start(handler: RequestListener, port: number): Promise<void> {
    this.served = { handler, port };
    await this.sync();
  }

  async close(): Promise<void> {
    this.served = undefined;
    await this.sync();
  }

  onRevoke(listener: (device: string) => void): void {
    this.revoked.add(listener);
  }

  /** The `Host` the LAN listener answers to; anything else is a DNS-rebinding attempt. */
  hosts(): string[] {
    return this.listener.status === "open" ? [`${this.listener.at.address}:${this.served!.port}`] : [];
  }

  /** Whether `peer` is on the listener's own subnet. */
  admits(peer: string | undefined): boolean {
    if (this.listener.status !== "open" || !peer) return false;
    const { address, netmask } = this.listener.at;
    const mask = bits(netmask);
    return (bits(peer.replace(/^::ffff:/, "")) & mask) === (bits(address) & mask);
  }

  url(): string | undefined {
    const [host] = this.hosts();
    return host && `http://${host}`;
  }

  async status(): Promise<RemoteStatus> {
    const devices = this.state.devices.map(({ hash: _, ...device }) => device);
    const status: RemoteStatus = { enabled: this.state.enabled, url: this.url(), devices };
    if (!this.state.enabled) return status;
    if (!this.options.web) status.problem = "no-web-app";
    else if (this.listener.status === "no-network") status.problem = "no-network";
    else if (this.listener.status === "failed") status.problem = "listen-failed";
    else if (this.listener.status === "open") {
      const firewall = await this.checkFirewall(this.listener.at.address);
      if (firewall?.publicNetwork) status.problem = "public-network";
      else if (firewall?.blocked) status.problem = "firewall-blocked";
      else if (firewall && !firewall.allowed) status.problem = "firewall";
    }
    return status;
  }

  /** The user's switch. Turning it on asks for the firewall rule when there is none. */
  async setEnabled(enabled: boolean): Promise<RemoteStatus> {
    this.state.enabled = enabled;
    this.save();
    if (enabled) {
      // Before listening, so Windows doesn't put up its own, wider question.
      const at = await this.findAddress();
      if (at && this.served) {
        this.checked = undefined;
        const firewall = await this.checkFirewall(at.address);
        if (firewall && !firewall.allowed) await this.addRule();
      }
    } else this.code = undefined;
    await this.sync();
    return this.status();
  }

  async allowFirewall(): Promise<RemoteStatus> {
    if (this.state.enabled) await this.addRule();
    return this.status();
  }

  /** A single-use code, and the link that pairs the device opening it. */
  pair(): { code: string; expires_in: number; url: string } {
    const base = this.url();
    if (!base) throw new HttpError(503, "ServiceUnavailableError", "Phone access is off or has no network");
    const code = randomBytes(16).toString("base64url");
    this.code = { hash: sha256(code), expires: Date.now() + CODE_SECONDS * 1000 };
    return { code, expires_in: CODE_SECONDS, url: `${base}/auth/connect/${code}` };
  }

  /** The new device's token, or undefined for a code that is wrong, spent or old. */
  redeem(code: string, agent: string, previous?: string): string | undefined {
    if (!this.code || Date.now() > this.code.expires || !timingSafeEqual(sha256(code), this.code.hash)) return undefined;
    this.code = undefined;
    // A browser pairing again replaces itself rather than piling up.
    if (previous) this.forget(previous);
    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    this.state.devices.push({
      id: randomBytes(8).toString("hex"),
      name: deviceName(agent),
      created: now,
      seen: now,
      hash: sha256(token).toString("hex"),
    });
    this.save();
    return token;
  }

  /** The ID of the device whose token this is. */
  device(token: string | undefined): string | undefined {
    if (!token) return undefined;
    const hash = sha256(token).toString("hex");
    const device = this.state.devices.find((candidate) => candidate.hash === hash);
    if (!device) return undefined;
    device.seen = Date.now();
    if (device.seen - this.seenSaved > SEEN_SAVE_MS) {
      this.seenSaved = device.seen;
      this.save();
    }
    return device.id;
  }

  async revoke(id: string): Promise<RemoteStatus> {
    this.forget(id);
    this.save();
    return this.status();
  }

  private forget(id: string): void {
    const at = this.state.devices.findIndex((device) => device.id === id);
    if (at < 0) return;
    this.state.devices.splice(at, 1);
    for (const listener of this.revoked) listener(id);
  }

  private checkFirewall(address: string): Promise<FirewallState | undefined> {
    if (this.checked?.address !== address || Date.now() - this.checked.at > FIREWALL_TTL_MS) {
      const state = this.firewall.check(this.served!.port, address).catch((error: unknown) => {
        console.warn("Could not read the firewall:", error);
        return undefined;
      });
      this.checked = { at: Date.now(), address, state };
    }
    return this.checked.state;
  }

  private async addRule(): Promise<void> {
    try {
      await this.firewall.allow(this.served!.port);
    } catch (error) {
      // Declined, or failed: the status keeps saying the firewall is in the way.
      console.warn("Could not add the firewall rule:", error instanceof Error ? error.message : error);
    }
    this.checked = undefined;
  }

  /** Makes the listener match the switch and the network, and looks again later while it is on. */
  private sync(): Promise<void> {
    const match = async (): Promise<void> => {
      clearTimeout(this.timer);
      const wanted = this.state.enabled && this.served ? await this.findAddress() : undefined;
      const current = this.listener;
      if (current.status === "open") {
        if (!wanted || wanted.address !== current.at.address || wanted.netmask !== current.at.netmask) {
          const closed = Promise.withResolvers<void>();
          current.server.close(() => closed.resolve());
          current.server.closeAllConnections();
          await closed.promise;
          this.listener = { status: "closed" };
        }
      }
      if (!this.state.enabled || !this.served) this.listener = { status: "closed" };
      else if (!wanted) this.listener = { status: "no-network" };
      else if (this.listener.status !== "open") {
        const server = createServer(this.served.handler);
        const listening = Promise.withResolvers<void>();
        server.once("error", listening.reject);
        server.listen(this.served.port, wanted.address, listening.resolve);
        try {
          await listening.promise;
          this.listener = { status: "open", server, at: wanted };
        } catch (error) {
          console.warn(`Phone access could not listen on ${wanted.address}:`, error);
          this.listener = { status: "failed" };
        }
      }
      if (this.state.enabled && this.served) {
        this.timer = setTimeout(() => void this.sync(), REFRESH_MS);
        this.timer.unref();
      }
    };
    this.queue = this.queue.then(match, match);
    return this.queue;
  }

  private save(): void {
    mkdirSync(dirname(this.options.stateFile), { recursive: true });
    const temporary = `${this.options.stateFile}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.state, null, 2));
    renameSync(temporary, this.options.stateFile);
  }
}
