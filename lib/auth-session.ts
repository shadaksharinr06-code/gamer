import { NextRequest, NextResponse } from 'next/server';
import { verifySessionToken } from './auth-crypto';
import { getUserById } from './auth-store';
import { SessionPayload } from './auth-types';

export const SESSION_COOKIE_NAME = 'docudual_session';

export function extractCookieValue(
  cookieHeader: string | null,
  cookieName: string
): string | undefined {
  if (!cookieHeader) return undefined;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const [rawKey, ...rawValParts] = part.trim().split('=');
    if (rawKey === cookieName) {
      return decodeURIComponent(rawValParts.join('='));
    }
  }
  return undefined;
}

export async function getAuthenticatedSession(
  req: NextRequest
): Promise<SessionPayload | null> {
  const cookieToken =
    req.cookies.get(SESSION_COOKIE_NAME)?.value ||
    extractCookieValue(req.headers.get('cookie'), SESSION_COOKIE_NAME);

  const payload = verifySessionToken(cookieToken);
  if (!payload) return null;

  // Check if user exists in store and is not disabled
  const storedUser = await getUserById(payload.userId);
  if (storedUser && storedUser.status === 'disabled') {
    return null;
  }

  return payload;
}

export function setSessionCookie(res: NextResponse, token: string): void {
  res.cookies.set(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 60 * 60 * 24 * 7, // 7 days
  });
}

export function clearSessionCookie(res: NextResponse): void {
  res.cookies.set(SESSION_COOKIE_NAME, '', {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 0,
  });
}
