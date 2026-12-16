import { NextRequest, NextResponse } from 'next/server';
import { executeDualRagQuery } from '@/lib/query-engine';
import { getAuthenticatedSession } from '@/lib/auth-session';

export async function POST(req: NextRequest) {
  try {
    const authSession = await getAuthenticatedSession(req);
    if (!authSession) {
      return NextResponse.json(
        { error: 'Authentication required. Please sign in to continue.' },
        { status: 401 }
      );
    }

    const body = await req.json();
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
    } = body;

    // Check for Vercel internal service binding: BACKEND_URL
    const backendUrl = process.env.BACKEND_URL;
    if (backendUrl) {
      try {
        const targetUrl = new URL('/api/query', backendUrl);
        const backendRes = await fetch(targetUrl.toString(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (backendRes.ok) {
          const data = await backendRes.json();
          return NextResponse.json(data);
        }
      } catch (proxyErr) {
        console.warn('Proxy to BACKEND_URL failed, falling back to local handler:', proxyErr);
      }
    }

    if (!query || typeof query !== 'string' || query.trim().length === 0) {
      return NextResponse.json({ error: 'Query cannot be empty.' }, { status: 400 });
    }

    if (!sessionId) {
      return NextResponse.json(
        { error: 'No active document session. Please upload a document first.' },
        { status: 400 }
      );
    }

    try {
      const { response, retrievedChunks } = await executeDualRagQuery({
        query,
        sessionId,
        apiKey,
        provider,
        chunks,
        filename,
        sourceType,
        sheetNames,
        tabularSheets,
      });

      return NextResponse.json({
        success: true,
        response,
        retrievedChunks,
      });
    } catch (err: any) {
      if (err?.message === 'SESSION_NOT_FOUND') {
        return NextResponse.json(
          { error: 'Session expired or document not found. Please re-upload.' },
          { status: 404 }
        );
      }
      throw err;
    }
  } catch (error: any) {
    console.error('Error in /api/query:', error);
    return NextResponse.json(
      { error: error?.message || 'Failed to process query' },
      { status: 500 }
    );
  }
}
