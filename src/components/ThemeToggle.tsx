import { useState } from 'react';
import { Sun, Moon } from 'lucide-react';

type Theme = 'dark' | 'light';

function storedTheme(): Theme {
  try {
    return localStorage.getItem('fm_theme') === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

function applyTheme(theme: Theme) {
  document.documentElement.classList.toggle('light-mode', theme === 'light');
}

// On load rather than on mount: the toggle sits in the nav, which only appears
// once a page's code has arrived, and the page must not flash dark until then.
applyTheme(storedTheme());

export default function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(storedTheme);
  const next = theme === 'dark' ? 'light' : 'dark';

  const toggle = () => {
    applyTheme(next);
    setTheme(next);
    try {
      localStorage.setItem('fm_theme', next);
    } catch {
      /* the choice still applies to this visit */
    }
  };

  return (
    <button
      onClick={toggle}
      className="flex items-center justify-center w-11 h-11 shrink-0 rounded-lg text-gray-400 hover:text-white hover:bg-white/4 transition-colors"
      aria-label={`Switch to ${next} mode`}
      title={`Switch to ${next} mode`}
    >
      {theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}
    </button>
  );
}
