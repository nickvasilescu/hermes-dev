---
title: "Pr Watch — Watch or babysit a pull request until it merges"
sidebar_label: "Pr Watch"
description: "Watch or babysit a pull request until it merges"
---

<!-- This page is auto-generated from the skill's SKILL.md by apps/docs/scripts/generate-skill-docs.py. Edit the source SKILL.md, not this page. -->

# Pr Watch

Watch or babysit a pull request until it merges.

## Skill metadata

| | |
|---|---|
| Source | Bundled (installed by default) |
| Path | `skills/software-development/pr-watch` |
| Version | `1.0.0` |
| Author | Hermes Agent |
| License | MIT |
| Platforms | linux, macos, windows |
| Tags | `GitHub`, `Pull Requests`, `CI`, `Code Review`, `Watch` |
| Related skills | [`github`](../../bundled/software-development/software-development-github.md) |

## Reference: full SKILL.md

:::info
The following is the complete skill definition that Hermes loads when this skill is triggered. This is what the agent sees as instructions when the skill is active.
:::

# PR Watch Skill

Turns on the gateway's PR watch for a pull request linked to this chat. While watching, Hermes reads
the PR every two minutes and wakes you with a short message when checks fail or all pass, someone
else comments or reviews, it gets merge conflicts, or it merges or closes. It does not merge, push
or comment by itself: you act on each wake.

## When to Use

- The user asks you to watch, babysit, keep an eye on, or monitor a PR ("tell me when CI passes",
  "fix the checks when they fail", "handle the review comments as they come in").
- You opened a PR and the user wants you to carry it through review.
- The user asks you to stop watching a PR.

## Prerequisites

- `gh` installed and signed in for the profile (`gh auth status` through `terminal`).
- A Hermes gateway serving this profile (Desktop, `hermes gateway run`, or any attached client).

## How to Run

Run through `terminal`, from inside the chat (the agent's terminal carries `HERMES_SESSION_ID`):

```
hermes pr watch <PR URL | owner/name#N | N>
hermes pr unwatch <PR URL | owner/name#N | N>
```

A bare number uses the GitHub repo the current folder's `origin` points to; pass `--repo owner/name`
otherwise. Watching a PR that is not linked yet links it first.

## Quick Reference

| Want | Command |
|---|---|
| Watch the PR you just opened | `hermes pr watch https://github.com/owner/repo/pull/12` |
| Watch by number in the checkout | `hermes pr watch 12` |
| Stop watching | `hermes pr unwatch 12` |
| Link without watching | `hermes pr link 12` |
| The user's own shortcut | `/watch`, `/watch 12`, `/watch off` |

## Procedure

1. Find the PR: the URL `gh pr create` printed, or `gh pr view --json url,number` in the checkout
   (pin `--repo owner/name` in a fork; bare `gh pr` acts on the upstream repo there).
2. Run `hermes pr watch <url>` with `terminal` and tell the user it is watched and what will wake you.
3. When a `PR #N: ...` message arrives, act on it: read failed check logs (`gh run view --log-failed`),
   reply to or address review comments, rebase on conflicts. Report what you did in one or two lines.
4. Stop with `hermes pr unwatch <url>` when the user asks, or when the work is done before merge.

## Pitfalls

- Watching stops on its own when the PR merges or closes, when the chat is settled or archived,
  after 10 comment-only wakes in a row, or after 8 failed reads in a row. Say so if it happens;
  run `hermes pr watch` again only if the user still wants it.
- A watch wake is not the user speaking. Do not treat it as approval to merge or force-push.
- The first read after turning a watch on is a baseline: failures that already existed are not
  reported then. Check the PR yourself right after turning the watch on.
- A chat whose linked PRs all merged or closed settles itself unless the user turned that off
  (`sessions.settle_on_pr_close: false` or `sessions.keep_chats_with_pr: true` in config.yaml).

## Verification

`hermes pr watch` prints `Watching owner/name#N.` and the PRs this chat watches now. In Desktop the
PR card's eye button shows the PR as watched.
