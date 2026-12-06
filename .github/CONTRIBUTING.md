# Contributing

This repository is an independent fork of GitHub Desktop. It is not an
official GitHub release and does not use the upstream Desktop team's triage,
release, or support processes.

## Before contributing

- Follow the [Code of Conduct](../CODE_OF_CONDUCT.md).
- For security issues, follow [SECURITY.md](../SECURITY.md) instead of opening
  a public issue.
- Search existing issues and pull requests in this fork before opening a new
  one.

## Bug reports and feature requests

Include the operating system, build/commit, exact steps, expected and actual
behavior, screenshots or logs where useful, and whether the behavior also
occurs in upstream GitHub Desktop. For feature requests, describe the workflow
and why existing behavior is insufficient.

## Development

Start with [docs/contributing/setup.md](../docs/contributing/setup.md). The
normal validation gate is in [rust/MIGRATION.md](../rust/MIGRATION.md). Keep
changes focused, preserve user data and credential boundaries, and include
runtime evidence for behavior changes.

Pull requests should explain what changed, why, validation performed, remaining
risk, and whether the change affects authentication, credentials, destructive
operations, packaging, signing, updates, or platform-specific behavior.
