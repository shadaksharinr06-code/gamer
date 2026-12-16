'use client';

import React, { useEffect, useState, useCallback } from 'react';
import {
  Users,
  Shield,
  RefreshCw,
  LogIn,
  UploadCloud,
  CheckCircle2,
  Ban,
  Trash2,
  Search,
  Activity,
  Database,
  AlertCircle,
} from 'lucide-react';
import { ActivityLogEntry, PublicUser } from '@/lib/auth-types';

interface AdminStats {
  totalUsers: number;
  activeUsers: number;
  totalLogins: number;
  totalUploads: number;
}

export const AdminDashboard: React.FC<{ currentAdminId: string }> = ({
  currentAdminId,
}) => {
  const [users, setUsers] = useState<PublicUser[]>([]);
  const [logs, setLogs] = useState<ActivityLogEntry[]>([]);
  const [stats, setStats] = useState<AdminStats>({
    totalUsers: 0,
    activeUsers: 0,
    totalLogins: 0,
    totalUploads: 0,
  });
  const [storageMode, setStorageMode] = useState<string>('local_file');
  const [searchQuery, setSearchQuery] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [actionBusyId, setActionBusyId] = useState<string | null>(null);

  const fetchAdminData = useCallback(async () => {
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/admin/users', { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to load admin dashboard.');
      }
      setUsers(data.users || []);
      setLogs(data.activityLogs || []);
      if (data.stats) setStats(data.stats);
      if (data.storageMode) setStorageMode(data.storageMode);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to load users.');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchAdminData();
  }, [fetchAdminData]);

  const toggleUserStatus = async (user: PublicUser) => {
    const nextStatus = user.status === 'active' ? 'disabled' : 'active';
    setActionBusyId(user.id);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/admin/users', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: user.id, status: nextStatus }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Update failed.');
      await fetchAdminData();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to update status.');
    } finally {
      setActionBusyId(null);
    }
  };

  const handleDeleteUser = async (user: PublicUser) => {
    if (!confirm(`Delete user "${user.name}" (${user.email})?`)) return;
    setActionBusyId(user.id);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/admin/users?id=${encodeURIComponent(user.id)}`, {
        method: 'DELETE',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'Delete failed.');
      await fetchAdminData();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to delete user.');
    } finally {
      setActionBusyId(null);
    }
  };

  const filteredUsers = users.filter((u) => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    return (
      u.name.toLowerCase().includes(q) ||
      u.email.toLowerCase().includes(q) ||
      u.role.toLowerCase().includes(q)
    );
  });

  const formatDate = (iso?: string) => {
    if (!iso) return 'Never';
    try {
      return new Date(iso).toLocaleString();
    } catch {
      return iso;
    }
  };

  return (
    <div className="space-y-6">
      {/* Top Banner */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-white p-5 rounded-2xl border border-slate-200 shadow-2xs">
        <div className="flex items-center gap-3">
          <div className="p-2.5 rounded-xl bg-indigo-50 text-indigo-700 border border-indigo-200">
            <Shield className="w-6 h-6" />
          </div>
          <div>
            <h2 className="text-base font-bold text-slate-900">
              Administrator Dashboard
            </h2>
            <p className="text-xs text-slate-500">
              Monitor registered accounts, sign-ins, and document/spreadsheet upload activity
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-medium bg-slate-100 text-slate-700 border border-slate-200">
            <Database className="w-3.5 h-3.5 text-slate-500" />
            <span>
              Store:{' '}
              {storageMode === 'redis_kv'
                ? 'Persistent Redis KV'
                : storageMode === 'serverless_tmp'
                ? 'Serverless Cache'
                : 'Local JSON DB'}
            </span>
          </span>
          <button
            onClick={fetchAdminData}
            disabled={isLoading}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {storageMode === 'serverless_tmp' && (
        <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-800 flex items-start gap-2.5">
          <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <span>
            Running in Vercel ephemeral container storage. To persist registered users permanently across all devices and cold starts, attach Upstash Redis / Vercel KV (<code>KV_REST_API_URL</code> &amp; <code>KV_REST_API_TOKEN</code>) in Vercel Project Settings.
          </span>
        </div>
      )}

      {errorMsg && (
        <div className="p-3.5 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs">
          <div className="flex items-center justify-between text-slate-500 text-xs mb-1">
            <span>Registered Users</span>
            <Users className="w-4 h-4 text-blue-600" />
          </div>
          <p className="text-2xl font-bold text-slate-900">{stats.totalUsers}</p>
        </div>
        <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs">
          <div className="flex items-center justify-between text-slate-500 text-xs mb-1">
            <span>Active Accounts</span>
            <CheckCircle2 className="w-4 h-4 text-emerald-600" />
          </div>
          <p className="text-2xl font-bold text-slate-900">{stats.activeUsers}</p>
        </div>
        <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs">
          <div className="flex items-center justify-between text-slate-500 text-xs mb-1">
            <span>Total Logins</span>
            <LogIn className="w-4 h-4 text-indigo-600" />
          </div>
          <p className="text-2xl font-bold text-slate-900">{stats.totalLogins}</p>
        </div>
        <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs">
          <div className="flex items-center justify-between text-slate-500 text-xs mb-1">
            <span>Files Uploaded</span>
            <UploadCloud className="w-4 h-4 text-purple-600" />
          </div>
          <p className="text-2xl font-bold text-slate-900">{stats.totalUploads}</p>
        </div>
      </div>

      {/* Registered Users Table */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-2xs overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <h3 className="text-sm font-bold text-slate-800 flex items-center gap-2">
            <Users className="w-4 h-4 text-blue-600" />
            <span>Registered Users ({filteredUsers.length})</span>
          </h3>

          <div className="relative w-full sm:w-64">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search name, email, role..."
              className="w-full pl-8 pr-3 py-1.5 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500"
            />
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
                <th className="py-3 px-4">User</th>
                <th className="py-3 px-4">Role</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4">Logins / Uploads</th>
                <th className="py-3 px-4">Last Login</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {filteredUsers.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-400">
                    No matching users found.
                  </td>
                </tr>
              ) : (
                filteredUsers.map((u) => {
                  const isSelfOrPrimary =
                    u.id === currentAdminId || u.id === 'usr_admin_primary';
                  return (
                    <tr key={u.id} className="hover:bg-slate-50/70">
                      <td className="py-3 px-4">
                        <div className="font-semibold text-slate-800">{u.name}</div>
                        <div className="text-[11px] text-slate-500">{u.email}</div>
                      </td>
                      <td className="py-3 px-4">
                        <span
                          className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase ${
                            u.role === 'admin'
                              ? 'bg-indigo-100 text-indigo-800'
                              : 'bg-slate-100 text-slate-700'
                          }`}
                        >
                          {u.role}
                        </span>
                      </td>
                      <td className="py-3 px-4">
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                            u.status === 'active'
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-red-100 text-red-700'
                          }`}
                        >
                          {u.status === 'active' ? 'Active' : 'Disabled'}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-slate-600">
                        {u.loginCount} logins • {u.uploadCount} uploads
                      </td>
                      <td className="py-3 px-4 text-slate-500 text-[11px]">
                        <div>{formatDate(u.lastLoginAt)}</div>
                        <div className="text-[10px] text-slate-400">
                          Joined: {formatDate(u.createdAt)}
                        </div>
                      </td>
                      <td className="py-3 px-4 text-right">
                        {!isSelfOrPrimary ? (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              onClick={() => toggleUserStatus(u)}
                              disabled={actionBusyId === u.id}
                              className={`px-2 py-1 rounded text-[11px] font-medium border transition-colors ${
                                u.status === 'active'
                                  ? 'text-amber-700 bg-amber-50 hover:bg-amber-100 border-amber-200'
                                  : 'text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border-emerald-200'
                              }`}
                              title={u.status === 'active' ? 'Disable user' : 'Enable user'}
                            >
                              {u.status === 'active' ? (
                                <span className="inline-flex items-center gap-1">
                                  <Ban className="w-3 h-3" /> Disable
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1">
                                  <CheckCircle2 className="w-3 h-3" /> Enable
                                </span>
                              )}
                            </button>
                            <button
                              onClick={() => handleDeleteUser(u)}
                              disabled={actionBusyId === u.id}
                              className="p-1 rounded text-slate-400 hover:text-red-600 hover:bg-red-50 border border-slate-200"
                              title="Delete user"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ) : (
                          <span className="text-[11px] text-slate-400 italic">Primary</span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Recent Activity Log */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-2xs overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200">
          <h3 className="text-sm font-bold text-slate-800 flex items-center gap-2">
            <Activity className="w-4 h-4 text-indigo-600" />
            <span>Recent Account &amp; Upload Activity</span>
          </h3>
        </div>
        <div className="divide-y divide-slate-100 max-h-72 overflow-y-auto">
          {logs.length === 0 ? (
            <p className="p-6 text-center text-xs text-slate-400">
              No activity recorded yet.
            </p>
          ) : (
            logs.map((entry) => (
              <div
                key={entry.id}
                className="px-5 py-3 flex items-center justify-between gap-4 text-xs hover:bg-slate-50/60"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <span
                    className={`px-2 py-0.5 rounded text-[10px] font-semibold uppercase shrink-0 ${
                      entry.action === 'register'
                        ? 'bg-emerald-100 text-emerald-800'
                        : entry.action === 'upload'
                        ? 'bg-blue-100 text-blue-800'
                        : entry.action === 'login'
                        ? 'bg-indigo-100 text-indigo-800'
                        : 'bg-amber-100 text-amber-800'
                    }`}
                  >
                    {entry.action}
                  </span>
                  <div className="truncate">
                    <span className="font-semibold text-slate-800">{entry.userName}</span>{' '}
                    <span className="text-slate-400">({entry.userEmail})</span>
                    {entry.details && (
                      <span className="text-slate-600"> — {entry.details}</span>
                    )}
                  </div>
                </div>
                <span className="text-[11px] text-slate-400 shrink-0">
                  {formatDate(entry.timestamp)}
                </span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
