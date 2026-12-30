// Extract (quantity, material) pairs from the customer's own message. No labels, no model.
import { findMaterial } from "./catalog.mjs";

const WORDNUM = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, satu: 1, dua: 2, tiga: 3, empat: 4, lima: 5, enam: 6, tujuh: 7, delapan: 8, sembilan: 9, sepuluh: 10 };
const NUMSRC = "(\\d+|" + Object.keys(WORDNUM).join("|") + ")";

export function statedItems(text) {
  const t = String(text).toLowerCase();
  const out = new Map();
  const re = new RegExp(NUMSRC + "\\s+(?:(?:sheets?|lembar|meters?|metres?|pairs?|liters?|litres?)\\s+)?(?:of\\s+)?", "g");
  let m;
  while ((m = re.exec(t))) {
    const qty = WORDNUM[m[1]] ?? Number(m[1]);
    const rest = t.slice(m.index + m[0].length);
    // take words until a separator, then match the longest prefix that names a material
    const chunk = rest.split(/,|\.|;| and | dan | with | using |:/)[0].trim();
    const words = chunk.split(/\s+/);
    let mat = null;
    for (let n = words.length; n >= 1 && !mat; n--) mat = exactMaterial(words.slice(0, n).join(" "));
    if (!mat) mat = findMaterial(words.slice(0, 3).join(" "));
    if (mat && !out.has(mat.sku)) out.set(mat.sku, qty);
  }
  return out;
}

import { catalog } from "./catalog.mjs";
function exactMaterial(phrase) {
  const p = phrase.replace(/s$/, "");
  for (const x of catalog.materials) {
    const names = [x.sku.toLowerCase(), x.name.toLowerCase(), ...x.aliases.map((a) => a.toLowerCase())];
    if (names.some((n) => n === phrase || n === p || n.replace(/s$/, "") === p)) return x;
  }
  return null;
}
