from ..roster import AgentProfile

PHASE_TARGET = {
    'plan': 'planner', 'review': 'planner', 'conflict': 'planner', 'escalate': 'planner',
    'work': 'worker', 'peer_review': 'worker',
}

PI_TOOL_INSTRUCTION = (
    'Complete the task in your isolated Git worktree (the current directory). '
    'Use ls first; if the directory is empty, create new files directly here with write. '
    'Use read to inspect files, edit or write to implement changes (use write if edit fails on '
    'ambiguous matches), verify with read, and reply with a brief plain-text summary.'
)

PI_TOOL_INSTRUCTION_EXEC = (
    'Complete the task in your isolated Git worktree (the current directory). '
    'Use ls first; if the directory is empty, create new files directly here with write. '
    'Use read to inspect files, edit or write to implement changes (use write if edit fails on '
    'ambiguous matches), verify with read or run_command (use python3 and stdlib unittest if '
    'pytest is unavailable), and reply with a brief plain-text summary.'
)

ENV_FAILURE_MARKERS = ('Pi dependency unavailable', 'No such file or directory', 'Permission denied')


def _obj(**properties):
    return {
        'type': 'object', 'properties': properties,
        'required': list(properties), 'additionalProperties': False,
    }


def make_messages(system: str, user: str) -> list[dict]:
    return [{'role': 'system', 'content': system}, {'role': 'user', 'content': user}]


def with_persona(profile: AgentProfile, instruction: str, enabled: bool) -> str:
    persona = profile.prompt_text(enabled=enabled)
    return f'{persona}\n\n{instruction}' if persona else instruction


_STR_LIST = {'type': 'array', 'items': {'type': 'string'}}

PLAN_SCHEMA = _obj(
    tasks={'type': 'array', 'minItems': 1, 'items': _obj(
        id={'type': 'string'}, description={'type': 'string'},
        depends_on=_STR_LIST, context_k={'type': 'integer', 'minimum': 1, 'maximum': 256},
        owner={'type': 'string'},
    )},
    acceptance_criteria=_STR_LIST,
)
PEER_REVIEW_SCHEMA = _obj(approved={'type': 'boolean'}, comments=_STR_LIST)
PEER_DEBATE_SCHEMA = _obj(reply={'type': 'string'}, resolved={'type': 'boolean'}, finding={'type': 'string'})
ESCALATE_SCHEMA = _obj(
    action={'type': 'string', 'enum': ['clarify', 'reassign', 'abort']},
    new_owner={'type': ['string', 'null']},
    message={'type': 'string'},
)
ATTRIBUTE_SCHEMA = _obj(task_ids=_STR_LIST)
FINAL_REVIEW_SCHEMA = _obj(
    accepted={'type': 'boolean'},
    findings={'type': 'array', 'items': _obj(task_id={'type': 'string'}, message={'type': 'string'})},
)
CONFLICT_SCHEMA = _obj(
    resolved={'type': 'boolean'},
    files={'type': 'array', 'items': _obj(path={'type': 'string'}, content={'type': 'string'})},
    reason={'type': 'string'},
)
MEMORY_UPDATE_SCHEMA = _obj(
    updates={'type': 'array', 'items': _obj(
        event_ids={'type': 'array', 'items': {'type': 'integer'}},
        coworker={'type': ['string', 'null']},
        kind={'type': 'string', 'enum': ['recollection', 'pattern']},
        status={'type': 'string', 'enum': ['open', 'resolved']},
        summary={'type': 'string'},
        technical_delta={'type': 'integer', 'minimum': -1, 'maximum': 1},
        comfort_delta={'type': 'integer', 'minimum': -1, 'maximum': 1},
    )},
)
