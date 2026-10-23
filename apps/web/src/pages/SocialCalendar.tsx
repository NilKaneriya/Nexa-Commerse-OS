import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../components/Icon';
import { PageHeader, StatusPill } from '../components/Primitives';

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** A real month calendar. It lists posts when a social integration exists; today it has none, and it says so. */
export function SocialCalendar() {
  const [cursor, setCursor] = useState(() => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); });
  const cells = useMemo(() => {
    const first = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
    const lead = (first.getDay() + 6) % 7; // week starts on Monday
    const days = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0).getDate();
    const total = Math.ceil((lead + days) / 7) * 7;
    return Array.from({ length: total }, (_, i) => { const d = new Date(cursor.getFullYear(), cursor.getMonth(), i - lead + 1); return { d, out: d.getMonth() !== cursor.getMonth() }; });
  }, [cursor]);
  const todayKey = new Date().toDateString();
  const shift = (n: number) => setCursor((c) => new Date(c.getFullYear(), c.getMonth() + n, 1));

  return (
    <>
      <PageHeader title="Social Calendar" description="Planned and published posts by platform." meta={<StatusPill tone="muted">No social account connected</StatusPill>} />
      <div className="notice info">
        <strong>No posts yet.</strong> Scheduling and publishing need a connected social account (for example a Meta page and Instagram account). Until one is connected, nothing can be scheduled or published from here, and no post is ever shown as published unless the platform confirms it. See <Link to="/integrations">Integrations</Link>.
      </div>
      <section className="card" aria-label="Calendar">
        <div className="section-title">
          <h2>{cursor.toLocaleString('en-GB', { month: 'long', year: 'numeric' })}</h2>
          <div className="row">
            <button className="tb-btn" aria-label="Previous month" onClick={() => shift(-1)}><Icon name="chevronRight" style={{ transform: 'rotate(180deg)' }} /></button>
            <button onClick={() => { const d = new Date(); setCursor(new Date(d.getFullYear(), d.getMonth(), 1)); }}>Today</button>
            <button className="tb-btn" aria-label="Next month" onClick={() => shift(1)}><Icon name="chevronRight" /></button>
          </div>
        </div>
        <div className="calendar" role="grid" aria-label="Month">
          {DAYS.map((d) => <div key={d} className="cal-head" role="columnheader">{d}</div>)}
          {cells.map(({ d, out }) => <div key={d.toISOString()} role="gridcell" className={`cal-cell${out ? ' out' : ''}${d.toDateString() === todayKey ? ' today' : ''}`}>{d.getDate()}</div>)}
        </div>
      </section>
    </>
  );
}
