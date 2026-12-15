# Security policy

## Reporting a vulnerability

Please report security issues privately through GitHub:
[report a vulnerability](https://github.com/ql4b/terraform-aws-x402-edge/security/advisories/new).

Do not open a public issue, pull request or discussion for a suspected
vulnerability.

A useful report includes the module version, the affected input or behavior,
the steps or request that show the problem, and its impact (for example, paid
content served without payment, or a secret exposed). Leave out real wallet
keys, API keys and production data.

## What to expect

This is a small, open-source project maintained without a dedicated security
team, so there is no fixed response time. Reports are read and handled
privately: a fix is prepared in a GitHub security advisory and released as a new
module version, and the advisory is published once that version is available.
Reporters are credited unless they prefer otherwise.

There is no bug bounty.

## Supported versions

| Version | Security fixes |
|---|---|
| 2.x | Yes |
| < 2.0 | No. Upgrade to 2.x (see the [2.0.0 release notes](https://github.com/ql4b/terraform-aws-x402-edge/releases/tag/v2.0.0)). |

## Scope

In scope: this module's Terraform, the edge handler (`handler/`), the committed
bundle (`assets/edge/index.js`) and the release pipeline.

Out of scope: your own CloudFront distribution, origin and AWS account; the x402
facilitator; wallets, clients and the blockchain. Report issues in those to
their owners. Some protections depend on how your distribution is built; see
[Consumer responsibilities](THREAT_MODEL.md#consumer-responsibilities).

Known design limits are listed in [THREAT_MODEL.md](THREAT_MODEL.md) and
[ROADMAP.md](ROADMAP.md). They are documented behavior, not vulnerabilities,
though reports that show a practical attack through one of them are welcome.
