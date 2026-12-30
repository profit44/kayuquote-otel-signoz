// Runs the labelled quote requests through one agent variant and records the outcome on each trace.
// usage: node --import ./src/telemetry.mjs src/run.mjs --set dev|holdout --variant naive|fixed [--only id]
import fs from "node:fs";
import { metrics } from "@opentelemetry/api";
import { sdk } from "./telemetry.mjs";
import { runAgent } from "./agent.mjs";
import { scoreRun } from "./truth.mjs";

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith("--") ? [...a, [v.slice(2), arr[i + 1]?.startsWith("--") || arr[i + 1] == null ? true : arr[i + 1]]] : a), []));
const set = args.set ?? "dev";
const variant = args.variant === "fixed" ? "fixed" : "naive";
let requests = JSON.parse(fs.readFileSync(new URL(`../data/requests.${set}.json`, import.meta.url), "utf8"));
if (args.only) requests = requests.filter((r) => r.id === args.only);

const meter = metrics.getMeter("kayuquote");
const runs = meter.createCounter("kayuquote.runs", { description: "Quote requests handled, by variant and outcome" });
const duration = meter.createHistogram("kayuquote.run.duration", { unit: "s", description: "Wall time per quote request" });
const tokens = meter.createCounter("kayuquote.tokens", { description: "LLM tokens used, by variant and direction" });

const results = [];
for (const request of requests) {
  const t0 = Date.now();
  const run = await runAgent({ request, variant, set });
  const score = scoreRun(run, request);
  const wall = (Date.now() - t0) / 1000;

  // The evaluation label is only known after the run, so it is written to the root span here.
  run.rootSpan.setAttribute("kayu.outcome", score.outcome);
  run.rootSpan.setAttribute("kayu.expected_total", score.expected_total);
  if (score.got_total != null) run.rootSpan.setAttribute("kayu.got_total", score.got_total);
  // A wrong or missing quote is a failed request even though no exception was thrown.
  if (score.outcome !== "correct") run.rootSpan.setStatus({ code: 2, message: score.outcome });
  run.rootSpan.end();

  const labels = { "kayu.variant": variant, "kayu.set": set, "kayu.outcome": score.outcome };
  runs.add(1, labels);
  duration.record(wall, labels);
  tokens.add(run.stats.input_tokens, { "kayu.variant": variant, "gen_ai.token.type": "input" });
  tokens.add(run.stats.output_tokens, { "kayu.variant": variant, "gen_ai.token.type": "output" });

  const row = { id: request.id, set, variant, trace_id: run.traceId, wall_s: Number(wall.toFixed(1)), stop: run.stopReason, ...run.stats, ...score, final: run.finalText };
  results.push(row);
  console.log(JSON.stringify(row));
}
fs.mkdirSync("runs", { recursive: true });
const out = `runs/${set}-${variant}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
fs.writeFileSync(out, JSON.stringify(results, null, 2));
const correct = results.filter((r) => r.outcome === "correct").length;
console.log(`${variant} ${set}: ${correct}/${results.length} correct. saved ${out}`);
await sdk.shutdown();
