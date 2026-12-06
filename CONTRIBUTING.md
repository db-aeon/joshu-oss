# Contributing to Joshu (open source)

Thank you for contributing to the Joshu open-source box stack.

**This repository (`joshu-oss`) is canonical for AGPL code.** Open pull requests here — not in the private fleet monorepo.

---

## Contributor License Agreement (CLA)

Joshu is dual-licensed (AGPL-3.0 + commercial). By submitting a pull request,
you agree that your contributions may be used under **both** licenses.

1. Open a pull request on **this repository** (`db-aeon/joshu-oss`).
2. The **CLA Assistant** bot will prompt you to sign the CLA (one-time per GitHub account).
3. We cannot merge external contributions without a signed CLA.

See [CLA.md](CLA.md) for the full text.

---

## Development setup

- Local box stack: [docs/local-installation.md](docs/local-installation.md)
- ArozOS parity: `npm run dev:arozos`
- Self-host Docker: [docs/self-host.md](docs/self-host.md)
- Boundary check: `npm run check:oss-boundaries`

---

## Scope

This repository is the **AGPL box stack**. The control plane (`hello.joshu.me`)
and fleet-only operator scripts live in **private** repositories and are not
accepting public contributions.

Do not hardcode fleet customer names or emails in skills, docs, or factory defaults —
use generic owner/companion language and runtime identity (`identity.json`, env).

---

## Code style

Match surrounding code. Keep diffs focused.

## Writing style

Write docs, code comments, commit messages, and pull request descriptions with the skill in `.claude/skills/plain-writing/`. Write a report with the skill in `integrations/hermes/skills/writing/technical-writing/`, which Joshu boxes use too. Claude Code loads both skills when you open this repository. The maintainers keep `plain-writing` in the private repository and copy it here with each release, so they port a change to it by hand.

## Multi-root workspace (Cursor)

When both `joshu-oss/` and `joshu/` are open:

- Edit **AGPL** files in `joshu-oss/`
- Edit **fleet-only** files in `joshu/proprietary/` and `joshu/docs/Joshu-SOP/`
- After OSS releases, fleet maintainers run `bash scripts/sync-from-oss.sh` in the private repo (rsync — see fleet `docs/oss-fleet-sync.md`)

---

## Security

Do not commit secrets. Report security issues to info@joshu.me rather than
opening public issues for sensitive findings.
