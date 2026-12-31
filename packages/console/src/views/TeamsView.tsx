import React, { useEffect, useState } from 'react';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { ErrorBanner } from '../components/ErrorBanner.js';
import { failed } from '../components/friendly-error.js';
import { factoryApi } from '../api/client.js';
import type { AddonSetup, AgentRecord, Team, TeamCapacity } from '../api/types.js';
import { capacityLine, listOf, teamIdFrom, teamWork } from './teams-model.js';

const box = 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 text-xs';
const input = 'border border-slate-300 dark:border-slate-700 rounded px-2 py-1 bg-transparent';
const btn = 'px-2 py-1 rounded border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800';

type Draft = { id?: string; name: string; members: string; channels: string };
const empty: Draft = { name: '', members: '', channels: '' };

export type TeamsPanelProps = {
  teams: Team[];
  capacity?: TeamCapacity;
  agents: AgentRecord[];
  addons?: AddonSetup[];
  onSave: (draft: { id?: string; name: string; members: string[]; channels: string[] }) => void;
  onDelete: (team: Team) => void;
  /** Whether this agent works for this team. */
  onServe: (agentId: string, teamId: string, serves: boolean) => void;
};

/** RT9: the teams, who may start work for each, and which agents work for them now. */
export const TeamsPanel: React.FC<TeamsPanelProps> = ({ teams, capacity, agents, addons = [], onSave, onDelete, onServe }) => {
  const [draft, setDraft] = useState<Draft>(empty);
  const [deleting, setDeleting] = useState<Team | null>(null);
  const work = teamWork(teams, agents);
  return (
    <div className="space-y-4">
      {deleting && (
        <ConfirmDialog
          title={`Delete ${deleting.name}?`}
          confirmLabel="Delete team"
          onConfirm={() => { onDelete(deleting); setDeleting(null); }}
          onCancel={() => setDeleting(null)}
        >
          Nobody can start work for {deleting.name} any more. What agents remember for it is kept, and its short name cannot be used again.
        </ConfirmDialog>
      )}
      {(capacity?.warnings ?? []).map((w) => (
        <p key={`${w.kind}${w.provider ?? ''}`} role="status" className="border border-amber-300 dark:border-amber-800 rounded p-2 text-xs text-amber-800 dark:text-amber-300">{w.message}</p>
      ))}
      <section className={box} aria-label="Work now">
        <h2 className="font-semibold mb-2">Work now</h2>
        {capacity && <p className="mb-2">{capacityLine(capacity)}</p>}
        {work.length ? (
          <table className="w-full"><thead><tr className="text-left"><th>Agent</th><th>Team</th><th>Running</th><th>Waiting</th></tr></thead><tbody>
            {work.map((w) => <tr key={`${w.agentId}/${w.teamId}`} className="border-t border-slate-100 dark:border-slate-800"><td className="py-1">{w.agent}</td><td>{w.team}</td><td>{w.running}</td><td>{w.waiting}</td></tr>)}
          </tbody></table>
        ) : <p className="text-slate-500">No agent works for a team yet.</p>}
      </section>
      {addons.length > 0 && (
        <section className={box} aria-label="Add-ons that add teams">
          <h2 className="font-semibold mb-2">Add-ons that add teams</h2>
          {addons.map(({ addon, approval, newTeams, teamsUsed }) => (
            <div key={addon} className="border-t border-slate-100 dark:border-slate-800 py-2 space-y-1">
              <div><span className="font-medium">{addon}</span>{`: ${teamsUsed} ${teamsUsed === 1 ? 'team' : 'teams'}, ${newTeams.addedLast24Hours} new in the last 24 hours.`}</div>
              <div>
                {approval
                  ? `Approved by ${approval.approvedBy} on ${new Date(approval.approvedAt).toLocaleDateString()} for ${approval.agents.map(({ agent }) => agents.find((a) => a.id === agent)?.name ?? agent).join(', ')}.`
                  : 'Its approval was withdrawn. The teams it added stay.'}
              </div>
              {newTeams.pausedSince && (
                <p role="status" className="border border-amber-300 dark:border-amber-800 rounded p-2 text-amber-800 dark:text-amber-300">
                  {`Paused since ${new Date(newTeams.pausedSince).toLocaleString()}: it wanted to add more new teams in 24 hours than an admin expected. It adds no new team until an admin switches it back on, in the add-on or with `}
                  <span className="font-mono">{`factory addon resume-setup ${addon}`}</span>. The teams it has are not affected.
                </p>
              )}
            </div>
          ))}
        </section>
      )}
      <section className={box} aria-label="Teams">
        <h2 className="font-semibold mb-2">Teams</h2>
        <p className="mb-2">An agent keeps a separate memory for each team it works for. Only people in a team can start work for it.</p>
        {teams.map((t) => (
          <div key={t.id} className="border-t border-slate-100 dark:border-slate-800 py-2 space-y-1">
            <div><span className="font-medium">{t.name}</span> <span className="font-mono text-slate-500">{t.id}</span>{' '}
              <button className={btn} onClick={() => setDraft({ id: t.id, name: t.name, members: t.members.join('\n'), channels: t.channels.join('\n') })}>Edit</button>{' '}
              <button className={`${btn} text-red-700 dark:text-red-400`} disabled={t.agents.length > 0} title={t.agents.length ? 'Take the team off its agents first' : undefined} onClick={() => setDeleting(t)}>Delete</button>
            </div>
            <div>Members: {t.members.join(', ') || 'none'}</div>
            {t.channels.length > 0 && <div>Chat channels: {t.channels.join(', ')}</div>}
            <div>Agents:{' '}
              {t.agents.map((id) => <span key={id} className="inline-flex items-center mr-2">{agents.find((a) => a.id === id)?.name ?? id}<button className="ml-1 text-slate-400 hover:text-red-600" aria-label={`Take ${t.name} off ${id}`} onClick={() => onServe(id, t.id, false)}>×</button></span>)}
              <select className={input} aria-label={`Add an agent to ${t.name}`} value="" onChange={(e) => e.target.value && onServe(e.target.value, t.id, true)}>
                <option value="">Add an agent…</option>
                {agents.filter((a) => !a.isBuiltin && !t.agents.includes(a.id)).map((a) => <option key={a.id} value={a.id}>{a.name || a.id}</option>)}
              </select>
            </div>
          </div>
        ))}
        <form
          className="border-t border-slate-100 dark:border-slate-800 pt-3 mt-2 grid gap-2"
          aria-label={draft.id ? 'Edit team' : 'Add team'}
          onSubmit={(e) => {
            e.preventDefault();
            onSave({ ...(draft.id ? { id: draft.id } : {}), name: draft.name.trim(), members: listOf(draft.members), channels: listOf(draft.channels) });
            setDraft(empty);
          }}
        >
          <input className={input} placeholder="Team name" aria-label="Team name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          {!draft.id && draft.name.trim() && <p>Short name: <span className="font-mono">{teamIdFrom(draft.name) || 'use letters or digits'}</span>. It cannot be changed later.</p>}
          <label>Members, one on each line: a person (<span className="font-mono">user:…</span>), a group (<span className="font-mono">group:…</span>), a service or another agent
            <textarea className={`${input} w-full`} rows={3} aria-label="Members" value={draft.members} onChange={(e) => setDraft({ ...draft, members: e.target.value })} /></label>
          <label>Chat channels that belong to this team, one on each line (<span className="font-mono">discord:123…</span>)
            <textarea className={`${input} w-full`} rows={2} aria-label="Chat channels" value={draft.channels} onChange={(e) => setDraft({ ...draft, channels: e.target.value })} /></label>
          <div><button type="submit" className={btn} disabled={!draft.name.trim() || (!draft.id && !teamIdFrom(draft.name))}>{draft.id ? 'Save team' : 'Add team'}</button>
            {draft.id && <button type="button" className={`${btn} ml-2`} onClick={() => setDraft(empty)}>Cancel</button>}</div>
        </form>
      </section>
    </div>
  );
};

export const TeamsView: React.FC = () => {
  const [data, setData] = useState<{ teams: Team[]; capacity?: TeamCapacity }>({ teams: [] });
  const [agents, setAgents] = useState<AgentRecord[]>([]);
  const [addons, setAddons] = useState<AddonSetup[]>([]);
  const [error, setError] = useState<unknown>(null);

  const load = async () => {
    try {
      const [t, a] = await Promise.all([factoryApi.listTeams(), factoryApi.listAgents()]);
      setData(t);
      setAgents(a);
    } catch (err) {
      setError(failed('load the teams', err));
    }
    try {
      setAddons(await factoryApi.listAddonSetups());
    } catch (err) {
      setError(failed('load the add-ons that add teams', err));
    }
  };
  useEffect(() => { void load(); }, []);

  const act = async (what: string, run: () => Promise<unknown>) => {
    setError(null);
    try {
      await run();
      await load();
    } catch (err) {
      setError(failed(what, err));
    }
  };

  return (
    <div className="space-y-4">
      {error != null && <ErrorBanner error={error} />}
      <TeamsPanel
        {...data}
        agents={agents}
        addons={addons}
        onSave={({ id, ...fields }) => void act('save the team', () => (id ? factoryApi.updateTeam(id, fields) : factoryApi.createTeam({ id: teamIdFrom(fields.name), ...fields })))}
        onDelete={(t) => void act('delete the team', () => factoryApi.deleteTeam(t.id))}
        onServe={(agentId, teamId, serves) => void act('change who works for the team', () => factoryApi.changePolicy(agentId, (policy) => {
          const others = (policy.teams ?? []).filter((x) => x !== teamId);
          return { ...policy, teams: serves ? [...others, teamId] : others };
        }))}
      />
    </div>
  );
};
