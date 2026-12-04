# Branch Tiny

Branch Tiny lets Claude build small phone apps for you. Describe the app you
want, such as a shared packing list, a weekend planner or a habit tracker.
Claude writes it, checks that it builds and publishes it to your own Google
Drive. You then open it in the Branch app on your phone.

Your apps and their data stay in your Drive. You decide who can open an app by
sharing its files, and the people you share with see each other's changes. Ask
for a change later and the same app is updated without losing what was saved
in it.

## What you need

- The Branch app on your phone. Get it at
  [branch-collective.io](https://branch-collective.io).
- A Google account with some free Drive space.
- A way for Claude to reach your Drive: Google Drive and Google Docs connectors
  that can create and edit files, or the bundled publisher with your own Google
  sign-in (described below). Without either, Claude hands you the app as a file
  that Branch imports and keeps on the phone.
- Node.js 22.13 or later and npm wherever Claude runs code. Claude needs them
  to build an app.

## Install

In Claude Code, run:

```
/plugin install branch-tiny --marketplace FerdinandWittmann/branch-tiny
```

Then ask Claude for an app in plain words. The skill is also available as
`/branch-tiny:branch-tiny`.

## Example prompts

- "Build a shared weekend planner for Branch. Let us add places, vote on plans
  and keep a packing list. Publish it to my Google Drive and give me the app
  import link."
- "Make a packing list app for Branch that my family can edit together."
- "Add a notes field to my Branch app and publish the update to the same Drive
  files." Include the link to the app's Source Doc.
- "How do I open my snow trip planner in Branch? Give me its import link."

## How it works

1. Claude sets up the authoring tools in an empty directory, writes the app in
   TypeScript and HTML, then runs a typecheck and a local build.
2. With a working Drive connection, Claude creates a private folder with three
   Google Docs: Source for the code and settings, State for the shared data and
   Assets for images and files. It publishes the app into them.
3. Claude gives you one app import link. In Branch, tap +, choose "Paste an app
   import link", paste it, tap "Select app files in Google", select the three
   files and confirm.

The files stay private to you until you share them in Google Drive or invite
people from the app's settings in Branch. Only the owner of all three files can
publish a new version.

## What this plugin runs, sends and fetches

The plugin is one skill, `branch-tiny`. It is readable text: Markdown
instructions, two Node.js scripts, and a copy of the Branch authoring tools in
TypeScript with their tests, under `skills/branch-tiny/assets/runtime`. It has
no hooks, no MCP servers, no commands and no compiled or minified code. Nothing
runs when the plugin is installed or when a session starts.

When you ask for an app, Claude runs these with your usual permission prompts:

- `node scripts/init-runtime.mjs DIRECTORY` copies the bundled tools into an
  empty directory you choose. It uses no network.
- `npm ci` in that directory downloads the packages pinned in the bundled
  `package-lock.json` from registry.npmjs.org: TypeScript, tsx, vitest, esbuild,
  chokidar, commander, open, zod, fflate, fast-png, @noble/hashes and
  @napi-rs/keyring, with the packages they depend on. esbuild and the keyring
  package include programs built for your system.
- `npm run check`, `npm run branch -- watch APP --dry-run --once` and
  `node --import tsx scripts/prepare-release.mjs` typecheck, test and build the
  app on your computer. They use no network.

Publishing reaches Google in one of two ways:

- **Connectors.** Claude uses the Google Drive and Google Docs connectors
  already connected to your Claude account. The plugin brings no connector of
  its own and never sees your Google credentials.
- **Bundled publisher.** `npm run branch -- auth` signs you in with a Google
  desktop OAuth client ID that you create and set as `BRANCH_DESKTOP_CLIENT_ID`.
  It opens accounts.google.com in your browser, listens on 127.0.0.1 for the
  result and asks only for the `drive.file` scope, which covers the files you
  pick and the files the publisher creates. It then talks to
  oauth2.googleapis.com, www.googleapis.com and docs.googleapis.com, and
  downloads stored images from googleusercontent.com. The sign-in is saved in
  your system keychain under `branch-drive-file-v2`.
  `npm run branch -- logout` removes it.

Nothing is sent to the makers of Branch. The plugin has no analytics and loads
no instructions from the network.

The apps you build run inside Branch on your phone. An app can reach an outside
HTTPS service only when it declares that service and its purpose, and you
approve it in Branch on your device.

## If something gets stuck

- **"Node 22.13+ is required."** Install a current Node.js and start a new
  session.
- **`npm ci` fails.** It needs to reach registry.npmjs.org.
- **Claude says no Drive connection works.** Connect Google Drive and Google
  Docs to Claude with permission to create and edit files, or set up the
  bundled publisher. Until then Claude can hand you the app as a local file.
- **Branch says app files are missing.** Paste the complete import link with
  all three file IDs, sign in with the Google account that owns the files or
  was given access, and select all three files.
- **Publishing is refused.** The signed-in Google account must own the Source,
  State and Assets files.

More help: [setup guide](https://branch-collective.io/setup) and
[support](https://branch-collective.io/support).

## Privacy and terms

[Privacy policy](https://branch-collective.io/privacy) ·
[Terms of use](https://branch-collective.io/terms)

## Licence

MIT. See [LICENSE](LICENSE).
