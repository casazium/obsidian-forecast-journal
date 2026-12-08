import { TFile, TFolder, __setRequestHandler, type FakeResponse } from "obsidian";
import { fromFrontmatter, type Forecast } from "../src/journal/schema";

(globalThis as unknown as { window: unknown }).window = globalThis;
(globalThis as unknown as { activeDocument: unknown }).activeDocument = { visibilityState: "visible" };

/** A forecast built from frontmatter, failing loudly if it isn't one. */
export function forecast(fm: Record<string, unknown>, path = "F/x.md"): Forecast {
  const f = fromFrontmatter(path, path.replace(/^.*\//, "").replace(/\.md$/, ""), { type: "forecast", ...fm });
  if (!f) throw new Error(`not a forecast: ${JSON.stringify(fm)}`);
  return f;
}

const FM = /^---\r?\n([\s\S]*?)\r?\n?---(?:\r?\n|$)/;

/**
 * An in-memory vault: notes are text; frontmatter is read back as JSON (what the shim's stringifyYaml
 * writes) so the metadata cache always agrees with the file, as Obsidian's does once it catches up.
 */
export class FakeApp {
  files = new Map<string, string>();
  folders = new Set<string>();
  /** Calls to processFrontMatter, vault.process and vault.create, in order. */
  writes: string[] = [];

  metadataCache = {
    getFileCache: (file: TFile | null) => {
      if (!file) return null;
      const text = this.files.get(file.path);
      if (text === undefined) return null;
      return { frontmatter: this.frontmatterOf(text) };
    },
    fileToLinktext: (file: TFile, _source: string, omitMd = true) => (omitMd ? file.path.replace(/\.md$/, "") : file.path),
    /** Exact path, with or without .md, else the first note with that basename. */
    getFirstLinkpathDest: (link: string) => {
      const p = [link, `${link}.md`].find((x) => this.files.has(x)) ?? [...this.files.keys()].find((x) => x.replace(/^.*\//, "") === `${link}.md`);
      return p ? new TFile(p) : null;
    },
  };

  vault = {
    getMarkdownFiles: () => [...this.files.keys()].filter((p) => p.endsWith(".md")).map((p) => new TFile(p)),
    getAbstractFileByPath: (p: string) => (this.files.has(p) ? new TFile(p) : this.folders.has(p) ? new TFolder(p) : null),
    createFolder: async (p: string) => {
      if (this.folders.has(p)) throw new Error("Folder already exists");
      this.folders.add(p);
    },
    create: async (p: string, text: string) => {
      if (this.files.has(p)) throw new Error("File already exists");
      this.files.set(p, text);
      this.writes.push(`create ${p}`);
      return new TFile(p);
    },
    cachedRead: async (file: TFile) => this.read(file.path),
    read: async (file: TFile) => this.read(file.path),
    process: async (file: TFile, fn: (text: string) => string) => {
      const next = fn(this.read(file.path));
      this.files.set(file.path, next);
      this.writes.push(`process ${file.path}`);
      return next;
    },
  };

  fileManager = {
    renameFile: async (file: TFile, to: string) => {
      if (this.files.has(to)) throw new Error("Destination file already exists");
      this.files.set(to, this.read(file.path));
      this.files.delete(file.path);
      this.writes.push(`rename ${file.path} ${to}`);
    },
    processFrontMatter: async (file: TFile, fn: (fm: Record<string, unknown>) => void) => {
      const text = this.read(file.path);
      const m = FM.exec(text);
      const fm = m ? this.frontmatterOf(text) ?? {} : {};
      fn(fm);
      const eol = text.includes("\r\n") ? "\r\n" : "\n";
      const head = `---${eol}${JSON.stringify(fm)}${eol}---${eol}`;
      this.files.set(file.path, m ? head + text.slice(m[0].length) : head + text);
      this.writes.push(`frontmatter ${file.path}`);
    },
  };

  workspace = { getLeavesOfType: () => [] as unknown[] };

  read(path: string): string {
    const t = this.files.get(path);
    if (t === undefined) throw new Error(`No such file: ${path}`);
    return t;
  }

  /** Add a note with the given frontmatter (JSON, i.e. valid YAML) and body. */
  add(path: string, fm: Record<string, unknown> | null, body = ""): TFile {
    this.files.set(path, fm ? `---\n${JSON.stringify(fm)}\n---\n${body}` : body);
    return new TFile(path);
  }

  fm(path: string): Record<string, unknown> {
    const f = this.frontmatterOf(this.read(path));
    if (!f) throw new Error(`No frontmatter in ${path}`);
    return f;
  }

  body(path: string): string {
    return this.read(path).replace(FM, "");
  }

  private frontmatterOf(text: string): Record<string, unknown> | undefined {
    const m = FM.exec(text);
    if (!m) return undefined;
    try { return JSON.parse(m[1]) as Record<string, unknown>; } catch { return undefined; }
  }
}

export interface Host {
  app: FakeApp;
  kalshiBase(): string;
  folder(): string;
}

export const KB = "https://kalshi.test/trade-api/v2";
export const host = (app: FakeApp, folder = "Forecasts") => ({ app, kalshiBase: () => KB, folder: () => folder }) as unknown as Host & { app: never };

/** Route fake HTTP by URL substring; unmatched URLs return 404. */
export function routes(table: Record<string, FakeResponse | (() => FakeResponse)>) {
  __setRequestHandler((url) => {
    for (const [k, v] of Object.entries(table)) if (url.includes(k)) return typeof v === "function" ? v() : v;
    return { status: 404, json: null };
  });
}

export const ok = (json: unknown): FakeResponse => ({ status: 200, json });

export const kalshiMarket = (m: Record<string, unknown>) => ok({ market: { ticker: "KXTEST", title: "Test market", ...m } });

/** A Gamma market for a Yes/No question. */
export const gamma = (m: Record<string, unknown> = {}) => ({
  slug: "test-market",
  question: "Will it happen?",
  outcomes: '["Yes","No"]',
  outcomePrices: '["0.4","0.6"]',
  clobTokenIds: '["tok-yes","tok-no"]',
  closed: false,
  endDate: "2027-06-30T12:00:00Z",
  events: [{ slug: "test-event" }],
  ...m,
});

/** Local-time ms for "YYYY-MM-DD HH:MM", as the plugin's stamps use. */
export const at = (s: string) => {
  const [d, t = "00:00"] = s.split(" ");
  const [y, mo, da] = d.split("-").map(Number);
  const [h, mi] = t.split(":").map(Number);
  return new Date(y, mo - 1, da, h, mi).getTime();
};

/** A Manifold yes/no question, as `GET /v0/slug/{slug}` returns it. */
export const manifold = (m: Record<string, unknown> = {}) => ({
  id: "abc123",
  slug: "will-it-happen",
  question: "Will it happen?",
  url: "https://manifold.markets/someone/will-it-happen",
  outcomeType: "BINARY",
  probability: 0.37,
  isResolved: false,
  resolution: null,
  closeTime: Date.UTC(2027, 5, 30, 12),
  ...m,
});
