# Branch Tiny downloads

Two files for installing Branch Tiny by hand. The setup step in the Branch app
points the assistants to them.

- `branch-tiny.zip` is the skill, for Claude: the `branch-tiny/` folder with
  `SKILL.md`, its references, scripts and the bundled authoring tools.
  https://raw.githubusercontent.com/FerdinandWittmann/branch-tiny/download/branch-tiny.zip
- `branch-chatgpt-plugin.zip` is the same skill as a plugin, for ChatGPT, with
  the connection to the Branch starters.
  https://raw.githubusercontent.com/FerdinandWittmann/branch-tiny/download/branch-chatgpt-plugin.zip

In Claude, ask it to install the skill from the first address, or upload the
ZIP at claude.ai under Customize → Skills. In ChatGPT, ask `@plugin-creator` to
install the second address as a plugin.

The plugin for Claude Code is on the `main` branch. MIT licence, see `LICENSE`.
