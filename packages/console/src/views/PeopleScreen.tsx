import React from 'react';
import { ScreenTabs } from '../components/ScreenTabs.js';
import { NoAccess } from '../components/NoAccess.js';
import { PeopleView } from './PeopleView.js';
import { IdentitiesView } from './IdentitiesView.js';
import { TeamsView } from './TeamsView.js';
import { screenTitle } from '../copy/screen-names.js';
import { PEOPLE_TABS, type PeopleTab } from '../copy/screen-routes.js';

/** The People tabs this person can open. Teams and Chat accounts are an admin's. */
export function peopleTabsFor(isAdmin: boolean): ReadonlyArray<{ id: PeopleTab; label: string }> {
  return PEOPLE_TABS.filter((t) => (t.id !== 'chat-accounts' && t.id !== 'teams') || isAdmin);
}

/**
 * Slice 4 (TSK-528, decision 2): People, with tabs People, Roles, Teams and Chat accounts. Shown to anyone who can manage people,
 * as before. A tab the person cannot open (an old Identities link for a non-admin) shows the No access panel.
 */
export const PeopleScreen: React.FC<{
  tab?: PeopleTab;
  isAdmin: boolean;
  onSelectTab: (tab: PeopleTab) => void;
  onSeeSessions?: (owner: string) => void;
  onOpenProfile?: () => void;
}> = ({ tab = 'people', isAdmin, onSelectTab, onSeeSessions }) => (
  <div className="space-y-4" data-screen="people" data-active-tab={tab}>
    <h1 className="text-lg font-semibold">{screenTitle('people')}</h1>
    <ScreenTabs label={screenTitle('people')} tabs={peopleTabsFor(isAdmin)} active={tab} onSelect={onSelectTab} />
    {tab === 'people' && <PeopleView section="people" onSeeSessions={onSeeSessions} />}
    {tab === 'roles' && <PeopleView section="roles" />}
    {tab === 'teams' && (isAdmin ? <TeamsView /> : <NoAccess role="admin" what="Teams are managed by admins." />)}
    {tab === 'chat-accounts' &&
      (isAdmin ? (
        <IdentitiesView />
      ) : (
        <NoAccess role="admin" what={`Chat account links are managed by admins. To link your own, open ${screenTitle('profile')}.`} />
      ))}
  </div>
);
