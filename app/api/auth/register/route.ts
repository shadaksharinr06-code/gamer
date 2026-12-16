import { NextRequest, NextResponse } from 'next/server';
import { registerUser } from '@/lib/auth-store';
import { signSessionToken } from '@/lib/auth-crypto';
import { setSessionCookie } from '@/lib/auth-session';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { name = '', email = '', password = '' } = body || {};

    const user = await registerUser({
      name: String(name),
      email: String(email),
      password: String(password),
    });

    const token = signSessionToken({
      userId: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    });

    const res = NextResponse.json({ success: true, user }, { status: 201 });
    setSessionCookie(res, token);
    return res;
  } catch (err: any) {
    const msg = err?.message || 'Registration failed.';
    const status = msg.includes('already exists') ? 409 : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}
