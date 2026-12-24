# Security

Security reports are welcome. They're also one of the few cases where **"just open a public issue with every detail"** is a spectacularly bad idea.

## Supported versions

Unless a repository says otherwise, security fixes target the current version or default branch. Older releases may get fixes when practical; there's no universal long-term support policy. Unsure whether a version is affected: say so in the report.

## Reporting a vulnerability

Preferred: **Report a vulnerability** in the repository's Security section, if **Private vulnerability reporting** is enabled.

If it isn't, **do not publish sensitive details, credentials, exploit code or step-by-step instructions in a public issue**. Open a brief issue saying you believe you found a vulnerability and need a private way to send details; we'll arrange it from there.

Include, when relevant:

- affected repository and version or commit;
- affected component;
- potential impact;
- conditions required to reproduce;
- reproduction steps or proof of concept;
- any fix or mitigation you've identified.

No academic paper needed. Clear and reproducible beats impressive.

## What counts as a security issue?

- authentication or authorization bypasses;
- unintended access to private data;
- remote code execution;
- command or code injection;
- exposed credentials or secrets;
- dangerous privilege escalation;
- anything else that can meaningfully compromise users or systems.

Ordinary bugs, non-security crashes, broken layouts, feature requests and *"I dislike this API"* belong in the normal issue tracker.

## Please avoid

While researching or demonstrating a vulnerability:

- accessing data that isn't yours;
- modifying or deleting somebody else's data;
- disrupting services;
- deliberately attacking third-party systems;
- exposing secrets publicly;
- continuing exploitation after the issue is sufficiently demonstrated.

A good proof of concept proves the point. It doesn't need a body count.

## Forks and upstream projects

Some repositories are forks or build on other open-source projects. Vulnerability entirely upstream: report it to the upstream maintainers. Caused by changes made here, or origin unclear: report it here.

## Disclosure

Give reasonable time to investigate and fix before publishing full details. Once a fix is available, coordinated public disclosure is welcome.

## Good-faith research

Welcome. Follow this policy, avoid unnecessary harm and make a reasonable effort to report responsibly, and I'll treat your work as an attempt to improve the project, not an attack.

Not a bug bounty program: no payment or response time is promised. It's an invitation to report problems responsibly instead of leaving them ticking under the floorboards.

---

Also see [GitHub's Safe Harbor Policy](https://docs.github.com/en/site-policy/security-policies/github-bug-bounty-program-legal-safe-harbor)
