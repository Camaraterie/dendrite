import { describe, expect, it } from "vitest";

import { version } from "../src/index.js";

describe("project scaffold", () => {
  it("has a passing sentinel test", () => {
    expect(version).toBe("0.0.0");
  });
});
