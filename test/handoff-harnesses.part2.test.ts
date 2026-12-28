// @slow-test (see docs/development.md, "Test tiers")
// Part 2 of 3 of test/handoff-harnesses.test.ts (see test/test-parts.ts).
import { runPart } from "./test-parts.js";

await runPart(2, () => import("./handoff-harnesses.test.js"));
