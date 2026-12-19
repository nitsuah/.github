import { main } from './guards/ci-guard-check.mjs';
main().catch((error) => { console.error(error.message); process.exitCode = 1; });
