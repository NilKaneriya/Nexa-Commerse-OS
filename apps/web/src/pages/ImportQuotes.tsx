import { QUOTE_CSV_TEMPLATE } from '@nexa/shared';
import { useRef, useState, type ChangeEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError } from '../api';
import { useAuth, useWs } from '../auth';
import type { ImportResult } from '../types';
import { Notice } from '../ui';

const MAX_BYTES = 1_000_000;
const isImportResult = (b: unknown): b is ImportResult =>
  typeof b === 'object' && b !== null && Array.isArray((b as ImportResult).errors) && typeof (b as ImportResult).totalRows === 'number';

export function ImportQuotes() {
  const ws = useWs();
  const { can } = useAuth();
  const fileRef = useRef<HTMLInputElement>(null);
  const [csv, setCsv] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'validate' | 'import' | null>(null);

  if (!can('write')) return <Notice kind="error">Your role cannot import quotes.</Notice>;

  function downloadTemplate() {
    const url = URL.createObjectURL(new Blob([QUOTE_CSV_TEMPLATE], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'supplier-quotes-template.csv';
    a.click();
    URL.revokeObjectURL(url);
  }

  async function onFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setResult(null);
    setError(null);
    if (file.size > MAX_BYTES) {
      setError(`That file is ${(file.size / 1_000_000).toFixed(1)} MB. The limit is 1 MB (about 500 rows).`);
      return;
    }
    setCsv(await file.text());
    setFileName(file.name);
  }

  async function run(dryRun: boolean) {
    setBusy(dryRun ? 'validate' : 'import');
    setError(null);
    setResult(null);
    try {
      setResult(await api<ImportResult>(`${ws}/quotes/import`, { method: 'POST', body: { csv, dryRun } }));
    } catch (e) {
      // 422 carries the per-row report in the body; other errors are plain messages.
      if (e instanceof ApiError && e.status === 422 && isImportResult(e.body)) setResult(e.body);
      else setError(e instanceof Error ? e.message : 'Import failed');
    } finally {
      setBusy(null);
    }
  }

  function reset() {
    setCsv('');
    setFileName(null);
    setResult(null);
    setError(null);
    if (fileRef.current) fileRef.current.value = '';
  }

  const ok = result && result.errors.length === 0;

  return (
    <>
      <p><Link to="/products">← Products</Link></p>
      <div className="page-header"><div><h1>Import supplier quotes (CSV)</h1><p className="page-desc">Add many supplier quotations at once from a CSV file.</p></div></div>
      <section className="card">
        <p>Each row becomes one supplier quote on an existing product and supplier. The match uses the product <strong>SKU</strong> and the supplier <strong>name</strong>.</p>
        <ul className="small muted">
          <li>Required columns: <code>sku</code>, <code>supplier_name</code>, <code>unit_price</code>. Others are optional. Defaults: currency AED, FX 1, MOQ 1, duty 5%, quality estimate, date today.</li>
          <li>Duty is a percent (<code>5</code> means 5%). <code>quality</code> is verified, estimate or assumption. <code>quoted_at</code> is YYYY-MM-DD.</li>
          <li>All or nothing: if any row is invalid, nothing is imported and every problem is listed by row number. Row 1 is the header.</li>
          <li>Maximum 500 rows or 1 MB. Archived products and suppliers are rejected. Exact duplicates are rejected.</li>
        </ul>
        <div className="row wrap">
          <button onClick={downloadTemplate}>Download CSV template</button>
          <label className="button file-button">Choose CSV file
            <input ref={fileRef} type="file" accept=".csv,text/csv" onChange={onFile} />
          </label>
          {fileName && <span className="muted small">{fileName}</span>}
        </div>
        <label>Or paste CSV text
          <textarea rows={8} value={csv} spellCheck={false} placeholder="sku,supplier_name,unit_price,..."
            onChange={(e) => { setCsv(e.target.value); setResult(null); setFileName(null); }} />
        </label>
        <div className="row wrap">
          <button disabled={!csv.trim() || busy !== null} onClick={() => run(true)}>{busy === 'validate' ? 'Checking…' : 'Validate only'}</button>
          <button className="primary" disabled={!csv.trim() || busy !== null} onClick={() => run(false)}>{busy === 'import' ? 'Importing…' : 'Import quotes'}</button>
          <button disabled={busy !== null || (!csv && !result)} onClick={reset}>Clear</button>
        </div>
      </section>

      {error && <Notice kind="error">{error}</Notice>}
      {ok && result.dryRun && <Notice kind="success">Valid: all {result.validRows} row(s) can be imported. Nothing was saved yet. Click “Import quotes” to save them.</Notice>}
      {ok && !result.dryRun && <Notice kind="success">Imported {result.imported} quote(s). <Link to="/products">View products</Link></Notice>}
      {result && result.errors.length > 0 && (
        <section className="card">
          <Notice kind="error">
            Nothing was imported. {result.errors.length} problem(s) found in {result.totalRows} data row(s); {result.validRows} row(s) were fine. Fix the file and try again.
          </Notice>
          <div className="table-wrap">
            <table>
              <thead><tr><th>CSV row</th><th>Column</th><th>Problem</th></tr></thead>
              <tbody>{result.errors.map((e, i) => <tr key={i}><td>{e.row}</td><td>{e.field ?? ''}</td><td>{e.message}</td></tr>)}</tbody>
            </table>
          </div>
        </section>
      )}
    </>
  );
}
