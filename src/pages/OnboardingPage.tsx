import { cloneElement, useEffect, useRef, useState, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { supabase, getEdgeFunctionHeaders } from '../lib/supabase';
import { ArrowRight, ArrowLeft, User, FolderPlus, Search, Bookmark, Sparkles } from 'lucide-react';
import NavBar from '../components/NavBar';
import OnboardingAdvisor from '../components/OnboardingAdvisor';
import type { OrgProfile } from '../lib/onboardingAdvisor';
import { findFirstProject, formFor, saveFirstProject } from '../lib/firstProject';
import { updateMatches, type SearchableProject } from '../lib/updateMatches';
import { SUPABASE_URL } from '../lib/supabaseProject';

const ONBOARDING_URL = `${SUPABASE_URL}/functions/v1/onboarding`;

const STEPS = [
  { num: 1, title: 'Welcome', icon: <Sparkles size={24} />, description: 'Welcome to FunderMatch! Let\'s get you set up in a few quick steps.' },
  { num: 2, title: 'Your Profile', icon: <User size={24} />, description: 'Tell us about your organization so we can find the best funders for you.' },
  { num: 3, title: 'First Project', icon: <FolderPlus size={24} />, description: 'Create your first funding project to start tracking grant opportunities.' },
  { num: 4, title: 'Find Matches', icon: <Search size={24} />, description: 'Discover funders that align with your mission and programs.' },
  { num: 5, title: 'Save & Track', icon: <Bookmark size={24} />, description: 'Save promising funders to your tracker and start managing your pipeline.' },
];

export default function OnboardingPage() {
  useEffect(() => {
    document.title = 'Welcome to FunderMatch';
    const desc = document.querySelector<HTMLMetaElement>('meta[name="description"]');
    if (desc) desc.content = 'Set up your nonprofit profile to get personalized funder matches.';
  }, []);

  const { user, loading } = useAuth();
  const navigate = useNavigate();
  const [currentStep, setCurrentStep] = useState(1);
  const [completedSteps, setCompletedSteps] = useState<number[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  // FM-IC-ONB-003: capture county-level location + plain-language fields of
  // work in the onboarding tutorial. These previously had placeholder
  // inputs that weren't wired anywhere, so the audit graded ONB-003
  // PARTIAL ("county-level granularity not enforced"). The save_profile
  // action on the onboarding edge function persists them to
  // public.user_profiles.
  const [orgName, setOrgName] = useState('');
  const [missionStatement, setMissionStatement] = useState('');
  const [city, setCity] = useState('');
  const [stateAbbr, setStateAbbr] = useState('');
  const [county, setCounty] = useState('');
  const [orgType, setOrgType] = useState('');
  const [fieldsOfWork, setFieldsOfWork] = useState<string[]>([]);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  // Step 3: project creation state
  const [projectName, setProjectName] = useState('');
  const [projectDescription, setProjectDescription] = useState('');
  const [targetFunding, setTargetFunding] = useState('');
  const [focusArea, setFocusArea] = useState('');
  const [projectError, setProjectError] = useState<string | null>(null);
  const [isCreatingProject, setIsCreatingProject] = useState(false);
  // The project this step already created: null if none, undefined until known
  const firstProject = useRef<SearchableProject | null | undefined>(undefined);
  // The id the server has recorded for it, which is how it's found after a reload
  const recordedProjectId = useRef<string | null>(null);

  const FIELDS_OF_WORK_OPTIONS: string[] = [
    'Arts & Culture',
    'Civic Engagement',
    'Community Development',
    'Disability Services',
    'Education',
    'Environment',
    'Food Security',
    'Health',
    'Housing',
    'Human Services',
    'Immigrant Services',
    'Mental Health',
    'Public Safety',
    'Racial Equity',
    'Research',
    'Veterans',
    'Workforce Development',
    'Youth Development',
  ];

  const toggleFieldOfWork = (label: string) => {
    setFieldsOfWork((prev) =>
      prev.includes(label) ? prev.filter((v) => v !== label) : [...prev, label],
    );
  };


  useEffect(() => {
    if (!loading && user) loadProgress();
    // By id: returning to the tab renews `user`, and loading again would move
    // the user to another step or replace what they are typing
  }, [user?.id, loading]);

  /** Looks up the project this step already created, and shows it in the form. */
  const loadFirstProject = async (userId: string) => {
    const project = await findFirstProject(supabase, userId);
    if (firstProject.current !== undefined) return;
    firstProject.current = project;
    if (!project) return;
    recordedProjectId.current = project.id;
    const form = formFor(project);
    setProjectName(form.name);
    setProjectDescription(form.description);
    setTargetFunding(form.funding);
    setFocusArea(form.focusArea);
  };

  const loadProgress = async () => {
    try {
      const headers = await getEdgeFunctionHeaders();
      const res = await fetch(ONBOARDING_URL, { headers });
      if (res.ok) {
        const data = await res.json();
        if (data.completed_at || data.skipped) {
          // Set the flag AuthGuard reads, or it sends this user straight back
          // here from /portfolio (new device or cleared storage) in a loop.
          localStorage.setItem('onboarding_complete', 'true');
          navigate('/portfolio');
          return;
        }
        // The server stores whatever step it was sent; keep it within STEPS so
        // the render's STEPS[currentStep - 1] lookup can't come back undefined.
        setCurrentStep(Math.min(Math.max(Number(data.current_step) || 1, 1), STEPS.length));
        setCompletedSteps(data.completed_steps || []);
        if (user && firstProject.current === undefined) await loadFirstProject(user.id);
      }
    } catch (err) {
      console.error('Error loading onboarding:', err);
    } finally {
      setIsLoading(false);
    }
  };

  // FM-IC-ONB-003: persist Step 2 profile via the onboarding edge function.
  const saveProfile = async (): Promise<boolean> => {
    setSaveError(null);
    setIsSaving(true);
    try {
      const headers = await getEdgeFunctionHeaders();
      const res = await fetch(ONBOARDING_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({
          action: 'save_profile',
          profile: {
            organization_name: orgName,
            mission_statement: missionStatement,
            city,
            state: stateAbbr,
            county,
            org_type: orgType,
            fields_of_work: fieldsOfWork,
          },
        }),
      });
      if (!res.ok) {
        let msg = 'Could not save profile';
        try { const j = await res.json(); if (j?.error) msg = j.error; } catch { /* ignore */ }
        setSaveError(msg);
        return false;
      }
      return true;
    } catch (err: any) {
      console.error('Error saving profile:', err);
      setSaveError(err?.message || 'Could not save profile');
      return false;
    } finally {
      setIsSaving(false);
    }
  };

  /**
   * Create a project row in public.projects from the Step 3 form, or update
   * the one it already created if the user came back to this step, then
   * record the project ID on onboarding_progress.first_project_id so the
   * rest of the onboarding flow (and the dashboard) can reference it.
   */
  const createProject = async (): Promise<boolean> => {
    setProjectError(null);
    setIsCreatingProject(true);
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const activeUser = sessionData.session?.user;
      if (!activeUser) {
        setProjectError('Your session has expired. Please sign in again.');
        return false;
      }

      if (firstProject.current === undefined) {
        await loadFirstProject(activeUser.id);
        if (firstProject.current) {
          setProjectError('You already created this project. Check it, then press Continue.');
          return false;
        }
      }

      const before = firstProject.current ?? null;
      const data = await saveFirstProject(supabase, activeUser.id, {
        name: projectName, description: projectDescription, funding: targetFunding, focusArea,
      }, before);
      firstProject.current = data;

      // Find its funders while the user goes through the last steps. The
      // project's page says so if this fails, or searches if it was cut short.
      if (data !== before) {
        getEdgeFunctionHeaders()
          .then((headers) => updateMatches(supabase, data, headers))
          .catch((err) => console.warn('Match computation failed (non-blocking):', err));
      }

      if (recordedProjectId.current !== data.id) {
        try {
          const headers = await getEdgeFunctionHeaders();
          const res = await fetch(ONBOARDING_URL, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify({ first_project_id: data.id }),
          });
          if (!res.ok) throw new Error(`Onboarding answered ${res.status}`);
          recordedProjectId.current = data.id;
        } catch (progressErr) {
          // Non-blocking: the project is saved, and this is tried again if
          // the user comes back to this step.
          console.warn('Could not update onboarding progress with project ID:', progressErr);
        }
      }

      return true;
    } catch (err: any) {
      console.error('Error creating project:', err);
      const msg = err?.message || 'Could not create project';
      setProjectError(msg);
      return false;
    } finally {
      setIsCreatingProject(false);
    }
  };

  const saveProgress = async (step: number, completed: number[]) => {
    try {
      const headers = await getEdgeFunctionHeaders();
      await fetch(ONBOARDING_URL, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ current_step: step, completed_steps: completed }),
      });
    } catch (err) {
      console.error('Error saving progress:', err);
    }
  };

  // FM-IC-ONB-003: when leaving Step 2 (profile), persist what the user
  // entered so the data is captured even if they bounce out of the
  // tutorial. Skip the save quietly if every field is blank.
  const saveProfileIfEntered = async (): Promise<boolean> => {
    const anyProfileField = !!(
      orgName || missionStatement || city || stateAbbr || county || orgType || fieldsOfWork.length
    );
    return anyProfileField ? saveProfile() : true;
  };

  const handleNext = async () => {
    if (currentStep === 2) {
      const ok = await saveProfileIfEntered();
      if (!ok) return; // surface the error to the user and stay on step
    }

    // Step 3: create the project before advancing
    if (currentStep === 3) {
      if (!projectName.trim()) {
        setProjectError('Project name is required.');
        return;
      }
      const ok = await createProject();
      if (!ok) return; // stay on step so the user can see the error
    }

    const newCompleted = [...completedSteps, currentStep].filter((v, i, a) => a.indexOf(v) === i);
    setCompletedSteps(newCompleted);

    if (currentStep >= 5) {
      // Complete onboarding. Send every step: the server only sets
      // completed_at once all five are listed, and a user who jumped ahead
      // (the advisor's "Create my first project") never visited steps 1-2.
      await saveProgress(5, STEPS.map((s) => s.num));
      localStorage.setItem('onboarding_complete', 'true');
      navigate('/dashboard');
      return;
    }

    const nextStep = currentStep + 1;
    setCurrentStep(nextStep);
    await saveProgress(nextStep, newCompleted);
  };

  const handleBack = () => {
    if (currentStep > 1) setCurrentStep(currentStep - 1);
  };

  const handleSkip = async () => {
    try {
      const headers = await getEdgeFunctionHeaders();
      await fetch(ONBOARDING_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ action: 'skip' }),
      });
      localStorage.setItem('onboarding_complete', 'true');
      navigate('/dashboard');
    } catch (err) {
      console.error('Error skipping:', err);
    }
  };

  // Build the org profile from form state so the advisor has current context.
  // Must stay above the loading early return: a hook that only runs once
  // loading finishes changes the hook count between renders (React #310).
  const advisorProfile: OrgProfile = useMemo(() => ({
    organization_name: orgName || undefined,
    mission_statement: missionStatement || undefined,
    city: city || undefined,
    state: stateAbbr || undefined,
    county: county || undefined,
    org_type: orgType || undefined,
    fields_of_work: fieldsOfWork.length > 0 ? fieldsOfWork : undefined,
  }), [orgName, missionStatement, city, stateAbbr, county, orgType, fieldsOfWork]);

  if (loading || isLoading) return (
    <>
      <NavBar />
      <main id="main-content" className="min-h-screen bg-[#0d1117] text-white flex items-center justify-center">
        <div className="text-gray-400">Loading...</div>
      </main>
    </>
  );

  const step = STEPS[currentStep - 1];

  // Map the 1-based onboarding step to the 0-based advisor step.
  // Steps 1-2 map to advisor steps 0-1; steps 3-5 map to 2-3.
  const advisorStep = Math.min(currentStep - 1, 3) as 0 | 1 | 2 | 3;

  const handleAdvisorCreateProject = async () => {
    // Jump to step 3 (First Project) if not already there
    if (currentStep >= 3 || isSaving) return;
    // Leaving step 2 this way saves the profile just as Continue does.
    if (currentStep === 2 && !(await saveProfileIfEntered())) return;
    setCurrentStep(3);
    await saveProgress(3, completedSteps);
  };

  return (
    <>
      <NavBar />
      <main id="main-content" className="min-h-screen bg-[#0d1117] text-white flex flex-col">
      {/* Progress bar */}
      <div className="border-b border-[#30363d] bg-[#161b22]">
        <div className="max-w-2xl mx-auto px-4 py-4">
          <div className="flex items-center justify-between gap-4 mb-3">
              <button
                onClick={() => window.dispatchEvent(new Event('fm:start-tour'))}
                className="min-h-6 text-sm text-blue-400 hover:text-blue-300 transition-colors"
              >
                Take a quick tour
              </button>
              <button onClick={handleSkip} className="min-h-6 text-sm text-gray-400 hover:text-gray-200 transition-colors">
                Skip setup
              </button>
          </div>
          <div className="flex gap-1" aria-hidden="true">
            {STEPS.map(s => (
              <div key={s.num} className={`flex-1 h-1.5 rounded-full transition-colors ${
                completedSteps.includes(s.num) ? 'bg-green-500' :
                s.num === currentStep ? 'bg-blue-500' : 'bg-[#30363d]'
              }`} />
            ))}
          </div>
          <p className="sm:hidden mt-2 text-xs text-gray-300">Step {currentStep} of {STEPS.length}: {step.title}</p>
          <ol className="hidden sm:flex gap-1 mt-2">
            {STEPS.map(s => (
              <li key={s.num} aria-current={s.num === currentStep ? 'step' : undefined}
                className={`flex-1 text-xs ${s.num === currentStep ? 'text-blue-400 font-semibold' : 'text-gray-400'}`}>
                {s.title}
              </li>
            ))}
          </ol>
        </div>
      </div>

      {/* Step content */}
      <div className="flex-1 flex items-start sm:items-center justify-center px-4 pt-8 pb-28 sm:py-12">
        <div className="max-w-md w-full text-center">
          <div className={`w-16 h-16 mx-auto mb-6 rounded-2xl flex items-center justify-center ${
            currentStep === 1 ? 'bg-blue-600' : 'bg-[#161b22] border border-[#30363d]'
          }`}>
            {step.icon}
          </div>

          <h1 className="text-2xl font-bold mb-6">
            {currentStep === 1 ? 'Welcome to FunderMatch' : step.title}
          </h1>

          {currentStep === 1 && (
            <div className="text-left bg-[#161b22] border border-[#30363d] rounded-lg p-4 mb-8">
              {STEPS.slice(1).map(s => (
                <div key={s.num} className="flex items-center gap-3 py-1.5">
                  <span className="w-6 h-6 shrink-0 bg-[#30363d] rounded-full text-xs font-semibold flex items-center justify-center text-gray-300">{cloneElement(s.icon, { size: 14 })}</span>
                  <span className="text-sm text-gray-300">{s.description.split('.')[0]}</span>
                </div>
              ))}
            </div>
          )}

          {currentStep === 2 && (
            <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-5 mb-6 text-left space-y-4">
              <div>
              <label htmlFor="ob-name" className="text-xs text-gray-300 mb-1 block">Organization name</label>
              <input id="ob-name" type="text"
                value={orgName} onChange={(e) => setOrgName(e.target.value)}
                className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-2 text-white text-sm focus:outline-hidden focus:border-blue-500" />
              </div>
              <div>
              <label htmlFor="ob-mission" className="text-xs text-gray-300 mb-1 block">Mission statement</label>
              <input id="ob-mission" type="text"
                value={missionStatement} onChange={(e) => setMissionStatement(e.target.value)}
                className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-2 text-white text-sm focus:outline-hidden focus:border-blue-500" />
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div><label htmlFor="ob-city" className="text-xs text-gray-300 mb-1 block">City</label>
                <input id="ob-city" type="text"
                  value={city} onChange={(e) => setCity(e.target.value)}
                  className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-2 text-white text-sm focus:outline-hidden focus:border-blue-500" /></div>
                <div><label htmlFor="ob-county" className="text-xs text-gray-300 mb-1 block">County</label>
                <input id="ob-county" type="text"
                  value={county} onChange={(e) => setCounty(e.target.value)}
                  className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-2 text-white text-sm focus:outline-hidden focus:border-blue-500" /></div>
                <div><label htmlFor="ob-state" className="text-xs text-gray-300 mb-1 block">State</label>
                <input id="ob-state" type="text" maxLength={2}
                  value={stateAbbr} onChange={(e) => setStateAbbr(e.target.value.toUpperCase())}
                  className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-2 text-white text-sm focus:outline-hidden focus:border-blue-500" /></div>
              </div>
              <div>
              <label htmlFor="ob-type" className="text-xs text-gray-300 mb-1 block">Organization type</label>
              <select id="ob-type"
                value={orgType} onChange={(e) => setOrgType(e.target.value)}
                className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-2 text-white text-sm">
                <option value="">Select...</option>
                <option value="501c3">501(c)(3) Public Charity</option>
                <option value="501c4">501(c)(4) Social Welfare</option>
                <option value="foundation">Private Foundation</option>
                <option value="fiscal">Fiscal Sponsorship</option>
              </select>
              </div>
              <div>
                <p className="text-xs font-medium text-gray-300 mb-2">Fields of work <span className="text-gray-400 font-normal">(pick any)</span></p>
                <div className="flex flex-wrap gap-2">
                  {FIELDS_OF_WORK_OPTIONS.map((label) => {
                    const selected = fieldsOfWork.includes(label);
                    return (
                      <button type="button" key={label}
                        onClick={() => toggleFieldOfWork(label)}
                        aria-pressed={selected}
                        className={`px-2.5 py-1 rounded-full text-xs border transition-colors ${
                          selected
                            ? 'bg-blue-600 border-blue-500 text-white'
                            : 'bg-[#0d1117] border-[#30363d] text-gray-300 hover:border-blue-400'
                        }`}>
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>
              {saveError && (
                <p role="alert" className="text-xs text-red-400">{saveError}</p>
              )}
              {isSaving && (
                <p className="text-xs text-gray-500">Saving your profile...</p>
              )}
            </div>
          )}

          {currentStep === 3 && (
            <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-5 mb-6 text-left space-y-4">
              <div>
              <label htmlFor="ob-project" className="text-xs text-gray-300 mb-1 block">Project name</label>
              <input id="ob-project" type="text" placeholder="Youth STEM Education Program"
                value={projectName}
                onChange={(e) => { setProjectName(e.target.value); setProjectError(null); }}
                className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-2 text-white text-sm focus:outline-hidden focus:border-blue-500" />
              </div>
              <div>
              <label htmlFor="ob-project-desc" className="text-xs text-gray-300 mb-1 block">What does it do, and who does it serve?</label>
              <textarea id="ob-project-desc"
                rows={3}
                value={projectDescription}
                onChange={(e) => setProjectDescription(e.target.value)}
                className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-2 text-white text-sm focus:outline-hidden focus:border-blue-500 resize-none" />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="ob-target" className="text-xs text-gray-300 mb-1 block">Target funding</label>
                  <input id="ob-target" type="text" placeholder="$50,000"
                    value={targetFunding}
                    onChange={(e) => setTargetFunding(e.target.value)}
                    className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-2 text-white text-sm focus:outline-hidden focus:border-blue-500" />
                </div>
                <div>
                  <label htmlFor="ob-focus" className="text-xs text-gray-300 mb-1 block">Focus area</label>
                  <select
                    id="ob-focus"
                    value={focusArea}
                    onChange={(e) => setFocusArea(e.target.value)}
                    className="w-full bg-[#0d1117] border border-[#30363d] rounded-lg px-3 py-2 text-white text-sm">
                    <option value="">Select...</option>
                    <option value="Education">Education</option>
                    <option value="Health">Health</option>
                    <option value="Environment">Environment</option>
                    <option value="Arts & Culture">Arts & Culture</option>
                    <option value="Community Development">Community Development</option>
                    <option value="Human Services">Human Services</option>
                  </select>
                </div>
              </div>
              {projectError && (
                <p role="alert" className="text-xs text-red-400">{projectError}</p>
              )}
              {isCreatingProject && (
                <p className="text-xs text-gray-500">Saving your project...</p>
              )}
            </div>
          )}

          {currentStep === 4 && (
            <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-5 mb-6 text-left space-y-4">
              <p className="text-sm text-gray-300">An example of what your matches will look like:</p>
              {[
                { name: 'Community Foundation', type: 'Foundation', match: '95%', focus: 'Education & Youth' },
                { name: 'Regional Health Trust', type: 'Trust', match: '88%', focus: 'Community Health' },
                { name: 'National Arts Council', type: 'Government', match: '82%', focus: 'Arts & Culture' },
              ].map(funder => (
                <div key={funder.name} className="flex items-center justify-between p-3 bg-[#0d1117] rounded-lg">
                  <div>
                    <p className="text-sm text-white font-medium">{funder.name}</p>
                    <p className="text-xs text-gray-500">{funder.type} · {funder.focus}</p>
                  </div>
                  <span className="text-sm font-bold text-green-400">{funder.match}</span>
                </div>
              ))}
            </div>
          )}

          {currentStep === 5 && (
            <div className="bg-[#161b22] border border-[#30363d] rounded-lg p-5 mb-6 text-left space-y-3">
              <div className="space-y-2">
                {[
                  'Track funders in your personalized pipeline',
                  'Set deadlines and get automated reminders',
                  'Generate AI-powered grant proposals',
                  'Invite team members to collaborate',
                  'Export reports and share progress',
                ].map(tip => (
                  <div key={tip} className="flex items-center gap-2 text-sm text-gray-400">
                    <span className="w-1.5 h-1.5 bg-green-500 rounded-full shrink-0" />
                    {tip}
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex items-center justify-between">
            <button onClick={handleBack} disabled={currentStep === 1}
              className="flex items-center gap-1 min-h-11 text-sm text-gray-400 hover:text-white disabled:invisible transition-colors">
              <ArrowLeft size={16} /> Back
            </button>
            <button onClick={handleNext}
              disabled={isCreatingProject || isSaving}
              className="flex items-center gap-2 px-6 py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed">
              {isCreatingProject ? 'Saving...' : currentStep >= 5 ? 'Finish Setup' : 'Continue'} <ArrowRight size={16} />
            </button>
          </div>
        </div>
      </div>
    </main>

      {/* AI Grant Strategy Advisor — collapsible chat panel */}
      <OnboardingAdvisor
        step={advisorStep}
        profile={advisorProfile}
        onCreateProject={handleAdvisorCreateProject}
      />
    </>
  );
}
