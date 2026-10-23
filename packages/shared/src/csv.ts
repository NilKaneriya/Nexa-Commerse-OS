/** Minimal RFC 4180 CSV parser (quoted fields, escaped quotes, CRLF/LF, embedded newlines). No dependencies. */
export class CsvParseError extends Error {}

export function parseCsv(text: string): string[][] {
  const src = text.replace(/^﻿/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let sawAny = false;

  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += c;
      continue;
    }
    if (c === '"' && field === '') { inQuotes = true; sawAny = true; }
    else if (c === ',') { row.push(field); field = ''; sawAny = true; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      if (sawAny || field !== '') { row.push(field); rows.push(row); }
      row = []; field = ''; sawAny = false;
    } else { field += c; sawAny = true; }
  }
  if (inQuotes) throw new CsvParseError('Unterminated quoted field');
  if (sawAny || field !== '') { row.push(field); rows.push(row); }
  return rows;
}

export const QUOTE_CSV_COLUMNS = [
  'sku', 'supplier_name', 'unit_price', 'currency', 'fx_to_aed', 'moq', 'lead_time_days',
  'intl_shipping_per_unit_aed', 'duty_rate_percent', 'clearance_handling_per_unit_aed', 'quality', 'quoted_at', 'notes',
] as const;
export const QUOTE_CSV_REQUIRED = ['sku', 'supplier_name', 'unit_price'] as const;

export const QUOTE_CSV_TEMPLATE =
  QUOTE_CSV_COLUMNS.join(',') + '\n' +
  'NX-LED-001,Shenzhen BrightGear Co.,4.10,USD,3.6725,200,18,3.5,5,0.5,estimate,2026-10-01,Example row: replace me\n';
