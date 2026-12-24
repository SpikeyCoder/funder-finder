import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft, Check, CheckCircle2, ChevronDown, ChevronUp, Copy,
  FileText, Loader2, RefreshCw, Save, Trash2, Upload, Wand2, X,
} from 'lucide-react';
import DOMPurify from 'dompurify';
import { Funder, GenerationPhase, OrgDetails, UploadedGrantFile } from '../types';
import { getEdgeFunctionHeaders, supabase } from '../lib/supabase';
import { friendlyError } from '../lib/friendlyErrors';
import { useAuth } from '../contexts/AuthContext';
import { formatGrantRange, formatTotalGiving } from '../utils/matching';
import NavBar from '../components/NavBar';
import { SUPABASE_URL } from '../lib/supabaseProject';
import { profileBudgetLabel } from '../lib/budgetRanges';
import { safeSession } from '../lib/safeStorage';

const GRANT_WRITER_URL =
  `${SUPABASE_URL}/functions/v1/grant-writer`;

const ACCEPTED_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
];
const MAX_FILES = 3;
// purge-grant-uploads deletes uploads after 24 hours, even with the page open
const UPLOAD_LIFETIME_MS = 24 * 60 * 60 * 1000;
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB

const FILE_TYPE_LABELS: Record<string, string> = {
  'application/pdf': 'PDF',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'DOCX',
  'text/plain': 'TXT',
};

// ── Markdown renderer ────────────────────────────────────────────────────────

function renderMarkdown(text: string): string {
  const lines = text.split('\n');
  const parts: string[] = [];

  for (const rawLine of lines) {
    const esc = rawLine
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    const inl = esc.replace(
      /\*\*(.+?)\*\*/g,
      '<strong class="font-semibold text-white">$1</strong>',
    );

    if (rawLine.startsWith('### ')) {
      parts.push(
        `<h3 class="text-base font-bold text-white mt-7 mb-2 pb-1 border-b border-[#30363d]">${inl.slice(4)}</h3>`,
      );
    } else if (rawLine.startsWith('## ')) {
      parts.push(
        `<h2 class="text-xl font-bold text-blue-400 mt-10 mb-3 first:mt-0">${inl.slice(3)}</h2>`,
      );
    } else if (rawLine === '---') {
      parts.push('<hr class="border-[#30363d] my-6">');
    } else if (rawLine.startsWith('- [x] ')) {
      parts.push(
        `<div class="flex items-start gap-2 my-1.5 text-sm"><span class="text-green-400 font-bold shrink-0 mt-0.5">✓</span><span class="text-gray-300">${inl.slice(6)}</span></div>`,
      );
    } else if (rawLine.startsWith('- [ ] ')) {
      parts.push(
        `<div class="flex items-start gap-2 my-1.5 text-sm"><span class="text-gray-400 shrink-0 mt-0.5">○</span><span class="text-gray-300">${inl.slice(6)}</span></div>`,
      );
    } else if (rawLine.startsWith('  - ')) {
      parts.push(
        `<div class="flex items-start gap-2 ml-5 my-1 text-sm"><span class="text-gray-400 shrink-0 mt-0.5">–</span><span class="text-gray-400">${inl.slice(4)}</span></div>`,
      );
    } else if (rawLine.startsWith('- ')) {
      parts.push(
        `<div class="flex items-start gap-2 my-1.5 text-sm"><span class="text-gray-400 shrink-0 mt-0.5">•</span><span class="text-gray-300">${inl.slice(2)}</span></div>`,
      );
    } else if (rawLine === '') {
      parts.push('<div class="h-1.5"></div>');
    } else {
      parts.push(`<p class="text-gray-300 leading-relaxed text-sm">${inl}</p>`);
    }
  }

  // Defence-in-depth: even though every line is HTML-escaped before
  // limited markdown transforms are applied, future edits to the inline
  // regex set could re-introduce a sink. Run the assembled HTML through
  // DOMPurify with a tight allowlist before handing it to
  // dangerouslySetInnerHTML in the renderer.
  return DOMPurify.sanitize(parts.join(''), {
    ALLOWED_TAGS: [
      'h2', 'h3', 'p', 'span', 'div', 'strong', 'em', 'hr', 'br',
    ],
    ALLOWED_ATTR: ['class'],
    USE_PROFILES: { html: true },
  });
}

// ── Component ────────────────────────────────────────────────────────────────

export default function GrantWriter() {
  const location = useLocation();
  const navigate = useNavigate();
  const { user, loading: authLoading, userProfile, profileLoaded, saveUserProfile, refreshUserProfile } = useAuth();
  const funder: Funder | null = (location.state as any)?.funder ?? null;

  // Page title
  useEffect(() => {
    const name = funder?.name
      ? `AI Grant Writer — ${funder.name} | FunderMatch`
      : 'AI Grant Writer | FunderMatch';
    document.title = name;
    const desc = document.querySelector<HTMLMetaElement>(
      'meta[name="description"]',
    );
    if (desc)
      desc.content =
        'Generate a complete, funder-specific grant application draft in seconds using AI. Includes research-backed data, style matching, and compliance checklist.';
  }, [funder]);

  // Redirect if no funder
  useEffect(() => {
    if (!funder) navigate('/saved', { replace: true });
  }, [funder, navigate]);

  // ── Form state ──────────────────────────────────────────────────────────

  const [mission, setMission] = useState(
    () => safeSession.getItem('ff_mission') || '',
  );
  const [orgDetails, setOrgDetails] = useState<OrgDetails>({
    orgName: '',
    orgDesc: '',
    budget: '',
    targetPop: '',
    geoFocus: safeSession.getItem('ff_location') || '',
    programName: '',
    programDesc: '',
    programBudget: '',
    outcomes: '',
    timeline: '',
  });

  const [showOrg, setShowOrg] = useState(false);
  const [showProgram, setShowProgram] = useState(false);
  const [showPastGrants, setShowPastGrants] = useState(true);
  const profileAppliedRef = useRef(false);

  // The profile as it is now: Settings and onboarding write it without
  // updating the copy in context
  const [profileFresh, setProfileFresh] = useState(false);
  useEffect(() => {
    // A different account (or none): its profile is not loaded or applied yet
    setProfileFresh(false);
    profileAppliedRef.current = false;
    if (!user) return;
    let current = true;
    refreshUserProfile().catch(() => {}).finally(() => { if (current) setProfileFresh(true); });
    return () => { current = false; };
  }, [user?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const profileReady = profileLoaded && profileFresh;

  // Pre-populate empty mission & org details from user profile, once, when
  // it's available. Starting a draft or saving the name after it's available
  // counts as applied, so a profile row those create doesn't refill the form.
  useEffect(() => {
    if (profileAppliedRef.current || !profileReady || !userProfile) return;
    profileAppliedRef.current = true;
    const budget = profileBudgetLabel(userProfile.budget_range);
    if (userProfile.mission_statement) setMission(prev => prev || userProfile.mission_statement!);
    setOrgDetails(prev => ({
      ...prev,
      orgName: prev.orgName || userProfile.organization_name?.trim() || '',
      budget: prev.budget || budget || '',
      geoFocus: prev.geoFocus || userProfile.location_served || '',
    }));
    if (userProfile.organization_name?.trim() || budget) setShowOrg(true);
  }, [profileReady, userProfile]); // eslint-disable-line react-hooks/exhaustive-deps


  // Save the organization name to the org profile. (Geographic Focus isn't
  // saved: its profile field, location_served, is the funder search's location.)
  // `savedName` / `failedName` say which name a save was for, so its outcome
  // shows only while that name is in the field.
  const [savingName, setSavingName] = useState(false);
  const [savedName, setSavedName] = useState<string | null>(null);
  const [failedName, setFailedName] = useState<string | null>(null);
  const saveOrgProfile = async () => {
    const name = orgDetails.orgName.trim();
    profileAppliedRef.current = true;
    setSavingName(true);
    setFailedName(null);
    try {
      await saveUserProfile({ organization_name: name });
      setSavedName(name);
    } catch (e) {
      console.warn('Org profile save:', e);
      setFailedName(name);
    } finally {
      setSavingName(false);
    }
  };
  const profileName = userProfile?.organization_name?.trim() || null;
  const typedName = orgDetails.orgName.trim();
  // Whether Organization Name is the org profile's
  const orgFromProfile = !!typedName && typedName === profileName;

  // ── Upload state ────────────────────────────────────────────────────────

  const [uploadedFiles, setUploadedFiles] = useState<UploadedGrantFile[]>([]);
  const uploadedPaths = useRef<string[]>([]);
  const leftPage = useRef(false);
  const uploadsInProgress = useRef(0);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const sessionId = useRef(
    safeSession.getItem('ff_grant_session') ||
      (() => {
        const id = crypto.randomUUID();
        safeSession.setItem('ff_grant_session', id);
        return id;
      })(),
  );

  // ── Generation state ────────────────────────────────────────────────────

  const [output, setOutput] = useState('');
  const [phase, setPhase] = useState<GenerationPhase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [savedDraftId, setSavedDraftId] = useState<string | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [researchStats, setResearchStats] = useState<{
    statsFound: number;
    sourcesFound: number;
    fallback: boolean;
  } | null>(null);
  // FM-IC-AI-002: what the current draft is learning from (session uploads +
  // resurfaced past applications from the knowledge base).
  const [learnedFrom, setLearnedFrom] = useState<{
    uploads: number;
    unreadUploads: number;
    pastApplications: number;
    awarded: number;
  } | null>(null);

  const outputEndRef = useRef<HTMLDivElement>(null);

  // Auto-scroll during streaming
  useEffect(() => {
    if (phase === 'generating') {
      outputEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [output, phase]);

  const updateOrg = (key: keyof OrgDetails, value: string) => {
    setOrgDetails((prev) => ({ ...prev, [key]: value }));
  };

  // ── File upload handlers ────────────────────────────────────────────────

  const uploadFile = useCallback(
    async (file: File) => {
      // Uploads are stored under the signed-in user's account
      if (!user) {
        setUploadError('Sign in to upload past grants.');
        return;
      }
      setUploadError(null);
      uploadsInProgress.current += 1;
      setUploading(true);

      try {
        const ext = file.name.split('.').pop() || 'txt';
        const storagePath = `${sessionId.current}/${crypto.randomUUID()}.${ext}`;
        const uploadedAt = Date.now();

        const { error: uploadErr } = await supabase.storage
          .from('grant-uploads')
          .upload(storagePath, file, {
            contentType: file.type,
            upsert: false,
          });

        if (uploadErr) throw uploadErr;

        // The user left while it was uploading
        if (leftPage.current) {
          await supabase.storage.from('grant-uploads').remove([storagePath]);
          return;
        }

        setUploadedFiles((prev) => [
          ...prev,
          {
            name: file.name,
            path: storagePath,
            size: file.size,
            type: file.type,
            uploadedAt,
          },
        ]);
      } catch (err) {
        setUploadError(
          err instanceof Error ? err.message : 'Upload failed',
        );
      } finally {
        uploadsInProgress.current -= 1;
        setUploading(uploadsInProgress.current > 0);
      }
    },
    [user],
  );

  // Drops uploads past their lifetime, deleting any the hourly job hasn't yet;
  // returns the rest.
  const dropExpiredUploads = () => {
    const current = uploadedFiles.filter((f) => Date.now() - f.uploadedAt < UPLOAD_LIFETIME_MS);
    if (current.length < uploadedFiles.length) {
      const expired = uploadedFiles.filter((f) => !current.includes(f)).map((f) => f.path);
      supabase.storage.from('grant-uploads').remove(expired).catch(() => {});
      setUploadedFiles((prev) => prev.filter((f) => !expired.includes(f.path)));
    }
    return current;
  };

  const uploadFiles = (files: File[]) => {
    if (!user) {
      setUploadError('Sign in to upload past grants.');
      return;
    }
    const problems: string[] = [];
    const typed = files.filter((f) => ACCEPTED_TYPES.includes(f.type));
    if (typed.length < files.length) problems.push('Unsupported file type. Please use PDF, DOCX, or TXT.');
    const valid = typed.filter((f) => f.size <= MAX_FILE_SIZE);
    if (valid.length < typed.length) problems.push('File too large (max 10 MB).');
    const current = dropExpiredUploads();
    if (current.length < uploadedFiles.length) problems.push('Files you uploaded over a day ago expired and were removed.');
    const room = Math.max(0, MAX_FILES - current.length - uploadsInProgress.current);
    if (valid.length > room) problems.push(`Maximum ${MAX_FILES} files allowed. Extra files were not uploaded.`);

    for (const f of valid.slice(0, room)) uploadFile(f);
    // After the uploads start, since each one clears the message
    if (problems.length > 0) setUploadError(problems.join(' '));
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files) uploadFiles(Array.from(files));
    e.target.value = ''; // Reset input
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const files = e.dataTransfer.files;
    if (files) uploadFiles(Array.from(files));
  };

  const removeFile = async (path: string) => {
    await supabase.storage.from('grant-uploads').remove([path]);
    setUploadedFiles((prev) => prev.filter((f) => f.path !== path));
  };

  // Delete the uploads when the user leaves the page. The hourly
  // purge-grant-uploads job deletes what this misses, such as a closed or
  // reloaded tab.
  useEffect(() => {
    uploadedPaths.current = uploadedFiles.map((f) => f.path);
  }, [uploadedFiles]);

  useEffect(() => {
    leftPage.current = false;
    return () => {
      leftPage.current = true;
      if (uploadedPaths.current.length > 0) {
        supabase.storage.from('grant-uploads').remove(uploadedPaths.current).catch(() => {});
      }
    };
  }, []);

  // ── Generate ────────────────────────────────────────────────────────────

  const generate = async () => {
    if (!funder || !mission.trim() || phase === 'generating' || phase === 'analyzing' || phase === 'researching') return;

    const expired = uploadedFiles.length - dropExpiredUploads().length;
    if (expired > 0) {
      setError(`${expired} of your uploaded files expired after a day. Upload again, or generate without ${expired === 1 ? 'it' : 'them'}.`);
      return;
    }

    if (profileReady) profileAppliedRef.current = true;

    // Save mission to profile for logged-in users (fire-and-forget)
    if (user && mission.trim()) {
      saveUserProfile({ mission_statement: mission.trim() }).catch(e => console.warn('Profile save:', e));
    }

    setOutput('');
    setPhase('analyzing');
    setError(null);
    setResearchStats(null);
    setLearnedFrom(null);

    try {
      const headers = await getEdgeFunctionHeaders();
      const response = await fetch(GRANT_WRITER_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          funder,
          mission,
          orgDetails,
          uploadedFilePaths: uploadedFiles.map((f) => f.path),
          sessionId: sessionId.current,
        }),
      });

      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error || `Server error (${response.status})`);
      }

      if (!response.body) throw new Error('No response body');

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let receivedText = false;

      while (true) {
        const { done: readerDone, value } = await reader.read();
        if (readerDone) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const data = line.slice(6).trim();
          if (data === '[DONE]') {
            if (receivedText) {
              setPhase('done');
            } else {
              setError('Generation completed but no output was received. Please try again.');
              setPhase('idle');
            }
            return;
          }
          try {
            const parsed = JSON.parse(data);

            // Phase updates from server
            if (parsed.phase === 'analyzing') setPhase('analyzing');
            else if (parsed.phase === 'researching') setPhase('researching');
            else if (parsed.phase === 'generating') setPhase('generating');

            // Research metadata
            if (parsed.researchComplete) {
              setResearchStats({
                statsFound: parsed.statsFound || 0,
                sourcesFound: parsed.sourcesFound || 0,
                fallback: parsed.fallback || false,
              });
            }

            // FM-IC-AI-002: learning-corpus metadata
            if (parsed.learnedFrom) {
              setLearnedFrom({
                uploads: parsed.learnedFrom.uploads || 0,
                unreadUploads: parsed.learnedFrom.unreadUploads || 0,
                pastApplications: parsed.learnedFrom.pastApplications || 0,
                awarded: parsed.learnedFrom.awarded || 0,
              });
            }

            // Text content
            if (parsed.error) throw new Error(parsed.error);
            if (parsed.text) {
              receivedText = true;
              setOutput((prev) => prev + parsed.text);
            }
          } catch (parseErr) {
            if (
              parseErr instanceof Error &&
              parseErr.message !== 'Unexpected end of JSON input'
            ) {
              throw parseErr;
            }
          }
        }
      }

      // If stream ended but no output was generated, treat as error
      if (!receivedText) {
        setError('Generation completed but no output was received. Please try again.');
        setPhase('idle');
      } else {
        setPhase('done');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to generate grant draft');
      setPhase('idle');
    }
  };

  const copyOutput = async () => {
    await navigator.clipboard.writeText(output);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const saveDraft = async () => {
    if (!funder || !output || !user) return;
    setSavingDraft(true);
    setSaveError(null);
    try {
      const title = `${funder.name} — ${new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`;
      if (savedDraftId) {
        // Update existing draft
        const { error } = await supabase
          .from('grant_drafts')
          .update({ content: output, title, mission })
          .eq('id', savedDraftId)
          .eq('user_id', user.id);
        if (error) throw error;
      } else {
        // Insert new draft
        const { data, error } = await supabase
          .from('grant_drafts')
          .insert({
            user_id: user.id,
            funder_id: funder.id,
            funder_name: funder.name,
            funder_ein: funder.foundation_ein ?? null,
            title,
            content: output,
            mission,
          })
          .select('id')
          .single();
        if (error) throw error;
        setSavedDraftId(data.id);
      }
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : 'Failed to save draft');
    } finally {
      setSavingDraft(false);
    }
  };

  const reset = () => {
    setOutput('');
    setPhase('idle');
    setError(null);
    setResearchStats(null);
    setSavedDraftId(null);
    setSaveError(null);
  };

  // ── Helpers ─────────────────────────────────────────────────────────────

  const inputClass =
    'w-full bg-[#161b22] border border-[#30363d] rounded-lg px-3 py-2 text-sm text-gray-200 placeholder-gray-600 focus:outline-hidden focus:border-blue-600';

  const labelClass = 'block text-xs text-gray-400 mb-1';

  const isProcessing =
    phase === 'analyzing' || phase === 'researching' || phase === 'generating';

  if (!funder) return null;

  const formatSize = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  // ── Render ──────────────────────────────────────────────────────────────

  return (
    <>
      <NavBar />
      <div className="min-h-screen bg-[#0d1117] text-white py-12 px-6">
      <div className="max-w-3xl mx-auto">
        {/* Back */}
        <button
          onClick={() => navigate('/saved')}
          className="flex items-center gap-2 text-gray-400 hover:text-white mb-6 transition-colors"
        >
          <ArrowLeft size={18} />
          Back to Saved Funders
        </button>

        {/* Page title */}
        <h1 className="text-3xl font-bold mb-1">AI Grant Writer</h1>
        <p className="text-gray-400 mb-8 text-sm">
          Generate a tailored, research-backed grant application draft powered
          by Claude.
        </p>

        {/* Funder context card */}
        <div className="bg-[#161b22] border border-[#30363d] rounded-2xl p-5 mb-7">
          <p className="text-xs text-gray-400 mb-1">Writing grant for</p>
          <h2 className="text-xl font-bold">{funder.name}</h2>
          <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm text-gray-400 mt-2">
            <span className="capitalize">{funder.type}</span>
            {funder.state && (
              <span>
                {funder.city ? `${funder.city}, ` : ''}
                {funder.state}
              </span>
            )}
            {(funder.grant_range_min || funder.grant_range_max) && (
              <span className="text-green-400">
                Grants: {formatGrantRange(funder)}
              </span>
            )}
            {funder.total_giving && (
              <span className="text-blue-400">
                {formatTotalGiving(funder.total_giving)} total giving
              </span>
            )}
          </div>
          {funder.focus_areas?.length > 0 && (
            <div className="flex flex-wrap gap-1.5 mt-3">
              {funder.focus_areas.map((area, i) => (
                <span
                  key={i}
                  className="text-xs bg-[#21262d] border border-[#30363d] text-gray-300 px-2 py-0.5 rounded-full"
                >
                  {area}
                </span>
              ))}
            </div>
          )}
        </div>

        {/* ── Form ── */}
        {!isProcessing && phase !== 'done' && (
          <div className="space-y-5">
            {/* Mission */}
            <div>
              <label htmlFor="gw-mission" className="block text-sm font-medium text-gray-300 mb-2">
                Mission Statement <span className="text-red-400">*</span>
              </label>
              <textarea
                id="gw-mission"
                className="w-full bg-[#161b22] border border-[#30363d] rounded-xl px-4 py-3 text-sm text-gray-200 placeholder-gray-600 focus:outline-hidden focus:border-blue-600 resize-none"
                rows={4}
                placeholder="Describe your nonprofit's mission and the communities you serve…"
                value={mission}
                onChange={(e) => setMission(e.target.value)}
              />
            </div>

            {/* ── Past Grants Upload (collapsible) ── */}
            <div className="border border-[#30363d] rounded-xl overflow-hidden">
              <button
                onClick={() => setShowPastGrants((p) => !p)}
                className="w-full flex items-center justify-between px-5 py-4 text-sm font-medium hover:bg-[#161b22] transition-colors text-left"
              >
                <span className="text-gray-300">
                  Past Successful Grants{' '}
                  <span className="text-gray-400 font-normal">
                    (optional — matches your writing style)
                  </span>
                  {uploadedFiles.length > 0 && (
                    <span className="ml-2 text-xs bg-blue-600/20 text-blue-400 px-2 py-0.5 rounded-full">
                      {uploadedFiles.length} file{uploadedFiles.length !== 1 ? 's' : ''}
                    </span>
                  )}
                </span>
                {showPastGrants ? (
                  <ChevronUp size={16} className="text-gray-400 shrink-0" />
                ) : (
                  <ChevronDown size={16} className="text-gray-400 shrink-0" />
                )}
              </button>

              {showPastGrants && (
                <div className="px-5 pb-5 bg-[#0d1117]">
                  <p className="text-xs text-gray-400 mb-3">
                    Upload 1–3 past successful grant proposals. The AI will
                    analyze your writing style, tone, and structure to match it
                    in the new draft. Files are deleted within about a day,
                    and usually as soon as you move to another page.
                  </p>

                  {/* Uploads belong to the signed-in user's account */}
                  {!user && !authLoading && (
                    <p className="text-sm text-gray-300 border border-[#30363d] rounded-xl p-4 text-center">
                      <Link
                        to="/login"
                        onClick={() => safeSession.setItem('authRedirect', '/saved')}
                        className="text-blue-400 underline"
                      >
                        Sign in
                      </Link>{' '}
                      to upload past grants.
                    </p>
                  )}

                  {/* Drag-drop zone */}
                  {user && (<>
                  <div
                    className={`border-2 border-dashed rounded-xl p-6 text-center transition-colors cursor-pointer ${
                      dragOver
                        ? 'border-blue-500 bg-blue-500/10'
                        : 'border-[#30363d] hover:border-gray-500'
                    }`}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDragOver(true);
                    }}
                    onDragLeave={() => setDragOver(false)}
                    onDrop={handleDrop}
                    onClick={() => fileInputRef.current?.click()}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        fileInputRef.current?.click();
                      }
                    }}
                    role="button"
                    tabIndex={0}
                    aria-label="Upload supporting documents (PDF, DOCX, or TXT)"
                  >
                    <Upload
                      size={24}
                      className="mx-auto mb-2 text-gray-400"
                    />
                    <p className="text-sm text-gray-300">
                      {uploading ? (
                        <span className="flex items-center justify-center gap-2">
                          <Loader2 size={14} className="animate-spin" />
                          Uploading…
                        </span>
                      ) : (
                        <>
                          Drop files here or{' '}
                          <span className="text-blue-400 underline">
                            browse
                          </span>
                        </>
                      )}
                    </p>
                    <p className="text-xs text-gray-400 mt-1">
                      PDF, DOCX, or TXT — max 10 MB each
                    </p>
                  </div>
                  <input
                    ref={fileInputRef}
                    type="file"
                    className="hidden"
                    accept=".pdf,.docx,.txt"
                    multiple
                    onChange={handleFileSelect}
                  />
                  </>)}

                  {/* Upload error */}
                  {uploadError && (
                    <div className="flex items-center gap-2 mt-3 text-sm text-red-400">
                      <X size={14} />
                      {uploadError}
                    </div>
                  )}

                  {/* Uploaded file list */}
                  {uploadedFiles.length > 0 && (
                    <div className="mt-3 space-y-2">
                      {uploadedFiles.map((f) => (
                        <div
                          key={f.path}
                          className="flex items-center justify-between bg-[#161b22] border border-[#30363d] rounded-lg px-3 py-2"
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <FileText
                              size={16}
                              className="text-gray-400 shrink-0"
                            />
                            <div className="min-w-0">
                              <p className="text-sm text-gray-200 truncate">
                                {f.name}
                              </p>
                              <p className="text-xs text-gray-400">
                                {FILE_TYPE_LABELS[f.type] || 'File'} ·{' '}
                                {formatSize(f.size)}
                              </p>
                            </div>
                          </div>
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              removeFile(f.path);
                            }}
                            className="text-gray-400 hover:text-red-400 transition-colors shrink-0 ml-2"
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Organization Details (collapsible) */}
            <div className="border border-[#30363d] rounded-xl overflow-hidden">
              <button
                onClick={() => setShowOrg((prev) => !prev)}
                className="w-full flex items-center justify-between px-5 py-4 text-sm font-medium hover:bg-[#161b22] transition-colors text-left"
              >
                <span className="text-gray-300">
                  Organization Details{' '}
                  <span className="text-gray-400 font-normal">
                    (optional — improves quality)
                  </span>
                </span>
                {showOrg ? (
                  <ChevronUp size={16} className="text-gray-400 shrink-0" />
                ) : (
                  <ChevronDown size={16} className="text-gray-400 shrink-0" />
                )}
              </button>

              {showOrg && (
                <div className="px-5 pb-5 bg-[#0d1117] grid grid-cols-1 gap-4 sm:grid-cols-2">
                  {user && (
                    <div className="sm:col-span-2 pt-4 flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-gray-400">
                      {orgFromProfile ? (
                        <span>
                          {savedName === typedName
                            ? 'Organization name saved to your profile.'
                            : 'Organization name matches your profile.'}
                        </span>
                      ) : (
                        <>
                          <span>
                            {profileName
                              ? `Your profile's organization name is "${profileName}".`
                              : "Save your organization's name to your profile to fill it in for every draft."}
                          </span>
                          {typedName && (
                          <button
                            type="button"
                            onClick={saveOrgProfile}
                            disabled={!profileReady || savingName}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-[#30363d] px-3 py-1.5 text-gray-200 hover:bg-[#161b22] disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            {savingName ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
                            {profileName ? 'Replace it with this name' : 'Save name to profile'}
                          </button>
                          )}
                          {failedName === typedName && (
                            <span className="text-red-400" role="alert">Couldn't save. Try again.</span>
                          )}
                        </>
                      )}
                    </div>
                  )}
                  <div>
                    <label htmlFor="gw-org-name" className={labelClass}>Organization Name</label>
                    <input
                      id="gw-org-name"
                      type="text"
                      className={inputClass}
                      placeholder="e.g. Community Youth Alliance"
                      value={orgDetails.orgName}
                      onChange={(e) => updateOrg('orgName', e.target.value)}
                    />
                  </div>
                  <div>
                    <label htmlFor="gw-org-budget" className={labelClass}>
                      Annual Operating Budget
                    </label>
                    <input
                      id="gw-org-budget"
                      type="text"
                      className={inputClass}
                      placeholder="e.g. $500,000"
                      value={orgDetails.budget}
                      onChange={(e) => updateOrg('budget', e.target.value)}
                    />
                  </div>
                  <div>
                    <label htmlFor="gw-target-pop" className={labelClass}>Target Population</label>
                    <input
                      id="gw-target-pop"
                      type="text"
                      className={inputClass}
                      placeholder="e.g. Youth ages 12–18 in low-income communities"
                      value={orgDetails.targetPop}
                      onChange={(e) => updateOrg('targetPop', e.target.value)}
                    />
                  </div>
                  <div>
                    <label htmlFor="gw-geo-focus" className={labelClass}>Geographic Focus</label>
                    <input
                      id="gw-geo-focus"
                      type="text"
                      className={inputClass}
                      placeholder="e.g. Greater Boston, MA"
                      value={orgDetails.geoFocus}
                      onChange={(e) => updateOrg('geoFocus', e.target.value)}
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label htmlFor="gw-org-desc" className={labelClass}>
                      Organization Description
                    </label>
                    <textarea
                      id="gw-org-desc"
                      className={`${inputClass} resize-none`}
                      rows={2}
                      placeholder="Brief description of your organization's history, programs, and impact…"
                      value={orgDetails.orgDesc}
                      onChange={(e) => updateOrg('orgDesc', e.target.value)}
                    />
                  </div>
                </div>
              )}
            </div>

            {/* Program Details (collapsible) */}
            <div className="border border-[#30363d] rounded-xl overflow-hidden">
              <button
                onClick={() => setShowProgram((prev) => !prev)}
                className="w-full flex items-center justify-between px-5 py-4 text-sm font-medium hover:bg-[#161b22] transition-colors text-left"
              >
                <span className="text-gray-300">
                  Program / Project Details{' '}
                  <span className="text-gray-400 font-normal">
                    (optional — improves specificity)
                  </span>
                </span>
                {showProgram ? (
                  <ChevronUp size={16} className="text-gray-400 shrink-0" />
                ) : (
                  <ChevronDown size={16} className="text-gray-400 shrink-0" />
                )}
              </button>

              {showProgram && (
                <div className="px-5 pb-5 bg-[#0d1117] grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label htmlFor="gw-program-name" className={labelClass}>
                      Program / Project Name
                    </label>
                    <input
                      id="gw-program-name"
                      type="text"
                      className={inputClass}
                      placeholder="e.g. Summer STEM Academy"
                      value={orgDetails.programName}
                      onChange={(e) =>
                        updateOrg('programName', e.target.value)
                      }
                    />
                  </div>
                  <div>
                    <label htmlFor="gw-program-budget" className={labelClass}>Amount Requested</label>
                    <input
                      id="gw-program-budget"
                      type="text"
                      className={inputClass}
                      placeholder="e.g. $50,000"
                      value={orgDetails.programBudget}
                      onChange={(e) =>
                        updateOrg('programBudget', e.target.value)
                      }
                    />
                  </div>
                  <div>
                    <label htmlFor="gw-timeline" className={labelClass}>Project Timeline</label>
                    <input
                      id="gw-timeline"
                      type="text"
                      className={inputClass}
                      placeholder="e.g. 12-month program, July 2026 – June 2027"
                      value={orgDetails.timeline}
                      onChange={(e) => updateOrg('timeline', e.target.value)}
                    />
                  </div>
                  <div>
                    <label htmlFor="gw-outcomes" className={labelClass}>Anticipated Outcomes</label>
                    <input
                      id="gw-outcomes"
                      type="text"
                      className={inputClass}
                      placeholder="e.g. Serve 200 youth, 80% improve STEM skills"
                      value={orgDetails.outcomes}
                      onChange={(e) => updateOrg('outcomes', e.target.value)}
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label htmlFor="gw-program-desc" className={labelClass}>Program Description</label>
                    <textarea
                      id="gw-program-desc"
                      className={`${inputClass} resize-none`}
                      rows={3}
                      placeholder="Describe the specific program or project you're seeking funding for…"
                      value={orgDetails.programDesc}
                      onChange={(e) =>
                        updateOrg('programDesc', e.target.value)
                      }
                    />
                  </div>
                </div>
              )}
            </div>

            {/* Error */}
            {error && (
              <div role="alert" aria-live="polite" className="bg-red-900/20 border border-red-800 rounded-xl px-4 py-3 text-sm text-red-400">
                {friendlyError(error)}
              </div>
            )}

            {/* Generate button */}
            <button
              onClick={generate}
              disabled={!mission.trim() || isProcessing || (!!user && !profileReady)}
              className="w-full flex items-center justify-center gap-2 bg-blue-600 hover:bg-blue-500 disabled:bg-[#161b22] disabled:text-gray-600 disabled:cursor-not-allowed text-white font-semibold py-4 rounded-xl transition-colors text-base"
            >
              <Wand2 size={18} />
              Generate Grant Draft
            </button>

            <p className="text-xs text-gray-400 text-center">
              {uploadedFiles.length > 0
                ? `Style will match your ${uploadedFiles.length} uploaded grant${uploadedFiles.length !== 1 ? 's' : ''}. Deep research included automatically.`
                : 'Deep research included automatically. Upload past grants to match your writing style.'}
            </p>
          </div>
        )}

        {/* ── Progress indicator ── */}
        {isProcessing && !output && (
          <div className="bg-[#161b22] border border-[#30363d] rounded-2xl p-6 space-y-4">
            <h3 className="text-sm font-medium text-gray-300 mb-4">
              Preparing your grant draft…
            </h3>

            {/* Phase: Analyzing past grants + resurfaced applications */}
            {(uploadedFiles.length > 0 || (learnedFrom && learnedFrom.pastApplications > 0)) && (
              <div className="flex items-center gap-3">
                {phase === 'analyzing' ? (
                  <Loader2 size={16} className="animate-spin text-blue-400" />
                ) : (
                  <CheckCircle2 size={16} className="text-green-400" />
                )}
                <span
                  className={`text-sm ${
                    phase === 'analyzing'
                      ? 'text-blue-400'
                      : 'text-gray-400'
                  }`}
                >
                  {learnedFrom && learnedFrom.pastApplications > 0
                    ? `Learning from ${learnedFrom.pastApplications} of your past application${learnedFrom.pastApplications !== 1 ? 's' : ''}${learnedFrom.awarded > 0 ? ` (${learnedFrom.awarded} awarded)` : ''}${learnedFrom.uploads > 0 ? ` and ${learnedFrom.uploads} uploaded file${learnedFrom.uploads !== 1 ? 's' : ''}` : ''}…`
                    : `Analyzing ${uploadedFiles.length} past grant${uploadedFiles.length !== 1 ? 's' : ''} for writing style…`}
                </span>
              </div>
            )}

            {/* Phase: Researching */}
            <div className="flex items-center gap-3">
              {phase === 'researching' ? (
                <Loader2 size={16} className="animate-spin text-blue-400" />
              ) : (['generating', 'done'] as string[]).includes(phase) ? (
                <CheckCircle2 size={16} className="text-green-400" />
              ) : (
                <div className="w-4 h-4 rounded-full border border-[#30363d]" />
              )}
              <span
                className={`text-sm ${
                  phase === 'researching'
                    ? 'text-blue-400'
                    : (['generating', 'done'] as string[]).includes(phase)
                    ? 'text-gray-400'
                    : 'text-gray-600'
                }`}
              >
                {researchStats
                  ? `Found ${researchStats.statsFound} statistics and ${researchStats.sourcesFound} sources${researchStats.fallback ? ' (using AI knowledge)' : ''}`
                  : 'Researching context, statistics, and trends…'}
              </span>
            </div>

            {/* Phase: Generating */}
            <div className="flex items-center gap-3">
              {phase === 'generating' ? (
                <Loader2 size={16} className="animate-spin text-blue-400" />
              ) : (
                <div className="w-4 h-4 rounded-full border border-[#30363d]" />
              )}
              <span
                className={`text-sm ${
                  phase === 'generating'
                    ? 'text-blue-400'
                    : 'text-gray-600'
                }`}
              >
                Writing your grant draft for {funder.name}…
              </span>
            </div>
          </div>
        )}

        {/* ── Uploads the draft could not learn from ── */}
        {learnedFrom && learnedFrom.unreadUploads > 0 && (isProcessing || output) && (
          <p role="status" className="mt-4 text-sm text-yellow-400">
            {learnedFrom.unreadUploads === 1
              ? "We couldn't read enough text in one of your uploaded files, so this draft doesn't use its style."
              : `We couldn't read enough text in ${learnedFrom.unreadUploads} of your uploaded files, so this draft doesn't use their style.`}
          </p>
        )}

        {/* ── Streaming indicator (while text is flowing) ── */}
        {phase === 'generating' && output && (
          <div className="flex items-center gap-3 py-2 text-blue-400 text-sm">
            <Loader2 size={16} className="animate-spin" />
            Writing your grant application for {funder.name}…
          </div>
        )}

        {/* ── Output ── */}
        {output && (
          <div className="mt-6">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-semibold">Your Grant Draft</h2>
              {phase === 'done' && (
                <div className="flex flex-wrap gap-2">
                  <button
                    onClick={copyOutput}
                    className="flex items-center gap-2 border border-[#30363d] rounded-xl px-4 py-2 text-sm hover:bg-[#161b22] transition-colors"
                  >
                    {copied ? (
                      <Check size={14} className="text-green-400" />
                    ) : (
                      <Copy size={14} />
                    )}
                    {copied ? 'Copied!' : 'Copy All'}
                  </button>
                  {user && (
                    <button
                      onClick={saveDraft}
                      disabled={savingDraft}
                      className="flex items-center gap-2 border border-[#30363d] rounded-xl px-4 py-2 text-sm hover:bg-[#161b22] transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {savingDraft ? (
                        <Loader2 size={14} className="animate-spin" />
                      ) : savedDraftId ? (
                        <Check size={14} className="text-green-400" />
                      ) : (
                        <Save size={14} />
                      )}
                      {savingDraft ? 'Saving…' : savedDraftId ? 'Saved' : 'Save Draft'}
                    </button>
                  )}
                  <button
                    onClick={reset}
                    className="flex items-center gap-2 border border-[#30363d] rounded-xl px-4 py-2 text-sm hover:bg-[#161b22] transition-colors"
                  >
                    <RefreshCw size={14} />
                    Re-generate
                  </button>
                </div>
              )}
            </div>

            {/* Save error */}
            {saveError && (
              <div className="flex items-center gap-2 mb-3 text-xs text-red-400">
                <X size={12} />
                {saveError}
              </div>
            )}

            {/* Login prompt for saving */}
            {!user && phase === 'done' && (
              <p className="mb-3 text-xs text-gray-400">
                Sign in to save this draft for future retrieval.
              </p>
            )}

            {/* Research summary badge */}
            {researchStats && (
              <div className="flex items-center gap-2 mb-3 text-xs text-gray-400">
                <CheckCircle2 size={12} className="text-green-400" />
                Research-backed: {researchStats.statsFound} statistics,{' '}
                {researchStats.sourcesFound} sources integrated
                {researchStats.fallback && ' (AI knowledge)'}
              </div>
            )}

            {/*
              FM-2026-06-09-01 (pen-test): `renderMarkdown` already returns a
              string that passed through DOMPurify with an explicit
              ALLOWED_TAGS / ALLOWED_ATTR allowlist (see the helper above).
              The second pass here is defence-in-depth and uses the SAME
              explicit allowlist instead of relying on DOMPurify's default
              profile, so the renderer's safety posture is auditable from a
              single spot and a future maintainer cannot silently widen the
              allowed surface by editing only the helper.
            */}
            <div
              className="bg-[#161b22] border border-[#30363d] rounded-2xl p-6"
              dangerouslySetInnerHTML={{
                __html: DOMPurify.sanitize(renderMarkdown(output), {
                  ALLOWED_TAGS: ['h2', 'h3', 'p', 'span', 'div', 'strong', 'em', 'hr', 'br'],
                  ALLOWED_ATTR: ['class'],
                  USE_PROFILES: { html: true },
                }),
              }}
            />

            {/* Scroll anchor + inline streaming indicator */}
            {phase === 'generating' && (
              <div className="flex items-center gap-2 mt-3 text-sm text-blue-400">
                <Loader2 size={14} className="animate-spin" />
                Generating…
              </div>
            )}
            <div ref={outputEndRef} />

            {phase === 'done' && (
              <p className="text-xs text-gray-300 text-center mt-4">
                Details you didn't provide were filled in for you. Check the
                list at the end of the draft, then remove it before submitting.
                {researchStats?.fallback &&
                  ' Verify AI-generated statistics with primary sources.'}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
    </>
  );
}
