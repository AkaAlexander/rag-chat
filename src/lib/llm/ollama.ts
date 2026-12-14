import { z } from "zod";
import { answerFormat, answerSchema, searchQuery, searchTool } from "./contracts";
import type { ChatMessage } from "../schemas";
import { finalAnswer } from "../rag/prompts";
import type { LLMProvider } from "./provider";

const chunkSchema = z.object({
  done: z.boolean(),
  message: z.object({ content: z.string() }),
});

export function ollamaProvider(model: string, baseUrl: string): LLMProvider {
  const supportsThinking = ["qwen3", "qwen3.5"].includes(model.split(":")[0]);
  const url = new URL("api/chat", baseUrl.replace(/\/?$/, "/"));
  async function complete(message: ChatMessage, system: string, signal: AbortSignal, options: object) {
    signal.throwIfAborted();
    const response = await fetch(url, {
      method: "POST", signal, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, stream: false,
        ...(supportsThinking ? { think: false } : {}),
        options: { temperature: 0, num_predict: 3072 }, ...options,
        messages: [{ role: "system", content: system }, message] }),
    });
    if (!response.ok) throw new Error("Ollama unavailable");
    return (await response.json()).message;
  }
  async function validated<T>(message: ChatMessage, system: string, signal: AbortSignal,
    options: object, parse: (reply: unknown) => T): Promise<T> {
    const reply = await complete(message, system, signal, options);
    try {
      return parse(reply);
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
    }
    // One format-repair attempt shares the original cancellation and deadline.
    const repaired = await complete(message,
      system + "\nThe previous output was invalid. Return a complete response matching the requested schema.",
      signal, { ...options, ...(supportsThinking ? { think: false } : {}) });
    return parse(repaired);
  }
  return {
    async structured(message, system, signal) {
      return validated(message, system, signal, {
        format: answerFormat, ...(supportsThinking ? { think: true } : {}),
      }, reply => {
        const output = z.object({ content: z.string() }).parse(reply);
        return answerSchema.parse(JSON.parse(finalAnswer(output.content)));
      });
    },
    async requestSearch(message, system, signal) {
      return validated(message, system, signal, { tools: [{ type: "function", function: searchTool }] }, reply => {
        const output = z.object({ tool_calls: z.array(z.object({
          function: z.object({ name: z.literal("search_documents"), arguments: z.unknown() }),
        })).optional() }).parse(reply);
        const call = output.tool_calls?.[0]?.function;
        return call ? searchQuery(call.name, call.arguments) : null;
      });
    },
    async *stream(messages, signal, systemPrompt) {
      const response = await fetch(url, {
        method: "POST", signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model, stream: true,
          ...(supportsThinking ? { think: false } : {}),
          options: { num_predict: 2048, temperature: 0 },
          messages: [{ role: "system", content: systemPrompt }, ...messages],
        }),
      });
      if (!response.ok || !response.body) throw new Error("Ollama unavailable");

      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          buffer += value ?? "";
          const lines = buffer.split("\n");
          buffer = done ? "" : lines.pop()!;
          for (const line of lines) {
            if (!line.trim()) continue;
            const chunk = chunkSchema.parse(JSON.parse(line));
            if (chunk.message.content) yield chunk.message.content;
            if (chunk.done) return;
          }
          if (done) throw new Error("Incomplete Ollama response");
        }
      } finally {
        await reader.cancel();
      }
    },
  };
}
