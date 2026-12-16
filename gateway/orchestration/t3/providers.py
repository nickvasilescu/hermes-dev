"""Join T3 MCP model options with authenticated server-side provider health."""
import datetime as dt
import hashlib
from dataclasses import dataclass


@dataclass(frozen=True)
class Choice:
    provider: str
    driver: str
    model: str
    effort: str
    option: str
    account: str

    def selection(self):
        options = [{'id': self.option, 'value': self.effort}] if self.option else []
        return {'instanceId': self.provider, 'model': self.model, 'options': options}

    def public(self):
        return dict(provider=self.provider, driver=self.driver, model=self.model, effort=self.effort)


DEFAULT = ('antigravity', 'gemini-4-neon', 'xhigh')
_EFFORT = {'antigravity': 'thought_level', 'codex': 'reasoningEffort', 'claudeAgent': 'effort',
           'cursor': 'reasoningEffort', 'pi': 'thinkingLevel', 'opencode': 'variant'}


def _gemini_quota(limits):
    if not limits or limits.get('unavailable') or limits.get('needsUsageAccess'):
        return False
    checked = dt.datetime.fromisoformat(limits['checkedAt'])
    if checked.tzinfo is None:
        return False
    age = (dt.datetime.now(dt.UTC) - checked).total_seconds()
    required = {'gemini-5h', 'gemini-weekly'}
    windows = [w for w in limits['windows'] if w['id'] in required]
    return (0 <= age <= 600 and len(windows) == len(required)
            and {w['id'] for w in windows if 0 <= w['usedPercent'] < 100} == required)


def _account(instance):
    auth = instance['auth']
    if not (instance['enabled'] and instance['installed'] and instance['status'] == 'ready'
            and auth['status'] == 'authenticated'
            and 'approval-required' in instance.get('supportedRuntimeModes', ['approval-required'])):
        return None
    driver = instance['driver']
    kind = auth.get('type')
    limits = instance.get('usageLimits') or {}
    if driver == 'antigravity' and (kind != 'oauth-personal' or not _gemini_quota(limits)):
        return None
    if driver == 'codex' and kind != 'chatgpt':
        return None
    identity = auth.get('email') or limits.get('credentialFingerprint')
    if not kind or not identity:
        return None
    return hashlib.sha256(f'{driver}:{kind}:{identity}'.encode()).hexdigest()


def _models(offer, account):
    driver = offer['driverKind']
    for model in offer['models']:
        if model['id'] == DEFAULT[1] and driver != 'antigravity':
            continue
        options = [o for o in model.get('options', []) if o['id'] == _EFFORT[driver]]
        if len(options) > 1 or (model['id'] == DEFAULT[1] and not options):
            continue
        option: dict = options[0] if options else {'id': '', 'values': ['']}
        for effort in option['values']:
            if isinstance(effort, str):
                yield Choice(offer['providerInstanceId'], driver, model['id'], effort, option['id'], account)


def choices(offers, providers):
    result = []
    for offer in offers:
        if (offer['constraints'] or offer['driverKind'] not in _EFFORT
                or 'approval-required' not in offer.get('runtimeModes', ['approval-required'])):
            continue
        matches = [p for p in providers if p['instanceId'] == offer['providerInstanceId']]
        if len(matches) != 1 or matches[0]['driver'] != offer['driverKind']:
            continue
        if account := _account(matches[0]):
            result.extend(_models(offer, account))
    return result


async def catalog(client):
    config = await client.config()
    options = choices(client.capabilities['providers'], config['providers'])
    options = [c for c in options if client.settings.accounts.get(c.provider) == c.account]
    projects = (await client.call('t3_project_list'))['projects']
    projects = [dict(id=p['id'], title=p['title']) for p in projects if not p['archivedAt'] and not p['deletedAt']
                and client.settings.projects.get(p['id']) == p['workspaceRoot']]
    return options, projects
