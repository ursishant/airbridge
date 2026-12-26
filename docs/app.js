(() => {
  'use strict';

  const THEME_KEY = 'airbridge_landing_theme';
  const ACCENT_KEY = 'airbridge_landing_accent';
  const html = document.documentElement;
  const liveStatus = document.getElementById('live-status');
  const toastEl = document.getElementById('island-toast');
  const toastText = document.getElementById('island-toast-text');
  const prefersReducedMotion =
    window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let toastTimer = null;

  // Exact accent presets mirrored from frontend/src/utils/uiPreferences.ts
  const ACCENTS = {
    blue: { label: 'Sky Blue', hex: '#1D4ED8', hover: '#1E40AF', dark: '#60A5FA', darkHover: '#93C5FD', soft: 'rgba(59, 130, 246, 0.12)', lightSoft: '#EFF6FF', border: 'rgba(96, 165, 250, 0.34)', lightBorder: 'rgba(29, 78, 216, 0.28)' },
    indigo: { label: 'Indigo', hex: '#4338CA', hover: '#3730A3', dark: '#818CF8', darkHover: '#A5B4FC', soft: 'rgba(99, 102, 241, 0.12)', lightSoft: '#EEF2FF', border: 'rgba(129, 140, 248, 0.34)', lightBorder: 'rgba(67, 56, 202, 0.28)' },
    teal: { label: 'Teal', hex: '#0F766E', hover: '#115E59', dark: '#2DD4BF', darkHover: '#5EEAD4', soft: 'rgba(20, 184, 166, 0.12)', lightSoft: '#F0FDFA', border: 'rgba(45, 212, 191, 0.34)', lightBorder: 'rgba(15, 118, 110, 0.28)' },
    emerald: { label: 'Emerald', hex: '#047857', hover: '#065F46', dark: '#34D399', darkHover: '#6EE7B7', soft: 'rgba(16, 185, 129, 0.12)', lightSoft: '#ECFDF5', border: 'rgba(52, 211, 153, 0.34)', lightBorder: 'rgba(4, 120, 87, 0.28)' },
    violet: { label: 'Violet', hex: '#6D28D9', hover: '#5B21B6', dark: '#A78BFA', darkHover: '#C4B5FD', soft: 'rgba(139, 92, 246, 0.12)', lightSoft: '#F5F3FF', border: 'rgba(167, 139, 250, 0.34)', lightBorder: 'rgba(109, 40, 217, 0.28)' },
    amber: { label: 'Amber', hex: '#92400E', hover: '#78350F', dark: '#FBBF24', darkHover: '#FCD34D', soft: 'rgba(245, 158, 11, 0.12)', lightSoft: '#FFFBEB', border: 'rgba(251, 191, 36, 0.34)', lightBorder: 'rgba(146, 64, 14, 0.28)' },
    rose: { label: 'Rose', hex: '#BE123C', hover: '#9F1239', dark: '#FB7185', darkHover: '#FDA4AF', soft: 'rgba(244, 63, 94, 0.12)', lightSoft: '#FFF1F2', border: 'rgba(251, 113, 133, 0.34)', lightBorder: 'rgba(190, 18, 60, 0.28)' },
    slate: { label: 'Graphite', hex: '#3F3F46', hover: '#27272A', dark: '#D4D4D8', darkHover: '#E4E4E7', soft: 'rgba(113, 113, 122, 0.12)', lightSoft: '#F4F4F5', border: 'rgba(212, 212, 216, 0.34)', lightBorder: 'rgba(63, 63, 70, 0.28)' },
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

  function showToast(msg) {
    if (!toastEl || !toastText) return;
    toastText.textContent = msg;
    toastEl.classList.add('is-visible');
    if (toastTimer) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      toastEl.classList.remove('is-visible');
    }, 1800);
  }

  function moveSlider(container, slider, target) {
    if (!container || !slider || !target) return;
    const cRect = container.getBoundingClientRect();
    const tRect = target.getBoundingClientRect();
    if (!tRect.width || !tRect.height) return;
    const x = tRect.left - cRect.left;
    const y = tRect.top - cRect.top;
    slider.style.width = `${tRect.width}px`;
    slider.style.height = `${tRect.height}px`;
    slider.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    slider.style.opacity = '1';
    container.classList.add('has-slider');
  }

  function applyAccent(key, animatePop) {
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
      if (match && animatePop && !prefersReducedMotion) {
        btn.classList.remove('is-pop');
        void btn.offsetWidth;
        btn.classList.add('is-pop');
      }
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
    applyAccent(currentAccent, false);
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

  // Floating Dynamic Island nav hover pill + scroll spy
  const navLinksWrap = document.getElementById('nav-links');
  const navPill = document.getElementById('nav-pill');
  const navLinks = navLinksWrap ? Array.from(navLinksWrap.querySelectorAll('a')) : [];
  let currentNavLink = null;

  function placeNavPill(link) {
    if (!navLinksWrap || !navPill) return;
    if (!link) {
      navPill.style.opacity = '0';
      return;
    }
    moveSlider(navLinksWrap, navPill, link);
  }

  navLinks.forEach((link) => {
    link.addEventListener('mouseenter', () => placeNavPill(link));
    link.addEventListener('focus', () => placeNavPill(link));
  });
  if (navLinksWrap) {
    navLinksWrap.addEventListener('mouseleave', () => placeNavPill(currentNavLink));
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
      lightSrc: 'screenshots/chat-light.png',
      alt: 'AirBridge Direct LAN Peer Chat between macOS, Windows, and Android',
      url: 'http://192.168.1.41:5050/#chat',
      caption: 'Room Broadcast and private 1:1 peer chat with attachments, Ring/Ping controls, and copyable snippets.',
      mobile: false,
    },
    mobile: {
      src: 'screenshots/mobile-dark.png',
      lightSrc: 'screenshots/mobile-light.png',
      alt: 'AirBridge mobile interface on Android and iOS',
      url: 'http://192.168.1.41:5050',
      caption: 'Phones join straight from the camera QR code with zero app installation required.',
      mobile: true,
    },
  };

  const shotTablist = document.getElementById('shot-tablist');
  const shotSlider = document.getElementById('shot-slider');
  const shotTabs = Array.from(document.querySelectorAll('.shot-tab'));
  const showcaseImage = document.getElementById('showcase-image');
  const frameViewport = document.getElementById('frame-viewport');
  const frameUrl = document.getElementById('frame-url');
  const showcaseCaption = document.getElementById('showcase-caption');

  function getShotSrc(shot) {
    const isDark = html.classList.contains('dark');
    return !isDark && shot.lightSrc ? shot.lightSrc : shot.src;
  }

  function activateShot(key, focusTab) {
    const shot = SHOTS[key];
    if (!shot || !showcaseImage || !frameViewport) return;
    activeShot = key;

    let activeTab = null;
    shotTabs.forEach((tab) => {
      const active = tab.dataset.shot === key;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', String(active));
      if (active) {
        activeTab = tab;
        if (focusTab) tab.focus();
      }
    });

    moveSlider(shotTablist, shotSlider, activeTab);

    frameViewport.classList.add('is-swapping');
    window.setTimeout(() => {
      showcaseImage.src = getShotSrc(shot);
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
      if (!prefersReducedMotion) {
        themeToggle.classList.remove('is-spinning');
        void themeToggle.offsetWidth;
        themeToggle.classList.add('is-spinning');
      }
      applyTheme(next);
      if (activeShot === 'desktop-dark' || activeShot === 'desktop-light') {
        activateShot(next === 'light' ? 'desktop-light' : 'desktop-dark', false);
      } else if (SHOTS[activeShot]?.lightSrc) {
        activateShot(activeShot, false);
      }
      const msg = next === 'light' ? 'Light mode enabled' : 'Dark mode enabled';
      announce(msg);
      showToast(msg);
    });
  }

  document.querySelectorAll('.accent-swatch').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.accent;
      if (!key || !ACCENTS[key]) return;
      applyAccent(key, true);
      const label = `${ACCENTS[key].label} accent`;
      announce(`${label} applied`);
      showToast(label);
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

  const termTablist = document.getElementById('term-tablist');
  const termSlider = document.getElementById('term-slider');
  const termTabs = Array.from(document.querySelectorAll('.term-tab'));
  const terminalCode = document.getElementById('terminal-code');
  const terminalNote = document.getElementById('terminal-note');
  const copyBtn = document.getElementById('copy-terminal');
  const copyLabel = document.getElementById('copy-terminal-label');
  let activeTerm = 'standalone';
  let copyTimer = null;

  function activateTerm(key, focusTab, animate) {
    const entry = COMMANDS[key];
    if (!entry || !terminalCode) return;
    activeTerm = key;

    let activeTab = null;
    termTabs.forEach((tab) => {
      const active = tab.dataset.term === key;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', String(active));
      if (active) {
        activeTab = tab;
        if (focusTab) tab.focus();
      }
    });

    moveSlider(termTablist, termSlider, activeTab);

    if (animate && !prefersReducedMotion) {
      terminalCode.classList.add('is-swapping');
      window.setTimeout(() => {
        terminalCode.textContent = entry.code;
        if (terminalNote) terminalNote.textContent = entry.note;
        terminalCode.classList.remove('is-swapping');
      }, 110);
    } else {
      terminalCode.textContent = entry.code;
      if (terminalNote) terminalNote.textContent = entry.note;
    }
  }

  activateTerm('standalone', false, false);

  function syncSliders() {
    const activeShotBtn = shotTabs.find((t) => t.classList.contains('is-active'));
    const activeTermBtn = termTabs.find((t) => t.classList.contains('is-active'));
    if (activeShotBtn) moveSlider(shotTablist, shotSlider, activeShotBtn);
    if (activeTermBtn) moveSlider(termTablist, termSlider, activeTermBtn);
    if (currentNavLink) placeNavPill(currentNavLink);
  }

  window.requestAnimationFrame(syncSliders);
  window.addEventListener('resize', syncSliders);
  window.addEventListener('load', syncSliders);

  termTabs.forEach((tab, index) => {
    tab.addEventListener('click', () => {
      if (tab.dataset.term) activateTerm(tab.dataset.term, false, true);
    });
    tab.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      event.preventDefault();
      const dir = event.key === 'ArrowRight' ? 1 : -1;
      const next = termTabs[(index + dir + termTabs.length) % termTabs.length];
      if (next.dataset.term) activateTerm(next.dataset.term, true, true);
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
      copyBtn.classList.toggle('is-copied', copied);
      announce(copied ? 'Commands copied to clipboard' : 'Copy unavailable');
      if (copied) showToast('Commands copied');
      if (copyTimer) window.clearTimeout(copyTimer);
      copyTimer = window.setTimeout(() => {
        copyLabel.textContent = 'Copy';
        copyBtn.classList.remove('is-copied');
      }, 1800);
    });
  }

  // Pointer spotlight tracking for metric, bento, and download cards
  if (!prefersReducedMotion) {
    document.querySelectorAll('.spotlight').forEach((card) => {
      card.addEventListener('pointermove', (event) => {
        if (event.pointerType === 'touch') return;
        const rect = card.getBoundingClientRect();
        card.style.setProperty('--mx', `${event.clientX - rect.left}px`);
        card.style.setProperty('--my', `${event.clientY - rect.top}px`);
      });
    });
  }

  // Interactive architecture diagram hover highlight
  document.querySelectorAll('.arch-node').forEach((node) => {
    const key = node.dataset.node;
    if (!key) return;
    const toggle = (on) => {
      node.classList.toggle('is-active', on);
      document.querySelectorAll(`[data-link="${key}"]`).forEach((el) => {
        el.classList.toggle('is-active', on);
      });
    };
    node.addEventListener('mouseenter', () => toggle(true));
    node.addEventListener('mouseleave', () => toggle(false));
  });

  // Scroll progress bar, floating header elevation, and gentle showcase frame tilt settle
  const progressBar = document.getElementById('scroll-progress');
  const headerEl = document.getElementById('top');
  const browserFrame = document.querySelector('.browser-frame');
  const sections = ['quickstart', 'features', 'architecture', 'downloads', 'faq']
    .map((id) => document.getElementById(id))
    .filter(Boolean);
  let scrollRaf = 0;

  function updateScrollEffects() {
    scrollRaf = 0;
    const scrollY = window.scrollY || 0;
    const maxScroll = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
    if (progressBar) {
      progressBar.style.transform = `scaleX(${Math.min(1, scrollY / maxScroll)})`;
    }
    if (headerEl) {
      headerEl.classList.toggle('is-scrolled', scrollY > 36);
    }
    if (browserFrame && !prefersReducedMotion) {
      const progress = Math.min(1, Math.max(0, scrollY / 380));
      const tilt = (1 - progress) * 3.5;
      const lift = (1 - progress) * 8;
      browserFrame.style.setProperty('--frame-tilt', `${tilt.toFixed(2)}deg`);
      browserFrame.style.setProperty('--frame-lift', `${lift.toFixed(2)}px`);
    }
    if (sections.length && navLinks.length) {
      const probe = scrollY + 220;
      let activeId = '';
      for (const sec of sections) {
        if (sec.offsetTop <= probe) activeId = sec.id;
      }
      const nextLink = navLinks.find((a) => a.getAttribute('href') === `#${activeId}`) || null;
      if (nextLink !== currentNavLink) {
        navLinks.forEach((a) => a.classList.toggle('is-current', a === nextLink));
        currentNavLink = nextLink;
        placeNavPill(nextLink);
      }
    }
  }

  function onScroll() {
    if (!scrollRaf) {
      scrollRaf = window.requestAnimationFrame(updateScrollEffects);
    }
  }

  window.addEventListener('scroll', onScroll, { passive: true });
  updateScrollEffects();

  // Animated count-up for metrics strip
  function animateCounter(el) {
    if (el.dataset.counted === 'true') return;
    el.dataset.counted = 'true';
    const target = Number(el.dataset.count);
    const decimals = Number(el.dataset.decimals || 0);
    const suffix = el.dataset.suffix || '';
    if (!Number.isFinite(target) || prefersReducedMotion || target === 0) {
      el.textContent = `${target.toFixed(decimals)}${suffix}`;
      return;
    }
    const duration = 820;
    const start = performance.now();
    function step(now) {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      const current = target * eased;
      el.textContent = `${current.toFixed(decimals)}${suffix}`;
      if (t < 1) {
        window.requestAnimationFrame(step);
      } else {
        el.textContent = `${target.toFixed(decimals)}${suffix}`;
      }
    }
    window.requestAnimationFrame(step);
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

  // Interactive Beam Playground (auto-plays gently + clickable sample chips)
  const beamTrack = document.querySelector('.beam-track');
  const beamFill = document.getElementById('beam-track-fill');
  const beamPacket = document.getElementById('beam-packet');
  const beamPacketName = document.getElementById('beam-packet-name');
  const beamStatus = document.getElementById('beam-status');
  const beamSender = document.getElementById('beam-sender');
  const beamReceiver = document.getElementById('beam-receiver');
  const beamReceiverSub = document.getElementById('beam-receiver-sub');
  const beamFireBtn = document.getElementById('beam-fire-btn');
  const beamChips = Array.from(document.querySelectorAll('.beam-chip'));
  const confettiBurst = document.getElementById('confetti-burst');
  let beamBusy = false;
  let beamIdx = 0;
  let beamAutoTimer = null;
  let beamRaf = 0;

  function fireConfetti() {
    if (!confettiBurst || prefersReducedMotion) return;
    const colors = [
      getComputedStyle(html).getPropertyValue('--accent').trim() || '#60A5FA',
      '#10B981',
      '#FBBF24',
      '#FB7185',
      '#A78BFA',
    ];
    confettiBurst.textContent = '';
    for (let i = 0; i < 14; i++) {
      const dot = document.createElement('span');
      dot.className = 'confetti-dot';
      const angle = (Math.PI * 2 * i) / 14 + (Math.random() - 0.5) * 0.35;
      const dist = 34 + Math.random() * 34;
      dot.style.background = colors[i % colors.length];
      dot.style.setProperty('--dx', `${Math.cos(angle) * dist}px`);
      dot.style.setProperty('--dy', `${Math.sin(angle) * dist - 10}px`);
      confettiBurst.appendChild(dot);
    }
    window.setTimeout(() => {
      confettiBurst.textContent = '';
    }, 760);
  }

  function runBeam(chip, userTriggered) {
    if (!beamTrack || !beamPacket || !beamFill || !chip || beamBusy) return;
    beamBusy = true;
    const file = chip.dataset.beamFile || 'file.bin';
    const size = chip.dataset.beamSize || '12 MB';
    const speed = chip.dataset.beamSpeed || '118 MB/s';

    beamChips.forEach((c) => c.classList.toggle('is-selected', c === chip));
    if (beamPacketName) beamPacketName.textContent = file;
    if (beamSender) beamSender.classList.add('is-pulsing');
    if (beamReceiver) beamReceiver.classList.remove('is-landed');
    if (beamReceiverSub) beamReceiverSub.textContent = 'Receiving...';
    if (beamStatus) beamStatus.textContent = `Sending ${file} (${size}) · ${speed}`;

    if (prefersReducedMotion) {
      beamFill.style.transform = 'translateY(-50%) scaleX(1)';
      if (beamReceiver) beamReceiver.classList.add('is-landed');
      if (beamReceiverSub) beamReceiverSub.textContent = `Saved ${file}`;
      if (beamStatus) beamStatus.textContent = `Delivered ${file} over local Wi-Fi`;
      if (beamSender) beamSender.classList.remove('is-pulsing');
      if (userTriggered) showToast(`Beamed ${file}`);
      beamBusy = false;
      return;
    }

    const trackWidth = beamTrack.clientWidth || 240;
    const packetWidth = Math.max(100, beamPacket.offsetWidth || 110);
    const travel = Math.max(40, trackWidth - packetWidth);
    const duration = 920;
    const start = performance.now();

    function step(now) {
      const raw = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - raw, 3);
      const x = eased * travel;
      const arcY = -Math.sin(eased * Math.PI) * 14;
      beamPacket.style.opacity = raw < 0.05 ? String(raw / 0.05) : raw > 0.94 ? String((1 - raw) / 0.06) : '1';
      beamPacket.style.transform = `translate3d(${x.toFixed(1)}px, ${arcY.toFixed(1)}px, 0) scale(${(0.92 + Math.sin(eased * Math.PI) * 0.1).toFixed(3)})`;
      beamFill.style.transform = `translateY(-50%) scaleX(${eased.toFixed(3)})`;
      if (raw < 1) {
        beamRaf = window.requestAnimationFrame(step);
      } else {
        beamPacket.style.opacity = '0';
        if (beamSender) beamSender.classList.remove('is-pulsing');
        if (beamReceiver) beamReceiver.classList.add('is-landed');
        if (beamReceiverSub) beamReceiverSub.textContent = `Saved ${file}`;
        if (beamStatus) beamStatus.textContent = `Delivered ${file} (${size}) · ${speed}`;
        fireConfetti();
        if (userTriggered) {
          showToast(`Beamed ${file}`);
          announce(`Beamed ${file} to iPhone`);
        }
        window.setTimeout(() => {
          if (beamReceiver) beamReceiver.classList.remove('is-landed');
          if (beamReceiverSub) beamReceiverSub.textContent = 'Joined via QR';
          beamFill.style.transform = 'translateY(-50%) scaleX(0)';
          beamBusy = false;
        }, 1600);
      }
    }
    if (beamRaf) window.cancelAnimationFrame(beamRaf);
    beamRaf = window.requestAnimationFrame(step);
  }

  function scheduleAutoBeam() {
    if (prefersReducedMotion || !beamChips.length) return;
    if (beamAutoTimer) window.clearInterval(beamAutoTimer);
    beamAutoTimer = window.setInterval(() => {
      if (document.hidden || window.scrollY > 700 || beamBusy) return;
      beamIdx = (beamIdx + 1) % beamChips.length;
      runBeam(beamChips[beamIdx], false);
    }, 4600);
  }

  beamChips.forEach((chip, idx) => {
    chip.addEventListener('click', () => {
      beamIdx = idx;
      runBeam(chip, true);
      scheduleAutoBeam();
    });
  });

  if (beamFireBtn && beamChips.length) {
    beamFireBtn.addEventListener('click', () => {
      const selected = beamChips.find((c) => c.classList.contains('is-selected')) || beamChips[0];
      runBeam(selected, true);
      scheduleAutoBeam();
    });
  }

  if (beamChips.length && !prefersReducedMotion) {
    window.setTimeout(() => runBeam(beamChips[0], false), 750);
    scheduleAutoBeam();
  }

  // Scroll-reveal observer + metric count-up trigger
  const reveals = Array.from(document.querySelectorAll('.reveal'));
  if ('IntersectionObserver' in window && !prefersReducedMotion) {
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add('is-visible');
            entry.target.querySelectorAll('[data-count]').forEach(animateCounter);
            observer.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.12, rootMargin: '0px 0px -30px 0px' }
    );
    reveals.forEach((el) => observer.observe(el));
  } else {
    reveals.forEach((el) => {
      el.classList.add('is-visible');
      el.querySelectorAll('[data-count]').forEach(animateCounter);
    });
  }
})();
