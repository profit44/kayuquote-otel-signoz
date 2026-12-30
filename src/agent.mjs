import { trace, context, SpanStatusCode } from "@opentelemetry/api";

const tracer = trace.getTracer("kayuquote-agent");

// Runs fn inside a child span of parent. The model call itself is wrapped the same way ("chat <model>").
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
import OpenAI from "openai";
import { makeTools, jobType } from "./tools.mjs";

const SYSTEM = `You are KayuQuote, a quoting assistant for a small custom furniture workshop in Indonesia.
For every customer request:
1. Call lookup_material_price for each material the customer mentions.
2. If the customer gives a length in cm or m and a tool needs mm, call convert_units.
3. Call get_labor_rate with the job type (cabinet, shelf, table or wardrobe) and the total number of sheets.
4. Call submit_quote with lines [{sku, quantity, unit_price}], labor and total (materials + labor), all in IDR.
5. Reply with a short quote summary and the total in IDR.
Use the exact sku returned by lookup_material_price. Never invent prices.`;

// v2 prompt: same job, but it states the quantity/unit rule and the "submit only after results" rule that the
// v1 traces showed the model breaking, and it no longer asks the model to do arithmetic.
const SYSTEM_V2 = `You are KayuQuote, a quoting assistant for a small custom furniture workshop in Indonesia.
Customers write in Indonesian or English. For every request:
1. Call lookup_material_price once for EVERY item the customer lists, including hardware and finishes (hinges/engsel, drawer slides/rel laci, edge banding, finishing).
2. Call get_labor_rate with the job type (cabinet, shelf, table or wardrobe; lemari pakaian = wardrobe, meja = table, rak = shelf) and the number of board sheets (plywood/triplek, MDF, blockboard). HPL laminate does not count as a board sheet.
3. Wait for those results. Then, in a separate step, call submit_quote with one line {sku, quantity} per item, using the exact sku from lookup_material_price, and labor from get_labor_rate.
   Quantity is the number the customer stated in the catalog unit (sheet, meter, piece, pair, liter). Never convert quantities to mm or cm; dimensions such as "180 cm wide" are not line items.
   submit_quote prices the lines and computes the total for you.
4. If submit_quote returns validation_failed, fix exactly what the details say and call it again.
5. After submit_quote returns ok:true, reply with a short summary that copies its summary_text exactly (do not re-type the numbers).
Never invent SKUs or prices.`;

// Does a customer-facing reply state this exact IDR amount? Accepts 1,570,000 / 1.570.000 / 1570000 / 1 570 000.
export function mentionsTotal(text, total) {
  const digits = String(text ?? "").match(/\d[\d.,\s]*\d|\d/g) ?? [];
  return digits.some((d) => d.replace(/[.,\s]/g, "") === String(total));
}
const idr = (n) => "Rp" + Number(n).toLocaleString("id-ID");

export async function runAgent({ request, variant, set = "dev", maxSteps = 12 }) {
  const client = new OpenAI({ baseURL: process.env.LLM_BASE_URL || "http://localhost:8091/v1", apiKey: "local" });
  const model = process.env.LLM_MODEL || "qwen2.5-3b-instruct";
  const state = { lookups: [], submits: 0, lastBadSubmit: null, acceptedQuote: null };
  const tools = makeTools({ variant, requestText: request.text, state });
  const toolDefs = Object.entries(tools).map(([name, t]) => ({ type: "function", function: { name, description: t.description, parameters: t.parameters } }));
  const agentName = variant === "fixed" ? "kayuquote-fixed" : "kayuquote-naive";

  const messages = [
    { role: "system", content: variant === "fixed" ? SYSTEM_V2 : SYSTEM },
    { role: "user", content: request.text },
  ];
  const stats = { model_calls: 0, tool_calls: 0, tool_failures: 0, input_tokens: 0, output_tokens: 0, duplicate_lookups: 0, premature_submits: 0 };
  let finalText = null;
  let stopReason = "max_steps";
  let nudges = 0;

  const agentSpan = tracer.startSpan(
    `invoke_agent ${agentName}`,
    {
      attributes: {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": agentName,
        "gen_ai.request.model": model,
        "gen_ai.system_instructions": variant === "fixed" ? SYSTEM_V2 : SYSTEM,
        "gen_ai.input.messages": JSON.stringify([{ role: "user", parts: [{ type: "text", content: request.text }] }]),
        "kayu.request_id": request.id,
        "kayu.variant": variant,
        "kayu.job_type": jobType(request.text),
      },
    },
  );
  agentSpan.setAttribute("kayu.set", set);
  const traceId = agentSpan.spanContext().traceId;
  await (async (agentSpan) => {
      const seenLookups = new Set();
      for (let step = 0; step < maxSteps; step++) {
        // One "chat" span per model call, following the OpenTelemetry GenAI semantic conventions.
        // After a nudge, require a tool call so the model cannot answer in text again without submitting.
        const res = await inSpan(
          `chat ${model}`,
          {
            "gen_ai.operation.name": "chat",
            "gen_ai.provider.name": "llama.cpp",
            "gen_ai.request.model": model,
            "gen_ai.request.temperature": 0,
            "gen_ai.request.max_tokens": 512,
            "gen_ai.agent.name": agentName,
            "kayu.variant": variant,
            "kayu.step": step,
          },
          agentSpan,
          async (chatSpan) => {
            const r = await client.chat.completions.create({ model, messages, tools: toolDefs, temperature: 0, max_tokens: 512, ...(variant === "fixed" && nudges > 0 && !state.acceptedQuote ? { tool_choice: "required" } : {}) });
            chatSpan.setAttribute("gen_ai.response.model", r.model ?? model);
            if (r.id) chatSpan.setAttribute("gen_ai.response.id", r.id);
            chatSpan.setAttribute("gen_ai.response.finish_reasons", [r.choices[0]?.finish_reason ?? "unknown"]);
            chatSpan.setAttribute("gen_ai.usage.input_tokens", r.usage?.prompt_tokens ?? 0);
            chatSpan.setAttribute("gen_ai.usage.output_tokens", r.usage?.completion_tokens ?? 0);
            const called = (r.choices[0]?.message?.tool_calls ?? []).map((c) => c.function.name);
            if (called.length) chatSpan.setAttribute("kayu.requested_tools", called.join(","));
            return r;
          },
        );
        stats.model_calls++;
        stats.input_tokens += res.usage?.prompt_tokens ?? 0;
        stats.output_tokens += res.usage?.completion_tokens ?? 0;
        const msg = res.choices[0].message;
        messages.push(msg);

        if (!msg.tool_calls?.length) {
          // v2 completion gate: a text reply is not a quote. If no quote was accepted yet, send the
          // model back once or twice to submit it with the tool results it already has.
          if (variant === "fixed" && !state.acceptedQuote && nudges < 4 && step < maxSteps - 1) {
            nudges++;
            stats.completion_nudges = nudges;
            agentSpan.addEvent("kayu.gate", { "kayu.reason": "answer without accepted quote; sent back to submit_quote" });
            const lastErr = state.lastSubmitErrors;
            messages.push({ role: "user", content: lastErr
              ? `The quote was not accepted yet. submit_quote said: ${lastErr.join(" ")} Fix exactly that (call lookup_material_price or get_labor_rate first if it says so), then call submit_quote again. Do not reply with text until submit_quote returns ok:true.`
              : "No quote has been submitted yet. Using the sku and labor values from the tool results above, call submit_quote now. Do not reply with text until submit_quote returns ok:true." });
            continue;
          }
          finalText = msg.content ?? "";
          stopReason = "answered";
          if (state.acceptedQuote) {
            // Output guard: the reply must state the accepted total. Observed: "Rp15,700,000" for a 1,570,000 quote.
            stats.summary_total_ok = mentionsTotal(finalText, state.acceptedQuote.total);
            agentSpan.setAttribute("kayu.summary_total_ok", stats.summary_total_ok);
            if (!stats.summary_total_ok && variant === "fixed") {
              agentSpan.addEvent("kayu.guard", { "kayu.reason": "reply total did not match the accepted quote; replaced with the tool total" });
              finalText = `${finalText.trim()}\n\n[Corrected by quote system] Total: ${idr(state.acceptedQuote.total)} (materials ${idr(state.acceptedQuote.total - state.acceptedQuote.labor)} + labor ${idr(state.acceptedQuote.labor)}).`;
              stats.summary_corrected = true;
            }
          }
          break;
        }

        // Run the non-submit tools of a batch first, so a premature submit's refusal can cite their results.
        const ordered = [...msg.tool_calls].sort((a, b) => (a.function.name === "submit_quote") - (b.function.name === "submit_quote"));
        const resultsById = new Map();
        for (const call of ordered) {
          const name = call.function.name;
          let args = {};
          try { args = JSON.parse(call.function.arguments || "{}"); } catch { args = { _raw: call.function.arguments }; }
          const tool = tools[name];
          stats.tool_calls++;
          // v2: a quote submitted in the same parallel batch as lookups/labor is priced before the
          // tool results exist. Refuse it with an actionable message instead of validating invented values.
          const prematureBatch = name === "submit_quote" && msg.tool_calls.some((c) => c !== call && c.function.name !== "submit_quote");
          // Count premature submits for BOTH variants (observability); only v2 refuses them.
          if (prematureBatch) stats.premature_submits = (stats.premature_submits ?? 0) + 1;
          const premature = variant === "fixed" && prematureBatch;
          const result = premature
            ? await inSpan(
                "execute_tool submit_quote",
                { "gen_ai.operation.name": "execute_tool", "gen_ai.agent.name": agentName, "gen_ai.tool.name": "submit_quote", "gen_ai.tool.call.arguments": JSON.stringify(args), "kayu.premature_submit": true, "kayu.variant": variant },
                agentSpan,
                async (sp) => {
                  stats.tool_calls_premature = (stats.tool_calls_premature ?? 0) + 1;
                  stats.tool_failures++;
                  sp.setStatus({ code: SpanStatusCode.ERROR, message: "failed_precondition" });
                  sp.setAttribute("error.type", "premature_submit");
                  // Tell the model exactly what it now knows and what is still missing, so the retry is one step.
                  const looked = state.lookupResults ?? {};
                  const known = Object.values(looked).map((m) => `${m.sku} (${m.name})`).join(", ");
                  const out = {
                    ok: false,
                    error: "submitted_before_tool_results",
                    message: `Not submitted: submit_quote was sent in the same step as other tools, before their results existed. Call submit_quote again ON ITS OWN in the next step.` +
                      (known ? ` SKUs found so far: ${known}.` : "") +
                      (state.lastLabor != null ? ` Use labor = ${state.lastLabor}.` : " You have not called get_labor_rate yet: call it first, alone, then submit."),
                  };
                  sp.setAttribute("gen_ai.tool.call.result", JSON.stringify(out));
                  return out;
                },
              )
            : await inSpan(
            `execute_tool ${name}`,
            {
                "gen_ai.operation.name": "execute_tool",
                "gen_ai.agent.name": agentName,
                "gen_ai.tool.name": name,
                "gen_ai.tool.type": "function",
                "gen_ai.tool.description": tool?.description ?? "unknown tool",
                "gen_ai.tool.call.arguments": JSON.stringify(args),
                "kayu.request_id": request.id,
                "kayu.variant": variant,
                "kayu.premature_submit": prematureBatch,
              },
            agentSpan,
            async (toolSpan) => {
              let out;
              if (!tool) out = { ok: false, error: "unknown_tool", name };
              else {
                try { out = await tool.run(args); }
                catch (e) { out = { ok: false, error: "exception", message: String(e?.message ?? e) }; }
              }
              toolSpan.setAttribute("gen_ai.tool.call.result", JSON.stringify(out).slice(0, 4000));
              toolSpan.setAttribute("kayu.tool_ok", out.ok !== false);
              if (name === "lookup_material_price") {
                const k = JSON.stringify(args).toLowerCase();
                const dup = seenLookups.has(k);
                seenLookups.add(k);
                toolSpan.setAttribute("kayu.duplicate_lookup", dup);
                if (dup) stats.duplicate_lookups++;
              }
              if (out.ok === false) {
                stats.tool_failures++;
                // A tool that returns {"ok":false} is a failed tool call even though nothing threw.
                // v2 marks it so the Tool Errors widget and error status show it; v1 leaves it green (the bug).
                if (variant === "fixed") {
                  toolSpan.setStatus({ code: SpanStatusCode.ERROR, message: "internal_error" });
                  toolSpan.setAttribute("error.type", String(out.error ?? "tool_failed"));
                }
              }
              return out;
            },
          );
          resultsById.set(call, result);
          if (name === "lookup_material_price" && result.ok && result.sku) (state.lookupResults ??= {})[result.sku] = result;
          if (name === "submit_quote") state.lastSubmitErrors = result.ok === false ? (result.details ?? [result.message ?? result.error]) : null;

          // v2 loop guard: stop retrying an identical rejected quote.
          if (variant === "fixed" && name === "submit_quote" && result.repeated_identical_payload) {
            stopReason = "loop_guard";
          }
        }
        // tool messages go back in the order the model asked for them
        for (const call of msg.tool_calls) messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(resultsById.get(call)) });
        if (stopReason === "loop_guard") break;
      }

      agentSpan.setAttribute("gen_ai.usage.input_tokens", stats.input_tokens);
      agentSpan.setAttribute("gen_ai.usage.output_tokens", stats.output_tokens);
      agentSpan.setAttribute("gen_ai.usage.total_tokens", stats.input_tokens + stats.output_tokens);
      if (finalText != null) {
        agentSpan.setAttribute("gen_ai.output.messages", JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: finalText }] }]));
      }
      agentSpan.setAttribute("kayu.stop_reason", stopReason);
      agentSpan.setAttribute("kayu.model_calls", stats.model_calls);
      agentSpan.setAttribute("kayu.tool_calls", stats.tool_calls);
      agentSpan.setAttribute("kayu.tool_failures", stats.tool_failures);
      agentSpan.setAttribute("kayu.submit_attempts", state.submits);
      agentSpan.setAttribute("kayu.quote_accepted", Boolean(state.acceptedQuote));
      if (state.acceptedQuote) agentSpan.setAttribute("kayu.quote_total", state.acceptedQuote.total);
      if (state.modelTotal != null && state.acceptedQuote) agentSpan.setAttribute("kayu.model_total_mismatch", Number(state.modelTotal) !== state.acceptedQuote.total);
  })(agentSpan);

  return { requestId: request.id, variant, traceId, rootSpan: agentSpan, finalText, stopReason, stats, submits: state.submits, acceptedQuote: state.acceptedQuote, messages };
}
