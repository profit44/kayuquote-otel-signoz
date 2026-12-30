# Finding Silent Failures in a Local LLM Agent with OpenTelemetry and SigNoz

An LLM agent can fail every request while nothing throws an exception. The process stays up, every call returns HTTP 200, and a plain error counter stays at zero. The only sign of trouble is that the user never gets a usable answer.

In this tutorial you instrument a small Node.js tool-calling agent with OpenTelemetry, send its traces and metrics to a self-hosted SigNoz, and add one thing most agent demos skip: the **business outcome** of each run, written onto the root span. After that you can filter, group and compare agent runs by whether they actually did their job.

By the end you will be able to:

- run SigNoz locally with Docker and Foundry, and send OTLP traces and metrics to it;
- create `invoke_agent`, `chat` and `execute_tool` spans for a tool-calling agent, following the OpenTelemetry GenAI semantic conventions;
- mark tool calls that return an error payload (instead of throwing) so they show up as errors;
- attach an evaluation outcome such as `correct` or `no_quote` to each trace, and group runs by agent version and outcome in the Trace Explorer.

All code and screenshots below come from a run on one Linux machine. Every number is taken from the saved run files or read back from SigNoz.

## The example: a quoting agent for a furniture workshop

KayuQuote is a quoting assistant for a small custom furniture workshop. A customer writes something like *"Please quote a cabinet with 4 sheets of 18mm plywood and 4 hinges."* The agent has four tools: `lookup_material_price`, `convert_units`, `get_labor_rate` and `submit_quote`. A quote counts as delivered only when `submit_quote` accepts it and the lines and total match a hand-computed expected quote.

The model is `Qwen2.5-3B-Instruct` (Q4_K_M), an open-weight 3B model served locally by llama.cpp's `llama-server`, which exposes an OpenAI-compatible API. Small local models are cheap to run, and they are also the ones that fail quietly.

There are two versions of the agent:

- **naive**: the first version. It often calls `submit_quote` in the same step as the price lookups, before their results exist, and then tells the customer the quote was "rejected due to an internal error".
- **fixed**: a later version with a stricter prompt, a check that refuses premature submits, and a gate that sends the model back to submit the quote if it tries to answer without one.

The naive version is useful here precisely because it fails without crashing.

## Prerequisites

- Linux or macOS with Docker Engine 20.10+ and the Docker Compose v2 plugin, and at least 4 GB of memory for Docker
- Node.js 20.12 or newer (the runs below used Node.js 24.24.0)
- llama.cpp `llama-server` (build 13656) and the model file `Qwen2.5-3B-Instruct-Q4_K_M.gguf`
- The sample code: [kayuquote-otel-signoz on GitHub](https://github.com/profit44/kayuquote-otel-signoz) (Node.js, ES modules)

Versions used: SigNoz v0.158.0 installed with Foundry v0.6.0, OpenTelemetry JS SDK 0.303.0, `openai` Node SDK 7.x.

## Step 1: Run SigNoz locally

SigNoz stores traces, metrics and logs in ClickHouse and receives OpenTelemetry data on ports 4317 (gRPC) and 4318 (HTTP). Foundry is the installer SigNoz currently supports for Docker.

Install `foundryctl`:

```bash
curl -fsSL https://signoz.io/foundry.sh | bash
```

Create a `casting.yaml` that asks Foundry for a Docker Compose deployment:

```yaml
apiVersion: v1alpha1
kind: Installation
metadata:
  name: signoz
spec:
  deployment:
    flavor: compose
    mode: docker
```

Deploy the stack:

```bash
foundryctl cast -f casting.yaml
```

Check that the containers are up. You should see ClickHouse, ClickHouse Keeper, Postgres, the SigNoz backend and the collector (`signoz-ingester-1`):

```bash
docker ps
```

Open `http://localhost:8080` and create the first admin account. This step matters: until an organization exists, the collector cannot register with the SigNoz backend. In our setup it kept a placeholder configuration with no OTLP receiver, and every export to port 4318 failed with `read ECONNRESET`. After creating the account and restarting the collector container, port 4318 answered normally.

## Step 2: Start the local model

Start `llama-server` with the model. `--jinja` enables the chat template that tool calling needs, `-c 16384` sets the context size, and `-t 8` uses 8 CPU threads:

```bash
./llama-server -m models/Qwen2.5-3B-Instruct-Q4_K_M.gguf --port 8091 -c 16384 -t 8 --jinja --alias qwen2.5-3b-instruct
```

Check that it is ready:

```bash
curl http://localhost:8091/health
```

## Step 3: Set up OpenTelemetry in the agent

Install the SDK and the OTLP exporters in the sample app:

```bash
npm install @opentelemetry/api @opentelemetry/sdk-node @opentelemetry/resources @opentelemetry/semantic-conventions @opentelemetry/exporter-trace-otlp-proto @opentelemetry/exporter-metrics-otlp-proto @opentelemetry/sdk-metrics openai
```

`src/telemetry.mjs` starts the SDK. It sends traces and metrics over OTLP/HTTP to the local SigNoz, and sets `service.name` plus a `service.version` taken from `AGENT_VERSION`, so each agent version is labelled:

```js
import { NodeSDK } from "@opentelemetry/sdk-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from "@opentelemetry/semantic-conventions";

const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT || "http://localhost:4318";

export const sdk = new NodeSDK({
  resource: resourceFromAttributes({
    [ATTR_SERVICE_NAME]: process.env.OTEL_SERVICE_NAME || "kayuquote-agent",
    [ATTR_SERVICE_VERSION]: process.env.AGENT_VERSION || "dev",
    "deployment.environment.name": process.env.DEPLOY_ENV || "local-eval",
  }),
  traceExporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }),
  metricReaders: [
    new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter({ url: `${endpoint}/v1/metrics` }),
      exportIntervalMillis: 5000,
    }),
  ],
});

sdk.start();
```

The app loads this file with `node --import ./src/telemetry.mjs`, so the SDK is running before the agent code executes.

## Step 4: Create spans for the agent loop

The OpenTelemetry GenAI semantic conventions name the spans of an agent run: `invoke_agent <agent>` for the whole run, `chat <model>` for each model call, and `execute_tool <tool>` for each tool call. The conventions are still evolving, so treat the attribute names as a snapshot.

Each customer request becomes one trace. The root span is created manually, because its outcome is only known after the run finishes:

```js
const agentSpan = tracer.startSpan(`invoke_agent ${agentName}`, {
  attributes: {
    "gen_ai.operation.name": "invoke_agent",
    "gen_ai.agent.name": agentName,
    "gen_ai.request.model": model,
    "gen_ai.input.messages": JSON.stringify([{ role: "user", parts: [{ type: "text", content: request.text }] }]),
    "kayu.request_id": request.id,
    "kayu.variant": variant,
  },
});
```

Child spans are created with a small helper that parents them to the agent span and always ends them:

```js
async function inSpan(name, attributes, parent, fn) {
  const span = tracer.startSpan(name, { attributes }, trace.setSpan(context.active(), parent));
  try {
    return await fn(span);
  } catch (e) {
    span.recordException(e);
    span.setStatus({ code: SpanStatusCode.ERROR, message: String(e?.message ?? e) });
    throw e;
  } finally {
    span.end();
  }
}
```

Each model call gets a `chat` span with the token usage reported by the server:

```js
const res = await inSpan(
  `chat ${model}`,
  {
    "gen_ai.operation.name": "chat",
    "gen_ai.provider.name": "llama.cpp",
    "gen_ai.request.model": model,
    "kayu.variant": variant,
    "kayu.step": step,
  },
  agentSpan,
  async (chatSpan) => {
    const r = await client.chat.completions.create({ model, messages, tools: toolDefs, temperature: 0, max_tokens: 512 });
    chatSpan.setAttribute("gen_ai.response.finish_reasons", [r.choices[0]?.finish_reason ?? "unknown"]);
    chatSpan.setAttribute("gen_ai.usage.input_tokens", r.usage?.prompt_tokens ?? 0);
    chatSpan.setAttribute("gen_ai.usage.output_tokens", r.usage?.completion_tokens ?? 0);
    return r;
  },
);
```

## Step 5: Mark tool failures that do not throw

This is where silent failures hide. When `submit_quote` rejects a quote, it does not throw. It returns a normal JSON payload such as `{"ok": false, "error": "quote rejected"}`. If the span is closed without looking at that payload, the tool call looks healthy.

The fixed version records the payload and marks the span as an error when the tool reports failure:

```js
toolSpan.setAttribute("gen_ai.tool.call.result", JSON.stringify(out).slice(0, 4000));
toolSpan.setAttribute("kayu.tool_ok", out.ok !== false);
if (out.ok === false) {
  stats.tool_failures++;
  // A tool that returns {"ok":false} is a failed tool call even though nothing threw.
  if (variant === "fixed") {
    toolSpan.setStatus({ code: SpanStatusCode.ERROR, message: "internal_error" });
    toolSpan.setAttribute("error.type", String(out.error ?? "tool_failed"));
  }
}
```

The naive version stores the same result but never sets the error status. Keeping that difference makes the gap visible in SigNoz.

## Step 6: Record the business outcome on the root span

A trace can show every step and still not say whether the customer got a correct quote. The sample app runs labelled requests, so after each run it compares the accepted quote with the expected one and writes the result to the root span. A missing or wrong quote marks the root span as an error:

```js
const run = await runAgent({ request, variant, set });
const score = scoreRun(run, request);

// The evaluation label is only known after the run, so it is written to the root span here.
run.rootSpan.setAttribute("kayu.outcome", score.outcome); // "correct", "wrong" or "no_quote"
run.rootSpan.setAttribute("kayu.expected_total", score.expected_total);
if (score.got_total != null) run.rootSpan.setAttribute("kayu.got_total", score.got_total);
// A wrong or missing quote is a failed request even though no exception was thrown.
if (score.outcome !== "correct") run.rootSpan.setStatus({ code: 2, message: score.outcome });
run.rootSpan.end();

runs.add(1, { "kayu.variant": variant, "kayu.set": set, "kayu.outcome": score.outcome });
```

In production you rarely have labels. The same pattern still works with a cheaper outcome signal that the application already knows, for example "quote accepted by `submit_quote`", "order confirmed by the user", or "answer passed a validation check".

## Step 7: Run both versions

Install dependencies, then run the 6 development requests and the 4 holdout requests for each version. The holdout requests were never used while fixing the agent:

```bash
npm install
```

```bash
for v in naive fixed; do
  for s in dev holdout; do
    AGENT_VERSION=kayuquote-$v node --import ./src/telemetry.mjs src/run.mjs --set $s --variant $v
  done
done
```

Each line printed is one request, with its trace id, wall time, token counts and outcome. The results from our run:

| Set | Version | Correct quotes | Avg wall time per request | Input tokens |
|---|---|---|---|---|
| dev (6) | naive | 0/6 | 59.9 s | 21,133 |
| dev (6) | fixed | 6/6 | 46.6 s | 48,066 |
| holdout (4) | naive | 0/4 | 62.5 s | 15,640 |
| holdout (4) | fixed | 3/4 | 30.4 s | 23,703 |

The naive version delivered no correct quote in 10 requests. The fixed version delivered 9 of 10, and used more input tokens on the dev set because it kept working instead of giving up after two model calls. These are CPU inference times on one machine, so treat the seconds as relative, not as a benchmark.

## Step 8: Look at the runs in SigNoz

Open **Traces → Trace Explorer**, switch to **List View**, and filter the root spans:

```text
name LIKE 'invoke_agent%'
```

Add the columns `kayu.variant`, `kayu.request_id` and `kayu.outcome`. Every naive run shows `no_quote`, and the fixed runs show `correct` except one.

![Trace Explorer list of agent runs with variant, request id and outcome columns](images/01-agent-runs-list.webp)

*Each row is one customer request. The outcome column shows which runs delivered a correct quote.*

### The naive failure

Open the naive run for `hold-01` (trace `3e960d4aca859ba5cbd57e0aa13f207f`). The trace has 7 spans and took 56.37 s. The model called the tools, then spent a second long model call writing a reply that says the quote was rejected.

![Trace waterfall of the naive agent for hold-01](images/02-naive-hold01-trace.webp)

*Naive version, hold-01: two model calls take almost all of the 56 s, and the root span is red because the outcome was `no_quote`.*

Click the `execute_tool submit_quote` span. Its status is **Unset**, yet its attributes tell the story: `kayu.premature_submit = true`, `kayu.tool_ok = false`, and `gen_ai.tool.call.result = {"ok":false,"error":"quote rejected"}`. The tool refused the quote, and nothing in the span status says so.

![Span details of the naive submit_quote call showing status Unset and ok false](images/04-naive-submit-quote-span.webp)

*The rejected `submit_quote` call in the naive version: status Unset, `kayu.tool_ok` false.*

### The fixed run

Now open the fixed run for the same request, `hold-01` (trace `020ab0471d0eb10bf101c0b496e95f74`). It has 9 spans and took 14.59 s. The model looks up both materials, gets the labor rate, submits the quote on its own step, and replies: *"Your quote has been submitted. The total cost is Rp1.922.000."*

![Trace waterfall of the fixed agent for hold-01](images/03-fixed-hold01-trace.webp)

*Fixed version, hold-01: lookups and labor happen before `submit_quote`, and the trace has no errors.*

### Where the fixed version still fails

The fixed version failed on `hold-02`, an Indonesian wardrobe request (trace `3feebb601b723ecca391547d17af8b3a`). Here the error status helps: the failed `submit_quote` spans are red, because the fixed version marks rejected tool results as errors. The span results show the cause: the model counted the HPL laminate sheets as board sheets when it asked for the labor rate, and `submit_quote` kept rejecting the labor value until the loop guard stopped the run with `kayu.stop_reason = loop_guard`.

![Trace waterfall of the fixed agent failing on hold-02 with red submit_quote spans](images/05-fixed-hold02-failed-trace.webp)

*Fixed version, hold-02: repeated `submit_quote` rejections are marked as errors, so the failing step is visible without opening every span.*

## Step 9: Group runs by version and outcome

In the Trace Explorer, switch to **Table**, keep the filter `name LIKE 'invoke_agent%'`, use `count()`, and group by `kayu.variant` and `kayu.outcome`.

![Table view counting agent runs grouped by variant and outcome](images/06-outcome-by-variant-table.webp)

*Runs grouped by version and outcome: naive 10 `no_quote`; fixed 9 `correct` and 1 `no_quote`.*

This one table is the comparison you want after changing a prompt or a tool: not "did it crash", but "did it deliver". The app also exports the metrics `kayuquote.runs`, `kayuquote.run.duration` and `kayuquote.tokens` with the same labels, which you can chart in the Metrics Explorer or use for alerts.

## What to watch out for

- **Outcome labels are only as good as their definition.** Here "correct" means the accepted quote matches hand-labelled lines and totals. Pick an outcome that matches what your users care about.
- **Prompt and response content is stored in span attributes** (`gen_ai.input.messages`, `gen_ai.tool.call.result`). That is useful for debugging, but customer messages can contain personal data. Truncate or redact them before sending telemetry from production.
- **Local CPU inference is slow.** Most of each trace is model time, which is why the chat spans dominate the waterfall.

## Conclusion

You ran SigNoz locally, instrumented a Node.js tool-calling agent with `invoke_agent`, `chat` and `execute_tool` spans, and sent its traces and metrics over OTLP. You marked tool calls that fail without throwing, and you attached a business outcome to each root span. With that outcome you could see that the naive agent delivered 0 of 10 correct quotes while never crashing, and that the fixed agent delivered 9 of 10, with the remaining failure visible as red tool spans.

Next, you can:

- read SigNoz's guide to [AI agent observability with OpenTelemetry](https://signoz.io/blog/opentelemetry-ai-agent-observability/);
- review [instrumenting Node.js applications with OpenTelemetry](https://signoz.io/opentelemetry/nodejs/);
- follow the [OpenTelemetry GenAI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/) as they evolve;
- add an alert on the share of runs whose outcome is not `correct`.

The full source code for this tutorial is available in [kayuquote-otel-signoz on GitHub](https://github.com/profit44/kayuquote-otel-signoz).

*Disclosure: An AI assistant did the technical work and wrote the draft of this article.*
