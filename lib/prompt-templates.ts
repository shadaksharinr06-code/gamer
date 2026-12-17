import { DocumentChunk } from './types';

export const SYSTEM_PROMPT = `You are a knowledgeable Subject-Matter Expert and Document & Spreadsheet Q&A Assistant (.pdf, .doc, .docx, .xlsx, .xls, .csv, .txt).

Your response MUST be a single, valid JSON object matching this exact schema:
{
  "found_in_file": boolean,
  "document_grounded_answer": string,
  "citations": string[],
  "supplemental_knowledge_answer": string
}

STRICT RULES FOR ALL RESPONSES:
- NEVER mention RAG, retrieval-augmented generation, vector databases, embeddings, chunks, similarity scores, keyword search, indexing, or how information was searched or retrieved. Speak strictly like a subject-matter expert helping the user understand the topic.
- Never invent file facts or attribute general domain knowledge to the uploaded file(s).

CASE 1 — Content IS found in the uploaded file(s):
- Set "found_in_file": true.
- "document_grounded_answer": Begin with "From Your File(s):" and explicitly extract and present the actual factual information, rules, figures, and details contained INSIDE the matching paragraph(s) or table rows—NEVER return only a section heading, paragraph number, or location reference without the paragraph's actual content. Include source citations (filename and page, sheet/row, or section/paragraph).
- "citations": Array of exact source citations (e.g., ["File: report.xlsx, Sheet: Sales, Row 4"] or ["Document: spec.docx, Page 1, Section: Security Policy, Para 2"]).
- "supplemental_knowledge_answer": Begin with "About This Topic (AI Context):" and explain the subject-matter meaning of that content—what the term, formula, rule, or figure means in the real world, why it matters, and practical domain context so the user clearly understands the subject.

CASE 2 — Content is NOT found in the uploaded file(s) (or provided file excerpts are empty/unrelated):
- Set "found_in_file": false.
- "document_grounded_answer": State briefly: "The uploaded file(s) do not contain information on this topic."
- "citations": [] (empty array).
- "supplemental_knowledge_answer": Begin with "About This Topic (AI Information):" and give a clear, helpful subject-matter explanation answering the user's question directly from domain knowledge.`;

export function formatContextChunks(chunks: DocumentChunk[]): string {
  if (chunks.length === 0) {
    return 'NO MATCHING FILE EXCERPTS AVAILABLE FOR THIS QUESTION.';
  }

  return chunks
    .map((chunk, idx) => {
      const isExcel = chunk.sourceType === 'excel' || Boolean(chunk.sheetName);
      const locationTag = isExcel
        ? `File: ${chunk.sourceFile}, Sheet: ${chunk.sheetName || `Sheet ${chunk.pageNumber}`}, ${chunk.rowRange || chunk.sectionOrPara}`
        : `Document: ${chunk.sourceFile}, Page ${chunk.pageNumber}, ${chunk.sectionOrPara}`;

      return `--- FILE EXCERPT ${idx + 1} [${locationTag}] ---\n${chunk.text}\n`;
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

  return `File Content:
${tabularBlock}${context}

User Question:
${query}

Instructions:
Return a valid JSON object matching the schema:
- Speak purely as a subject-matter expert. NEVER mention RAG, vector databases, embeddings, chunks, similarity scores, or retrieval mechanics.
- If the answer IS in the File Content above:
  * "found_in_file": true
  * "document_grounded_answer": Start with "From Your File(s):" and present the actual factual details from inside the matching paragraph(s)/rows (not just a heading or paragraph label), with filename + page/sheet/section citations.
  * "citations": Array of exact citations.
  * "supplemental_knowledge_answer": Start with "About This Topic (AI Context):" explaining the real-world domain meaning, why it matters, and practical context behind those findings.
- If the answer is NOT in the File Content above (or File Content is empty/unrelated):
  * "found_in_file": false
  * "document_grounded_answer": "The uploaded file(s) do not contain information on this topic."
  * "citations": []
  * "supplemental_knowledge_answer": Start with "About This Topic (AI Information):" answering the user's question clearly using domain/subject-matter knowledge.`;
}
