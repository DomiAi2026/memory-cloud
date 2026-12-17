# Third-Party Notices

The Memory Cloud client, CLI, pure-cloud MCP server, and host plugins distributed in this repository are licensed under Apache-2.0 (see `LICENSE`).
Third-party components and adapted modules included or declared by this repository are listed below.

## MemTensor memmy-agent (adapted)

Upstream commit: `25acd5f29fc7df73b943713abe61f1b2f9839887`
License: MIT

```text
MIT License

Copyright (c) 2026-present MemTensor

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Adaptation boundary:

`memhub/packages/host-bridge/src/memmy-adapter/claude-code/` is a source-level adaptation of Memmy's Claude integration rewritten for Memory Cloud's authorization, path containment, and storage contracts. See `memhub/packages/host-bridge/src/memmy-adapter/claude-code/PROVENANCE.md` for full details.
No Memmy brand, icon, font, or mascot assets are distributed.

## Direct Runtime JavaScript Dependencies (`memhub/pnpm-lock.yaml`)

- `axios` (`^1.20.0`) — MIT
- `fflate` (`0.8.3`) — MIT
- `https-proxy-agent` (`7.0.0`) — MIT
- `proxy-from-env` (`2.1.0`) — MIT
- `tar` (`7.5.22`) — BlueOak-1.0.0

All transitive npm build, test, and runtime dependencies are pinned in `memhub/pnpm-lock.yaml`.
