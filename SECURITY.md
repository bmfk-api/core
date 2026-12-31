# Security policy

## Supported versions

Only the latest minor release of `@bmfk/api` gets security fixes.

## Reporting a vulnerability

Report privately through GitHub: **Security → Report a vulnerability** on this repository. Do not open a
public issue.

Please include the affected version, what an attacker can do, and steps or code to reproduce it.

## What happens next

| Step | Target |
|---|---|
| Acknowledgement | 2 working days |
| Assessment and severity (CVSS) | 5 working days |
| Fix released — critical or high | 30 days at most |
| Fix released — medium or low | next planned release |

Every fix is listed in `CHANGELOG.md` under **Security**, with its advisory once it is published.

## How releases are made

- Only the project's author and maintainer commits to `main` directly; commits and release tags are signed.
  Everyone else contributes through pull requests, which the maintainer reviews before they are merged. Once
  there is a second maintainer, every change will need a review by someone other than its author.
- CI runs type checks, the test suite and `npm audit` on every push to `main` and every pull request.
- Packages are published only from CI, after a manual approval, with npm provenance, so each release can be
  traced to its commit and workflow run. Dependencies are installed there without running their install
  scripts. The job that builds and tests a release can't publish anything; the one that publishes installs
  nothing and publishes the file that was tested, checked by its SHA-256. An SBOM (CycloneDX) is attached to
  every GitHub release.
