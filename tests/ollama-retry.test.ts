import { afterEach, expect, it, vi } from "vitest";
import { ollamaProvider } from "../src/lib/llm/ollama";

afterEach(() => vi.unstubAllGlobals());
const provider = ollamaProvider("qwen3:4b", "http://localhost:11434");
const message = { role: "user" as const, content: "How many days do I have if I have a lizzard?" };
const answer = { answer: "", citations: [], confidence: "low" };

it.each(["", '{"answer":', '{"answer":3}'])("repairs invalid output %s once", async content => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ message: { content } }))
    .mockResolvedValueOnce(Response.json({ message: { content: JSON.stringify(answer) } }));
  vi.stubGlobal("fetch", fetch);
  const signal = new AbortController().signal;
  expect(await provider.structured(message, "Use evidence", signal)).toEqual(answer);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[1][1].signal).toBe(signal);
  expect(JSON.parse(fetch.mock.calls[1][1].body).think).toBe(false);
});

it("bounds repair attempts and propagates connection errors", async () => {
  const fetch = vi.fn(async () => Response.json({ message: { content: "" } }));
  vi.stubGlobal("fetch", fetch);
  await expect(provider.structured(message, "", new AbortController().signal)).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(2);
  const offline = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
  vi.stubGlobal("fetch", offline);
  await expect(provider.structured(message, "", new AbortController().signal)).rejects.toThrow("fetch failed");
  expect(offline).toHaveBeenCalledTimes(1);
});

it("repairs malformed search arguments without executing them", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ message: { tool_calls: [
      { function: { name: "search_documents", arguments: { query: "" } } },
    ] } }))
    .mockResolvedValueOnce(Response.json({ message: { content: "" } }));
  vi.stubGlobal("fetch", fetch);
  expect(await provider.requestSearch(message, "", new AbortController().signal)).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(2);
});
