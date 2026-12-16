import { DocumentChunk, TabularRow, TabularSheet } from './types';

export interface TabularQueryAnalysis {
  isTabularQuery: boolean;
  hasExactComputation: boolean;
  promptContext: string;
  offlineGroundedAnswer?: string;
  offlineCitations?: string[];
  syntheticChunks: DocumentChunk[];
}

type AggIntent =
  | 'sum'
  | 'avg'
  | 'count'
  | 'min'
  | 'max'
  | 'median'
  | 'groupby'
  | 'list'
  | 'overview';

function normalizeText(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function tokenizeQuery(q: string): string[] {
  return normalizeText(q)
    .split(' ')
    .filter((w) => w.length > 0);
}

function formatNum(n: number): string {
  if (Number.isInteger(n)) return n.toLocaleString('en-US');
  return n.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

function formatRowSummary(sheetName: string, row: TabularRow, headers: string[]): string {
  const parts = headers
    .map((h) => {
      const v = row.values[h];
      return v !== null && v !== undefined && String(v).trim() !== '' ? `${h}: ${v}` : null;
    })
    .filter(Boolean);
  return `Sheet: ${sheetName}, Row ${row.rowNumber} (${parts.join(' | ')})`;
}

function detectIntents(queryLower: string): Set<AggIntent> {
  const intents = new Set<AggIntent>();
  if (/\b(sum|total|totals|combined|altogether|aggregate|overall)\b/.test(queryLower)) {
    intents.add('sum');
  }
  if (/\b(average|avg|mean)\b/.test(queryLower)) {
    intents.add('avg');
  }
  if (/\b(median)\b/.test(queryLower)) {
    intents.add('median');
  }
  if (/\b(how many|count|number of|total rows|row count)\b/.test(queryLower)) {
    intents.add('count');
  }
  if (/\b(max|maximum|highest|largest|most|top|peak|greatest|biggest)\b/.test(queryLower)) {
    intents.add('max');
  }
  if (/\b(min|minimum|lowest|smallest|least|bottom|cheapest)\b/.test(queryLower)) {
    intents.add('min');
  }
  if (/\b(by|per|each|breakdown|grouped|group)\b/.test(queryLower)) {
    intents.add('groupby');
  }
  if (/\b(list|show|find|filter|where|which|all rows|records|entries)\b/.test(queryLower)) {
    intents.add('list');
  }
  if (/\b(sheets|tabs|columns|headers|structure|overview|summary|summarize|schema)\b/.test(queryLower)) {
    intents.add('overview');
  }
  return intents;
}

function matchHeaderScore(queryNorm: string, queryTokens: Set<string>, header: string): number {
  const hNorm = normalizeText(header);
  if (!hNorm) return 0;
  if (queryNorm.includes(hNorm)) return 10 + hNorm.length;

  const hTokens = hNorm.split(' ').filter((t) => t.length > 1);
  if (hTokens.length === 0) return 0;

  let hits = 0;
  for (const t of hTokens) {
    if (queryTokens.has(t)) hits++;
  }
  if (hits === 0) return 0;
  return (hits / hTokens.length) * 6;
}

function findMatchingFilterValues(
  queryNorm: string,
  queryTokens: Set<string>,
  sheet: TabularSheet
): { column: string; value: string }[] {
  const filters: { column: string; value: string }[] = [];
  const seen = new Set<string>();

  for (const col of sheet.headers) {
    const distinctValues = new Set<string>();
    for (const row of sheet.rows) {
      const val = row.values[col];
      if (typeof val === 'string' && val.trim().length >= 2) {
        distinctValues.add(val.trim());
      }
    }
    // Skip columns with too many unique values (likely free text/IDs unless exact match)
    if (distinctValues.size > 150) continue;

    for (const val of Array.from(distinctValues)) {
      const valNorm = normalizeText(val);
      if (!valNorm || valNorm.length < 2) continue;

      const isSingleShort = !valNorm.includes(' ') && valNorm.length <= 2;
      const matched = isSingleShort
        ? queryTokens.has(valNorm)
        : new RegExp(`\\b${valNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(queryNorm);

      if (matched) {
        const key = `${col}::${valNorm}`;
        if (!seen.has(key)) {
          seen.add(key);
          filters.push({ column: col, value: val });
        }
      }
    }
  }

  return filters;
}

function extractTopN(queryLower: string): number {
  const m = queryLower.match(/\b(?:top|bottom|first|last)\s+(\d+)\b/);
  if (m) {
    const n = parseInt(m[1], 10);
    if (n >= 1 && n <= 20) return n;
  }
  return 3;
}

/**
 * Performs safe, deterministic lookup and numerical aggregations across
 * parsed Excel/CSV sheets so multi-row totals/filters never depend solely
 * on top-k vector chunk sampling.
 */
export function analyzeTabularQuery(
  query: string,
  tabularSheets: TabularSheet[] | undefined,
  filename: string
): TabularQueryAnalysis {
  if (!tabularSheets || tabularSheets.length === 0) {
    return {
      isTabularQuery: false,
      hasExactComputation: false,
      promptContext: '',
      syntheticChunks: [],
    };
  }

  const queryLower = query.toLowerCase();
  const queryNorm = normalizeText(query);
  const queryTokens = new Set(tokenizeQuery(query));
  const intents = detectIntents(queryLower);

  // Score sheets by how strongly the query references their sheet name, headers, or cell values
  const scoredSheets = tabularSheets.map((sheet) => {
    let score = 0;
    const sheetNorm = normalizeText(sheet.sheetName);
    if (sheetNorm && queryNorm.includes(sheetNorm)) {
      score += 20;
    }

    const matchedCols: { column: string; score: number; isNumeric: boolean }[] = [];
    for (const col of sheet.headers) {
      const colScore = matchHeaderScore(queryNorm, queryTokens, col);
      const stats = sheet.columnStats?.find((s) => s.column === col);
      const isNumeric = (stats?.numericCount || 0) > 0;
      if (colScore > 0) {
        score += colScore;
        matchedCols.push({ column: col, score: colScore, isNumeric });
      }
    }

    const filters = findMatchingFilterValues(queryNorm, queryTokens, sheet);
    score += filters.length * 12;

    matchedCols.sort((a, b) => b.score - a.score);
    return { sheet, score, matchedCols, filters };
  });

  scoredSheets.sort((a, b) => b.score - a.score);
  const maxSheetScore = scoredSheets[0]?.score || 0;

  // Select sheets that matched, or all sheets if asking an overview/general question across workbook
  const targetSheets =
    maxSheetScore > 0
      ? scoredSheets.filter((s) => s.score >= Math.max(1, maxSheetScore * 0.4))
      : intents.size > 0
      ? scoredSheets
      : [];

  const isAggregationOrOverview =
    intents.has('sum') ||
    intents.has('avg') ||
    intents.has('median') ||
    intents.has('count') ||
    intents.has('min') ||
    intents.has('max') ||
    intents.has('groupby') ||
    intents.has('overview') ||
    intents.has('list');

  if (targetSheets.length === 0 && !isAggregationOrOverview) {
    return {
      isTabularQuery: false,
      hasExactComputation: false,
      promptContext: '',
      syntheticChunks: [],
    };
  }

  const activeTargets = targetSheets.length > 0 ? targetSheets : scoredSheets;
  const promptBlocks: string[] = [];
  const answerLines: string[] = [];
  const citationsSet = new Set<string>();
  const syntheticChunks: DocumentChunk[] = [];

  // Overview intent: summarize all sheets, columns, row counts, and key numeric stats
  if (intents.has('overview')) {
    const sheetSummaries = tabularSheets.map((s) => {
      const numStats = (s.columnStats || [])
        .filter((st) => st.numericCount > 0)
        .slice(0, 6)
        .map((st) => `${st.column} (sum=${formatNum(st.sum!)}, avg=${formatNum(st.avg!)}, min=${formatNum(st.min!)} [Row ${st.minRow}], max=${formatNum(st.max!)} [Row ${st.maxRow}])`);
      citationsSet.add(`File: ${filename}, Sheet: ${s.sheetName}`);
      return `• Sheet "${s.sheetName}": ${s.totalRows} data rows | Columns: ${s.headers.join(', ')}${
        numStats.length > 0 ? `\n  Key Metrics: ${numStats.join('; ')}` : ''
      }`;
    });
    const overviewStr = `Workbook Overview for ${filename} (${tabularSheets.length} populated sheet${
      tabularSheets.length === 1 ? '' : 's'
    }):\n${sheetSummaries.join('\n')}`;
    promptBlocks.push(overviewStr);
    if (intents.size === 1) {
      answerLines.push(overviewStr);
    }
  }

  for (const { sheet, matchedCols, filters } of activeTargets.slice(0, 3)) {
    const numericCols = (sheet.columnStats || [])
      .filter((s) => s.numericCount > 0)
      .map((s) => s.column);

    const matchedNumericCols = matchedCols
      .filter((m) => m.isNumeric)
      .map((m) => m.column);
    const activeNumericCols =
      matchedNumericCols.length > 0 ? matchedNumericCols : numericCols.slice(0, 4);

    // Apply filters (group filters by column with OR within same column, AND across columns)
    let workingRows = sheet.rows;
    const filterDescParts: string[] = [];
    if (filters.length > 0) {
      const byCol = new Map<string, Set<string>>();
      for (const f of filters) {
        if (!byCol.has(f.column)) byCol.set(f.column, new Set());
        byCol.get(f.column)!.add(f.value.toLowerCase());
      }
      workingRows = sheet.rows.filter((row) => {
        for (const [col, allowedSet] of Array.from(byCol.entries())) {
          const val = String(row.values[col] ?? '').trim().toLowerCase();
          if (!allowedSet.has(val)) return false;
        }
        return true;
      });
      for (const [col, allowedSet] of Array.from(byCol.entries())) {
        filterDescParts.push(`${col} = ${Array.from(allowedSet).join(' OR ')}`);
      }
    }

    const scopeLabel =
      filterDescParts.length > 0
        ? `Sheet "${sheet.sheetName}" (Filtered by ${filterDescParts.join(' AND ')})`
        : `Sheet "${sheet.sheetName}" (All ${sheet.totalRows} rows)`;

    const sheetComputedLines: string[] = [`[${scopeLabel}]`];

    // If filtered rows exist, list matching rows concisely and cite them
    if (filters.length > 0) {
      sheetComputedLines.push(`Matching Row Count: ${workingRows.length}`);
      if (workingRows.length > 0) {
        const previewRows = workingRows.slice(0, 10);
        for (const r of previewRows) {
          citationsSet.add(`File: ${filename}, Sheet: ${sheet.sheetName}, Row ${r.rowNumber}`);
          sheetComputedLines.push(`• ${formatRowSummary(sheet.sheetName, r, sheet.headers)}`);
        }
        if (workingRows.length > 10) {
          sheetComputedLines.push(`... (${workingRows.length - 10} additional matching rows)`);
        }
      }
    } else if (intents.has('count')) {
      sheetComputedLines.push(`Total Data Rows: ${sheet.totalRows}`);
      if (sheet.rows.length > 0) {
        citationsSet.add(
          `File: ${filename}, Sheet: ${sheet.sheetName}, Rows ${sheet.rows[0].rowNumber}-${
            sheet.rows[sheet.rows.length - 1].rowNumber
          }`
        );
      }
    }

    // Group-by detection (e.g., "by Region", "per Category")
    let groupByCol: string | null = null;
    if (intents.has('groupby')) {
      const afterByMatch = queryLower.match(/\b(?:by|per|each)\s+([a-z0-9_\s-]{2,30})/);
      const nonNumericMatched = matchedCols.filter((m) => !m.isNumeric).map((m) => m.column);
      if (afterByMatch) {
        const phrase = afterByMatch[1].trim();
        const phraseTokens = new Set(tokenizeQuery(phrase));
        let bestH: string | null = null;
        let bestS = 0;
        for (const h of sheet.headers) {
          const s = matchHeaderScore(phrase, phraseTokens, h);
          if (s > bestS) {
            bestS = s;
            bestH = h;
          }
        }
        if (bestH) groupByCol = bestH;
      }
      if (!groupByCol && nonNumericMatched.length > 0) {
        groupByCol = nonNumericMatched[0];
      }
    }

    if (groupByCol && workingRows.length > 0) {
      const targetNumCol = activeNumericCols[0];
      const groups = new Map<string, { count: number; sum: number; rows: number[] }>();
      for (const r of workingRows) {
        const gKey = String(r.values[groupByCol] ?? '(Empty)').trim() || '(Empty)';
        if (!groups.has(gKey)) groups.set(gKey, { count: 0, sum: 0, rows: [] });
        const g = groups.get(gKey)!;
        g.count++;
        g.rows.push(r.rowNumber);
        if (targetNumCol && typeof r.values[targetNumCol] === 'number') {
          g.sum += r.values[targetNumCol] as number;
        }
      }
      const groupLines: string[] = [];
      for (const [gName, gStats] of Array.from(groups.entries())) {
        if (targetNumCol) {
          const avg = gStats.count > 0 ? gStats.sum / gStats.count : 0;
          groupLines.push(
            `  - ${gName}: ${gStats.count} row(s), Sum(${targetNumCol}) = ${formatNum(gStats.sum)}, Avg = ${formatNum(avg)} [Rows: ${gStats.rows.slice(0, 6).join(', ')}${gStats.rows.length > 6 ? ', ...' : ''}]`
          );
        } else {
          groupLines.push(
            `  - ${gName}: ${gStats.count} row(s) [Rows: ${gStats.rows.slice(0, 6).join(', ')}${gStats.rows.length > 6 ? ', ...' : ''}]`
          );
        }
      }
      sheetComputedLines.push(
        `Grouped Breakdown by "${groupByCol}"${targetNumCol ? ` for "${targetNumCol}"` : ''}:\n${groupLines.join('\n')}`
      );
      if (workingRows.length > 0) {
        citationsSet.add(
          `File: ${filename}, Sheet: ${sheet.sheetName}, Rows ${workingRows[0].rowNumber}-${
            workingRows[workingRows.length - 1].rowNumber
          }`
        );
      }
    }

    // Numeric column aggregations (Sum, Avg, Median, Min, Max, Top-N)
    if (
      workingRows.length > 0 &&
      (intents.has('sum') ||
        intents.has('avg') ||
        intents.has('median') ||
        intents.has('min') ||
        intents.has('max') ||
        (filters.length > 0 && activeNumericCols.length > 0))
    ) {
      const topN = extractTopN(queryLower);

      for (const numCol of activeNumericCols) {
        const entries: { val: number; row: TabularRow }[] = [];
        for (const r of workingRows) {
          const v = r.values[numCol];
          if (typeof v === 'number' && Number.isFinite(v)) {
            entries.push({ val: v, row: r });
          }
        }
        if (entries.length === 0) continue;

        const sum = entries.reduce((acc, e) => acc + e.val, 0);
        const avg = sum / entries.length;
        const sortedAsc = [...entries].sort((a, b) => a.val - b.val);
        const minEntry = sortedAsc[0];
        const maxEntry = sortedAsc[sortedAsc.length - 1];
        const mid = Math.floor(sortedAsc.length / 2);
        const median =
          sortedAsc.length % 2 === 1
            ? sortedAsc[mid].val
            : (sortedAsc[mid - 1].val + sortedAsc[mid].val) / 2;

        const metricParts: string[] = [];
        if (intents.has('sum') || filters.length > 0 || intents.has('count')) {
          metricParts.push(`Total/Sum = ${formatNum(sum)}`);
        }
        if (intents.has('avg') || filters.length > 0) {
          metricParts.push(`Average = ${formatNum(avg)}`);
        }
        if (intents.has('median')) {
          metricParts.push(`Median = ${formatNum(median)}`);
        }
        metricParts.push(`Count = ${entries.length}`);
        if (!intents.has('min') && !intents.has('max')) {
          metricParts.push(`Range = ${formatNum(minEntry.val)} to ${formatNum(maxEntry.val)}`);
        }

        sheetComputedLines.push(`• ${numCol}: ${metricParts.join(' | ')}`);

        if (intents.has('max')) {
          const topRows = [...sortedAsc].reverse().slice(0, topN);
          for (const item of topRows) {
            citationsSet.add(`File: ${filename}, Sheet: ${sheet.sheetName}, Row ${item.row.rowNumber}`);
            sheetComputedLines.push(
              `  Highest ${numCol}: ${formatNum(item.val)} -> ${formatRowSummary(sheet.sheetName, item.row, sheet.headers)}`
            );
          }
        }

        if (intents.has('min')) {
          const bottomRows = sortedAsc.slice(0, topN);
          for (const item of bottomRows) {
            citationsSet.add(`File: ${filename}, Sheet: ${sheet.sheetName}, Row ${item.row.rowNumber}`);
            sheetComputedLines.push(
              `  Lowest ${numCol}: ${formatNum(item.val)} -> ${formatRowSummary(sheet.sheetName, item.row, sheet.headers)}`
            );
          }
        }

        if (!intents.has('max') && !intents.has('min') && workingRows.length > 0) {
          citationsSet.add(
            `File: ${filename}, Sheet: ${sheet.sheetName}, Rows ${workingRows[0].rowNumber}-${
              workingRows[workingRows.length - 1].rowNumber
            }`
          );
        }
      }
    }

    if (sheetComputedLines.length > 1) {
      const block = sheetComputedLines.join('\n');
      promptBlocks.push(block);
      answerLines.push(block);

      syntheticChunks.push({
        id: `tabular_calc_${sheet.sheetIndex}`,
        text: block,
        pageNumber: sheet.sheetIndex,
        sectionOrPara: `Sheet: ${sheet.sheetName} (Exact Tabular Calculation)`,
        sourceFile: filename,
        sourceType: 'excel',
        sheetName: sheet.sheetName,
        rowRange:
          workingRows.length > 0
            ? `Rows ${workingRows[0].rowNumber}-${workingRows[workingRows.length - 1].rowNumber}`
            : 'Filtered Rows',
      });
    }
  }

  const hasExactComputation = promptBlocks.length > 0;
  const promptContext = hasExactComputation
    ? `--- VERIFIED TABULAR COMPUTATIONS & EXACT LOOKUP (COMPUTED ACROSS FULL SHEET DATA) ---\n${promptBlocks.join('\n\n')}`
    : '';

  return {
    isTabularQuery: hasExactComputation || isAggregationOrOverview || maxSheetScore > 0,
    hasExactComputation,
    promptContext,
    offlineGroundedAnswer:
      answerLines.length > 0
        ? `Exact findings & calculations from ${filename}:\n\n${answerLines.join('\n\n')}`
        : undefined,
    offlineCitations: Array.from(citationsSet),
    syntheticChunks,
  };
}
