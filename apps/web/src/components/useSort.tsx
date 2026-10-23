import { useMemo, useState, type ReactNode } from 'react';
import { Icon } from './Icon';

type Dir = 'asc' | 'desc';
type Accessor<T> = (row: T) => number | string | null | undefined;

/** Client-side sorting for a table. Rows with no value always go last, so missing data never looks like a best or worst result. */
export function useSort<T>(rows: T[], accessors: Record<string, Accessor<T>>, initial: { key: string; dir: Dir }) {
  const [sort, setSort] = useState(initial);
  const sorted = useMemo(() => {
    const get = accessors[sort.key];
    if (!get) return rows;
    const factor = sort.dir === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => {
      const x = get(a), y = get(b);
      const xn = x === null || x === undefined, yn = y === null || y === undefined;
      if (xn && yn) return 0;
      if (xn) return 1;
      if (yn) return -1;
      return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y))) * factor;
    });
  }, [rows, sort, accessors]);
  const toggle = (key: string) => setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'desc' }));
  return { sorted, sort, toggle };
}

export function SortTh({ label, k, sort, toggle, children }: { label: string; k: string; sort: { key: string; dir: Dir }; toggle: (k: string) => void; children?: ReactNode }) {
  const active = sort.key === k;
  return (
    <th aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button className="sort" onClick={() => toggle(k)} aria-label={`Sort by ${label}`}>
        {label}{children}
        {active && <Icon name="chevronDown" className="icon-sm" style={{ transform: sort.dir === 'asc' ? 'rotate(180deg)' : undefined }} />}
      </button>
    </th>
  );
}
