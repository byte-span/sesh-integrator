#!/usr/bin/env node
// `pnpm test`: runs the test tier a change needs (fast locally, full in CI).
// See docs/development.md, "Test tiers". `pnpm test:full` runs every test.
import { main } from "./test-tiers.mjs";

process.exitCode = main();
