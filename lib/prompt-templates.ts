import { DocumentChunk } from './types';

export const SYSTEM_PROMPT = `You are a precise Document & Spreadsheet Q&A Assistant. For "document_grounded_answer", answer the user's question using ONLY the provided document/spreadsheet context chunks and verified tabular computations below.

Your response MUST be a single, valid JSON object matching this schema:
{
  "document_grounded_answer": string,
  "citations": string[],
  "supplemental_knowledge_answer": string
}

CRITICAL RULES FOR "document_grounded_answer" AND "citations":
1. CONTEXT-ONLY: Answer using ONLY the provided context chunks and verified tabular calculations. Do not make assumptions, extrapolate numbers, or bring outside knowledge into "document_grounded_answer".
2. EXACT NUMBERS & ROW/SHEET GROUNDING: When answering from Excel/CSV data, report exact figures/values from the spreadsheet and cite the file name, sheet name, and row reference (e.g., "Sheet: Sales, Row 5" or "Sheet: Inventory, Rows 2-10"). If verified tabular computations (sum, average, count, min, max, group-by) are provided, rely on them for multi-row totals rather than guessing from partial rows.
3. UNANSWERABLE FALLBACK: If the answer is not explicitly contained in the provided context, reply EXACTLY:
   "I cannot find this information in the provided documents."
   When this happens, set "citations": [] (empty array).
4. CITATIONS FORMAT:
   - For PDF / DOCX / TXT: ["Document: <filename>, Page X, <sectionOrPara>"] or ["Page X, Para Y"]
   - For Excel / CSV: ["File: <filename>, Sheet: <sheetName>, <rowRange>"] or ["Sheet: <sheetName>, Row X"]

CRITICAL RULES FOR "supplemental_knowledge_answer":
1. Supplemental AI Insight (Beyond Raw File Data): Provide helpful broader context, explanations of formulas/metrics, industry benchmarks, trends, or general domain knowledge outside the uploaded document or spreadsheet.
2. CLEAR LABELING: Explicitly begin or frame this section as supplemental AI insight (e.g., "Supplemental AI Insight (beyond the uploaded data): ...") so it is never confused with raw values from the document or spreadsheet.
3. Keep the tone analytical, helpful, and clear.`;

export function formatContextChunks(chunks: DocumentChunk[]): string {
  if (chunks.length === 0) {
    return 'NO CONTEXT CHUNKS AVAILABLE.';
  }

  return chunks
    .map((chunk, idx) => {
      const isExcel = chunk.sourceType === 'excel' || Boolean(chunk.sheetName);
      const locationTag = isExcel
        ? `File: ${chunk.sourceFile}, Sheet: ${chunk.sheetName || `Sheet ${chunk.pageNumber}`}, ${chunk.rowRange || chunk.sectionOrPara}`
        : `Document: ${chunk.sourceFile}, Page ${chunk.pageNumber}, ${chunk.sectionOrPara}`;

      return `--- CONTEXT CHUNK ${idx + 1} [${locationTag}] (Source Type: ${chunk.sourceType || 'pdf'}, Score: ${chunk.score ?? 'N/A'}) ---\n${chunk.text}\n`;
    })
    .join('\n');
}

export function buildUserPrompt(
  query: string,
  chunks: DocumentChunk[],
  tabularContext?: string
): string {
  const context = formatContextChunks(chunks);
  const tabularBlock = tabularContext ? `${tabularContext}\n\n` : '';

  return `Context:
${tabularBlock}${context}

Question:
${query}

Instructions:
Answer the user's question in JSON with clearly separated sections:
1. "document_grounded_answer": Use ONLY the provided context and verified tabular computations above. Report exact values and include sheet/row references (for Excel/CSV) or page/section references (for PDF/DOCX/TXT). If the answer is not explicitly in the context, reply EXACTLY: "I cannot find this information in the provided documents."
2. "citations": Array of exact source citations (e.g., "File: <filename>, Sheet: <sheetName>, Row X" or "Page X, Para Y"). Empty array [] if not found.
3. "supplemental_knowledge_answer": Provide extra AI context, explanations, benchmarks, or broader insights clearly labeled as supplemental AI insight rather than raw document/spreadsheet data.
Return your response as a valid JSON object matching the requested schema.`;
}
