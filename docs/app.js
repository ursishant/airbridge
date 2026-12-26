(() => {
  'use strict';

  const THEME_KEY = 'airbridge_landing_theme';
  const html = document.documentElement;
  const liveStatus = document.getElementById('live-status');

  function announce(msg) {
    if (!liveStatus) return;
    liveStatus.textContent = '';
    window.setTimeout(() => {
      liveStatus.textContent = msg;
    }, 10);
  }

  // Theme toggle
  const themeToggle = document.getElementById('theme-toggle');
  const metaTheme = document.querySelector('meta[name="theme-color"]');

  function applyTheme(theme) {
    const next = theme === 'light' ? 'light' : 'dark';
    html.setAttribute('data-theme', next);
    if (metaTheme) {
      metaTheme.setAttribute('content', next === 'light' ? '#FAFAFA' : '#09090B');
    }
    if (themeToggle) {
      const label = next === 'light' ? 'Switch to dark mode' : 'Switch to light mode';
      themeToggle.setAttribute('aria-label', label);
      themeToggle.setAttribute('title', label);
    }
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      // Ignore storage errors in restricted browsing modes
    }
  }

  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'light' || saved === 'dark') {
      applyTheme(saved);
    }
  } catch {
    // Ignore storage errors
  }

  if (themeToggle) {
    themeToggle.addEventListener('click', () => {
      const current = html.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
      const next = current === 'light' ? 'dark' : 'light';
      applyTheme(next);
      announce(next === 'light' ? 'Light mode enabled' : 'Dark mode enabled');
    });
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
