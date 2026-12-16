"""``hermes pr watch|unwatch|link`` — pull requests linked to a conversation, from a terminal.

The agent runs these through its terminal when the user asks it to watch or babysit a PR (the
bundled ``pr-watch`` skill); people can too. The conversation defaults to the one the command runs
in (``HERMES_SESSION_ID``, which the agent's terminal carries). The edit is the owner's
``session.pr_link`` control, so the gateway's PR watcher (``gateway/pr_watch.py``) picks it up on
its next pass; nothing writes ``state.db`` behind the owner's back.
"""

from __future__ import annotations

import argparse
import os
import sys

_ACTIONS = {"watch": "watch", "unwatch": "unwatch", "link": "link", "unlink": "unlink"}


def _origin_repo(cwd: str) -> str | None:
    """``owner/name`` of the GitHub repo the folder pushes to, for a bare PR number."""
    from hermes_cli.web_git import _git_line, github_repo_of
    return github_repo_of(_git_line(cwd, ["config", "--get", "remote.origin.url"]) or "")


def resolve_target(args: argparse.Namespace) -> tuple[str, str, int]:
    """``(session_id, repo, number)``; raises ``SystemExit(2)`` with a reason on bad input."""
    from persistence.conversation.pr_links import parse_pr_reference
    session_id = args.session or os.environ.get("HERMES_SESSION_ID", "")
    if not session_id:
        raise SystemExit("No conversation to act on: pass --session <id> (the agent's terminal sets it).")
    ref = parse_pr_reference(args.pr, default_repo=args.repo or _origin_repo(os.getcwd()))
    if ref is None:
        raise SystemExit(f"Not a pull request: {args.pr!r}. Give its URL, owner/name#N, or a number "
                         "inside the repo's checkout (or with --repo owner/name).")
    return session_id, ref[0], ref[1]


async def _rpc(session_id: str, action: str, repo: str, number: int) -> dict:
    from hermes_cli.gateway_client import connect_gateway
    async with connect_gateway() as client:
        return await client.rpc("session.pr_link", session_id=session_id, action=action, repo=repo, number=number)


def _describe(action: str, repo: str, number: int, linked: list[dict]) -> str:
    verb = {"watch": "Watching", "unwatch": "Stopped watching", "link": "Linked", "unlink": "Unlinked"}[action]
    lines = [f"{verb} {repo}#{number}."]
    if action == "watch":
        lines.append("The agent is woken when its checks fail or pass, others comment or review, it conflicts, "
                     "or it merges or closes; watching stops on merge/close.")
    watched = [f"{link['repo']}#{link['number']}" for link in linked if link.get("watching")]
    lines.append("Watching now: " + (", ".join(watched) if watched else "nothing"))
    return "\n".join(lines)


def cmd_pr(args: argparse.Namespace) -> int:
    import asyncio
    from hermes_cli.gateway_client import GatewayClientError
    action = _ACTIONS[args.pr_action]
    session_id, repo, number = resolve_target(args)
    try:
        result = asyncio.run(_rpc(session_id, action, repo, number))
    except GatewayClientError as exc:
        print(f"Could not {action} {repo}#{number}: {exc}", file=sys.stderr)
        return 1
    print(_describe(action, repo, number, result.get("linked_prs") or []))
    return 0


def build_pr_parser(subparsers) -> None:
    parser = subparsers.add_parser(
        "pr", help="Link pull requests to a conversation and watch them",
        description="Link a pull request to a conversation, or watch it: the gateway reads it every two "
                    "minutes and wakes the agent on failed or passing checks, comments and reviews from "
                    "others, merge conflicts, and merge/close. A conversation whose linked PRs all merged "
                    "or closed settles on its own (sessions.settle_on_pr_close).")
    actions = parser.add_subparsers(dest="pr_action", required=True)
    helps = {"watch": "Watch a pull request (links it first)", "unwatch": "Stop watching a pull request",
             "link": "Link a pull request to the conversation", "unlink": "Unlink a pull request"}
    for name, text in helps.items():
        sub = actions.add_parser(name, help=text, description=text)
        sub.add_argument("pr", help="PR URL, owner/name#N, or a number (repo from the checkout's origin)")
        sub.add_argument("--session", default=None, help="Conversation id (default: $HERMES_SESSION_ID)")
        sub.add_argument("--repo", default=None, help="owner/name for a bare PR number")
        sub.set_defaults(func=cmd_pr)
