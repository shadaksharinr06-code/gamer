import OpenAI from 'openai';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { vectorStore } from './vector-store';
import { SYSTEM_PROMPT, buildUserPrompt } from './prompt-templates';
import { analyzeTabularQuery, TabularQueryAnalysis } from './tabular-qa';
import {
  DocumentChunk,
  DualRAGResponse,
  SourceType,
  TabularSheet,
} from './types';

function formatChunkCitation(chunk: DocumentChunk): string {
  const isExcel = chunk.sourceType === 'excel' || Boolean(chunk.sheetName);
  if (isExcel) {
    const sheetLabel = chunk.sheetName || `Sheet ${chunk.pageNumber}`;
    const rowLabel = chunk.rowRange || chunk.sectionOrPara;
    return `File: ${chunk.sourceFile}, Sheet: ${sheetLabel}, ${rowLabel}`;
  }
  return `Document: ${chunk.sourceFile}, Page ${chunk.pageNumber}, ${chunk.sectionOrPara}`;
}

function buildAiExplanationToUnderstand(
  query: string,
  groundedEvidence: string,
  isSpreadsheet: boolean
): string {
  const lower = `${query} ${groundedEvidence}`.toLowerCase();
  const hints: string[] = [];

  if (/\b(sum|total)\b/.test(lower)) {
    hints.push('The reported total aggregates all matching non-empty numeric entries across the cited rows rather than sampling only a subset.');
  }
  if (/\b(average|avg|mean)\b/.test(lower)) {
    hints.push('The average (arithmetic mean) equals the sum divided by the count of populated numeric records, which can shift if outliers are present.');
  }
  if (/\b(min|minimum|max|maximum|highest|lowest|range)\b/.test(lower)) {
    hints.push('Minimum and maximum bounds highlight extreme values (outliers or peak performers) in the dataset so you can spot variance quickly.');
  }
  if (/\b(table|row|sheet|column|revenue|margin|budget|stock|price|cost|salary|headcount)\b/.test(lower)) {
    hints.push('Each row pairs column headers with cell values so numeric KPIs remain tied to their category, date, or organizational unit.');
  }
  if (/\b(uptime|sla|latency|architecture|api|model|embedding|rag|compliance|risk)\b/.test(lower)) {
    hints.push('Technical and operational thresholds in documents typically define measurable service targets, system constraints, or governance guardrails.');
  }

  const contextLead = isSpreadsheet
    ? 'AI Explanation (To Understand This): In simple terms, these figures come directly from matching rows and columns in your uploaded spreadsheet.'
    : 'AI Explanation (To Understand This): In simple terms, the excerpt above states the direct terms, rules, or findings recorded in your uploaded file.';

  const details =
    hints.length > 0
      ? hints.slice(0, 2).join(' ')
      : `Practically, the concepts referenced for "${query}" connect how your file defines these facts to real-world execution, validation, and decision-making.`;

  return `${contextLead} ${details}`;
}

function buildGeneralAiInformation(query: string, filename: string): string {
  return `AI Information: While "${filename}" does not mention "${query}", here is general background: "${query}" refers to concepts outside the uploaded file's scope. In general practice, evaluating a question like this involves checking standard domain definitions, relevant benchmarks, and authoritative external references. (Configure an OpenAI or Gemini API key in LLM Settings for full generative AI answers to open-ended external questions.)`;
}

function isNotFoundText(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes('do not contain this information') ||
    lower.includes('does not contain this information') ||
    lower.includes('cannot find this information in the provided documents')
  );
}

/**
 * Built-in extractive & analytical QA engine used when no external LLM API key is configured.
 * Follows the exact two conditional behaviors:
 * 1. Found in file(s): "From Your File(s):" + citations AND "AI Explanation (To Understand This):".
 * 2. Not found in file(s): short missing-file notice AND "AI Information:".
 */
export function synthesizeOfflineAnswer(
  query: string,
  chunks: DocumentChunk[],
  filename: string,
  tabularAnalysis?: TabularQueryAnalysis,
  sourceType?: SourceType
): DualRAGResponse {
  const isSpreadsheet =
    sourceType === 'excel' ||
    chunks.some((c) => c.sourceType === 'excel' || Boolean(c.sheetName)) ||
    Boolean(tabularAnalysis?.isTabularQuery);

  if (
    tabularAnalysis?.hasExactComputation &&
    tabularAnalysis.offlineGroundedAnswer
  ) {
    const cleanBody = tabularAnalysis.offlineGroundedAnswer.replace(
      /^Exact findings & calculations from /i,
      'From Your File(s): Exact findings & calculations from '
    );
    return {
      found_in_file: true,
      document_grounded_answer: cleanBody.startsWith('From Your File(s):')
        ? cleanBody
        : `From Your File(s): ${cleanBody}`,
      citations: tabularAnalysis.offlineCitations || [],
      supplemental_knowledge_answer: buildAiExplanationToUnderstand(
        query,
        cleanBody,
        true
      ),
    };
  }

  if (chunks.length === 0) {
    return {
      found_in_file: false,
      document_grounded_answer:
        'The uploaded file(s) do not contain this information.',
      citations: [],
      supplemental_knowledge_answer: buildGeneralAiInformation(query, filename),
    };
  }

  const queryTerms = query
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2);

  const candidateSentences: {
    text: string;
    citation: string;
    score: number;
  }[] = [];

  for (const chunk of chunks) {
    const chunkCitation = formatChunkCitation(chunk);
    const rawSentences = chunk.text
      .split(/(?<=[.?!])\s+(?=[A-Z0-9])|\n+/)
      .map((s) => s.trim())
      .filter((s) => {
        if (s.length <= 10) return false;
        if (/^Sheet:\s+[^|]+\|\s*Columns:/i.test(s)) return false;
        return true;
      });

    for (const sent of rawSentences) {
      const sentLower = sent.toLowerCase();
      let matchCount = 0;

      for (const term of queryTerms) {
        if (sentLower.includes(term)) {
          matchCount += 1;
        }
      }

      if (matchCount > 0) {
        const density = matchCount / Math.max(1, queryTerms.length);
        let specificCitation = chunkCitation;
        const rowMatch = sent.match(/^Sheet:\s*([^|]+)\|\s*(Row\s+\d+)\s*\|/i);
        if (rowMatch) {
          specificCitation = `File: ${chunk.sourceFile}, Sheet: ${rowMatch[1].trim()}, ${rowMatch[2].trim()}`;
        }

        candidateSentences.push({
          text: sent,
          citation: specificCitation,
          score: (chunk.score || 0) * 0.5 + density * 0.5,
        });
      }
    }
  }

  candidateSentences.sort((a, b) => b.score - a.score);
  const topSentences = candidateSentences.slice(0, 5);

  if (topSentences.length === 0 || (topSentences[0]?.score || 0) < 0.1) {
    if (chunks[0] && (chunks[0].score || 0) > 0.35) {
      const bestChunk = chunks[0];
      const citation = formatChunkCitation(bestChunk);
      const grounded = `From Your File(s): According to ${filename} (${citation}):\n\n"${bestChunk.text}"`;
      return {
        found_in_file: true,
        document_grounded_answer: grounded,
        citations: [citation],
        supplemental_knowledge_answer: buildAiExplanationToUnderstand(
          query,
          bestChunk.text,
          isSpreadsheet
        ),
      };
    }

    return {
      found_in_file: false,
      document_grounded_answer:
        'The uploaded file(s) do not contain this information.',
      citations: [],
      supplemental_knowledge_answer: buildGeneralAiInformation(query, filename),
    };
  }

  const seenTexts = new Set<string>();
  const citationsSet = new Set<string>();
  const assembledPoints: string[] = [];

  for (const s of topSentences) {
    if (!seenTexts.has(s.text)) {
      seenTexts.add(s.text);
      citationsSet.add(s.citation);
      assembledPoints.push(`• "${s.text}" [${s.citation}]`);
    }
  }

  const citations = Array.from(citationsSet);
  const groundedAnswer = `From Your File(s): Direct findings from ${filename}:\n\n${assembledPoints.join('\n\n')}`;

  return {
    found_in_file: true,
    document_grounded_answer: groundedAnswer,
    citations,
    supplemental_knowledge_answer: buildAiExplanationToUnderstand(
      query,
      groundedAnswer,
      isSpreadsheet
    ),
  };
}

export interface ExecuteQueryParams {
  query: string;
  sessionId: string;
  apiKey?: string;
  provider?: 'openai' | 'gemini' | 'local';
  chunks?: DocumentChunk[];
  filename?: string;
  sourceType?: SourceType;
  sheetNames?: string[];
  tabularSheets?: TabularSheet[];
}

function normalizeLLMResponse(parsed: any): DualRAGResponse {
  const docAns =
    typeof parsed?.document_grounded_answer === 'string' &&
    parsed.document_grounded_answer.trim().length > 0
      ? parsed.document_grounded_answer.trim()
      : 'The uploaded file(s) do not contain this information.';
  const foundInFile =
    typeof parsed?.found_in_file === 'boolean'
      ? parsed.found_in_file
      : !isNotFoundText(docAns);

  return {
    found_in_file: foundInFile,
    document_grounded_answer: docAns,
    citations: foundInFile && Array.isArray(parsed?.citations) ? parsed.citations : [],
    supplemental_knowledge_answer:
      typeof parsed?.supplemental_knowledge_answer === 'string' &&
      parsed.supplemental_knowledge_answer.trim().length > 0
        ? parsed.supplemental_knowledge_answer.trim()
        : foundInFile
          ? 'AI Explanation (To Understand This): Review the cited section above for exact values and definitions.'
          : 'AI Information: Please check external documentation or provide additional context.',
  };
}

export async function executeDualRagQuery(params: ExecuteQueryParams): Promise<{
  response: DualRAGResponse;
  retrievedChunks: DocumentChunk[];
}> {
  const {
    query,
    sessionId,
    apiKey,
    provider = 'openai',
    chunks,
    filename,
    sourceType,
    sheetNames,
    tabularSheets,
  } = params;

  const trimmedQuery = query.trim();
  let session = vectorStore.getSession(sessionId);

  if (
    (!session || session.chunks.length === 0) &&
    chunks &&
    Array.isArray(chunks) &&
    chunks.length > 0
  ) {
    await vectorStore.storeDocumentChunks(
      sessionId,
      chunks,
      {
        filename: filename || 'Uploaded Document',
        pageCount: chunks[chunks.length - 1]?.pageNumber || 1,
        chunkCount: chunks.length,
        sourceType: sourceType || chunks[0]?.sourceType,
        sheetNames,
      },
      { apiKey, provider, tabularSheets }
    );
    session = vectorStore.getSession(sessionId);
  }

  if (!session || session.chunks.length === 0) {
    throw new Error('SESSION_NOT_FOUND');
  }

  // 1. Run deterministic tabular analysis if spreadsheet data exists
  const activeTabularSheets = session.tabularSheets || tabularSheets;
  const tabularAnalysis = analyzeTabularQuery(
    trimmedQuery,
    activeTabularSheets,
    session.metadata.filename
  );

  // 2. Always run retrieval and pass chunks (even if empty or low relevance) to the LLM
  const vectorChunks = await vectorStore.similaritySearch(
    sessionId,
    trimmedQuery,
    6,
    apiKey
  );

  const retrievedChunks =
    tabularAnalysis.syntheticChunks.length > 0
      ? [...tabularAnalysis.syntheticChunks, ...vectorChunks].slice(0, 8)
      : vectorChunks;

  const activeApiKey =
    apiKey ||
    session.apiKey ||
    process.env.OPENAI_API_KEY ||
    process.env.GEMINI_API_KEY;
  const isGemini =
    provider === 'gemini' ||
    Boolean(activeApiKey && activeApiKey.startsWith('AIza'));

  let dualResponse: DualRAGResponse;

  if (activeApiKey) {
    // Always pass retrieved chunks (or empty context) to the LLM; never short-circuit
    const userPrompt = buildUserPrompt(
      trimmedQuery,
      vectorChunks,
      tabularAnalysis.promptContext || undefined
    );

    if (isGemini) {
      try {
        const genAI = new GoogleGenerativeAI(activeApiKey);
        const model = genAI.getGenerativeModel({
          model: 'gemini-1.5-flash',
          generationConfig: {
            responseMimeType: 'application/json',
            temperature: 0.1,
          },
          systemInstruction: SYSTEM_PROMPT,
        });

        const result = await model.generateContent(userPrompt);
        const parsed = JSON.parse(result.response.text());
        dualResponse = normalizeLLMResponse(parsed);
      } catch (geminiErr: any) {
        console.warn(
          'Gemini inference failed, falling back to offline synthesizer:',
          geminiErr
        );
        dualResponse = synthesizeOfflineAnswer(
          trimmedQuery,
          vectorChunks,
          session.metadata.filename,
          tabularAnalysis,
          session.metadata.sourceType
        );
      }
    } else {
      try {
        const openai = new OpenAI({ apiKey: activeApiKey });
        const completion = await openai.chat.completions.create({
          model: 'gpt-4o',
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: userPrompt },
          ],
          response_format: { type: 'json_object' },
          temperature: 0.1,
        });

        const parsed = JSON.parse(completion.choices[0]?.message?.content || '{}');
        dualResponse = normalizeLLMResponse(parsed);
      } catch (openAiErr: any) {
        console.warn(
          'OpenAI inference failed, falling back to offline synthesizer:',
          openAiErr
        );
        dualResponse = synthesizeOfflineAnswer(
          trimmedQuery,
          vectorChunks,
          session.metadata.filename,
          tabularAnalysis,
          session.metadata.sourceType
        );
      }
    }
  } else {
    dualResponse = synthesizeOfflineAnswer(
      trimmedQuery,
      vectorChunks,
      session.metadata.filename,
      tabularAnalysis,
      session.metadata.sourceType
    );
  }

  return {
    response: dualResponse,
    retrievedChunks,
  };
}
