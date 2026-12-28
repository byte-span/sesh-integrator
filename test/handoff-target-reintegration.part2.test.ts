// @slow-test (see docs/development.md, "Test tiers")
// Part 2 of 2 of test/handoff-target-reintegration.test.ts (see test/test-parts.ts).
import { runPart } from "./test-parts.js";

await runPart(2, () => import("./handoff-target-reintegration.test.js"));
