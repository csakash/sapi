/**
 * The dashboard bundle the server serves (src/dashboard/ui.generated.ts) must be exactly what
 * `bun scripts/build-ui.ts` makes from src/dashboard/ui/, so a UI change can't ship unbuilt and
 * nobody can hand-edit the served script.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { buildUi, GENERATED } from "../../scripts/build-ui.ts";

test("the generated dashboard bundle is up to date", async () => {
  const fresh = await buildUi();
  const current = readFileSync(GENERATED, "utf8");
  if (current !== fresh) throw new Error("src/dashboard/ui.generated.ts is stale: run bun scripts/build-ui.ts");
  expect(current).toBe(fresh);
});
