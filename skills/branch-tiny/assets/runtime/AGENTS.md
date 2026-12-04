# Branch authoring tools

This is the standalone authoring runtime bundled with the Branch skill.
It includes `packages/core`, `packages/publisher`, and `templates/app`.
The native Expo phone runner is not included and is not required to author apps.
Apps execute in an already-installed compatible runner; shared JSON lives in a
Google Doc with requiredRevisionId conditional writes.

- Use Node 22.13+, npm workspaces, and `npm run check`.
- Read the generated app's `AGENTS.md` and `API.md` before editing its source.
- Never add a backend, cloud function, Yjs, or an offline write queue.
- Never replay a possibly committed state mutation automatically. Resolve state saves
  through their atomic operation marker and conditional cancellation. Pure update
  intents may retry confirmed revision rejections; no offline write queue.
- Never expose Google credentials to a generated app or publish them to Drive.
- Build and upload all release files before moving the published reference.
- Only the verified owner of every referenced app file may publish or manage
  invitations for sectioned apps. Files must have one matching owner; the folder
  is organizational. Legacy storage and migration retain folder ownership checks.
- Record live Google / device checks as unverified until actually performed.
- Use this runtime's `docs/SETUP.md` for desktop publisher configuration; native
  runner setup or modification requires the separate runner project.
