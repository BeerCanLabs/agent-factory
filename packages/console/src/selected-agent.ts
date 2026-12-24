/**
 * The agent the console keeps selected after a fleet reload. The fleet reload runs from a 60 s poll whose closure holds
 * the selection from when the poll started, so it must decide from the current selection (a state updater's `prev`),
 * never from a captured value: a stale id made every poll jump the Workbench back to the first agent.
 */
export function keepSelectedAgent(prev: string, agents: ReadonlyArray<{ id: string }>, fallback?: string): string {
  if (agents.length === 0 || agents.some((a) => a.id === prev)) return prev;
  // GAP-438: when the selection is gone, prefer the agent the person may talk to over whichever agent is listed first.
  if (fallback && agents.some((a) => a.id === fallback)) return fallback;
  return agents[0].id;
}
