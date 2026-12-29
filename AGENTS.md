# Repository Rules

## No Test-Induced Damage

Never preserve obsolete behavior, strings, or workarounds in production code solely to keep existing tests passing. When requirements or domain names change, update the production code to match the new specification and update the corresponding tests.

## Running Tests

- Always run tests via `npm test` (e.g. `npm test`, `npm test -- <file>`, `npm test -- <file> --name '<pattern>'`) and `npm run test:page` — never invoke `node --test` directly.
- Follow Pi Roam's testing guidance (`pi:testing` and the built-in plugin suites): assert real behavior against the specification, avoid brittle mocks or timing hacks, and verify with `npm run check`.
