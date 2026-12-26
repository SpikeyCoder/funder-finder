import { useEffect, useState, useMemo, useCallback, useRef } from 'react';
import { useParams, useNavigate, useLocation, Link } from 'react-router-dom';
import { ArrowLeft, Save, Loader, Users, RefreshCw, Plus, Download, Upload, X, CheckCircle, Clock, AlertTriangle, ExternalLink, Trash2, ClipboardList, Calendar, Paperclip, Sparkles, ChevronDown, Circle, Check } from 'lucide-react';
import NotLoaded from '../components/NotLoaded';
import ShowMore, { ROWS_AT_ONCE } from '../components/ShowMore';
import ScrollRegion from '../components/ScrollRegion';
import { useAuth } from '../contexts/AuthContext';
import { supabase, getEdgeFunctionHeaders } from '../lib/supabase';
import NavBar from '../components/NavBar';
import DraftText from '../components/DraftText';
import ShareLinksDialog from '../components/ShareLinksDialog';
import DeleteProjectDialog from '../components/DeleteProjectDialog';
import ImportGrantsDialog from '../components/ImportGrantsDialog';
import { draftSaver, type SaveState } from '../lib/draftSaver';
import { isPast, localDay, showDay } from '../lib/day';
import { plainDraft } from '../lib/draftText';
import { friendlyError } from '../lib/friendlyErrors';
import type { PipelineStatus, TrackedGrant, GrantTask, ComplianceRequirement, ComplianceDeliverable, ComplianceAttachment } from '../types';
import { SUPABASE_URL } from '../lib/supabaseProject';
import { NTEE_CATEGORIES, nteeLabel } from '../lib/nteeCategories';
import { lastUpdate, searchesOnOpening, updateMatches } from '../lib/updateMatches';

const SUGGEST_PEERS_URL = `${SUPABASE_URL}/functions/v1/suggest-peers`;
const TRACKED_GRANTS_URL = `${SUPABASE_URL}/functions/v1/tracked-grants`;
const PIPELINE_STATUSES_URL = `${SUPABASE_URL}/functions/v1/pipeline-statuses`;
const GRANT_TASKS_URL = `${SUPABASE_URL}/functions/v1/grant-tasks`;
const COMPLIANCE_URL = `${SUPABASE_URL}/functions/v1/compliance`;
const AI_DRAFT_URL = `${SUPABASE_URL}/functions/v1/ai-draft`;
const FETCH_DEADLINE_URL = `${SUPABASE_URL}/functions/v1/fetch-grant-deadline`;

// What reading a grant's saved draft came to; 'written' when a new one arrived while it was waited for
type SavedDraft = 'none' | 'saved' | 'written';
// The longest a draft takes to write
const WRITING_MS = 180_000;
const UNVERIFIED_NOTE = 'Web research found too little, so statistics are from AI knowledge. Verify them with primary sources.';

interface PeerOrg {
  name: string;
  ein?: string;
  state?: string;
  ntee_code?: string;
  total_revenue?: number | null;
  shared_funders?: number;
}

interface Project {
  id: string;
  name: string;
  description?: string | null;
  location_scope?: { state: string; county?: string }[] | null;
  fields_of_work?: string[] | null;
  funding_types?: string[] | null;
  keywords?: string[] | null;
  budget_min?: number | null;
  budget_max?: number | null;
  is_default?: boolean;
  created_at: string;
  updated_at: string;
  user_id: string;
}

interface ProjectMatch {
  id: string;
  funder_ein: string;
  funder_name?: string;
  match_score: number;
  match_reasons?: any;
  gives_to_peers: boolean;
  computed_at: string;
}

const STATES = [
  'AL','AK','AZ','AR','CA','CO','CT','DE','DC','FL','GA','HI','ID','IL','IN','IA',
  'KS','KY','LA','ME','MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ',
  'NM','NY','NC','ND','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VT',
  'VA','WA','WV','WI','WY',
];

const FUNDING_TYPES = [
  { value: 'general_operating', label: 'General Operating Support' },
  { value: 'project_program', label: 'Project/Program Support' },
  { value: 'capital', label: 'Capital Support' },
  { value: 'capacity_building', label: 'Capacity Building' },
];

type GrantStatus = Pick<TrackedGrant, 'status_id' | 'pipeline_statuses'>;
/** A deadline looked up, what is due when if it isn't simply an application, and the page it is on if not the grant's. */
type FoundDeadline = { deadline: string; steps: string | null; page?: string };
type TabType = 'matches' | 'tracker' | 'calendar' | 'peers' | 'settings';

// Format currency amounts
function fmtCurrency(amount: number | null | undefined): string {
  if (!amount) return '—';
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(amount);
}

export default function ProjectWorkspace() {
  useEffect(() => {
    document.title = 'Project Workspace | FunderMatch';
    const desc = document.querySelector<HTMLMetaElement>('meta[name="description"]');
    if (desc) desc.content = 'Collaborate with your team on a single grant project — tasks, funders, notes.';
  }, []);

  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const { user, loading } = useAuth();

  const [project, setProject] = useState<Project | null>(null);
  const [matches, setMatches] = useState<ProjectMatch[]>([]);
  const [trackedGrants, setTrackedGrants] = useState<TrackedGrant[]>([]);

  // FM-IC-DSC-006: deadline range + sort on the per-project tracker.
  // Audit (2026-05-30) graded DSC-006 PARTIAL because deadline range
  // filtering was not present on the discovery / tracked-grants surface
  // inside a project (only on the cross-project Portfolio view).
  const [grantsShown, setGrantsShown] = useState(ROWS_AT_ONCE);
  const [trackerDeadlineFrom, setTrackerDeadlineFrom] = useState<string>('');
  const [trackerDeadlineTo, setTrackerDeadlineTo] = useState<string>('');
  const [trackerStatusFilter, setTrackerStatusFilter] = useState<string>('all');
  const [trackerSort, setTrackerSort] = useState<'deadline_asc' | 'deadline_desc' | 'amount_desc' | 'added_desc'>('deadline_asc');

  // FM-IC-DSC-006: derived filtered+sorted list for the tracker tab.
  // Computed at render time; trackedGrants is bounded by per-project size
  // so this is cheap and avoids the staleness window of useMemo over a
  // mutable array.
  const filteredTrackedGrants = (() => {
    const fromMs = trackerDeadlineFrom ? new Date(trackerDeadlineFrom).getTime() : null;
    const toMs = trackerDeadlineTo ? new Date(trackerDeadlineTo).getTime() + 86400000 - 1 : null;
    let arr = trackedGrants.slice();
    if (fromMs !== null || toMs !== null) {
      arr = arr.filter((g) => {
        if (!g.deadline) return false;
        const t = new Date(g.deadline).getTime();
        if (fromMs !== null && t < fromMs) return false;
        if (toMs !== null && t > toMs) return false;
        return true;
      });
    }
    if (trackerStatusFilter !== 'all') {
      arr = arr.filter((g) => g.status_id === trackerStatusFilter);
    }
    arr.sort((a, b) => {
      if (trackerSort === 'deadline_asc' || trackerSort === 'deadline_desc') {
        const av = a.deadline ? new Date(a.deadline).getTime() : Number.POSITIVE_INFINITY;
        const bv = b.deadline ? new Date(b.deadline).getTime() : Number.POSITIVE_INFINITY;
        return trackerSort === 'deadline_asc' ? av - bv : bv - av;
      }
      if (trackerSort === 'amount_desc') {
        return (b.amount || 0) - (a.amount || 0);
      }
      return new Date(b.added_at || 0).getTime() - new Date(a.added_at || 0).getTime();
    });
    return arr;
  })();

  const [pipelineStatuses, setPipelineStatuses] = useState<PipelineStatus[]>([]);
  const [peers, setPeers] = useState<PeerOrg[]>([]);
  const [peersLoading, setPeersLoading] = useState(false);
  const [projectLoading, setProjectLoading] = useState(true);
  const [matchesLoading, setMatchesLoading] = useState(true);
  const [trackerLoading, setTrackerLoading] = useState(false);
  const [trackerFailed, setTrackerFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [computing, setComputing] = useState(false);
  // Whether the project had no saved matches when it loaded
  const [noSavedMatches, setNoSavedMatches] = useState(false);

  // Grant detail drawer
  const [selectedGrant, setSelectedGrant] = useState<TrackedGrant | null>(null);
  const [grantTasks, setGrantTasks] = useState<GrantTask[]>([]);
  const [tasksLoad, setTasksLoad] = useState<'loading' | 'ready' | 'failed'>('loading');
  // A teammate's project: grants and tasks may be editable, the rest is its owner's
  const isOwner = !!project && project.user_id === user?.id;
  const [teamCanEdit, setTeamCanEdit] = useState(false);
  const canEdit = isOwner || teamCanEdit;
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerVisible, setDrawerVisible] = useState(false); // for slide animation

  // Deadline auto-fill
  const [fetchingDeadline, setFetchingDeadline] = useState(false);
  const [deadlineFetchNote, setDeadlineFetchNote] = useState<string | null>(null);
  // A deadline the lookup isn't sure of, for the person to accept
  const [suggestedDeadline, setSuggestedDeadline] = useState<FoundDeadline | null>(null);

  // External grant modal
  const [addGrantOpen, setAddGrantOpen] = useState(false);
  const [addGrantError, setAddGrantError] = useState<string | null>(null);
  const [newGrant, setNewGrant] = useState({ funder_name: '', grant_title: '', amount: '', deadline: '', grant_url: '', notes: '', status_slug: 'researching' });

  // CSV import modal
  const [csvImportOpen, setCsvImportOpen] = useState(false);
  // Statuses being saved, by grant: the one chosen last, the last one saved, and the saving
  const statusChanges = useRef(new Map<string, { chosen: GrantStatus; saved: GrantStatus; saves: Promise<void> }>());

  // Task creation
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [newTaskDueDate, setNewTaskDueDate] = useState('');
  const [newTaskAssignee, setNewTaskAssignee] = useState('');
  const [taskError, setTaskError] = useState('');
  // Changes that weren't saved. `what` names one on the page when its grant isn't open.
  const [unsaved, setUnsaved] = useState<{ key: string; grantId: string; what?: string }[]>([]);
  const markSaved = (key: string) => setUnsaved(prev => prev.filter(u => u.key !== key));
  const markUnsaved = (key: string, grantId: string, what?: string) =>
    setUnsaved(prev => [...prev.filter(u => u.key !== key), { key, grantId, what }]);
  const isUnsaved = (key: string) => unsaved.some(u => u.key === key);
  // Notes typed but not saved yet, by grant
  const typedNotes = useRef(new Map<string, string>());
  const notesSaves = useRef(Promise.resolve());
  // Requirements whose new checklist item is being saved
  const [addingItem, setAddingItem] = useState<string[]>([]);

  // Compliance
  const [complianceItems, setComplianceItems] = useState<ComplianceRequirement[]>([]);
  const [complianceLoad, setComplianceLoad] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [complianceError, setComplianceError] = useState('');
  const [showComplianceForm, setShowComplianceForm] = useState(false);
  const [newCompTitle, setNewCompTitle] = useState('');
  const [newCompType, setNewCompType] = useState('narrative_report');
  const [newCompDue, setNewCompDue] = useState('');
  const [newCompAssignee, setNewCompAssignee] = useState('');
  const [compAttachment, setCompAttachment] = useState<File | null>(null);
  // FM-IC-RPT-002: per-requirement new-deliverable input text
  const [newDeliverableText, setNewDeliverableText] = useState<Record<string, string>>({});

  // Share link
  const [showShareDialog, setShowShareDialog] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const closeDeleteDialog = useCallback(() => setShowDeleteDialog(false), []);

  // AI Draft
  const [aiDraft, setAiDraft] = useState<string | null>(null);
  const [aiDraftLoading, setAiDraftLoading] = useState(false);
  const [aiDraftEditable, setAiDraftEditable] = useState(false);
  const [aiDraftError, setAiDraftError] = useState('');
  // What to know about the draft shown, e.g. documents that weren't used
  const [aiDraftNotes, setAiDraftNotes] = useState<string[]>([]);
  // The latest draft request; one for a grant no longer shown is dropped
  const draftRequest = useRef(0);
  // The open grant's saved draft being read, and what came of it
  const savedDraft = useRef<Promise<SavedDraft> | null>(null);
  // When the open grant's saved draft was written, if it has been read
  const writtenAt = useRef<string | undefined>(undefined);
  // Grants whose draft this page has asked for and not had yet
  const generating = useRef(new Set<string>());
  // Grants removed since the page opened: nothing of theirs can be saved
  const removedGrants = useRef(new Set<string>());
  // For drafts the server couldn't save: whether their statistics are unverified, to save with them
  const unsavedDrafts = useRef(new Map<string, boolean>());
  const [draftSaveState, setDraftSaveState] = useState<SaveState>('saved');
  // Asked before a new draft takes the place of the one shown
  const [confirmingRedraft, setConfirmingRedraft] = useState(false);

  // Reference documents for AI draft
  const [refDocs, setRefDocs] = useState<{ id: string; title: string; file_name: string | null; source_type: string; created_at: string; storage_path: string | null }[]>([]);
  const [refUploading, setRefUploading] = useState(false);
  const [refDocError, setRefDocError] = useState('');
  const refFileInput = useRef<HTMLInputElement>(null);

  // Drawer accordion sections
  const [drawerSection, setDrawerSection] = useState<string>('overview');

  // Animated drawer open/close helpers
  const openDrawer = useCallback(() => {
    setDrawerOpen(true);
    // Allow the DOM to mount, then trigger the slide-in on next frame
    requestAnimationFrame(() => {
      requestAnimationFrame(() => setDrawerVisible(true));
    });
  }, []);

  // The grant the drawer is about, for answers that arrive after it changes
  const openGrantId = useRef<string | null>(null);
  const closeDrawer = useCallback(() => {
    // Save what is being typed: a box taken off the page while in use doesn't
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    // Its messages have been seen; notes keep theirs, as their text is still waiting
    setUnsaved(prev => prev.filter(u => u.grantId !== openGrantId.current || u.key.startsWith('notes:')));
    setDrawerVisible(false);
    // Wait for the CSS transition to finish before unmounting
    setTimeout(() => setDrawerOpen(false), 300);
  }, []);

  // Editable fields for settings tab
  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editStates, setEditStates] = useState<string[]>([]);
  const [editNtee, setEditNtee] = useState<string[]>([]);
  const [editFundingTypes, setEditFundingTypes] = useState<string[]>([]);
  const [editBudgetMin, setEditBudgetMin] = useState<string>('');
  const [editBudgetMax, setEditBudgetMax] = useState<string>('');

  // Custom pipeline status form
  const [showStatusForm, setShowStatusForm] = useState(false);
  const [newStatusName, setNewStatusName] = useState('');
  const [newStatusColor, setNewStatusColor] = useState('#3b82f6');
  const [newStatusIsTerminal, setNewStatusIsTerminal] = useState(false);

  // Calendar state
  const [calendarDate, setCalendarDate] = useState(new Date());

  const activeTab = useMemo<TabType>(() => {
    const path = location.pathname;
    if (path.includes('/tracker')) return 'tracker';
    if (path.includes('/calendar')) return 'calendar';
    if (path.includes('/peers')) return 'peers';
    if (path.includes('/settings')) return 'settings';
    return 'matches';
  }, [location.pathname]);

  const handleTabChange = (tab: TabType) => {
    navigate(tab === 'matches' ? `/projects/${id}` : `/projects/${id}/${tab}`);
  };

  useEffect(() => {
    if (!loading && user && id) loadProjectData();
  }, [id, user?.id, loading]);

  const populateEditFields = (p: Project) => {
    setEditName(p.name);
    setEditDesc(p.description || '');
    setEditStates(p.location_scope?.map(l => l.state) || []);
    setEditNtee(p.fields_of_work || []);
    setEditFundingTypes(p.funding_types || []);
    setEditBudgetMin(p.budget_min ? String(p.budget_min) : '');
    setEditBudgetMax(p.budget_max ? String(p.budget_max) : '');
  };

  const loadProjectData = async () => {
    try {
      setProjectLoading(true);
      setError(null);

      const { data: projectData, error: projectError } = await supabase
        .from('projects').select('*').eq('id', id).single();

      if (projectError) throw projectError;
      if (!projectData) { navigate('/dashboard'); return; }

      setProject(projectData);
      populateEditFields(projectData);

      await loadMatches();

      // Load tracked grants and pipeline statuses
      loadTrackerData();

      // Load peer organizations
      loadPeers(projectData);
    } catch (err) {
      console.error('Error loading project:', err);
      setError('Failed to load project data.');
    } finally {
      setProjectLoading(false);
      setMatchesLoading(false);
    }
  };

  const matchesFailed = useRef(false);
  const loadMatches = async () => {
    setMatchesLoading(true);
    const { data: matchesData, error: matchesError } = await supabase
      .from('project_matches').select('*').eq('project_id', id).order('match_score', { ascending: false });
    matchesFailed.current = !!matchesError;
    if (matchesData) setMatches(matchesData);
    setNoSavedMatches(!matchesError && matchesData?.length === 0);
    setMatchesLoading(false);
  };

  const loadTrackerData = useCallback(async () => {
    const load = latestLoad.current[TRACKED_GRANTS_URL] = (latestLoad.current[TRACKED_GRANTS_URL] ?? 0) + 1;
    const isLatest = () => latestLoad.current[TRACKED_GRANTS_URL] === load;
    setTrackerLoading(true);
    try {
      const headers = await getEdgeFunctionHeaders();

      // Load pipeline statuses
      const statusRes = await fetch(`${PIPELINE_STATUSES_URL}?project_id=${id}`, { headers });
      if (statusRes.ok) {
        const statuses = await statusRes.json();
        setPipelineStatuses(statuses);
      }

      // Load tracked grants for this project
      let data, saves;
      do {
        // Again if a change was saved meanwhile, as this may not have it
        saves = savesMade.current[TRACKED_GRANTS_URL];
        const grantsRes = await fetch(`${TRACKED_GRANTS_URL}?project_id=${id}`, { headers });
        // No longer a project they can open
        if (grantsRes.status === 404) setProject(null);
        if (!grantsRes.ok) throw new Error(`Grants failed to load: ${grantsRes.status}`);
        data = await grantsRes.json();
      } while (isLatest() && saves !== savesMade.current[TRACKED_GRANTS_URL]);
      if (!isLatest()) return;
      setTeamCanEdit(data.can_edit === true);
      setTrackedGrants((data.grants || []).filter((g: TrackedGrant) => !removedGrants.current.has(g.id)).map((g: TrackedGrant) => ({ ...g, ...statusChanges.current.get(g.id)?.chosen })));
      setTrackerFailed(false);
    } catch (err) {
      console.error('Error loading tracker:', err);
      if (isLatest()) setTrackerFailed(true);
    } finally {
      if (isLatest()) setTrackerLoading(false);
    }
  }, [id]);

  const loadPeers = async (proj: Project) => {
    setPeersLoading(true);
    try {
      const mission = proj.description || proj.name;
      const states = proj.location_scope?.map(l => l.state) || [];
      const locationServed = states.length > 0 ? states.join(', ') : undefined;
      let budgetBand: string = 'prefer_not_to_say';
      if (proj.budget_min || proj.budget_max) {
        const amt = proj.budget_max || proj.budget_min || 0;
        if (amt <= 50000) budgetBand = 'under_50k';
        else if (amt <= 250000) budgetBand = '50k_250k';
        else if (amt <= 1000000) budgetBand = '250k_1m';
        else if (amt <= 5000000) budgetBand = '1m_5m';
        else budgetBand = 'over_5m';
      }

      const headers = await getEdgeFunctionHeaders();
      const res = await fetch(SUGGEST_PEERS_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ mission, locationServed, budgetBand }),
      });

      if (!res.ok) { setPeers([]); return; }

      const data = await res.json();
      const peerDetails: Array<{ name: string; state: string; city: string }> = data.peerDetails || [];
      const peerNames: string[] = Array.isArray(data.peers) ? data.peers : [];

      if (peerNames.length === 0) { setPeers([]); return; }

      const enriched = await Promise.all(peerNames.map(async (peerName, i): Promise<PeerOrg> => {
        const detail = peerDetails[i];
        let matched: any = null;
        const peerState = detail?.state || '';

        if (peerState) {
          const { data: stateMatches } = await supabase
            .from('recipient_organizations')
            .select('ein, name, primary_state, ntee_code, total_funding, funder_count')
            .ilike('name', `%${peerName}%`).eq('primary_state', peerState)
            .order('funder_count', { ascending: false }).limit(1);
          if (stateMatches?.length) matched = stateMatches[0];
        }
        if (!matched && states.length > 0) {
          const { data: stateMatches } = await supabase
            .from('recipient_organizations')
            .select('ein, name, primary_state, ntee_code, total_funding, funder_count')
            .ilike('name', `%${peerName}%`).in('primary_state', states)
            .order('funder_count', { ascending: false }).limit(1);
          if (stateMatches?.length) matched = stateMatches[0];
        }
        if (!matched) {
          // Anywhere: only organizations with grants on record (or not from
          // the IRS file), so a same-named IRS-file row elsewhere isn't taken
          // for the peer.
          const { data: anyMatches } = await supabase
            .from('recipient_organizations')
            .select('ein, name, primary_state, ntee_code, total_funding, funder_count')
            .ilike('name', `%${peerName}%`)
            .or('source.is.null,grant_count.gt.0')
            .order('funder_count', { ascending: false }).limit(1);
          if (anyMatches?.length) matched = anyMatches[0];
        }

        return matched ? {
          name: matched.name || peerName, ein: matched.ein, state: matched.primary_state,
          ntee_code: matched.ntee_code, total_revenue: matched.total_funding, shared_funders: matched.funder_count || 0,
        } : { name: peerName, state: peerState || undefined };
      }));
      setPeers(enriched);
    } catch (err) {
      console.error('Error loading peers:', err);
      setPeers([]);
    } finally {
      setPeersLoading(false);
    }
  };

  // Saving the settings can start a second run while one is going: the latest wins
  const latestCompute = useRef(0);

  const computeMatches = async (proj?: Project) => {
    const p = proj || project;
    if (!p || !id) return;
    const run = ++latestCompute.current;
    try {
      setComputing(true); setMatchesLoading(true); setError(null); setNoSavedMatches(false);
      const headers = await getEdgeFunctionHeaders();
      let updateError: unknown = null;
      try {
        await updateMatches(supabase, p, headers);
      } catch (err) {
        updateError = err;
      }
      if (run !== latestCompute.current) return;

      // Even after a failure, show what is saved now
      const { data: matchesData, error: loadError } = await supabase
        .from('project_matches').select('*').eq('project_id', id).order('match_score', { ascending: false });
      matchesFailed.current = !!loadError;
      if (!loadError) setMatches(matchesData || []);
      if (updateError || loadError) throw updateError || loadError;
    } catch (err: any) {
      console.error('Error computing matches:', err);
      if (run === latestCompute.current) setError(err.message || 'Failed to compute matches.');
    } finally {
      if (run === latestCompute.current) { setComputing(false); setMatchesLoading(false); }
    }
  };

  // Onboarding's search may have been cut short, and older projects never had one
  useEffect(() => {
    if (id && activeTab === 'matches' && searchesOnOpening(id, isOwner, noSavedMatches)) computeMatches();
  }, [id, activeTab, isOwner, noSavedMatches]);

  // Save a funder to the tracker (tracked_grants)
  const handleSaveFunder = async (funderEin: string, funderName: string) => {
    if (trackedGrants.some(tg => tg.funder_ein === funderEin)) return;
    try {
      const headers = await getEdgeFunctionHeaders();
      const res = await fetch(TRACKED_GRANTS_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({
          project_id: id,
          funder_ein: funderEin,
          funder_name: funderName,
          source: 'ai_match',
          status_slug: 'researching',
        }),
      });
      if (res.ok) {
        await loadTrackerData();
      }
    } catch (err) {
      console.error('Error saving funder:', err);
    }
  };

  // Update grant status: shown at once, saved one at a time for each grant, and back to the last one saved if the latest fails
  const handleUpdateGrantStatus = (grantId: string, statusId: string) => {
    const grant = trackedGrants.find(g => g.id === grantId);
    if (!grant) return;
    const show = (status: GrantStatus) => {
      setTrackedGrants(prev => prev.map(g => g.id === grantId ? { ...g, ...status } : g));
      setSelectedGrant(prev => prev?.id === grantId ? { ...prev, ...status } : prev);
    };
    const chosen: GrantStatus = { status_id: statusId, pipeline_statuses: pipelineStatuses.find(s => s.id === statusId) ?? grant.pipeline_statuses };
    const waiting = statusChanges.current.get(grantId);
    const saved = waiting?.saved ?? { status_id: grant.status_id, pipeline_statuses: grant.pipeline_statuses };
    show(chosen);
    markSaved(`status:${grantId}`);
    const saves = (waiting?.saves ?? Promise.resolve()).then(async () => {
      const ok = await saveChange(TRACKED_GRANTS_URL, { id: grantId, status_id: statusId });
      const change = statusChanges.current.get(grantId)!;
      if (ok) change.saved = chosen;
      if (change.chosen !== chosen) return;
      statusChanges.current.delete(grantId);
      show(change.saved);
      if (!ok) markUnsaved(`status:${grantId}`, grantId, 'The status');
    });
    statusChanges.current.set(grantId, { chosen, saved, saves });
  };

  // Update grant fields
  const handleUpdateGrant = async (grantId: string, updates: Partial<TrackedGrant>) => {
    if (!await saveChange(TRACKED_GRANTS_URL, { id: grantId, ...updates })) return false;
    setTrackedGrants(prev => prev.map(g => g.id === grantId ? { ...g, ...updates } : g));
    return true;
  };

  // One save at a time, always of the latest text, which stays until it is saved
  const saveNotes = (grantId: string) => {
    notesSaves.current = notesSaves.current.then(async () => {
      const notes = typedNotes.current.get(grantId);
      if (notes === undefined) return;
      markSaved(`notes:${grantId}`);
      if (!await handleUpdateGrant(grantId, { notes })) markUnsaved(`notes:${grantId}`, grantId, 'The notes');
      else if (typedNotes.current.get(grantId) === notes) typedNotes.current.delete(grantId);
    });
  };

  const saveDeadline = async (grantId: string, { deadline, steps }: FoundDeadline) => {
    const key = `deadline:${grantId}`;
    markSaved(key);
    const saved = await handleUpdateGrant(grantId, { deadline, deadline_sync_note: steps });
    if (saved) setSelectedGrant(prev => prev?.id === grantId ? { ...prev, deadline, deadline_sync_note: steps } : prev);
    else markUnsaved(key, grantId, 'The deadline');
    return saved;
  };

  const acceptDeadline = async (grantId: string, deadline: FoundDeadline) => {
    setDeadlineFetchNote(null);
    // It stays until it is saved, unless another lookup has replaced it
    if (await saveDeadline(grantId, deadline) && openGrantId.current === grantId) {
      setSuggestedDeadline(prev => prev === deadline ? null : prev);
    }
  };

  // Auto-fill deadline from funder website
  const autoFillDeadline = async () => {
    if (!selectedGrant?.grant_url || fetchingDeadline) return;
    const showNote = (note: string) => { if (openGrantId.current === selectedGrant.id) setDeadlineFetchNote(note); };
    setFetchingDeadline(true);
    setDeadlineFetchNote(null);
    setSuggestedDeadline(null);
    markSaved(`deadline:${selectedGrant.id}`);
    try {
      const headers = await getEdgeFunctionHeaders();
      const resp = await fetch(FETCH_DEADLINE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ url: selectedGrant.grant_url, funder_name: selectedGrant.funder_name }),
      });
      if (!resp.ok && resp.status !== 400) throw new Error(`Lookup failed: ${resp.status}`);
      const data = await resp.json();
      if (data.deadline) {
        const page = data.url && data.url !== selectedGrant.grant_url ? data.url : undefined;
        const found: FoundDeadline = { deadline: data.deadline, steps: data.steps ?? null, page };
        const day = showDay(data.deadline, { month: 'long', day: 'numeric', year: 'numeric' }, 'en-US');
        if (!data.sure) {
          showNote((isPast(data.deadline)
            ? `The page gives ${day}, which has passed.`
            : `It may be ${day}. Check ${page ? 'the page it was found on' : "the grant's page"}.`) + (data.steps ? ` ${data.steps}.` : ''));
          if (openGrantId.current === selectedGrant.id) setSuggestedDeadline(found);
        } else if (await saveDeadline(selectedGrant.id, found)) {
          showNote(`Set to ${day}`);
        } else {
          showNote(`Found ${day}, but it wasn't saved. Try again.`);
        }
      } else {
        showNote(data.notes || data.error || 'No deadline found on that page');
      }
    } catch {
      showNote("The deadline couldn't be looked up. Try again.");
    } finally {
      setFetchingDeadline(false);
    }
  };

  // Delete grant
  const handleDeleteGrant = async (grantId: string) => {
    markSaved(`removal:${grantId}`);
    try {
      const headers = await getEdgeFunctionHeaders();
      const res = await fetch(`${TRACKED_GRANTS_URL}?grant_id=${grantId}`, { method: 'DELETE', headers });
      // 404: someone else has already removed it
      if (!res.ok && res.status !== 404) throw new Error(`Failed to remove: ${res.status}`);
      // Its draft went with it, and edits to it can't save any more
      removedGrants.current.add(grantId);
      saver.discard(grantId);
      typedNotes.current.delete(grantId);
      setTrackedGrants(prev => prev.filter(g => g.id !== grantId));
      if (selectedGrant?.id === grantId) { setSelectedGrant(null); closeDrawer(); }
    } catch (err) {
      console.error('Error deleting grant:', err);
      markUnsaved(`removal:${grantId}`, grantId, 'removal');
    }
  };

  // Add external grant
  const handleAddExternalGrant = async () => {
    setAddGrantError(null);
    // Required-field validation with a customer-friendly message
    const missing: string[] = [];
    if (!newGrant.funder_name.trim()) missing.push('Funder Name');
    if (!newGrant.status_slug) missing.push('Status');
    if (missing.length > 0) {
      setAddGrantError(`Please fill in the required field${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}.`);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const headers = await getEdgeFunctionHeaders();
      const res = await fetch(TRACKED_GRANTS_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({
          project_id: id,
          funder_name: newGrant.funder_name.trim(),
          grant_title: newGrant.grant_title.trim() || null,
          amount: newGrant.amount || null,
          deadline: newGrant.deadline || null,
          grant_url: newGrant.grant_url.trim() || null,
          notes: newGrant.notes.trim() || null,
          status_slug: newGrant.status_slug,
          is_external: true,
          source: 'manual',
        }),
      });
      if (res.ok) {
        setAddGrantOpen(false);
        setAddGrantError(null);
        setNewGrant({ funder_name: '', grant_title: '', amount: '', deadline: '', grant_url: '', notes: '', status_slug: 'researching' });
        await loadTrackerData();
      } else {
        const errBody = await res.json().catch(() => ({}));
        setAddGrantError(friendlyError(errBody.error || `Failed to add grant (HTTP ${res.status})`));
      }
    } catch (err) {
      console.error('Error adding grant:', err);
      setAddGrantError(friendlyError(err, 'Failed to add grant. Please try again.'));
    } finally {
      setSaving(false);
    }
  };

  // Open grant detail drawer
  const openGrantDetail = async (grant: TrackedGrant) => {
    const reopened = openGrantId.current === grant.id;
    openGrantId.current = grant.id;
    setSelectedGrant({ ...grant, notes: typedNotes.current.get(grant.id) ?? grant.notes });
    openDrawer();
    setDrawerSection('overview');
    // Reopening a grant keeps its draft, or the one being written
    if (!reopened) {
      draftRequest.current++;
      setAiDraftLoading(false);
      setAiDraft(null);
      setAiDraftEditable(false);
      setAiDraftError('');
      setAiDraftNotes([]);
      setConfirmingRedraft(false);
      setRefDocs([]);
      setGrantTasks([]);
      setTasksLoad('loading');
      setTaskError('');
      setNewTaskTitle('');
      setNewTaskDueDate('');
      setNewTaskAssignee('');
      setComplianceItems([]);
      setComplianceLoad('loading');
      setComplianceError('');
      setNewCompTitle('');
      setNewCompDue('');
      setNewCompAssignee('');
      setCompAttachment(null);
      setShowComplianceForm(false);
      savedDraft.current = null;
      writtenAt.current = undefined;
    }
    if (isOwner) loadSavedDraft(grant.id).catch(err => console.error('Error loading saved draft:', err));
    setDeadlineFetchNote(null);
    setSuggestedDeadline(null);
    loadTasks(grant.id);
    // Load reference docs
    setRefDocError('');
    if (isOwner) {
      loadRefDocs(grant.id).catch(err => console.error('Error loading reference documents:', err));
      // Load compliance
      loadCompliance(grant.id);
    }
  };

  // The open grant's rows, or none when they can't be loaded; only the latest request counts
  const latestLoad = useRef<Record<string, number>>({});
  const savesMade = useRef<Record<string, number>>({});
  const loadGrantRows = async <T,>(url: string, grantId: string, setRows: (rows: T[]) => void, setLoad: (state: 'loading' | 'ready' | 'failed') => void): Promise<void> => {
    const load = latestLoad.current[url] = (latestLoad.current[url] ?? 0) + 1;
    const saves = savesMade.current[url];
    let rows: T[] | null = null;
    try {
      const res = await fetch(`${url}?grant_id=${grantId}`, { headers: await getEdgeFunctionHeaders() });
      if (!res.ok) throw new Error(`Failed to load: ${res.status}`);
      rows = await res.json();
    } catch (err) {
      console.error('Error loading the grant:', err);
    }
    if (openGrantId.current !== grantId || latestLoad.current[url] !== load) return;
    // Something was saved meanwhile, so these rows may be from before it
    if (rows && savesMade.current[url] !== saves) return loadGrantRows(url, grantId, setRows, setLoad);
    setRows(rows ?? []);
    setLoad(rows ? 'ready' : 'failed');
  };
  const loadTasks = (grantId: string) => loadGrantRows(GRANT_TASKS_URL, grantId, setGrantTasks, setTasksLoad);
  const loadCompliance = (grantId: string) => loadGrantRows<ComplianceRequirement>(COMPLIANCE_URL, grantId, rows => {
    checklists.current.clear();
    setComplianceItems(rows);
  }, setComplianceLoad);

  // Whether a change to a task or requirement was saved
  const saveChange = async (url: string, change: object) => {
    try {
      const headers = await getEdgeFunctionHeaders();
      const res = await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(change) });
      if (!res.ok) throw new Error(`Failed to save: ${res.status}`);
      savesMade.current[url] = (savesMade.current[url] ?? 0) + 1;
      return true;
    } catch (err) {
      console.error('Error saving a change:', err);
      return false;
    }
  };

  // Add task to grant
  const handleAddTask = async () => {
    if (!newTaskTitle.trim() || !selectedGrant) return;
    const showError = (message: string) => {
      if (openGrantId.current === selectedGrant.id) setTaskError(message);
      markUnsaved('new task', selectedGrant.id, `The new task "${newTaskTitle.trim()}"`);
    };
    setTaskError('');
    try {
      const headers = await getEdgeFunctionHeaders();
      const res = await fetch(GRANT_TASKS_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({
          tracked_grant_id: selectedGrant.id,
          project_id: id,
          title: newTaskTitle.trim(),
          due_date: newTaskDueDate || null,
          assignee_email: newTaskAssignee.trim() || null,
        }),
      });
      if (res.ok) {
        const task = await res.json();
        savesMade.current[GRANT_TASKS_URL] = (savesMade.current[GRANT_TASKS_URL] ?? 0) + 1;
        if (openGrantId.current !== selectedGrant.id) return;
        setGrantTasks(prev => [...prev.filter(t => t.id !== task.id), task]);
        setNewTaskTitle('');
        setNewTaskDueDate('');
        setNewTaskAssignee('');
      } else {
        const data = await res.json().catch(() => ({}));
        showError(data?.error || 'Failed to add the task.');
      }
    } catch (err) {
      console.error('Error adding task:', err);
      showError('Failed to add the task.');
    }
  };

  // Toggle task status
  const handleToggleTask = async (grantId: string, { id: taskId, status, title }: GrantTask) => {
    const newStatus = status === 'done' ? 'todo' : 'done';
    markSaved(taskId);
    if (await saveChange(GRANT_TASKS_URL, { id: taskId, status: newStatus })) {
      setGrantTasks(prev => prev.map(t => t.id === taskId ? { ...t, status: newStatus as any } : t));
    } else markUnsaved(taskId, grantId, `The change to "${title}"`);
  };

  const handleAddCompliance = async () => {
    if (!newCompTitle.trim() || !selectedGrant) return;
    setComplianceError('');
    try {
      const headers = await getEdgeFunctionHeaders();
      const res = await fetch(COMPLIANCE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({
          tracked_grant_id: selectedGrant.id,
          project_id: id,
          title: newCompTitle.trim(),
          type: newCompType,
          due_date: newCompDue || null,
          assignee_email: newCompAssignee.trim() || undefined,
          deliverables: [],
          attachments: compAttachment
            ? [{ name: compAttachment.name, url: null, uploaded_at: new Date().toISOString() }]
            : [],
        }),
      });
      if (!res.ok) throw new Error(`Failed to add: ${res.status}`);
      const item = await res.json();
      savesMade.current[COMPLIANCE_URL] = (savesMade.current[COMPLIANCE_URL] ?? 0) + 1;
      if (openGrantId.current !== selectedGrant.id) return;
      setComplianceItems(prev => [...prev.filter(c => c.id !== item.id), item]);
      setNewCompTitle('');
      setNewCompDue('');
      setNewCompAssignee('');
      setCompAttachment(null);
      setShowComplianceForm(false);
    } catch (err) {
      console.error('Error adding compliance:', err);
      if (openGrantId.current === selectedGrant.id) setComplianceError("The requirement wasn't added. Try again.");
      markUnsaved('new requirement', selectedGrant.id, `The new requirement "${newCompTitle.trim()}"`);
    }
  };

  const handleUpdateComplianceStatus = async (grantId: string, { id: compId, title }: ComplianceRequirement, status: string) => {
    markSaved(compId);
    if (await saveChange(COMPLIANCE_URL, { id: compId, status })) {
      setComplianceItems(prev => prev.map(c => c.id === compId ? { ...c, status: status as any } : c));
    } else markUnsaved(compId, grantId, `The change to "${title}"`);
  };

  // FM-IC-RPT-002: a requirement's checklist saves whole, so its changes save one at a time, each on top of the last
  const checklists = useRef(new Map<string, ComplianceDeliverable[]>());
  const checklistSaves = useRef(Promise.resolve(true));
  const changeChecklist = (grantId: string, comp: ComplianceRequirement, change: (saved: ComplianceDeliverable[]) => ComplianceDeliverable[]) => {
    const key = `checklist:${comp.id}`;
    markSaved(key);
    return checklistSaves.current = checklistSaves.current.then(async () => {
      const deliverables = change(checklists.current.get(comp.id) ?? comp.deliverables ?? []);
      if (!await saveChange(COMPLIANCE_URL, { id: comp.id, deliverables })) { markUnsaved(key, grantId, `The checklist of "${comp.title}"`); return false; }
      checklists.current.set(comp.id, deliverables);
      setComplianceItems(prev => prev.map(c => c.id === comp.id ? { ...c, deliverables } : c));
      return true;
    });
  };

  const handleAddDeliverable = async (grantId: string, comp: ComplianceRequirement) => {
    const text = (newDeliverableText[comp.id] || '').trim();
    if (!text || addingItem.includes(comp.id)) return;
    setAddingItem(prev => [...prev, comp.id]);
    const added = await changeChecklist(grantId, comp, saved => [...saved, { id: (crypto.randomUUID?.() ?? String(Date.now())), text, done: false }]);
    if (added) setNewDeliverableText(prev => ({ ...prev, [comp.id]: '' }));
    setAddingItem(prev => prev.filter(c => c !== comp.id));
  };

  const handleToggleDeliverable = (grantId: string, comp: ComplianceRequirement, deliverableId: string, done: boolean) =>
    changeChecklist(grantId, comp, saved => saved.map(d => d.id === deliverableId ? { ...d, done } : d));

  // Edits to a draft save as they are typed
  const [saver] = useState(() => draftSaver(
    async (grantId, text) => {
      const row = unsavedDrafts.current.has(grantId)
        ? { content: text, unverified_statistics: unsavedDrafts.current.get(grantId) }
        : { content: text };
      const { data, error } = await supabase
        .from('tracked_grant_drafts')
        .update(row)
        .eq('tracked_grant_id', grantId)
        .select('tracked_grant_id');
      if (error) throw error;
      if (data.length > 0) { unsavedDrafts.current.delete(grantId); return; }
      // Its first draft, which the server couldn't save
      const { error: insertError } = await supabase
        .from('tracked_grant_drafts')
        .insert({ tracked_grant_id: grantId, user_id: (await supabase.auth.getUser()).data.user?.id, ...row });
      if (insertError) throw insertError;
      unsavedDrafts.current.delete(grantId);
    },
    (grantId, state) => { if (openGrantId.current === grantId) setDraftSaveState(state); },
  ));
  useEffect(() => {
    const onHide = () => { if (document.visibilityState === 'hidden') saver.flush(); };
    const onLeave = (e: BeforeUnloadEvent) => { if (saver.hasUnsaved() || typedNotes.current.size > 0 || statusChanges.current.size > 0) { saver.flush(); e.preventDefault(); } };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('beforeunload', onLeave);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('beforeunload', onLeave);
      savedDraft.current = null;
      draftRequest.current++;
      saver.flush();
      typedNotes.current.forEach((_, grantId) => saveNotes(grantId));
    };
  }, [saver]);

  // Shows the open grant's saved draft, once any being written is done. Read once, unless that failed.
  // `before` is for a caller that asked for a new one: when the draft it had was written, 'none' or 'unknown'.
  const loadSavedDraft = (grantId: string, before?: string): Promise<SavedDraft> => {
    if (savedDraft.current) return savedDraft.current;
    let loading: Promise<SavedDraft> | null = null;
    const current = () => savedDraft.current === loading;
    loading = (async () => {
      // Edits made just before the grant was closed come first
      await saver.flush();
      const giveUp = Date.now() + WRITING_MS;
      let waited = false;
      let known = before;
      let failedReads = 0;
      for (;;) {
        // Read before the row is, so a draft that arrives in between is waited for once more
        const asked = generating.current.has(grantId);
        const { data, error } = await supabase
          .from('tracked_grant_drafts')
          .select('content, unverified_statistics, created_at, being_written')
          .eq('tracked_grant_id', grantId)
          .maybeSingle();
        if (!current()) return 'none';
        // A lost connection may come back while the draft is still being written
        failedReads = error ? failedReads + 1 : 0;
        const retry = failedReads > 0 && failedReads < 5 && (waited || before !== undefined);
        if ((asked || data?.being_written || retry) && Date.now() < giveUp) {
          known ??= data?.created_at;
          waited = true;
          setAiDraftLoading(true);
          await new Promise(resolve => setTimeout(resolve, 3000));
          if (!current()) return 'none';
          continue;
        }
        if (waited) setAiDraftLoading(false);
        // Text that wouldn't save is newer than what the database has
        const unsaved = saver.unsavedText(grantId);
        if (error && unsaved === undefined) throw error;
        const content = unsaved ?? data?.content;
        if (!content?.trim()) return 'none';
        if (data) writtenAt.current = data.created_at;
        setAiDraft(content);
        setAiDraftNotes(unsavedDrafts.current.get(grantId) ?? data?.unverified_statistics ? [UNVERIFIED_NOTE] : []);
        setDraftSaveState(unsaved === undefined ? 'saved' : 'failed');
        if ((!waited && before === undefined) || !data || known === 'unknown' || known === data.created_at) return 'saved';
        savedDraft.current = Promise.resolve('saved');
        return 'written';
      }
    })();
    savedDraft.current = loading;
    loading.catch(() => { if (current()) savedDraft.current = null; });
    return loading;
  };

  // AI Draft generation. A draft the grant already has is only replaced when that is asked for.
  const handleGenerateDraft = async (grant?: TrackedGrant, replace = false) => {
    const target = grant || selectedGrant;
    if (!target) return;
    const writing = aiDraftLoading && openGrantId.current === target.id;
    // From a row: that grant's drawer, not the one opened last
    if (grant) openGrantDetail(grant);
    setDrawerSection('draft');
    if (writing) return;
    const request = ++draftRequest.current;
    setConfirmingRedraft(false);
    setAiDraftError('');
    setAiDraftLoading(true);
    let kept: SavedDraft;
    try {
      kept = await loadSavedDraft(target.id);
    } catch {
      if (draftRequest.current !== request) return;
      setAiDraftLoading(false);
      setAiDraftError("We couldn't check for a saved draft, so no new one was started. Please try again.");
      return;
    }
    if (draftRequest.current !== request) return;
    // One that was being written has just arrived: that is the draft asked for
    if (kept === 'written' || (kept === 'saved' && !replace)) {
      setAiDraftLoading(false);
      setConfirmingRedraft(kept === 'saved');
      return;
    }
    setAiDraftLoading(true);
    const before = kept === 'saved' ? writtenAt.current ?? 'unknown' : 'none';
    generating.current.add(target.id);
    await saver.flush();
    let data: any = null;
    let error = 'Draft generation failed. Please try again.';
    try {
      const docs = await loadRefDocs(target.id);
      const headers = await getEdgeFunctionHeaders();
      const res = await fetch(AI_DRAFT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({
          grant_id: target.id,
          project_id: id,
          reference_doc_ids: docs.map(d => d.id),
        }),
      });
      const body = await res.json();
      if (res.ok) data = body;
      else error = body?.error || error;
    } catch (err) { console.error('Error generating draft:', err); }
    if (data?.draft) {
      saver.discard(target.id);
      unsavedDrafts.current.delete(target.id);
      // One the server couldn't save is saved from here
      if (!data.saved && !removedGrants.current.has(target.id)) {
        unsavedDrafts.current.set(target.id, Boolean(data.unverified_statistics));
        saver.edit(target.id, data.draft);
      }
    }
    generating.current.delete(target.id);
    if (draftRequest.current !== request) return;
    if (!data?.draft) {
      // The server may still be writing it, when only the connection was lost
      savedDraft.current = null;
      const after = await loadSavedDraft(target.id, before).catch(() => 'none');
      if (draftRequest.current !== request) return;
      setAiDraftLoading(false);
      if (after !== 'written') setAiDraftError(error);
      return;
    }
    setAiDraftLoading(false);
    // Read again before this one is replaced
    savedDraft.current = null;
    setAiDraft(data.draft);
    setAiDraftEditable(false);
    if (data.saved) setDraftSaveState('saved');
    const unused = data.reference_docs_unused || 0;
    setAiDraftNotes([
      unused > 0 && `${unused} reference document${unused !== 1 ? 's were' : ' was'} not used: up to 3 files are read, newest first, and scanned pages can't be read.`,
      data.unverified_statistics && UNVERIFIED_NOTE,
    ].filter((note): note is string => Boolean(note)));
  };

  // Reference document management
  const loadRefDocs = useCallback(async (grantId: string) => {
    const { data, error } = await supabase
      .from('application_knowledge_base')
      .select('id, title, file_name, source_type, created_at, storage_path')
      .eq('user_id', user!.id)
      .eq('tracked_grant_id', grantId)
      .order('created_at', { ascending: false });
    if (error) throw error;
    if (openGrantId.current === grantId) setRefDocs(data || []);
    return data || [];
  }, [user]);

  const handleRefDocUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !selectedGrant || !user) return;
    try {
      setRefUploading(true);
      setRefDocError('');
      const ext = file.name.split('.').pop();
      const storagePath = `reference-docs/${user.id}/${selectedGrant.id}/${Date.now()}.${ext}`;

      // Upload to storage
      const { error: uploadErr } = await supabase.storage
        .from('grant-uploads')
        .upload(storagePath, file, { cacheControl: '3600', upsert: false });
      if (uploadErr) throw uploadErr;

      // Read text content for .txt files; for other types, store placeholder
      let content = `[Uploaded file: ${file.name}]`;
      if (file.type === 'text/plain') {
        content = await file.text();
      }

      // Create KB entry
      const { error: dbErr } = await supabase
        .from('application_knowledge_base')
        .insert({
          user_id: user.id,
          project_id: id,
          tracked_grant_id: selectedGrant.id,
          title: file.name.replace(/\.[^/.]+$/, ''),
          source_type: 'reference_doc',
          content,
          file_name: file.name,
          file_type: file.type,
          storage_path: storagePath,
        });
      if (dbErr) {
        // Nothing would ever list or delete the file
        await supabase.storage.from('grant-uploads').remove([storagePath]);
        throw dbErr;
      }

      loadRefDocs(selectedGrant.id).catch(err => console.error('Error loading reference documents:', err));
    } catch (err) {
      console.error('Upload failed:', err);
      setRefDocError('That document could not be uploaded. Use a PDF, Word (.docx) or TXT file, or try again.');
    } finally {
      setRefUploading(false);
      if (refFileInput.current) refFileInput.current.value = '';
    }
  };

  const handleDeleteRefDoc = async (docId: string, storagePath: string | null) => {
    setRefDocError('');
    try {
      if (storagePath) {
        // Keep the entry when this fails: it is the only way back to the file
        const { error } = await supabase.storage.from('grant-uploads').remove([storagePath]);
        if (error) throw error;
      }
      const { error } = await supabase.from('application_knowledge_base').delete().eq('id', docId);
      if (error) throw error;
      if (selectedGrant) await loadRefDocs(selectedGrant.id);
    } catch (err) {
      console.error('Error deleting reference document:', err);
      setRefDocError('That document could not be deleted. Please try again.');
    }
  };

  // CSV Export
  const handleCsvExport = async () => {
    try {
      const headers = await getEdgeFunctionHeaders();
      const res = await fetch(`${TRACKED_GRANTS_URL}?project_id=${id}&export=true`, { headers });
      if (!res.ok) throw new Error(`Export failed: ${res.status}`);
      const csv = await res.text();
      const blob = new Blob([csv], { type: 'text/csv' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${project?.name || 'grants'}_export.csv`;
      a.click();
      URL.revokeObjectURL(url);
      setError(null);
    } catch (err) {
      console.error('Export error:', err);
      setError("The grants couldn't be exported. Please try again.");
    }
  };

  const handleSaveProject = async () => {
    if (!editName.trim()) { setError('Project name is required'); return; }
    try {
      setSaving(true); setError(null);
      const locationScope = editStates.length > 0 ? editStates.map(s => ({ state: s })) : null;
      const { data: saved, error: updateError } = await supabase.from('projects').update({
        name: editName.trim(), description: editDesc.trim() || null,
        location_scope: locationScope,
        fields_of_work: editNtee.length > 0 ? editNtee : null,
        funding_types: editFundingTypes.length > 0 ? editFundingTypes : null,
        budget_min: editBudgetMin ? parseInt(editBudgetMin) : null,
        budget_max: editBudgetMax ? parseInt(editBudgetMax) : null,
      }).eq('id', id).select().single();
      if (updateError) throw updateError;
      await loadProjectData();
      computeMatches(saved).catch(err => console.warn('Match re-computation failed:', err));
    } catch (err) {
      console.error('Error saving project:', err);
      setError('Failed to save project.');
    } finally {
      setSaving(false);
    }
  };

  const createCustomStatus = async () => {
    if (!newStatusName.trim()) {
      setError('Status name is required');
      return;
    }
    try {
      setSaving(true);
      setError(null);
      const headers = await getEdgeFunctionHeaders();
      const response = await fetch(PIPELINE_STATUSES_URL, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: newStatusName.trim(),
          color: newStatusColor,
          is_terminal: newStatusIsTerminal
        })
      });
      if (!response.ok) throw new Error('Failed to create status');

      // Reset form and reload statuses
      setNewStatusName('');
      setNewStatusColor('#3b82f6');
      setNewStatusIsTerminal(false);
      setShowStatusForm(false);

      // Reload pipeline statuses
      const statusRes = await fetch(PIPELINE_STATUSES_URL, { headers });
      if (statusRes.ok) {
        const statuses = await statusRes.json();
        setPipelineStatuses(statuses);
      }
    } catch (err) {
      console.error('Error creating status:', err);
      setError('Failed to create custom status');
    } finally {
      setSaving(false);
    }
  };

  const deleteCustomStatus = async (statusId: string) => {
    const status = pipelineStatuses.find(s => s.id === statusId);
    if (!status || status.is_default) {
      setError('Cannot delete default statuses');
      return;
    }
    try {
      setSaving(true);
      setError(null);
      const headers = await getEdgeFunctionHeaders();
      const response = await fetch(`${PIPELINE_STATUSES_URL}?id=${statusId}`, { method: 'DELETE', headers });
      if (!response.ok) throw new Error('Failed to delete status');

      // Its grants moved to Researching, so reload them too
      if (trackerStatusFilter === statusId) setTrackerStatusFilter('all');
      await loadTrackerData();
    } catch (err) {
      console.error('Error deleting status:', err);
      setError('Failed to delete status');
    } finally {
      setSaving(false);
    }
  };

  // On a phone the later tabs start off-screen; bring the open one into view.
  const tabsRef = useRef<HTMLElement>(null);
  const shownTab = useRef(activeTab);
  useEffect(() => {
    if (shownTab.current === activeTab) return;
    shownTab.current = activeTab;
    setError(null);
    setAddGrantOpen(false);
    setAddGrantError(null);
    setCsvImportOpen(false);
    setShowDeleteDialog(false);
    setShowShareDialog(false);
    if (drawerOpen) closeDrawer();
    loadTrackerData();
    if (matchesFailed.current && !computing) loadMatches();
  }, [activeTab]);
  useEffect(() => {
    const nav = tabsRef.current;
    const tab = nav?.querySelector<HTMLElement>('[aria-current="page"]');
    if (nav && tab) nav.scrollLeft = tab.offsetLeft - nav.offsetLeft - 16;
  }, [activeTab, projectLoading, loading]);

  if (loading || projectLoading) {
    return (<><NavBar /><main id="main-content" className="min-h-screen bg-[#0d1117] pt-8 flex items-center justify-center"><Loader className="animate-spin text-gray-400" size={24} /></main></>);
  }
  if (!project) {
    return (<><NavBar /><main id="main-content" className="min-h-screen bg-[#0d1117] pt-8 px-4 flex items-center justify-center"><div className="text-gray-400">Project not found</div></main></>);
  }

  const getStatusById = (statusId: string) => pipelineStatuses.find(s => s.id === statusId);

  return (
    <>
      <NavBar />
      <main id="main-content" className="min-h-screen bg-[#0d1117] pt-8 px-4 sm:px-6 lg:px-8 pb-12">
        <div className="max-w-6xl mx-auto">
          {/* Header */}
          <div className="flex items-start gap-2 sm:gap-4 mb-6">
            <button onClick={() => navigate('/dashboard')} aria-label="Back to projects" className="shrink-0 flex items-center justify-center w-10 h-10 rounded-lg hover:bg-[#161b22] transition-colors text-gray-400 hover:text-white">
              <ArrowLeft size={20} />
            </button>
            <div className="flex-1 min-w-0">
              <h1 className="text-2xl sm:text-3xl font-bold text-white wrap-break-word">{project.name}</h1>
              {project.description && <p className="text-gray-400 mt-2">{project.description}</p>}
              {!isOwner && !trackerLoading && !trackerFailed && (
                <p className="text-sm text-gray-400 mt-2">
                  Shared with you by your team. {canEdit ? 'You can edit its grants and tasks.' : 'You can view it, but not edit it.'}
                </p>
              )}
            </div>
          </div>

          {error && <div role="alert" aria-live="polite" className="mb-6 p-4 bg-red-900/20 border border-red-800 rounded-lg text-red-200">{friendlyError(error)}</div>}
          {unsaved.filter(u => u.what && !(drawerVisible && selectedGrant?.id === u.grantId)).map(({ key, grantId, what }) => {
            const grant = trackedGrants.find(g => g.id === grantId);
            return grant && <div key={key} role="alert" className="mb-6 p-4 bg-red-900/20 border border-red-800 rounded-lg text-red-200">{what === 'removal' ? `${grant.funder_name} wasn't removed. Please try again.` : `${what} on ${grant.funder_name} didn't save. Open the grant to try again.`}</div>;
          })}
          {trackerFailed && !trackerLoading && <NotLoaded what="grants" onRetry={loadTrackerData} />}

          {/* Tabs */}
          <nav ref={tabsRef} aria-label="Project sections" className="mb-6 overflow-x-auto">
            <div className="flex gap-1 sm:gap-2 border-b border-[#30363d] pb-4 min-w-max sm:min-w-0">
              {(['matches', 'tracker', 'calendar', 'peers', ...(isOwner ? ['settings'] : [])] as TabType[]).map(tab => (
                <button key={tab} onClick={() => handleTabChange(tab)}
                  aria-current={activeTab === tab ? 'page' : undefined}
                  className={`px-3 sm:px-4 py-2 rounded-lg font-medium transition-colors whitespace-nowrap capitalize border ${activeTab === tab ? 'bg-blue-600/20 text-blue-400 border-blue-500' : 'border-transparent text-gray-400 hover:text-white'}`}>
                  {tab}
                  {tab === 'tracker' && trackedGrants.length > 0 && (
                    <span className="ml-2 text-xs bg-[#30363d] text-gray-300 px-1.5 py-0.5 rounded-full">{trackedGrants.length}</span>
                  )}
                </button>
              ))}
            </div>
          </nav>

          {/* MATCHES TAB */}
          {activeTab === 'matches' && (
            <div>
              <div className="flex items-center justify-between mb-4">
                <p className="text-sm text-gray-400">
                  {matches.length > 0 ? `${matches.length} matched funder${matches.length !== 1 ? 's' : ''}` : ''}
                </p>
                {isOwner && (
                  <button onClick={() => computeMatches()} disabled={computing}
                    className="flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-lg text-sm font-medium transition-colors">
                    <RefreshCw size={16} className={computing ? 'animate-spin' : ''} />
                    {computing ? 'Computing...' : matches.length > 0 ? 'Refresh Matches' : 'Compute Matches'}
                  </button>
                )}
              </div>
              {matchesLoading && !computing ? (
                <div className="flex items-center justify-center py-12"><Loader className="animate-spin text-gray-400" size={24} /></div>
              ) : computing ? (
                <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-8 text-center">
                  <Loader className="animate-spin text-blue-400 mx-auto mb-3" size={24} />
                  <p className="text-gray-400">Computing matches...</p>
                </div>
              ) : matches.length === 0 ? (
                <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-8 text-center">
                  <p className="text-gray-400">
                    {id && lastUpdate(id) === 'failed'
                      ? 'We could not get matches for this project. Press Compute Matches to try again.'
                      : 'No matches yet.'}
                  </p>
                </div>
              ) : (
                <div className="bg-[#161b22] border border-[#30363d] rounded-lg overflow-hidden">
                  <ScrollRegion label="Matched funders">
                    <table className="w-full">
                      <thead className="bg-[#0d1117] border-b border-[#30363d]">
                        <tr>
                          <th className="px-3 sm:px-6 py-3 text-left text-xs font-medium text-gray-400 uppercase">Funder</th>
                          <th className="px-3 sm:px-6 py-3 text-left text-xs font-medium text-gray-400 uppercase">Match</th>
                          <th className="px-3 sm:px-6 py-3 text-left text-xs font-medium text-gray-400 uppercase">Funds peers</th>
                          <th className="px-3 sm:px-6 py-3 text-right text-xs font-medium text-gray-400 uppercase">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#30363d]">
                        {matches.map(m => (
                          <tr key={m.id} className="hover:bg-[#21262d] transition-colors cursor-pointer" onClick={() => navigate(`/funder/${m.funder_ein}`)}>
                            <td className="px-3 sm:px-6 py-4"><Link to={`/funder/${m.funder_ein}`} onClick={e => e.stopPropagation()} className="text-blue-400 hover:text-blue-300 hover:underline font-medium">{m.funder_name || m.funder_ein}</Link></td>
                            <td className="px-3 sm:px-6 py-4">
                              <span className={`text-xs font-medium px-2 py-1 rounded-full ${Number(m.match_score) >= 70 ? 'bg-green-900/30 text-green-400' : Number(m.match_score) >= 40 ? 'bg-yellow-900/30 text-yellow-400' : 'bg-gray-800 text-gray-400'}`}>
                                {Math.round(Number(m.match_score))}%
                              </span>
                            </td>
                            <td className="px-3 sm:px-6 py-4 text-gray-400">{m.gives_to_peers
                              ? <><Users size={16} className="text-green-400" aria-hidden="true" /><span className="sr-only">Yes</span></>
                              : <><span aria-hidden="true">—</span><span className="sr-only">No</span></>}</td>
                            <td className="px-3 sm:px-6 py-4 text-right">
                              {trackedGrants.some(tg => tg.funder_ein === m.funder_ein) ? (
                                <span className="inline-flex items-center gap-1.5 text-sm text-green-400"><Check size={14} aria-hidden="true" /> Tracked</span>
                              ) : (
                                <button onClick={(e) => { e.stopPropagation(); handleSaveFunder(m.funder_ein, m.funder_name || m.funder_ein); }}
                                  disabled={!canEdit}
                                  aria-label={`Track ${m.funder_name || m.funder_ein}`}
                                  className="px-3 py-1.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-sm text-sm font-medium transition-colors">
                                  Track
                                </button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </ScrollRegion>
                </div>
              )}
            </div>
          )}

          {/* TRACKER TAB — Phase 3 Enhanced */}
          {activeTab === 'tracker' && (
            <div>
              {/* Tracker toolbar */}
              <div className="flex flex-wrap items-center gap-2 mb-4">
                {canEdit && (
                  <>
                    <button onClick={() => setAddGrantOpen(true)}
                      className="flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-medium transition-colors">
                      <Plus size={16} /> Add Grant
                    </button>
                    <button onClick={() => setCsvImportOpen(true)}
                      className="flex items-center gap-2 px-3 py-2 bg-[#161b22] border border-[#30363d] hover:border-[#484f58] text-gray-300 rounded-lg text-sm transition-colors">
                      <Upload size={14} /> Import CSV
                    </button>
                  </>
                )}
                <button onClick={handleCsvExport} disabled={trackedGrants.length === 0}
                  className="flex items-center gap-2 px-3 py-2 bg-[#161b22] border border-[#30363d] hover:border-[#484f58] text-gray-300 rounded-lg text-sm transition-colors disabled:opacity-50">
                  <Download size={14} /> Export CSV
                </button>
                {isOwner && (
                  <button onClick={() => setShowShareDialog(true)}
                    className="flex items-center gap-2 px-3 py-2 bg-[#161b22] border border-[#30363d] hover:border-[#484f58] text-gray-300 rounded-lg text-sm transition-colors">
                    <ExternalLink size={14} /> Share
                  </button>
                )}
                <span className={trackerFailed && trackedGrants.length === 0 ? 'hidden' : 'text-sm text-gray-400 ml-auto'}>
                  {trackedGrants.length.toLocaleString('en-US')} grant{trackedGrants.length !== 1 ? 's' : ''} tracked
                </span>
              </div>

              {/* FM-IC-DSC-006: deadline range + status + sort */}
              {trackedGrants.length > 0 && (
                <div className="flex flex-wrap items-end gap-3 mb-4 p-3 bg-[#0d1117] border border-[#30363d] rounded-lg">
                  <div>
                    <label htmlFor="tracker-deadline-from" className="block text-xs uppercase tracking-wider text-gray-400 mb-1">Deadline from</label>
                    <input id="tracker-deadline-from" type="date" value={trackerDeadlineFrom}
                      onChange={(e) => setTrackerDeadlineFrom(e.target.value)}
                      className="bg-[#161b22] border border-[#30363d] rounded-sm px-2 py-1.5 text-sm text-white focus:outline-hidden focus:border-blue-500" />
                  </div>
                  <div>
                    <label htmlFor="tracker-deadline-to" className="block text-xs uppercase tracking-wider text-gray-400 mb-1">Deadline to</label>
                    <input id="tracker-deadline-to" type="date" value={trackerDeadlineTo}
                      onChange={(e) => setTrackerDeadlineTo(e.target.value)}
                      className="bg-[#161b22] border border-[#30363d] rounded-sm px-2 py-1.5 text-sm text-white focus:outline-hidden focus:border-blue-500" />
                  </div>
                  <div>
                    <label htmlFor="tracker-status" className="block text-xs uppercase tracking-wider text-gray-400 mb-1">Status</label>
                    <select id="tracker-status" value={trackerStatusFilter}
                      onChange={(e) => setTrackerStatusFilter(e.target.value)}
                      className="bg-[#161b22] border border-[#30363d] rounded-sm px-2 py-1.5 text-sm text-white focus:outline-hidden focus:border-blue-500">
                      <option value="all">All statuses</option>
                      {pipelineStatuses.map((s) => (
                        <option key={s.id} value={s.id}>{s.name}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="tracker-sort" className="block text-xs uppercase tracking-wider text-gray-400 mb-1">Sort</label>
                    <select id="tracker-sort" value={trackerSort}
                      onChange={(e) => setTrackerSort(e.target.value as any)}
                      className="bg-[#161b22] border border-[#30363d] rounded-sm px-2 py-1.5 text-sm text-white focus:outline-hidden focus:border-blue-500">
                      <option value="deadline_asc">Deadline (soonest)</option>
                      <option value="deadline_desc">Deadline (furthest)</option>
                      <option value="amount_desc">Amount (high to low)</option>
                      <option value="added_desc">Recently added</option>
                    </select>
                  </div>
                  {(trackerDeadlineFrom || trackerDeadlineTo || trackerStatusFilter !== 'all') && (
                    <button type="button"
                      onClick={() => { setTrackerDeadlineFrom(''); setTrackerDeadlineTo(''); setTrackerStatusFilter('all'); }}
                      className="text-xs text-blue-400 hover:underline self-end min-h-6 pb-2">Clear filters</button>
                  )}
                </div>
              )}

{trackedGrants.length > 0 && pipelineStatuses.length > 0 && (
                <div className="flex flex-wrap gap-2 mb-6">
                  {pipelineStatuses.map(status => {
                    const count = trackedGrants.filter(g => g.status_id === status.id).length;
                    if (count === 0) return null;
                    return (
                      <div key={status.id} className="flex items-center gap-2 px-3 py-1.5 bg-[#161b22] border border-[#30363d] rounded-full">
                        <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: status.color }} />
                        <span className="text-sm text-gray-300">{status.name}</span>
                        <span className="text-xs text-gray-400">{count}</span>
                      </div>
                    );
                  })}
                </div>
              )}

              {trackerLoading ? (
                <div className="flex items-center justify-center py-12"><Loader className="animate-spin text-gray-400" size={24} /></div>
              ) : trackedGrants.length === 0 ? !trackerFailed && (
                <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-8 text-center">
                  <p className="text-gray-400 mb-2">No grants tracked yet.</p>
                  {canEdit && <p className="text-gray-400 text-sm">Save funders from Matches, add grants manually, or import from CSV.</p>}
                </div>
              ) : (
                <div className="bg-[#161b22] border border-[#30363d] rounded-lg overflow-hidden">
                  <ScrollRegion label="Tracked grants">
                    <table className="w-full">
                      <caption className="sr-only">Tracked grants table</caption>
                      <thead className="bg-[#0d1117] border-b border-[#30363d]">
                        <tr>
                          <th scope="col" className="px-4 py-3 text-left text-xs font-medium text-gray-400 uppercase">Funder / Grant</th>
                          <th scope="col" className="px-4 py-3 text-left text-xs font-medium text-gray-400 uppercase">Status</th>
                          <th scope="col" className="px-4 py-3 text-left text-xs font-medium text-gray-400 uppercase">Amount</th>
                          <th scope="col" className="px-4 py-3 text-left text-xs font-medium text-gray-400 uppercase">Deadline</th>
                          <th scope="col" className="px-4 py-3 text-left text-xs font-medium text-gray-400 uppercase">Source</th>
                          <th scope="col" className="px-4 py-3 text-right text-xs font-medium text-gray-400 uppercase">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#30363d]">
                        {filteredTrackedGrants.length === 0 && (
                          <tr>
                            <td colSpan={6} className="px-4 py-6 text-center text-sm text-gray-400">
                              No grants match the current filters. <button type="button" onClick={() => { setTrackerDeadlineFrom(''); setTrackerDeadlineTo(''); setTrackerStatusFilter('all'); }} className="text-blue-400 hover:underline">Clear filters</button>
                            </td>
                          </tr>
                        )}
                        {filteredTrackedGrants.slice(0, grantsShown).map(grant => {
                          const statusInfo = grant.pipeline_statuses || getStatusById(grant.status_id);
                          const isOverdue = grant.deadline && isPast(grant.deadline) && !statusInfo?.is_terminal;
                          return (
                            <tr key={grant.id} className="hover:bg-[#21262d] transition-colors cursor-pointer" onClick={() => openGrantDetail(grant)}>
                              <td className="px-4 py-3">
                                <button onClick={e => { e.stopPropagation(); openGrantDetail(grant); }} className="block text-left text-blue-400 hover:text-blue-300 hover:underline text-sm font-medium">{grant.funder_name}</button>
                                {grant.grant_title && <div className="text-xs text-gray-400 mt-0.5">{grant.grant_title}</div>}
                              </td>
                              <td className="px-4 py-3" onClick={e => e.stopPropagation()}>
                                <div className="inline-flex items-center gap-2 bg-[#0d1117] border border-[#30363d] rounded-sm px-2 py-1">
                                  <span
                                    className="w-2 h-2 rounded-full shrink-0"
                                    style={{ backgroundColor: statusInfo?.color || '#9ca3af' }}
                                    aria-hidden="true"
                                  />
                                  <select
                                    value={grant.status_id}
                                    onChange={e => handleUpdateGrantStatus(grant.id, e.target.value)}
                                    disabled={!canEdit}
                                    className="bg-transparent border-0 text-sm text-white focus:outline-hidden cursor-pointer"
                                    aria-label={`Status of ${grant.funder_name}`}
                                  >
                                    {pipelineStatuses.map(s => (
                                      <option key={s.id} value={s.id} className="bg-[#0d1117] text-white">{s.name}</option>
                                    ))}
                                  </select>
                                </div>
                              </td>
                              <td className="px-4 py-3 text-gray-300 text-sm">{fmtCurrency(grant.amount)}</td>
                              <td className="px-4 py-3">
                                {grant.deadline ? (
                                  <span className={`text-sm ${isOverdue ? 'text-red-400 font-medium' : 'text-gray-300'}`}>
                                    {isOverdue && <AlertTriangle size={12} className="inline mr-1" />}
                                    {showDay(grant.deadline)}
                                  </span>
                                ) : <span className="text-gray-600 text-sm">—</span>}
                              </td>
                              <td className="px-4 py-3 text-gray-400 text-xs uppercase">{grant.source}</td>
                              <td className="px-4 py-3 text-right" onClick={e => e.stopPropagation()}>
                                <div className="flex items-center justify-end gap-1">
                                  {isOwner && (
                                    <button onClick={() => handleGenerateDraft(grant)} className="p-1.5 text-gray-400 hover:text-purple-400 transition-colors" title="Generate AI Draft" aria-label={`Generate AI draft for ${grant.funder_name}`}>
                                      <Sparkles size={14} />
                                    </button>
                                  )}
                                  <button onClick={() => openGrantDetail(grant)} className="p-1.5 text-gray-400 hover:text-green-400 transition-colors" title="Tasks & Details" aria-label={`Tasks and details for ${grant.funder_name}`}>
                                    <ClipboardList size={14} />
                                  </button>
                                  {grant.funder_ein && (
                                    <button onClick={() => navigate(`/funder/${grant.funder_ein}`)} className="p-1.5 text-gray-400 hover:text-blue-400 transition-colors" title="View funder" aria-label={`View ${grant.funder_name}`}>
                                      <ExternalLink size={14} />
                                    </button>
                                  )}
                                  {canEdit && (
                                    <button onClick={() => handleDeleteGrant(grant.id)} className="p-1.5 text-gray-400 hover:text-red-400 transition-colors" title="Remove" aria-label={`Remove ${grant.funder_name}`}>
                                      <Trash2 size={14} />
                                    </button>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </ScrollRegion>
                  <ShowMore shown={grantsShown} total={filteredTrackedGrants.length} onMore={() => setGrantsShown(n => n + ROWS_AT_ONCE)} />
                </div>
              )}
            </div>
          )}

          {/* PEERS TAB */}
          {activeTab === 'peers' && (
            <div>
              <div className="flex items-center justify-between mb-4">
                <p className="text-sm text-gray-400">
                  {peers.length > 0 ? `${peers.length} peer organization${peers.length !== 1 ? 's' : ''} with similar missions` : ''}
                </p>
                <button onClick={() => project && loadPeers(project)} disabled={peersLoading}
                  className="flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-lg text-sm font-medium transition-colors">
                  <RefreshCw size={16} className={peersLoading ? 'animate-spin' : ''} />
                  {peersLoading ? 'Finding Peers...' : 'Refresh Peers'}
                </button>
              </div>
              {peersLoading ? (
                <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-8 text-center">
                  <Loader className="animate-spin text-blue-400 mx-auto mb-3" size={24} />
                  <p className="text-gray-400">Finding nonprofits with similar missions...</p>
                </div>
              ) : peers.length === 0 ? (
                <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-8 text-center">
                  <Users size={32} className="mx-auto text-gray-400 mb-3" />
                  <p className="text-gray-400 mb-2">No peer organizations found.</p>
                  {isOwner && <p className="text-gray-400 text-sm">Add a fuller description or location in Settings, then refresh.</p>}
                </div>
              ) : (
                <div className="bg-[#161b22] border border-[#30363d] rounded-lg overflow-hidden">
                  <ScrollRegion label="Peer organizations">
                    <table className="w-full">
                      <thead className="bg-[#0d1117] border-b border-[#30363d]">
                        <tr>
                          <th className="px-3 sm:px-6 py-3 text-left text-xs font-medium text-gray-400 uppercase">Organization</th>
                          <th className="px-3 sm:px-6 py-3 text-left text-xs font-medium text-gray-400 uppercase">State</th>
                          <th className="px-3 sm:px-6 py-3 text-left text-xs font-medium text-gray-400 uppercase">Category</th>
                          <th className="px-3 sm:px-6 py-3 text-right text-xs font-medium text-gray-400 uppercase">Funders</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#30363d]">
                        {peers.map((peer, idx) => (
                          <tr key={peer.ein || `peer-${idx}`} className="hover:bg-[#21262d] transition-colors cursor-pointer" onClick={() => peer.ein && navigate(`/recipient/${peer.ein}`)}>
                            <td className="px-3 sm:px-6 py-4 text-sm">{peer.ein
                              ? <Link to={`/recipient/${peer.ein}`} onClick={e => e.stopPropagation()} className="text-blue-400 hover:text-blue-300 hover:underline font-medium">{peer.name}</Link>
                              : <span className="text-gray-200 font-medium">{peer.name}</span>}</td>
                            <td className="px-3 sm:px-6 py-4 text-gray-400 text-sm">{peer.state || '—'}</td>
                            <td className="px-3 sm:px-6 py-4 text-gray-400 text-sm">
                              {nteeLabel(peer.ntee_code || '—')}
                            </td>
                            <td className="px-3 sm:px-6 py-4 text-right text-gray-300 text-sm">{peer.shared_funders ?? '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </ScrollRegion>
                </div>
              )}
            </div>
          )}

          {/* CALENDAR TAB */}
          {activeTab === 'calendar' && (
            <div>
              <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
                <h2 className="text-lg font-semibold text-white" aria-live="polite">
                  {calendarDate.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}
                </h2>
                <div className="flex gap-2">
                  <button onClick={() => setCalendarDate(new Date(calendarDate.getFullYear(), calendarDate.getMonth() - 1))}
                    className="px-4 py-2 bg-[#161b22] border border-[#30363d] hover:border-[#484f58] text-gray-300 rounded-lg text-sm transition-colors">
                    Previous
                  </button>
                  <button onClick={() => setCalendarDate(new Date())}
                    className="px-4 py-2 bg-[#161b22] border border-[#30363d] hover:border-[#484f58] text-gray-300 rounded-lg text-sm transition-colors">
                    Today
                  </button>
                  <button onClick={() => setCalendarDate(new Date(calendarDate.getFullYear(), calendarDate.getMonth() + 1))}
                    className="px-4 py-2 bg-[#161b22] border border-[#30363d] hover:border-[#484f58] text-gray-300 rounded-lg text-sm transition-colors">
                    Next
                  </button>
                </div>
              </div>

              {trackedGrants.length === 0 ? !trackerFailed && (
                <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-8 text-center">
                  <Calendar size={32} className="mx-auto text-gray-400 mb-3" />
                  <p className="text-gray-400 mb-4">Deadlines of tracked grants show up here.</p>
                  <button onClick={() => handleTabChange('tracker')}
                    className="inline-block px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-medium transition-colors">
                    Go to Tracker
                  </button>
                </div>
              ) : (
                <div className="space-y-6">
                  {/* Calendar Grid */}
                  <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-2 sm:p-6">
                    <div className="grid grid-cols-7 gap-1 mb-4">
                      {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(day => (
                        <div key={day} className="text-center text-xs font-semibold text-gray-400 py-2">
                          {day}
                        </div>
                      ))}
                    </div>

                    <div className="grid grid-cols-7 gap-1">
                      {(() => {
                        const year = calendarDate.getFullYear();
                        const month = calendarDate.getMonth();
                        const firstDay = new Date(year, month, 1);
                        const lastDay = new Date(year, month + 1, 0);
                        const prevLastDay = new Date(year, month, 0).getDate();
                        const startDate = firstDay.getDay();
                        const endDate = lastDay.getDate();
                        const nextDays = 7 - lastDay.getDay() - 1;

                        const days = [];

                        // Previous month's days
                        for (let i = startDate - 1; i >= 0; i--) {
                          days.push({
                            date: prevLastDay - i,
                            isCurrentMonth: false,
                            fullDate: new Date(year, month - 1, prevLastDay - i),
                          });
                        }

                        // Current month's days
                        for (let i = 1; i <= endDate; i++) {
                          days.push({
                            date: i,
                            isCurrentMonth: true,
                            fullDate: new Date(year, month, i),
                          });
                        }

                        // Next month's days
                        for (let i = 1; i <= nextDays; i++) {
                          days.push({
                            date: i,
                            isCurrentMonth: false,
                            fullDate: new Date(year, month + 1, i),
                          });
                        }

                        return days.map((day, idx) => {
                          const dateStr = localDay(day.fullDate);
                          const grantsForDay = trackedGrants.filter(g => g.deadline === dateStr);

                          const isToday = day.fullDate.toDateString() === new Date().toDateString();

                          return (
                            <div key={idx}
                              className={`min-w-0 min-h-14 sm:min-h-24 p-1 sm:p-2 border rounded-lg text-xs ${isToday ? 'border-blue-500' : 'border-[#30363d]'} ${day.isCurrentMonth ? 'bg-[#0d1117]' : 'bg-[#0d1117]/50'}`}>
                              <div className={`mb-1 ${isToday ? 'inline-flex items-center justify-center w-6 h-6 rounded-full bg-blue-600 text-white font-bold' : `font-semibold ${day.isCurrentMonth ? 'text-white' : 'text-gray-600'}`}`}
                                aria-current={isToday ? 'date' : undefined}>
                                {day.date}
                              </div>
                              <div className="space-y-1">
                                {grantsForDay.map(grant => (
                                  <button key={grant.id}
                                    onClick={() => openGrantDetail(grant)}
                                    title={`${grant.funder_name || 'Grant'} deadline`}
                                    className="block w-full min-h-6 text-left px-1.5 py-0.5 bg-blue-900/40 text-blue-200 rounded-sm hover:bg-blue-900/60 transition-colors truncate border border-blue-800/50">
                                    <span className="sm:hidden block mx-auto w-2 h-2 bg-blue-400 rounded-full" aria-hidden="true" />
                                    <span className="sr-only sm:not-sr-only">{grant.funder_name || 'Grant'}</span>
                                  </button>
                                ))}
                              </div>
                            </div>
                          );
                        });
                      })()}
                    </div>
                  </div>

                  {/* A phone's day cells only fit a dot, so name the month's deadlines here. */}
                  <ul className="sm:hidden space-y-2">
                    {trackedGrants
                      .filter(g => {
                        if (!g.deadline) return false;
                        const d = new Date(g.deadline);
                        return d.getUTCFullYear() === calendarDate.getFullYear() && d.getUTCMonth() === calendarDate.getMonth();
                      })
                      .sort((a, b) => a.deadline!.localeCompare(b.deadline!))
                      .map(g => (
                        <li key={g.id}>
                          <button onClick={() => openGrantDetail(g)} className="w-full flex items-center gap-3 p-3 text-left bg-[#161b22] border border-[#30363d] rounded-lg">
                            <span className="shrink-0 text-xs font-semibold text-blue-400">{showDay(g.deadline!, { month: 'short', day: 'numeric' }, 'en-US')}</span>
                            <span className="text-sm text-white truncate">{g.funder_name || 'Grant'}</span>
                          </button>
                        </li>
                      ))}
                  </ul>

                  <div className="flex justify-end">
                    <button onClick={() => navigate('/settings?tab=calendar')}
                      className="flex items-center gap-2 px-4 py-2 bg-[#161b22] border border-[#30363d] hover:border-[#484f58] text-gray-300 rounded-lg text-sm transition-colors">
                      <Calendar size={14} /> Add to my calendar app
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* SETTINGS TAB */}
          {activeTab === 'settings' && !isOwner && (
            <p className="text-gray-400">Only the person who created this project can change its settings.</p>
          )}
          {activeTab === 'settings' && isOwner && (
            <div className="max-w-3xl space-y-6">
              <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-6">
                <h2 className="text-lg font-semibold text-white mb-4">Basic Information</h2>
                <div className="space-y-4">
                  <div>
                    <label htmlFor="project-name" className="block text-sm font-medium text-gray-300 mb-1">Project Name</label>
                    <input id="project-name" type="text" value={editName} onChange={e => setEditName(e.target.value)}
                      className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-4 py-2 text-white focus:outline-hidden focus:border-blue-500" />
                  </div>
                  <div>
                    <label htmlFor="project-description" className="block text-sm font-medium text-gray-300 mb-1">Description</label>
                    <textarea id="project-description" value={editDesc} onChange={e => setEditDesc(e.target.value)} rows={3}
                      className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-4 py-2 text-white focus:outline-hidden focus:border-blue-500" />
                  </div>
                </div>
              </div>

              <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-6">
                <h2 className="text-lg font-semibold text-white mb-4">Location</h2>
                <div className="grid grid-cols-4 sm:grid-cols-6 md:grid-cols-8 gap-2">
                  {STATES.map(st => (
                    <label key={st} className="flex items-center gap-1.5 cursor-pointer">
                      <input type="checkbox" checked={editStates.includes(st)}
                        onChange={e => setEditStates(prev => e.target.checked ? [...prev, st] : prev.filter(s => s !== st))}
                        className="rounded-sm border-[#30363d] bg-[#0d1117] text-blue-600" />
                      <span className="text-sm text-gray-400">{st}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-6">
                <h2 className="text-lg font-semibold text-white mb-4">Fields of Work</h2>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {NTEE_CATEGORIES.map(c => (
                    <label key={c.code} className="flex items-center gap-2 cursor-pointer">
                      <input type="checkbox" checked={editNtee.includes(c.code)}
                        onChange={e => setEditNtee(prev => e.target.checked ? [...prev, c.code] : prev.filter(x => x !== c.code))}
                        className="rounded-sm border-[#30363d] bg-[#0d1117] text-blue-600" />
                      <span className="text-sm text-gray-400">{c.code} - {c.label}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-6">
                <h2 className="text-lg font-semibold text-white mb-4">Funding Types</h2>
                <div className="space-y-2">
                  {FUNDING_TYPES.map(ft => (
                    <label key={ft.value} className="flex items-center gap-2 cursor-pointer">
                      <input type="checkbox" checked={editFundingTypes.includes(ft.value)}
                        onChange={e => setEditFundingTypes(prev => e.target.checked ? [...prev, ft.value] : prev.filter(x => x !== ft.value))}
                        className="rounded-sm border-[#30363d] bg-[#0d1117] text-blue-600" />
                      <span className="text-sm text-gray-400">{ft.label}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-6">
                <h2 className="text-lg font-semibold text-white mb-4">Grant Size Range</h2>
                <div className="flex gap-4 items-center">
                  <div className="flex-1">
                    <label htmlFor="grant-min" className="block text-xs text-gray-400 mb-1">Minimum</label>
                    <input id="grant-min" type="number" value={editBudgetMin} onChange={e => setEditBudgetMin(e.target.value)} placeholder="e.g. 10000"
                      className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-2 text-white text-sm focus:outline-hidden focus:border-blue-500" />
                  </div>
                  <span className="text-gray-400 pt-4">to</span>
                  <div className="flex-1">
                    <label htmlFor="grant-max" className="block text-xs text-gray-400 mb-1">Maximum</label>
                    <input id="grant-max" type="number" value={editBudgetMax} onChange={e => setEditBudgetMax(e.target.value)} placeholder="e.g. 500000"
                      className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-2 text-white text-sm focus:outline-hidden focus:border-blue-500" />
                  </div>
                </div>
              </div>

              {/* PIPELINE STATUSES SECTION */}
              <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-6">
                <h2 className="text-lg font-semibold text-white mb-4">Pipeline Statuses</h2>

                {/* List of current statuses */}
                <div className="space-y-2 mb-6">
                  {pipelineStatuses.length > 0 ? (
                    pipelineStatuses.map(status => (
                      <div key={status.id} className="flex items-center justify-between p-3 bg-[#0d1117] border border-[#30363d] rounded-lg">
                        <div className="flex items-center gap-3">
                          <div
                            className="w-3 h-3 rounded-full"
                            style={{ backgroundColor: status.color }}
                          ></div>
                          <div className="flex flex-col">
                            <span className="text-sm font-medium text-white">{status.name}</span>
                            <span className="text-xs text-gray-400">
                              {status.is_default ? 'Default' : 'Custom'}{status.is_terminal ? ' · Final' : ''}
                            </span>
                          </div>
                        </div>
                        {!status.is_default && (
                          <button
                            onClick={() => deleteCustomStatus(status.id)}
                            disabled={saving}
                            className="p-1 hover:bg-red-600/20 rounded-sm text-red-500 hover:text-red-400 disabled:opacity-50 transition-colors"
                            title="Delete status"
                            aria-label={`Delete status ${status.name}`}
                          >
                            <Trash2 size={16} />
                          </button>
                        )}
                      </div>
                    ))
                  ) : (
                    <div className="text-gray-400 text-sm">No pipeline statuses available</div>
                  )}
                </div>

                {/* Add Custom Status Form */}
                {!showStatusForm ? (
                  <button
                    onClick={() => setShowStatusForm(true)}
                    className="flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white text-sm rounded-lg font-medium transition-colors"
                  >
                    <Plus size={16} />
                    Add Custom Status
                  </button>
                ) : (
                  <div className="p-4 bg-[#0d1117] border border-[#30363d] rounded-lg space-y-4">
                    <div>
                      <label htmlFor="status-name" className="block text-sm font-medium text-gray-300 mb-2">Status Name</label>
                      <input
                        id="status-name"
                        type="text"
                        value={newStatusName}
                        onChange={e => setNewStatusName(e.target.value)}
                        placeholder="e.g. In Review"
                        className="w-full bg-[#161b22] border border-[#30363d] rounded-lg px-3 py-2 text-white text-sm focus:outline-hidden focus:border-blue-500"
                      />
                    </div>

                    <div>
                      <p className="block text-sm font-medium text-gray-300 mb-2">Color</p>
                      <div className="flex gap-2 flex-wrap">
                        {[
                          { color: '#3b82f6', name: 'Blue' },
                          { color: '#10b981', name: 'Green' },
                          { color: '#f59e0b', name: 'Amber' },
                          { color: '#ef4444', name: 'Red' },
                          { color: '#8b5cf6', name: 'Purple' },
                          { color: '#ec4899', name: 'Pink' },
                          { color: '#06b6d4', name: 'Cyan' },
                          { color: '#6b7280', name: 'Gray' }
                        ].map(({ color, name }) => (
                          <button
                            key={color}
                            onClick={() => setNewStatusColor(color)}
                            className={`w-8 h-8 rounded-full border-2 transition-all ${
                              newStatusColor === color ? 'border-white' : 'border-[#30363d]'
                            }`}
                            style={{ backgroundColor: color }}
                            title={name}
                            aria-label={name}
                            aria-pressed={newStatusColor === color}
                          >
                            {newStatusColor === color && <Check size={14} className="mx-auto text-black" aria-hidden="true" />}
                          </button>
                        ))}
                      </div>
                    </div>

                    <label className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={newStatusIsTerminal}
                        onChange={e => setNewStatusIsTerminal(e.target.checked)}
                        className="rounded-sm border-[#30363d] bg-[#0d1117] text-blue-600"
                      />
                      <span className="text-sm text-gray-300">Final status, such as awarded or declined</span>
                    </label>

                    <div className="flex gap-2 pt-2">
                      <button
                        onClick={createCustomStatus}
                        disabled={saving || !newStatusName.trim()}
                        className="flex-1 px-4 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-sm rounded-lg font-medium transition-colors"
                      >
                        {saving ? 'Creating...' : 'Save Status'}
                      </button>
                      <button
                        onClick={() => {
                          setShowStatusForm(false);
                          setNewStatusName('');
                          setNewStatusColor('#3b82f6');
                          setNewStatusIsTerminal(false);
                        }}
                        disabled={saving}
                        className="flex-1 px-4 py-2 bg-[#30363d] hover:bg-[#3d444d] disabled:opacity-50 text-white text-sm rounded-lg font-medium transition-colors"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <button onClick={handleSaveProject} disabled={saving}
                className="flex items-center gap-2 px-6 py-3 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-lg font-medium transition-colors">
                <Save size={18} />
                {saving ? 'Saving...' : 'Save Changes'}
              </button>

              <div className="border-t border-[#30363d] pt-6">
                <h2 className="text-lg font-semibold mb-1">Delete this project</h2>
                <p className="text-sm text-gray-400 mb-4">Removes the project and everything tracked in it, for good.</p>
                <button onClick={() => setShowDeleteDialog(true)} disabled={saving}
                  className="flex items-center gap-2 px-4 py-2 border border-red-600/60 hover:bg-red-600/10 disabled:opacity-50 text-red-400 rounded-lg text-sm font-medium transition-colors">
                  <Trash2 size={16} /> Delete project
                </button>
              </div>
            </div>
          )}
        </div>
      </main>

      {/* Add Grant Modal */}
      {addGrantOpen && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4" onClick={() => setAddGrantOpen(false)}>
          <div role="dialog" aria-modal="true" aria-labelledby="add-grant-modal-title" className="bg-[#161b22] border border-[#30363d] rounded-xl w-full max-w-lg max-h-[90vh] overflow-y-auto p-6" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-4">
              <h2 id="add-grant-modal-title" className="text-lg font-semibold text-white">Add Grant to Tracker</h2>
              <button onClick={() => { setAddGrantOpen(false); setAddGrantError(null); }} aria-label="Close dialog" className="p-1 text-gray-400 hover:text-white"><X size={20} /></button>
            </div>
            {addGrantError && (
              <div role="alert" aria-live="polite" className="mb-3 p-3 bg-red-900/20 border border-red-800 rounded-lg text-red-200 text-sm">
                {addGrantError}
              </div>
            )}
            <div className="space-y-3">
              <div>
                <label className="block text-sm text-gray-400 mb-1" htmlFor="ag-funder">Funder Name <span className="text-red-400" aria-hidden="true">*</span><span className="sr-only"> (required)</span></label>
                <input id="ag-funder" type="text" required aria-required="true" aria-invalid={!newGrant.funder_name.trim() && addGrantError !== null} value={newGrant.funder_name} onChange={e => setNewGrant(p => ({ ...p, funder_name: e.target.value }))} placeholder="e.g. Ford Foundation"
                  className={"w-full bg-[#0d1117] border rounded-lg px-3 py-2 text-white text-sm focus:outline-hidden focus:border-blue-500 " + (!newGrant.funder_name.trim() && addGrantError ? "border-red-600" : "border-[#30363d]")} />
              </div>
              <div>
                <label htmlFor="ag-title" className="block text-sm text-gray-400 mb-1">Grant Title</label>
                <input id="ag-title" type="text" value={newGrant.grant_title} onChange={e => setNewGrant(p => ({ ...p, grant_title: e.target.value }))} placeholder="e.g. Community Innovation Fund 2026"
                  className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-2 text-white text-sm focus:outline-hidden focus:border-blue-500" />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="ag-amount" className="block text-sm text-gray-400 mb-1">Amount</label>
                  <input id="ag-amount" type="number" value={newGrant.amount} onChange={e => setNewGrant(p => ({ ...p, amount: e.target.value }))} placeholder="50000"
                    className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-2 text-white text-sm focus:outline-hidden focus:border-blue-500" />
                </div>
                <div>
                  <label htmlFor="ag-deadline" className="block text-sm text-gray-400 mb-1">Deadline</label>
                  <input id="ag-deadline" type="date" value={newGrant.deadline} onChange={e => setNewGrant(p => ({ ...p, deadline: e.target.value }))}
                    className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-2 text-white text-sm focus:outline-hidden focus:border-blue-500" />
                </div>
              </div>
              <div>
                <label htmlFor="ag-url" className="block text-sm text-gray-400 mb-1">URL</label>
                <input id="ag-url" type="url" value={newGrant.grant_url} onChange={e => setNewGrant(p => ({ ...p, grant_url: e.target.value }))} placeholder="https://..."
                  className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-2 text-white text-sm focus:outline-hidden focus:border-blue-500" />
              </div>
              <div>
                <label className="block text-sm text-gray-400 mb-1" htmlFor="ag-status">Status <span className="text-red-400" aria-hidden="true">*</span><span className="sr-only"> (required)</span></label>
                <select id="ag-status" value={newGrant.status_slug} onChange={e => setNewGrant(p => ({ ...p, status_slug: e.target.value }))}
                  className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-2 text-white text-sm">
                  {pipelineStatuses.map(s => <option key={s.id} value={s.slug}>{s.name}</option>)}
                </select>
              </div>
              <div>
                <label htmlFor="ag-notes" className="block text-sm text-gray-400 mb-1">Notes</label>
                <textarea id="ag-notes" value={newGrant.notes} onChange={e => setNewGrant(p => ({ ...p, notes: e.target.value }))} rows={2}
                  className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-2 text-white text-sm focus:outline-hidden focus:border-blue-500" />
              </div>
              <button onClick={handleAddExternalGrant} disabled={!newGrant.funder_name.trim()}
                className="w-full py-2.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-lg font-medium text-sm transition-colors">
                Add Grant
              </button>
            </div>
          </div>
        </div>
      )}

      {csvImportOpen && (
        <ImportGrantsDialog projectId={id!} onClose={() => setCsvImportOpen(false)} onImported={loadTrackerData} />
      )}

      {/* Grant Detail Drawer — Redesigned */}
      {drawerOpen && selectedGrant && (
        <div
          className={`fixed inset-0 z-50 flex justify-end transition-colors duration-300 ease-in-out ${drawerVisible ? 'bg-black/40' : 'bg-black/0'}`}
          onClick={() => closeDrawer()}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="grant-drawer-title"
            className={`w-full max-w-lg bg-[#161b22] border-l border-[#30363d] h-full flex flex-col transform transition-transform duration-300 ease-in-out ${drawerVisible ? 'translate-x-0' : 'translate-x-full'}`}
            onClick={e => e.stopPropagation()}
          >

            {/* ─── Sticky Header ─── */}
            <div className="shrink-0 px-5 py-4 border-b border-[#30363d] bg-[#161b22]">
              <div className="flex items-start justify-between">
                <div className="min-w-0 flex-1 mr-3">
                  <h2 id="grant-drawer-title" className="text-lg font-semibold text-white truncate">{selectedGrant.funder_name}</h2>
                  {selectedGrant.grant_title && <p className="text-sm text-gray-400 mt-0.5 truncate">{selectedGrant.grant_title}</p>}
                </div>
                <button onClick={() => closeDrawer()} aria-label="Close grant details" className="text-gray-400 hover:text-white shrink-0 p-2 -m-1"><X size={18} /></button>
              </div>
              {/* Quick status row */}
              <div className="flex items-center gap-3 mt-3">
                <div className="inline-flex items-center gap-2 bg-[#0d1117] border border-[#30363d] rounded-lg px-2.5 py-1.5">
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ backgroundColor: (pipelineStatuses.find(s => s.id === selectedGrant.status_id)?.color) || '#9ca3af' }}
                    aria-hidden="true"
                  />
                  <select value={selectedGrant.status_id} disabled={!canEdit}
                    onChange={e => handleUpdateGrantStatus(selectedGrant.id, e.target.value)}
                    className="bg-transparent border-0 text-white text-xs font-medium focus:outline-hidden cursor-pointer"
                    aria-label="Grant status">
                    {pipelineStatuses.map(s => <option key={s.id} value={s.id} className="bg-[#0d1117] text-white">{s.name}</option>)}
                  </select>
                </div>
                <span className="text-sm text-white font-medium">{fmtCurrency(selectedGrant.amount)}</span>
                {selectedGrant.deadline && (
                  <span className="text-xs text-gray-400 flex items-center gap-1">
                    <Calendar size={11} />
                    {showDay(selectedGrant.deadline)}
                  </span>
                )}
              </div>
              {isUnsaved(`status:${selectedGrant.id}`) && <p role="alert" className="mt-2 text-xs text-red-400">The status wasn't saved. Try again.</p>}
            </div>

            {/* ─── Scrollable Body ─── */}
            <div className="flex-1 overflow-y-auto">

              {/* ═══ Section 1: Grant Overview ═══ */}
              <button onClick={() => setDrawerSection(drawerSection === 'overview' ? '' : 'overview')} aria-expanded={drawerSection === 'overview'}
                className="w-full flex items-center justify-between px-5 py-3 text-xs font-semibold text-gray-400 uppercase tracking-wider hover:bg-white/2 transition-colors border-b border-[#30363d]">
                <span>Grant Overview</span>
                <ChevronDown size={14} className={`transition-transform ${drawerSection === 'overview' ? '' : '-rotate-90'}`} />
              </button>
              <div {...(drawerSection === 'overview' ? {} : { inert: '' })} className={`grid transition-all duration-300 ease-in-out border-b border-[#30363d] ${drawerSection === 'overview' ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'}`}>
                <div className="overflow-hidden">
                <div className="px-5 py-4 space-y-4">
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <p className="text-xs text-gray-400 uppercase tracking-wider mb-0.5">Amount</p>
                      <p className="text-sm text-white font-medium">{fmtCurrency(selectedGrant.amount)}</p>
                    </div>
                    <div>
                      <p className="text-xs text-gray-400 uppercase tracking-wider mb-0.5">Deadline</p>
                      <div className="flex items-center gap-2 flex-wrap">
                        <p className="text-sm text-white">
                          {selectedGrant.deadline ? showDay(selectedGrant.deadline, { month: 'long', day: 'numeric', year: 'numeric' }, 'en-US') : '—'}
                        </p>
                        {canEdit && selectedGrant.grant_url && (
                          <button
                            onClick={() => { setDeadlineFetchNote(null); autoFillDeadline(); }}
                            disabled={fetchingDeadline}
                            title="Auto-fill deadline from grant website"
                            className="flex items-center gap-1 text-xs text-blue-400 hover:text-blue-300 disabled:opacity-50 transition-colors"
                          >
                            {fetchingDeadline ? (
                              <Loader size={10} className="animate-spin" />
                            ) : (
                              <Sparkles size={10} />
                            )}
                            {fetchingDeadline ? 'Fetching…' : 'Auto-fill'}
                          </button>
                        )}
                      </div>
                      {selectedGrant.deadline && selectedGrant.deadline_sync_note && (
                        <p className="text-xs text-gray-300 mt-0.5">{selectedGrant.deadline_sync_note}</p>
                      )}
                      {deadlineFetchNote ? (
                        <p role="status" className="text-xs text-gray-400 mt-0.5">{deadlineFetchNote}</p>
                      ) : isUnsaved(`deadline:${selectedGrant.id}`) && (
                        <p role="alert" className="text-xs text-red-400 mt-0.5">The deadline found wasn't saved. Try again.</p>
                      )}
                      {suggestedDeadline?.page && (
                        <a
                          href={suggestedDeadline.page}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-xs text-blue-400 hover:text-blue-300 underline mt-0.5 mr-3"
                        >
                          See the page
                        </a>
                      )}
                      {suggestedDeadline && (
                        <button
                          onClick={() => acceptDeadline(selectedGrant.id, suggestedDeadline)}
                          className="text-xs text-blue-400 hover:text-blue-300 underline mt-0.5"
                        >
                          Use {showDay(suggestedDeadline.deadline, { month: 'long', day: 'numeric', year: 'numeric' }, 'en-US')}
                        </button>
                      )}
                    </div>
                    <div>
                      <p className="text-xs text-gray-400 uppercase tracking-wider mb-0.5">Project</p>
                      <p className="text-sm text-white truncate">{project?.name || '—'}</p>
                    </div>
                    <div>
                      <p className="text-xs text-gray-400 uppercase tracking-wider mb-0.5">Source</p>
                      <p className="text-sm text-gray-300 capitalize">{selectedGrant.source || 'manual'}</p>
                    </div>
                  </div>
                  {selectedGrant.grant_url && (
                    <div>
                      <p className="text-xs text-gray-400 uppercase tracking-wider mb-0.5">Grant URL</p>
                      <a href={selectedGrant.grant_url} target="_blank" rel="noopener noreferrer" className="text-blue-400 hover:text-blue-300 text-sm truncate block flex items-center gap-1">
                        {selectedGrant.grant_url.replace(/^https?:\/\//, '').split('/')[0]}
                        <ExternalLink size={11} />
                      </a>
                    </div>
                  )}
                  <div>
                    <p className="text-xs text-gray-400 uppercase tracking-wider mb-1">Notes</p>
                    <textarea
                      aria-label="Notes"
                      value={selectedGrant.notes || ''}
                      readOnly={!canEdit}
                      onChange={e => { typedNotes.current.set(selectedGrant.id, e.target.value); setSelectedGrant(prev => prev ? { ...prev, notes: e.target.value } : prev); }}
                      onBlur={() => { saveNotes(selectedGrant.id); }}
                      rows={2}
                      className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-2 text-white text-sm focus:outline-hidden focus:border-blue-500 resize-none"
                      placeholder={canEdit ? 'Add notes about this grant...' : 'No notes'}
                    />
                    {isUnsaved(`notes:${selectedGrant.id}`) && <p role="alert" className="text-xs text-red-400">These notes weren't saved. Click in the box and out again to retry.</p>}
                  </div>
                </div>
                </div>
              </div>

              {/* ═══ Section 2: Tasks ═══ */}
              <button id="grant-tasks" onClick={() => setDrawerSection(drawerSection === 'tasks' ? '' : 'tasks')} aria-expanded={drawerSection === 'tasks'}
                className="w-full flex items-center justify-between px-5 py-3 text-xs font-semibold text-gray-400 uppercase tracking-wider hover:bg-white/2 transition-colors border-b border-[#30363d]">
                <span className="flex items-center gap-2">
                  Tasks
                  {grantTasks.length > 0 && (
                    <span className="text-xs font-normal bg-[#30363d] text-gray-300 rounded-full px-1.5 py-0.5">
                      {grantTasks.filter(t => t.status !== 'done').length} open
                    </span>
                  )}
                </span>
                <ChevronDown size={14} className={`transition-transform ${drawerSection === 'tasks' ? '' : '-rotate-90'}`} />
              </button>
              <div {...(drawerSection === 'tasks' ? {} : { inert: '' })} className={`grid transition-all duration-300 ease-in-out border-b border-[#30363d] ${drawerSection === 'tasks' ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'}`}>
                <div className="overflow-hidden">
                <div className="px-5 py-4 space-y-3">
                  {tasksLoad === 'failed' && <NotLoaded what="tasks" onRetry={() => { document.getElementById('grant-tasks')?.focus(); setTasksLoad('loading'); loadTasks(selectedGrant.id); }} />}
                  {tasksLoad === 'loading' && <Loader className="animate-spin text-gray-400" size={16} />}
                  {tasksLoad === 'ready' && grantTasks.length === 0 && <p className="text-xs text-gray-400">No tasks yet.{canEdit && ' Add one below.'}</p>}
                  {grantTasks.map(task => (
                    <div key={task.id} className={`flex items-start gap-2.5 p-2.5 rounded-lg ${task.is_overdue ? 'bg-red-900/10 border border-red-900/30' : 'bg-[#0d1117]'}`}>
                      <button onClick={() => handleToggleTask(selectedGrant.id, task)}
                        disabled={!canEdit && task.assignee_user_id !== user?.id}
                        aria-label={task.status === 'done' ? `Reopen ${task.title}` : `Finish ${task.title}`}
                        className={`-m-0.5 p-1 shrink-0 ${task.status === 'done' ? 'text-green-400' : 'text-gray-400 hover:text-gray-300'}`}>
                        {task.status === 'done' ? <CheckCircle size={18} /> : <Circle size={18} />}
                      </button>
                      <div className="flex-1 min-w-0">
                        <p className={`text-sm ${task.status === 'done' ? 'line-through text-gray-400' : 'text-white'}`}>{task.title}</p>
                        <div className="flex gap-3 mt-0.5">
                          {task.due_date && (
                            <p className={`text-xs ${task.is_overdue ? 'text-red-400' : 'text-gray-400'}`}>
                              <Clock size={10} className="inline mr-0.5" />
                              {showDay(task.due_date)}
                            </p>
                          )}
                          {task.assignee_email && <p className="text-xs text-gray-400 truncate">{task.assignee_email}</p>}
                        </div>
                        {isUnsaved(task.id) && <p role="alert" className="text-xs text-red-400">That change wasn't saved. Try again.</p>}
                      </div>
                    </div>
                  ))}
                  {/* Add task form */}
                  <div className={canEdit ? 'pt-1 space-y-2' : 'hidden'}>
                    <div className="flex gap-2">
                      <input type="text" aria-label="New task" value={newTaskTitle} onChange={e => setNewTaskTitle(e.target.value)}
                        placeholder="New task..." onKeyDown={e => e.key === 'Enter' && handleAddTask()}
                        className="flex-1 bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-1.5 text-white text-sm focus:outline-hidden focus:border-blue-500" />
                      <button onClick={handleAddTask} aria-label="Add task" disabled={!newTaskTitle.trim()}
                        className="px-2.5 py-1.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-lg text-sm transition-colors">
                        <Plus size={14} />
                      </button>
                    </div>
                    <div className="flex gap-2">
                      <input type="date" aria-label="Task due date" value={newTaskDueDate} onChange={e => setNewTaskDueDate(e.target.value)}
                        className="min-w-0 bg-[#0d1117] border border-[#30363d] rounded-lg px-2 py-1.5 text-white text-xs flex-1" />
                      <input type="email" aria-label="Assign task to (email, optional)" value={newTaskAssignee} onChange={e => setNewTaskAssignee(e.target.value)}
                        placeholder="Assignee (optional)"
                        className="min-w-0 bg-[#0d1117] border border-[#30363d] rounded-lg px-2 py-1.5 text-white text-xs flex-1" />
                    </div>
                    {newTaskAssignee.trim() && <p className="text-xs text-gray-400">If they can&rsquo;t open this project, we email them your address and the due date 3 days and 1 day before.</p>}
                  </div>
                  {taskError && <p role="alert" className="text-xs text-red-400">{taskError}</p>}
                </div>
                </div>
              </div>

              {isOwner && (<>
              {/* ═══ Section 3: Post-Award Requirements ═══ */}
              <button id="grant-requirements" onClick={() => setDrawerSection(drawerSection === 'compliance' ? '' : 'compliance')} aria-expanded={drawerSection === 'compliance'}
                className="w-full flex items-center justify-between px-5 py-3 text-xs font-semibold text-gray-400 uppercase tracking-wider hover:bg-white/2 transition-colors border-b border-[#30363d]">
                <span className="flex items-center gap-2">
                  Post-Award Requirements
                  {complianceItems.length > 0 && (
                    <span className="text-xs font-normal bg-[#30363d] text-gray-300 rounded-full px-1.5 py-0.5">
                      {complianceItems.filter(c => c.status !== 'approved' && c.status !== 'submitted').length} pending
                    </span>
                  )}
                </span>
                <ChevronDown size={14} className={`transition-transform ${drawerSection === 'compliance' ? '' : '-rotate-90'}`} />
              </button>
              <div {...(drawerSection === 'compliance' ? {} : { inert: '' })} className={`grid transition-all duration-300 ease-in-out border-b border-[#30363d] ${drawerSection === 'compliance' ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'}`}>
                <div className="overflow-hidden">
                <div className="px-5 py-4 space-y-3">
                  {complianceLoad === 'failed' && <NotLoaded what="requirements" onRetry={() => { document.getElementById('grant-requirements')?.focus(); setComplianceLoad('loading'); loadCompliance(selectedGrant.id); }} />}
                  {complianceLoad === 'loading' && <Loader className="animate-spin text-gray-400" size={16} />}
                  {complianceItems.map(item => (
                    <div key={item.id} className={`p-2.5 rounded-lg text-sm space-y-2 ${
                      item.is_overdue ? 'bg-red-900/10 border border-red-900/30' : 'bg-[#0d1117]'
                    }`}>
                      <div className="flex items-center justify-between">
                        <div className="min-w-0 flex-1">
                          <p className={`text-white text-sm ${item.status === 'submitted' || item.status === 'approved' ? 'line-through text-gray-400' : ''}`}>
                            {item.title}
                          </p>
                          <p className="text-xs text-gray-400">
                            {item.type.replace(/_/g, ' ')}
                            {item.due_date && ` · Due ${showDay(item.due_date)}`}
                          </p>
                        </div>
                        <select aria-label={`Status of ${item.title}`} value={item.status} onChange={e => handleUpdateComplianceStatus(selectedGrant.id, item, e.target.value)}
                          className={`text-xs rounded-sm px-2 py-1 border-0 ml-2 shrink-0 ${
                            item.status === 'approved' ? 'bg-green-900/30 text-green-400' :
                            item.status === 'submitted' ? 'bg-blue-900/30 text-blue-400' :
                            item.is_overdue ? 'bg-red-900/30 text-red-400' :
                            'bg-[#161b22] text-gray-400'
                          }`}>
                          <option value="upcoming">Upcoming</option>
                          <option value="in_progress">In Progress</option>
                          <option value="submitted">Submitted</option>
                          <option value="approved">Approved</option>
                        </select>
                      </div>

                      {(isUnsaved(item.id) || isUnsaved(`checklist:${item.id}`)) && <p role="alert" className="text-xs text-red-400">That change wasn't saved. Try again.</p>}

                      {/* FM-IC-RPT-002: deliverables checklist */}
                      <div className="pl-0.5 space-y-1">
                        {(item.deliverables || []).map(d => (
                          <label key={d.id} className="flex items-center gap-2 min-h-6 text-xs cursor-pointer">
                            <input type="checkbox" checked={d.done}
                              onChange={e => handleToggleDeliverable(selectedGrant.id, item, d.id, e.target.checked)}
                              className="accent-blue-600 w-4 h-4" />
                            <span className={d.done ? 'line-through text-gray-400' : 'text-gray-300'}>{d.text}</span>
                          </label>
                        ))}
                        <div className="flex items-center gap-1.5">
                          <input type="text" aria-label={`New deliverable for ${item.title}`} readOnly={addingItem.includes(item.id)} value={newDeliverableText[item.id] || ''}
                            onChange={e => setNewDeliverableText(prev => ({ ...prev, [item.id]: e.target.value }))}
                            onKeyDown={e => { if (e.key === 'Enter') handleAddDeliverable(selectedGrant.id, item); }}
                            placeholder="Add deliverable..."
                            className="flex-1 bg-transparent border-b border-[#30363d] px-1 py-0.5 text-xs text-gray-300 placeholder-gray-600 focus:outline-hidden focus:border-blue-500" />
                          <button onClick={() => handleAddDeliverable(selectedGrant.id, item)}
                            disabled={!(newDeliverableText[item.id] || '').trim() || addingItem.includes(item.id)}
                            aria-label={`Add deliverable to ${item.title}`}
                            className="p-1.5 text-gray-400 hover:text-blue-400 disabled:opacity-40"><Plus size={12} /></button>
                        </div>
                      </div>

                      {/* FM-IC-RPT-002: attachments */}
                      {(item.attachments || []).length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                          {(item.attachments || []).map((a: ComplianceAttachment, ai: number) => (
                            a.url ? (
                              <a key={ai} href={a.url} target="_blank" rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 px-2 py-0.5 bg-[#161b22] rounded-sm text-xs text-blue-400 hover:underline">
                                <Paperclip size={10} /> {a.name}
                              </a>
                            ) : (
                              <span key={ai} className="inline-flex items-center gap-1 px-2 py-0.5 bg-[#161b22] rounded-sm text-xs text-gray-400">
                                <Paperclip size={10} /> {a.name}
                              </span>
                            )
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                  {complianceLoad === 'ready' && complianceItems.length === 0 && !showComplianceForm && (
                    <p className="text-xs text-gray-400">No requirements added yet.</p>
                  )}
                  {complianceError && <p role="alert" className="text-xs text-red-400">{complianceError}</p>}
                  {/* Add requirement form */}
                  {showComplianceForm ? (
                    <div className="space-y-2 pt-1">
                      <input type="text" aria-label="Requirement title" value={newCompTitle} onChange={e => setNewCompTitle(e.target.value)}
                        placeholder="Requirement title..."
                        className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-1.5 text-white text-sm focus:outline-hidden focus:border-blue-500" />
                      <div className="flex gap-2">
                        <select aria-label="Requirement type" value={newCompType} onChange={e => setNewCompType(e.target.value)}
                          className="bg-[#0d1117] border border-[#30363d] rounded-lg px-2 py-1.5 text-white text-xs flex-1">
                          <option value="narrative_report">Narrative Report</option>
                          <option value="financial_report">Financial Report</option>
                          <option value="progress_report">Progress Report</option>
                          <option value="site_visit">Site Visit</option>
                          <option value="audit">Audit</option>
                          <option value="final_report">Final Report</option>
                          <option value="other">Other</option>
                        </select>
                        <input type="date" aria-label="Requirement due date" value={newCompDue} onChange={e => setNewCompDue(e.target.value)}
                          className="bg-[#0d1117] border border-[#30363d] rounded-lg px-2 py-1.5 text-white text-xs" />
                        <button onClick={handleAddCompliance} aria-label="Add compliance deliverable" disabled={!newCompTitle.trim()}
                          className="px-2.5 py-1.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-lg text-xs"><Plus size={13} /></button>
                      </div>
                      <input type="email" placeholder="Assignee email (optional)"
                        aria-label="Compliance task assignee email (optional)"
                        value={newCompAssignee} onChange={e => setNewCompAssignee(e.target.value)}
                        className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-1.5 text-white text-xs focus:outline-hidden focus:border-blue-500" />
                      <div className="flex items-center gap-2">
                        <label className="flex items-center gap-2 px-3 py-1.5 bg-[#0d1117] border border-[#30363d] rounded-lg text-xs text-gray-400 cursor-pointer hover:border-[#484f58]">
                          <Paperclip size={12} />
                          {compAttachment ? compAttachment.name : 'Attach file'}
                          <input type="file" className="hidden" accept=".pdf,.doc,.docx,.xls,.xlsx,.csv,.txt"
                            onChange={e => setCompAttachment(e.target.files?.[0] || null)} />
                        </label>
                        {compAttachment && <button onClick={() => setCompAttachment(null)} className="text-xs text-gray-400 hover:text-red-400">remove</button>}
                        <button onClick={() => setShowComplianceForm(false)} className="ml-auto text-xs text-gray-400 hover:text-white">Cancel</button>
                      </div>
                    </div>
                  ) : (
                    <button onClick={() => setShowComplianceForm(true)}
                      className="w-full flex items-center justify-center gap-1.5 px-3 py-2 border border-dashed border-[#30363d] rounded-lg text-xs text-gray-400 hover:text-white hover:border-blue-500/40 transition-colors">
                      <Plus size={13} /> Add Requirement
                    </button>
                  )}
                </div>
                </div>
              </div>

              {/* ═══ Section 4: Reference Documents ═══ */}
              <button onClick={() => setDrawerSection(drawerSection === 'refdocs' ? '' : 'refdocs')} aria-expanded={drawerSection === 'refdocs'}
                className="w-full flex items-center justify-between px-5 py-3 text-xs font-semibold text-gray-400 uppercase tracking-wider hover:bg-white/2 transition-colors border-b border-[#30363d]">
                <span className="flex items-center gap-2">
                  Reference Documents
                  {refDocs.length > 0 && (
                    <span className="text-xs font-normal bg-purple-500/20 text-purple-300 rounded-full px-1.5 py-0.5">
                      {refDocs.length}
                    </span>
                  )}
                </span>
                <ChevronDown size={14} className={`transition-transform ${drawerSection === 'refdocs' ? '' : '-rotate-90'}`} />
              </button>
              <div {...(drawerSection === 'refdocs' ? {} : { inert: '' })} className={`grid transition-all duration-300 ease-in-out border-b border-[#30363d] ${drawerSection === 'refdocs' ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'}`}>
                <div className="overflow-hidden">
                <div className="px-5 py-4 space-y-3">
                  <p className="text-xs text-gray-400 -mt-1">
                    Past proposals teach the AI to write like your organization.
                  </p>
                  {refDocs.map(doc => (
                    <div key={doc.id} className="flex items-center gap-2.5 p-2.5 bg-[#0d1117] rounded-lg group">
                      <Paperclip size={14} className="text-purple-400 shrink-0" />
                      <div className="flex-1 min-w-0">
                        <p className="text-sm text-white truncate">{doc.title}</p>
                        <p className="text-xs text-gray-400">
                          {doc.file_name || 'text entry'}
                          <span className="mx-1">·</span>
                          {new Date(doc.created_at).toLocaleDateString()}
                        </p>
                      </div>
                      <button onClick={() => handleDeleteRefDoc(doc.id, doc.storage_path)}
                        aria-label={`Delete ${doc.title}`}
                        title={`Delete ${doc.title}`}
                        className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 [@media(hover:none)]:p-2 text-gray-400 hover:text-red-400 transition-all p-1">
                        <Trash2 size={13} />
                      </button>
                    </div>
                  ))}
                  <button onClick={() => refFileInput.current?.click()} disabled={refUploading}
                    className="w-full flex items-center justify-center gap-1.5 px-3 py-2 border border-dashed border-purple-500/30 rounded-lg text-xs text-purple-300 hover:border-purple-500 hover:bg-purple-500/5 transition-colors disabled:opacity-50">
                    {refUploading ? <Loader size={13} className="animate-spin" /> : <Upload size={13} />}
                    <span>{refUploading ? 'Uploading...' : 'Upload Document'}</span>
                  </button>
                  <input ref={refFileInput} type="file" className="hidden"
                    accept=".pdf,.docx,.txt"
                    onChange={handleRefDocUpload} />
                  {refDocError && <p role="alert" className="text-xs text-red-400 text-center">{refDocError}</p>}
                  <p className="text-xs text-gray-600 text-center">PDF, Word (.docx), or TXT</p>
                </div>
                </div>
              </div>

              {/* ═══ Section 5: AI Draft Proposal ═══ */}
              <button onClick={() => setDrawerSection(drawerSection === 'draft' ? '' : 'draft')} aria-expanded={drawerSection === 'draft'}
                className="w-full flex items-center justify-between px-5 py-3 text-xs font-semibold text-purple-300 uppercase tracking-wider hover:bg-white/2 transition-colors border-b border-[#30363d]">
                <span className="flex items-center gap-2">
                  <Sparkles size={13} />
                  AI Draft Proposal
                  {aiDraft && <span className="text-xs font-normal bg-purple-500/20 text-purple-300 rounded-full px-1.5 py-0.5">Ready</span>}
                </span>
                <ChevronDown size={14} className={`transition-transform ${drawerSection === 'draft' ? '' : '-rotate-90'}`} />
              </button>
              <div {...(drawerSection === 'draft' ? {} : { inert: '' })} className={`grid transition-all duration-300 ease-in-out border-b border-[#30363d] ${drawerSection === 'draft' ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'}`}>
                <div className="overflow-hidden">
                <div className="px-5 py-4 space-y-3">
                  {!aiDraft && !aiDraftLoading && (
                    <p className="text-xs text-gray-400 -mt-1">
                      Matches your reference documents' style, researches the topic and names its sources.
                    </p>
                  )}
                  {refDocs.length > 0 && !aiDraft && !aiDraftLoading && (
                    <div className="flex items-center gap-2 p-2.5 bg-purple-500/10 border border-purple-500/20 rounded-lg">
                      <CheckCircle size={14} className="text-purple-400 shrink-0" />
                      <p className="text-xs text-purple-300">{refDocs.length} reference document{refDocs.length !== 1 ? 's' : ''} to guide the AI's writing style (up to 3 files are read, newest first)</p>
                    </div>
                  )}
                  {confirmingRedraft && !aiDraftLoading ? (
                    <div role="group" aria-label="Replace the draft" className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-sm text-gray-200">Replace this draft and your edits to it?</p>
                      <div className="flex items-center gap-4">
                        <button autoFocus onClick={() => setConfirmingRedraft(false)} className="text-sm text-gray-300 hover:text-white min-h-6">Keep it</button>
                        <button onClick={() => handleGenerateDraft(undefined, true)} className="text-sm text-purple-300 hover:text-purple-200 min-h-6">Write a new one</button>
                      </div>
                    </div>
                  ) : (
                  <button onClick={() => handleGenerateDraft()} disabled={aiDraftLoading}
                    className="w-full flex items-center justify-center gap-2 px-4 py-2.5 bg-purple-600 hover:bg-purple-700 text-white rounded-lg text-sm font-medium transition-colors disabled:opacity-60">
                    {aiDraftLoading ? <Loader size={14} className="animate-spin" /> : <Sparkles size={14} />}
                    <span>{aiDraftLoading ? 'Researching & generating...' : aiDraft ? 'Regenerate Draft' : 'Generate AI Draft Proposal'}</span>
                  </button>
                  )}
                  {aiDraftError && <p role="alert" className="text-xs text-red-400">{aiDraftError}</p>}
                  {aiDraft !== null && !aiDraftLoading && (
                    <div className="space-y-2">
                      <p className="text-xs text-amber-300">Details you didn't provide were filled in for you. Check the list at the end of the draft, then remove it before submitting.</p>
                      {aiDraftNotes.map(note => <p key={note} className="text-xs text-amber-300">{note}</p>)}
                      <div className="flex items-center justify-between">
                        <p role="status" className={`text-xs ${draftSaveState === 'failed' ? 'text-red-400' : 'text-gray-400'}`}>
                          {draftSaveState === 'saving' ? 'Saving…' : draftSaveState === 'saved' ? 'Saved with this grant' : (
                            <>Not saved. Copy it before you leave, or <button onClick={() => { setDraftSaveState('saving'); saver.flush(); }} className="underline min-h-6">try again</button>.</>
                          )}
                        </p>
                        <div className="flex items-center gap-2">
                          <button onClick={() => setAiDraftEditable(!aiDraftEditable)}
                            className="text-xs text-blue-400 hover:text-blue-300">
                            {aiDraftEditable ? 'Done editing' : 'Edit draft'}
                          </button>
                          <button onClick={() => { navigator.clipboard.writeText(plainDraft(aiDraft)); }}
                            className="text-xs text-gray-400 hover:text-white">
                            Copy
                          </button>
                        </div>
                      </div>
                      {aiDraftEditable ? (
                        <textarea
                          aria-label="AI draft"
                          value={aiDraft}
                          onChange={e => { setAiDraft(e.target.value); if (selectedGrant) saver.edit(selectedGrant.id, e.target.value); }}
                          className="w-full bg-[#0d1117] border border-blue-500/30 rounded-lg p-3 text-sm text-gray-200 focus:outline-hidden focus:border-blue-500 min-h-[300px] resize-y"
                        />
                      ) : (
                        <div className="bg-[#0d1117] border border-[#30363d] rounded-lg p-3 max-h-[400px] overflow-y-auto">
                          <DraftText text={aiDraft} />
                        </div>
                      )}
                    </div>
                  )}
                </div>
                </div>
              </div>
              </>)}
            </div>
          </div>
        </div>
      )}

      {showShareDialog && id && <ShareLinksDialog projectId={id} onClose={() => setShowShareDialog(false)} />}
      {showDeleteDialog && project && (
        <DeleteProjectDialog project={project} onClose={closeDeleteDialog} onDeleted={() => navigate('/dashboard', { replace: true })} />
      )}
    </>
  );
}
