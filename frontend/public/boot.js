// Initialize theme and language/direction early to avoid flash of wrong background or layout direction
try {
  const savedTheme = localStorage.getItem('airbridge_theme');
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  if (savedTheme === 'light' || (!savedTheme && !prefersDark)) {
    document.documentElement.classList.remove('dark');
    document.documentElement.classList.add('light');
  } else {
    document.documentElement.classList.remove('light');
    document.documentElement.classList.add('dark');
  }
} catch {}

try {
  const rtlBases = { ar: true, he: true, fa: true, ur: true };
  const savedLang = localStorage.getItem('airbridge_language');
  const rawLang =
    savedLang ||
    (Array.isArray(navigator.languages) && navigator.languages[0]) ||
    navigator.language ||
    'en';
  const cleanLang = String(rawLang).trim().replace(/_/g, '-');
  if (cleanLang) {
    const base = cleanLang.split('-')[0].toLowerCase();
    document.documentElement.lang = cleanLang;
    document.documentElement.dir = rtlBases[base] ? 'rtl' : 'ltr';
  }
} catch {}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}
