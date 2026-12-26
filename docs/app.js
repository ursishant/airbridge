(() => {
  'use strict';

  const THEME_KEY = 'airbridge_landing_theme';
  const ACCENT_KEY = 'airbridge_landing_accent';
  const html = document.documentElement;
  const liveStatus = document.getElementById('live-status');

  // Exact accent presets mirrored from frontend/src/utils/uiPreferences.ts
  const ACCENTS = {
    blue: { hex: '#1D4ED8', hover: '#1E40AF', dark: '#60A5FA', darkHover: '#93C5FD', soft: 'rgba(59, 130, 246, 0.12)', lightSoft: '#EFF6FF', border: 'rgba(96, 165, 250, 0.34)', lightBorder: 'rgba(29, 78, 216, 0.28)' },
    indigo: { hex: '#4338CA', hover: '#3730A3', dark: '#818CF8', darkHover: '#A5B4FC', soft: 'rgba(99, 102, 241, 0.12)', lightSoft: '#EEF2FF', border: 'rgba(129, 140, 248, 0.34)', lightBorder: 'rgba(67, 56, 202, 0.28)' },
    teal: { hex: '#0F766E', hover: '#115E59', dark: '#2DD4BF', darkHover: '#5EEAD4', soft: 'rgba(20, 184, 166, 0.12)', lightSoft: '#F0FDFA', border: 'rgba(45, 212, 191, 0.34)', lightBorder: 'rgba(15, 118, 110, 0.28)' },
    emerald: { hex: '#047857', hover: '#065F46', dark: '#34D399', darkHover: '#6EE7B7', soft: 'rgba(16, 185, 129, 0.12)', lightSoft: '#ECFDF5', border: 'rgba(52, 211, 153, 0.34)', lightBorder: 'rgba(4, 120, 87, 0.28)' },
    violet: { hex: '#6D28D9', hover: '#5B21B6', dark: '#A78BFA', darkHover: '#C4B5FD', soft: 'rgba(139, 92, 246, 0.12)', lightSoft: '#F5F3FF', border: 'rgba(167, 139, 250, 0.34)', lightBorder: 'rgba(109, 40, 217, 0.28)' },
    amber: { hex: '#92400E', hover: '#78350F', dark: '#FBBF24', darkHover: '#FCD34D', soft: 'rgba(245, 158, 11, 0.12)', lightSoft: '#FFFBEB', border: 'rgba(251, 191, 36, 0.34)', lightBorder: 'rgba(146, 64, 14, 0.28)' },
    rose: { hex: '#BE123C', hover: '#9F1239', dark: '#FB7185', darkHover: '#FDA4AF', soft: 'rgba(244, 63, 94, 0.12)', lightSoft: '#FFF1F2', border: 'rgba(251, 113, 133, 0.34)', lightBorder: 'rgba(190, 18, 60, 0.28)' },
    slate: { hex: '#3F3F46', hover: '#27272A', dark: '#D4D4D8', darkHover: '#E4E4E7', soft: 'rgba(113, 113, 122, 0.12)', lightSoft: '#F4F4F5', border: 'rgba(212, 212, 216, 0.34)', lightBorder: 'rgba(63, 63, 70, 0.28)' },
  };

  let currentAccent = 'blue';
  let activeShot = 'desktop-dark';

  function announce(msg) {
    if (!liveStatus) return;
    liveStatus.textContent = '';
    window.setTimeout(() => {
      liveStatus.textContent = msg;
    }, 10);
  }

  function applyAccent(key) {
    const preset = ACCENTS[key] || ACCENTS.blue;
    currentAccent = ACCENTS[key] ? key : 'blue';
    const isDark = html.classList.contains('dark');
    const style = html.style;
    style.setProperty('--accent', isDark ? preset.dark : preset.hex);
    style.setProperty('--accent-hover', isDark ? preset.darkHover : preset.hover);
    style.setProperty('--accent-on', isDark ? '#0B0B0E' : '#FFFFFF');
    style.setProperty('--accent-soft', isDark ? preset.soft : preset.lightSoft);
    style.setProperty('--accent-border', isDark ? preset.border : preset.lightBorder);
    style.setProperty('--term-accent', preset.darkHover);
    style.setProperty('--term-accent-soft', preset.soft);
    style.setProperty('--term-accent-border', preset.border);
    style.setProperty('--focus-ring', isDark ? preset.dark : preset.hex);
    document.querySelectorAll('.accent-swatch').forEach((btn) => {
      const match = btn.dataset.accent === currentAccent;
      btn.classList.toggle('is-active', match);
      btn.setAttribute('aria-pressed', String(match));
    });
    try {
      localStorage.setItem(ACCENT_KEY, currentAccent);
    } catch {
      // Ignore storage errors
    }
  }

  // Theme toggle (matches html.dark convention in frontend/src/index.css)
  const themeToggle = document.getElementById('theme-toggle');
  const metaTheme = document.querySelector('meta[name="theme-color"]');

  function applyTheme(theme) {
    const isDark = theme !== 'light';
    html.classList.toggle('dark', isDark);
    if (metaTheme) {
      metaTheme.setAttribute('content', isDark ? '#111113' : '#FFFFFF');
    }
    if (themeToggle) {
      const label = isDark ? 'Switch to light mode' : 'Switch to dark mode';
      themeToggle.setAttribute('aria-label', label);
      themeToggle.setAttribute('title', label);
    }
    applyAccent(currentAccent);
    try {
      localStorage.setItem(THEME_KEY, isDark ? 'dark' : 'light');
    } catch {
      // Ignore storage errors
    }
  }

  // Mobile navigation drawer
  const menuToggle = document.getElementById('mobile-menu-toggle');
  const mobileDrawer = document.getElementById('mobile-drawer');

  function setDrawerOpen(open) {
    if (!menuToggle || !mobileDrawer) return;
    mobileDrawer.hidden = !open;
    menuToggle.setAttribute('aria-expanded', String(open));
  }

  if (menuToggle && mobileDrawer) {
    menuToggle.addEventListener('click', () => {
      setDrawerOpen(mobileDrawer.hidden);
    });
    mobileDrawer.querySelectorAll('a').forEach((link) => {
      link.addEventListener('click', () => setDrawerOpen(false));
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !mobileDrawer.hidden) {
        setDrawerOpen(false);
        menuToggle.focus();
      }
    });
  }

  // Interactive screenshot showcase
  const SHOTS = {
    'desktop-dark': {
      src: 'screenshots/desktop-dark.png',
      alt: 'AirBridge Dark Mode UI showing Dynamic Island and local Wi-Fi file dropzone',
      url: 'http://192.168.1.41:5050',
      caption: 'Theme-adaptive Dynamic Island hub with drag-and-drop vault, live upload metrics, and instant LAN pairing.',
      mobile: false,
    },
    'desktop-light': {
      src: 'screenshots/desktop-light.png',
      alt: 'AirBridge Light Mode UI showing adaptive Dynamic Island and file vault',
      url: 'http://192.168.1.41:5050',
      caption: 'Crisp frosted Light Mode mirroring the exact same controls, contrast ratios, and animations.',
      mobile: false,
    },
    'dynamic-island': {
      src: 'screenshots/dynamic-island-expanded.png',
      alt: 'AirBridge Expanded Dynamic Island with room capacity limits and permissions',
      url: 'http://192.168.1.41:5050/#room',
      caption: 'Expand the Dynamic Island to cap participants, toggle uploads, clipboard, or chat permissions, and customize the UI.',
      mobile: false,
    },
    security: {
      src: 'screenshots/office-security-modal.png',
      alt: 'AirBridge Office Wi-Fi Security Shield and 4-digit Room PIN modal',
      url: 'http://192.168.1.41:5050/#security',
      caption: 'Protect shared office Wi-Fi with a 4-digit Room PIN, host approval whitelist, and live audit events.',
      mobile: false,
    },
    chat: {
      src: 'screenshots/chat-dark.png',
      alt: 'AirBridge Direct LAN Peer Chat between macOS, Windows, and Android',
      url: 'http://192.168.1.41:5050/#chat',
      caption: 'Room Broadcast and private 1:1 peer chat with attachments, Ring/Ping controls, and copyable snippets.',
      mobile: false,
    },
    mobile: {
      src: 'screenshots/mobile-dark.png',
      alt: 'AirBridge mobile dark mode interface on Android and iOS',
      url: 'http://192.168.1.41:5050',
      caption: 'Phones join straight from the camera QR code with zero app installation required.',
      mobile: true,
    },
  };

  const shotTabs = Array.from(document.querySelectorAll('.shot-tab'));
  const showcaseImage = document.getElementById('showcase-image');
  const frameViewport = document.getElementById('frame-viewport');
  const frameUrl = document.getElementById('frame-url');
  const showcaseCaption = document.getElementById('showcase-caption');

  function activateShot(key, focusTab) {
    const shot = SHOTS[key];
    if (!shot || !showcaseImage || !frameViewport) return;
    activeShot = key;

    shotTabs.forEach((tab) => {
      const active = tab.dataset.shot === key;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', String(active));
      if (active && focusTab) tab.focus();
    });

    frameViewport.classList.add('is-swapping');
    window.setTimeout(() => {
      showcaseImage.src = shot.src;
      showcaseImage.alt = shot.alt;
      frameViewport.classList.toggle('is-mobile', shot.mobile);
      if (frameUrl) frameUrl.textContent = shot.url;
      if (showcaseCaption) showcaseCaption.textContent = shot.caption;
      frameViewport.classList.remove('is-swapping');
    }, 120);
  }

  // Restore saved preferences
  try {
    const savedAccent = localStorage.getItem(ACCENT_KEY);
    if (savedAccent && ACCENTS[savedAccent]) {
      currentAccent = savedAccent;
    }
    const savedTheme = localStorage.getItem(THEME_KEY);
    applyTheme(savedTheme === 'light' ? 'light' : 'dark');
    if (savedTheme === 'light') {
      activateShot('desktop-light', false);
    }
  } catch {
    applyTheme('dark');
  }

  if (themeToggle) {
    themeToggle.addEventListener('click', () => {
      const next = html.classList.contains('dark') ? 'light' : 'dark';
      applyTheme(next);
      if (activeShot === 'desktop-dark' || activeShot === 'desktop-light') {
        activateShot(next === 'light' ? 'desktop-light' : 'desktop-dark', false);
      }
      announce(next === 'light' ? 'Light mode enabled' : 'Dark mode enabled');
    });
  }

  document.querySelectorAll('.accent-swatch').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.accent;
      if (!key || !ACCENTS[key]) return;
      applyAccent(key);
      announce(`${btn.getAttribute('aria-label') || key} accent applied`);
    });
  });

  shotTabs.forEach((tab, index) => {
    tab.addEventListener('click', () => {
      if (tab.dataset.shot) activateShot(tab.dataset.shot, false);
    });
    tab.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      event.preventDefault();
      const dir = event.key === 'ArrowRight' ? 1 : -1;
      const next = shotTabs[(index + dir + shotTabs.length) % shotTabs.length];
      if (next.dataset.shot) activateShot(next.dataset.shot, true);
    });
  });

  // Interactive terminal quickstart
  const COMMANDS = {
    standalone: {
      code: [
        '# macOS (Apple Silicon): extract and run without Node.js',
        'tar -xf AirBridge-v1.1.0-macos-arm64.tar.xz',
        './AirBridge-macos-arm64',
        '',
        '# Linux (x64)',
        'tar -xf AirBridge-v1.1.0-linux-x64.tar.xz',
        './AirBridge-linux-x64',
        '',
        '# Windows (PowerShell): unzip and launch AirBridge-windows-x64.exe',
      ].join('\n'),
      note: 'Opens on http://<your-lan-ip>:5050 with optional HTTPS on port 5443 and saves files to ~/Downloads/AirBridge.',
    },
    source: {
      code: [
        'git clone https://github.com/ursishant/airbridge.git',
        'cd airbridge',
        'npm start',
        '',
        '# Optional background autostart service (macOS)',
        './install-service.sh',
      ].join('\n'),
      note: 'Requires Node.js >= 20. Tested in CI on Node.js 20 and 22.',
    },
    docker: {
      code: [
        'docker run -d --name airbridge \\',
        '  --network host \\',
        '  -v "$HOME/Downloads/AirBridge:/app/uploads" \\',
        '  ghcr.io/ursishant/airbridge:latest',
      ].join('\n'),
      note: 'Host networking exposes LAN discovery and mDNS on the local subnet without manual port mapping.',
    },
    cli: {
      code: [
        '# Send a file or folder to the host room',
        'airbridge send ./video.mp4 --url http://192.168.1.41:5050',
        '',
        '# Push or read synced clipboard text',
        'airbridge clipboard "https://example.com"',
        'airbridge clipboard --get',
        '',
        '# List connected peer IDs for targeted transfers',
        'airbridge peers --url http://192.168.1.41:5050 --pin 1234',
      ].join('\n'),
      note: 'Supports resumable chunked uploads, streaming AES-256-GCM encryption, and watch auto-decrypt.',
    },
  };

  const termTabs = Array.from(document.querySelectorAll('.term-tab'));
  const terminalCode = document.getElementById('terminal-code');
  const terminalNote = document.getElementById('terminal-note');
  const copyBtn = document.getElementById('copy-terminal');
  const copyLabel = document.getElementById('copy-terminal-label');
  let activeTerm = 'standalone';
  let copyTimer = null;

  function activateTerm(key, focusTab) {
    const entry = COMMANDS[key];
    if (!entry || !terminalCode) return;
    activeTerm = key;
    terminalCode.textContent = entry.code;
    if (terminalNote) terminalNote.textContent = entry.note;
    termTabs.forEach((tab) => {
      const active = tab.dataset.term === key;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', String(active));
      if (active && focusTab) tab.focus();
    });
  }

  activateTerm('standalone', false);

  termTabs.forEach((tab, index) => {
    tab.addEventListener('click', () => {
      if (tab.dataset.term) activateTerm(tab.dataset.term, false);
    });
    tab.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      event.preventDefault();
      const dir = event.key === 'ArrowRight' ? 1 : -1;
      const next = termTabs[(index + dir + termTabs.length) % termTabs.length];
      if (next.dataset.term) activateTerm(next.dataset.term, true);
    });
  });

  if (copyBtn && copyLabel) {
    copyBtn.addEventListener('click', async () => {
      const text = COMMANDS[activeTerm]?.code || '';
      if (!text) return;
      let copied = false;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        try {
          await navigator.clipboard.writeText(text);
          copied = true;
        } catch {
          copied = false;
        }
      }
      if (!copied) {
        const helper = document.createElement('textarea');
        helper.value = text;
        helper.setAttribute('readonly', '');
        helper.style.position = 'fixed';
        helper.style.opacity = '0';
        document.body.appendChild(helper);
        helper.select();
        try {
          copied = document.execCommand('copy');
        } catch {
          copied = false;
        }
        document.body.removeChild(helper);
      }
      copyLabel.textContent = copied ? 'Copied' : 'Select text';
      announce(copied ? 'Commands copied to clipboard' : 'Copy unavailable');
      if (copyTimer) window.clearTimeout(copyTimer);
      copyTimer = window.setTimeout(() => {
        copyLabel.textContent = 'Copy';
      }, 1800);
    });
  }

  // OS detection for download highlight & hero CTA
  async function detectOsKey() {
    const ua = navigator.userAgent || '';
    const platform = navigator.platform || '';
    if (/Windows/i.test(ua) || /Win/i.test(platform)) return 'windows-x64';
    if (/Linux/i.test(ua) && !/Android/i.test(ua)) return 'linux-x64';
    if (/Mac/i.test(ua) || /Mac/i.test(platform)) {
      if (navigator.userAgentData && typeof navigator.userAgentData.getHighEntropyValues === 'function') {
        try {
          const info = await navigator.userAgentData.getHighEntropyValues(['architecture']);
          if (info.architecture === 'x86') return 'macos-x64';
          if (info.architecture === 'arm') return 'macos-arm64';
        } catch {
          // Fall back to Apple Silicon default
        }
      }
      return 'macos-arm64';
    }
    return null;
  }

  const OS_LABELS = {
    'macos-arm64': 'Download for macOS',
    'macos-x64': 'Download for macOS Intel',
    'windows-x64': 'Download for Windows',
    'linux-x64': 'Download for Linux',
  };

  detectOsKey().then((osKey) => {
    if (!osKey) return;
    const card = document.querySelector(`.download-card[data-os="${osKey}"]`);
    const badge = document.querySelector(`[data-badge="${osKey}"]`);
    if (card) card.classList.add('is-recommended');
    if (badge) badge.hidden = false;
    const heroLabel = document.getElementById('hero-download-label');
    if (heroLabel && OS_LABELS[osKey]) {
      heroLabel.textContent = OS_LABELS[osKey];
    }
  });

  // Scroll-reveal observer
  const reveals = Array.from(document.querySelectorAll('.reveal'));
  if (
    'IntersectionObserver' in window &&
    !(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  ) {
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add('is-visible');
            observer.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.12, rootMargin: '0px 0px -30px 0px' }
    );
    reveals.forEach((el) => observer.observe(el));
  } else {
    reveals.forEach((el) => el.classList.add('is-visible'));
  }
})();
