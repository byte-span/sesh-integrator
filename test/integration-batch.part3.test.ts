// @slow-test (see docs/development.md, "Test tiers")
// Part 3 of 4 of test/integration-batch.test.ts (see test/test-parts.ts).
import { runPart } from "./test-parts.js";

await runPart(3, () => import("./integration-batch.test.js"));
