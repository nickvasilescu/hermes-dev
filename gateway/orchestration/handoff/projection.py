"""The only accepted provider convention is a live, fixed, two-answer choice."""
from gateway.orchestration.handoff.state import STEPS
from gateway.orchestration.t3.links import digest
from gateway.orchestration.t3.transport import Refused


def one(rows, key, value):
    matches = [r for r in rows if r.get(key) == value]
    if len(matches) != 1:
        raise Refused('ambiguous_request')
    return matches[0]


def binding(data, run, identity, environment, request):
    rid = request['id']
    thread = data['thread']['id']
    item = one(data['turnItems'], 'requestId', rid)
    node = one(data['nodes'], 'id', item['nodeId'])
    prompt = one(data['runtimeRequests'], 'id', rid)
    turn = one(data['providerTurns'], 'id', item['providerTurnId'])
    if (not environment or not identity or not all(identity) or item.get('responseMode')
            or node['status'] != 'waiting' or node['runtimeRequestId'] != rid
            or node['id'] != prompt['nodeId'] or node['providerTurnId'] != turn['id']
            or turn['nodeId'] != run['rootNodeId'] or node['rootNodeId'] != run['rootNodeId']
            or turn['status'] != 'running' or turn.get('runAttemptId') != run.get('activeAttemptId')):
        raise Refused('stale_request')
    for record in (node, item):
        if (record['threadId'], record['runId'], record['providerThreadId']) != (thread, run['id'], identity[0]):
            raise Refused('stale_request')
    return digest(environment, identity, thread, run['id'], turn['id'], node['id'], rid, request['questions'])


def classify(view, data, run, identity, environment):
    for request in view['requests']:
        if request['kind'] != 'question' or len(request['questions']) != 1:
            continue
        q = request['questions'][0]
        if q['text'] not in {f'hermes.computer.{name}' for name in STEPS}:
            continue
        if q['id'] != 'choice' or q['custom'] or q['options'] != ['Returned', 'Skipped']:
            raise Refused('invalid_request')
        request.update(kind='computer', binding=binding(data, run, identity, environment, request))
