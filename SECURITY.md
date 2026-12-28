# Security Policy

## Supported Versions

Security updates are provided for the latest minor release on the `0.x` line (currently server/web `0.19.x`; 5-platform connector release `v0.15.0`). Older `0.x` releases do not receive backported fixes; please upgrade to the latest published release tag before reporting a vulnerability.

## Reporting a Vulnerability

Please do not disclose security vulnerabilities, device credentials, private conversations, or personal data in public GitHub issues.

Submit private reports through either of these channels:
- [GitHub Security Advisories](https://github.com/DomiAi2026/memory-cloud/security/advisories/new)
- Security & Support Email: **support@memcloud.app** (see [`https://www.memcloud.app/.well-known/security.txt`](https://www.memcloud.app/.well-known/security.txt))

Please include:
- Affected component (`memcloud` CLI, pure-cloud MCP server, installer scripts, or host plugin)
- Version or tag (e.g. server `v0.19.2`, connector `v0.15.0`)
- Reproduction steps, impact, and any known mitigation

## Data & Privacy Boundaries

For a complete audit of what local directories the connector reads, how confidential folders are excluded, how device tokens are stored, and our zero-background-collection guarantees, see:
- [Local Data Access & Security Whitepaper (EN)](docs/SECURITY_WHITEPAPER.md)
- [本地数据读取与安全白皮书 (中文)](docs/SECURITY_WHITEPAPER.zh.md)

Any unauthorized capture of screen pixels, Accessibility / AXTree data, OCR, keyboard/mouse input, clipboard contents, or background audio is treated as a release-blocking security defect.
