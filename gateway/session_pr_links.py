"""``session.pr_link``: pull requests linked to a conversation, and turning their PR watch on or off.

The links live on the session row (``persistence/conversation/pr_links.py``, lineage-wide); the
gateway's PR watcher (``gateway/pr_watch.py``) reads them every couple of minutes. Desktop links the
PR its ship control just opened (``source: ship``) and toggles the watch from the PR card's eye; the
``/watch`` slash command and ``hermes pr watch`` reach the same edit through :func:`apply_pr_link`.
"""
import asyncio
import time
from functools import partial

from persistence.conversation import pr_links
from persistence.conversation.pr_links import public_linked_prs
from persistence.core.errors import AuthorityRefusal

from gateway.session_persistence import authority_persistence

_ACTIONS = ('link', 'unlink', 'watch', 'unwatch')
_PARAMS = {'session_id', 'profile', 'action', 'repo', 'number', 'url', 'source'}


def handlers(connection):
    return {'session.pr_link': partial(session_pr_link, connection)}


def _edit(action, repo, number, *, url='', source='manual', now):
    """The ``linked_prs`` edit for *action*; raises ``AuthorityRefusal`` for an impossible one."""
    def edit(entries):
        try:
            if action == 'link':
                return pr_links.link_pr(entries, repo, number, url=url, source=source, now=now)
            if action == 'unlink':
                return pr_links.unlink_pr(entries, repo, number)
            if action == 'watch' and pr_links.find_link(entries, repo, number) is None:
                # Watching a PR the conversation does not link yet links it first, as T3 does.
                entries = pr_links.link_pr(entries, repo, number, url=url, source=source, now=now)
            return pr_links.set_watching(entries, repo, number, action == 'watch', now=now)
        except KeyError as exc:
            raise AuthorityRefusal('not_found', field='number', detail=str(exc)) from exc
        except ValueError as exc:
            raise AuthorityRefusal('invalid_params', field='repo', detail=str(exc)) from exc
    return edit


def apply_pr_link(store, session_id, action, repo, number, *, url='', source='manual'):
    """Apply one link/watch edit to *session_id*'s lineage; its public links afterwards."""
    if action not in _ACTIONS:
        raise AuthorityRefusal('invalid_params', field='action')
    entries = store.sessions.edit_linked_prs(session_id, _edit(action, repo, number, url=url or '',
                                                               source=source, now=time.time()))
    if entries is None:
        raise AuthorityRefusal('not_found', field='session_id')
    return public_linked_prs(entries)


async def session_pr_link(connection, ref, params):
    if 'session:control' not in connection.actor.capabilities:
        raise AuthorityRefusal('permission_denied')
    if set(params) - _PARAMS or not isinstance(params.get('session_id'), str):
        raise AuthorityRefusal('invalid_params')
    repo, number = params.get('repo'), params.get('number')
    if not isinstance(repo, str) or type(number) is not int or number <= 0:
        raise AuthorityRefusal('invalid_params', field='number')
    source = params.get('source', 'manual')
    if source not in {'ship', 'manual'}:
        raise AuthorityRefusal('invalid_params', field='source')
    linked = await asyncio.to_thread(
        apply_pr_link, authority_persistence(connection.authority), params['session_id'], params.get('action'),
        repo, number, url=params.get('url') or '', source=source)
    return {'linked_prs': linked}


def plan_watch(arg, links, default_repo=None):
    """``[(action, repo, number)]`` for ``/watch [pr | off [pr]]`` given the chat's links, or the
    reason it cannot act (a str). A bare ``/watch`` watches the chat's only open PR."""
    words = (arg or '').split()
    off = bool(words) and words[0].lower() in ('off', 'stop')
    words = words[1:] if off else words
    action = 'unwatch' if off else 'watch'
    if words:
        token = words[0]
        digits = token.lstrip('#')
        matches = [link for link in links if digits.isdigit() and link['number'] == int(digits)]
        if len(matches) == 1:
            return [(action, matches[0]['repo'], matches[0]['number'])]
        ref = pr_links.parse_pr_reference(token, default_repo)
        if ref is None:
            return f'Not a pull request: {token}. Give its URL or owner/name#number.'
        return [(action, ref[0], ref[1])]
    if off:
        targets = [link for link in links if link.get('watching')]
        return [('unwatch', link['repo'], link['number']) for link in targets] or \
            'Not watching any pull request in this chat.'
    open_links = [link for link in links if link.get('state', 'open') == 'open']
    if len(open_links) == 1:
        return [('watch', open_links[0]['repo'], open_links[0]['number'])]
    if not open_links:
        return 'No open pull request is linked to this chat. Use /watch <PR URL>.'
    listed = ', '.join(f"#{link['number']}" for link in open_links)
    return f'Several pull requests are linked ({listed}). Use /watch <number>.'


def describe_watch(linked):
    watched = [f"{link['repo']}#{link['number']}" for link in linked if link.get('watching')]
    if not watched:
        return 'Not watching any pull request in this chat.'
    return ('Watching ' + ', '.join(watched) + ': the agent is woken when checks fail or pass, others comment '
            'or review, it conflicts, or it merges or closes. /watch off stops.')


def watch_command(store, session_id, arg):
    """The owner's ``/watch``: plan against the stored links, apply each edit, describe the result."""
    entry = store.sessions.summary(session_id, compact_rows=True)
    if entry is None:
        return 'This chat is not saved yet; send a message first.'
    links = public_linked_prs(entry.session.linked_prs_json, cloud_workspace=entry.cloud_workspace)
    plan = plan_watch(arg, links)
    if isinstance(plan, str):
        return plan
    linked = []
    try:
        for action, repo, number in plan:
            linked = apply_pr_link(store, session_id, action, repo, number)
    except AuthorityRefusal as exc:
        return f'Could not {plan[0][0]} {plan[0][1]}#{plan[0][2]}: {exc.detail or exc.reason}'
    return describe_watch(linked)
