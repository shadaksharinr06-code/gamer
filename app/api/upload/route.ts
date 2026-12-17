import { NextRequest, NextResponse } from 'next/server';
import { parseDocument } from '@/lib/document-parser';
import { RecursiveTextSplitter } from '@/lib/text-splitter';
import { vectorStore } from '@/lib/vector-store';
import { DocumentMetadata } from '@/lib/types';
import { getAuthenticatedSession } from '@/lib/auth-session';
import { recordUploadActivity } from '@/lib/auth-store';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const MAX_FILE_SIZE = 25 * 1024 * 1024; // 25 MB

export async function POST(req: NextRequest) {
  try {
    const authSession = await getAuthenticatedSession(req);
    if (!authSession) {
      return NextResponse.json(
        { error: 'Authentication required. Please sign in to upload files.' },
        { status: 401 }
      );
    }

    const formData = await req.formData();
    const file = formData.get('file') as File | null;
    const sessionId = (formData.get('sessionId') as string) || `sess_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    // Check for Vercel internal service binding: BACKEND_URL
    const backendUrl = process.env.BACKEND_URL;
    if (backendUrl) {
      try {
        const targetUrl = new URL('/api/upload', backendUrl);
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 6000);
        const backendRes = await fetch(targetUrl.toString(), {
          method: 'POST',
          body: formData,
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        if (backendRes.ok) {
          const data = await backendRes.json();
          return NextResponse.json(data);
        }
      } catch (proxyErr) {
        console.warn('Proxy to BACKEND_URL timed out or failed, falling back to local handler:', proxyErr);
      }
    }

    if (!file) {
      return NextResponse.json({ error: 'No file uploaded' }, { status: 400 });
    }

    if (file.size > MAX_FILE_SIZE) {
      return NextResponse.json(
        { error: 'File size exceeds maximum limit of 25MB' },
        { status: 413 }
      );
    }

    const filename = file.name;
    const mimeType = file.type;
    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // 1. Parse document text, pages, or spreadsheet sheets
    const parseResult = await parseDocument(buffer, filename, mimeType);

    // 2. Split into chunks (chunk_size=1000, chunk_overlap=150) or use structured row-group chunks
    const splitter = new RecursiveTextSplitter({ chunkSize: 1000, chunkOverlap: 150 });
    const chunks = splitter.createChunksFromParsedResult(parseResult, filename);

    if (chunks.length === 0) {
      const emptyMsg =
        parseResult.sourceType === 'excel'
          ? 'The uploaded spreadsheet contains no readable rows or populated cells.'
          : 'Could not extract readable text from document. If this is a scanned PDF image, OCR is required.';
      return NextResponse.json({ error: emptyMsg }, { status: 422 });
    }

    const apiKey = (formData.get('apiKey') as string) || undefined;
    const provider = (formData.get('provider') as any) || undefined;

    // 3. Store in vector store with embeddings, BM25 index, & tabular sheets
    await vectorStore.storeDocumentChunks(
      sessionId,
      chunks,
      {
        filename,
        pageCount: parseResult.pageCount,
        chunkCount: chunks.length,
        sourceType: parseResult.sourceType,
        sheetNames: parseResult.sheetNames,
      },
      {
        apiKey,
        provider,
        tabularSheets: parseResult.tabularSheets,
      }
    );

    // Keep client-side rehydration payload within Vercel's 4.5MB limit
    let clientTabularSheets = parseResult.tabularSheets;
    if (clientTabularSheets && clientTabularSheets.length > 0) {
      const approxRows = clientTabularSheets.reduce((acc, s) => acc + s.rows.length, 0);
      if (approxRows > 1500) {
        clientTabularSheets = clientTabularSheets.map((s) => ({
          ...s,
          rows: s.rows.slice(0, Math.min(s.rows.length, 500)),
          truncated: true,
        }));
      }
    }

    const metadata: DocumentMetadata = {
      id: sessionId,
      name: filename,
      size: file.size,
      type: mimeType || 'application/octet-stream',
      sourceType: parseResult.sourceType,
      pageCount: parseResult.pageCount,
      sheetNames: parseResult.sheetNames,
      chunkCount: chunks.length,
      uploadedAt: new Date().toISOString(),
      isScannedWarning: parseResult.isScannedWarning,
      status: 'ready',
      chunks: chunks.map((c) => ({
        id: c.id,
        text: c.text,
        pageNumber: c.pageNumber,
        sectionOrPara: c.sectionOrPara,
        sourceFile: c.sourceFile,
        sourceType: c.sourceType,
        fileType: c.fileType,
        sheetName: c.sheetName,
        rowRange: c.rowRange,
        rowStart: c.rowStart,
        rowEnd: c.rowEnd,
        sectionHeading: c.sectionHeading,
        paragraphIndex: c.paragraphIndex,
        chunkIndex: c.chunkIndex,
        metadata: c.metadata,
      })),
      tabularSheets: clientTabularSheets,
    };

    try {
      await recordUploadActivity({
        userId: authSession.userId,
        userEmail: authSession.email,
        userName: authSession.name,
        filename,
        fileType: parseResult.fileType || parseResult.sourceType,
      });
    } catch (logErr) {
      console.warn('Could not log upload activity:', logErr);
    }

    return NextResponse.json({
      success: true,
      sessionId,
      metadata,
    });
  } catch (error: any) {
    console.error('Error in /api/upload:', error);
    return NextResponse.json(
      { error: error?.message || 'Failed to process document' },
      { status: 500 }
    );
  }
}
