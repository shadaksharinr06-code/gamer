import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedSession } from '@/lib/auth-session';
import { getUserById } from '@/lib/auth-store';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const session = await getAuthenticatedSession(req);
  if (!session) {
    return NextResponse.json({ authenticated: false, user: null });
  }

  const stored = await getUserById(session.userId);
  return NextResponse.json({
    authenticated: true,
    user: stored || {
      id: session.userId,
      name: session.name,
      email: session.email,
      role: session.role,
      status: 'active',
      createdAt: new Date(session.iat * 1000).toISOString(),
      loginCount: 1,
      uploadCount: 0,
    },
  });
}
