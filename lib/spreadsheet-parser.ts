import * as XLSX from 'xlsx';
import {
  DocumentChunk,
  SheetColumnStats,
  TabularRow,
  TabularSheet,
} from './types';

export interface SpreadsheetParseOutput {
  sheetNames: string[];
  emptySheetNames: string[];
  chunks: DocumentChunk[];
  tabularSheets: TabularSheet[];
  pages: { pageNumber: number; text: string; sectionName?: string }[];
  totalCharacters: number;
  isEmptyWorkbook: boolean;
}

interface FormattedCell {
  display: string;
  numeric: number | null;
  isEmpty: boolean;
}

const MAX_SCAN_ROWS = 25000;
const MAX_SCAN_COLS = 150;
const MAX_STORED_TABULAR_ROWS_PER_SHEET = 3000;
const MAX_CHUNKS_PER_WORKBOOK = 250;

function formatDateValue(d: Date): string {
  // Add 30s tolerance to counter SheetJS sub-minute rounding near midnight
  const adjusted = new Date(d.getTime() + 30000);
  const year = adjusted.getUTCFullYear();
  const month = String(adjusted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(adjusted.getUTCDate()).padStart(2, '0');
  const hours = adjusted.getUTCHours();
  const mins = adjusted.getUTCMinutes();

  if (hours === 0 && mins === 0) {
    return `${year}-${month}-${day}`;
  }
  return `${year}-${month}-${day} ${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
}

function formatExcelCell(cell: XLSX.CellObject | undefined): FormattedCell {
  if (!cell || cell.t === 'z') {
    return { display: '', numeric: null, isEmpty: true };
  }

  if (cell.t === 'd' || cell.v instanceof Date) {
    const dt = cell.v instanceof Date ? cell.v : new Date(String(cell.v));
    if (!Number.isNaN(dt.getTime())) {
      return { display: formatDateValue(dt), numeric: null, isEmpty: false };
    }
  }

  if (cell.t === 'e') {
    const errText = (cell.w || String(cell.v || '')).trim();
    return { display: errText, numeric: null, isEmpty: errText === '' };
  }

  if (cell.t === 'b') {
    return { display: cell.v ? 'TRUE' : 'FALSE', numeric: null, isEmpty: false };
  }

  if (cell.t === 'n' && typeof cell.v === 'number') {
    const formatted = typeof cell.w === 'string' ? cell.w.trim() : '';
    const useFormatted =
      formatted.length > 0 && !/^#+$/.test(formatted) && formatted !== 'Err';
    const display = useFormatted ? formatted : String(cell.v);
    return { display, numeric: cell.v, isEmpty: false };
  }

  const rawText = String(cell.v ?? cell.w ?? '')
    .replace(/\r\n/g, ' ')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (rawText === '') {
    return { display: '', numeric: null, isEmpty: true };
  }

  // Try parsing clean numeric strings (common in CSV files)
  const cleanedNumStr = rawText.replace(/[$,\s]/g, '');
  let numeric: number | null = null;
  if (/^-?\d+(\.\d+)?$/.test(cleanedNumStr)) {
    const parsed = Number(cleanedNumStr);
    if (Number.isFinite(parsed)) {
      numeric = parsed;
    }
  }

  return { display: rawText, numeric, isEmpty: false };
}

/**
 * Finds the actual populated bounds of a sheet so formatted empty rows
 * (e.g., Excel trailing blank rows up to row 1,048,576) don't bloat scans.
 */
function getPopulatedBounds(sheet: XLSX.WorkSheet): {
  minR: number;
  maxR: number;
  minC: number;
  maxC: number;
} | null {
  let minR = Infinity;
  let maxR = -1;
  let minC = Infinity;
  let maxC = -1;

  for (const key of Object.keys(sheet)) {
    if (key.startsWith('!')) continue;
    const cell = sheet[key] as XLSX.CellObject | undefined;
    if (!cell || cell.t === 'z') continue;
    const hasContent =
      cell.v !== undefined && cell.v !== null && String(cell.v).trim() !== '';
    if (!hasContent) continue;

    const decoded = XLSX.utils.decode_cell(key);
    if (decoded.r < minR) minR = decoded.r;
    if (decoded.r > maxR) maxR = decoded.r;
    if (decoded.c < minC) minC = decoded.c;
    if (decoded.c > maxC) maxC = decoded.c;
  }

  if (maxR < 0 || maxC < 0) return null;

  return {
    minR,
    maxR: Math.min(maxR, minR + MAX_SCAN_ROWS - 1),
    minC,
    maxC: Math.min(maxC, minC + MAX_SCAN_COLS - 1),
  };
}

function makeUniqueHeaders(rawHeaders: string[]): string[] {
  const counts = new Map<string, number>();
  return rawHeaders.map((h, idx) => {
    const base = h.trim() || `Column_${idx + 1}`;
    const prev = counts.get(base) || 0;
    counts.set(base, prev + 1);
    return prev === 0 ? base : `${base} (${prev + 1})`;
  });
}

function computeColumnStats(
  headers: string[],
  rows: TabularRow[]
): SheetColumnStats[] {
  return headers.map((col) => {
    let nonEmptyCount = 0;
    let numericCount = 0;
    let sum = 0;
    let min = Infinity;
    let max = -Infinity;
    let minRow: number | undefined;
    let maxRow: number | undefined;

    for (const row of rows) {
      const val = row.values[col];
      if (val !== null && val !== undefined && String(val).trim() !== '') {
        nonEmptyCount++;
      }
      if (typeof val === 'number' && Number.isFinite(val)) {
        numericCount++;
        sum += val;
        if (val < min) {
          min = val;
          minRow = row.rowNumber;
        }
        if (val > max) {
          max = val;
          maxRow = row.rowNumber;
        }
      }
    }

    const stats: SheetColumnStats = {
      column: col,
      nonEmptyCount,
      numericCount,
    };

    if (numericCount > 0) {
      stats.sum = Math.round(sum * 10000) / 10000;
      stats.min = min;
      stats.max = max;
      stats.avg = Math.round((sum / numericCount) * 10000) / 10000;
      stats.minRow = minRow;
      stats.maxRow = maxRow;
    }

    return stats;
  });
}

function formatNumberCompact(num: number): string {
  if (Number.isInteger(num)) return num.toLocaleString('en-US');
  return num.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

export function parseSpreadsheet(
  buffer: Buffer,
  filename: string,
  extension?: string
): SpreadsheetParseOutput {
  const ext = (extension || filename.split('.').pop() || '').toLowerCase();
  const workbook = XLSX.read(buffer, {
    type: 'buffer',
    codepage: 65001,
    cellDates: true,
    cellNF: true,
    cellText: true,
  });

  const allSheetNames = workbook.SheetNames || [];
  const populatedSheetNames: string[] = [];
  const emptySheetNames: string[] = [];
  const tabularSheets: TabularSheet[] = [];
  const pages: { pageNumber: number; text: string; sectionName?: string }[] = [];
  const rawChunksPerSheet: { sheetIdx: number; chunks: DocumentChunk[] }[] = [];

  for (let sIdx = 0; sIdx < allSheetNames.length; sIdx++) {
    const rawSheetName = allSheetNames[sIdx];
    const sheet = workbook.Sheets[rawSheetName];
    if (!sheet) {
      emptySheetNames.push(rawSheetName);
      continue;
    }

    const sheetName =
      ext === 'csv' && rawSheetName === 'Sheet1' ? 'CSV' : rawSheetName;

    const bounds = getPopulatedBounds(sheet);
    if (!bounds) {
      emptySheetNames.push(sheetName);
      continue;
    }

    const merges = (sheet['!merges'] || []) as XLSX.Range[];
    const numRows = bounds.maxR - bounds.minR + 1;
    const numCols = bounds.maxC - bounds.minC + 1;

    // 1. Read raw formatted cells into dense grid relative to bounds
    const grid: FormattedCell[][] = Array.from({ length: numRows }, (_, rOff) =>
      Array.from({ length: numCols }, (_, cOff) => {
        const addr = XLSX.utils.encode_cell({
          r: bounds.minR + rOff,
          c: bounds.minC + cOff,
        });
        return formatExcelCell(sheet[addr] as XLSX.CellObject | undefined);
      })
    );

    // 2. Detect header row within first 12 non-empty rows (skipping merged title banners)
    const bannerNotes: string[] = [];
    let headerOffset = 0;
    let bestScore = -1;
    const scanLimit = Math.min(numRows, 12);

    for (let r = 0; r < scanLimit; r++) {
      const absR = bounds.minR + r;
      const nonEmptyCells = grid[r].filter((c) => !c.isEmpty);
      if (nonEmptyCells.length === 0) continue;

      // Check if this row is mostly a single horizontal merged title banner
      const isMergedBanner = merges.some(
        (m) => m.s.r <= absR && absR <= m.e.r && m.e.c - m.s.c >= Math.max(2, numCols - 2)
      );
      if (isMergedBanner && nonEmptyCells.length === 1 && r < numRows - 1) {
        continue;
      }

      const stringCells = nonEmptyCells.filter((c) => c.numeric === null).length;
      const score = nonEmptyCells.length * 2 + stringCells;
      if (score > bestScore) {
        bestScore = score;
        headerOffset = r;
      }
    }

    // Collect any banner/note lines above the header row
    for (let r = 0; r < headerOffset; r++) {
      const rowTexts = grid[r]
        .filter((c) => !c.isEmpty)
        .map((c) => c.display);
      if (rowTexts.length > 0) {
        bannerNotes.push(rowTexts.join(' | '));
      }
    }

    // 3. Propagate merged cells on header row and data rows
    for (const merge of merges) {
      const sr = merge.s.r - bounds.minR;
      const er = Math.min(merge.e.r - bounds.minR, numRows - 1);
      const sc = merge.s.c - bounds.minC;
      const ec = Math.min(merge.e.c - bounds.minC, numCols - 1);
      if (sr < 0 || sc < 0 || sr >= numRows || sc >= numCols) continue;

      const sourceCell = grid[sr][sc];
      if (sourceCell.isEmpty) continue;

      for (let r = sr; r <= er; r++) {
        // Don't bleed a banner row into the header row or data
        if (sr < headerOffset && r >= headerOffset) continue;
        // Propagate headers horizontally within header row, or data cells vertically/horizontally in body
        if (r >= headerOffset) {
          for (let c = sc; c <= ec; c++) {
            if (grid[r][c].isEmpty) {
              grid[r][c] = { ...sourceCell };
            }
          }
        }
      }
    }

    // Determine active columns (columns that have a header or any non-empty value in body)
    const activeColIndices: number[] = [];
    for (let c = 0; c < numCols; c++) {
      const headerNotEmpty = !grid[headerOffset][c].isEmpty;
      let bodyNotEmpty = false;
      for (let r = headerOffset + 1; r < numRows; r++) {
        if (!grid[r][c].isEmpty) {
          bodyNotEmpty = true;
          break;
        }
      }
      if (headerNotEmpty || bodyNotEmpty) {
        activeColIndices.push(c);
      }
    }

    if (activeColIndices.length === 0) {
      emptySheetNames.push(sheetName);
      continue;
    }

    const rawHeaderNames = activeColIndices.map(
      (c) => grid[headerOffset][c].display
    );
    const headers = makeUniqueHeaders(rawHeaderNames);

    // 4. Extract data rows
    const allTabularRows: TabularRow[] = [];
    const formattedRowLines: { rowNumber: number; line: string }[] = [];

    for (let r = headerOffset + 1; r < numRows; r++) {
      const excelRowNumber = bounds.minR + r + 1; // 1-based Excel row index
      const values: Record<string, string | number | null> = {};
      const parts: string[] = [];
      let hasAnyValue = false;

      for (let i = 0; i < activeColIndices.length; i++) {
        const c = activeColIndices[i];
        const colName = headers[i];
        const cell = grid[r][c];

        if (cell.isEmpty) {
          values[colName] = null;
        } else {
          hasAnyValue = true;
          values[colName] = cell.numeric !== null ? cell.numeric : cell.display;
          parts.push(`${colName}: ${cell.display}`);
        }
      }

      if (!hasAnyValue) continue;

      allTabularRows.push({ rowNumber: excelRowNumber, values });
      formattedRowLines.push({
        rowNumber: excelRowNumber,
        line: `Sheet: ${sheetName} | Row ${excelRowNumber} | ${parts.join(' | ')}`,
      });
    }

    // Handle sheets that only contain a header/note row with zero data rows
    if (allTabularRows.length === 0) {
      const headerOnlyText = `Sheet: ${sheetName} | Columns: ${headers.join(', ')}${
        bannerNotes.length > 0 ? ` | Notes: ${bannerNotes.join('; ')}` : ''
      }`;
      populatedSheetNames.push(sheetName);
      const sheetNumber = populatedSheetNames.length;
      pages.push({
        pageNumber: sheetNumber,
        text: headerOnlyText,
        sectionName: `Sheet: ${sheetName}`,
      });
      tabularSheets.push({
        sheetName,
        sheetIndex: sheetNumber,
        headers,
        rows: [],
        totalRows: 0,
        columnStats: [],
      });
      rawChunksPerSheet.push({
        sheetIdx: sheetNumber,
        chunks: [
          {
            id: `xls_s${sheetNumber}_summary`,
            text: headerOnlyText,
            pageNumber: sheetNumber,
            sectionOrPara: `Sheet: ${sheetName} (Header Only)`,
            sourceFile: filename,
            sourceType: 'excel',
            sheetName,
            rowRange: 'Row 1',
            rowStart: 1,
            rowEnd: 1,
          },
        ],
      });
      continue;
    }

    populatedSheetNames.push(sheetName);
    const sheetNumber = populatedSheetNames.length;
    const colStats = computeColumnStats(headers, allTabularRows);

    const truncated = allTabularRows.length > MAX_STORED_TABULAR_ROWS_PER_SHEET;
    tabularSheets.push({
      sheetName,
      sheetIndex: sheetNumber,
      headers,
      rows: truncated
        ? allTabularRows.slice(0, MAX_STORED_TABULAR_ROWS_PER_SHEET)
        : allTabularRows,
      totalRows: allTabularRows.length,
      columnStats: colStats,
      truncated,
    });

    // 5. Build Sheet Summary Chunk
    const numericSummaryParts = colStats
      .filter((s) => s.numericCount > 0)
      .slice(0, 12)
      .map(
        (s) =>
          `${s.column}: sum=${formatNumberCompact(s.sum!)}, avg=${formatNumberCompact(s.avg!)}, min=${formatNumberCompact(s.min!)} (Row ${s.minRow}), max=${formatNumberCompact(s.max!)} (Row ${s.maxRow}), count=${s.numericCount}`
      );

    const summaryLines = [
      `Sheet: ${sheetName} | File: ${filename} | Total Rows: ${allTabularRows.length}`,
      `Columns (${headers.length}): ${headers.join(', ')}`,
    ];
    if (bannerNotes.length > 0) {
      summaryLines.push(`Sheet Title/Notes: ${bannerNotes.join(' | ')}`);
    }
    if (numericSummaryParts.length > 0) {
      summaryLines.push(`Column Totals & Ranges: ${numericSummaryParts.join(' ; ')}`);
    }
    const summaryText = summaryLines.join('\n');

    const sheetChunks: DocumentChunk[] = [
      {
        id: `xls_s${sheetNumber}_summary`,
        text: summaryText,
        pageNumber: sheetNumber,
        sectionOrPara: `Sheet: ${sheetName} (Overview)`,
        sourceFile: filename,
        sourceType: 'excel',
        sheetName,
        rowRange: `Rows ${allTabularRows[0].rowNumber}-${allTabularRows[allTabularRows.length - 1].rowNumber}`,
        rowStart: allTabularRows[0].rowNumber,
        rowEnd: allTabularRows[allTabularRows.length - 1].rowNumber,
      },
    ];

    // 6. Group rows into clean, readable text chunks preserving column headers and row range
    const isLargeSheet = formattedRowLines.length > 300;
    const maxCharsPerChunk = isLargeSheet ? 1400 : 950;
    const maxRowsPerChunk = isLargeSheet ? 18 : 10;

    let currentLines: string[] = [];
    let currentLen = 0;
    let groupStartRow = formattedRowLines[0].rowNumber;
    let groupEndRow = formattedRowLines[0].rowNumber;

    const flushGroup = () => {
      if (currentLines.length === 0) return;
      const rowRange =
        groupStartRow === groupEndRow
          ? `Row ${groupStartRow}`
          : `Rows ${groupStartRow}-${groupEndRow}`;
      const headerContext = `Sheet: ${sheetName} | Columns: ${headers.join(', ')}`;
      sheetChunks.push({
        id: `xls_s${sheetNumber}_r${groupStartRow}_${groupEndRow}`,
        text: `${headerContext}\n${currentLines.join('\n')}`,
        pageNumber: sheetNumber,
        sectionOrPara: `Sheet: ${sheetName}, ${rowRange}`,
        sourceFile: filename,
        sourceType: 'excel',
        sheetName,
        rowRange,
        rowStart: groupStartRow,
        rowEnd: groupEndRow,
      });
      currentLines = [];
      currentLen = 0;
    };

    for (const rowEntry of formattedRowLines) {
      // Handle exceptionally wide single rows (> maxCharsPerChunk) safely
      if (rowEntry.line.length > maxCharsPerChunk) {
        flushGroup();
        const segs = rowEntry.line.split(' | ');
        const prefix = `${segs[0]} | ${segs[1]}`;
        let partBuf: string[] = [prefix];
        let partLen = prefix.length;
        let partNum = 1;

        for (let p = 2; p < segs.length; p++) {
          if (partLen + segs[p].length + 3 > maxCharsPerChunk && partBuf.length > 1) {
            sheetChunks.push({
              id: `xls_s${sheetNumber}_r${rowEntry.rowNumber}_p${partNum++}`,
              text: partBuf.join(' | '),
              pageNumber: sheetNumber,
              sectionOrPara: `Sheet: ${sheetName}, Row ${rowEntry.rowNumber}`,
              sourceFile: filename,
              sourceType: 'excel',
              sheetName,
              rowRange: `Row ${rowEntry.rowNumber}`,
              rowStart: rowEntry.rowNumber,
              rowEnd: rowEntry.rowNumber,
            });
            partBuf = [prefix];
            partLen = prefix.length;
          }
          partBuf.push(segs[p]);
          partLen += segs[p].length + 3;
        }
        if (partBuf.length > 1) {
          sheetChunks.push({
            id: `xls_s${sheetNumber}_r${rowEntry.rowNumber}_p${partNum}`,
            text: partBuf.join(' | '),
            pageNumber: sheetNumber,
            sectionOrPara: `Sheet: ${sheetName}, Row ${rowEntry.rowNumber}`,
            sourceFile: filename,
            sourceType: 'excel',
            sheetName,
            rowRange: `Row ${rowEntry.rowNumber}`,
            rowStart: rowEntry.rowNumber,
            rowEnd: rowEntry.rowNumber,
          });
        }
        continue;
      }

      if (
        currentLines.length > 0 &&
        (currentLen + rowEntry.line.length + 1 > maxCharsPerChunk ||
          currentLines.length >= maxRowsPerChunk)
      ) {
        flushGroup();
      }

      if (currentLines.length === 0) {
        groupStartRow = rowEntry.rowNumber;
      }
      currentLines.push(rowEntry.line);
      currentLen += rowEntry.line.length + 1;
      groupEndRow = rowEntry.rowNumber;
    }
    flushGroup();

    pages.push({
      pageNumber: sheetNumber,
      text: `${summaryText}\n\n${formattedRowLines
        .slice(0, 50)
        .map((r) => r.line)
        .join('\n')}`,
      sectionName: `Sheet: ${sheetName}`,
    });

    rawChunksPerSheet.push({ sheetIdx: sheetNumber, chunks: sheetChunks });
  }

  // Distribute chunk budget fairly across sheets if workbook is massive
  const totalRawChunks = rawChunksPerSheet.reduce((acc, s) => acc + s.chunks.length, 0);
  let finalChunks: DocumentChunk[] = [];

  if (totalRawChunks <= MAX_CHUNKS_PER_WORKBOOK) {
    finalChunks = rawChunksPerSheet.flatMap((s) => s.chunks);
  } else {
    const perSheetCap = Math.max(
      5,
      Math.floor(MAX_CHUNKS_PER_WORKBOOK / Math.max(1, rawChunksPerSheet.length))
    );
    for (const entry of rawChunksPerSheet) {
      if (entry.chunks.length <= perSheetCap) {
        finalChunks.push(...entry.chunks);
      } else {
        // Always include summary chunk + uniformly sampled chunks across the sheet
        const summary = entry.chunks[0];
        const rest = entry.chunks.slice(1);
        const takeCount = perSheetCap - 1;
        const step = rest.length / takeCount;
        finalChunks.push(summary);
        for (let k = 0; k < takeCount; k++) {
          finalChunks.push(rest[Math.floor(k * step)]);
        }
      }
    }
  }

  const totalCharacters = finalChunks.reduce((acc, c) => acc + c.text.length, 0);

  return {
    sheetNames: populatedSheetNames,
    emptySheetNames,
    chunks: finalChunks,
    tabularSheets,
    pages,
    totalCharacters,
    isEmptyWorkbook: populatedSheetNames.length === 0,
  };
}
