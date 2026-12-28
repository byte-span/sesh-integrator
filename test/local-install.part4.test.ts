// @slow-test (see docs/development.md, "Test tiers")
// Part 4 of 6 of test/local-install.test.ts (see test/test-parts.ts).
import { runPart } from "./test-parts.js";

await runPart(4, () => import("./local-install.test.js"));
