import React from 'react';
import { ScreenTabs } from '../components/ScreenTabs.js';
import { NoAccess } from '../components/NoAccess.js';
import { KeysView } from './KeysView.js';
import { SignInProvidersView } from './SignInProvidersView.js';
import { LegacyCredentialsView } from './LegacyCredentialsView.js';
import { UndeclaredActionsView } from './UndeclaredActionsView.js';
import { screenTitle } from '../copy/screen-names.js';
import { SECURITY_TABS, type SecurityTab } from '../copy/screen-routes.js';

/** The Security tabs this person can open: Sign-in methods and Actions not approved are an admin's, Old sign-in methods needs the activity log. */
export function securityTabsFor(isAdmin: boolean, readsLedger: boolean): ReadonlyArray<{ id: SecurityTab; label: string }> {
  return SECURITY_TABS.filter((t) => (t.id === 'sign-in' || t.id === 'not-approved' ? isAdmin : t.id === 'old-sign-in' ? readsLedger : true));
}

/** The tab Security opens on when none is named: the first one this person can open. */
export function defaultSecurityTab(isAdmin: boolean, readsLedger: boolean): SecurityTab {
  return securityTabsFor(isAdmin, readsLedger)[0]?.id ?? 'sessions';
}

/**
 * Slice 4 (TSK-528, decision 2): Security, with tabs Sign-in methods, Sessions, API keys, Old sign-in methods and Actions not
 * approved (E11). Everyone
 * sees it; each tab keeps who could open the screen it replaces. Sessions is the console's one session list: an admin
 * opening it from a person on People sees that person's sessions.
 */
export const SecurityScreen: React.FC<{
  tab?: SecurityTab;
  isAdmin: boolean;
  readsLedger: boolean;
  onSelectTab: (tab: SecurityTab) => void;
  sessionsOwner?: string;
  onClearOwner?: () => void;
}> = ({ tab, isAdmin, readsLedger, onSelectTab, sessionsOwner, onClearOwner }) => {
  const active = tab ?? defaultSecurityTab(isAdmin, readsLedger);
  const owner = isAdmin ? sessionsOwner : undefined;
  return (
    <div className="space-y-4" data-screen="security" data-active-tab={active}>
      <h1 className="text-lg font-semibold">{screenTitle('security')}</h1>
      <ScreenTabs label={screenTitle('security')} tabs={securityTabsFor(isAdmin, readsLedger)} active={active} onSelect={onSelectTab} />
      {active === 'sign-in' &&
        (isAdmin ? (
          <div className="space-y-8">
            <SignInProvidersView />
            <KeysView part="sign-in" />
          </div>
        ) : (
          <NoAccess role="admin" />
        ))}
      {active === 'sessions' && (
        <div className="space-y-2">
          {owner && (
            <p className="text-xs text-slate-600 dark:text-slate-300" data-testid="sessions-owner">
              Showing where {owner} is signed in.{' '}
              {onClearOwner && <button type="button" className="underline" onClick={onClearOwner}>Show mine</button>}
            </p>
          )}
          <KeysView key={owner ?? 'me'} part="sessions" owner={owner} />
        </div>
      )}
      {active === 'api-keys' && <KeysView part="api-keys" />}
      {active === 'old-sign-in' && (readsLedger ? <LegacyCredentialsView /> : <NoAccess role="viewer" />)}
      {active === 'not-approved' && (isAdmin ? <UndeclaredActionsView /> : <NoAccess role="admin" />)}
    </div>
  );
};
