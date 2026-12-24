/** The screen `omp-terminal.ts` draws for a chat, as the Terminal panel reads it: named parts of ANSI rows. */

/** One `webchat.terminal` status: the parts that changed, and every part's ID in order. */
export interface TerminalReport {
  /** The subagent drawn; absent for the chat itself. */
  agent?: string;
  cols: number;
  order?: string[];
  changed?: Record<string, string>;
  /** Replaces everything held: a new width, or a new omp. */
  reset?: boolean;
  error?: string;
}

export interface TerminalUpdate {
  cols: number;
  version: number;
  order: string[];
  /** The parts that changed after the version asked from. */
  parts: { id: string; text: string }[];
}

/** How long a first screen may take: omp has its theme and frame to load. */
const FIRST_SCREEN_MS = 20_000;

export class TerminalScreen {
  /** The width the screen is drawn at; 0 until the panel first asks. */
  cols = 0;
  /** Goes up with every change, and on from the last one after a restart. 0: nothing drawn yet. */
  version = 0;
  private order: string[] = [];
  private readonly parts = new Map<string, { text: string; version: number }>();
  private waiting?: PromiseWithResolvers<void>;

  /** Draw at `cols` from now on, forgetting a screen of another width. */
  resize(cols: number): void {
    if (cols === this.cols) return;
    this.cols = cols;
    this.version = 0;
    this.order = [];
    this.parts.clear();
  }

  /** The first screen at this width. */
  drawn(): Promise<void> {
    if (this.version) return Promise.resolve();
    if (!this.waiting) {
      const waiting = (this.waiting = Promise.withResolvers<void>());
      const timer = setTimeout(() => this.fail(new Error("omp did not draw the terminal")), FIRST_SCREEN_MS);
      waiting.promise.finally(() => clearTimeout(timer)).catch(() => {});
    }
    return this.waiting.promise;
  }

  fail(error: Error): void {
    this.waiting?.reject(error);
    this.waiting = undefined;
  }

  /** Returns the new version, or `undefined` when the report changed nothing. */
  apply(report: TerminalReport): number | undefined {
    if (report.cols !== this.cols) return undefined;
    if (report.error || !report.order) {
      this.fail(new Error(report.error ?? "omp could not draw the terminal"));
      return undefined;
    }
    const version = Math.max(Date.now(), this.version + 1);
    if (report.reset) this.parts.clear();
    for (const [id, text] of Object.entries(report.changed ?? {})) this.parts.set(id, { text, version });
    this.order = report.order;
    if (this.parts.size > this.order.length) {
      const kept = new Set(this.order);
      for (const id of this.parts.keys()) if (!kept.has(id)) this.parts.delete(id);
    }
    this.version = version;
    this.waiting?.resolve();
    this.waiting = undefined;
    return version;
  }

  since(version: number): TerminalUpdate {
    const parts: TerminalUpdate["parts"] = [];
    for (const id of this.order) {
      const part = this.parts.get(id);
      if (part && part.version > version) parts.push({ id, text: part.text });
    }
    return { cols: this.cols, version: this.version, order: this.order, parts };
  }
}
