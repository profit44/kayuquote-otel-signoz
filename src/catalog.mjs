import fs from "node:fs";
export const catalog = JSON.parse(fs.readFileSync(new URL("../data/catalog.json", import.meta.url), "utf8"));

export function findMaterial(query) {
  const q = String(query ?? "").toLowerCase().trim();
  if (!q) return null;
  let best = null;
  for (const m of catalog.materials) {
    const names = [m.sku.toLowerCase(), m.name.toLowerCase(), ...m.aliases.map((a) => a.toLowerCase())];
    for (const n of names) {
      if (q === n) return m;
      if ((q.includes(n) || n.includes(q)) && (!best || n.length > best.len)) best = { m, len: n.length };
    }
  }
  return best?.m ?? null;
}

export function jobType(text) {
  const t = String(text).toLowerCase();
  if (/wardrobe|lemari pakaian|lemari baju/.test(t)) return "wardrobe";
  if (/shelf|shelves|rak/.test(t)) return "shelf";
  if (/table|meja/.test(t)) return "table";
  return "cabinet";
}
