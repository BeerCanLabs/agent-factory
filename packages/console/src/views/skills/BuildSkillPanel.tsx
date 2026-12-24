import React, { useEffect, useState } from 'react';
import { Hammer } from 'lucide-react';
import type { AgentRecord } from '../../api/types.js';
import { ApiError, factoryApi } from '../../api/client.js';
import { Dialog } from '../../components/Dialog.js';
import { errorText } from './skills-model.js';
import { btnPrimary, btnQuiet, input, label } from './ui.js';
import {
  PERSONAL_TRAINER_AGENT,
  SKILL_BUILDER_AGENT,
  adoptionVisible,
  defaultTarget,
  presentBuild,
  replyText,
  runFinished,
  skillBuilderFollowUp,
  skillBuilderTurn,
  trainerTurn,
  type BuildPresentation,
} from './build-skill-model.js';

export type BuildSkillPanelProps = {
  agents: readonly Pick<AgentRecord, 'id' | 'name'>[];
  targetAgent: string;
  goal: string;
  followUp: string;
  transcript: readonly { role: 'you' | 'skill-builder'; text: string }[];
  presentation: BuildPresentation;
  /** True when the target agent's skill list includes the attached id and version. */
  onAgent: boolean;
  busy: boolean;
  benchmarkNote: string | null;
  onTargetAgent: (id: string) => void;
  onGoal: (goal: string) => void;
  onFollowUp: (text: string) => void;
  onStart: () => void;
  onFollow: () => void;
  onBenchmark: () => void;
};

const phaseClass: Record<BuildPresentation['phases'][number]['state'], string> = {
  waiting: 'text-slate-500',
  active: 'text-indigo-700 dark:text-indigo-300 font-semibold',
  done: 'text-emerald-700 dark:text-emerald-300',
  attention: 'text-amber-800 dark:text-amber-300 font-semibold',
};

/** The drawer body. SkillsView decides when it is open. The control plane still enforces every call. */
export const BuildSkillPanel: React.FC<BuildSkillPanelProps> = ({
  agents,
  targetAgent,
  goal,
  followUp,
  transcript,
  presentation,
  onAgent,
  busy,
  benchmarkNote,
  onTargetAgent,
  onGoal,
  onFollowUp,
  onStart,
  onFollow,
  onBenchmark,
}) => {
  const name = agents.find((a) => a.id === presentation.attached?.targetAgent)?.name ?? presentation.attached?.targetAgent;
  const started = transcript.length > 0;
  return (
    <div className="space-y-4">
      <p className="text-xs text-slate-500 dark:text-slate-400">
        Starts <span className="font-semibold">skill-builder</span> as you. The factory adds your caller. This page does not hold a token.
      </p>
      <label className="block space-y-1">
        <span className={label}>Target agent</span>
        <select
          className={input}
          aria-label="Target agent"
          value={targetAgent}
          disabled={busy || started}
          onChange={(e) => onTargetAgent(e.target.value)}
        >
          {agents.length === 0 && <option value="">No agents yet</option>}
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name} ({a.id})
            </option>
          ))}
        </select>
      </label>
      <label className="block space-y-1">
        <span className={label}>What should the skill do?</span>
        <textarea
          className={`${input} min-h-24`}
          aria-label="Goal"
          value={goal}
          disabled={busy || started}
          onChange={(e) => onGoal(e.target.value)}
          placeholder="Turn a JSON list of rows into CSV"
        />
      </label>
      {!started && (
        <button type="button" className={btnPrimary} disabled={busy || !targetAgent || !goal.trim()} onClick={onStart}>
          <Hammer className="w-3.5 h-3.5" />
          {busy ? 'Starting…' : 'Start skill-builder'}
        </button>
      )}
      <ol aria-label="Skill builder progress" className="space-y-1 text-xs">
        {presentation.phases.map((phase) => (
          <li key={phase.id} className={phaseClass[phase.state]} aria-current={phase.state === 'active' || phase.state === 'attention' ? 'step' : undefined}>
            {phase.label}
            {phase.state === 'active' ? '…' : phase.state === 'done' ? ' — done' : ''}
          </li>
        ))}
      </ol>
      {transcript.length > 0 && (
        <div className="space-y-2 max-h-48 overflow-y-auto text-xs" aria-label="Skill builder conversation">
          {transcript.map((line, i) => (
            <p key={i} className={line.role === 'you' ? 'text-slate-700 dark:text-slate-200' : 'text-slate-600 dark:text-slate-300'}>
              <span className="font-semibold">{line.role === 'you' ? 'You' : 'Skill Builder'}: </span>
              {line.text}
            </p>
          ))}
        </div>
      )}
      {presentation.proposal && (
        <div className="text-xs text-amber-900 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 rounded-lg px-3 py-2">
          {presentation.proposal.host} needs Systems admin approval. Unapproved egress is not bound.{' '}
          <a className="underline font-semibold" href={presentation.proposal.href}>
            Systems admin approval
          </a>
        </div>
      )}
      {presentation.error && (
        <div className="text-xs text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 rounded-lg px-3 py-2">{presentation.error}</div>
      )}
      {presentation.attached && (
        <div className="text-xs text-emerald-900 dark:text-emerald-200 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-300 dark:border-emerald-800 rounded-lg px-3 py-2 space-y-2">
          <p>
            {onAgent
              ? `${presentation.attached.skillId}@${presentation.attached.version} is on ${name}'s skills.`
              : `${presentation.attached.skillId}@${presentation.attached.version} was attached to ${name}.`}
          </p>
          <button type="button" className={btnPrimary} disabled={busy} onClick={onBenchmark}>
            Benchmark with Personal Trainer
          </button>
          {benchmarkNote && <p>{benchmarkNote}</p>}
        </div>
      )}
      {started && !presentation.attached && (
        <div className="flex gap-2">
          <input
            className={input}
            aria-label="Reply to skill builder"
            value={followUp}
            disabled={busy}
            onChange={(e) => onFollowUp(e.target.value)}
            placeholder="Reply, or say attach"
          />
          <button type="button" className={btnQuiet} disabled={busy || !followUp.trim()} onClick={onFollow}>
            Send
          </button>
        </div>
      )}
    </div>
  );
};

/** Loads agents, wakes skill-builder, and polls the run the caller just started. */
export const BuildSkillSession: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const [agents, setAgents] = useState<AgentRecord[] | null>(null);
  const [targetAgent, setTargetAgent] = useState('');
  const [goal, setGoal] = useState('');
  const [followUp, setFollowUp] = useState('');
  const [transcript, setTranscript] = useState<{ role: 'you' | 'skill-builder'; text: string }[]>([]);
  const [replies, setReplies] = useState<string[]>([]);
  const [runId, setRunId] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [onAgent, setOnAgent] = useState(false);
  const [benchmarkNote, setBenchmarkNote] = useState<string | null>(null);

  useEffect(() => {
    let stop = false;
    factoryApi.listAgents().then((list) => {
      if (stop) return;
      setAgents(list);
      setTargetAgent(defaultTarget(list));
    }).catch((err) => {
      if (!stop) setLoadError(errorText(err));
    });
    return () => {
      stop = true;
    };
  }, []);

  useEffect(() => {
    if (!runId || !running) return;
    let stop = false;
    const tick = async () => {
      try {
        const [run, spoken] = await Promise.all([
          factoryApi.getRun(runId),
          factoryApi.replies(SKILL_BUILDER_AGENT, 0).catch(() => ({ replies: [] as { content: string; runId: string }[] })),
        ]);
        if (stop) return;
        const found = [replyText(run.result), ...spoken.replies.filter((r) => r.runId === runId).map((r) => r.content)].map((t) => t.trim()).filter(Boolean);
        if (found.length) {
          setReplies((prev) => {
            const next = [...prev];
            for (const text of found) if (!next.includes(text)) next.push(text);
            return next.length === prev.length ? prev : next;
          });
          setTranscript((prev) => {
            const next = [...prev];
            for (const text of found) {
              if (!next.some((line) => line.role === 'skill-builder' && line.text === text)) next.push({ role: 'skill-builder', text });
            }
            return next.length === prev.length ? prev : next;
          });
        }
        if (runFinished(run.state)) {
          setRunning(false);
          const text = replyText(run.result);
          if (run.state !== 'DONE' && !text && found.length === 0) setRunError(run.error || `skill-builder run ended ${run.state}`);
        }
      } catch (err) {
        if (!stop) setRunError(errorText(err));
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), 2000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [runId, running]);

  const presentation = presentBuild({ running, replies, runError });

  useEffect(() => {
    const attached = presentation.attached;
    if (!attached) return;
    let stop = false;
    factoryApi.getAgentSkills(attached.targetAgent).then((list) => {
      if (!stop) setOnAgent(adoptionVisible(list.adopted ?? [], attached.skillId, attached.version));
    }).catch(() => {
      if (!stop) setOnAgent(false);
    });
    return () => {
      stop = true;
    };
  }, [presentation.attached?.skillId, presentation.attached?.version, presentation.attached?.targetAgent]);

  const startTurn = async (body: { content: string; message: string }) => {
    setBusy(true);
    setRunError(null);
    try {
      const out = await factoryApi.converseTurn(SKILL_BUILDER_AGENT, body);
      if (out.reply) {
        setReplies((prev) => (prev.includes(out.reply!) ? prev : [...prev, out.reply!]));
        setTranscript((prev) => [...prev, { role: 'skill-builder', text: out.reply! }]);
      }
      if (out.runId) {
        setRunId(out.runId);
        setRunning(true);
      } else if (!out.reply) {
        setRunError('skill-builder did not start a run.');
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setRunError('The Skill Builder is not turned on yet. An admin turns it on in the setup guide before this button can wake it.');
      } else {
        setRunError(errorText(err));
      }
    } finally {
      setBusy(false);
    }
  };

  const onStart = () => {
    const body = skillBuilderTurn({ targetAgent, goal });
    setTranscript([{ role: 'you', text: goal.trim() }]);
    setReplies([]);
    setOnAgent(false);
    setBenchmarkNote(null);
    void startTurn(body);
  };

  const onFollow = () => {
    const text = followUp.trim();
    if (!text) return;
    setTranscript((prev) => [...prev, { role: 'you', text }]);
    setFollowUp('');
    void startTurn(skillBuilderFollowUp(text));
  };

  const onBenchmark = () => {
    const attached = presentation.attached;
    if (!attached) return;
    const handoff = trainerTurn(attached);
    if (!handoff.ok) {
      setBenchmarkNote('That attachment cannot be handed to Personal Trainer.');
      return;
    }
    setBusy(true);
    factoryApi.converseTurn(PERSONAL_TRAINER_AGENT, handoff.body).then((out) => {
      setBenchmarkNote(
        out.runId
          ? `Personal Trainer run ${out.runId} is scoped to ${attached.targetAgent} and ${attached.skillId}@${attached.version}.`
          : 'Personal Trainer accepted the handoff.',
      );
    }).catch((err) => {
      if (err instanceof ApiError && err.status === 404) setBenchmarkNote('The personal trainer is not turned on yet.');
      else setBenchmarkNote(errorText(err));
    }).finally(() => setBusy(false));
  };

  return (
    <Dialog title="Build a skill" onClose={onClose} busy={busy} footer={<button type="button" className={btnQuiet} onClick={onClose}>Close</button>}>
      {loadError && <p className="text-xs text-rose-700 dark:text-rose-300 mb-3">{loadError}</p>}
      {agents === null && !loadError ? (
        <p className="text-xs text-slate-500">Loading agents…</p>
      ) : (
        <BuildSkillPanel
          agents={agents ?? []}
          targetAgent={targetAgent}
          goal={goal}
          followUp={followUp}
          transcript={transcript}
          presentation={presentation}
          onAgent={onAgent}
          busy={busy || running}
          benchmarkNote={benchmarkNote}
          onTargetAgent={setTargetAgent}
          onGoal={setGoal}
          onFollowUp={setFollowUp}
          onStart={onStart}
          onFollow={onFollow}
          onBenchmark={onBenchmark}
        />
      )}
    </Dialog>
  );
};
