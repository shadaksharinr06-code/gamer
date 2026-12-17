import { DocumentChunk, SourceType } from './types';
import type { ParsedDocumentResult } from './document-parser';

export interface SplitOptions {
  chunkSize?: number;
  chunkOverlap?: number;
}

export class RecursiveTextSplitter {
  private chunkSize: number;
  private chunkOverlap: number;
  private separators: string[];

  constructor(options: SplitOptions = {}) {
    this.chunkSize = options.chunkSize ?? 1000;
    this.chunkOverlap = options.chunkOverlap ?? 150;
    this.separators = ['\n\n', '\n', '. ', ' ', ''];
  }

  public splitText(text: string): string[] {
    return this.split(text, this.separators);
  }

  private split(text: string, separators: string[]): string[] {
    const finalChunks: string[] = [];
    let separator = separators[separators.length - 1];
    let newSeparators: string[] = [];

    for (let i = 0; i < separators.length; i++) {
      const s = separators[i];
      if (s === '') {
        separator = s;
        break;
      }
      if (text.includes(s)) {
        separator = s;
        newSeparators = separators.slice(i + 1);
        break;
      }
    }

    const splits = separator ? text.split(separator) : Array.from(text);
    let currentDoc: string[] = [];
    let currentLen = 0;

    for (const piece of splits) {
      const pieceLen = piece.length;
      if (currentLen + pieceLen + (currentDoc.length > 0 ? separator.length : 0) <= this.chunkSize) {
        currentDoc.push(piece);
        currentLen += pieceLen + (currentDoc.length > 1 ? separator.length : 0);
      } else {
        if (currentDoc.length > 0) {
          const docStr = currentDoc.join(separator).trim();
          if (docStr.length > 0) {
            finalChunks.push(docStr);
          }
          // Handle overlap
          while (currentLen > this.chunkOverlap && currentDoc.length > 0) {
            const popped = currentDoc.shift();
            if (popped) {
              currentLen -= popped.length + (currentDoc.length > 0 ? separator.length : 0);
            }
          }
        }

        if (pieceLen > this.chunkSize && newSeparators.length > 0) {
          const subChunks = this.split(piece, newSeparators);
          finalChunks.push(...subChunks);
        } else {
          currentDoc.push(piece);
          currentLen += pieceLen;
        }
      }
    }

    if (currentDoc.length > 0) {
      const remaining = currentDoc.join(separator).trim();
      if (remaining.length > 0) {
        finalChunks.push(remaining);
      }
    }

    return finalChunks;
  }

  public createChunksFromParsedResult(
    parsed: ParsedDocumentResult,
    filename: string
  ): DocumentChunk[] {
    const fileType = parsed.fileType || parsed.sourceType || 'pdf';
    let rawChunks: DocumentChunk[];

    if (parsed.prechunkedChunks && parsed.prechunkedChunks.length > 0) {
      rawChunks = parsed.prechunkedChunks;
    } else if (parsed.structuredParagraphs && parsed.structuredParagraphs.length > 0) {
      rawChunks = this.createChunksFromStructuredParagraphs(
        parsed.structuredParagraphs,
        filename,
        parsed.sourceType,
        fileType
      );
    } else {
      rawChunks = this.createChunksFromPages(
        parsed.pages,
        filename,
        parsed.sourceType,
        fileType
      );
    }

    return rawChunks.map((chk, idx) => ({
      ...chk,
      sourceType: chk.sourceType || parsed.sourceType,
      fileType: chk.fileType || fileType,
      chunkIndex: idx,
      metadata: {
        source_file: chk.sourceFile,
        file_type: chk.fileType || fileType,
        page_or_sheet: chk.sheetName || chk.pageNumber,
        chunk_index: idx,
        ...(chk.sectionHeading ? { section_heading: chk.sectionHeading } : {}),
        ...(chk.paragraphIndex !== undefined
          ? { paragraph_index: chk.paragraphIndex }
          : {}),
      },
    }));
  }

  public createChunksFromStructuredParagraphs(
    paragraphs: {
      text: string;
      pageNumber: number;
      paragraphIndex: number;
      sectionHeading?: string;
    }[],
    filename: string,
    sourceType: SourceType = 'docx',
    fileType?: string
  ): DocumentChunk[] {
    const resolvedFileType = fileType || sourceType;
    const chunks: DocumentChunk[] = [];
    let chunkCounter = 1;

    for (const para of paragraphs) {
      const trimmedPara = para.text.trim();
      if (!trimmedPara) continue;

      const baseSectionLabel = para.sectionHeading
        ? `Section: ${para.sectionHeading}, Para ${para.paragraphIndex}`
        : `Para ${para.paragraphIndex}`;

      if (trimmedPara.length <= this.chunkSize) {
        const idx = chunkCounter - 1;
        chunks.push({
          id: `chk_${chunkCounter++}`,
          text: trimmedPara,
          pageNumber: para.pageNumber,
          sectionOrPara: baseSectionLabel,
          sourceFile: filename,
          sourceType,
          fileType: resolvedFileType,
          sectionHeading: para.sectionHeading,
          paragraphIndex: para.paragraphIndex,
          chunkIndex: idx,
        });
      } else {
        const subPieces = this.splitText(trimmedPara);
        for (let sIdx = 0; sIdx < subPieces.length; sIdx++) {
          const idx = chunkCounter - 1;
          const pieceText =
            sIdx > 0 && para.sectionHeading && !subPieces[sIdx].startsWith(para.sectionHeading)
              ? `${para.sectionHeading} (cont.)\n${subPieces[sIdx]}`
              : subPieces[sIdx];
          chunks.push({
            id: `chk_${chunkCounter++}`,
            text: pieceText,
            pageNumber: para.pageNumber,
            sectionOrPara: `${baseSectionLabel} (Part ${sIdx + 1})`,
            sourceFile: filename,
            sourceType,
            fileType: resolvedFileType,
            sectionHeading: para.sectionHeading,
            paragraphIndex: para.paragraphIndex,
            chunkIndex: idx,
          });
        }
      }
    }

    return chunks;
  }

  public createChunksFromPages(
    pages: { pageNumber: number; text: string; sectionName?: string }[],
    filename: string,
    sourceType: SourceType = 'pdf',
    fileType?: string
  ): DocumentChunk[] {
    const resolvedFileType = fileType || sourceType;
    const chunks: DocumentChunk[] = [];
    let chunkCounter = 1;

    for (const page of pages) {
      const rawText = page.text.trim();
      if (!rawText) continue;

      const paragraphs = rawText.split(/\n\s*\n/);
      let paraCounter = 1;

      for (const para of paragraphs) {
        const trimmedPara = para.trim();
        if (!trimmedPara) continue;

        if (trimmedPara.length <= this.chunkSize) {
          const idx = chunkCounter - 1;
          chunks.push({
            id: `chk_${chunkCounter++}`,
            text: trimmedPara,
            pageNumber: page.pageNumber,
            sectionOrPara: page.sectionName || `Para ${paraCounter++}`,
            sourceFile: filename,
            sourceType,
            fileType: resolvedFileType,
            chunkIndex: idx,
            metadata: {
              source_file: filename,
              file_type: resolvedFileType,
              page_or_sheet: page.pageNumber,
              chunk_index: idx,
            },
          });
        } else {
          const subPieces = this.splitText(trimmedPara);
          for (let sIdx = 0; sIdx < subPieces.length; sIdx++) {
            const idx = chunkCounter - 1;
            chunks.push({
              id: `chk_${chunkCounter++}`,
              text: subPieces[sIdx],
              pageNumber: page.pageNumber,
              sectionOrPara: `${page.sectionName || `Para ${paraCounter}`} (Part ${sIdx + 1})`,
              sourceFile: filename,
              sourceType,
              fileType: resolvedFileType,
              chunkIndex: idx,
              metadata: {
                source_file: filename,
                file_type: resolvedFileType,
                page_or_sheet: page.pageNumber,
                chunk_index: idx,
              },
            });
          }
          paraCounter++;
        }
      }
    }

    return chunks;
  }
}
