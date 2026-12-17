# Contributing to Memory Cloud Client & Connectors

Thank you for your interest in Memory Cloud!

## How This Public Repository Works

This repository (`DomiAi2026/memory-cloud`) is a **one-way synchronized public mirror** of the Memory Cloud client thin layer, pure-cloud MCP server, installer templates, host adapters, and security documentation.

- **Source of truth**: All engineering work, testing, and releases happen in the upstream development repository and are verified and synced here per release tag.
- **Bug reports & feature requests**: Please open an issue in [GitHub Issues](https://github.com/DomiAi2026/memory-cloud/issues) with your OS, version (`memcloud --version`), affected AI client, and sanitized logs (never paste `cloud-credential.json`, device tokens, or private transcripts).
- **Security vulnerabilities**: Do **not** file a public issue. Follow [SECURITY.md](SECURITY.md) to report privately via GitHub Security Advisories or `support@memcloud.app`.
- **Pull requests**: Because changes flow one-way from upstream releases, external pull requests cannot be merged directly into this mirror. Accepted fixes and community suggestions are integrated upstream and published back here in the next release snapshot.

## Local Build & Verification

```bash
cd memhub
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test
```
