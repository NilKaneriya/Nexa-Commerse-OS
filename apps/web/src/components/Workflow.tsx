import { Link } from 'react-router-dom';
import { fmtDateTime } from '../api';
import type { NextAction, StageKey, StageState, WorkflowStage } from '../types';
import { Icon, type IconName } from './Icon';
import { EmptyState } from './Feedback';
import { StatusPill, type Tone } from './Primitives';

export const STATE_LABEL: Record<StageState, string> = {
  not_started: 'Not started', in_progress: 'In progress', needs_attention: 'Needs attention', awaiting_approval: 'Awaiting approval', blocked: 'Blocked', completed: 'Completed',
};
export const STATE_TONE: Record<StageState, Tone> = { not_started: 'muted', in_progress: 'info', needs_attention: 'warn', awaiting_approval: 'accent', blocked: 'danger', completed: 'ok' };
const STAGE_ICON: Record<StageKey, IconName> = { discovery: 'discover', suppliers: 'supplier', economics: 'chart', content: 'edit', campaign: 'marketing', sales: 'sales' };

/** The first stage that is not completed: the one the user should work on next. */
export const currentStage = (stages: WorkflowStage[]): WorkflowStage | undefined => stages.find((s) => s.state !== 'completed');

function dotIcon(s: WorkflowStage): IconName {
  if (s.state === 'completed') return 'check';
  if (s.state === 'blocked') return 'lock';
  if (s.state === 'needs_attention') return 'alert';
  return STAGE_ICON[s.key];
}

/**
 * The product-to-order journey. Every state comes from the server (computed from real records and integration health),
 * never from which pages were opened. `compact` shows only the stepper, for product pages.
 */
export function WorkflowProgress({ stages, compact = false, title = 'Product-to-order workflow', note }: { stages: WorkflowStage[]; compact?: boolean; title?: string; note?: string }) {
  const current = currentStage(stages);
  const done = stages.filter((s) => s.state === 'completed').length;
  return (
    <section className={`card workflow${compact ? ' workflow-compact' : ''}`} aria-label={title}>
      <div className="section-title">
        <h2>{title}</h2>
        <span className="muted small">{done} of {stages.length} stages complete</span>
      </div>
      <ol className="stepper">
        {stages.map((s, i) => (
          <li key={s.key} className={`step s-${s.state}${current?.key === s.key ? ' current' : ''}${i > 0 && stages[i - 1]!.state === 'completed' ? ' prev-done' : ''}`}>
            <Link className="step-link" to={s.href} aria-label={`${s.title}: ${STATE_LABEL[s.state]}`} aria-current={current?.key === s.key ? 'step' : undefined}>
              <span className="step-dot"><Icon name={dotIcon(s)} className="icon-sm" /></span>
              <span className="step-title">{s.title}</span>
              <span className="step-state">{STATE_LABEL[s.state]}</span>
            </Link>
          </li>
        ))}
      </ol>
      {!compact && (<>
        <ul className="stage-list">
          {(current ? [current] : []).map((s) => (
            <li key={s.key} className="stage focus">
              <div>
                <div className="stage-name">Next: {s.title} <StatusPill tone={STATE_TONE[s.state]}>{STATE_LABEL[s.state]}</StatusPill></div>
                <div className="muted small">{s.summary}</div>
                {s.missing.length > 0 && <ul>{s.missing.map((m) => <li key={m}>{m}</li>)}</ul>}
                {s.evidence.length > 0 && <div className="ev">{s.evidence.map((e) => (e.at ? `${e.label} (${fmtDateTime(e.at)})` : e.label)).join(' · ')}</div>}
              </div>
              <Link className="button primary-link stage-cta" to={s.href}>Continue</Link>
            </li>
          ))}
        </ul>
        <details className="more"><summary>Details for all {stages.length} stages</summary>
        <ul className="stage-list" style={{ marginTop: '.5rem' }}>
          {stages.map((s) => (
            <li key={s.key} className={`stage${current?.key === s.key ? ' focus' : ''}`}>
              <div>
                <div className="stage-name">{s.title} <StatusPill tone={STATE_TONE[s.state]}>{STATE_LABEL[s.state]}</StatusPill></div>
                <div className="muted small">{s.summary}</div>
                {s.missing.length > 0 && <ul>{s.missing.map((m) => <li key={m}>{m}</li>)}</ul>}
                {s.evidence.length > 0 && <div className="ev">{s.evidence.map((e) => (e.at ? `${e.label} (${fmtDateTime(e.at)})` : e.label)).join(' · ')}</div>}
              </div>
              <Link className={`button stage-cta${current?.key === s.key ? ' primary-link' : ''}`} to={s.href}>{s.state === 'completed' ? 'Review' : current?.key === s.key ? 'Continue' : 'Open'}</Link>
            </li>
          ))}
        </ul></details>
      </>)}
      {note && <p className="muted small" style={{ marginBottom: 0 }}>{note}</p>}
    </section>
  );
}

const SEV_ICON: Record<NextAction['severity'], IconName> = { critical: 'alert', warning: 'alert', info: 'arrowRight' };

export function NextActionList({ actions }: { actions: NextAction[] }) {
  if (actions.length === 0) return <EmptyState icon="check" title="Nothing needs your attention">New work appears here when something needs a decision.</EmptyState>;
  return (
    <ul className="action-list">
      {actions.map((a) => (
        <li key={a.id}>
          <Link className="action-item" to={a.href}>
            <span className={`action-icon ${a.severity}`}><Icon name={SEV_ICON[a.severity]} className="icon-sm" /></span>
            <span><div className="action-title">{a.title}</div><div className="action-detail">{a.detail}</div></span>
            <Icon name="arrowRight" className="icon-sm" />
          </Link>
        </li>
      ))}
    </ul>
  );
}
