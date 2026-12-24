import { useLocation, Link } from 'react-router-dom';
import { useState, useRef, useEffect } from 'react';
import { Bug, CircleUser, Menu, X, ChevronDown } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import NotificationBell from './NotificationBell';
import ThemeToggle from './ThemeToggle';

const reportBug = () => window.dispatchEvent(new Event('fm:report-bug'));

// Named after the page each one opens.
const ACCOUNT_LINKS = [
  { to: '/reports', label: 'Reports' },
  { to: '/applications', label: 'Past Applications' },
  { to: '/import', label: 'Import Data' },
  { to: '/settings/team', label: 'Team' },
  { to: '/settings', label: 'Settings' },
];

export default function NavBar() {
  const location = useLocation();
  const { user, loading, signOut } = useAuth();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const accountRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (accountRef.current && !accountRef.current.contains(e.target as Node)) {
        setAccountOpen(false);
      }
    }
    if (accountOpen) document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [accountOpen]);

  const isActive = (path: string) => location.pathname === path || location.pathname.startsWith(path + '/');

  const linkClass = (path: string) =>
    `px-2 xl:px-3 py-2 min-h-[44px] flex items-center whitespace-nowrap text-sm font-medium rounded-lg transition-colors ${
      isActive(path)
        ? 'text-white bg-white/8'
        : 'text-gray-400 hover:text-white hover:bg-white/4'
    }`;

  const mobileLink = (path: string, label: string) => {
    // /settings/team has its own entry, so /settings must match exactly.
    const active = path === '/settings' ? location.pathname === path : isActive(path);
    return (
      <Link key={path} to={path} onClick={() => setMobileOpen(false)} aria-current={active ? 'page' : undefined}
        className={`block w-full text-left px-3 py-2.5 text-sm font-medium rounded-lg transition-colors ${active ? 'text-white bg-white/8' : 'text-gray-400 hover:text-white hover:bg-white/4'}`}>
        {label}
      </Link>
    );
  };

  return (
    <>
      <a href="#main-content" className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:bg-blue-600 focus:text-white focus:px-4 focus:py-2 focus:rounded-sm">
        Skip to main content
      </a>
      <nav aria-label="Main navigation" className="sticky top-0 z-40 w-full bg-[#0d1117] border-b border-[#1b2130]">
        <div className="max-w-6xl mx-auto flex items-center justify-between h-16 px-6">
          <Link to="/" className="text-white font-bold text-lg tracking-tight shrink-0 hover:opacity-80 transition-opacity">FunderMatch</Link>
          <div className="hidden lg:flex items-center gap-1">
            <Link to="/mission" data-tour="find-funders" className={linkClass('/mission')} aria-current={isActive('/mission') ? 'page' : undefined}>Find Funders</Link>
            {!loading && user && (
              <Link to="/saved" className={linkClass('/saved')} aria-current={isActive('/saved') ? 'page' : undefined}>Saved Funders</Link>
            )}
            <Link to="/browse" data-tour="browse" className={linkClass('/browse')} aria-current={isActive('/browse') ? 'page' : undefined}>Browse Grants</Link>
            <Link to="/search" className={linkClass('/search')} aria-current={isActive('/search') ? 'page' : undefined}>Search</Link>
            {!loading && (user ? (
              <>
                <Link to="/dashboard" data-tour="dashboard" className={linkClass('/dashboard')} aria-current={isActive('/dashboard') ? 'page' : undefined}>Projects</Link>
                <Link to="/portfolio" className={linkClass('/portfolio')} aria-current={isActive('/portfolio') ? 'page' : undefined}>Portfolio</Link>
                <Link to="/tasks" data-tour="tasks" className={linkClass('/tasks')} aria-current={isActive('/tasks') ? 'page' : undefined}>Tasks</Link>
                <NotificationBell />
                <ThemeToggle />
                <div ref={accountRef} className="relative" onKeyDown={e => { if (e.key === 'Escape') setAccountOpen(false); }}>
                  <button onClick={() => setAccountOpen(!accountOpen)} aria-expanded={accountOpen} className="flex items-center gap-1.5 px-2 xl:px-3 py-2 min-h-[44px] text-sm font-medium text-gray-400 hover:text-white hover:bg-white/4 rounded-lg transition-colors">
                    <span className="sr-only">Account</span>
                    <CircleUser size={18} className="xl:hidden" aria-hidden="true" />
                    <span className="hidden xl:block max-w-[140px] truncate">{user.email?.split('@')[0]}</span>
                    <ChevronDown size={14} className={`transition-transform ${accountOpen ? 'rotate-180' : ''}`} />
                  </button>
                  {accountOpen && (
                    <div className="absolute right-0 top-full mt-1 w-56 bg-[#161b22] border border-[#30363d] rounded-lg shadow-xl py-1 z-50">
                      <div className="px-4 py-2.5 border-b border-[#30363d]"><p className="text-xs text-gray-400 truncate">{user.email}</p></div>
                      {ACCOUNT_LINKS.map(l => (
                        <Link key={l.to} to={l.to} onClick={() => setAccountOpen(false)} aria-current={location.pathname === l.to ? 'page' : undefined} className="block px-4 py-2.5 text-sm text-gray-300 hover:text-white hover:bg-white/6 transition-colors">{l.label}</Link>
                      ))}
                      <button onClick={() => { signOut(); setAccountOpen(false); }} className="w-full text-left px-4 py-2.5 text-sm text-gray-300 hover:text-white hover:bg-white/6 border-t border-[#30363d] transition-colors">Sign Out</button>
                    </div>
                  )}
                </div>
              </>
            ) : (
              <>
                <Link to="/login" className={linkClass('/login')} aria-current={isActive('/login') ? 'page' : undefined}>Sign In</Link>
                <ThemeToggle />
              </>
            ))}
            {loading && <ThemeToggle />}
            <button onClick={reportBug} aria-label="Report a bug or request a feature" title="Report a bug or request a feature" className="flex items-center justify-center w-11 h-11 shrink-0 rounded-lg text-gray-400 hover:text-white hover:bg-white/4 transition-colors">
              <Bug size={18} />
            </button>
          </div>
          <div className="lg:hidden flex items-center gap-1">
            {!loading && user && <NotificationBell />}
            <ThemeToggle />
            <button onClick={() => setMobileOpen(!mobileOpen)} className="flex items-center justify-center w-11 h-11 -mr-2 rounded-lg text-gray-400 hover:text-white transition-colors" aria-label={mobileOpen ? 'Close menu' : 'Open menu'} aria-expanded={mobileOpen}>
              {mobileOpen ? <X size={22} /> : <Menu size={22} />}
            </button>
          </div>
        </div>
        {mobileOpen && (
          <div className="lg:hidden border-t border-[#1b2130] bg-[#0d1117] px-6 pb-4 pt-2 space-y-1 max-h-[calc(100dvh-4rem)] overflow-y-auto">
            {mobileLink('/mission', 'Find Funders')}
            {!loading && user && mobileLink('/saved', 'Saved Funders')}
            {mobileLink('/browse', 'Browse Grants')}
            {mobileLink('/search', 'Search')}
            {!loading && (user ? (
              <>
                {mobileLink('/dashboard', 'Projects')}
                {mobileLink('/portfolio', 'Portfolio')}
                {mobileLink('/tasks', 'Tasks')}
                <div className="pt-2 border-t border-[#1b2130] space-y-1">
                  {ACCOUNT_LINKS.map(l => mobileLink(l.to, l.label))}
                  <div className="flex items-center justify-between gap-3 px-3 py-1">
                    <span className="text-xs text-gray-400 truncate">{user.email}</span>
                    <button onClick={() => { signOut(); setMobileOpen(false); }} className="shrink-0 min-h-[44px] text-sm font-medium text-gray-300 hover:text-white transition-colors">Sign Out</button>
                  </div>
                </div>
              </>
            ) : mobileLink('/login', 'Sign In'))}
            <button onClick={() => { setMobileOpen(false); reportBug(); }} className="block w-full text-left px-3 py-2.5 text-sm font-medium rounded-lg text-gray-400 hover:text-white hover:bg-white/4 border-t border-[#1b2130] transition-colors">Report a bug</button>
          </div>
        )}
      </nav>
    </>
  );
}
