from collections.abc import Iterable
from dataclasses import dataclass
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile

DEFAULT_ROSTER = Path(__file__).resolve().parents[1] / 'config' / 'agents.json'
VALID_ROLES = frozenset({'worker', 'team_lead', 'final_reviewer'})


@dataclass(frozen=True)
class AgentProfile:
    id: str
    name: str
    role: str
    model: str
    specialties: tuple[str, ...] = ()
    persona_prompt: tuple[str, ...] = ()

    def prompt_text(self, *, enabled: bool = True) -> str:
        return ' '.join(self.persona_prompt) if enabled else ''


class Roster:
    def __init__(self, profiles: list[AgentProfile] | Iterable[AgentProfile]):
        items = tuple(profiles)
        by_id: dict[str, AgentProfile] = {}
        for profile in items:
            if not isinstance(profile, AgentProfile):
                raise ValueError(f'expected AgentProfile, got {type(profile).__name__}')
            for field in ('id', 'name', 'model'):
                value = getattr(profile, field)
                if not isinstance(value, str) or not value.strip():
                    raise ValueError(f'agent {field} must be a non-empty string: {value!r}')
            if profile.id in by_id:
                raise ValueError(f'duplicate agent id: {profile.id!r}')
            if profile.role not in VALID_ROLES:
                raise ValueError(f'invalid role for {profile.id!r}: {profile.role!r}')
            by_id[profile.id] = profile

        workers = tuple(p for p in items if p.role == 'worker')
        leads = tuple(p for p in items if p.role == 'team_lead')
        reviewers = tuple(p for p in items if p.role == 'final_reviewer')
        for label, group in (('worker', workers), ('team_lead', leads), ('final_reviewer', reviewers)):
            if not group:
                raise ValueError(f'roster must include at least one {label}')

        self.profiles: tuple[AgentProfile, ...] = items
        self.by_id: dict[str, AgentProfile] = by_id
        self.workers: tuple[AgentProfile, ...] = workers
        self.team_lead: AgentProfile = leads[0]
        self.final_reviewer: AgentProfile = reviewers[0]

    def ids(self) -> tuple[str, ...]:
        return tuple(profile.id for profile in self.profiles)

    def get(self, agent_id: str) -> AgentProfile:
        return self.by_id[agent_id]

    def pick_worker(self, preferred_id: str | None = None, index: int = 0) -> AgentProfile:
        if preferred_id is not None:
            profile = self.by_id.get(preferred_id)
            if profile is not None and profile.role == 'worker':
                return profile
        return self.workers[index % len(self.workers)]

    def pick_peer_reviewer(self, owner_id: str | None = None,
                           related_owners: Iterable[str] = ()) -> AgentProfile:
        for candidate_id in related_owners:
            if candidate_id == owner_id:
                continue
            profile = self.by_id.get(candidate_id)
            if profile is not None and profile.role == 'worker':
                return profile
        if len(self.workers) == 1:
            return self.workers[0]
        for idx, worker in enumerate(self.workers):
            if worker.id == owner_id:
                return self.workers[(idx + 1) % len(self.workers)]
        return self.workers[0]

    def summary_lines(self, role: str | None = None) -> str:
        if role is not None and role not in VALID_ROLES:
            raise ValueError(f'invalid role: {role!r}')
        selected = self.profiles if role is None else tuple(p for p in self.profiles if p.role == role)
        return '\n'.join(
            f'- {p.id} ({p.name}): {", ".join(p.specialties)}' if p.specialties else f'- {p.id} ({p.name})'
            for p in selected
        )

    def to_dict(self) -> list[dict]:
        return [
            {
                'id': p.id, 'name': p.name, 'role': p.role, 'model': p.model,
                'specialties': list(p.specialties), 'persona_prompt': list(p.persona_prompt),
            }
            for p in self.profiles
        ]


def _require_str(raw: dict, field: str, index: int) -> str:
    value = raw.get(field)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f'roster profile {index} field {field!r} must be a non-empty string')
    return value.strip()


def _parse_str_tuple(raw: object, field: str, agent_id: str) -> tuple[str, ...]:
    if not isinstance(raw, list) or any(not isinstance(item, str) or not item.strip() for item in raw):
        raise ValueError(f'agent {agent_id!r} field {field!r} must be a list of non-empty strings')
    return tuple(item.strip() for item in raw)


def validate_roster_data(data: object) -> Roster:
    if not isinstance(data, dict) or not isinstance(data.get('profiles'), list):
        raise ValueError('roster JSON must be an object with a "profiles" list')
    profiles = []
    for index, raw in enumerate(data['profiles']):
        if not isinstance(raw, dict):
            raise ValueError(f'roster profile at index {index} must be an object')
        agent_id = _require_str(raw, 'id', index)
        profiles.append(AgentProfile(
            id=agent_id,
            name=_require_str(raw, 'name', index),
            role=_require_str(raw, 'role', index),
            model=_require_str(raw, 'model', index),
            specialties=_parse_str_tuple(raw.get('specialties', []), 'specialties', agent_id),
            persona_prompt=_parse_str_tuple(raw.get('persona_prompt', []), 'persona_prompt', agent_id),
        ))
    return Roster(profiles)


def load_roster(path: Path | None = None) -> Roster:
    roster_path = DEFAULT_ROSTER if path is None else Path(path)
    data = json.loads(roster_path.read_text(encoding='utf-8'))
    return validate_roster_data(data)


def save_roster(roster: Roster, path: Path | None = None) -> Path:
    roster_path = DEFAULT_ROSTER if path is None else Path(path)
    roster_path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps({'profiles': roster.to_dict()}, indent=2, ensure_ascii=False) + '\n'
    tmp_path: str | None = None
    try:
        with NamedTemporaryFile(
            'w',
            dir=roster_path.parent,
            prefix=f'.{roster_path.name}.',
            suffix='.tmp',
            encoding='utf-8',
            delete=False,
        ) as handle:
            tmp_path = handle.name
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, roster_path)
        tmp_path = None
    finally:
        if tmp_path is not None:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
    return roster_path
