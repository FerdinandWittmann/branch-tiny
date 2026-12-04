# A Branch app

This is a phone app edited in Codex and executed by the Branch Expo runner.
Source files live in `src/`. The owner runs the publisher watcher while editing;
every successful build is automatically made available to participants.

- Edit only the requested source. Do not change appId or Drive workspace IDs.
- The entry is `src/main.ts`; import CSS and images from it. Keep `src/index.html`
  as a body fragment with one `<!-- branch:script -->` placeholder.
- No Node APIs, direct Google requests, external scripts, or native device APIs.
  Use the `window.app` interface documented in API.md.
- Branch always covers the top edge of the app with its control strip: 8 CSS px
  across the full width and a swell 104 CSS px wide reaching 52 CSS px down. The
  user can drag the swell anywhere along the top edge, so keep 52px of top
  padding free of controls and text. The strip shows save progress and its swell
  opens the Branch bar with back and settings, so add no back button or title
  bar.
- Save persistent edits automatically with state.update(pureChange). It shows the
  change at once and saves in the background. Never disable controls or block the
  screen while saving. Render from the view that update returns and that
  subscribe delivers.
- Capture stable IDs, timestamps and intended values before the updater; it runs
  again whenever the view is rebuilt on newer shared data. No network or other
  side effects in the updater.
- When a save fails, Branch drops the unsaved changes, notifies the user and
  delivers the last saved state through subscribe. Add no error screens, retry
  buttons, needsReview flags or manual unlock steps for state. Never repeat a
  change in app code.
- Give each independently edited thing its own top-level state field and keep
  lists bounded; only changed top-level fields are transferred.
- The app cannot send notifications. To let members hear about changes, list
  top-level state fields under `notifications` in branch.app.json, each with a
  short label of letters and spaces, or mark a scheduled function `"notify":
  true`. Branch then tells members who opted in which field changed, never what
  was written. See API.md.
- Direct state.save/patch wait for Google and still require the current opaque
  revision; a rejected one is merged by top-level field when different fields
  changed. Use app.state.saved() only where the app must know a change was saved.
- The app opens on the state it last saw and receives newer state through
  subscribe. Render every view subscribe delivers; the first read is not final.
- Use lifecycle.setDirty only for text that is typed but not yet submitted.
  Never reset shared state at startup or on a code update.
- Preserve existing data fields. Make additive data changes only.
- Relative imports are supported. Vendor browser libraries inside src/ for now.
- The watcher will publish intermediate compilable states. Make related changes
  together; stop the watcher if the user explicitly requests an unpublished draft.
- Credentials and user state must never be written into source files.
