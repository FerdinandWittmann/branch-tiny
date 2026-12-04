# Use the skill without the original workspace

The whole `branch-tiny` skill folder is the distributable unit: `SKILL.md`, `references/`, `scripts/`, and `assets/`. Sending only the Markdown entrypoint is not enough. The bundled authoring runtime includes core schemas/Google operations, the publisher CLI, app template/API instructions, relevant tests, TypeScript configuration, and an npm lockfile. It contains no Google credentials, existing app data, installed dependencies, or native Expo runner.

## First use in a new environment

1. Check `node --version`; Node 22.13+ is required. Use that Node in `PATH` for npm as well. Node/npm installation is an environment prerequisite, not supplied by the skill.
2. Resolve the actual installed skill directory. Choose an empty writable directory outside the skill for the tools. For example, substitute the real skill path below:

   ```bash
   SKILL_DIR="/absolute/path/to/branch-tiny"
   node "$SKILL_DIR/scripts/init-runtime.mjs" "$PWD/branch-tools"
   cd branch-tools
   npm ci
   npm run check
   ```

   `init-runtime.mjs` copies only the bundled tools. It does not install dependencies, create a Google workspace, publish, or overwrite a nonempty directory. npm downloads the pinned dependencies, including platform-specific build/keyring packages; network access or a populated npm cache is required. Do not copy `node_modules` from the original repository or link back to it.
3. Treat this copied directory as the **authoring runtime root** in all project workflows. Run its npm commands there; app directories may be inside it or elsewhere using absolute paths. For example:

   ```bash
   npm run branch -- create ../my-app --name "My app" --local
   npm run branch -- watch ../my-app --dry-run --once
   npx tsc --noEmit --strict --skipLibCheck --target ES2022 --module ESNext --moduleResolution Bundler --lib ES2022,DOM ../my-app/src/branch.d.ts ../my-app/src/main.ts
   ```

   `--local` only scaffolds without contacting Google; it does not make the app a device-local one. Read the generated app's `AGENTS.md` and `API.md`, then implement the requested app. A build alone does not provide a running preview or phone publication.
4. To prepare files for connector publication, run from the authoring runtime root:

   ```bash
   node --import tsx "$SKILL_DIR/scripts/prepare-release.mjs" "$PWD" ../my-app
   ```

   The helper's first positional argument is the authoring runtime root; it works with either this standalone directory or a full Branch checkout. Use the source/build/encoded-image outputs from one frozen format-3 preparation result; never rebuild halfway through publication.
5. A new app goes to Google Drive whenever a Drive route works: use the connected Drive route in `drive-publication.md` or desktop OAuth configured with the copied `docs/SETUP.md`. Authorized Google access must be supplied by the target environment; it cannot be bundled. If neither route works, hand the app off as a device-local package (`export-local`, see `local-apps.md`) and identify the missing connection without claiming Drive publication.
6. For existing apps, keep their root ID and `appId`. Use the copied runtime's `connect`, `--link-only`, and `watch` commands just as in `project-workflows.md`. A Source Google Doc contains app code/config; the shared state remains in its existing Google Doc.

## Compatibility and maintenance

This bundle creates storage format 3 and retains format-2 ZIP compatibility while preserving the generated-app API-v1 contract of the current Branch authoring code. `runtime-provenance.json` records the source-file hashes and snapshot date. Its relevant tests use fake Google responses, not live accounts. A compatible native runner must already be installed for phone use; neither a native install nor an Expo rebuild is part of this bundle.

When working in a full Branch checkout, prefer its current core/publisher/template and run its full `npm run check`; do not silently replace current code with this snapshot. When only the skill is present, use the bundle and the phone guide without trying to open paths in the original workspace. Before updating the bundle, copy the core, publisher and template together, regenerate the standalone lockfile if dependencies changed, and repeat the isolated create/build/update/restore checks. Keep dependencies and `.env` files outside the installed skill.
