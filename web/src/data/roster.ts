import type { ColleagueProfile } from '../types/studio';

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
