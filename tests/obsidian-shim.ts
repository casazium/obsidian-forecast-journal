/**
 * Just enough of the `obsidian` module for the plugin's logic to run in Node. Tests import it as
 * "obsidian" (the bundler aliases it), so they share this module instance with the code under test.
 *
 * HTTP: by default `requestUrl` really fetches (for LIVE tests). Unit tests install a handler with
 * `__setRequestHandler` and every request goes there instead; `__requests` records the URLs asked for.
 */
export interface FakeResponse { status: number; json?: unknown }
type Handler = (url: string) => FakeResponse | Promise<FakeResponse>;
let handler: Handler | null = null;
export const __requests: string[] = [];

export function __setRequestHandler(h: Handler | null) {
  handler = h;
  __requests.length = 0;
}

export async function requestUrl(o: { url: string; throw?: boolean }) {
  __requests.push(o.url);
  if (handler) {
    const r = await handler(o.url);
    return { status: r.status, json: r.json ?? null, text: JSON.stringify(r.json ?? null) };
  }
  const r = await fetch(o.url);
  const text = await r.text();
  let json: unknown; try { json = JSON.parse(text); } catch { json = null; }
  return { status: r.status, json, text };
}

export class TAbstractFile { constructor(public path = "") {} }
export class TFile extends TAbstractFile {
  basename: string;
  extension = "md";
  constructor(path = "", basename?: string) {
    super(path);
    this.basename = basename ?? (path.split("/").pop() ?? "").replace(/\.md$/, "");
  }
}
export class TFolder extends TAbstractFile {}

export const normalizePath = (p: string) => p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
/** JSON is valid YAML, and lets the fake vault read frontmatter back without a YAML parser. */
export const stringifyYaml = (o: unknown) => JSON.stringify(o) + "\n";

export class Notice {
  static log: string[] = [];
  messageEl = { addClass() {}, addEventListener() {} };
  constructor(public message: string) { Notice.log.push(message); }
}

export const debounce = <T extends (...a: never[]) => unknown>(fn: T) => fn;

// UI classes: only need to exist so modules that extend them can load.
export class Component { load() {} unload() {} addChild<T>(c: T) { return c; } register() {} registerEvent() {} }
export class MarkdownRenderChild extends Component { constructor(public containerEl: unknown) { super(); } }
export class Modal { constructor(public app: unknown) {} open() {} close() {} }
export class Plugin {}
export class PluginSettingTab {}
export class Setting {}
export class ButtonComponent {}
export class DropdownComponent {}
export class TextComponent {}
export class MarkdownView {}
export const editorInfoField = {};
export const editorLivePreviewField = {};
