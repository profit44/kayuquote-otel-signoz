// Deterministic ground truth from the labelled expected quantities in data/requests.*.json and the catalog.
// The labels were written by hand from each request; no model is involved in scoring.
import { catalog, jobType } from "./catalog.mjs";

export function expectedQuote(request) {
  const lines = Object.entries(request.expected).map(([sku, quantity]) => {
    const m = catalog.materials.find((x) => x.sku === sku);
    return { sku, quantity, unit_price: m.price, unit: m.unit };
  });
  const sheets = lines.filter((l) => l.unit === "sheet" && !l.sku.startsWith("HPL")).reduce((a, l) => a + l.quantity, 0);
  const jt = jobType(request.text);
  const labor = catalog.labor[jt].base + catalog.labor[jt].per_sheet * sheets;
  const materials = lines.reduce((a, l) => a + l.quantity * l.unit_price, 0);
  return { job_type: jt, lines, sheets, labor, materials, total: materials + labor };
}

export function scoreRun(run, request) {
  const exp = expectedQuote(request);
  const q = run.acceptedQuote;
  if (!q) return { outcome: "no_quote", expected_total: exp.total };
  const sameLines = exp.lines.length === q.lines.length && exp.lines.every((e) => q.lines.some((l) => l.sku === e.sku && Number(l.quantity) === e.quantity && Number(l.unit_price) === e.unit_price));
  const totalOk = Number(q.total) === exp.total;
  return { outcome: sameLines && totalOk ? "correct" : "wrong", expected_total: exp.total, got_total: q.total, lines_match: sameLines };
}
