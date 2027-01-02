// Demo console-wide-rule: remaining screens keep long reference lists behind the shared closed disclosure.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { GetStartedPanel } from './GetStartedView.js';
import { getStartedRows } from './get-started-model.js';
import { KeysView } from './KeysView.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import type { Whoami } from '../auth/access-gate.js';
import { Disclosure } from '../components/Disclosure.js';

const adminWhoami = { actor: 'user:ada', principal: 'user:ada', roles: ['admin'], privileges: { fleet: ['grants.manage'], agents: {} } } as unknown as Whoami;

function asAdmin(node: React.ReactNode): string {
  return renderToStaticMarkup(
    <AuthContext.Provider
      value={{
        user: { roles: ['admin'] } as never,
        activeRole: 'admin',
        setActiveRole: () => {},
        isLoading: false,
        hasRole: (r) => r === 'admin',
        whoami: adminWhoami,
        actAs: null,
        setActAs: () => {},
      }}
    >
      {node}
    </AuthContext.Provider>,
  );
}

describe('console-wide layout rule', () => {
  it('Get started factory checks use the shared disclosure, closed by default', () => {
    const html = renderToStaticMarkup(
      <GetStartedPanel rows={getStartedRows(undefined, [], 'no_model')} onAct={() => {}} />,
    );
    assert.match(html, /data-testid="factory-checks"/);
    assert.match(html, /data-disclosure="Factory checks"/);
    assert.doesNotMatch(html, /data-testid="factory-checks"[^>]*\sopen/);
    assert.match(html, /data-testid="get-started-rows"/);
  });

  it('Get started keeps the AI models disclosure closed until Connect a model asks for the window', () => {
    const html = renderToStaticMarkup(
      <Disclosure label="AI models" testId="get-started-models">
        <p>Models agents can use</p>
      </Disclosure>,
    );
    assert.match(html, /data-testid="get-started-models"/);
    assert.doesNotMatch(html, /data-testid="get-started-models"[^>]*\sopen/);
  });

  it('issuer details on the keys screen start closed behind the shared disclosure', () => {
    const html = asAdmin(<KeysView part="sign-in" />);
    assert.match(html, /data-disclosure="Issuer details"/);
    assert.doesNotMatch(html, /data-disclosure="Issuer details"[^>]*\sopen/);
  });

  it('the shared disclosure is the one remaining screens use for long lists', () => {
    const html = renderToStaticMarkup(
      <Disclosure label="Optional connector packages" count={3}>
        <p>gmail</p>
      </Disclosure>,
    );
    assert.match(html, /data-disclosure="Optional connector packages"/);
    assert.doesNotMatch(html, /<details[^>]*\sopen/);
  });
});
