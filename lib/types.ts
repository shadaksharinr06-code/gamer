export type SourceType = 'pdf' | 'doc' | 'docx' | 'txt' | 'excel';

export interface ChunkMetadata {
  source_file: string;
  file_type: string;
  page_or_sheet: string | number;
  chunk_index: number;
  section_heading?: string;
  paragraph_index?: number;
}

export interface TabularRow {
  rowNumber: number;
  values: Record<string, string | number | null>;
}

export interface SheetColumnStats {
  column: string;
  nonEmptyCount: number;
  numericCount: number;
  sum?: number;
  min?: number;
  max?: number;
  avg?: number;
  minRow?: number;
  maxRow?: number;
}

export interface TabularSheet {
  sheetName: string;
  sheetIndex: number;
  headers: string[];
  rows: TabularRow[];
  totalRows: number;
  columnStats?: SheetColumnStats[];
  truncated?: boolean;
}

export interface DocumentMetadata {
  id: string;
  name: string;
  size: number;
  type: string;
  sourceType?: SourceType;
  pageCount: number;
  sheetNames?: string[];
  chunkCount: number;
  uploadedAt: string;
  isScannedWarning?: boolean;
  status: 'idle' | 'uploading' | 'extracting' | 'embedding' | 'ready' | 'error';
  errorMessage?: string;
  chunks?: DocumentChunk[];
  tabularSheets?: TabularSheet[];
}

export interface DocumentChunk {
  id: string;
  text: string;
  pageNumber: number;
  sectionOrPara: string;
  sourceFile: string;
  sourceType?: SourceType;
  fileType?: string;
  sheetName?: string;
  rowRange?: string;
  rowStart?: number;
  rowEnd?: number;
  sectionHeading?: string;
  paragraphIndex?: number;
  chunkIndex?: number;
  metadata?: ChunkMetadata;
  embedding?: number[];
  score?: number;
}

export interface DualRAGResponse {
  found_in_file?: boolean;
  document_grounded_answer: string;
  citations: string[];
  supplemental_knowledge_answer: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  response?: DualRAGResponse;
  retrievedChunks?: DocumentChunk[];
  timestamp: string;
  isError?: boolean;
}

export interface UploadProgressEvent {
  step: 'extracting' | 'embedding' | 'ready' | 'error';
  progress: number;
  message: string;
}
