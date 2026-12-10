import { expect, test } from "vitest";

test("branch protection blocks a failing test", () => {
  expect(true).toBe(false);
});
