import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { describe, expect, it } from "vitest";

import {
  MockModelPort,
  OpenAICompatibleModelPort,
  type CompletionChunk,
} from "../src/core/model.js";

async function collect(iterable: AsyncIterable<CompletionChunk>): Promise<CompletionChunk[]> {
  const chunks: CompletionChunk[] = [];
  for await (const chunk of iterable) {
    chunks.push(chunk);
  }
  return chunks;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const pieces: Buffer[] = [];
  for await (const piece of req) {
    pieces.push(Buffer.isBuffer(piece) ? piece : Buffer.from(piece));
  }
  return Buffer.concat(pieces).toString("utf8");
}

async function withServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((error: unknown) => {
      res.statusCode = 500;
      res.end(error instanceof Error ? error.message : String(error));
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

describe("MockModelPort", () => {
  it("yields scripted text, tool_use, usage, and stop chunks", async () => {
    const model = new MockModelPort([
      [
        { type: "text", delta: "hello" },
        { type: "tool_use", toolUse: { id: "t1", name: "read_file", input: { path: "a.txt" } } },
        { type: "usage", usage: { input: 5, output: 2 } },
        { type: "stop", reason: "end_turn" },
      ],
    ]);

    await expect(
      collect(model.complete({ messages: [{ role: "user", content: "hi" }] })),
    ).resolves.toEqual([
      { type: "text", delta: "hello" },
      { type: "tool_use", toolUse: { id: "t1", name: "read_file", input: { path: "a.txt" } } },
      { type: "usage", usage: { input: 5, output: 2 } },
      { type: "stop", reason: "end_turn" },
    ]);
    expect(model.requests).toHaveLength(1);
  });

  it("counts tokens deterministically", () => {
    const model = new MockModelPort();

    expect(model.count("hello, world!")).toBe(model.count("hello, world!"));
    expect(model.count("hello, world!")).toBe(4);
  });
});

describe("OpenAICompatibleModelPort", () => {
  it("calls an OpenAI-compatible endpoint and maps response chunks", async () => {
    let postedBody = "";
    const server = await withServer(async (req, res) => {
      expect(req.url).toBe("/chat/completions");
      postedBody = await readBody(req);
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: "hi there",
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    function: { name: "read_file", arguments: '{"path":"README.md"}' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 3, completion_tokens: 4 },
        }),
      );
    });

    try {
      const model = new OpenAICompatibleModelPort({ baseUrl: server.url, model: "local-model" });
      const chunks = await collect(
        model.complete({
          systemPrompt: "You are Dendrite.",
          messages: [{ role: "user", content: "hello" }],
          tools: [
            {
              name: "read_file",
              inputSchema: { type: "object" },
              readOnly: true,
              formatDescription: () => "Read a file",
            },
          ],
        }),
      );

      expect(JSON.parse(postedBody) as unknown).toMatchObject({
        model: "local-model",
        messages: [
          { role: "system", content: "You are Dendrite." },
          { role: "user", content: "hello" },
        ],
      });
      expect(chunks).toEqual([
        { type: "text", delta: "hi there" },
        {
          type: "tool_use",
          toolUse: { id: "call_1", name: "read_file", input: { path: "README.md" } },
        },
        { type: "usage", usage: { input: 3, output: 4 } },
        { type: "stop", reason: "stop" },
      ]);
    } finally {
      await server.close();
    }
  });

  it("propagates HTTP errors", async () => {
    const server = await withServer((_req, res) => {
      res.statusCode = 503;
      res.end("model unavailable");
    });

    try {
      const model = new OpenAICompatibleModelPort({ baseUrl: server.url, model: "local-model" });
      await expect(
        collect(model.complete({ messages: [{ role: "user", content: "hello" }] })),
      ).rejects.toThrow("503");
    } finally {
      await server.close();
    }
  });

  it.skipIf(!process.env.LMSTUDIO_URL)("round-trips a live LM Studio completion", async () => {
    const model = new OpenAICompatibleModelPort({
      baseUrl: process.env.LMSTUDIO_URL ?? "http://localhost:1234/v1",
      model: process.env.LMSTUDIO_MODEL ?? "local-model",
    });

    const chunks = await collect(
      model.complete({
        messages: [{ role: "user", content: "Reply with exactly: dendrite-ok" }],
        maxTokens: 16,
        temperature: 0,
      }),
    );

    expect(chunks.some((chunk) => chunk.type === "text")).toBe(true);
    expect(chunks.at(-1)?.type).toBe("stop");
  });
});
