import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedSession } from '@/lib/auth-session';
import {
  deleteUserByAdmin,
  listUsersAndActivity,
  updateUserByAdmin,
} from '@/lib/auth-store';

export const dynamic = 'force-dynamic';

async function requireAdmin(req: NextRequest) {
  const session = await getAuthenticatedSession(req);
  if (!session) {
    return {
      error: NextResponse.json({ error: 'Authentication required.' }, { status: 401 }),
    };
  }
  if (session.role !== 'admin') {
    return {
      error: NextResponse.json(
        { error: 'Forbidden: Administrator access required.' },
        { status: 403 }
      ),
    };
  }
  return { session };
}

export async function GET(req: NextRequest) {
  const gate = await requireAdmin(req);
  if (gate.error) return gate.error;

  const data = await listUsersAndActivity();
  const totalUsers = data.users.length;
  const activeUsers = data.users.filter((u) => u.status === 'active').length;
  const totalLogins = data.users.reduce((acc, u) => acc + (u.loginCount || 0), 0);
  const totalUploads = data.users.reduce((acc, u) => acc + (u.uploadCount || 0), 0);

  return NextResponse.json({
    success: true,
    stats: { totalUsers, activeUsers, totalLogins, totalUploads },
    users: data.users,
    activityLogs: data.activityLogs,
    storageMode: data.storageMode,
  });
}

export async function PATCH(req: NextRequest) {
  const gate = await requireAdmin(req);
  if (gate.error) return gate.error;

  try {
    const body = await req.json();
    const { userId, status, role } = body || {};
    if (!userId) {
      return NextResponse.json({ error: 'userId is required.' }, { status: 400 });
    }
    const updated = await updateUserByAdmin(gate.session!.userId, String(userId), {
      status,
      role,
    });
    return NextResponse.json({ success: true, user: updated });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || 'Failed to update user.' },
      { status: 400 }
    );
  }
}

export async function DELETE(req: NextRequest) {
  const gate = await requireAdmin(req);
  if (gate.error) return gate.error;

  try {
    const { searchParams } = new URL(req.url);
    const userId = searchParams.get('id');
    if (!userId) {
      return NextResponse.json({ error: 'User id is required.' }, { status: 400 });
    }
    await deleteUserByAdmin(gate.session!.userId, userId);
    return NextResponse.json({ success: true });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || 'Failed to delete user.' },
      { status: 400 }
    );
  }
}
