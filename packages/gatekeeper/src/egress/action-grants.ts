/** E11: how the gatekeeper-egress decides and explains which actions an agent may take at a connected system. */

/** Enforcement is on. Only an explicit `false` turns it off; anything else, a misspelling included, leaves it on. */
export function enforcesDeclaredActions(setting: string | undefined): boolean {
  return (setting ?? '').trim().toLowerCase() !== 'false';
}

/** The action as the agent asked for it: never its query, which may hold more than the action. */
function asked(method: string | undefined, rest: string): string {
  return `${(method ?? 'GET').toUpperCase()} ${(rest.split(/[?#]/, 1)[0] || '/').slice(0, 200)}`;
}

/** What the agent is told when it declares the action but nobody has approved it. */
export function notGrantedBody(route: string, method: string | undefined, rest: string): Record<string, unknown> {
  const action = asked(method, rest);
  return {
    error: 'action_not_granted',
    route,
    action,
    message: `${action} on ${route} is declared but not approved for this agent, so it was not sent. An admin can approve it in the agent's rules. Trying again before then will not help.`,
  };
}

/** What the agent is told when it asks for a connected system by its own address. */
export function notByHostBody(route: string, host: string): Record<string, unknown> {
  return {
    error: 'action_not_granted',
    route,
    host,
    message: `${host} belongs to the connected system ${route}, so it is reached only through that system's address in this factory, where each approved action is checked. The request was not sent.`,
  };
}

/** What the agent is told when no skill of its own declares the action. */
export function notDeclaredBody(route: string, method: string | undefined, rest: string): Record<string, unknown> {
  const action = asked(method, rest);
  return {
    error: 'action_not_declared',
    route,
    action,
    message: `${action} on ${route} is not an action this agent declares, so it was not sent. The skill that uses it must list it under actions in skill.yaml (an agent with its own code: egress.actions in cartridge.yaml), and an admin must approve it. Trying again will not help.`,
  };
}
