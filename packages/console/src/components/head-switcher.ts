export type FactoryHeadId = 'console' | 'garrison' | 'overworld' | 'chat' | 'connect';

export interface FactoryHeadItem {
  id: FactoryHeadId;
  label: string;
  href: string;
  description?: string;
}

/**
 * First-party web heads served on `factory.<domain>` (DESIGN_AUTHORITY.md §6.12, #559, #688).
 * Future heads (Overworld #623, Web Chat, Connect) plug into this list directly.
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
];

/** Determines the active first-party head from a URL pathname (ignoring query/hash). */
export function resolveActiveHead(pathname = '/'): FactoryHeadId {
  const clean = pathname.split(/[?#]/, 1)[0] || '/';
  if (clean === '/garrison' || clean.startsWith('/garrison/')) return 'garrison';
  if (clean === '/overworld' || clean.startsWith('/overworld/')) return 'overworld';
  if (clean === '/chat' || clean.startsWith('/chat/')) return 'chat';
  if (clean === '/connect' || clean.startsWith('/connect/')) return 'connect';
  return 'console';
}
