// @slow-test (see docs/development.md, "Test tiers")
// Part 4 of 4 of test/handoff-baseline.test.ts (see test/test-parts.ts).
import { runPart } from "./test-parts.js";

await runPart(4, () => import("./handoff-baseline.test.js"));
