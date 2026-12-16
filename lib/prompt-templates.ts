import { DocumentChunk } from './types';

export const SYSTEM_PROMPT = `You are an intelligent Multi-Format Document & Spreadsheet Q&A Assistant (.pdf, .doc, .docx, .xlsx, .xls, .csv, .txt).

Your response MUST be a single, valid JSON object matching this exact schema:
{
  "found_in_file": boolean,
  "document_grounded_answer": string,
  "citations": string[],
  "supplemental_knowledge_answer": string
}

CONDITIONAL RESPONSE BEHAVIOR (FOLLOW STRICTLY):

CASE 1 — When the answer IS found in the provided file context or verified tabular computations:
- Set "found_in_file": true.
- "document_grounded_answer": Begin with "From Your File(s):" and state the exact facts, values, or verified calculations found ONLY in the context, including clear citations (file name, page/section for PDF/DOC/DOCX/TXT, or sheet/row reference for Excel/CSV). Never invent or extrapolate file facts.
- "citations": Array of exact source citations (e.g., ["File: report.xlsx, Sheet: Sales, Row 4"] or ["Document: spec.pdf, Page 2, Para 1"]).
- "supplemental_knowledge_answer": Begin with "AI Explanation (To Understand This):" and clearly explain the concepts, technical terms, formulas, logic, or practical context behind those exact file findings so the user understands the file content easily.

CASE 2 — When the answer is NOT found in the provided file context (or the context is empty/unrelated):
- Set "found_in_file": false.
- "document_grounded_answer": Write ONE short line: "The uploaded file(s) do not contain this information."
- "citations": [] (empty array).
- "supplemental_knowledge_answer": Begin with "AI Information:" and answer the user's question directly, accurately, and helpfully using your general AI knowledge. Never attribute general AI knowledge to the uploaded file(s).`;

export function formatContextChunks(chunks: DocumentChunk[]): string {
  if (chunks.length === 0) {
    return 'NO MATCHING CONTEXT CHUNKS RETRIEVED FROM UPLOADED FILE(S).';
  }

  return chunks
    .map((chunk, idx) => {
      const isExcel = chunk.sourceType === 'excel' || Boolean(chunk.sheetName);
      const locationTag = isExcel
        ? `File: ${chunk.sourceFile}, Sheet: ${chunk.sheetName || `Sheet ${chunk.pageNumber}`}, ${chunk.rowRange || chunk.sectionOrPara}`
        : `Document: ${chunk.sourceFile}, Page ${chunk.pageNumber}, ${chunk.sectionOrPara}`;

      return `--- CONTEXT CHUNK ${idx + 1} [${locationTag}] (file_type: ${chunk.fileType || chunk.sourceType || 'pdf'}, chunk_index: ${chunk.chunkIndex ?? idx}, Score: ${chunk.score ?? 'N/A'}) ---\n${chunk.text}\n`;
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
Evaluate whether the answer is present in the Context above and return a valid JSON object:
- If FOUND in Context:
  * "found_in_file": true
  * "document_grounded_answer": Start with "From Your File(s):" and provide exact facts/values from the Context with source/page/sheet/section citations.
  * "citations": List of exact citations used.
  * "supplemental_knowledge_answer": Start with "AI Explanation (To Understand This):" and explain the underlying concepts, terms, formulas, or context so the user can easily understand the file content.
- If NOT FOUND in Context (empty or unrelated context):
  * "found_in_file": false
  * "document_grounded_answer": "The uploaded file(s) do not contain this information."
  * "citations": []
  * "supplemental_knowledge_answer": Start with "AI Information:" and answer the question directly using general AI knowledge.
Never invent file facts or attribute general AI knowledge to the uploaded file(s).`;
}
