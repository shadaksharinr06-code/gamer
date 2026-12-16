'use client';

import React, { useState, useEffect } from 'react';
import {
  FileText,
  Sparkles,
  ShieldCheck,
  Globe2,
  Layers,
  RefreshCw,
  LogOut,
  Shield,
  MessageSquare,
  Loader2,
  User,
} from 'lucide-react';
import { DocumentMetadata } from '@/lib/types';
import { PublicUser } from '@/lib/auth-types';
import { DocumentUpload } from '@/components/DocumentUpload';
import { ChatInterface } from '@/components/ChatInterface';
import { AuthGate } from '@/components/AuthGate';
import { AdminDashboard } from '@/components/AdminDashboard';

export default function Home() {
  const [authChecked, setAuthChecked] = useState(false);
  const [currentUser, setCurrentUser] = useState<PublicUser | null>(null);
  const [activeView, setActiveView] = useState<'workspace' | 'admin'>('workspace');
  const [currentDocument, setCurrentDocument] = useState<DocumentMetadata | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await fetch('/api/auth/me', { cache: 'no-store' });
        const data = await res.json().catch(() => ({}));
        if (active && data?.authenticated && data?.user) {
          setCurrentUser(data.user as PublicUser);
        }
      } catch {
        // Not signed in
      } finally {
        if (active) setAuthChecked(true);
      }
    })();

    try {
      const savedDoc = sessionStorage.getItem('docudual_current_doc');
      if (savedDoc) {
        setCurrentDocument(JSON.parse(savedDoc));
      }
    } catch {
      // ignore
    }

    return () => {
      active = false;
    };
  }, []);

  const handleAuthenticated = (user: PublicUser) => {
    setCurrentUser(user);
    setActiveView(user.role === 'admin' ? 'admin' : 'workspace');
  };

  const handleLogout = async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // ignore
    }
    setCurrentUser(null);
    setCurrentDocument(null);
    setActiveView('workspace');
    try {
      sessionStorage.removeItem('docudual_current_doc');
    } catch {
      // ignore
    }
  };

  const handleDocumentLoaded = (metadata: DocumentMetadata) => {
    setCurrentDocument(metadata);
    try {
      sessionStorage.setItem('docudual_current_doc', JSON.stringify(metadata));
    } catch {
      // ignore if storage quota exceeded
    }
  };

  const handleResetSession = async () => {
    if (currentDocument?.id) {
      try {
        await fetch('/api/reset', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: currentDocument.id }),
        });
      } catch (err) {
        console.error('Reset error:', err);
      }
    }
    setCurrentDocument(null);
    try {
      sessionStorage.removeItem('docudual_current_doc');
    } catch {
      // ignore
    }
  };

  if (!authChecked) {
    return (
      <main className="min-h-screen flex flex-col items-center justify-center bg-slate-50 text-slate-600">
        <Loader2 className="w-8 h-8 text-blue-600 animate-spin mb-3" />
        <p className="text-xs font-medium">Checking session...</p>
      </main>
    );
  }

  if (!currentUser) {
    return <AuthGate onAuthenticated={handleAuthenticated} />;
  }

  return (
    <main className="min-h-screen flex flex-col bg-slate-50 text-slate-900">
      {/* Top Navbar */}
      <header className="sticky top-0 z-30 bg-white/90 backdrop-blur-md border-b border-slate-200 px-4 sm:px-8 py-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-gradient-to-tr from-blue-600 to-indigo-600 flex items-center justify-center text-white shadow-md shadow-blue-500/20">
            <Sparkles className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-base font-bold text-slate-900 flex items-center gap-2">
              DocuDual Q&amp;A
              <span className="text-[10px] uppercase tracking-wider font-semibold px-2 py-0.5 rounded-full bg-blue-100 text-blue-700">
                Multi-Format
              </span>
            </h1>
            <p className="text-xs text-slate-500 hidden sm:block">
              Grounded File Answers + Subject-Matter AI Context
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 sm:gap-3">
          {/* Admin / Workspace Switcher */}
          {currentUser.role === 'admin' && (
            <div className="flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200">
              <button
                onClick={() => setActiveView('workspace')}
                className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                  activeView === 'workspace'
                    ? 'bg-white text-slate-900 shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <MessageSquare className="w-3.5 h-3.5" />
                <span>Q&amp;A Workspace</span>
              </button>
              <button
                onClick={() => setActiveView('admin')}
                className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                  activeView === 'admin'
                    ? 'bg-indigo-600 text-white shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Shield className="w-3.5 h-3.5" />
                <span>Admin Panel</span>
              </button>
            </div>
          )}

          {activeView === 'workspace' && currentDocument && (
            <button
              onClick={handleResetSession}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-slate-600 hover:text-red-700 bg-slate-100 hover:bg-red-50 border border-slate-200 hover:border-red-200 transition-colors"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Reset Session</span>
            </button>
          )}

          {/* Active User Badge */}
          <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 border border-slate-200 text-xs">
            <User className="w-3.5 h-3.5 text-slate-500" />
            <span className="font-medium text-slate-700 max-w-[120px] truncate">
              {currentUser.name}
            </span>
            <span
              className={`px-1.5 py-0.2 rounded text-[10px] font-semibold uppercase ${
                currentUser.role === 'admin'
                  ? 'bg-indigo-100 text-indigo-700'
                  : 'bg-blue-100 text-blue-700'
              }`}
            >
              {currentUser.role}
            </span>
          </div>

          <button
            onClick={handleLogout}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium text-slate-600 hover:text-red-700 bg-white hover:bg-red-50 border border-slate-200 hover:border-red-200 transition-colors"
            title="Sign out"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Sign Out</span>
          </button>
        </div>
      </header>

      {/* Main Container */}
      <div className="flex-1 max-w-7xl w-full mx-auto p-4 sm:p-6 lg:p-8 flex flex-col gap-6">
        {activeView === 'admin' && currentUser.role === 'admin' ? (
          <AdminDashboard currentAdminId={currentUser.id} />
        ) : (
          <>
            {/* Explainer Banner */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="bg-white p-4 rounded-xl border border-slate-200/80 shadow-2xs flex items-start gap-3">
                <div className="p-2 rounded-lg bg-blue-50 text-blue-600 border border-blue-100 shrink-0">
                  <ShieldCheck className="w-4 h-4" />
                </div>
                <div>
                  <h4 className="text-xs font-bold text-slate-800">1. From Your File(s)</h4>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Answers grounded directly in your uploaded files with exact page, sheet, and row citations.
                  </p>
                </div>
              </div>

              <div className="bg-white p-4 rounded-xl border border-slate-200/80 shadow-2xs flex items-start gap-3">
                <div className="p-2 rounded-lg bg-purple-50 text-purple-600 border border-purple-100 shrink-0">
                  <Globe2 className="w-4 h-4" />
                </div>
                <div>
                  <h4 className="text-xs font-bold text-slate-800">2. About This Topic (AI Context)</h4>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Clear subject-matter explanation of terms, formulas, or concepts—or direct AI answers when not in the file.
                  </p>
                </div>
              </div>

              <div className="bg-white p-4 rounded-xl border border-slate-200/80 shadow-2xs flex items-start gap-3">
                <div className="p-2 rounded-lg bg-slate-100 text-slate-700 border border-slate-200 shrink-0">
                  <Layers className="w-4 h-4" />
                </div>
                <div>
                  <h4 className="text-xs font-bold text-slate-800">3. Multi-Format Support</h4>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Upload PDF, Word (.doc, .docx), Excel (.xlsx, .xls, .csv), or TXT files seamlessly.
                  </p>
                </div>
              </div>
            </div>

            {/* Upload Zone */}
            <section>
              <DocumentUpload
                currentDocument={currentDocument}
                onDocumentLoaded={handleDocumentLoaded}
                onReset={handleResetSession}
              />
            </section>

            {/* Interactive Chat Console */}
            <section className="flex-1 min-h-[560px] flex flex-col">
              <ChatInterface
                document={currentDocument}
                onResetSession={handleResetSession}
              />
            </section>
          </>
        )}
      </div>
    </main>
  );
}
