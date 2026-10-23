import { Link } from 'react-router-dom';
import type { ReactNode } from 'react';
import { Icon, type IconName } from './Icon';

export function PageHeader({ title, description, actions, meta }: { title: string; description?: ReactNode; actions?: ReactNode; meta?: ReactNode }) {
  return (
    <header className="page-header">
      <div>
        <h1>{title}</h1>
        {description && <p className="page-desc">{description}</p>}
        {meta && <div className="page-meta">{meta}</div>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  );
}

export type Tone = 'ok' | 'info' | 'warn' | 'danger' | 'accent' | 'muted';
export const StatusPill = ({ tone = 'muted', children }: { tone?: Tone; children: ReactNode }) => <span className={`pill pill-${tone}`}>{children}</span>;

export type SourceKind = 'real' | 'verified' | 'estimate' | 'assumption' | 'unverified' | 'simulated' | 'demo';
const SOURCE_LABEL: Record<SourceKind, string> = { real: 'Real', verified: 'Verified', estimate: 'Estimate', assumption: 'Assumption', unverified: 'Unverified', simulated: 'Simulated', demo: 'Demo' };
const SOURCE_HELP: Record<SourceKind, string> = {
  real: 'Recorded from a real transaction in this workspace.',
  verified: 'Confirmed by a person from a supplier quotation.',
  estimate: 'An estimate. Not a confirmed figure.',
  assumption: 'An assumption entered without a source. Treat it as a placeholder.',
  unverified: 'Not verified yet. A listing or a website alone is not verification.',
  simulated: 'Generated for demonstration. It is not data from any connected platform.',
  demo: 'A demo or test record, not a real customer or sale.',
};
/** Labels where a number comes from, so real, estimated and simulated figures are never confused. */
export const SourceTag = ({ kind, label }: { kind: SourceKind; label?: string }) => <span className={`tag tag-${kind}`} title={SOURCE_HELP[kind]}>{label ?? SOURCE_LABEL[kind]}</span>;

export function Kpi({ label, value, hint, to, tag, bad }: { label: string; value: ReactNode; hint?: ReactNode; to?: string; tag?: ReactNode; bad?: boolean }) {
  const inner = (
    <>
      <div className="kpi-label">{label}{tag}</div>
      <div className={`kpi-value${bad ? ' bad' : ''}`}>{value}</div>
      {hint && <div className="kpi-hint">{hint}</div>}
    </>
  );
  return to ? <Link className="kpi" to={to}>{inner}</Link> : <div className="kpi">{inner}</div>;
}

export function SectionTitle({ title, to, linkLabel, children }: { title: string; to?: string; linkLabel?: string; children?: ReactNode }) {
  return (
    <div className="section-title">
      <h2>{title}</h2>
      <div className="row">{children}{to && <Link to={to} className="small">{linkLabel ?? 'View all'} <Icon name="arrowRight" className="icon-sm" style={{ verticalAlign: '-2px' }} /></Link>}</div>
    </div>
  );
}

export function IconBadge({ name }: { name: IconName }) { return <span className="avatar"><Icon name={name} className="icon-sm" /></span>; }

// ---- a small, honest bar chart: real values only, demo values stacked and visibly different ------------------------------

export interface Bar { label: string; value: number; demo?: number }
export function BarChart({ data, format = (n: number) => String(n), ariaLabel, height = 160 }: { data: Bar[]; format?: (n: number) => string; ariaLabel: string; height?: number }) {
  const W = 720, H = height, padL = 44, padB = 22, padT = 8, padR = 8;
  const max = Math.max(1, ...data.map((d) => d.value + (d.demo ?? 0)));
  const innerW = W - padL - padR, innerH = H - padB - padT;
  const bw = innerW / Math.max(1, data.length);
  const y = (v: number) => padT + innerH - (v / max) * innerH;
  const every = Math.max(1, Math.ceil(data.length / 8));
  return (
    <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={ariaLabel} preserveAspectRatio="none">
      {[0, 0.5, 1].map((f) => (
        <g key={f}>
          <line className="grid" x1={padL} x2={W - padR} y1={y(max * f)} y2={y(max * f)} />
          <text x={padL - 6} y={y(max * f) + 3} textAnchor="end">{format(Math.round(max * f))}</text>
        </g>
      ))}
      <line className="axis" x1={padL} x2={W - padR} y1={H - padB} y2={H - padB} />
      {data.map((d, i) => {
        const x = padL + i * bw + bw * 0.14, w = bw * 0.72;
        const real = (d.value / max) * innerH, demo = ((d.demo ?? 0) / max) * innerH;
        return (
          <g key={d.label}>
            <title>{`${d.label}: ${format(d.value)}${d.demo ? ` real, ${format(d.demo)} demo` : ''}`}</title>
            {demo > 0 && <rect className="chart-bar demo" x={x} y={y(d.value + (d.demo ?? 0))} width={w} height={demo} rx="1.5" />}
            {real > 0 && <rect className="chart-bar" x={x} y={y(d.value)} width={w} height={real} rx="1.5" style={{ animationDelay: `${Math.min(i, 30) * 12}ms` }} />}
            {i % every === 0 && <text x={x + w / 2} y={H - 6} textAnchor="middle">{d.label.slice(5)}</text>}
          </g>
        );
      })}
    </svg>
  );
}
