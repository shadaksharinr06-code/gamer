import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { hashPassword, verifyPassword } from './auth-crypto';
import {
  ActivityLogEntry,
  PublicUser,
  StoredUser,
  UserRole,
  UserStatus,
} from './auth-types';

interface AuthDatabaseState {
  users: StoredUser[];
  activityLogs: ActivityLogEntry[];
}

const KV_AUTH_KEY = 'docudual:auth:db:v1';
const MAX_ACTIVITY_LOGS = 200;

declare global {
  // eslint-disable-next-line no-var
  var __docudualAuthCache: AuthDatabaseState | undefined;
}

function getRedisConfig(): { url: string; token: string } | null {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) {
    return { url: url.replace(/\/+$/, ''), token };
  }
  return null;
}

export function getAuthStorageMode(): 'redis_kv' | 'local_file' | 'serverless_tmp' {
  if (getRedisConfig()) return 'redis_kv';
  if (process.env.VERCEL) return 'serverless_tmp';
  return 'local_file';
}

function getDbFilePath(): string {
  if (!process.env.VERCEL && !process.env.AUTH_DB_USE_TMP) {
    try {
      const localDir = path.join(process.cwd(), '.data');
      if (!fs.existsSync(localDir)) {
        fs.mkdirSync(localDir, { recursive: true });
      }
      return path.join(localDir, 'auth-db.json');
    } catch {
      // Fallback to tmp on read-only FS
    }
  }
  return path.join(os.tmpdir(), 'docudual_auth_db.json');
}

export function toPublicUser(user: StoredUser): PublicUser {
  const { passwordHash: _removed, ...rest } = user;
  return rest;
}

function getDefaultAdminConfig(): { email: string; password: string; name: string } {
  return {
    email: (process.env.ADMIN_EMAIL || 'admin@docudual.ai').trim().toLowerCase(),
    password: process.env.ADMIN_PASSWORD || 'Admin@12345',
    name: process.env.ADMIN_NAME || 'System Administrator',
  };
}

function ensureAdminSeeded(state: AuthDatabaseState): boolean {
  const adminCfg = getDefaultAdminConfig();
  const existing = state.users.find(
    (u) => u.email.toLowerCase() === adminCfg.email
  );
  if (!existing) {
    const now = new Date().toISOString();
    state.users.unshift({
      id: 'usr_admin_primary',
      name: adminCfg.name,
      email: adminCfg.email,
      passwordHash: hashPassword(adminCfg.password),
      role: 'admin',
      status: 'active',
      createdAt: now,
      loginCount: 0,
      uploadCount: 0,
    });
    return true;
  }
  if (existing.role !== 'admin') {
    existing.role = 'admin';
    return true;
  }
  return false;
}

async function loadState(): Promise<AuthDatabaseState> {
  const redis = getRedisConfig();
  if (redis) {
    try {
      const res = await fetch(`${redis.url}/get/${encodeURIComponent(KV_AUTH_KEY)}`, {
        headers: { Authorization: `Bearer ${redis.token}` },
        cache: 'no-store',
      });
      if (res.ok) {
        const json = (await res.json()) as { result?: string | null };
        if (json.result) {
          const parsed = JSON.parse(json.result) as AuthDatabaseState;
          if (parsed && Array.isArray(parsed.users)) {
            parsed.activityLogs = Array.isArray(parsed.activityLogs)
              ? parsed.activityLogs
              : [];
            if (ensureAdminSeeded(parsed)) {
              await saveState(parsed);
            }
            globalThis.__docudualAuthCache = parsed;
            return parsed;
          }
        }
      }
    } catch (err) {
      console.warn('KV auth read failed, falling back to local cache:', err);
    }
  }

  const filePath = getDbFilePath();
  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as AuthDatabaseState;
      if (parsed && Array.isArray(parsed.users)) {
        parsed.activityLogs = Array.isArray(parsed.activityLogs)
          ? parsed.activityLogs
          : [];
        if (ensureAdminSeeded(parsed)) {
          await saveState(parsed);
        }
        globalThis.__docudualAuthCache = parsed;
        return parsed;
      }
    }
  } catch (err) {
    console.warn('File auth read failed:', err);
  }

  if (globalThis.__docudualAuthCache) {
    ensureAdminSeeded(globalThis.__docudualAuthCache);
    return globalThis.__docudualAuthCache;
  }

  const initial: AuthDatabaseState = { users: [], activityLogs: [] };
  ensureAdminSeeded(initial);
  await saveState(initial);
  return initial;
}

async function saveState(state: AuthDatabaseState): Promise<void> {
  globalThis.__docudualAuthCache = state;

  const redis = getRedisConfig();
  if (redis) {
    try {
      await fetch(`${redis.url}/set/${encodeURIComponent(KV_AUTH_KEY)}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${redis.token}`,
          'Content-Type': 'text/plain',
        },
        body: JSON.stringify(state),
      });
    } catch (err) {
      console.warn('KV auth write failed:', err);
    }
  }

  try {
    const filePath = getDbFilePath();
    fs.writeFileSync(filePath, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    console.warn('File auth write failed:', err);
  }
}

function appendLog(state: AuthDatabaseState, entry: Omit<ActivityLogEntry, 'id'>) {
  state.activityLogs.unshift({
    id: `act_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    ...entry,
  });
  if (state.activityLogs.length > MAX_ACTIVITY_LOGS) {
    state.activityLogs.length = MAX_ACTIVITY_LOGS;
  }
}

export async function registerUser(input: {
  name: string;
  email: string;
  password: string;
}): Promise<PublicUser> {
  const cleanName = input.name.trim();
  const cleanEmail = input.email.trim().toLowerCase();
  const password = input.password;

  if (cleanName.length < 2) {
    throw new Error('Full name must be at least 2 characters.');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw new Error('Please enter a valid email address.');
  }
  if (!password || password.length < 6) {
    throw new Error('Password must be at least 6 characters.');
  }

  const state = await loadState();
  const existing = state.users.find((u) => u.email.toLowerCase() === cleanEmail);
  if (existing) {
    throw new Error('An account with this email already exists.');
  }

  const now = new Date().toISOString();
  const newUser: StoredUser = {
    id: `usr_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
    name: cleanName,
    email: cleanEmail,
    passwordHash: hashPassword(password),
    role: 'user',
    status: 'active',
    createdAt: now,
    lastLoginAt: now,
    loginCount: 1,
    uploadCount: 0,
  };

  state.users.push(newUser);
  appendLog(state, {
    action: 'register',
    userId: newUser.id,
    userEmail: newUser.email,
    userName: newUser.name,
    details: 'New account registered',
    timestamp: now,
  });

  await saveState(state);
  return toPublicUser(newUser);
}

export async function authenticateUser(input: {
  email: string;
  password: string;
}): Promise<PublicUser> {
  const cleanEmail = input.email.trim().toLowerCase();
  const password = input.password;

  if (!cleanEmail || !password) {
    throw new Error('Email and password are required.');
  }

  const state = await loadState();
  const user = state.users.find((u) => u.email.toLowerCase() === cleanEmail);
  if (!user || !verifyPassword(password, user.passwordHash)) {
    throw new Error('Invalid email or password.');
  }

  if (user.status === 'disabled') {
    throw new Error('Your account has been disabled by an administrator.');
  }

  const now = new Date().toISOString();
  user.lastLoginAt = now;
  user.loginCount = (user.loginCount || 0) + 1;

  appendLog(state, {
    action: 'login',
    userId: user.id,
    userEmail: user.email,
    userName: user.name,
    details: user.role === 'admin' ? 'Admin signed in' : 'User signed in',
    timestamp: now,
  });

  await saveState(state);
  return toPublicUser(user);
}

export async function getUserById(userId: string): Promise<PublicUser | null> {
  const state = await loadState();
  const found = state.users.find((u) => u.id === userId);
  return found ? toPublicUser(found) : null;
}

export async function listUsersAndActivity(): Promise<{
  users: PublicUser[];
  activityLogs: ActivityLogEntry[];
  storageMode: 'redis_kv' | 'local_file' | 'serverless_tmp';
}> {
  const state = await loadState();
  const publicUsers = state.users
    .map(toPublicUser)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  return {
    users: publicUsers,
    activityLogs: state.activityLogs,
    storageMode: getAuthStorageMode(),
  };
}

export async function updateUserByAdmin(
  adminUserId: string,
  targetUserId: string,
  updates: { status?: UserStatus; role?: UserRole }
): Promise<PublicUser> {
  if (adminUserId === targetUserId && updates.status === 'disabled') {
    throw new Error('You cannot disable your own active admin account.');
  }

  const state = await loadState();
  const target = state.users.find((u) => u.id === targetUserId);
  if (!target) {
    throw new Error('User not found.');
  }
  if (target.id === 'usr_admin_primary' && updates.status === 'disabled') {
    throw new Error('The primary system administrator cannot be disabled.');
  }

  if (updates.status) target.status = updates.status;
  if (updates.role && target.id !== 'usr_admin_primary') target.role = updates.role;

  appendLog(state, {
    action: 'status_change',
    userId: target.id,
    userEmail: target.email,
    userName: target.name,
    details: `Account updated (status: ${target.status}, role: ${target.role})`,
    timestamp: new Date().toISOString(),
  });

  await saveState(state);
  return toPublicUser(target);
}

export async function deleteUserByAdmin(
  adminUserId: string,
  targetUserId: string
): Promise<boolean> {
  if (adminUserId === targetUserId || targetUserId === 'usr_admin_primary') {
    throw new Error('Cannot delete the primary administrator or your own active account.');
  }
  const state = await loadState();
  const idx = state.users.findIndex((u) => u.id === targetUserId);
  if (idx === -1) {
    throw new Error('User not found.');
  }
  const [removed] = state.users.splice(idx, 1);
  appendLog(state, {
    action: 'status_change',
    userId: removed.id,
    userEmail: removed.email,
    userName: removed.name,
    details: 'Account deleted by admin',
    timestamp: new Date().toISOString(),
  });
  await saveState(state);
  return true;
}

export async function recordUploadActivity(input: {
  userId: string;
  userEmail: string;
  userName: string;
  filename: string;
  fileType: string;
}): Promise<void> {
  const state = await loadState();
  const user = state.users.find((u) => u.id === input.userId);
  if (user) {
    user.uploadCount = (user.uploadCount || 0) + 1;
  }
  appendLog(state, {
    action: 'upload',
    userId: input.userId,
    userEmail: input.userEmail,
    userName: input.userName,
    details: `Uploaded ${input.filename} (${input.fileType})`,
    timestamp: new Date().toISOString(),
  });
  await saveState(state);
}

export function resetAuthCacheForTests(): void {
  globalThis.__docudualAuthCache = undefined;
}
