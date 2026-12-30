// Tools for the KayuQuote agent. Each tool has a "naive" (v1) and "fixed" (v2) behaviour.
// v1 bugs are realistic harness bugs, not scripted model outputs: the model decides what to call.
import { catalog, findMaterial, jobType } from "./catalog.mjs";
import { statedItems } from "./parse.mjs";

const UNIT_ALIASES = {
  mm: "mm", millimeter: "mm", millimeters: "mm", milimeter: "mm",
  cm: "cm", centimeter: "cm", centimeters: "cm", centimetre: "cm", sentimeter: "cm",
  m: "m", meter: "m", meters: "m", metre: "m",
};

export function makeTools({ variant, requestText, state }) {
  const fixed = variant === "fixed";

  return {
    lookup_material_price: {
      description: "Look up the unit price (IDR) of a material from the workshop price list.",
      parameters: { type: "object", properties: { material: { type: "string", description: "Material name, e.g. '18mm plywood'" } }, required: ["material"] },
      run: async ({ material }) => {
        state.lookups.push(String(material));
        const m = findMaterial(material);
        if (!fixed) {
          // BUG 1 (v1): returns the whole price list with long descriptions on every lookup (context bloat),
          // and reports an unknown material as ok:true with price null (silent failure).
          const full = catalog.materials.map((x) => ({
            ...x,
            description: `${x.name} (${x.sku}). Sold per ${x.unit}. Workshop stock item, stored indoors, moisture checked on arrival, offcuts kept for edge banding and sample boards. Price in ${catalog.currency} per ${x.unit}.`,
          }));
          return { ok: true, query: material, match: m ? { sku: m.sku, name: m.name, unit: m.unit, price: m.price } : null, price_list: full, currency: catalog.currency };
        }
        if (!m) return { ok: false, error: "unknown_material", query: material, known_materials: catalog.materials.map((x) => x.name) };
        return { ok: true, sku: m.sku, name: m.name, unit: m.unit, unit_price: m.price, currency: catalog.currency };
      },
    },

    convert_units: {
      description: "Convert a length between mm, cm and m.",
      parameters: { type: "object", properties: { value: { type: "number" }, from_unit: { type: "string" }, to_unit: { type: "string" } }, required: ["value", "from_unit", "to_unit"] },
      run: async ({ value, from_unit, to_unit }) => {
        const toMm = { mm: 1, cm: 10, m: 1000 };
        const f = fixed ? UNIT_ALIASES[String(from_unit).toLowerCase().trim()] : String(from_unit);
        const t = fixed ? UNIT_ALIASES[String(to_unit).toLowerCase().trim()] : String(to_unit);
        if (!toMm[f] || !toMm[t] || !Number.isFinite(Number(value))) {
          // Returns a normal JSON result, not an exception: invisible to error monitoring unless the span is marked.
          return { ok: false, error: "unsupported_unit", from_unit, to_unit, accepted: ["mm", "cm", "m"] };
        }
        return { ok: true, value: (Number(value) * toMm[f]) / toMm[t], unit: t };
      },
    },

    get_labor_rate: {
      description: fixed
        ? "Get labor cost (IDR) for a job type and the number of board sheets (plywood, MDF, blockboard). HPL laminate sheets and hardware do not count as sheets."
        : "Get labor cost (IDR) for a job type and number of sheets.",
      parameters: { type: "object", properties: { job_type: { type: "string", enum: ["cabinet", "shelf", "table", "wardrobe"] }, sheets: { type: "number" } }, required: ["job_type", "sheets"] },
      run: async ({ job_type, sheets }) => {
        const jt = String(job_type ?? "").toLowerCase();
        const l = catalog.labor[jt];
        if (!l) return { ok: false, error: "unknown_job_type", job_type };
        const n = Number(sheets);
        if (!Number.isFinite(n)) return { ok: false, error: "invalid_sheets", sheets };
        state.lastLabor = l.base + l.per_sheet * n;
        state.lastJobType = jt;
        return { ok: true, job_type: jt, labor: l.base + l.per_sheet * n, currency: catalog.currency };
      },
    },

    submit_quote: {
      ...(fixed
        ? {
            // v4 contract: the tool is the calculator. The model chooses SKUs and quantities; the tool prices each
            // line from the catalog and computes the total, so a 3B model never has to do arithmetic.
            description: "Submit the final quote, only after you have seen every lookup_material_price and get_labor_rate result. lines: one {sku, quantity} per item the customer asked for, with the exact sku from lookup_material_price and the quantity the customer stated, in the catalog unit (sheet, meter, piece, pair, liter). labor: the labor value from get_labor_rate. The tool prices the lines and computes the total.",
            parameters: {
              type: "object",
              properties: {
                lines: { type: "array", items: { type: "object", properties: { sku: { type: "string" }, quantity: { type: "number" }, unit_price: { type: "number", description: "optional, checked against the catalog" } }, required: ["sku", "quantity"] } },
                labor: { type: "number" },
                total: { type: "number", description: "optional, the tool computes it" },
              },
              required: ["lines", "labor"],
            },
          }
        : {
            description: "Submit the final quote. lines: array of {sku, quantity, unit_price}. labor: labor cost in IDR. total: grand total in IDR.",
            parameters: {
              type: "object",
              properties: {
                lines: { type: "array", items: { type: "object", properties: { sku: { type: "string" }, quantity: { type: "number" }, unit_price: { type: "number" } }, required: ["sku", "quantity", "unit_price"] } },
                labor: { type: "number" },
                total: { type: "number" },
              },
              required: ["lines", "labor", "total"],
            },
          }),
      run: async (args) => {
        state.submits += 1;
        const lines = Array.isArray(args?.lines) ? args.lines : [];
        if (!fixed) {
          const errors = [];
          if (!lines.length) errors.push("lines must be a non-empty array");
          for (const [i, ln] of lines.entries()) {
            const m = catalog.materials.find((x) => x.sku === ln?.sku);
            if (!m) errors.push(`lines[${i}].sku '${ln?.sku}' is not a catalog SKU`);
            if (!Number.isFinite(Number(ln?.quantity))) errors.push(`lines[${i}].quantity must be a number`);
            if (!Number.isFinite(Number(ln?.unit_price))) errors.push(`lines[${i}].unit_price must be a number`);
          }
          if (!Number.isFinite(Number(args?.labor))) errors.push("labor must be a number");
          if (!Number.isFinite(Number(args?.total))) errors.push("total must be a number");
          if (errors.length) {
            state.lastBadSubmit = JSON.stringify(args);
            // BUG 3 (v1): vague rejection with no detail, so the model cannot tell what to fix.
            return { ok: false, error: "quote rejected" };
          }
          // BUG 4 (v1): any well-formed quote is accepted; prices, labor and arithmetic are trusted as-is.
          state.acceptedQuote = { lines, labor: Number(args.labor), total: Number(args.total) };
          return { ok: true, quote_id: "Q-" + Math.random().toString(36).slice(2, 8).toUpperCase(), total: Number(args.total) };
        }

        // ---- v2+ validation: every error says exactly what to change ----
        const errors = [];
        if (!lines.length) errors.push("lines must be a non-empty array with one {sku, quantity} per requested item");
        const priced = [];
        for (const [i, ln] of lines.entries()) {
          const m = catalog.materials.find((x) => x.sku === ln?.sku);
          if (!m) {
            const guess = findMaterial(String(ln?.sku ?? "").replace(/[-_]+/g, " "));
            errors.push(guess
              ? `lines[${i}].sku '${ln?.sku}' is not a catalog SKU. Did you mean '${guess.sku}' (${guess.name}, ${guess.price} IDR per ${guess.unit})? Call lookup_material_price to confirm, then resubmit.`
              : `lines[${i}].sku '${ln?.sku}' is not a catalog SKU. Call lookup_material_price for that item and use the sku it returns.`);
            continue;
          }
          const q = Number(ln?.quantity);
          if (!Number.isFinite(q) || q <= 0) { errors.push(`lines[${i}].quantity must be a positive number of ${m.unit}s`); continue; }
          if (ln.unit_price != null && Number(ln.unit_price) !== m.price) errors.push(`lines[${i}].unit_price ${ln.unit_price} does not match the catalog price ${m.price} for ${m.sku}; use ${m.price} or omit unit_price`);
          priced.push({ sku: m.sku, quantity: q, unit_price: m.price, unit: m.unit });
        }
        const skus = priced.map((p) => p.sku);
        for (const s of new Set(skus)) if (skus.filter((x) => x === s).length > 1) errors.push(`${s} appears more than once; send one line per SKU`);
        if (!Number.isFinite(Number(args?.labor))) errors.push("labor must be the number returned by get_labor_rate");
        else if (state.lastLabor == null) errors.push("call get_labor_rate before submit_quote and pass its labor value");
        else if (Number(args.labor) !== state.lastLabor) errors.push(`labor ${args.labor} does not match the get_labor_rate result ${state.lastLabor}`);
        // Workshop labor policy: base + per_sheet x board sheets (HPL laminate is a surface finish, not a board).
        const jt = state.lastJobType;
        const boardSheets = priced.filter((p) => p.unit === "sheet" && !p.sku.startsWith("HPL")).reduce((a, p) => a + p.quantity, 0);
        const wantJob = jobType(requestText);
        if (jt && jt !== wantJob) errors.push(`job_type '${jt}' does not match the request, which is a ${wantJob}; call get_labor_rate again with job_type '${wantJob}'`);
        else if (jt && state.lastLabor != null && Number(args?.labor) === state.lastLabor) {
          const policy = catalog.labor[jt].base + catalog.labor[jt].per_sheet * boardSheets;
          if (policy !== state.lastLabor) errors.push(`labor was looked up for the wrong sheet count: these lines contain ${boardSheets} board sheets (HPL laminate excluded), so call get_labor_rate with sheets=${boardSheets} and use its labor value`);
        }
        errors.push(...checkQuantities(requestText, priced));
        if (errors.length) {
          const key = JSON.stringify(args);
          const repeated = state.lastBadSubmit === key;
          state.lastBadSubmit = key;
          return { ok: false, error: "validation_failed", details: errors, repeated_identical_payload: repeated };
        }
        const materials = priced.reduce((a, p) => a + p.quantity * p.unit_price, 0);
        const total = materials + Number(args.labor);
        // The model's own total (if it sent one) is kept for observability only; the tool's arithmetic wins.
        state.modelTotal = args?.total ?? null;
        state.acceptedQuote = { lines: priced.map(({ unit, ...r }) => r), labor: Number(args.labor), materials, total };
        // Give the model display strings to copy, not raw integers to re-format (observed: 1583000 -> "Rp15,830,000").
        const rp = (n) => "Rp" + Number(n).toLocaleString("id-ID");
        return { ok: true, quote_id: "Q-" + Math.random().toString(36).slice(2, 8).toUpperCase(), lines: priced, materials, labor: Number(args.labor), total, currency: catalog.currency, total_text: rp(total), summary_text: `Materials ${rp(materials)} + labor ${rp(Number(args.labor))} = total ${rp(total)}` };
      },
    },
  };
}

function checkQuantities(requestText, lines) {
  const errs = [];
  const expected = Object.fromEntries(statedItems(requestText));
  for (const ln of lines) {
    if (expected[ln.sku] != null && Number(ln.quantity) !== expected[ln.sku]) errs.push(`quantity ${ln.quantity} for ${ln.sku} does not match the customer's request: ${expected[ln.sku]} ${ln.unit ?? ""}`.trim() + `. Quantities stay in the catalog unit exactly as the customer said; do not convert them.`);
  }
  if (Object.keys(expected).length) for (const ln of lines) if (expected[ln.sku] == null) errs.push(`${ln.sku} was not requested by the customer; remove that line`);
  for (const sku of Object.keys(expected)) if (!lines.some((l) => l.sku === sku)) errs.push(`missing line for ${sku}, which the customer asked for (${expected[sku]}). Look it up and add it.`);
  return errs;
}

export { jobType };
