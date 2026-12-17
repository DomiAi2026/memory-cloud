# Memory Cloud Host Plugins

Official client-side plugins for integrating AI coding and workspace hosts with Memory Cloud:

| Plugin | Target Host | Highlights | Docs |
|---|---|---|---|
| `antigravity/` | Google Antigravity (App, IDE, CLI) | Eager stdio MCP, `SessionStart` / `PreInvocation` deduplicated auto-recall hooks, sub-second `Stop` sync | [antigravity/README.md](antigravity/README.md) |
| `hermes/` | Hermes Agent (`v0.21.6+`) | Standard-library Python `MemoryProvider` (`memory-cloud` cloud mode & optional local broker), read-only anti-recursion prefetch | [hermes/README.md](hermes/README.md) |
