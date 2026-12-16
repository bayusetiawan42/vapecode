# Claude Code × OpenCode

Experimental local build of Claude Code whose model backend is OpenCode instead of Anthropic.

The Claude Code agent, TUI, skills, tools, and internal query flow stay intact. Only the
model provider/authentication layer is replaced. The reference source trees live in
`references/` and are not tracked by Git.

## Status

Early reconstruction. The leak archive is source-map output, not a buildable repository,
so the first milestone is a bootable TUI followed by an OpenCode provider bridge.
