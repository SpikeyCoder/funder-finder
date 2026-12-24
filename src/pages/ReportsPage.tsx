import { useEffect, useRef, useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { getEdgeFunctionHeaders } from '../lib/supabase';
import NavBar from '../components/NavBar';
import { Download, FileText, TrendingUp, DollarSign, Target, Award, Clock, BarChart3, PieChart } from 'lucide-react';
import { SUPABASE_URL } from '../lib/supabaseProject';

const REPORTS_URL = `${SUPABASE_URL}/functions/v1/reports-portfolio`;
const GENERATE_URL = `${SUPABASE_URL}/functions/v1/generate-report`;

interface KPIs {
  total_grants: number;
  proposals_submitted: number;
  /** Null until a grant has been awarded or declined. */
  win_rate: number | null;
  total_awarded: number;
  pending_ask: number;
  avg_grant_size: number;
}

interface PipelineItem { name: string; color: string; count: number; amount: number; }
interface ProjectItem { id: string; name: string; count: number; awarded: number; pending: number; }
interface TimelineItem { quarter: string; submitted: number; awarded: number; }
interface ComplianceSummary { total: number; compliant: number; upcoming: number; overdue: number; }
interface FunderTypeItem { type: string; count: number; amount: number; }
interface FilterOptions { projects: { id: string; name: string }[]; statuses: { slug: string; name: string }[]; }

// Named as the edge functions read them. An empty value means no filter.
const NO_FILTERS = { period: '', project_ids: '', statuses: '' };
const PERIODS = [
  { value: 'year', label: 'Added this year' },
  { value: 'quarter', label: 'Added this quarter' },
  { value: 'month', label: 'Added this month' },
];

export default function ReportsPage() {
  useEffect(() => {
    document.title = 'Reports | FunderMatch';
    const desc = document.querySelector<HTMLMetaElement>('meta[name="description"]');
    if (desc) desc.content = 'Reporting tools for grant cycles, pipeline status, and outcomes.';
  }, []);

  const { user, loading } = useAuth();
  const [kpis, setKpis] = useState<KPIs | null>(null);
  const [pipeline, setPipeline] = useState<PipelineItem[]>([]);
  const [byProject, setByProject] = useState<ProjectItem[]>([]);
  const [timeline, setTimeline] = useState<TimelineItem[]>([]);
  const [compliance, setCompliance] = useState<ComplianceSummary | null>(null);
  const [byFunderType, setByFunderType] = useState<FunderTypeItem[]>([]);
  const [options, setOptions] = useState<FilterOptions | null>(null);
  const [filters, setFilters] = useState(NO_FILTERS);
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const latestRequest = useRef(0);

  useEffect(() => {
    if (!loading && user) loadReport();
  }, [user, loading, filters]);

  const loadReport = async () => {
    const request = ++latestRequest.current;
    try {
      setIsLoading(true);
      setError('');
      const headers = await getEdgeFunctionHeaders();
      const res = await fetch(`${REPORTS_URL}?${new URLSearchParams(filters)}`, { headers });
      if (!res.ok) throw new Error(`reports-portfolio answered ${res.status}`);
      const data = await res.json();
      // A slower answer to an earlier choice must not replace this one
      if (request === latestRequest.current) {
        setOptions(data.filters || null);
        setKpis(data.kpis);
        setPipeline(data.pipeline || []);
        setByProject(data.byProject || []);
        setTimeline(data.timeline || []);
        setCompliance(data.compliance);
        setByFunderType(data.byFunderType || []);
      }
    } catch (err) {
      console.error('Error loading report:', err);
      if (request === latestRequest.current) setError('The report could not be loaded. Please try again.');
    } finally {
      if (request === latestRequest.current) setIsLoading(false);
    }
  };

  const handleExportCSV = async () => {
    try {
      const headers = await getEdgeFunctionHeaders();
      const res = await fetch(GENERATE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ format: 'csv', ...filters }),
      });
      if (!res.ok) throw new Error(`generate-report answered ${res.status}`);
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `fundermatch-report-${new Date().toISOString().split('T')[0]}.csv`;
      a.click();
    } catch (err) {
      console.error('Export failed:', err);
      setError('The export failed. Please try again.');
    }
  };

  const handleExportPDF = () => {
    window.print();
  };

  const fmt = (n: number) => n >= 1000000 ? `$${(n / 1000000).toFixed(1)}M` : n >= 1000 ? `$${(n / 1000).toFixed(0)}K` : `$${n.toLocaleString()}`;
  const maxPipelineCount = Math.max(...pipeline.map(p => p.count), 1);
  const maxProjectAmt = Math.max(...byProject.map(p => p.awarded + p.pending), 1);

  const isFiltered = Object.values(filters).some(Boolean);
  const filterSelect = (name: keyof typeof NO_FILTERS, label: string, all: string, choices: { value: string; label: string }[]) => (
    <select value={filters[name]} onChange={e => setFilters({ ...filters, [name]: e.target.value })} aria-label={label}
      className="max-w-full bg-[#161b22] border border-[#30363d] rounded-lg px-3 py-2 text-sm text-white">
      <option value="">{all}</option>
      {choices.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
    </select>
  );

  if (loading) return null;

  return (
    <div className="min-h-screen bg-[#0d1117] text-white">
      <NavBar />
      <main id="main-content" className="max-w-6xl mx-auto px-4 py-8">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-6">
          <div>
            <h1 className="text-2xl font-bold">Reports</h1>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button onClick={handleExportCSV}
              className="flex items-center gap-2 px-4 py-2 bg-[#161b22] border border-[#30363d] hover:border-blue-500 rounded-lg text-sm transition-colors">
              <Download size={16} /> Export CSV
            </button>
            <button onClick={handleExportPDF}
              className="flex items-center gap-2 px-4 py-2 bg-[#161b22] border border-[#30363d] hover:border-blue-500 rounded-lg text-sm transition-colors">
              <FileText size={16} /> Export PDF
            </button>
          </div>
        </div>

        {options && options.projects.length > 0 && (
          <div className="flex flex-wrap items-center gap-3 mb-6">
            {filterSelect('period', 'Filter by date added', 'Any date', PERIODS)}
            {filterSelect('project_ids', 'Filter by project', 'All projects', options.projects.map(p => ({ value: p.id, label: p.name })))}
            {filterSelect('statuses', 'Filter by status', 'All statuses', options.statuses.map(s => ({ value: s.slug, label: s.name })))}
            {isFiltered && (
              <button onClick={() => setFilters(NO_FILTERS)} className="min-h-6 text-sm text-blue-400 hover:underline">Clear filters</button>
            )}
          </div>
        )}

        {error && <p role="alert" className="mb-6 p-3 bg-red-900/20 border border-red-800 rounded-lg text-red-200 text-sm">{error}</p>}

        {!kpis ? !error && (
          <div className="text-center py-12 text-gray-400">Loading report data...</div>
        ) : (
          <div aria-busy={isLoading} className={isLoading ? 'opacity-60 transition-opacity' : 'transition-opacity'}>
            {/* KPI Cards */}
            <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4 mb-8">
              {[
                { label: 'Total Grants', value: kpis?.total_grants || 0, icon: <BarChart3 size={18} />, color: 'text-blue-400' },
                { label: 'Submitted', value: kpis?.proposals_submitted || 0, icon: <Target size={18} />, color: 'text-purple-400' },
                { label: 'Win Rate', value: kpis?.win_rate == null ? '—' : `${kpis.win_rate}%`, icon: <TrendingUp size={18} />, color: 'text-green-400' },
                { label: 'Total Awarded', value: fmt(kpis?.total_awarded || 0), icon: <Award size={18} />, color: 'text-yellow-400' },
                { label: 'Pending Ask', value: fmt(kpis?.pending_ask || 0), icon: <Clock size={18} />, color: 'text-orange-400' },
                { label: 'Avg Grant Size', value: fmt(kpis?.avg_grant_size || 0), icon: <DollarSign size={18} />, color: 'text-emerald-400' },
              ].map(kpi => (
                <div key={kpi.label} className="bg-[#161b22] border border-[#30363d] rounded-lg p-4">
                  <div className={`mb-2 ${kpi.color}`}>{kpi.icon}</div>
                  <p className="text-xl font-bold text-white">{kpi.value}</p>
                  <p className="text-xs text-gray-400">{kpi.label}</p>
                </div>
              ))}
            </div>

            <div className="grid md:grid-cols-2 gap-6 mb-8">
              {/* Pipeline Breakdown */}
              <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-5">
                <h2 className="text-sm font-semibold mb-4 flex items-center gap-2"><PieChart size={16} /> Pipeline Breakdown</h2>
                <div className="space-y-3">
                  {pipeline.map(item => (
                    <div key={item.name}>
                      <div className="flex justify-between text-xs mb-1">
                        <span className="text-gray-300">{item.name}</span>
                        <span className="text-gray-400">{item.count} grant{item.count !== 1 ? 's' : ''}</span>
                      </div>
                      <div className="h-2 bg-[#0d1117] rounded-full overflow-hidden">
                        <div className="h-full rounded-full transition-all" style={{
                          width: `${(item.count / maxPipelineCount) * 100}%`,
                          backgroundColor: item.color,
                        }} />
                      </div>
                    </div>
                  ))}
                  {pipeline.length === 0 && <p className="text-gray-400 text-sm">No data yet</p>}
                </div>
              </div>

              {/* Funding by Project */}
              <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-5">
                <h2 className="text-sm font-semibold mb-4 flex items-center gap-2"><BarChart3 size={16} /> Funding by Project</h2>
                <div className="space-y-3">
                  {byProject.map(proj => (
                    <div key={proj.id}>
                      <div className="flex justify-between text-xs mb-1">
                        <span className="text-gray-300 min-w-0 truncate mr-3">{proj.name}</span>
                        <span className="text-gray-400">{fmt(proj.awarded)} awarded · {fmt(proj.pending)} pending</span>
                      </div>
                      <div className="h-2 bg-[#0d1117] rounded-full overflow-hidden flex">
                        <div className="h-full bg-green-500 transition-all" style={{ width: `${(proj.awarded / maxProjectAmt) * 100}%` }} />
                        <div className="h-full bg-yellow-500 transition-all" style={{ width: `${(proj.pending / maxProjectAmt) * 100}%` }} />
                      </div>
                    </div>
                  ))}
                  {byProject.length === 0 && <p className="text-gray-400 text-sm">No data yet</p>}
                </div>
              </div>
            </div>

            {/* Timeline */}
            <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-5 mb-8">
              <h2 className="text-sm font-semibold mb-4 flex items-center gap-2"><TrendingUp size={16} /> Quarterly Timeline</h2>
              {timeline.length > 0 ? (
                <div className="flex items-end gap-2 h-32">
                  {timeline.map(q => {
                    const max = Math.max(...timeline.map(t => Math.max(t.submitted, t.awarded)), 1);
                    return (
                      <div key={q.quarter} className="flex-1 flex flex-col items-center gap-1">
                        <div className="flex gap-0.5 items-end w-full justify-center" style={{ height: '80px' }}>
                          <div className="w-3 bg-blue-500 rounded-t" title={`${q.submitted} submitted`} style={{ height: `${(q.submitted / max) * 80}px` }} />
                          <div className="w-3 bg-green-500 rounded-t" title={`${q.awarded} awarded`} style={{ height: `${(q.awarded / max) * 80}px` }} />
                        </div>
                        <p className="text-xs text-gray-400">{q.quarter}</p>
                        <span className="sr-only">{q.submitted} submitted, {q.awarded} awarded</span>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="text-gray-400 text-sm">No timeline data yet</p>
              )}
              <div className="flex gap-4 mt-3 text-xs text-gray-400">
                <span className="flex items-center gap-1"><span className="w-2 h-2 bg-blue-500 rounded-sm" /> Submitted</span>
                <span className="flex items-center gap-1"><span className="w-2 h-2 bg-green-500 rounded-sm" /> Awarded</span>
              </div>
            </div>

            {/* Funding by Funder Type */}
            <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-5 mb-8">
              <h2 className="text-sm font-semibold mb-4 flex items-center gap-2"><PieChart size={16} /> Funding by Funder Type</h2>
              <div className="space-y-3">
                {byFunderType.length > 0 ? byFunderType.map(item => (
                  <div key={item.type}>
                    <div className="flex justify-between text-xs mb-1">
                      <span className="text-gray-300">{item.type}</span>
                      <span className="text-gray-400">{item.count} grant{item.count !== 1 ? 's' : ''} · {fmt(item.amount)}</span>
                    </div>
                    <div className="h-2 bg-[#0d1117] rounded-full overflow-hidden">
                      <div className="h-full rounded-full bg-indigo-500 transition-all" style={{
                        width: `${(item.count / Math.max(...byFunderType.map(b => b.count), 1)) * 100}%`,
                      }} />
                    </div>
                  </div>
                )) : <p className="text-gray-400 text-sm">No funder type data available</p>}
              </div>
            </div>

            {/* Compliance Summary */}
            {compliance && (
              <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-5">
                <h2 className="text-sm font-semibold mb-4">Compliance Summary</h2>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                  <div className="text-center"><p className="text-lg font-bold">{compliance.total}</p><p className="text-xs text-gray-400">Total</p></div>
                  <div className="text-center"><p className="text-lg font-bold text-green-400">{compliance.compliant}</p><p className="text-xs text-gray-400">Compliant</p></div>
                  <div className="text-center"><p className="text-lg font-bold text-yellow-400">{compliance.upcoming}</p><p className="text-xs text-gray-400">Upcoming</p></div>
                  <div className="text-center"><p className="text-lg font-bold text-red-400">{compliance.overdue}</p><p className="text-xs text-gray-400">Overdue</p></div>
                </div>
              </div>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
