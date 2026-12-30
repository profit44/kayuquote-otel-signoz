# KayuQuote + OpenTelemetry + SigNoz

Companion code for the tutorial **[Finding Silent Failures in a Local LLM Agent with OpenTelemetry and SigNoz](ARTICLE.md)**, a sample article for the SigNoz technical writer program.

Node.js tool-calling quoting agent instrumented with OpenTelemetry and exporting traces and metrics over OTLP/HTTP to a local SigNoz at http://localhost:4318.

The agent, tools, catalog, labelled requests and scoring come from https://github.com/profit44/kayuquote-sentry-agent (MIT). The Sentry instrumentation was replaced with OpenTelemetry in `src/agent.mjs`, `src/telemetry.mjs` and `src/run.mjs`.

## Run

Requires Node.js 20.12 or newer.

1. Start SigNoz with `foundryctl cast -f casting.yaml` (see [casting.yaml](casting.yaml) and https://signoz.io/docs/install/docker/). Create the first admin account at http://localhost:8080, otherwise the collector does not open ports 4317/4318.
2. Start the model:
   ```bash
   ./llama-server -m models/Qwen2.5-3B-Instruct-Q4_K_M.gguf --port 8091 -c 16384 -t 8 --jinja --alias qwen2.5-3b-instruct
   ```
3. Install and run from the root of this repository:
   ```bash
   npm ci
   for v in naive fixed; do for s in dev holdout; do AGENT_VERSION=kayuquote-$v node --import ./src/telemetry.mjs src/run.mjs --set $s --variant $v; done; done
   ```

Results from 30 December 2026 are in `runs/`: naive 0/6 dev and 0/4 holdout; fixed 6/6 dev and 3/4 holdout.

![Trace Explorer list of agent runs](images/01-agent-runs-list.webp)

## AI assistance

An AI assistant did the technical work and wrote the draft of the companion article.

## License

[MIT](LICENSE)
