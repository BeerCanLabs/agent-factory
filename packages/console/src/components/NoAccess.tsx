import React from 'react';

/**
 * TSK-522 (GAP-427): the one card a person sees on a page they may not use. It names the role that opens the page.
 * `role` is the plain role name ("admin", "agent owner"); `what` optionally says what the page is for.
 */
export const NoAccess: React.FC<{ role: string; what?: string }> = ({ role, what }) => (
  <div data-no-access className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-10 text-center text-xs text-slate-500">
    <p className="font-semibold text-sm text-slate-700 dark:text-slate-300">You don't have access to this page.</p>
    <p className="text-slate-500 text-[11px] mt-1">
      {what ? `${what} ` : ''}Ask an admin for the {role} role.
    </p>
  </div>
);
