import React, { useState } from 'react';
import { Cpu, GitBranch, ShieldCheck, CheckCircle2, ArrowRight, Play, AlertTriangle } from 'lucide-react';
import type { AgentRecord } from '../api/types.js';
import { STUDIO_EXAMPLE_MANIFEST, parseStudioManifest, studioFailure, studioRegistrationBody, type StudioFailure } from './studio-model.js';
import { usePermissions } from '../auth/usePermissions.js';
import { factoryApi } from '../api/client.js';
import { screenTitle } from '../copy/screen-names.js';
import { plainState } from '../copy/plain-state.js';

interface StudioViewProps {
  onRefresh: () => void;
}

export const StudioView: React.FC<StudioViewProps> = ({ onRefresh }) => {
  const permissions = usePermissions();
  const [gitUrl, setGitUrl] = useState('');
  const [cartridgeYaml, setCartridgeYaml] = useState(STUDIO_EXAMPLE_MANIFEST);
  const [isRegistering, setIsRegistering] = useState(false);
  // GAP-425: success is shown only from the API's answer; a failure clears it and shows the server's reasons.
  const [registered, setRegistered] = useState<(AgentRecord & { warnings?: string[] }) | null>(null);
  const [failure, setFailure] = useState<StudioFailure | null>(null);
  const [deployNote, setDeployNote] = useState('');

  const handleRegisterAndDeploy = async () => {
    setRegistered(null);
    setFailure(null);
    setDeployNote('');
    const parsed = parseStudioManifest(cartridgeYaml);
    if (!parsed.ok) {
      setFailure({ headline: 'Nothing was sent to the factory.', reasons: [parsed.reason] });
      return;
    }
    setIsRegistering(true);
    try {
      const record = await factoryApi.registerCartridge(studioRegistrationBody(parsed.cartridge, gitUrl));
      setRegistered(record);
      onRefresh();
    } catch (err) {
      setFailure(studioFailure(err));
    } finally {
      setIsRegistering(false);
    }
  };

  const handleDeployNow = async () => {
    if (!registered) return;
    setDeployNote('');
    try {
      await factoryApi.deployAgent(registered.id);
      setDeployNote(`Deploy started for ${registered.name}.`);
      onRefresh();
    } catch (err) {
      setFailure(studioFailure(err));
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div>
        <h2 className="text-xl font-bold text-slate-900 dark:text-white flex items-center space-x-2">
          <Cpu className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
          <span>{screenTitle('studio')}</span>
        </h2>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
          For agents that run from their own code repository. To add a new agent, use Add an agent on the Agents page.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Registration Form */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4 shadow-sm transition-colors">
          <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center space-x-2">
            <GitBranch className="w-4 h-4 text-blue-500" />
            <span>Add an agent from its code repository</span>
          </h3>

          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-slate-700 dark:text-slate-300">Code repository address</label>
            <input
              type="text"
              placeholder="https://github.com/your-org/your-agent.git (optional)"
              value={gitUrl}
              onChange={(e) => setGitUrl(e.target.value)}
              className="w-full bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-900 dark:text-white font-mono focus:outline-none focus:border-emerald-500"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-slate-700 dark:text-slate-300">Agent settings file (cartridge.yaml)</label>
            <textarea
              rows={12}
              value={cartridgeYaml}
              onChange={(e) => setCartridgeYaml(e.target.value)}
              className="w-full bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-800 rounded-lg p-3 text-xs text-emerald-700 dark:text-emerald-300 font-mono focus:outline-none focus:border-emerald-500"
            />
          </div>

          <button
            onClick={handleRegisterAndDeploy}
            disabled={isRegistering || !permissions.canDeploy}
            className="w-full py-2.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-semibold rounded-lg flex items-center justify-center space-x-2 shadow-lg transition"
          >
            <span>{isRegistering ? 'Checking...' : 'Check and add the agent'}</span>
            <ArrowRight className="w-4 h-4" />
          </button>
        </div>

        {/* Pre-Flight Checklist & Architecture */}
        <div className="space-y-6">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-4 shadow-sm transition-colors">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center space-x-2">
              <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
              <span>Checks before deploy</span>
            </h3>

            <div className="space-y-3 text-xs">
              <div className="flex items-start space-x-2.5 p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold text-slate-900 dark:text-white">The agent never sees its keys</div>
                  <p className="text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">
                    Declare the names of the keys the agent needs. The factory keeps the values and adds them to its calls; the agent never sees them.
                  </p>
                </div>
              </div>

              <div className="flex items-start space-x-2.5 p-3 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                <div>
                  <div className="font-semibold text-slate-900 dark:text-white">Outside access is asked for, not given</div>
                  <p className="text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">
                    The services and websites listed in <code className="text-emerald-600 dark:text-emerald-400">cartridge.yaml</code> are requests: an admin allows them in the agent's rules, and never more than the file lists.
                  </p>
                </div>
              </div>

            </div>
          </div>

          {failure && (
            <div role="alert" data-studio-failure className="bg-rose-50 dark:bg-rose-950/60 border border-rose-300 dark:border-rose-800 p-4 rounded-xl text-xs space-y-2">
              <div className="font-bold text-rose-800 dark:text-rose-300 flex items-center space-x-1.5">
                <AlertTriangle className="w-4 h-4" />
                <span>{failure.headline}</span>
              </div>
              {failure.reasons.length > 0 && (
                <ul className="list-disc pl-5 text-rose-700 dark:text-rose-300 space-y-1">
                  {failure.reasons.map((r, i) => <li key={i}>{r}</li>)}
                </ul>
              )}
            </div>
          )}

          {registered && (
            <div data-studio-success className="bg-emerald-100 dark:bg-emerald-950/80 border border-emerald-300 dark:border-emerald-800 p-4 rounded-xl text-xs space-y-2">
              <div className="font-bold text-emerald-800 dark:text-emerald-300 flex items-center space-x-1.5">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                <span>Added {registered.name}.</span>
              </div>
              <p className="text-emerald-700 dark:text-emerald-400/80">
                The factory saved <span className="font-mono">{registered.id}</span>. It is {plainState(registered.state).toLowerCase()}.
              </p>
              {registered.warnings && registered.warnings.length > 0 && (
                <ul className="list-disc pl-5 text-amber-700 dark:text-amber-400 space-y-1">
                  {registered.warnings.map((w, i) => <li key={i}>{w}</li>)}
                </ul>
              )}
              {registered.state === 'PENDING_DEPLOY' && (
                <button
                  type="button"
                  onClick={() => void handleDeployNow()}
                  disabled={!permissions.canDeploy}
                  className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white rounded-lg font-semibold flex items-center space-x-1.5"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>Deploy it now</span>
                </button>
              )}
              {deployNote && <p className="text-emerald-700 dark:text-emerald-400/80">{deployNote}</p>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
