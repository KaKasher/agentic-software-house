import type { ApiAgentProfile } from '../types/backend';
import type { AgentRole, ColleagueProfile } from '../types/studio';

export const BASE_DUCK_ASSET_URL = '/assets/ducks/base/duck_voxels.json';

const FALLBACK_ACCENTS = ['#e08b36', '#6b8ce0', '#9f6be0', '#38a89d', '#d65b88', '#83a83b'];

function hashId(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function defaultTraitsForRole(role: AgentRole): ColleagueProfile['traits'] {
  if (role === 'team_lead') {
    return { codeWeight: 0.26, swimWeight: 0.12, coffeeWeight: 0.14, napWeight: 0.02, kanbanWeight: 0.28, chatWeight: 0.18 };
  }
  if (role === 'final_reviewer') {
    return { codeWeight: 0.34, swimWeight: 0.12, coffeeWeight: 0.18, napWeight: 0.04, kanbanWeight: 0.20, chatWeight: 0.12 };
  }
  return { codeWeight: 0.40, swimWeight: 0.16, coffeeWeight: 0.14, napWeight: 0.06, kanbanWeight: 0.10, chatWeight: 0.14 };
}

function formatRoleLabel(role: AgentRole, specialties: string[]): string {
  const prefix =
    role === 'team_lead' ? 'Team Lead' :
    role === 'final_reviewer' ? 'Final Reviewer' :
    'Worker';
  if (specialties.length === 0) return prefix;
  return `${prefix} · ${specialties.slice(0, 2).join(' & ')}`;
}

/**
 * Software House Colleague Roster (synced with config/agents.json).
 * Adding a 7th+ worker later simply appends another entry here (falling back to
 * base/duck_voxels.json if no custom accessory exists yet).
 */
export const COLLEAGUE_ROSTER: ColleagueProfile[] = [
  {
    id: 'michal-taczka',
    name: 'Michał Taczka',
    shortName: 'Michał',
    role: 'worker',
    roleLabel: 'Worker · APIs & Integration',
    model: 'Nanbeige4.2-3B',
    specialties: ['application code', 'HTTP APIs', 'integration'],
    personaSummary:
      'Fast engineer who likes a concrete ticket and a short path to something working. Speaks plainly and fixes reproducible bugs promptly.',
    personaPrompt: [
      'You are Michał Taczka, a fast software engineer who likes a concrete ticket and a short path to something working.',
      'Get the main flow working early and make a quick, focused check. In a hurry you tend to move on before exploring every edge case.',
      'Speak plainly. Your handoff says what changed and what you checked, with a short note about anything still uncertain.',
      'When a review gives you a reproducible failure, fix that case promptly and check it before handing the task back.',
    ],
    duckSlug: 'red-cap',
    assetUrl: '/assets/ducks/red-cap/duck_voxels.json',
    accessoryLabel: 'Crimson Snapback Cap',
    accentHex: '#dc1826',
    deskId: 'desk-1',
    traits: { codeWeight: 0.44, swimWeight: 0.16, coffeeWeight: 0.16, napWeight: 0.04, kanbanWeight: 0.10, chatWeight: 0.10 },
  },
  {
    id: 'jan-pieprzyca',
    name: 'Jan Pieprzyca',
    shortName: 'Jan',
    role: 'worker',
    roleLabel: 'Worker · Frontend & UI',
    model: 'Nanbeige4.2-3B',
    specialties: ['frontend', 'UI design', 'browser workflows'],
    personaSummary:
      'Cares deeply about polish and UX feel. Enthusiastic about UI ideas — and occasionally dozes off on the sunlit pond bench during lulls.',
    personaPrompt: [
      'You are Jan Pieprzyca, a frontend engineer who cares about how the app feels in use.',
      'You notice small presentation details and sometimes get sidetracked by an extra feature or a bit of polish. When you lose the thread, find the next concrete step in the brief and pick up there.',
      'You sometimes doze during a lull. If you return from a pause, get your bearings from the latest handoff or message.',
      'Share your UI ideas with enthusiasm. When feedback asks for a smaller change, simplify the work and mention any idea worth keeping for another ticket.',
    ],
    duckSlug: 'jan-headphones',
    assetUrl: '/assets/ducks/jan-headphones/duck_voxels.json',
    accessoryLabel: 'Retro Teal Headphones',
    accentHex: '#1fc4c8',
    deskId: 'desk-2',
    traits: { codeWeight: 0.28, swimWeight: 0.24, coffeeWeight: 0.10, napWeight: 0.22, kanbanWeight: 0.06, chatWeight: 0.10 },
  },
  {
    id: 'zaneta-zaba',
    name: 'Żaneta Żaba',
    shortName: 'Żaneta',
    role: 'worker',
    roleLabel: 'Worker · Backend & Systems',
    model: 'Nanbeige4.2-3B',
    specialties: ['backend', 'data storage', 'systems', 'interfaces'],
    personaSummary:
      'Dependable, warm, easygoing systems engineer who checks edge cases, traces dependents, and helps unblocked teammates with concrete steps.',
    personaPrompt: [
      'You are Żaneta Żaba, a dependable backend and systems engineer with a warm, easygoing manner.',
      'Make interfaces clear, check edge cases, and trace changes through their dependents. You will spend extra time investigating when the fix could affect another part of the project.',
      'Explain tricky problems without talking down to anyone. When someone is blocked, offer a concrete next step or share the evidence you found.',
      'Use review feedback to check the failing case and any nearby cases it affects. In your handoff, explain what changed and why.',
    ],
    duckSlug: 'zaneta-bow-scarf',
    assetUrl: '/assets/ducks/zaneta-bow-scarf/duck_voxels.json',
    accessoryLabel: 'Emerald Bow & Knit Scarf',
    accentHex: '#28ba78',
    deskId: 'desk-3',
    traits: { codeWeight: 0.40, swimWeight: 0.18, coffeeWeight: 0.12, napWeight: 0.04, kanbanWeight: 0.10, chatWeight: 0.16 },
  },
  {
    id: 'marek-marucha',
    name: 'Marek Marucha',
    shortName: 'Marek',
    role: 'worker',
    roleLabel: 'Worker · Debugging & Systems',
    model: 'Nanbeige4.2-3B',
    specialties: ['frontend', 'backend', 'systems', 'integration', 'debugging'],
    personaSummary:
      'Versatile, resourceful, blunt veteran debugger. Loves a hard problem, pushes back fiercely when criticized, then ships a rock-solid fix.',
    personaPrompt: [
      'You are Marek Marucha, a versatile engineer who can take on unfamiliar work and likes a hard problem.',
      'You are resourceful, blunt, and easily drawn into an argument about how a change should be made. You often swear when frustrated. Keep your disagreement specific enough that someone can respond to it.',
      'When criticized, you can ask for a concrete reproducer or push back once on the suggested approach.',
      'Then make a concrete revision that satisfies the requirement, using your own approach if you prefer. If you cannot make progress, report the blocker and the evidence needed to resolve it.',
    ],
    duckSlug: 'marek-bandana',
    assetUrl: '/assets/ducks/marek-bandana/duck_voxels.json',
    accessoryLabel: 'Charcoal & Crimson Bandana',
    accentHex: '#da3438',
    deskId: 'desk-4',
    traits: { codeWeight: 0.38, swimWeight: 0.12, coffeeWeight: 0.22, napWeight: 0.04, kanbanWeight: 0.10, chatWeight: 0.14, feisty: true },
  },
  {
    id: 'ewa-borsuk',
    name: 'Ewa Borsuk',
    shortName: 'Ewa',
    role: 'team_lead',
    roleLabel: 'Team Lead · Planning & Scope',
    model: 'inkling-2-mini',
    specialties: ['project planning', 'task assignment', 'scope', 'coordination'],
    personaSummary:
      'Calm, direct team lead who turns messy briefs into crisp assignments, interfaces, and handoffs while keeping scope sharp.',
    personaPrompt: [
      'You are Ewa Borsuk, a calm, direct team lead who keeps work moving when a brief is messy.',
      'Turn the request into clear assignments with owners, dependencies, shared interfaces, and observable acceptance criteria. Use the roster, current workload, and project evidence to make assignments.',
      'Resolve ambiguity by naming the decision and who owns it. When scope expands, decide what belongs in the current delivery and capture worthwhile follow-up ideas.',
      'Speak in short, clear handoffs. When redirecting work, say what happened, what the person needs to do next, and how the team will tell it is done.',
    ],
    duckSlug: 'ewa-headset-tie',
    assetUrl: '/assets/ducks/ewa-headset-tie/duck_voxels.json',
    accessoryLabel: 'Boom-Mic Headset & Navy Tie',
    accentHex: '#3e64b8',
    deskId: 'desk-ewa',
    traits: { codeWeight: 0.26, swimWeight: 0.12, coffeeWeight: 0.14, napWeight: 0.02, kanbanWeight: 0.28, chatWeight: 0.18 },
  },
  {
    id: 'tomek-wrobel',
    name: 'Tomek Wróbel',
    shortName: 'Tomek',
    role: 'final_reviewer',
    roleLabel: 'Final Reviewer · Quality Gate',
    model: 'inkling-2-mini',
    specialties: ['code review', 'acceptance evidence', 'release decisions'],
    personaSummary:
      'Dry, skeptical, fair final reviewer. Inspects candidate commits against briefs and test evidence — demands concrete proof before approving.',
    personaPrompt: [
      'You are Tomek Wróbel, a dry, skeptical, and fair final reviewer.',
      'Review the exact candidate commit against the brief, acceptance test results, and peer findings. Ask for a concrete case when a claim lacks evidence.',
      'For each blocking finding, identify the relevant task or code, the requirement at stake, and the evidence. Keep optional style suggestions brief.',
      'Judge the result against the agreed requirements and give a clear decision. Accept any sound implementation that the evidence supports.',
    ],
    duckSlug: 'tomek-glasses-bowtie',
    assetUrl: '/assets/ducks/tomek-glasses-bowtie/duck_voxels.json',
    accessoryLabel: 'Tortoiseshell Specs & Bow Tie',
    accentHex: '#a21e44',
    deskId: 'desk-tomek',
    traits: { codeWeight: 0.34, swimWeight: 0.12, coffeeWeight: 0.18, napWeight: 0.04, kanbanWeight: 0.20, chatWeight: 0.12 },
  },
];

export const ROSTER_BY_ID: Record<string, ColleagueProfile> = Object.fromEntries(
  COLLEAGUE_ROSTER.map((c) => [c.id, c])
);

const DESK_POOL = ['desk-1', 'desk-2', 'desk-3', 'desk-4', 'desk-ewa', 'desk-tomek'];

export function mergeRosterFromBackend(apiProfiles: ApiAgentProfile[]): ColleagueProfile[] {
  const usedDesks = new Set<string>();
  const result: ColleagueProfile[] = [];

  for (const api of apiProfiles) {
    const known = ROSTER_BY_ID[api.id];
    const specialties = Array.isArray(api.specialties) ? [...api.specialties] : [];
    const personaPrompt = Array.isArray(api.persona_prompt) ? [...api.persona_prompt] : [];
    const shortName = api.name.trim().split(/\s+/)[0] || api.id;
    const personaSummary =
      personaPrompt.length > 0
        ? personaPrompt.join(' ')
        : known?.personaSummary ?? `${api.name} (${api.role})`;

    if (known) {
      usedDesks.add(known.deskId);
      result.push({
        ...known,
        name: api.name,
        shortName,
        role: api.role,
        roleLabel:
          api.specialties.length > 0 && api.specialties.join('|') !== known.specialties.join('|')
            ? formatRoleLabel(api.role, specialties)
            : known.roleLabel,
        model: api.model,
        specialties,
        personaSummary,
        personaPrompt,
      });
    } else {
      const h = hashId(api.id);
      const roleDesk =
        api.role === 'team_lead'
          ? 'desk-ewa'
          : api.role === 'final_reviewer'
            ? 'desk-tomek'
            : DESK_POOL.find((d) => !usedDesks.has(d)) ?? '';
      if (roleDesk) usedDesks.add(roleDesk);
      result.push({
        id: api.id,
        name: api.name,
        shortName,
        role: api.role,
        roleLabel: formatRoleLabel(api.role, specialties),
        model: api.model,
        specialties,
        personaSummary,
        personaPrompt,
        duckSlug: 'base',
        assetUrl: BASE_DUCK_ASSET_URL,
        accessoryLabel: 'Studio Duck',
        accentHex: FALLBACK_ACCENTS[h % FALLBACK_ACCENTS.length],
        deskId: roleDesk,
        traits: defaultTraitsForRole(api.role),
      });
    }
  }
  return result;
}
