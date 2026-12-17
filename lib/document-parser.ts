import pdf from 'pdf-parse';
import mammoth from 'mammoth';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const WordExtractor = require('word-extractor');
import { DocumentChunk, SourceType, TabularSheet } from './types';
import { parseSpreadsheet } from './spreadsheet-parser';

export interface StructuredParagraph {
  text: string;
  pageNumber: number;
  paragraphIndex: number;
  sectionHeading?: string;
}

export interface ParsedDocumentResult {
  sourceType: SourceType;
  fileType?: string;
  pages: { pageNumber: number; text: string; sectionName?: string }[];
  pageCount: number;
  totalCharacters: number;
  isScannedWarning: boolean;
  sheetNames?: string[];
  emptySheetNames?: string[];
  prechunkedChunks?: DocumentChunk[];
  structuredParagraphs?: StructuredParagraph[];
  tabularSheets?: TabularSheet[];
}

/**
 * Normalizes text extracted from PDF, DOCX, or TXT
 * Cleans excessive whitespace, fixes broken line hyphenations, and standardizes newlines.
 */
function cleanExtractedText(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/(\w+)-\n(\w+)/g, '$1$2') // Fix hyphenation at line breaks
    .replace(/[ \t]{2,}/g, ' ') // Collapse multiple horizontal spaces
    .replace(/\n{3,}/g, '\n\n') // Collapse excessive newlines
    .trim();
}

export async function parseDocument(
  buffer: Buffer,
  filename: string,
  mimeType?: string
): Promise<ParsedDocumentResult> {
  const extension = filename.split('.').pop()?.toLowerCase();

  if (
    extension === 'xlsx' ||
    extension === 'xls' ||
    extension === 'csv' ||
    mimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    mimeType === 'application/vnd.ms-excel' ||
    mimeType === 'text/csv' ||
    mimeType === 'application/csv'
  ) {
    const excelOut = parseSpreadsheet(buffer, filename, extension);
    return {
      sourceType: 'excel',
      fileType: extension || 'xlsx',
      pages:
        excelOut.pages.length > 0
          ? excelOut.pages
          : [{ pageNumber: 1, text: '' }],
      pageCount: excelOut.sheetNames.length || 1,
      totalCharacters: excelOut.totalCharacters,
      isScannedWarning: excelOut.isEmptyWorkbook,
      sheetNames: excelOut.sheetNames,
      emptySheetNames: excelOut.emptySheetNames,
      prechunkedChunks: excelOut.chunks,
      tabularSheets: excelOut.tabularSheets,
    };
  } else if (extension === 'pdf' || mimeType === 'application/pdf') {
    const res = await parsePDF(buffer);
    return { ...res, fileType: 'pdf' };
  } else if (
    extension === 'docx' ||
    mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ) {
    const res = await parseDOCX(buffer);
    return { ...res, fileType: 'docx' };
  } else if (extension === 'doc' || mimeType === 'application/msword') {
    const res = await parseDOC(buffer);
    return { ...res, fileType: 'doc' };
  } else if (extension === 'txt' || mimeType === 'text/plain') {
    const res = await parseTXT(buffer);
    return { ...res, fileType: 'txt' };
  } else {
    throw new Error(
      `Unsupported file type: .${extension}. Please upload PDF, DOC, DOCX, Excel (.xlsx, .xls, .csv), or TXT.`
    );
  }
}

async function parsePDF(buffer: Buffer): Promise<ParsedDocumentResult> {
  // Isolate bytes into a standalone Uint8Array to avoid Node Buffer slab-pool offset bugs in pdf-parse
  const pdfBytes = Uint8Array.from(buffer);
  const pages: { pageNumber: number; text: string }[] = [];

  const customPageRender = async (pageData: any) => {
    try {
      const renderOptions = {
        normalizeWhitespace: true,
        disableCombineTextItems: false,
      };

      const textContent = await pageData.getTextContent(renderOptions);
      if (!textContent || !Array.isArray(textContent.items)) {
        return '';
      }

      let lastY: number | null = null;
      let lastX: number | null = null;
      let lastWidth: number = 0;
      let pageText = '';

      for (const item of textContent.items) {
        if (!item || typeof item.str !== 'string') continue;
        const str = item.str;
        if (!str && str !== ' ') continue;

        const hasTransform = Array.isArray(item.transform) && item.transform.length >= 6;
        const currentX = hasTransform ? item.transform[4] : null;
        const currentY = hasTransform ? item.transform[5] : null;

        if (currentY !== null && lastY !== null && Math.abs(lastY - currentY) > 5) {
          // New line
          if (!pageText.endsWith('\n')) {
            pageText += '\n';
          }
        } else if (
          currentX !== null &&
          lastX !== null &&
          currentX > lastX + lastWidth + 2 &&
          !pageText.endsWith(' ') &&
          !pageText.endsWith('\n') &&
          !str.startsWith(' ')
        ) {
          // Spacing between words on same line
          pageText += ' ';
        } else if (
          pageText.length > 0 &&
          !pageText.endsWith(' ') &&
          !pageText.endsWith('\n') &&
          !str.startsWith(' ') &&
          !str.startsWith('.') &&
          !str.startsWith(',') &&
          !str.startsWith(':') &&
          !str.startsWith(';') &&
          !str.startsWith(')') &&
          !str.startsWith(']')
        ) {
          // Fallback word separator if items lack spacing
          pageText += ' ';
        }

        pageText += str;

        if (currentX !== null) lastX = currentX;
        if (currentY !== null) lastY = currentY;
        lastWidth = typeof item.width === 'number' ? item.width : str.length * 5;
      }

      const pageNum = pageData.pageNumber || (pages.length + 1);
      const cleaned = cleanExtractedText(pageText);

      if (cleaned.length > 0) {
        pages.push({
          pageNumber: pageNum,
          text: cleaned,
        });
      }

      return cleaned;
    } catch (err) {
      console.warn('Error in custom page render, returning empty for page:', err);
      return '';
    }
  };

  let numPages = 1;

  try {
    const pdfData = await pdf(pdfBytes as unknown as Buffer, {
      pagerender: customPageRender,
      max: 0,
    });
    numPages = pdfData.numpages || pages.length || 1;
  } catch (err) {
    console.warn('Custom PDF parsing failed, trying default pdf-parse:', err);
  }

  // If custom pagerender did not extract sufficient text, fallback to default pdf-parse
  if (pages.length === 0 || pages.reduce((acc, p) => acc + p.text.length, 0) < 50) {
    try {
      const defaultData = await pdf(pdfBytes as unknown as Buffer);
      const defaultText = cleanExtractedText(defaultData.text || '');
      numPages = defaultData.numpages || 1;

      if (defaultText.length > 0) {
        pages.length = 0; // Clear empty pages

        // Split text evenly across pages or by form-feed
        const formFeedParts = defaultText.split(/\f|\x0C/);
        if (formFeedParts.length > 1) {
          formFeedParts.forEach((part, idx) => {
            const cleanPart = cleanExtractedText(part);
            if (cleanPart) {
              pages.push({ pageNumber: idx + 1, text: cleanPart });
            }
          });
        } else {
          // Approximate pages by chunks of ~2000 characters
          const paragraphs = defaultText.split(/\n\s*\n/).filter((p) => p.trim().length > 0);
          let currPage = 1;
          let currBuf: string[] = [];
          let currLen = 0;

          for (const para of paragraphs) {
            if (currLen + para.length > 2500 && currBuf.length > 0) {
              pages.push({ pageNumber: currPage++, text: currBuf.join('\n\n') });
              currBuf = [para];
              currLen = para.length;
            } else {
              currBuf.push(para);
              currLen += para.length;
            }
          }
          if (currBuf.length > 0) {
            pages.push({ pageNumber: currPage, text: currBuf.join('\n\n') });
          }
        }
      }
    } catch (fallbackErr) {
      console.error('Default pdf-parse fallback also failed:', fallbackErr);
    }
  }

  // Sort pages by pageNumber
  pages.sort((a, b) => a.pageNumber - b.pageNumber);

  const totalChars = pages.reduce((acc, p) => acc + p.text.length, 0);
  const isScannedWarning = totalChars < 50;

  return {
    sourceType: 'pdf',
    pages: pages.length > 0 ? pages : [{ pageNumber: 1, text: '' }],
    pageCount: numPages,
    totalCharacters: totalChars,
    isScannedWarning,
  };
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)));
}

function stripHtmlTags(html: string): string {
  return decodeHtmlEntities(
    html.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function isLikelyHeadingText(text: string, isHeadingTag: boolean): boolean {
  if (isHeadingTag) return true;
  if (text.length === 0 || text.length > 85) return false;
  if (text.endsWith(':')) return true;
  // Short title-style line without sentence-ending punctuation
  if (!/[.!?]$/.test(text) && text.split(/\s+/).length <= 10) return true;
  return false;
}

function finalizeStructuredBlocks(
  rawItems: { text: string; isHeading: boolean }[]
): StructuredParagraph[] {
  const result: StructuredParagraph[] = [];
  let currentHeading: string | undefined;
  let pendingHeading: string | undefined;
  let currPage = 1;
  let currPageChars = 0;
  let paraIdx = 1;

  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    const clean = item.text.trim();
    if (!clean) continue;

    const hasNextBody = i < rawItems.length - 1;
    if (isLikelyHeadingText(clean, item.isHeading) && hasNextBody) {
      currentHeading = clean.replace(/:$/, '').trim();
      pendingHeading = clean;
      continue;
    }

    const fullText = pendingHeading ? `${pendingHeading}\n${clean}` : clean;
    pendingHeading = undefined;

    if (currPageChars + fullText.length > 2500 && currPageChars > 0) {
      currPage++;
      currPageChars = 0;
    }

    result.push({
      text: fullText,
      pageNumber: currPage,
      paragraphIndex: paraIdx++,
      sectionHeading: currentHeading,
    });
    currPageChars += fullText.length;
  }

  // Flush trailing heading if file ended on a heading
  if (pendingHeading) {
    result.push({
      text: pendingHeading,
      pageNumber: currPage,
      paragraphIndex: paraIdx,
      sectionHeading: currentHeading,
    });
  }

  return result;
}

/**
 * Extracts readable paragraphs, headings, and structured table rows from HTML (e.g. mammoth output),
 * attaching headings onto their body paragraphs so headings never become orphan label-only chunks.
 */
function extractParagraphsAndTablesFromHtml(html: string): {
  rawText: string;
  structuredParagraphs: StructuredParagraph[];
} {
  if (!html) return { rawText: '', structuredParagraphs: [] };

  // Match tables and leaf blocks (do NOT match outer <div> wrappers that would swallow inner <p>/<table>)
  const tokenRegex =
    /<table[\s\S]*?<\/table>|<(h[1-6]|p|li|blockquote)[^>]*>[\s\S]*?<\/\1>/gi;
  const matches = Array.from(html.matchAll(tokenRegex));

  if (matches.length === 0) {
    const fallback = cleanExtractedText(stripHtmlTags(html));
    const lines = fallback
      .split(/\n+/)
      .map((l) => ({ text: l.trim(), isHeading: false }))
      .filter((x) => x.text.length > 0);
    return {
      rawText: fallback,
      structuredParagraphs: finalizeStructuredBlocks(lines),
    };
  }

  const rawItems: { text: string; isHeading: boolean }[] = [];
  let tableCount = 0;

  for (const match of matches) {
    const block = match[0];
    const tag = (match[1] || '').toLowerCase();

    if (/^<table/i.test(block)) {
      tableCount++;
      const rowMatches = block.match(/<tr[\s\S]*?<\/tr>/gi) || [];
      const tableRows: string[][] = [];
      let firstRowHasTh = false;

      rowMatches.forEach((trHtml, rIdx) => {
        if (rIdx === 0 && /<th[\s>]/i.test(trHtml)) {
          firstRowHasTh = true;
        }
        const cellMatches = trHtml.match(/<t[hd][^>]*>[\s\S]*?<\/t[hd]>/gi) || [];
        const cells = cellMatches.map((c) => stripHtmlTags(c));
        if (cells.some((c) => c.length > 0)) {
          tableRows.push(cells);
        }
      });

      if (tableRows.length > 0) {
        const lines: string[] = [];
        const headerRow = tableRows[0];
        const useHeaders =
          tableRows.length > 1 &&
          headerRow.length >= 2 &&
          (firstRowHasTh || headerRow.every((h) => h.length > 0 && h.length < 60));

        if (useHeaders) {
          for (let r = 1; r < tableRows.length; r++) {
            const pairs = tableRows[r]
              .map((val, cIdx) => {
                const col = headerRow[cIdx] || `Col_${cIdx + 1}`;
                return val ? `${col}: ${val}` : null;
              })
              .filter(Boolean);
            if (pairs.length > 0) {
              lines.push(`Table ${tableCount} | Row ${r + 1} | ${pairs.join(' | ')}`);
            }
          }
        } else {
          tableRows.forEach((rowCells, rIdx) => {
            lines.push(`Table ${tableCount} | Row ${rIdx + 1} | ${rowCells.join(' | ')}`);
          });
        }
        if (lines.length > 0) {
          rawItems.push({ text: lines.join('\n'), isHeading: false });
        }
      }
    } else {
      const txt = stripHtmlTags(block);
      if (txt) {
        const isHeading = /^h[1-6]$/.test(tag);
        rawItems.push({ text: txt, isHeading });
      }
    }
  }

  const structuredParagraphs = finalizeStructuredBlocks(rawItems);
  const rawText = structuredParagraphs.map((p) => p.text).join('\n\n');
  return { rawText, structuredParagraphs };
}

function buildPagesFromStructuredParagraphs(
  paragraphs: StructuredParagraph[]
): { pageNumber: number; text: string; sectionName?: string }[] {
  const byPage = new Map<number, string[]>();
  for (const p of paragraphs) {
    if (!byPage.has(p.pageNumber)) byPage.set(p.pageNumber, []);
    byPage.get(p.pageNumber)!.push(p.text);
  }
  return Array.from(byPage.entries()).map(([pageNumber, parts]) => ({
    pageNumber,
    text: parts.join('\n\n'),
  }));
}

function paginateSections(
  sections: string[],
  charsPerPage: number
): { pageNumber: number; text: string; sectionName?: string }[] {
  const pages: { pageNumber: number; text: string; sectionName?: string }[] = [];
  let currentPage = 1;
  let currentBuffer: string[] = [];
  let currentLen = 0;

  for (const sec of sections) {
    if (currentLen + sec.length > charsPerPage && currentBuffer.length > 0) {
      pages.push({
        pageNumber: currentPage++,
        text: currentBuffer.join('\n\n'),
      });
      currentBuffer = [sec];
      currentLen = sec.length;
    } else {
      currentBuffer.push(sec);
      currentLen += sec.length;
    }
  }

  if (currentBuffer.length > 0) {
    pages.push({
      pageNumber: currentPage,
      text: currentBuffer.join('\n\n'),
    });
  }

  return pages;
}

async function parseDOCX(buffer: Buffer): Promise<ParsedDocumentResult> {
  let rawText = '';
  let structuredParagraphs: StructuredParagraph[] = [];

  try {
    const htmlRes = await mammoth.convertToHtml({ buffer });
    const extracted = extractParagraphsAndTablesFromHtml(htmlRes.value || '');
    rawText = extracted.rawText;
    structuredParagraphs = extracted.structuredParagraphs;
  } catch (err) {
    console.warn('mammoth HTML table extraction fallback to raw text:', err);
  }

  if (!rawText) {
    const result = await mammoth.extractRawText({ buffer });
    rawText = cleanExtractedText(result.value || '');
    const rawLines = rawText
      .split(/\n+/)
      .map((l) => ({ text: l.trim(), isHeading: false }))
      .filter((x) => x.text.length > 0);
    structuredParagraphs = finalizeStructuredBlocks(rawLines);
  }

  const pages =
    structuredParagraphs.length > 0
      ? buildPagesFromStructuredParagraphs(structuredParagraphs)
      : [{ pageNumber: 1, text: rawText }];
  const totalChars = rawText.length;

  return {
    sourceType: 'docx',
    pages,
    pageCount: pages.length || 1,
    totalCharacters: totalChars,
    isScannedWarning: totalChars < 30,
    structuredParagraphs,
  };
}

function extractTextFromRtf(rtf: string): string {
  return cleanExtractedText(
    rtf
      .replace(/\{\\\*[^}]*\}/g, '')
      .replace(/\\par[d]?/g, '\n\n')
      .replace(/\\tab/g, ' | ')
      .replace(/\\'[0-9a-f]{2}/gi, ' ')
      .replace(/\\[a-z]+-?\d* ?/gi, '')
      .replace(/[{}]/g, '')
  );
}

async function parseDOC(buffer: Buffer): Promise<ParsedDocumentResult> {
  const head = buffer.subarray(0, 64).toString('utf-8').trimStart();
  let rawText = '';
  let structuredParagraphs: StructuredParagraph[] = [];

  // Handle disguised ZIP/OOXML, RTF, or HTML saved with .doc extension
  if (buffer.length >= 2 && buffer[0] === 0x50 && buffer[1] === 0x4b) {
    const docxRes = await parseDOCX(buffer);
    return { ...docxRes, sourceType: 'doc' };
  } else if (head.startsWith('{\\rtf')) {
    rawText = extractTextFromRtf(buffer.toString('utf-8'));
  } else if (/^(?:<!doctype|<html|<\?xml)/i.test(head)) {
    const extracted = extractParagraphsAndTablesFromHtml(buffer.toString('utf-8'));
    rawText = extracted.rawText;
    structuredParagraphs = extracted.structuredParagraphs;
  } else {
    try {
      const extractor = new WordExtractor();
      const doc = await extractor.extract(buffer);
      const parts = [
        doc.getHeaders?.({ includeFooters: false }) || '',
        doc.getBody?.() || '',
        doc.getFootnotes?.() || '',
        doc.getEndnotes?.() || '',
      ]
        .map((s: string) =>
          // Preserve tab-delimited table rows and line-separated paragraphs from word-extractor
          s
            .replace(/\r\n/g, '\n')
            .replace(/\r/g, '\n')
            .split('\n')
            .map((line) =>
              line
                .split('\t')
                .map((cell) => cell.replace(/\s+/g, ' ').trim())
                .filter(Boolean)
                .join(' | ')
            )
            .filter(Boolean)
            .join('\n\n')
        )
        .filter((s: string) => s.length > 0);
      rawText = cleanExtractedText(parts.join('\n\n'));
    } catch (err) {
      console.warn('word-extractor failed, trying raw text fallback:', err);
      rawText = cleanExtractedText(buffer.toString('utf-8').replace(/[^\x20-\x7E\n\r\t]/g, ' '));
    }
  }

  if (structuredParagraphs.length === 0 && rawText) {
    const rawParas = rawText
      .split(/\n\s*\n/)
      .map((p) => ({ text: p.trim(), isHeading: false }))
      .filter((x) => x.text.length > 0);
    structuredParagraphs = finalizeStructuredBlocks(rawParas);
  }

  const pages =
    structuredParagraphs.length > 0
      ? buildPagesFromStructuredParagraphs(structuredParagraphs)
      : [{ pageNumber: 1, text: rawText }];
  const totalChars = rawText.length;

  return {
    sourceType: 'doc',
    pages,
    pageCount: pages.length || 1,
    totalCharacters: totalChars,
    isScannedWarning: totalChars < 30,
    structuredParagraphs,
  };
}

async function parseTXT(buffer: Buffer): Promise<ParsedDocumentResult> {
  const rawText = cleanExtractedText(buffer.toString('utf-8'));
  const sections = rawText.split(/\n\s*\n/).filter((s) => s.trim().length > 0);
  const pages = paginateSections(sections, 2000);
  const totalChars = rawText.length;

  return {
    sourceType: 'txt',
    pages: pages.length > 0 ? pages : [{ pageNumber: 1, text: rawText }],
    pageCount: pages.length || 1,
    totalCharacters: totalChars,
    isScannedWarning: totalChars < 20,
  };
}
