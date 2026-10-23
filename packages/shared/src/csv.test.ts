import { describe, expect, it } from 'vitest';
import { CsvParseError, parseCsv } from './csv.js';

describe('parseCsv', () => {
  it('parses simple rows with LF and CRLF line endings', () => {
    expect(parseCsv('a,b\n1,2\r\n3,4')).toEqual([['a', 'b'], ['1', '2'], ['3', '4']]);
  });

  it('handles quoted commas, escaped quotes and embedded newlines', () => {
    expect(parseCsv('a,b\n"x, y","say ""hi"""\n"line1\nline2",z')).toEqual([
      ['a', 'b'], ['x, y', 'say "hi"'], ['line1\nline2', 'z'],
    ]);
  });

  it('strips a UTF-8 BOM and ignores trailing blank lines', () => {
    expect(parseCsv('﻿a,b\n1,2\n\n\n')).toEqual([['a', 'b'], ['1', '2']]);
  });

  it('keeps empty fields', () => {
    expect(parseCsv('a,b,c\n1,,3\n,,')).toEqual([['a', 'b', 'c'], ['1', '', '3'], ['', '', '']]);
  });

  it('rejects an unterminated quoted field', () => {
    expect(() => parseCsv('a,b\n"oops,2')).toThrow(CsvParseError);
  });

  it('returns no rows for empty input', () => {
    expect(parseCsv('')).toEqual([]);
  });
});
