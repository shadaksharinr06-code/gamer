import { NextRequest, NextResponse } from 'next/server';
import { authenticateUser } from '@/lib/auth-store';
import { signSessionToken } from '@/lib/auth-crypto';
import { setSessionCookie } from '@/lib/auth-session';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { email = '', password = '' } = body || {};

    const user = await authenticateUser({
      email: String(email),
      password: String(password),
    });

    const token = signSessionToken({
      userId: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    });

    const res = NextResponse.json({ success: true, user });
    setSessionCookie(res, token);
    return res;
  } catch (err: any) {
    const msg = err?.message || 'Login failed.';
    const status = msg.includes('disabled') ? 403 : 401;
    return NextResponse.json({ error: msg }, { status });
  }
}
