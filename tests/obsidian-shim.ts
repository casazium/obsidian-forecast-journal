export async function requestUrl(o: { url: string }) {
  const r = await fetch(o.url);
  const text = await r.text();
  let json: unknown; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}
export class TFile { constructor(public path = "", public basename = "") {} }
export const normalizePath = (p: string) => p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
export const stringifyYaml = (o: unknown) => JSON.stringify(o);
