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
  return `Page ${chunk.pageNumber}, ${chunk.sectionOrPara}`;
}

function buildSupplementalOfflineInsight(
  query: string,
  filename: string,
  isSpreadsheet: boolean,
  foundInDoc: boolean
): string {
  if (isSpreadsheet) {
    if (!foundInDoc) {
      return `Supplemental AI Insight (beyond raw spreadsheet data): "${filename}" does not contain records directly matching "${query}". From a general analytics and operations perspective, answering questions like this typically involves cross-referencing additional business tables, verifying standardized KPI definitions, and tracking variance across reporting periods.`;
    }
    return `Supplemental AI Insight (beyond raw spreadsheet data): When interpreting spreadsheet metrics related to "${query}", analysts typically compare period-over-period growth rates, monitor outliers or margin concentration across categories, and validate data completeness (such as merged cells, missing entries, or unit consistency) before making operational decisions.`;
  }

  if (!foundInDoc) {
    return `Supplemental AI Insight (beyond the provided document): "${filename}" does not appear to reference "${query}". From a general industry perspective, topics relating to "${query}" involve standardized conventions, core operational frameworks, and risk-management principles across modern enterprise environments.`;
  }

  return `Supplemental AI Insight (beyond the provided document): Regarding "${query}", industry practice typically pairs documented findings with standardized governance controls, scalability reviews, and cross-functional validation against stakeholder requirements.`;
}

/**
 * Built-in extractive & analytical QA engine used when no external LLM API key is configured.
 * Synthesizes grounded facts (including exact tabular aggregations) with zero hallucination.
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
    return {
      document_grounded_answer: tabularAnalysis.offlineGroundedAnswer,
      citations: tabularAnalysis.offlineCitations || [],
      supplemental_knowledge_answer: buildSupplementalOfflineInsight(
        query,
        filename,
        true,
        true
      ),
    };
  }

  if (chunks.length === 0) {
    return {
      document_grounded_answer:
        'I cannot find this information in the provided documents.',
      citations: [],
      supplemental_knowledge_answer: buildSupplementalOfflineInsight(
        query,
        filename,
        isSpreadsheet,
        false
      ),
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
        if (s.length <= 12) return false;
        // Skip boilerplate column-list prefix lines on grouped Excel chunks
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
        // Refine row-level citation if the matched line starts with "Sheet: X | Row Y"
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
    if (chunks[0] && (chunks[0].score || 0) > 0.3) {
      const bestChunk = chunks[0];
      const citation = formatChunkCitation(bestChunk);
      return {
        document_grounded_answer: `According to ${filename} (${citation}):\n\n"${bestChunk.text}"`,
        citations: [citation],
        supplemental_knowledge_answer: buildSupplementalOfflineInsight(
          query,
          filename,
          isSpreadsheet,
          true
        ),
      };
    }

    return {
      document_grounded_answer:
        'I cannot find this information in the provided documents.',
      citations: [],
      supplemental_knowledge_answer: buildSupplementalOfflineInsight(
        query,
        filename,
        isSpreadsheet,
        false
      ),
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
  const groundedAnswer = `Direct findings extracted from ${filename}:\n\n${assembledPoints.join('\n\n')}`;

  return {
    document_grounded_answer: groundedAnswer,
    citations,
    supplemental_knowledge_answer: buildSupplementalOfflineInsight(
      query,
      filename,
      isSpreadsheet,
      true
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

  // Rehydrate from client payload if serverless container cold-started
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

  // 2. Retrieve top-6 relevant chunks via Hybrid BM25 + Vector Search
  const vectorChunks = await vectorStore.similaritySearch(
    sessionId,
    trimmedQuery,
    6,
    apiKey
  );

  // Prepend synthetic exact-computation chunks (if any) without exceeding clean inspector list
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
        const rawText = result.response.text();
        const parsed = JSON.parse(rawText);

        dualResponse = {
          document_grounded_answer:
            parsed.document_grounded_answer ||
            'I cannot find this information in the provided documents.',
          citations: Array.isArray(parsed.citations) ? parsed.citations : [],
          supplemental_knowledge_answer:
            parsed.supplemental_knowledge_answer ||
            'Supplemental AI Insight: No supplemental context available at this moment.',
        };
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

        const rawContent = completion.choices[0]?.message?.content || '{}';
        const parsed = JSON.parse(rawContent);

        dualResponse = {
          document_grounded_answer:
            parsed.document_grounded_answer ||
            'I cannot find this information in the provided documents.',
          citations: Array.isArray(parsed.citations) ? parsed.citations : [],
          supplemental_knowledge_answer:
            parsed.supplemental_knowledge_answer ||
            'Supplemental AI Insight: No supplemental context available at this moment.',
        };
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
