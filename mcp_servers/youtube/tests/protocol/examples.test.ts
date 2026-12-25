import { expect, test } from "vitest";
import examples from "../../examples/results.json" with { type: "json" };
import { resultSchemas } from "../../src/results.ts";
import { toolNames } from "../../src/server.ts";

test("documented examples cover every tool and satisfy output schema", () => {
  expect(Object.keys(examples)).toEqual([...toolNames]);
  for (const name of toolNames) {
    const example = examples[name];
    expect(resultSchemas[name].safeParse(example).success).toBe(true);
  }
});
