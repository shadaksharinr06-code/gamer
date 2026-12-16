export type UserRole = 'admin' | 'user';
export type UserStatus = 'active' | 'disabled';

export interface StoredUser {
  id: string;
  name: string;
  email: string;
  passwordHash: string;
  role: UserRole;
  status: UserStatus;
  createdAt: string;
  lastLoginAt?: string;
  loginCount: number;
  uploadCount: number;
}

export type PublicUser = Omit<StoredUser, 'passwordHash'>;

export interface ActivityLogEntry {
  id: string;
  action: 'register' | 'login' | 'upload' | 'status_change';
  userId: string;
  userEmail: string;
  userName: string;
  details?: string;
  timestamp: string;
}

export interface SessionPayload {
  userId: string;
  email: string;
  name: string;
  role: UserRole;
  iat: number;
  exp: number;
}
