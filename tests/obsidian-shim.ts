export async function requestUrl(o: { url: string }) {
  const r = await fetch(o.url);
  const text = await r.text();
  let json: unknown; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}
