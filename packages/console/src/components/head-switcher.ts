export type FactoryHeadId = 'console' | 'garrison' | 'overworld' | 'chat' | 'connect';

export interface FactoryHeadItem {
  id: FactoryHeadId;
  label: string;
  href: string;
  description?: string;
}

/**
 * First-party web heads on `factory.<domain>` (DESIGN_AUTHORITY.md §6.12, #559, #688, #623).
 * Overworld is the Lens view. Web Chat and Connect stay on #559.
 */
export const FACTORY_HEADS: readonly FactoryHeadItem[] = [
  {
    id: 'console',
    label: 'Console',
    href: '/',
    description: 'Operations & governance console',
  },
  {
    id: 'garrison',
    label: 'Garrison (3D)',
    href: '/garrison/',
    description: '3D tactical operations center',
  },
  {
    id: 'overworld',
    label: 'Overworld',
    href: '/lens/overworld',
    description: '2D factory compound',
  },
];

/**
 * What this deployment has installed, as the console server reports it at `/console-config.json`. Heads appear only
 * when installed (Garrison when an upstream is configured, Overworld when enabled), never because they are listed here.
 */
export interface ConsoleConfig {
  /** Free-text environment badge, e.g. `AWS PROD` or `REHEARSAL`. Null: show no badge. */
  environmentLabel: string | null;
  /** Ids of the installed heads. The console itself is always installed. */
  heads: FactoryHeadId[];
}

export const CONSOLE_CONFIG_PATH = '/console-config.json';

/** Before the config loads (or when it cannot be read) only the console is shown and no badge. */
export const DEFAULT_CONSOLE_CONFIG: ConsoleConfig = { environmentLabel: null, heads: ['console'] };

const HEAD_IDS: readonly FactoryHeadId[] = ['console', 'garrison', 'overworld', 'chat', 'connect'];
const LABEL_MAX = 32;

/** Parses the console config defensively: unknown heads are dropped, the label is trimmed and capped. */
export function parseConsoleConfig(raw: unknown): ConsoleConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return DEFAULT_CONSOLE_CONFIG;
  const r = raw as { environmentLabel?: unknown; heads?: unknown };
  const label = typeof r.environmentLabel === 'string' ? r.environmentLabel.trim().slice(0, LABEL_MAX) : '';
  const heads = Array.isArray(r.heads) ? r.heads.filter((h): h is FactoryHeadId => typeof h === 'string' && (HEAD_IDS as readonly string[]).includes(h)) : [];
  return { environmentLabel: label || null, heads: ['console', ...new Set(heads.filter((h) => h !== 'console'))] };
}

/** The head switcher entries for the installed heads, in registry order. */
export function installedHeads(config: ConsoleConfig, registry: readonly FactoryHeadItem[] = FACTORY_HEADS): FactoryHeadItem[] {
  const on = new Set<FactoryHeadId>(['console', ...config.heads]);
  return registry.filter((h) => on.has(h.id));
}

/** Determines the active first-party head from a URL pathname (ignoring query/hash). */
export function resolveActiveHead(pathname = '/'): FactoryHeadId {
  const clean = pathname.split(/[?#]/, 1)[0] || '/';
  if (clean === '/garrison' || clean.startsWith('/garrison/')) return 'garrison';
  if (clean === '/lens/overworld' || clean.startsWith('/lens/overworld/')) return 'overworld';
  if (clean === '/overworld' || clean.startsWith('/overworld/')) return 'overworld';
  if (clean === '/chat' || clean.startsWith('/chat/')) return 'chat';
  if (clean === '/connect' || clean.startsWith('/connect/')) return 'connect';
  return 'console';
}
