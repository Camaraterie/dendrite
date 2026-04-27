import type { ModelPort } from "./core/model.js";

export interface BinaryJudgeInput {
  readonly criterion: string;
  readonly transcript: string;
}

export interface BinaryJudgeResult {
  readonly pass: boolean;
  readonly raw: string;
}

export interface RubricJudgeInput {
  readonly dimension: string;
  readonly levels: Record<string, string>;
  readonly transcript: string;
}

export interface RubricJudgeResult {
  readonly score: number;
  readonly raw: string;
}

export class Judge {
  readonly #model: ModelPort;

  constructor(model: ModelPort) {
    this.#model = model;
  }

  async binary(input: BinaryJudgeInput): Promise<BinaryJudgeResult> {
    const raw = await this.#complete(
      "You are a strict binary evaluator. Answer exactly YES or NO, then optional short rationale.",
      [`Criterion:\n${input.criterion}`, `Transcript:\n${input.transcript}`].join("\n\n"),
    );
    return { pass: parseYesNo(raw), raw };
  }

  async rubric(input: RubricJudgeInput): Promise<RubricJudgeResult> {
    const raw = await this.#complete(
      "You are a strict rubric evaluator. Answer with a single integer score first.",
      [
        `Dimension: ${input.dimension}`,
        `Levels: ${JSON.stringify(input.levels, null, 2)}`,
        `Transcript:\n${input.transcript}`,
      ].join("\n\n"),
    );
    return { score: parseLeadingInteger(raw), raw };
  }

  async #complete(systemPrompt: string, content: string): Promise<string> {
    let text = "";
    for await (const chunk of this.#model.complete({
      systemPrompt,
      messages: [{ role: "user", content }],
      temperature: 0,
      maxTokens: 256,
    })) {
      if (chunk.type === "text") {
        text += chunk.delta;
      } else if (chunk.type === "stop") {
        break;
      }
    }
    return text.trim();
  }
}

export function parseYesNo(raw: string): boolean {
  const normalized = raw.trim().toUpperCase();
  if (normalized.startsWith("YES")) {
    return true;
  }
  if (normalized.startsWith("NO")) {
    return false;
  }
  throw new Error(`Judge did not return YES or NO: ${raw}`);
}

function parseLeadingInteger(raw: string): number {
  const match = /^\s*(\d+)/u.exec(raw);
  if (!match) {
    throw new Error(`Judge did not return a numeric rubric score: ${raw}`);
  }
  return Number(match[1]);
}
