(function () {
  'use strict';

  // Clean up any legacy Cache-First Service Worker so iPhone Home Screen PWA always gets live updates
  if ('serviceWorker' in navigator && (location.protocol === 'http:' || location.protocol === 'https:')) {
    navigator.serviceWorker.getRegistrations().then((regs) => {
      regs.forEach((reg) => {
        if (reg && typeof reg.unregister === 'function') reg.unregister().catch(() => {});
      });
    }).catch(() => {});
  }
  if ('caches' in window) {
    caches.keys().then((keys) => keys.forEach((k) => caches.delete(k))).catch(() => {});
  }

  // Detect iOS standalone PWA or mobile viewport
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  if (isStandalone) {
    document.body.classList.add('mobile-native');
  }

  function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function fmtMB(mb) {
    if (mb == null) return '大小未知';
    if (mb >= 1000) return (mb / 1024).toFixed(2) + ' GB';
    if (mb >= 100) return Math.round(mb) + ' MB';
    return mb.toFixed(1) + ' MB';
  }

  function fmtDur(sec) {
    if (!sec) return '';
    const m = Math.floor(sec / 60);
    const s = String(sec % 60).padStart(2, '0');
    return `${m}:${s}`;
  }

  // ---------- Central Reactive State ----------
  function createInitialState() {
    const seed = clone(window.PHOTOTUCK_SEED);
    const savedTheme = (() => {
      try { return localStorage.getItem('phototuck_theme'); } catch (e) { return null; }
    })();
    const initDark = savedTheme ? savedTheme === 'dark' : !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    return {
      tab: 'cleanup', // 'cleanup' | 'review' | 'compress' | 'albums'
      dark: initDark,
      seMode: false,
      pureWindow: false,
      limitedAccess: false,
      lowDisk: false,
      isPro: false,
      gestureMode: 'triage', // 'triage' (left del / right keep / down album / up grid + filmstrip) | 'browse' (left-right nav / up del / down album)
      autoNextAfterAlbum: false,

      // Scan progress (minimal incremental % only, no manual pause/rescan/clear UI)
      scanPercent: 100,
      scanReused: 0,
      scanning: false,

      // Library data
      disk: seed.deviceDisk,
      albums: seed.albums,
      trips: seed.trips,
      items: seed.items,
      pending: new Set(['m-blur-camp']), // pre-seed 1 hesitant item so Scenario 5 works immediately!
      deletedIds: new Set(),

      // Tab 1 Cleanup search & subpage
      searchQuery: '',
      subpage: null, // { type: 'cleanupCat', kind } | { type: 'albumDetail', albumId } | { type: 'tripDetail', tripId } | { type: 'dayDetail', date }
      cleanupSelected: new Set(),
      albumDetailPicking: false,
      albumDetailSelected: new Set(),

      // Tab 2 Review / Organize Hub & Deck
      monthDone: {}, // { '2026-12': { done: true, snapshotIds: Set } }
      revisitApplied: false,
      deck: null, // { key, title, filterType, itemIds, cursor, keptIds: Set, steps: [], currentJoins: Set, sortBy }
      lastResume: null, // { key, title, itemId, position, total, monthKey }

      // Tab 3 Compress Studio
      compressGoal: 'share', // 'share' | 'space'
      compressKind: 'video', // 'video' | 'photo' | 'live'
      compressSelectedIds: new Set(['m-concert-orig']),
      compressQuality: 75,
      compressVideoPreset: '1080p', // '1080p' | '720p'
      compressSplit: 0.52,
      compressTarget: null,
      compressLastBatch: 0,
      compressRemaining: 0,
      compressTrialActive: false,
      compressCopies: [], // { sourceId, copyTitle, origMB, copyMB, hasAudio, isLiveStill }

      // Tab 4 Albums
      albumSegment: 'mine', // 'mine' | 'trips' | 'protected'

      // Overlays
      sheet: null,
      alert: null,
      toastTimer: null
    };
  }

  let S = createInitialState();
  let scanInterval = null;

  // ---------- Derived Library Helpers ----------
  function visibleItems() {
    return S.items.filter(it => {
      if (S.deletedIds.has(it.id)) return false;
      if (S.limitedAccess && !it.limitedVisible) return false;
      return true;
    });
  }

  function itemById(id) {
    return visibleItems().find(it => it.id === id) || null;
  }

  function isProtected(item) {
    return !!(item.favorite || (item.note && item.note.trim().length > 0));
  }

  function visiblePendingIds() {
    const vis = new Set(visibleItems().map(i => i.id));
    return [...S.pending].filter(id => vis.has(id));
  }

  function computeCleanupStats() {
    const items = visibleItems();
    const groups = {
      dup: [],
      similarPhoto: [],
      similarVideo: [],
      similarScreenshot: []
    };
    const byKey = (arr, keyFn) => {
      const map = new Map();
      arr.forEach(it => {
        const k = keyFn(it);
        if (!k) return;
        if (!map.has(k)) map.set(k, []);
        map.get(k).push(it);
      });
      return [...map.values()].filter(g => g.length > 1);
    };

    groups.dup = byKey(items, i => i.dupGroup);
    groups.similarPhoto = byKey(items, i => i.similarPhotoGroup);
    groups.similarVideo = byKey(items, i => i.similarVideoGroup);
    groups.similarScreenshot = byKey(items, i => i.similarScreenshotGroup);

    const blurry = items.filter(i => i.isBlurry);
    const screenshots = items.filter(i => i.kind === 'screenshot');
    const largeVideos = items.filter(i => i.kind === 'video');
    const largePhotos = items.filter(i => i.isLargePhoto);
    const lives = items.filter(i => i.kind === 'live');
    const sensitive = items.filter(i => i.sensitive);
    const emptyAlbums = S.limitedAccess ? [] : S.albums.filter(a => a.empty && !S.deletedIds.has(a.id));

    // Deduplicated local cleanable estimate: recommended non-keep in dup + similarPhoto + visible pending, excluding protected & cloud/unknown
    const suggestedIds = new Set(visiblePendingIds());
    [...groups.dup, ...groups.similarPhoto].forEach(g => {
      const keep = g.find(x => isProtected(x)) || g.find(x => x.recommendedKeep) || g[0];
      g.forEach(x => {
        if (x.id !== keep.id && !isProtected(x)) suggestedIds.add(x.id);
      });
    });

    let estimateMB = 0;
    let unknownCount = 0;
    let cloudCount = 0;
    items.forEach(it => {
      if (it.cloudOnly) cloudCount++;
      else if (it.bytesMB == null) unknownCount++;
    });
    suggestedIds.forEach(id => {
      const it = items.find(x => x.id === id);
      if (it && it.bytesMB != null && !it.cloudOnly) estimateMB += it.bytesMB;
    });

    return {
      items,
      groups,
      blurry,
      screenshots,
      largeVideos,
      largePhotos,
      lives,
      sensitive,
      emptyAlbums,
      estimateMB,
      cloudCount,
      unknownCount,
      suggestedIds
    };
  }

  function allRiskGroups() {
    const st = computeCleanupStats();
    return [...st.groups.dup, ...st.groups.similarPhoto, ...st.groups.similarVideo, ...st.groups.similarScreenshot];
  }

  function groupsAtRisk(directDeleteIds, includePending = true) {
    const combined = new Set(directDeleteIds);
    if (includePending) visiblePendingIds().forEach(id => combined.add(id));
    const risks = [];
    allRiskGroups().forEach(g => {
      const touches = g.some(x => directDeleteIds.has(x.id));
      const allGone = g.every(x => combined.has(x.id));
      if (touches && allGone) risks.push(g);
    });
    return risks;
  }

  function effectiveFreeMB() {
    return S.lowDisk ? 360 : S.disk.freeMB;
  }

  // ---------- UI Helpers ----------
  function toast(text) {
    const host = document.getElementById('toast-host');
    host.innerHTML = `<div class="toast-capsule">${escapeHtml(text)}</div>`;
    clearTimeout(S.toastTimer);
    S.toastTimer = setTimeout(() => {
      host.innerHTML = '';
    }, 2200);
  }

  function pulsePending() {
    const el = document.getElementById('global-pending-btn');
    if (!el) return;
    el.classList.remove('pulse');
    void el.offsetWidth;
    el.classList.add('pulse');
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function iconSvg(name, size = 18) {
    const s = `width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"`;
    const icons = {
      sparkles: `<svg ${s}><path d="M12 3l1.7 4.8L18.5 9.5l-4.8 1.7L12 16l-1.7-4.8L5.5 9.5l4.8-1.7L12 3z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15z"/></svg>`,
      stack: `<svg ${s}><rect x="4" y="6" width="16" height="14" rx="3"/><path d="M7 3h10"/></svg>`,
      compress: `<svg ${s}><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></svg>`,
      folder: `<svg ${s}><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/></svg>`,
      trash: `<svg ${s}><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>`,
      gear: `<svg ${s}><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.08a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`,
      search: `<svg ${s}><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.35-4.35"/></svg>`,
      back: `<svg ${s}><polyline points="15 18 9 12 15 6"/></svg>`,
      plus: `<svg ${s}><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>`,
      heart: `<svg ${s}><path d="M12 21s-7-4.5-9.5-9A5.5 5.5 0 0 1 12 6.5 5.5 5.5 0 0 1 21.5 12C19 16.5 12 21 12 21z"/></svg>`,
      heartFill: `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="#FF2D55" stroke="#FF2D55" stroke-width="2"><path d="M12 21s-7-4.5-9.5-9A5.5 5.5 0 0 1 12 6.5 5.5 5.5 0 0 1 21.5 12C19 16.5 12 21 12 21z"/></svg>`,
      chevron: `<svg ${s}><polyline points="9 18 15 12 9 6"/></svg>`,
      grid: `<svg ${s}><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>`,
      sun: `<svg ${s}><circle cx="12" cy="12" r="4.2"/><line x1="12" y1="2.5" x2="12" y2="5"/><line x1="12" y1="19" x2="12" y2="21.5"/><line x1="4.22" y1="4.22" x2="5.98" y2="5.98"/><line x1="18.02" y1="18.02" x2="19.78" y2="19.78"/><line x1="2.5" y1="12" x2="5" y2="12"/><line x1="19" y1="12" x2="21.5" y2="12"/><line x1="4.22" y1="19.78" x2="5.98" y2="18.02"/><line x1="18.02" y1="5.98" x2="19.78" y2="4.22"/></svg>`,
      moon: `<svg ${s}><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>`,
      user: `<svg ${s}><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/></svg>`
    };
    return icons[name] || '';
  }

  function renderThemeButton() {
    return `
      <button class="theme-pill-btn ${S.dark ? 'is-dark' : ''}" onclick="APP.toggleTheme()" aria-label="${S.dark ? '切换为浅色模式' : '切换为深色模式'}" title="${S.dark ? '切换为浅色模式' : '切换为深色模式'}">
        ${S.dark ? iconSvg('sun', 15) : iconSvg('moon', 14)}
        <span>${S.dark ? '浅色' : '深色'}</span>
      </button>
    `;
  }

  function renderPendingButton() {
    const count = visiblePendingIds().length;
    return `
      <button id="global-pending-btn" class="pending-pill ${count === 0 ? 'empty' : ''}" onclick="APP.openPendingSheet()" aria-label="待删除 ${count} 项">
        ${iconSvg('trash', 15)}
        <span>待删除</span>
        ${count > 0 ? `<span class="pending-badge">${count}</span>` : ''}
      </button>
    `;
  }

  function renderTopbarRight() {
    return `<div class="topbar-right">${renderThemeButton()}${renderPendingButton()}</div>`;
  }

  // ---------- Render Top Bar ----------
  function renderTopBar() {
    const el = document.getElementById('ios-topbar');
    let leftHtml = '';

    if (S.tab === 'cleanup') {
      leftHtml = `<span class="topbar-title" style="padding-left:4px;">清理</span>`;
    } else if (S.tab === 'review') {
      if (S.deck) {
        leftHtml = `
          <button class="icon-pill-btn" onclick="APP.exitDeck()">${iconSvg('back', 16)}<span>返回</span></button>
          <span class="topbar-title">${escapeHtml(S.deck.title)}</span>
        `;
      } else {
        leftHtml = `<span class="topbar-title" style="padding-left:4px;">选片整理</span>`;
      }
    } else if (S.tab === 'compress') {
      leftHtml = `<span class="topbar-title" style="padding-left:4px;">压缩</span>`;
    } else if (S.tab === 'me') {
      leftHtml = `<span class="topbar-title" style="padding-left:4px;">我的</span>`;
    }

    el.innerHTML = `<div class="topbar-left">${leftHtml}</div>${renderTopbarRight()}`;
  }

  // ---------- Render Bottom Tab Bar ----------
  function renderTabBar() {
    const tabs = [
      { id: 'cleanup', label: '清理', icon: 'sparkles' },
      { id: 'review', label: '选片', icon: 'stack' },
      { id: 'compress', label: '压缩', icon: 'compress' },
      { id: 'me', label: '我的', icon: 'user' }
    ];
    document.getElementById('tabbar-wrap').innerHTML = `
      <nav class="tabbar" aria-label="主导航">
        ${tabs.map(t => `
          <button class="tab-btn ${S.tab === t.id ? 'active' : ''}" onclick="APP.switchTab('${t.id}')">
            ${iconSvg(t.icon, 20)}
            <span>${t.label}</span>
          </button>
        `).join('')}
      </nav>
    `;
  }

  // ---------- TAB 1: CLEANUP + GLOBAL SEARCH ----------
  function renderCleanupTab() {
    const st = computeCleanupStats();
    const freeMB = effectiveFreeMB();
    const usedMB = Math.max(0, S.disk.totalMB - freeMB);
    const usedPct = Math.min(96, Math.round((usedMB / S.disk.totalMB) * 100));
    const cleanPct = Math.min(18, Math.max(2, Math.round((st.estimateMB / S.disk.totalMB) * 100) + (st.estimateMB > 0 ? 4 : 0)));
    const q = S.searchQuery.trim();

    let searchResultsHtml = '';
    if (q) {
      const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
      const hits = st.items.filter(it => {
        const hay = `${it.title} ${it.filename} ${it.date} ${it.place || ''} ${it.note || ''} ${it.ocrText || ''} ${it.kind}`.toLowerCase();
        return terms.every(t => hay.includes(t));
      });
      searchResultsHtml = `
        <div class="section-head">
          <span class="section-title">找到 ${hits.length} 项</span>
          <button style="font-size:12px;font-weight:600;color:var(--blue);" onclick="APP.setSearch('')">清除搜索</button>
        </div>
        ${hits.length === 0 ? `
          <div class="card" style="text-align:center;padding:26px 16px;">
            <div style="font-size:14px;font-weight:700;">没有匹配的照片或票据</div>
            <div style="font-size:12px;color:var(--text-2);margin-top:6px;">试试搜「车票」「12A」「京都」「2025」「登机牌」或「拉面」。</div>
          </div>
        ` : `
          <div class="list-card">
            ${hits.map(it => `
              <button class="list-row" onclick="APP.openPhotoDetail('${it.id}')">
                <img src="${it.src}" style="width:52px;height:52px;border-radius:11px;object-fit:cover;flex-shrink:0;background:var(--surface-2);"/>
                <div style="flex:1;min-width:0;">
                  <div style="font-size:14px;font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(it.title)}</div>
                  <div style="font-size:12px;color:var(--text-2);margin-top:2px;">${it.date} · ${escapeHtml(it.place || '未记录地点')}</div>
                  ${it.ocrDiffBadge ? `<div class="tag-pill" style="margin-top:4px;background:var(--amber-soft);color:var(--amber);">⚠️ ${escapeHtml(it.ocrDiffBadge)}</div>` : ''}
                </div>
                <span style="color:var(--text-3);">${iconSvg('chevron', 16)}</span>
              </button>
            `).join('')}
          </div>
        `}
      `;
    }

    return `
      <div class="scroll-page no-scrollbar">
        <!-- Independent Single-Row Global Search Bar -->
        <div class="search-box">
          <span style="color:var(--text-3);display:flex;">${iconSvg('search', 16)}</span>
          <input id="global-search-input" type="text" placeholder="搜车票文字、城市、日期或备注（如：车票、京都）" value="${escapeHtml(S.searchQuery)}" oninput="APP.setSearch(this.value)" />
          ${q ? `<button style="font-size:12px;color:var(--text-2);padding:4px 6px;" onclick="APP.setSearch('')">✕</button>` : ''}
        </div>
        ${!q ? `
          <div class="no-scrollbar" style="display:flex;gap:6px;overflow-x:auto;margin-top:8px;">
            ${['车票', '12A', '京都', '合影', '登机牌'].map(k => `
              <button onclick="APP.setSearch('${k}')" style="flex-shrink:0;padding:5px 10px;border-radius:999px;background:var(--surface);border:1px solid var(--border);font-size:12px;font-weight:600;color:var(--text-2);">试搜：${k}</button>
            `).join('')}
          </div>
        ` : ''}

        ${q ? searchResultsHtml : `
          ${S.limitedAccess ? `
            <div class="card" style="margin-top:10px;border-color:var(--amber);background:var(--amber-soft);display:flex;align-items:center;justify-content:space-between;gap:10px;padding:11px 13px;">
              <div style="font-size:12px;line-height:1.45;">
                <strong style="color:var(--amber);">仅授权访问 ${st.items.length} 张照片</strong><br/>
                <span style="color:var(--text-2);">未授权照片无法扫描（当前未发现重复项与空相簿）。</span>
              </div>
              <button class="btn btn-soft-blue" style="min-height:34px;font-size:12px;padding:0 10px;flex-shrink:0;" onclick="APP.toggleLimited()">开放全部</button>
            </div>
          ` : ''}

          <!-- Space Truth Hero Card -->
          <div class="space-hero">
            <div class="space-grid">
              <div>
                <div style="font-size:12px;opacity:0.86;font-weight:600;">手机可用空间</div>
                <div class="space-num">${fmtMB(freeMB)}</div>
              </div>
              <div style="text-align:right;">
                <div style="font-size:12px;opacity:0.86;font-weight:600;">本机去重预计可清</div>
                <div class="space-num" style="font-size:23px;color:#63F5C9;">${st.estimateMB > 0 ? fmtMB(st.estimateMB) : '暂无建议'}</div>
              </div>
            </div>

            <div class="space-bar">
              <div class="space-bar-used" style="width:${usedPct}%;"></div>
              ${st.estimateMB > 0 ? `<div class="space-bar-clean" style="width:${cleanPct}%;"></div>` : ''}
            </div>

            <div style="display:flex;align-items:center;justify-content:space-between;font-size:11.5px;opacity:0.9;">
              <span>已用 ${fmtMB(usedMB)} / ${fmtMB(S.disk.totalMB)}${st.cloudCount > 0 ? ` · ${st.cloudCount} 项在 iCloud 未计入` : ''}</span>
              <button onclick="APP.openSpaceExplain()" style="color:#fff;text-decoration:underline;font-weight:600;">口径说明</button>
            </div>

            <div class="space-footer">
              <div style="display:flex;align-items:center;gap:6px;min-width:0;">
                ${S.scanning
                  ? `<span style="font-weight:700;">正在增量检查 ${S.scanPercent}%</span><span style="opacity:0.82;">${S.scanReused > 0 ? `（已复用 ${S.scanReused} 项）` : ''}</span>`
                  : `<span>已检查 ${st.items.length} 项（本机自动增量）</span>`}
              </div>
              <button class="hero-pill-btn" onclick="APP.openGoalSheet()">按目标腾空间 ›</button>
            </div>
          </div>

          <!-- Core 2x2 Visual Cleanup Cards -->
          <div class="section-head">
            <span class="section-title">核心视觉对比</span>
            <span class="section-note">先清副本，再挑连拍</span>
          </div>
          <div class="cleanup-grid-2">
            ${cleanupTile('dup', '重复项', `${st.groups.dup.length} 组完全一致`, st.groups.dup.flat(), '最安全优先', 'var(--green-soft)', 'var(--green)')}
            ${cleanupTile('similarPhoto', '相似照片', `${st.groups.similarPhoto.length} 组连拍优选`, st.groups.similarPhoto.flat(), '支持改留', 'var(--blue-soft)', 'var(--blue)')}
            ${cleanupTile('similarVideo', '相似视频', `${st.groups.similarVideo.length} 组画面相近`, st.groups.similarVideo.flat(), '⚠️ 核对音轨', 'var(--amber-soft)', 'var(--amber)')}
            ${cleanupTile('blurry', '模糊与低质', `${st.blurry.length} 项清晰度偏低`, st.blurry, '仅供参考', 'var(--purple-soft)', 'var(--purple)')}
          </div>

          <!-- Screenshots & Heavy Media List -->
          <div class="section-head">
            <span class="section-title">截图、大文件与其他</span>
            <span class="section-note">跨分类已自动去重</span>
          </div>
          <div class="list-card">
            ${cleanupListRow('similarScreenshot', '🎫', 'var(--amber-soft)', '相似截图（OCR 差异对比）', `${st.groups.similarScreenshot.length} 组 · 0 默认预选，标红数字差异`, st.groups.similarScreenshot.length > 0 ? '高防误删' : '')}
            ${cleanupListRow('screenshots', '📱', 'var(--purple-soft)', '屏幕截图', `${st.screenshots.length} 项 · 票据与临时截屏`)}
            ${cleanupListRow('largeVideos', '🎬', 'var(--blue-soft)', '大视频', `${st.largeVideos.length} 段 · ${fmtMB(st.largeVideos.reduce((a, b) => a + (b.bytesMB || 0), 0))}（可删或压缩）`)}
            ${cleanupListRow('largePhotos', '🌄', 'var(--amber-soft)', '大照片', `${st.largePhotos.length} 张 · 原片占空间`)}
            ${cleanupListRow('lives', '◎', 'var(--indigo-soft)', '实况照片', `${st.lives.length} 张 · 转静态可省空间但失声`)}
            ${cleanupListRow('sensitive', '🛡️', 'var(--indigo-soft)', '隐私敏感线索', `${st.sensitive.length} 项 · 本机文字提示，不含加密`)}
            ${!S.limitedAccess ? cleanupListRow('emptyAlbums', '📂', 'var(--surface-2)', '空相簿', `${st.emptyAlbums.length} 本 · 仅移除空壳，不占照片空间`) : ''}
          </div>
        `}
      </div>
    `;
  }

  function cleanupTile(kind, title, sub, items, badge, badgeBg, badgeColor) {
    const thumbs = items.slice(0, 2);
    return `
      <button class="cat-tile" onclick="APP.openCleanupCategory('${kind}')">
        <div class="cat-thumbs">
          ${thumbs.length > 0
            ? thumbs.map((t, idx) => `<img src="${t.src}" class="${idx === 1 ? 'stack-thumb' : ''}" />`).join('')
            : `<div style="width:58px;height:58px;border-radius:12px;background:var(--surface-2);display:flex;align-items:center;justify-content:center;color:var(--text-3);font-size:12px;">0 项</div>`}
        </div>
        <div>
          <div style="font-size:14px;font-weight:700;">${title}</div>
          <div style="font-size:12px;color:var(--text-2);margin-top:2px;">${sub}</div>
        </div>
        <span class="cat-badge" style="background:${badgeBg};color:${badgeColor};align-self:flex-start;">${badge}</span>
      </button>
    `;
  }

  function cleanupListRow(kind, emoji, bg, title, sub, badge) {
    return `
      <button class="list-row" onclick="APP.openCleanupCategory('${kind}')">
        <div class="row-icon" style="background:${bg};">${emoji}</div>
        <div style="flex:1;min-width:0;">
          <div style="display:flex;align-items:center;gap:6px;">
            <span style="font-size:14px;font-weight:650;">${title}</span>
            ${badge ? `<span class="tag-pill" style="background:var(--amber-soft);color:var(--amber);">${badge}</span>` : ''}
          </div>
          <div style="font-size:12px;color:var(--text-2);margin-top:2px;">${sub}</div>
        </div>
        <span style="color:var(--text-3);">${iconSvg('chevron', 16)}</span>
      </button>
    `;
  }

  // ---------- TAB 2: REVIEW HUB + IMMERSIVE DECK ----------
  function monthGroups() {
    const items = visibleItems();
    const map = new Map();
    items.forEach(it => {
      if (!map.has(it.month)) map.set(it.month, []);
      map.get(it.month).push(it);
    });
    return [...map.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  }

  function newCountForMonth(monthKey, items) {
    const done = S.monthDone[monthKey];
    if (!done) return 0;
    return items.filter(it => !done.snapshotIds.includes(it.id)).length;
  }

  function renderReviewTab() {
    if (S.deck) return renderDeckSession();

    const items = visibleItems();
    const months = monthGroups();
    const onThisDay = items.filter(it => it.date.endsWith('-12-24'));
    const screenshots = items.filter(it => it.kind === 'screenshot');
    const bySize = [...items].sort((a, b) => (b.bytesMB || 0) - (a.bytesMB || 0));
    const libAlbums = S.albums.filter(a => !S.deletedIds.has(a.id)).slice(0, 6);
    const libTile = (onclick, img, title, sub) => `
      <button onclick="${onclick}" style="flex-shrink:0;width:104px;text-align:left;">
        <div style="width:104px;height:78px;border-radius:14px;overflow:hidden;background:var(--surface-2);display:flex;align-items:center;justify-content:center;color:var(--text-3);">
          ${img ? `<img src="${img}" style="width:100%;height:100%;object-fit:cover;" />` : iconSvg('folder', 22)}
        </div>
        <div style="font-size:12.5px;font-weight:700;margin-top:5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(title)}</div>
        <div style="font-size:11px;color:var(--text-2);">${sub}</div>
      </button>
    `;
    const doneCount = months.filter(([m]) => S.monthDone[m]).length;

    return `
      <div class="scroll-page no-scrollbar">
        ${S.lastResume ? `
          <div class="card" style="padding:13px 14px;margin-bottom:12px;display:flex;align-items:center;gap:12px;border-color:var(--blue);">
            <img src="${(itemById(S.lastResume.itemId) || items[0] || {}).src || ''}" style="width:52px;height:52px;border-radius:12px;object-fit:cover;flex-shrink:0;" />
            <div style="flex:1;min-width:0;">
              <div style="font-size:11px;font-weight:700;color:var(--blue);">继续上次整理</div>
              <div style="font-size:14px;font-weight:700;margin-top:2px;">${escapeHtml(S.lastResume.title)} · 第 ${S.lastResume.position}/${S.lastResume.total} 项</div>
              <div style="font-size:12px;color:var(--text-2);margin-top:2px;">从上次停下的位置接续，无需重刷</div>
            </div>
            <button class="btn btn-primary" style="min-height:36px;padding:0 12px;font-size:13px;" onclick="APP.resumeLastDeck()">继续</button>
          </div>
        ` : ''}

        <button class="search-box" style="width:100%;text-align:left;margin-bottom:12px;" onclick="APP.openSearch()">
          <span style="color:var(--text-3);display:flex;">${iconSvg('search', 16)}</span>
          <span style="color:var(--text-3);font-size:14px;">搜车票文字、城市、日期、相簿…</span>
        </button>

        <div class="section-head" style="margin-top:0;">
          <span class="section-title">相簿 · 行程 · 地点</span>
          <button style="font-size:12px;font-weight:700;color:var(--blue);" onclick="APP.openLibrary()">全部 ›</button>
        </div>
        <div class="no-scrollbar" style="display:flex;gap:10px;overflow-x:auto;padding-bottom:4px;">
          ${libAlbums.map(a => {
            const mem = items.filter(it => it.albums.includes(a.id));
            return libTile(`APP.openAlbumDetail('${a.id}')`, mem[0]?.src || '', a.title, `${mem.length} 项`);
          }).join('')}
          ${S.trips.slice(0, 3).map(t => {
            const mem = items.filter(it => it.tripId === t.id);
            return libTile(`APP.openTripDetail('${t.id}')`, mem[0]?.src || '', t.title, `行程 · ${mem.length} 项`);
          }).join('')}
        </div>

        <!-- Quick Smart Entry Tiles -->
        <div class="section-head" style="margin-top:4px;">
          <span class="section-title">按场景快筛</span>
          <span class="section-note">随时退出，不强迫清零</span>
        </div>
        <div class="cleanup-grid-2">
          <button class="cat-tile" onclick="APP.startDeck('onthisday', '往年今日 · 12月24日')">
            <div style="display:flex;align-items:center;justify-content:space-between;">
              <span class="tag-pill" style="background:var(--amber-soft);color:var(--amber);">🗓 往年今日</span>
              <span style="font-size:12px;color:var(--text-2);">${onThisDay.length} 张</span>
            </div>
            <div style="font-size:14px;font-weight:700;margin-top:2px;">去年此时拍了什么</div>
            <div style="font-size:12px;color:var(--text-2);">轻松翻看回忆并归档</div>
          </button>

          <button class="cat-tile" onclick="APP.startDeck('random', '随机抽 10 张')">
            <div style="display:flex;align-items:center;justify-content:space-between;">
              <span class="tag-pill" style="background:var(--purple-soft);color:var(--purple);">🎲 随机盲盒</span>
              <span style="font-size:12px;color:var(--text-2);">每次 10 张</span>
            </div>
            <div style="font-size:14px;font-weight:700;margin-top:2px;">碎片 2 分钟刷一批</div>
            <div style="font-size:12px;color:var(--text-2);">无心理负担，随手减负</div>
          </button>

          <button class="cat-tile" onclick="APP.startDeck('trip-kyoto-2025', '2025 京都秋游（含合影）')">
            <div style="display:flex;align-items:center;justify-content:space-between;">
              <span class="tag-pill" style="background:var(--blue-soft);color:var(--blue);">✈️ 按行程</span>
              <span style="font-size:12px;color:var(--text-2);">3 段行程</span>
            </div>
            <div style="font-size:14px;font-weight:700;margin-top:2px;">去年京都秋游</div>
            <div style="font-size:12px;color:var(--text-2);">时间+地点分组，含车票合影</div>
          </button>

          <button class="cat-tile" onclick="APP.startDeck('size', '按文件大小整理')">
            <div style="display:flex;align-items:center;justify-content:space-between;">
              <span class="tag-pill" style="background:var(--green-soft);color:var(--green);">📦 按大小</span>
              <span style="font-size:12px;color:var(--text-2);">最大 ${fmtMB(bySize[0]?.bytesMB)}</span>
            </div>
            <div style="font-size:14px;font-weight:700;margin-top:2px;">从大到小先处理</div>
            <div style="font-size:12px;color:var(--text-2);">也有「仅看截图(${screenshots.length})」</div>
          </button>
        </div>

        <!-- Monthly Organizing Rings -->
        <div class="section-head">
          <span class="section-title">按月份整理</span>
          <span class="section-note">${doneCount > 0 ? `已告一段落 ${doneCount} / ${months.length} 个月` : '整理完一个月可标「告一段落」'}</span>
        </div>
        <div class="month-ring-grid">
          ${months.map(([m, list]) => {
            const done = S.monthDone[m];
            const newCnt = newCountForMonth(m, list);
            const label = m.replace('-', '年') + '月';
            const cover = list[0]?.src || '';
            return `
              <button class="month-card ${done && newCnt === 0 ? 'is-done' : ''}" onclick="APP.startDeck('month:${m}', '${label}')">
                <div class="month-cover">
                  <img src="${cover}" />
                  ${newCnt > 0
                    ? `<span class="new-dot-pill">+${newCnt} 新增</span>`
                    : done ? `<span class="done-pill">✓ 已告一段落</span>` : ''}
                </div>
                <div class="month-body">
                  <div style="font-size:13px;font-weight:700;">${label}</div>
                  <div style="font-size:11px;color:var(--text-2);margin-top:2px;">
                    ${newCnt > 0 ? `总数 ${list.length} · 仅看新图` : done ? `<span style="color:var(--green);font-weight:700;">✓ 已告一段落</span> · ${list.length} 项` : `${list.length} 项待看`}
                  </div>
                </div>
              </button>
            `;
          }).join('')}
        </div>
      </div>
    `;
  }

  function deckItems() {
    if (!S.deck) return [];
    const visMap = new Map(visibleItems().map(i => [i.id, i]));
    return S.deck.itemIds
      .map(id => visMap.get(id))
      .filter(it => {
        if (!it) return false;
        if (S.pending.has(it.id)) return false;
        if (S.deck.filterType === 'screenshot' && it.kind !== 'screenshot') return false;
        return true;
      });
  }

  function renderDeckSession() {
    const list = deckItems();
    if (S.deck.cursor >= list.length) S.deck.cursor = Math.max(0, list.length - 1);
    const cur = list[S.deck.cursor];
    const next = list[S.deck.cursor + 1];
    const lastStep = S.deck.steps[S.deck.steps.length - 1];
    const lastItem = lastStep ? visibleItems().find(x => x.id === lastStep.photoId) : null;
    const isMonth = S.deck.key.startsWith('month:');
    const monthKey = isMonth ? S.deck.key.slice(6) : null;

    const monthLabel = monthKey ? monthKey.replace('-', '年') + '月' : '';
    const monthDoneState = monthKey ? S.monthDone[monthKey] : null;
    const nQueue = S.deck.steps.filter(st => st.type === 'queue').length;
    const nJoin = S.deck.steps.filter(st => st.type === 'join').length;
    const endStatsText = `保留 ${S.deck.keptIds.length} · 待删除 ${nQueue} · 入簿 ${nJoin}。` + (isMonth && !monthDoneState ? '标记后这个月只会在有新增照片时提醒你，没表态的照片保持原样。' : '待删除项目仍在右上角红色清单里，随时可复核或撤回。');

    if (!cur || S.deck.atEnd) {
      return `
        <div class="deck-shell" style="justify-content:center;align-items:center;text-align:center;">
          <div style="width:58px;height:58px;border-radius:50%;background:var(--green-soft);color:var(--green);display:flex;align-items:center;justify-content:center;font-size:26px;font-weight:800;">✓</div>
          <div style="font-size:17px;font-weight:700;margin-top:8px;">${monthDoneState ? '✓ ' + monthLabel + ' 已告一段落' : (isMonth ? monthLabel + ' 已看完一遍' : '这一批已看完')}</div>
          <div style="font-size:13px;color:var(--text-2);max-width:280px;line-height:1.5;">${endStatsText}</div>
          ${isMonth && !monthDoneState ? `<button class="btn btn-primary" style="margin-top:14px;min-height:46px;padding:0 22px;" onclick="APP.markMonthDone('${monthKey}')">标为「${monthLabel}」告一段落</button>` : ''}
          <div style="display:flex;gap:8px;margin-top:12px;">
            ${lastStep ? `<button class="btn btn-soft-blue" onclick="APP.undoDeckStep()">${escapeHtml(lastStep.undoLabel)}</button>` : ''}
            ${S.deck.filterType === 'screenshot' ? `<button class="btn btn-neutral" onclick="APP.setDeckFilter('all')">看本月全部</button>` : ''}
            <button class="btn btn-primary" onclick="APP.exitDeck()">返回入口</button>
          </div>
        </div>
      `;
    }

    const prot = isProtected(cur);
    const albumTitles = cur.albums.map(id => S.albums.find(a => a.id === id)?.title).filter(Boolean);
    const triage = S.gestureMode === 'triage';

    return `
      <div class="deck-shell">
        <!-- Compact Deck Sub-Bar: Progress + Screenshot Quick Filter + Mark Batch Done -->
        <div class="deck-subbar">
          <div style="display:flex;align-items:center;gap:6px;">
            <strong style="font-variant-numeric:tabular-nums;">${S.deck.cursor + 1} / ${list.length}</strong>
            <button onclick="APP.toggleDeckScreenshotFilter()" class="tag-pill" style="background:${S.deck.filterType === 'screenshot' ? 'var(--blue-solid)' : 'var(--surface)'};color:${S.deck.filterType === 'screenshot' ? '#fff' : 'var(--text-2)'};border:1px solid var(--border);">
              ${S.deck.filterType === 'screenshot' ? '✓ 仅看截图' : '只看截图'}
            </button>
            <button onclick="APP.openDeckGridSheet()" class="tag-pill" style="background:var(--surface);color:var(--blue);border:1px solid var(--border);">
              ↑ 全部网格
            </button>
          </div>
          ${isMonth ? `
            <button onclick="APP.markMonthDone('${monthKey}')" style="font-size:12px;font-weight:700;color:var(--green);padding:4px 8px;border-radius:999px;background:var(--green-soft);">
              ${S.monthDone[monthKey] ? '✓ 本月已告一段落' : '本月告一段落'}
            </button>
          ` : `
            <button onclick="APP.toggleGestureMode()" style="font-size:11px;font-weight:600;color:var(--text-2);">
              ${triage ? '左删右留' : '左右翻页'} ⇄
            </button>
          `}
        </div>

        <!-- Main Interactive Photo Card Stage -->
        <div id="deck-stage" class="deck-stage">
          ${next ? `
            <div id="deck-next-card" class="deck-card" style="transform:scale(0.95);opacity:0.72;pointer-events:none;">
              <img class="main-photo ${next.kind === 'screenshot' ? 'contain' : ''}" src="${next.src}" draggable="false" />
            </div>
          ` : ''}

          <div id="deck-active-card" class="deck-card">
            <img class="main-photo ${cur.kind === 'screenshot' ? 'contain' : ''}" src="${cur.src}" draggable="false" />
            <div class="card-grad-top"></div>
            <div class="card-grad-bottom"></div>
            <div id="deck-stamp" class="swipe-stamp"></div>

            <!-- Top Overlay -->
            <div style="position:absolute;top:11px;left:11px;right:11px;display:flex;align-items:center;justify-content:space-between;pointer-events:none;">
              <div class="photo-glass-pill" style="padding:5px 10px;border-radius:999px;font-size:12px;font-weight:600;display:flex;align-items:center;gap:6px;">
                <span>${cur.date} · ${cur.kind === 'video' ? '视频 ' + fmtDur(cur.durationSec) : cur.kind === 'live' ? '实况' : cur.kind === 'screenshot' ? '截图' : '照片'}</span>
                ${cur.isNewSinceDone ? `<span style="background:var(--blue-solid);color:#fff;padding:1px 6px;border-radius:999px;font-size:10px;">新增</span>` : ''}
              </div>
              <button onclick="event.stopPropagation();APP.toggleFavorite('${cur.id}')" class="photo-glass-pill" style="pointer-events:auto;width:38px;height:38px;border-radius:50%;display:flex;align-items:center;justify-content:center;" aria-label="收藏并保护">
                ${cur.favorite ? iconSvg('heartFill', 18) : iconSvg('heart', 18)}
              </button>
            </div>

            <!-- Bottom Overlay inside Card: Album Memberships + OCR Diff / Location -->
            <div style="position:absolute;bottom:11px;left:11px;right:11px;display:flex;flex-direction:column;gap:5px;pointer-events:none;">
              ${cur.ocrDiffBadge ? `
                <div style="align-self:flex-start;padding:4px 10px;border-radius:999px;background:rgba(217,119,6,0.92);color:#fff;font-size:11.5px;font-weight:700;">⚠️ ${escapeHtml(cur.ocrDiffBadge)}</div>
              ` : ''}
              ${albumTitles.length > 0 ? `
                <div style="align-self:flex-start;padding:4px 10px;border-radius:999px;background:rgba(22,142,72,0.92);color:#fff;font-size:12px;font-weight:700;">
                  ✓ 已在相簿：${escapeHtml(albumTitles.join('、'))}
                </div>
              ` : ''}
              <div style="display:flex;align-items:center;justify-content:space-between;color:#fff;font-size:12px;font-weight:600;text-shadow:0 1px 4px rgba(0,0,0,0.5);">
                <span>${escapeHtml(cur.title)}</span>
                <span style="opacity:0.86;">${fmtMB(cur.bytesMB)}</span>
              </div>
            </div>
          </div>
        </div>

        <!-- Zero-Side-Effect Interactive Filmstrip (Freely compare neighbors without deleting!) -->
        <div class="filmstrip-wrap" aria-label="自由对比胶片条">
          <span style="font-size:11px;font-weight:700;color:var(--text-3);padding:0 4px;flex-shrink:0;">自由翻看</span>
          <div id="filmstrip-scroll" class="filmstrip-scroll no-scrollbar">
            ${list.map((it, idx) => `
              <button class="film-item ${idx === S.deck.cursor ? 'active' : ''}" onclick="APP.jumpDeckTo(${idx})" title="${escapeHtml(it.title)}">
                <img src="${it.src}" />
                ${S.deck.keptIds.includes(it.id) ? `<span class="film-dot" style="background:#30D158;"></span>` : ''}
                ${it.isNewSinceDone ? `<span class="film-dot" style="background:#007AFF;"></span>` : ''}
              </button>
            `).join('')}
          </div>
        </div>

        <!-- Compact Single Bottom Action Row -->
        <div class="deck-actions">
          <button class="deck-act-btn" style="background:${prot ? 'var(--surface-2)' : 'var(--red-soft)'};color:${prot ? 'var(--text-2)' : 'var(--red)'};border:1px solid ${prot ? 'var(--border)' : 'var(--red-border)'};" onclick="APP.deckAction('queue')">
            <span>${prot ? '🛡 已保护' : (triage ? '← 待删除' : '↑ 待删除')}</span>
          </button>

          ${lastStep && lastItem ? `
            <button class="undo-inline-btn" onclick="APP.undoDeckStep()">
              <img src="${lastItem.src}" />
              <div style="min-width:0;flex:1;line-height:1.25;">
                <div style="font-size:12px;font-weight:700;color:var(--blue);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(lastStep.undoLabel)}</div>
                <div style="font-size:11px;color:var(--text-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(lastStep.summary)}</div>
              </div>
            </button>
          ` : `
            <button class="deck-act-btn" style="background:var(--blue-soft);color:var(--blue);border:1px solid rgba(0,122,255,0.22);" onclick="APP.openAlbumPicker([ '${cur.id}' ], 'deck')">
              <span>↓ 加入相簿</span>
            </button>
          `}

          ${lastStep ? `
            <button class="deck-act-btn" style="flex:0.85;background:var(--blue-soft);color:var(--blue);border:1px solid rgba(0,122,255,0.22);" onclick="APP.openAlbumPicker([ '${cur.id}' ], 'deck')">
              <span>↓ 相簿</span>
            </button>
          ` : `
            <button class="deck-act-btn" style="background:var(--green-soft);color:var(--green);border:1px solid rgba(22,142,72,0.26);" onclick="APP.deckAction('keep')">
              <span>${triage ? '保留 →' : '下一张 →'}</span>
            </button>
          `}
        </div>
      </div>
    `;
  }

  // ---------- TAB 3: COMPRESS (list -> setup/preview -> result) ----------
  function compressPool() {
    return visibleItems()
      .filter(it => {
        if (S.compressKind === 'video') return it.kind === 'video';
        if (S.compressKind === 'photo') return it.kind === 'photo' && (it.bytesMB || 0) >= 4;
        return it.kind === 'live';
      })
      .sort((a, b) => (b.bytesMB || 0) - (a.bytesMB || 0));
  }

  function compressCopyMB(it) {
    const orig = it.bytesMB || 0;
    if (S.compressTarget) return Math.min(orig * 0.6, S.compressTarget);
    const r = S.compressKind === 'video'
      ? (S.compressVideoPreset === '720p' ? 0.23 : 0.42)
      : S.compressKind === 'live' ? 0.34 : (S.compressQuality / 100) * 0.55;
    return orig * r;
  }

  function compressSelected() {
    return compressPool().filter(i => S.compressSelectedIds.has(i.id));
  }

  function compressTight(list) {
    const total = list.reduce((s, i) => s + compressCopyMB(i), 0);
    return total * 1.3 > effectiveFreeMB() || (S.lowDisk && total > 100);
  }

  function renderCompressTab() {
    const pool = compressPool();
    const sel = compressSelected();
    const totalCopy = sel.reduce((s, i) => s + compressCopyMB(i), 0);
    const kindWord = S.compressKind === 'video' ? '视频' : S.compressKind === 'photo' ? '大照片' : '实况';

    return `
      <div class="scroll-page no-scrollbar" style="padding-bottom:150px;">
        <div class="seg-bar" style="margin-bottom:10px;">
          <button class="seg-btn ${S.compressKind === 'video' ? 'active' : ''}" onclick="APP.setCompressKind('video')">视频</button>
          <button class="seg-btn ${S.compressKind === 'photo' ? 'active' : ''}" onclick="APP.setCompressKind('photo')">大照片</button>
          <button class="seg-btn ${S.compressKind === 'live' ? 'active' : ''}" onclick="APP.setCompressKind('live')">实况转静态</button>
        </div>

        <div class="section-head" style="margin-top:2px;">
          <span class="section-title">第 1 步 · 选${kindWord}</span>
          <span class="section-note">按体积从大到小</span>
        </div>

        ${pool.length === 0 ? `
          <div class="card" style="text-align:center;padding:28px 16px;color:var(--text-2);">当前授权范围内没有可压缩的${kindWord}</div>
        ` : `
          <div class="list-card">
            ${pool.map(it => {
              const on = S.compressSelectedIds.has(it.id);
              return `
                <button class="list-row" onclick="APP.toggleCompressPick('${it.id}')">
                  <div style="position:relative;width:56px;height:56px;flex-shrink:0;">
                    <img src="${it.src}" style="width:56px;height:56px;border-radius:12px;object-fit:cover;" />
                    ${it.kind === 'video' ? `<span style="position:absolute;left:3px;bottom:3px;font-size:9.5px;font-weight:700;color:#fff;background:rgba(0,0,0,0.6);padding:1px 5px;border-radius:999px;">${fmtDur(it.durationSec)}</span>` : ''}
                  </div>
                  <div style="flex:1;min-width:0;">
                    <div style="font-size:14px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(it.title)}</div>
                    <div style="font-size:12px;color:var(--text-2);margin-top:2px;">${fmtMB(it.bytesMB)}${it.audioTrack ? ' · 有声' : ''} · ${it.date}</div>
                    <div style="font-size:12px;color:var(--green);font-weight:650;margin-top:1px;">压缩后约 ${fmtMB(compressCopyMB(it))}</div>
                  </div>
                  <span class="grid-check ${on ? 'on' : ''}" style="position:static;flex-shrink:0;">${on ? '✓' : ''}</span>
                </button>
              `;
            }).join('')}
          </div>
        `}

        ${S.compressCopies.length > 0 ? `
          <button class="card" style="width:100%;margin-top:14px;display:flex;align-items:center;justify-content:space-between;text-align:left;" onclick="APP.openCompressResult()">
            <div>
              <div style="font-size:13.5px;font-weight:700;">最近另存 ${S.compressCopies.length} 份副本</div>
              <div style="font-size:12px;color:var(--text-2);margin-top:2px;">查看对照回执、分享副本或处理原件</div>
            </div>
            <span style="color:var(--text-3);">${iconSvg('chevron', 16)}</span>
          </button>
        ` : ''}
      </div>

      <div class="float-cta">
        <button class="btn btn-primary btn-full" ${sel.length === 0 ? 'disabled' : ''} onclick="APP.openCompressSetup()">
          ${sel.length === 0 ? '先点选要压缩的文件' : `下一步 · 设置与预览（${sel.length} 项 · 副本约 ${fmtMB(totalCopy)}）`}
        </button>
      </div>
    `;
  }

  function compressSubTopbar(backLabel, title) {
    return `
      <div class="ios-topbar" style="border-bottom:1px solid var(--border);">
        <div class="topbar-left">
          <button class="icon-pill-btn" onclick="APP.closeSubpage()">${iconSvg('back', 16)}<span>${backLabel}</span></button>
          <span class="topbar-title">${title}</span>
        </div>
        ${renderTopbarRight()}
      </div>
    `;
  }

  function buildCompressSetupSubpage() {
    const sel = compressSelected();
    const current = sel[0] || null;
    if (!current) {
      return `
        <div class="subpage-layer">
          ${compressSubTopbar('压缩', '设置与预览')}
          <div class="scroll-page no-scrollbar"><div class="card" style="text-align:center;padding:28px;color:var(--text-2);">还没有选中文件，返回列表先点选。</div></div>
        </div>
      `;
    }
    const totalOrig = sel.reduce((s, i) => s + (i.bytesMB || 0), 0);
    const totalCopy = sel.reduce((s, i) => s + compressCopyMB(i), 0);
    const tight = compressTight(sel);
    const curCopy = compressCopyMB(current);
    const targets = S.compressKind === 'video' ? [10, 25, 50, 100] : [0.5, 1, 2];
    const showTargets = S.compressKind !== 'live';
    const smaller = S.compressVideoPreset === '720p' || !!S.compressTarget;

    return `
      <div class="subpage-layer">
        ${compressSubTopbar('压缩', '设置与预览')}
        <div class="scroll-page no-scrollbar" style="padding-bottom:18px;">
          <div class="card" style="padding:11px 12px;margin-bottom:10px;">
            <div class="seg-bar">
              <button class="seg-btn ${S.compressGoal === 'share' ? 'active' : ''}" onclick="APP.setCompressGoal('share')">发给朋友（留声音）</button>
              <button class="seg-btn ${S.compressGoal === 'space' ? 'active' : ''}" onclick="APP.setCompressGoal('space')">手机腾空间</button>
            </div>
            <div style="font-size:12px;color:var(--text-2);margin-top:8px;line-height:1.45;">
              ${S.compressGoal === 'share'
                ? '另存轻量副本后可直接分享，原件不动、不强迫删除。'
                : '另存副本 → 核对画质与声音 → 再由你决定是否移除原件，绝不静默删原片。'}
            </div>
          </div>

          ${S.compressKind === 'live' ? `
            <div class="card" style="margin-bottom:10px;border-color:var(--amber);background:var(--amber-soft);padding:11px 13px;">
              <div style="font-size:13px;font-weight:700;color:var(--amber);">⚠️ 实况转静态后果说明</div>
              <div style="font-size:12px;color:var(--text);margin-top:4px;line-height:1.45;">新保存的静态副本<strong>将永久失去 3 秒动态画面与现场声音</strong>。系统默认保留原实况，确认无需动态后再手动移除原件。</div>
            </div>
          ` : ''}

          ${tight ? `
            <div class="card" style="margin-bottom:10px;border-color:var(--red);background:var(--red-soft);padding:11px 13px;">
              <div style="font-size:13px;font-weight:700;color:var(--red);">剩余空间预检预警（当前仅剩 ${fmtMB(effectiveFreeMB())}）</div>
              <div style="font-size:12px;color:var(--text);margin-top:4px;line-height:1.45;">预计新副本需临时占用 <strong>${fmtMB(totalCopy)}</strong>，一次性批量另存可能写满失败。已自动切换为<strong>分批安全模式</strong>：先存第 1 项，确认后再继续。</div>
            </div>
          ` : ''}

          <div class="card" style="padding:12px;margin-bottom:10px;">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;">
              <span style="font-size:13px;font-weight:700;">${S.compressTrialActive ? '左右拖动分界线对比画质' : '预览：' + escapeHtml(current.title)}</span>
              <span class="tag-pill" style="background:${S.compressKind === 'live' ? 'var(--amber-soft)' : 'var(--green-soft)'};color:${S.compressKind === 'live' ? 'var(--amber)' : 'var(--green)'};">
                ${S.compressKind === 'video' ? '✓ 保留原音轨' : S.compressKind === 'live' ? '无声静态图' : '保留拍摄日期'}
              </span>
            </div>
            <div id="compare-box" class="compare-box">
              <img src="${current.src}" />
              ${S.compressTrialActive ? `
                <div id="compare-right" class="compare-right-clip" style="clip-path:inset(0 0 0 ${Math.round(S.compressSplit * 100)}%);">
                  <img src="${current.src}" style="filter:${smaller ? 'contrast(0.98) saturate(0.96)' : 'none'};" />
                </div>
                <div id="compare-handle" class="compare-handle" style="left:${Math.round(S.compressSplit * 100)}%;">
                  <div class="compare-knob">⇄</div>
                </div>
                <div style="position:absolute;top:10px;left:10px;padding:4px 9px;border-radius:999px;background:rgba(0,0,0,0.62);color:#fff;font-size:11px;font-weight:700;">原件 ${fmtMB(current.bytesMB)}</div>
                <div style="position:absolute;top:10px;right:10px;padding:4px 9px;border-radius:999px;background:var(--blue-solid);color:#fff;font-size:11px;font-weight:700;">副本约 ${fmtMB(curCopy)}</div>
              ` : `
                <div style="position:absolute;inset:0;background:linear-gradient(to top,rgba(0,0,0,0.6),transparent);display:flex;align-items:flex-end;justify-content:center;padding:14px;">
                  <button class="btn" style="background:#fff;color:#111;border-radius:999px;padding:0 18px;" onclick="APP.startCompressTrial()">
                    ▶ ${S.compressKind === 'video' ? '免费试压前 6 秒（含声轨校验）' : '免费生成对比预览'}
                  </button>
                </div>
              `}
            </div>
          </div>

          <div class="card" style="padding:12px;margin-bottom:10px;">
            <div style="font-size:13px;font-weight:700;margin-bottom:8px;">压缩方式</div>
            ${S.compressKind === 'video' ? `
              <div class="seg-bar">
                <button class="seg-btn ${S.compressVideoPreset === '1080p' && !S.compressTarget ? 'active' : ''}" onclick="APP.setVideoPreset('1080p')">均衡 1080p</button>
                <button class="seg-btn ${S.compressVideoPreset === '720p' && !S.compressTarget ? 'active' : ''}" onclick="APP.setVideoPreset('720p')">更小 720p</button>
              </div>
            ` : S.compressKind === 'photo' ? `
              <div style="display:flex;align-items:center;justify-content:space-between;font-size:13px;margin-bottom:4px;">
                <span style="font-weight:650;">JPEG 画质</span>
                <strong style="color:var(--blue);">${S.compressQuality}%</strong>
              </div>
              <input type="range" min="45" max="95" step="5" value="${S.compressQuality}" oninput="APP.setPhotoQuality(this.value)" style="width:100%;accent-color:var(--blue);" />
            ` : `
              <div style="font-size:12px;color:var(--text-2);">输出：高兼容 HEIF 静态封面 · 仅 1 帧静态画面</div>
            `}

            ${showTargets ? `
              <div style="font-size:12px;color:var(--text-2);margin:12px 0 6px;">或直接指定大小上限（与上方互斥）</div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button class="tag-pill" style="padding:7px 12px;font-size:12.5px;border:1px solid var(--border);background:${!S.compressTarget ? 'var(--blue-solid)' : 'var(--surface)'};color:${!S.compressTarget ? '#fff' : 'var(--text-2)'};" onclick="APP.setCompressTarget(0)">不限</button>
                ${targets.map(t => `
                  <button class="tag-pill" style="padding:7px 12px;font-size:12.5px;border:1px solid var(--border);background:${S.compressTarget === t ? 'var(--blue-solid)' : 'var(--surface)'};color:${S.compressTarget === t ? '#fff' : 'var(--text-2)'};" onclick="APP.setCompressTarget(${t})">≤ ${t} MB</button>
                `).join('')}
              </div>
            ` : ''}

            <details style="margin-top:12px;">
              <summary style="font-size:12.5px;font-weight:650;color:var(--blue);cursor:pointer;">高级选项</summary>
              <div style="font-size:12px;color:var(--text-2);line-height:1.7;margin-top:6px;">
                • 格式：${S.compressKind === 'video' ? 'MOV（H.264/HEVC 自动择优）' : 'JPEG / HEIF 自动择优'}<br/>
                • 保留拍摄时间 ✓ · 保留地点 ✓（分享前可一键移除地点）<br/>
                • 声音：${S.compressKind === 'video' ? '默认保留原音轨（已校验）' : '不适用'}
              </div>
            </details>
          </div>
        </div>

        <div class="sub-bottom-bar">
          <div style="display:flex;align-items:center;justify-content:space-between;font-size:12.5px;margin-bottom:8px;">
            <span style="color:var(--text-2);">已选 ${sel.length} 项 · 原件 ${fmtMB(totalOrig)}</span>
            <strong>副本约 ${fmtMB(totalCopy)} <span style="color:var(--green);">（移原件后省 ${fmtMB(Math.max(0, totalOrig - totalCopy))}）</span></strong>
          </div>
          <button class="btn btn-primary btn-full" onclick="APP.executeCompressSave()">
            ${S.isPro
              ? (tight ? '按分批安全模式另存第 1 项副本（原件保留）' : `另存 ${sel.length} 份副本（原件保留）`)
              : '解锁 Pro 正式另存（买断无周订 · 试压永久免费）'}
          </button>
        </div>
      </div>
    `;
  }

  function buildCompressResultSubpage() {
    const n = Math.max(1, S.compressLastBatch || S.compressCopies.length);
    const copies = S.compressCopies.slice(0, n);
    return `
      <div class="subpage-layer">
        ${compressSubTopbar('压缩', '另存结果')}
        <div class="scroll-page no-scrollbar" style="padding-bottom:18px;">
          ${copies.length === 0 ? `<div class="card" style="text-align:center;padding:28px;color:var(--text-2);">还没有另存记录</div>` : `
            <div class="card" style="margin-bottom:10px;border-color:var(--green);background:var(--green-soft);">
              <div style="font-size:14px;font-weight:800;color:var(--green);">✓ 已另存 ${copies.length} 份副本</div>
              <div style="font-size:12px;color:var(--text);margin-top:4px;line-height:1.5;">图库里现在<strong>原件 + 副本共 2 份</strong>，手机空间尚未释放；原件是否移除由你决定。</div>
            </div>
            ${S.compressRemaining > 0 ? `
              <div class="card" style="margin-bottom:10px;border-color:var(--amber);background:var(--amber-soft);font-size:12px;line-height:1.5;">
                空间紧张已分批：还有 <strong>${S.compressRemaining}</strong> 项未处理。先确认本项并清理空间后，再回到列表继续。
              </div>
            ` : ''}
            ${copies.map((c, idx) => {
              const origAlive = !S.deletedIds.has(c.sourceId) && !S.pending.has(c.sourceId);
              return `
                <div class="card" style="margin-bottom:10px;">
                  <div style="font-size:13.5px;font-weight:700;">${escapeHtml(c.copyTitle)} · ${fmtMB(c.copyMB)}</div>
                  <div style="font-size:12px;color:var(--text-2);margin-top:5px;line-height:1.55;">
                    • 副本状态：${c.isLiveStill ? '静态无声照片（无 3 秒动态）' : (c.hasAudio ? '画面与原音轨均已校验可播放 ✓' : '静态照片可浏览 ✓')}<br/>
                    • 原件状态：${origAlive ? `原件（${fmtMB(c.origMB)}）<strong>仍完好保留</strong>` : '原件已移入待删除清单，复核清空后才真正腾出空间。'}
                  </div>
                  <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;">
                    <button class="btn btn-soft-blue" style="flex:1;min-height:38px;font-size:12.5px;" onclick="APP.shareCopy(${idx})">分享副本</button>
                    ${origAlive ? `
                      <button class="btn btn-soft-red" style="flex:1.4;min-height:38px;font-size:12.5px;" onclick="APP.queueOriginalAfterCompress('${c.sourceId}')">满意，原件入待删除</button>
                    ` : ''}
                  </div>
                  ${origAlive ? `<button style="margin-top:8px;font-size:12px;font-weight:600;color:var(--text-2);" onclick="APP.toast('两份均已保留在图库')">两份都留着</button>` : ''}
                </div>
              `;
            }).join('')}
          `}
        </div>
        <div class="sub-bottom-bar">
          <button class="btn btn-primary btn-full" onclick="APP.closeSubpage()">继续压缩其他文件</button>
        </div>
      </div>
    `;
  }

  // ---------- TAB 4: ALBUMS + TRIPS/PLACES + PROTECTED ----------
  function renderAlbumsTab() {
    const items = visibleItems();
    const visibleAlbums = S.albums.filter(a => !S.deletedIds.has(a.id));

    return `
      <div class="scroll-page no-scrollbar">
        <div class="seg-bar" style="margin-bottom:12px;">
          <button class="seg-btn ${S.albumSegment === 'mine' ? 'active' : ''}" onclick="APP.setAlbumSegment('mine')">我的相簿</button>
          <button class="seg-btn ${S.albumSegment === 'trips' ? 'active' : ''}" onclick="APP.setAlbumSegment('trips')">行程与地点</button>
          <button class="seg-btn ${S.albumSegment === 'protected' ? 'active' : ''}" onclick="APP.setAlbumSegment('protected')">收藏与备注</button>
        </div>

        ${S.albumSegment === 'mine' ? `
          <div class="cleanup-grid-2">
            <button class="cat-tile" style="border:1.5px dashed var(--blue);background:var(--blue-soft);align-items:center;justify-content:center;min-height:98px;" onclick="APP.promptCreateAlbum()">
              <span style="color:var(--blue);display:flex;">${iconSvg('plus', 22)}</span>
              <span style="font-size:13.5px;font-weight:700;color:var(--blue);">新建相簿</span>
            </button>
            ${visibleAlbums.map(alb => {
              const members = items.filter(it => it.albums.includes(alb.id));
              return `
                <button class="cat-tile" onclick="APP.openAlbumDetail('${alb.id}')">
                  <div class="cat-thumbs">
                    ${members.length > 0
                      ? members.slice(0, 2).map((m, idx) => `<img src="${m.src}" class="${idx === 1 ? 'stack-thumb' : ''}" />`).join('')
                      : `<div style="width:58px;height:58px;border-radius:12px;background:var(--surface-2);display:flex;align-items:center;justify-content:center;color:${alb.color};">${iconSvg('folder', 22)}</div>`}
                  </div>
                  <div style="display:flex;align-items:center;justify-content:space-between;width:100%;">
                    <span style="font-size:14px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(alb.title)}</span>
                    <span style="font-size:12px;color:var(--text-2);font-weight:600;">${members.length}</span>
                  </div>
                </button>
              `;
            }).join('')}
          </div>
          <div style="font-size:12px;color:var(--text-2);margin-top:12px;padding:0 4px;">
            提示：点进任意相簿后，可一键「从此相簿移出」（原件仍保留在图库及其他相簿中）。
          </div>
        ` : S.albumSegment === 'trips' ? `
          <div class="section-head" style="margin-top:0;">
            <span class="section-title">按行程拆分（同城多次去也能分开）</span>
          </div>
          <div class="list-card" style="margin-bottom:14px;">
            ${S.trips.map(tr => {
              const members = items.filter(it => it.tripId === tr.id);
              return `
                <button class="list-row" onclick="APP.openTripDetail('${tr.id}')">
                  <img src="${members[0]?.src || './assets/travel_kyoto.jpg'}" style="width:54px;height:54px;border-radius:12px;object-fit:cover;flex-shrink:0;" />
                  <div style="flex:1;min-width:0;">
                    <div style="font-size:14px;font-weight:700;">${escapeHtml(tr.title)}</div>
                    <div style="font-size:12px;color:var(--text-2);margin-top:2px;">${escapeHtml(tr.city)} · ${escapeHtml(tr.province)} · ${escapeHtml(tr.dateRange)}</div>
                    <div style="font-size:11.5px;color:var(--blue);font-weight:600;margin-top:2px;">共 ${members.length} 项（含无 GPS 同日照片）</div>
                  </div>
                  <span style="color:var(--text-3);">${iconSvg('chevron', 16)}</span>
                </button>
              `;
            }).join('')}
          </div>

          <div class="section-head">
            <span class="section-title">离线行政区汇总（零经纬度裸露）</span>
          </div>
          <div class="list-card">
            ${(() => {
              const map = new Map();
              items.forEach(it => {
                const k = it.place || '未记录地点';
                if (!map.has(k)) map.set(k, []);
                map.get(k).push(it);
              });
              return [...map.entries()].map(([place, arr]) => `
                <button class="list-row" onclick="APP.setSearch('${place === '未记录地点' ? '' : escapeHtml(place.split(' ')[0])}');APP.switchTab('cleanup');">
                  <div class="row-icon" style="background:var(--blue-soft);">📍</div>
                  <div style="flex:1;">
                    <div style="font-size:14px;font-weight:650;">${escapeHtml(place)}</div>
                    <div style="font-size:12px;color:var(--text-2);">${arr.length} 项 · 离线本地匹配</div>
                  </div>
                  <span style="color:var(--text-3);">${iconSvg('chevron', 16)}</span>
                </button>
              `).join('');
            })()}
          </div>
        ` : `
          <div class="list-card">
            ${(() => {
              const list = items.filter(i => isProtected(i));
              if (!list.length) return `<div style="padding:24px;text-align:center;color:var(--text-2);font-size:13px;">暂无收藏或备注保护的项目</div>`;
              return list.map(it => `
                <button class="list-row" onclick="APP.openPhotoDetail('${it.id}')">
                  <img src="${it.src}" style="width:50px;height:50px;border-radius:11px;object-fit:cover;flex-shrink:0;" />
                  <div style="flex:1;min-width:0;">
                    <div style="font-size:14px;font-weight:650;">${escapeHtml(it.title)}</div>
                    <div style="font-size:12px;color:var(--text-2);margin-top:2px;">
                      ${it.favorite ? '♥ 收藏保护 ' : ''}${it.note ? '📝 备注：' + escapeHtml(it.note) : ''}
                    </div>
                  </div>
                  <span style="color:var(--text-3);">${iconSvg('chevron', 16)}</span>
                </button>
              `).join('');
            })()}
          </div>
        `}
      </div>
    `;
  }

  // ---------- TAB 4: ME (records + settings) ----------
  function renderMeTab() {
    const items = visibleItems();
    const st = computeCleanupStats();
    const filed = items.filter(i => i.albums.length > 0).length;
    const doneMonths = Object.keys(S.monthDone).length;
    const pendingN = visiblePendingIds().length;
    const scen = (n, t) => `<button class="list-row" onclick="APP.runScenario(${n})"><div style="flex:1;font-size:13px;font-weight:600;">${t}</div><span style="font-size:12px;color:var(--blue);">直达 ›</span></button>`;
    const sim = (label, right, onclick) => `<button class="list-row" onclick="${onclick}"><div style="flex:1;font-size:13.5px;font-weight:600;">${label}</div><span style="font-size:12px;font-weight:700;color:var(--blue);">${right}</span></button>`;

    return `
      <div class="scroll-page no-scrollbar">
        <div class="card me-hero">
          <div style="font-size:12px;font-weight:700;opacity:0.88;">我的整理记录</div>
          <div class="me-stats">
            <div><div class="me-num">${filed}</div><div class="me-lab">已收进相簿</div></div>
            <div><div class="me-num">${doneMonths}</div><div class="me-lab">个月告一段落</div></div>
            <div><div class="me-num">${pendingN}</div><div class="me-lab">待删除中</div></div>
            <div><div class="me-num">${S.compressCopies.length}</div><div class="me-lab">压缩副本</div></div>
          </div>
          <div style="font-size:11.5px;opacity:0.86;margin-top:10px;">本机去重预计可清 ${st.estimateMB > 0 ? fmtMB(st.estimateMB) : '暂无建议'} · 全程本机处理，不上传</div>
        </div>

        <div class="section-head"><span class="section-title">外观与手势</span></div>
        <div class="list-card">
          <div class="list-row">
            <div style="flex:1;font-size:14px;font-weight:650;">深色模式</div>
            <button class="ios-switch ${S.dark ? 'on' : ''}" onclick="APP.toggleTheme()"><span class="ios-switch-knob"></span></button>
          </div>
          ${sim('选片手势习惯', S.gestureMode === 'triage' ? '左删右留 + 胶片条' : '左右翻页 + 上滑待删', 'APP.toggleGestureMode()')}
        </div>

        <div class="section-head"><span class="section-title">Pro 买断</span></div>
        <div class="list-card">
          ${sim('压缩另存与批量权益', S.isPro ? '已解锁' : '免费版 · 试压永久免费', 'APP.togglePro()')}
        </div>

        <div class="section-head"><span class="section-title">体验情境（原型演示）</span><span class="section-note">一键直达</span></div>
        <div class="list-card">
          ${scen(1, '1. 拍视频前看真实可腾空间')}
          ${scen(2, '2. 找车票 12A/13A 与同日无定位合影')}
          ${scen(3, '3. 胶片条对比合影 → 加家人 → 只撤本次')}
          ${scen(4, '4. 本月只理截图 → 告一段落 → 3 天后回访')}
          ${scen(5, '5. 只删本次所选，不动待删除旧项')}
          ${scen(6, '6. 演出视频发朋友留声 vs 腾空间')}
        </div>

        <div class="section-head"><span class="section-title">边界情境模拟</span></div>
        <div class="list-card">
          ${sim('有限照片授权（仅 6 项可见）', S.limitedAccess ? '已开启' : '全部授权', 'APP.toggleLimited()')}
          ${sim('模拟检查中途重启', '触发 ›', 'APP.simulateRestart()')}
          ${sim('模拟 3 天后回访（+1 新增 / -1 移走）', '触发 ›', 'APP.simulateRevisit()')}
          ${sim('模拟剩余空间紧张（0.35 GB）', S.lowDisk ? '已开启' : '关闭', 'APP.toggleLowDisk()')}
        </div>

        <button class="btn btn-neutral btn-full" style="margin-top:14px;" onclick="APP.resetAll()">重置全部体验数据</button>
        <div style="text-align:center;font-size:11px;color:var(--text-3);margin-top:10px;">Gemini 独立交互版 · v5（在线即时更新）</div>
      </div>
    `;
  }

  // ---------- LIBRARY (albums / trips / places) as a subpage of Review ----------
  function buildLibrarySubpage() {
    return `
      <div class="subpage-layer">
        <div class="ios-topbar" style="border-bottom:1px solid var(--border);">
          <div class="topbar-left">
            <button class="icon-pill-btn" onclick="APP.closeSubpage()">${iconSvg('back', 16)}<span>选片</span></button>
            <span class="topbar-title">相簿 · 行程 · 地点</span>
          </div>
          ${renderTopbarRight()}
        </div>
        ${renderAlbumsTab()}
      </div>
    `;
  }

  // ---------- DECK GRID: full-page overview of current scope ----------
  function buildDeckGridSubpage() {
    if (!S.deck) return '';
    const list = deckItems();
    const sp = S.subpage;
    const picking = !!sp.picking;
    const batch = (sp.batch || []).filter(id => list.some(x => x.id === id));
    return `
      <div class="subpage-layer">
        <div class="ios-topbar" style="border-bottom:1px solid var(--border);">
          <div class="topbar-left">
            <button class="icon-pill-btn" onclick="APP.closeSubpage()">${iconSvg('back', 16)}<span>选片</span></button>
            <span class="topbar-title">${escapeHtml(S.deck.title)}</span>
          </div>
          ${renderTopbarRight()}
        </div>
        <div style="padding:2px 14px 8px;display:flex;align-items:center;justify-content:space-between;flex-shrink:0;">
          <span style="font-size:12.5px;color:var(--text-2);">共 ${list.length} 项 · ${picking ? `已选 ${batch.length}` : '轻点任意一张，从那里继续选片'}</span>
          <button style="font-size:13px;font-weight:700;color:var(--blue);" onclick="APP.toggleDeckGridPicking()">${picking ? '完成多选' : '多选'}</button>
        </div>
        <div class="scroll-page no-scrollbar" style="padding-top:0;padding-bottom:18px;">
          <div class="photo-grid-4">
            ${list.map((it, idx) => {
              const on = batch.includes(it.id);
              const cur = idx === S.deck.cursor;
              const kept = S.deck.keptIds.includes(it.id);
              return `
                <button class="grid-cell" style="${cur ? 'outline:2.5px solid var(--blue);outline-offset:-2.5px;' : ''}" onclick="${picking ? `APP.toggleDeckGridPick('${it.id}')` : `APP.jumpFromDeckGrid(${idx})`}">
                  <img src="${it.src}" />
                  ${cur ? `<span style="position:absolute;bottom:3px;left:3px;background:var(--blue-solid);color:#fff;font-size:9.5px;font-weight:700;padding:1px 6px;border-radius:999px;">当前</span>` : ''}
                  ${kept && !picking ? `<span style="position:absolute;top:4px;right:4px;width:16px;height:16px;border-radius:50%;background:#30D158;color:#fff;font-size:10px;font-weight:800;display:flex;align-items:center;justify-content:center;">✓</span>` : ''}
                  ${it.albums.length > 0 && !picking ? `<span style="position:absolute;top:4px;left:4px;font-size:10px;font-weight:700;color:#fff;background:rgba(0,0,0,0.55);padding:1px 5px;border-radius:999px;">📁${it.albums.length}</span>` : ''}
                  ${picking ? `<span class="grid-check ${on ? 'on' : ''}">${on ? '✓' : ''}</span>` : ''}
                </button>
              `;
            }).join('')}
          </div>
        </div>
        ${picking ? `
          <div class="sub-bottom-bar">
            <div style="display:flex;gap:7px;">
              <button class="btn btn-primary" style="flex:1.2;padding:0 6px;" ${batch.length === 0 ? 'disabled' : ''} onclick="APP.deckGridBatchAlbum()">入簿 (${batch.length})</button>
              <button class="btn btn-soft-red" style="flex:1;padding:0 6px;" ${batch.length === 0 ? 'disabled' : ''} onclick="APP.deckGridBatchQueue()">待删</button>
              <button class="btn btn-soft-blue" style="flex:1;padding:0 6px;" ${batch.length === 0 ? 'disabled' : ''} onclick="APP.deckGridBatchKeep()">保留</button>
              <button class="btn btn-neutral" style="flex:1;padding:0 6px;" ${batch.length === 0 ? 'disabled' : ''} onclick="APP.deckGridShare()">分享</button>
            </div>
          </div>
        ` : ''}
      </div>
    `;
  }

  // ---------- SUBPAGES (Cleanup Category / Album Detail / Trip Detail / Day Detail) ----------
  function renderSubpage() {
    const host = document.getElementById('subpage-host');
    if (!S.subpage) {
      host.innerHTML = '';
      return;
    }

    if (S.subpage.type === 'cleanupCat') {
      host.innerHTML = buildCleanupCategorySubpage(S.subpage.kind);
      return;
    }
    if (S.subpage.type === 'albumDetail') {
      host.innerHTML = buildCollectionSubpage('album', S.subpage.albumId);
      return;
    }
    if (S.subpage.type === 'tripDetail') {
      host.innerHTML = buildCollectionSubpage('trip', S.subpage.tripId);
      return;
    }
    if (S.subpage.type === 'dayDetail') {
      host.innerHTML = buildCollectionSubpage('day', S.subpage.date);
      return;
    }
    if (S.subpage.type === 'library') { host.innerHTML = buildLibrarySubpage(); return; }
    if (S.subpage.type === 'deckGrid') { host.innerHTML = buildDeckGridSubpage(); return; }
    if (S.subpage.type === 'compressSetup') { host.innerHTML = buildCompressSetupSubpage(); return; }
    if (S.subpage.type === 'compressResult') { host.innerHTML = buildCompressResultSubpage(); return; }
  }

  function buildCleanupCategorySubpage(kind) {
    const st = computeCleanupStats();
    const titles = {
      dup: '重复项',
      similarPhoto: '相似照片',
      similarVideo: '相似视频',
      blurry: '模糊与低质建议',
      similarScreenshot: '相似截图',
      screenshots: '屏幕截图',
      largeVideos: '大视频',
      largePhotos: '大照片',
      lives: '实况照片',
      sensitive: '隐私敏感线索',
      emptyAlbums: '空相簿'
    };
    const grouped = ['dup', 'similarPhoto', 'similarVideo', 'similarScreenshot'].includes(kind);
    let groups = [];
    let flatItems = [];
    if (grouped) {
      groups = st.groups[kind] || [];
      flatItems = groups.flat();
    } else if (kind === 'emptyAlbums') {
      flatItems = [];
    } else {
      flatItems = st[kind] || [];
    }

    const selectable = flatItems.filter(it => !isProtected(it) && !S.pending.has(it.id));
    const chosen = [...S.cleanupSelected].filter(id => selectable.some(x => x.id === id));
    const chosenMB = chosen.reduce((sum, id) => {
      const it = flatItems.find(x => x.id === id);
      return sum + (it?.bytesMB || 0);
    }, 0);

    let warnBanner = '';
    if (kind === 'similarScreenshot') {
      warnBanner = `<div class="card" style="margin-bottom:12px;border-color:var(--amber);background:var(--amber-soft);padding:11px 13px;font-size:12px;line-height:1.5;">
        <strong style="color:var(--amber);">⚠️ 相似截图已关闭自动预选</strong><br/>
        实验表明车票仅差 1 位数字时视觉距离仍极近。系统已通过本机 OCR 标红差异字段，请核对后再手选。
      </div>`;
    } else if (kind === 'similarVideo') {
      warnBanner = `<div class="card" style="margin-bottom:12px;border-color:var(--amber);background:var(--amber-soft);padding:11px 13px;font-size:12px;line-height:1.5;">
        <strong style="color:var(--amber);">⚠️ 相似视频已关闭自动预选</strong><br/>
        视频仅按多点抽帧初筛，无法保证音轨、旁白解说或后半段一致。删除前请先点开试听。
      </div>`;
    } else if (kind === 'blurry') {
      warnBanner = `<div class="card" style="margin-bottom:12px;background:var(--purple-soft);border-color:var(--purple);padding:11px 13px;font-size:12px;line-height:1.5;">
        清晰度评分仅供参考，不自动替你删除大光圈背景虚化或氛围感人像。
      </div>`;
    }

    return `
      <div class="subpage-layer">
        <div class="ios-topbar" style="border-bottom:1px solid var(--border);">
          <div class="topbar-left">
            <button class="icon-pill-btn" onclick="APP.closeSubpage()">${iconSvg('back', 16)}<span>清理</span></button>
            <span class="topbar-title">${titles[kind] || kind}</span>
          </div>
          ${renderTopbarRight()}
        </div>

        <div class="scroll-page no-scrollbar" style="padding-bottom:18px;">
          ${warnBanner}
          ${kind === 'emptyAlbums' ? `
            ${st.emptyAlbums.length === 0 ? `<div class="card" style="text-align:center;padding:28px;color:var(--text-2);">暂无可确认的空相簿</div>` : st.emptyAlbums.map(a => `
              <div class="card" style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
                <div><strong>📂 ${escapeHtml(a.title)}</strong><div style="font-size:12px;color:var(--text-2);margin-top:2px;">仅移除空相簿，不释放照片空间</div></div>
                <button class="btn btn-soft-red" style="min-height:36px;font-size:12px;" onclick="APP.removeEmptyAlbum('${a.id}')">移除空相簿</button>
              </div>
            `).join('')}
          ` : grouped ? `
            ${groups.length === 0 ? `<div class="card" style="text-align:center;padding:30px;color:var(--text-2);">当前可见范围没有此类分组</div>` : groups.map((g, gi) => {
              const gSelectable = g.filter(x => !isProtected(x) && !S.pending.has(x.id));
              const allPicked = gSelectable.length > 0 && gSelectable.every(x => S.cleanupSelected.has(x.id));
              return `
                <div class="card" style="margin-bottom:12px;">
                  <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
                    <span style="font-size:13px;font-weight:700;">第 ${gi + 1} 组 · ${g.length} 项 · ${g[0].date}</span>
                    <button style="font-size:12px;font-weight:700;color:var(--blue);" onclick="APP.toggleGroupAll('${kind}', ${gi})">${allPicked ? '本组不选' : '本组全选'}</button>
                  </div>
                  <div style="display:grid;grid-template-columns:repeat(2,1fr);gap:10px;">
                    ${g.map(item => {
                      const on = S.cleanupSelected.has(item.id);
                      const prot = isProtected(item);
                      const queued = S.pending.has(item.id);
                      const canPick = !prot && !queued;
                      return `
                        <div style="display:flex;flex-direction:column;gap:5px;">
                          <div style="position:relative;height:132px;border-radius:14px;overflow:hidden;border:2.5px solid ${on ? 'var(--red)' : 'transparent'};background:var(--surface-2);">
                            <img src="${item.src}" onclick="APP.openPhotoDetail('${item.id}')" style="width:100%;height:100%;object-fit:${item.kind === 'screenshot' ? 'contain' : 'cover'};cursor:pointer;" />
                            ${item.recommendedKeep ? `<span style="position:absolute;top:6px;left:6px;padding:2px 6px;border-radius:6px;background:#34D399;color:#052E16;font-size:10px;font-weight:800;">推荐留</span>` : ''}
                            <button onclick="APP.toggleCleanupItem('${item.id}')" ${!canPick ? 'disabled' : ''} class="grid-check ${on ? 'red-on' : ''}">
                              ${!canPick ? (queued ? '🗑' : '🔒') : (on ? '✓' : '')}
                            </button>
                            <span style="position:absolute;bottom:6px;left:6px;padding:2px 7px;border-radius:999px;background:rgba(0,0,0,0.62);color:#fff;font-size:11px;font-weight:700;">
                              ${fmtMB(item.bytesMB)} · ${item.score}分
                            </span>
                          </div>
                          ${item.ocrDiffBadge ? `<div style="font-size:11px;font-weight:700;color:var(--red);background:var(--red-soft);padding:3px 7px;border-radius:8px;">${escapeHtml(item.ocrDiffBadge)}</div>` : ''}
                          ${item.audioTrack ? `<div style="font-size:11px;font-weight:600;color:var(--amber);background:var(--amber-soft);padding:3px 7px;border-radius:8px;">🔊 ${escapeHtml(item.audioTrack)}</div>` : ''}
                          <div style="font-size:11.5px;color:${queued ? 'var(--red)' : 'var(--text-2)'};text-align:center;font-weight:600;">
                            ${queued ? '已在待删除清单' : prot ? '受保护（收藏/备注）' : on ? '已勾选本次处理' : '将保留'}
                          </div>
                        </div>
                      `;
                    }).join('')}
                  </div>
                </div>
              `;
            }).join('')}
          ` : `
            ${flatItems.length === 0 ? `<div class="card" style="text-align:center;padding:30px;color:var(--text-2);">暂无此类项目</div>` : `
              <div class="list-card">
                ${flatItems.map(item => {
                  const on = S.cleanupSelected.has(item.id);
                  const prot = isProtected(item);
                  const queued = S.pending.has(item.id);
                  const canPick = !prot && !queued;
                  return `
                    <div class="list-row">
                      <img src="${item.src}" onclick="APP.openPhotoDetail('${item.id}')" style="width:62px;height:62px;border-radius:12px;object-fit:cover;cursor:pointer;flex-shrink:0;" />
                      <div style="flex:1;min-width:0;" onclick="${canPick ? `APP.toggleCleanupItem('${item.id}')` : `APP.openPhotoDetail('${item.id}')`}">
                        <div style="font-size:14px;font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(item.title)}</div>
                        <div style="font-size:12px;color:var(--text-2);margin-top:2px;">${fmtMB(item.bytesMB)} · ${item.date}${item.similarVideoGroup ? ' · 同时属于相似视频' : ''}</div>
                        ${item.blurReason ? `<div style="font-size:11px;color:var(--purple);margin-top:2px;">${escapeHtml(item.blurReason)}</div>` : ''}
                        ${queued ? `<div style="font-size:11px;color:var(--red);font-weight:700;margin-top:2px;">已在待删除清单</div>` : prot ? `<div style="font-size:11px;color:var(--amber);font-weight:600;margin-top:2px;">原件受保护</div>` : ''}
                      </div>
                      <button onclick="APP.toggleCleanupItem('${item.id}')" ${!canPick ? 'disabled' : ''} style="width:32px;height:32px;border-radius:50%;border:2px solid ${on ? 'var(--red)' : 'var(--border-strong)'};background:${on ? 'var(--red-solid)' : 'transparent'};color:#fff;font-weight:800;display:flex;align-items:center;justify-content:center;">
                        ${on ? '✓' : ''}
                      </button>
                    </div>
                  `;
                }).join('')}
              </div>
            `}
          `}
        </div>

        ${kind !== 'emptyAlbums' && flatItems.length > 0 ? `
          <div class="sub-bottom-bar">
            <div style="display:flex;align-items:center;justify-content:space-between;font-size:12px;margin-bottom:8px;">
              <span>本次勾选 <strong>${chosen.length}</strong> 项（${fmtMB(chosenMB)}）</span>
              <span style="color:var(--text-2);">待删除箱原有 ${visiblePendingIds().length} 项不受影响</span>
            </div>
            <div style="display:flex;gap:8px;">
              <button class="btn btn-soft-red" style="flex:1;" ${chosen.length === 0 ? 'disabled' : ''} onclick="APP.openDirectDeleteConfirm()">
                直接删除本次 (${chosen.length})
              </button>
              <button class="btn btn-neutral" style="flex:1;" ${chosen.length === 0 ? 'disabled' : ''} onclick="APP.enqueueCleanupSelected()">
                加入待删除
              </button>
            </div>
          </div>
        ` : ''}
      </div>
    `;
  }

  function buildCollectionSubpage(mode, idOrDate) {
    const items = visibleItems();
    let title = '';
    let list = [];
    let albumObj = null;

    if (mode === 'album') {
      albumObj = S.albums.find(a => a.id === idOrDate);
      title = albumObj ? albumObj.title : '相簿';
      list = items.filter(it => it.albums.includes(idOrDate));
    } else if (mode === 'trip') {
      const tr = S.trips.find(t => t.id === idOrDate);
      title = tr ? tr.title : '行程';
      list = items.filter(it => it.tripId === idOrDate);
    } else if (mode === 'day') {
      title = `${idOrDate} 当天照片`;
      list = items.filter(it => it.date === idOrDate);
    }

    const chosen = [...S.albumDetailSelected].filter(id => list.some(x => x.id === id));

    return `
      <div class="subpage-layer">
        <div class="ios-topbar" style="border-bottom:1px solid var(--border);">
          <div class="topbar-left">
            <button class="icon-pill-btn" onclick="APP.closeSubpage()">${iconSvg('back', 16)}<span>返回</span></button>
            <span class="topbar-title">${escapeHtml(title)}</span>
          </div>
          ${renderTopbarRight()}
        </div>

        <div class="scroll-page no-scrollbar" style="padding-bottom:18px;">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;padding:0 2px;">
            <span style="font-size:13px;color:var(--text-2);">共 ${list.length} 项${mode === 'day' ? '（按时间聚合，含无定位照片）' : ''}</span>
            <div style="display:flex;gap:10px;">
              ${!S.albumDetailPicking ? `
                <button style="font-size:13px;font-weight:700;color:var(--blue);" onclick="APP.startDeckFromIds('${escapeHtml(title)}', ${JSON.stringify(list.map(x => x.id)).replace(/"/g, '&quot;')})">逐张选片</button>
                <button style="font-size:13px;font-weight:700;color:var(--blue);" onclick="APP.toggleAlbumDetailPicking()">选择</button>
              ` : `
                <button style="font-size:13px;font-weight:700;color:var(--blue);" onclick="APP.selectAllAlbumDetail(${JSON.stringify(list.map(x => x.id)).replace(/"/g, '&quot;')})">全选</button>
                <button style="font-size:13px;font-weight:700;color:var(--text-2);" onclick="APP.toggleAlbumDetailPicking()">取消</button>
              `}
            </div>
          </div>

          ${list.length === 0 ? `<div class="card" style="text-align:center;padding:32px;color:var(--text-2);">这里还没有照片</div>` : `
            <div class="photo-grid-3">
              ${list.map(it => {
                const on = S.albumDetailSelected.has(it.id);
                return `
                  <button class="grid-cell" onclick="${S.albumDetailPicking ? `APP.toggleAlbumDetailPick('${it.id}')` : `APP.openPhotoDetail('${it.id}', '${mode === 'album' ? idOrDate : ''}')`}">
                    <img src="${it.src}" />
                    ${S.albumDetailPicking ? `<span class="grid-check ${on ? 'on' : ''}">${on ? '✓' : ''}</span>` : ''}
                    ${it.ocrDiffBadge ? `<span style="position:absolute;bottom:4px;left:4px;right:4px;background:rgba(217,119,6,0.92);color:#fff;font-size:10px;font-weight:700;padding:2px 4px;border-radius:5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(it.ocrDiffBadge)}</span>` : ''}
                  </button>
                `;
              }).join('')}
            </div>
          `}
        </div>

        ${S.albumDetailPicking ? `
          <div class="sub-bottom-bar">
            <div style="display:flex;gap:8px;">
              <button class="btn btn-primary" style="flex:1;" ${chosen.length === 0 ? 'disabled' : ''} onclick="APP.openAlbumPicker(${JSON.stringify(chosen).replace(/"/g, '&quot;')}, 'grid')">
                加入相簿 (${chosen.length})
              </button>
              ${albumObj ? `
                <button class="btn btn-soft-red" style="flex:1;" ${chosen.length === 0 ? 'disabled' : ''} onclick="APP.removeFromAlbum('${albumObj.id}', ${JSON.stringify(chosen).replace(/"/g, '&quot;')})">
                  移出此相簿
                </button>
              ` : `
                <button class="btn btn-neutral" style="flex:1;" ${chosen.length === 0 ? 'disabled' : ''} onclick="APP.enqueueIds(${JSON.stringify(chosen).replace(/"/g, '&quot;')})">
                  加入待删除
                </button>
              `}
            </div>
          </div>
        ` : ''}
      </div>
    `;
  }

  // ---------- MODAL SHEETS ----------
  function renderSheet() {
    const host = document.getElementById('sheet-host');
    if (!S.sheet) {
      host.innerHTML = '';
      return;
    }

    let title = '';
    let body = '';

    if (S.sheet.type === 'pending') {
      const ids = visiblePendingIds();
      const items = ids.map(itemById).filter(Boolean);
      const totalMB = items.reduce((s, i) => s + (i.bytesMB || 0), 0);
      title = `待删除清单（${items.length}）`;
      body = items.length === 0
        ? `<div style="text-align:center;padding:36px 16px;color:var(--text-2);font-size:13px;">待删除为空。所有标记为待删除的照片都会先安全暂存在这里，复核后才会触发系统删除。</div>`
        : `
          <div style="font-size:12px;color:var(--text-2);margin-bottom:10px;">
            合计 ${fmtMB(totalMB)} · 仅在系统确认后移入「最近删除」（30 天内可恢复，空间以系统回收为准）。
          </div>
          <div class="list-card" style="margin-bottom:14px;">
            ${items.map(it => `
              <div class="list-row">
                <img src="${it.src}" style="width:48px;height:48px;border-radius:10px;object-fit:cover;flex-shrink:0;" />
                <div style="flex:1;min-width:0;">
                  <div style="font-size:13.5px;font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(it.title)}</div>
                  <div style="font-size:12px;color:var(--text-2);">${fmtMB(it.bytesMB)} · ${it.date}</div>
                </div>
                <button style="font-size:12px;font-weight:700;color:var(--blue);padding:6px 10px;" onclick="APP.unqueueOne('${it.id}')">撤回</button>
              </div>
            `).join('')}
          </div>
          <button class="btn btn-danger btn-full" onclick="APP.openConfirmDelete(new Set(${JSON.stringify(ids).replace(/"/g, '&quot;')}), 'pending')">
            复核并删除 ${items.length} 项（${fmtMB(totalMB)}）
          </button>
        `;
    } else if (S.sheet.type === 'confirmDelete') {
      const ids = [...S.sheet.ids];
      const items = ids.map(itemById).filter(Boolean);
      const otherPending = S.sheet.source === 'direct'
        ? visiblePendingIds().filter(id => !S.sheet.ids.has(id)).length
        : 0;
      const risks = groupsAtRisk(S.sheet.ids, true);
      title = '确认本次删除范围';
      body = `
        <div class="card" style="margin-bottom:12px;">
          <div style="font-size:14px;font-weight:700;">本次仅提交下方 ${items.length} 项</div>
          <div style="font-size:12px;color:var(--text-2);margin-top:4px;line-height:1.5;">
            ${otherPending > 0 ? `<strong style="color:var(--blue);">待删除清单中先前犹豫的 ${otherPending} 项保留不动，不会被一并删除。</strong><br/>` : ''}
            开启 iCloud 照片时删除会同步到其他设备；移入「最近删除」后实际可用空间由系统回收时机决定。
          </div>
        </div>
        ${risks.length > 0 ? `
          <div class="card" style="margin-bottom:12px;border-color:var(--amber);background:var(--amber-soft);">
            <div style="font-size:13px;font-weight:800;color:var(--amber);">⚠️ 整组清空警告（涉及 ${risks.length} 组）</div>
            <div style="font-size:12px;color:var(--text);margin-top:4px;line-height:1.48;">
              本次选择与待删除清单合并后，将覆盖相似/重复组的<strong>最后一份保留项</strong>，删除后该组将没有任何副本留在图库。
            </div>
          </div>
        ` : ''}
        <div class="list-card" style="margin-bottom:14px;">
          ${items.map(it => `
            <div class="list-row">
              <img src="${it.src}" style="width:44px;height:44px;border-radius:9px;object-fit:cover;" />
              <div style="flex:1;min-width:0;">
                <div style="font-size:13px;font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(it.title)}</div>
                <div style="font-size:11.5px;color:var(--text-2);">${fmtMB(it.bytesMB)} · ${it.date}</div>
              </div>
            </div>
          `).join('')}
        </div>
        <button class="btn btn-danger btn-full" onclick="APP.triggerSystemDeletePrompt()">
          ${risks.length > 0 ? `我已确认整组风险，提交删除 ${items.length} 项` : `提交系统删除（${items.length} 项）`}
        </button>
      `;
    } else if (S.sheet.type === 'albumPicker') {
      const targetIds = S.sheet.ids;
      const single = targetIds.length === 1 ? itemById(targetIds[0]) : null;
      const q = (S.sheet.query || '').trim();
      const editableAlbums = S.albums.filter(a => a.editable && !S.deletedIds.has(a.id));
      const filtered = q ? editableAlbums.filter(a => a.title.toLowerCase().includes(q.toLowerCase())) : editableAlbums;
      const exact = editableAlbums.find(a => a.title === q);
      title = single ? '加入相簿（原图留在图库）' : `将 ${targetIds.length} 项加入相簿`;
      body = `
        <div class="search-box" style="height:42px;margin-bottom:10px;">
          <span style="color:var(--text-3);display:flex;">${iconSvg('search', 15)}</span>
          <input id="album-q" type="text" placeholder="搜索相簿，或直接输入新相簿名" value="${escapeHtml(S.sheet.query || '')}" oninput="APP.setAlbumQuery(this.value)" />
        </div>
        ${exact ? `
          <div style="font-size:12px;color:var(--text-2);margin-bottom:10px;padding:0 2px;">已有同名相簿「${escapeHtml(q)}」，直接点下方即可加入。</div>
        ` : `
          <button onclick="APP.createAlbumAndAdd()" style="width:100%;padding:12px;margin-bottom:10px;border-radius:15px;border:1.5px dashed var(--blue);background:var(--blue-soft);color:var(--blue);font-size:13.5px;font-weight:700;">
            ＋ ${q ? `新建「${escapeHtml(q)}」并加入` : '新建相簿并加入（先在上方输入名称）'}
          </button>
        `}
        ${single ? `
          <div class="card" style="padding:10px 12px;margin-bottom:10px;display:flex;align-items:center;justify-content:space-between;gap:10px;">
            <div>
              <div style="font-size:13px;font-weight:650;">加入后自动下一张</div>
              <div style="font-size:11.5px;color:var(--text-2);">默认关闭，方便一张加入多个相簿</div>
            </div>
            <button class="ios-switch ${S.autoNextAfterAlbum ? 'on' : ''}" onclick="APP.toggleAutoNext()"><span class="ios-switch-knob"></span></button>
          </div>
        ` : ''}
        <div class="list-card">
          ${filtered.length === 0 ? `<div style="padding:18px;text-align:center;color:var(--text-2);font-size:13px;">没有匹配的相簿，点上方「新建」即可创建。</div>` : filtered.map(alb => {
            const inN = targetIds.filter(id => (itemById(id)?.albums || []).includes(alb.id)).length;
            const all = inN === targetIds.length;
            const part = inN > 0 && !all;
            const status = all
              ? (targetIds.length > 1 ? '✓ 已全部加入 · 再点移出' : '✓ 已加入 · 再点移出')
              : part ? `已有 ${inN} 张，点按补齐另 ${targetIds.length - inN} 张` : '点击加入';
            return `
              <button class="list-row" onclick="APP.applyAddToAlbum('${alb.id}')">
                <div class="row-icon" style="background:${all ? 'var(--green-soft)' : 'var(--blue-soft)'};color:${all ? 'var(--green)' : 'var(--blue)'};">${iconSvg('folder', 18)}</div>
                <div style="flex:1;min-width:0;">
                  <div style="font-size:14px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(alb.title)}</div>
                  <div style="font-size:12px;color:${all ? 'var(--green)' : 'var(--text-2)'};margin-top:2px;">${status}</div>
                </div>
                <span style="width:26px;height:26px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:15px;font-weight:800;background:${all ? 'var(--green)' : 'var(--surface-2)'};color:${all ? '#fff' : 'var(--blue)'};">${all ? '✓' : part ? '–' : '+'}</span>
              </button>
            `;
          }).join('')}
        </div>
        <div style="font-size:11.5px;color:var(--text-3);margin-top:10px;padding:0 2px;line-height:1.5;">再点已加入的相簿可移出，原图始终保留在图库；此处的每一步都能在选片页点「撤销」回退。</div>
      `;
    } else if (S.sheet.type === 'photoDetail') {
      const it = itemById(S.sheet.id);
      if (!it) { S.sheet = null; host.innerHTML = ''; return; }
      const sameDayCount = visibleItems().filter(x => x.date === it.date).length;
      const inAlbums = S.albums.filter(a => it.albums.includes(a.id));
      title = it.kind === 'video' ? '视频详情' : '照片详情';
      body = `
        <img src="${it.src}" style="width:100%;height:240px;border-radius:18px;object-fit:${it.kind === 'screenshot' ? 'contain' : 'cover'};background:#0D1016;margin-bottom:12px;" />
        <div style="font-size:16px;font-weight:700;">${escapeHtml(it.title)}</div>
        <div style="font-size:12.5px;color:var(--text-2);margin-top:4px;line-height:1.5;">
          ${it.date} ${it.time || ''} · ${escapeHtml(it.place || '未记录地点')}<br/>
          ${it.filename} · ${it.width}×${it.height} · ${fmtMB(it.bytesMB)}${it.audioTrack ? `<br/>🔊 ${escapeHtml(it.audioTrack)}` : ''}
        </div>
        ${it.ocrDiffBadge ? `<div class="card" style="margin-top:10px;border-color:var(--amber);background:var(--amber-soft);font-size:12px;font-weight:700;color:var(--amber);">⚠️ ${escapeHtml(it.ocrDiffBadge)}</div>` : ''}

        <!-- Find Same-Day Photos (Scenario 2: works even when photos have no GPS!) -->
        <button class="card" style="width:100%;margin-top:12px;display:flex;align-items:center;justify-content:space-between;text-align:left;" onclick="APP.openSameDayFromDetail('${it.date}')">
          <div>
            <div style="font-size:14px;font-weight:700;color:var(--blue);">查看当天全部照片（${it.date}）</div>
            <div style="font-size:12px;color:var(--text-2);margin-top:2px;">共 ${sameDayCount} 项 · 按拍摄时间找回同日合影（不依赖地点）</div>
          </div>
          <span style="color:var(--blue);">${iconSvg('chevron', 18)}</span>
        </button>

        <!-- Album Membership Management -->
        <div class="card" style="margin-top:10px;">
          <div style="display:flex;align-items:center;justify-content:space-between;">
            <strong style="font-size:14px;">所在相簿</strong>
            <button class="btn btn-primary" style="min-height:34px;font-size:12px;padding:0 12px;" onclick="APP.openAlbumPicker(['${it.id}'], 'detail')">+ 加入相簿</button>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:10px;">
            ${inAlbums.length === 0 ? `<span style="font-size:12px;color:var(--text-2);">尚未加入任何自建相簿</span>` : inAlbums.map(a => `
              <span class="tag-pill" style="background:var(--blue-soft);color:var(--text);padding:5px 10px;font-size:12px;">📁 ${escapeHtml(a.title)}</span>
            `).join('')}
          </div>
          ${S.sheet.contextAlbumId && it.albums.includes(S.sheet.contextAlbumId) ? `
            <button style="margin-top:10px;font-size:13px;font-weight:700;color:var(--red);" onclick="APP.removeFromAlbum('${S.sheet.contextAlbumId}', ['${it.id}'])">
              从「${escapeHtml(S.albums.find(a => a.id === S.sheet.contextAlbumId)?.title || '')}」移出（保留原图）
            </button>
          ` : ''}
        </div>

        <div style="display:flex;gap:8px;margin-top:12px;">
          <button class="btn btn-neutral" style="flex:1;" onclick="APP.toggleFavorite('${it.id}')">${it.favorite ? '♥ 已收藏保护' : '♡ 收藏并保护'}</button>
          <button class="btn btn-soft-red" style="flex:1;" ${isProtected(it) ? 'disabled' : ''} onclick="APP.enqueueIds(['${it.id}']);APP.closeSheet();">${S.pending.has(it.id) ? '已在待删除' : '加入待删除'}</button>
        </div>
        <button class="btn btn-soft-blue btn-full" style="margin-top:8px;" onclick="APP.shareItem('${it.id}')">分享这张</button>
      `;
    } else if (S.sheet.type === 'goal') {
      title = '按目标腾出本机空间';
      body = `
        <div style="font-size:12.5px;color:var(--text-2);line-height:1.55;margin-bottom:12px;">
          仅统计本机可读原件，不包含 iCloud 云端占位项。移入系统「最近删除」后需清空才会立即腾出设备空间。
        </div>
        <div class="list-card">
          <button class="list-row" onclick="APP.closeSheet();APP.switchTab('compress');">
            <div class="row-icon" style="background:var(--blue-soft);">🎬</div>
            <div style="flex:1;"><div style="font-size:14px;font-weight:700;">压缩大视频（预计省 460+ MB）</div><div style="font-size:12px;color:var(--text-2);">保留原音轨 · 先免费试压再决定</div></div>
            <span>${iconSvg('chevron', 16)}</span>
          </button>
          <button class="list-row" onclick="APP.closeSheet();APP.openCleanupCategory('dup');">
            <div class="row-icon" style="background:var(--green-soft);">⧉</div>
            <div style="flex:1;"><div style="font-size:14px;font-weight:700;">清理完全重复项</div><div style="font-size:12px;color:var(--text-2);">零风险，保留画质最佳原件</div></div>
            <span>${iconSvg('chevron', 16)}</span>
          </button>
          <button class="list-row" onclick="APP.closeSheet();APP.openCleanupCategory('screenshots');">
            <div class="row-icon" style="background:var(--purple-soft);">📱</div>
            <div style="flex:1;"><div style="font-size:14px;font-weight:700;">审核屏幕截图</div><div style="font-size:12px;color:var(--text-2);">保留重要票据与车票线索</div></div>
            <span>${iconSvg('chevron', 16)}</span>
          </button>
        </div>
      `;
    } else if (S.sheet.type === 'spaceExplain') {
      title = '空间与估算口径说明';
      body = `
        <div style="font-size:13px;color:var(--text-2);line-height:1.65;">
          <p style="margin-top:0;"><strong style="color:var(--text);">1. 设备可用空间</strong>：读取 iOS 卷宗可用容量；系统缓存与「最近删除」（保留 30 天）仍可能占用存储，不承诺删除瞬间立刻增长。</p>
          <p><strong style="color:var(--text);">2. 本机去重预计可清</strong>：仅汇总重复项、相似照片建议项与待删除清单的<strong>唯一文件并集</strong>，自动排除收藏/备注受保护项、iCloud 未下载项及大小未知项，绝不把大视频/截图/相似重叠相加。</p>
          <p style="margin-bottom:0;"><strong style="color:var(--text);">3. 增量检查</strong>：退出重启后自动复用历史检查状态，仅增量核对新增与修改项。</p>
        </div>
      `;
    } else if (S.sheet.type === 'pro') {
      title = '收好 Pro · 透明买断，拒绝周订套路';
      body = `
        <div class="card" style="text-align:center;background:var(--blue-soft);border-color:var(--blue);margin-bottom:12px;">
          <div style="font-size:20px;font-weight:800;color:var(--blue);">¥48 一次买断（永久可用）</div>
          <div style="font-size:12px;color:var(--text-2);margin-top:4px;">无自动续费 · 无插屏广告 · 100% 本机处理</div>
        </div>
        <div style="font-size:13px;line-height:1.7;color:var(--text-2);margin-bottom:14px;">
          ✓ 找图、选片、相簿归档、重复与相似清理、<strong>6 秒视频试压全部免费</strong><br/>
          ✓ Pro 解锁：无限次大视频 / 大照片 / 实况批量另存副本与进阶压缩预设
        </div>
        <button class="btn btn-primary btn-full" onclick="APP.togglePro();APP.closeSheet();">模拟解锁 Pro 并继续当前任务</button>
      `;
    }

    host.innerHTML = `
      <div class="sheet-backdrop" onclick="APP.closeSheet()">
        <div class="sheet-panel" onclick="event.stopPropagation()">
          <div class="sheet-header">
            <strong style="font-size:15px;">${escapeHtml(title)}</strong>
            <button style="font-size:14px;font-weight:700;color:var(--blue);padding:4px 6px;" onclick="APP.closeSheet()">完成</button>
          </div>
          <div class="sheet-body no-scrollbar">${body}</div>
        </div>
      </div>
    `;
  }

  function renderAlert() {
    const host = document.getElementById('alert-host');
    if (!S.alert) {
      host.innerHTML = '';
      return;
    }
    const a = S.alert;
    host.innerHTML = `
      <div class="alert-backdrop">
        <div class="ios-alert">
          <div class="ios-alert-body">
            <div class="ios-alert-title">${escapeHtml(a.title)}</div>
            <div class="ios-alert-msg">${escapeHtml(a.message)}</div>
          </div>
          ${a.buttons.map((b, idx) => `
            <button class="ios-alert-btn ${b.danger ? 'danger' : ''}" onclick="APP.handleAlertBtn(${idx})">${escapeHtml(b.label)}</button>
          `).join('')}
        </div>
      </div>
    `;
  }

  // ---------- 1:1 Pointer Drag Physics (Tab 2 Deck) ----------
  function bindDeckGestures() {
    const card = document.getElementById('deck-active-card');
    const nextCard = document.getElementById('deck-next-card');
    const stamp = document.getElementById('deck-stamp');
    if (!card || !S.deck) return;

    const list = deckItems();
    const cur = list[S.deck.cursor];
    if (!cur) return;

    const prot = isProtected(cur);
    const triage = S.gestureMode === 'triage';
    let sx = 0, sy = 0, dragging = false, moved = false, axis = null;

    card.onpointerdown = (e) => {
      if (e.target.closest('button')) return;
      dragging = true;
      moved = false;
      axis = null;
      sx = e.clientX;
      sy = e.clientY;
      card.style.transition = 'none';
      card.setPointerCapture(e.pointerId);
    };

    card.onpointermove = (e) => {
      if (!dragging) return;
      const dx = e.clientX - sx;
      const dy = e.clientY - sy;
      if (!axis) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 6) return;
        axis = Math.abs(dx) >= Math.abs(dy) ? 'h' : 'v';
      }
      moved = true;

      if (axis === 'h') {
        const blocking = triage && dx < 0 && prot;
        const x = blocking ? dx * 0.2 : dx;
        const rot = triage ? x * 0.032 : x * 0.015;
        card.style.transform = `translate3d(${x}px, 0, 0) rotate(${rot}deg)`;
        if (nextCard) {
          const p = Math.min(1, Math.abs(dx) / 110);
          nextCard.style.transform = `scale(${0.95 + p * 0.05})`;
          nextCard.style.opacity = `${0.72 + p * 0.28}`;
        }
        if (triage && Math.abs(dx) > 16) {
          stamp.style.opacity = Math.min(1, (Math.abs(dx) - 16) / 68);
          if (dx < 0) {
            stamp.style.background = prot ? '#48484A' : '#D62335';
            stamp.textContent = prot ? '🛡 原件受保护' : '🗑 加入待删除';
          } else {
            stamp.style.background = '#168E48';
            stamp.textContent = '✓ 保留 · 下一张';
          }
        } else {
          stamp.style.opacity = 0;
        }
      } else {
        // Vertical axis: Down -> album picker; Up -> Full Deck Grid (triage) or Queue Delete (browse)
        const up = dy < 0;
        const blocking = !triage && up && prot;
        const factor = up ? (triage ? 0.38 : (blocking ? 0.18 : 0.92)) : 0.40;
        const y = dy * factor;
        const sc = up && !triage ? Math.max(0.92, 1 - Math.abs(dy) / 1200) : 1;
        card.style.transform = `translate3d(0, ${y}px, 0) scale(${sc})`;
        if (Math.abs(dy) > 16) {
          stamp.style.opacity = Math.min(1, (Math.abs(dy) - 16) / 56);
          if (!up) {
            stamp.style.background = '#007AFF';
            stamp.textContent = '📁 松手加入相簿';
          } else if (triage) {
            stamp.style.background = '#524ED8';
            stamp.textContent = '▦ 松手展开当前网格';
          } else {
            stamp.style.background = prot ? '#48484A' : '#D62335';
            stamp.textContent = prot ? '🛡 原件受保护' : '🗑 加入待删除';
          }
        } else {
          stamp.style.opacity = 0;
        }
      }
    };

    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      const dx = e.clientX - sx;
      const dy = e.clientY - sy;

      if (!moved) {
        APP.openPhotoDetail(cur.id);
        return;
      }

      const wTh = Math.max(66, card.clientWidth * 0.24);
      const hTh = 58;

      if (axis === 'h' && Math.abs(dx) >= wTh) {
        if (triage) {
          if (dx < 0) {
            if (prot || S.deck.currentJoins.size > 0) {
              springBack();
              APP.deckAction('queue');
              return;
            }
            flyOut(-card.clientWidth * 1.2, 0, -10, () => APP.deckAction('queue'));
          } else {
            flyOut(card.clientWidth * 1.2, 0, 10, () => APP.deckAction('keep'));
          }
        } else {
          // Browse mode: left swipe = next, right swipe = prev
          springBack();
          if (dx < 0) APP.jumpDeckTo(Math.min(list.length - 1, S.deck.cursor + 1));
          else APP.jumpDeckTo(Math.max(0, S.deck.cursor - 1));
        }
        return;
      }

      if (axis === 'v' && Math.abs(dy) >= hTh) {
        if (dy > 0) {
          springBack();
          APP.openAlbumPicker([cur.id], 'deck');
        } else if (triage) {
          springBack();
          APP.openDeckGridSheet();
        } else {
          if (prot || S.deck.currentJoins.size > 0) {
            springBack();
            APP.deckAction('queue');
            return;
          }
          flyOut(0, -card.clientHeight * 1.05, 0, () => APP.deckAction('queue'));
        }
        return;
      }

      springBack();
    };

    function springBack() {
      card.style.transition = 'transform 0.22s cubic-bezier(0.22, 1, 0.36, 1)';
      card.style.transform = 'translate3d(0,0,0) rotate(0deg) scale(1)';
      stamp.style.opacity = 0;
      if (nextCard) {
        nextCard.style.transform = 'scale(0.95)';
        nextCard.style.opacity = '0.72';
      }
    }

    function flyOut(tx, ty, rot, cb) {
      card.style.transition = 'transform 0.19s ease-out, opacity 0.19s ease-out';
      card.style.transform = `translate3d(${tx}px, ${ty}px, 0) rotate(${rot}deg)`;
      card.style.opacity = '0.25';
      setTimeout(cb, 185);
    }

    card.onpointerup = endDrag;
    card.onpointercancel = endDrag;
  }

  // ---------- Split Compare Drag Physics (Tab 3 Compress) ----------
  function bindCompareSlider() {
    const box = document.getElementById('compare-box');
    const right = document.getElementById('compare-right');
    const handle = document.getElementById('compare-handle');
    if (!box || !right || !handle) return;

    let active = false;
    const update = (clientX) => {
      const rect = box.getBoundingClientRect();
      const r = Math.max(0.08, Math.min(0.92, (clientX - rect.left) / rect.width));
      S.compressSplit = r;
      const pct = Math.round(r * 100);
      right.style.clipPath = `inset(0 0 0 ${pct}%)`;
      handle.style.left = pct + '%';
    };

    box.onpointerdown = (e) => {
      active = true;
      box.setPointerCapture(e.pointerId);
      update(e.clientX);
    };
    box.onpointermove = (e) => { if (active) update(e.clientX); };
    box.onpointerup = () => { active = false; };
    box.onpointercancel = () => { active = false; };
  }

  // ---------- Master Render ----------
  function renderDesktopPanelSync() {
    const map = [
      ['btn-theme', S.dark, S.dark ? '外观：深色' : '外观：浅色'],
      ['btn-size', S.seMode, S.seMode ? 'SE 小屏 (375×667)' : '标准屏 (393×844)'],
      ['btn-pure', S.pureWindow, '纯净应用窗口'],
      ['btn-gesture-mode', S.gestureMode === 'browse', S.gestureMode === 'triage' ? '手势：左删右留' : '手势：左右翻页'],
      ['sim-limited', S.limitedAccess, null],
      ['sim-revisit', S.revisitApplied, null],
      ['sim-lowdisk', S.lowDisk, null],
      ['sim-pro', S.isPro, S.isPro ? 'Pro：已解锁' : 'Pro：免费版']
    ];
    map.forEach(([id, on, text]) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.classList.toggle('active', !!on);
      if (text) el.textContent = text;
    });
  }

  function render() {
    document.documentElement.classList.toggle('dark', S.dark);
    document.querySelectorAll('meta[name="theme-color"]').forEach(m => m.setAttribute('content', S.dark ? '#000000' : '#F5F4F0'));
    document.getElementById('phone-bezel').classList.toggle('se-mode', S.seMode);
    document.body.classList.toggle('pure-window', S.pureWindow);

    renderTopBar();
    renderTabBar();

    const main = document.getElementById('app-main');
    if (S.tab === 'cleanup') main.innerHTML = renderCleanupTab();
    else if (S.tab === 'review') main.innerHTML = renderReviewTab();
    else if (S.tab === 'compress') main.innerHTML = renderCompressTab();
    else if (S.tab === 'me') main.innerHTML = renderMeTab();

    renderSubpage();
    renderSheet();
    renderAlert();
    renderDesktopPanelSync();

    if (S.tab === 'review' && S.deck) {
      bindDeckGestures();
      const activeThumb = document.querySelector('#filmstrip-scroll .film-item.active');
      if (activeThumb) activeThumb.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }
    if (S.subpage && S.subpage.type === 'compressSetup' && S.compressTrialActive) {
      bindCompareSlider();
    }
  }

  // ---------- Public Interactive Actions ----------
  window.APP = {
    toast,

    switchTab(tab) {
      S.tab = tab;
      S.subpage = null;
      render();
    },

    toggleTheme() {
      S.dark = !S.dark;
      try { localStorage.setItem('phototuck_theme', S.dark ? 'dark' : 'light'); } catch (e) {}
      render();
      toast(S.dark ? '已切换为深色模式' : '已切换为浅色模式');
    },

    toggleSE() {
      S.seMode = !S.seMode;
      render();
    },

    togglePureWindow() {
      S.pureWindow = !S.pureWindow;
      render();
    },

    toggleGestureMode() {
      S.gestureMode = S.gestureMode === 'triage' ? 'browse' : 'triage';
      toast(S.gestureMode === 'triage' ? '已切换：左删右留 + 胶片条自由翻' : '已切换：左右翻页 + 上滑待删');
      render();
    },

    toggleLimited() {
      S.limitedAccess = !S.limitedAccess;
      S.subpage = null;
      S.deck = null;
      toast(S.limitedAccess ? '已切换为有限照片授权（仅 6 项可见）' : '已恢复全部照片访问范围');
      render();
    },

    toggleLowDisk() {
      S.lowDisk = !S.lowDisk;
      toast(S.lowDisk ? '已模拟剩余空间紧张（0.35 GB）' : '已恢复正常可用空间（18.4 GB）');
      render();
    },

    togglePro() {
      S.isPro = !S.isPro;
      toast(S.isPro ? '已解锁收好 Pro（模拟状态）' : '已切回免费版');
      render();
    },

    simulateRestart() {
      clearInterval(scanInterval);
      S.tab = 'cleanup';
      S.subpage = null;
      S.scanning = true;
      S.scanReused = Math.max(4, visibleItems().length - 4);
      S.scanPercent = 72;
      render();
      toast('模拟重启：已复用历史检查，正增量核对变化项');
      scanInterval = setInterval(() => {
        S.scanPercent = Math.min(100, S.scanPercent + 7);
        if (S.scanPercent >= 100) {
          S.scanning = false;
          clearInterval(scanInterval);
          toast('增量检查完成（无重复重扫）');
        }
        render();
      }, 420);
    },

    simulateRevisit() {
      if (S.revisitApplied) {
        toast('已模拟过 3 天后回访，请点「2026年12月」查看 +1 新增');
        S.tab = 'review';
        S.deck = null;
        render();
        return;
      }
      // Snapshot 2026-12 as done if not yet
      const decIds = S.items.filter(i => i.month === '2026-12' && !S.deletedIds.has(i.id)).map(i => i.id);
      if (!S.monthDone['2026-12']) {
        S.monthDone['2026-12'] = { done: true, snapshotIds: [...decIds] };
      }
      // Remove 1 old item and add 1 new item -> total count stays IDENTICAL!
      S.deletedIds.add('m-portrait-4');
      S.items.unshift(clone(window.PHOTOTUCK_SEED.revisitNewItem));
      S.revisitApplied = true;
      S.tab = 'review';
      S.deck = null;
      S.subpage = null;
      render();
      toast('已模拟 3 天后（+1 新增、-1 移走，总数未变）');
    },

    resetAll() {
      clearInterval(scanInterval);
      S = createInitialState();
      render();
      toast('已重置全部虚构样片与状态');
    },

    // Search
    setSearch(q) {
      S.searchQuery = q;
      render();
      const inp = document.getElementById('global-search-input');
      if (inp && document.activeElement !== inp && q) {
        inp.focus();
        inp.setSelectionRange(q.length, q.length);
      }
    },

    // Cleanup category subpage
    openCleanupCategory(kind) {
      S.cleanupSelected = new Set();
      const st = computeCleanupStats();
      // Smart preselect ONLY for dup & similarPhoto (NEVER auto-preselect similarScreenshot or similarVideo!)
      if (kind === 'dup' || kind === 'similarPhoto') {
        (st.groups[kind] || []).forEach(g => {
          const keep = g.find(x => isProtected(x)) || g.find(x => x.recommendedKeep) || g[0];
          g.forEach(x => {
            if (x.id !== keep.id && !isProtected(x) && !S.pending.has(x.id)) S.cleanupSelected.add(x.id);
          });
        });
      }
      S.subpage = { type: 'cleanupCat', kind };
      render();
    },

    closeSubpage() {
      const from = S.subpage && S.subpage.from;
      S.subpage = from === 'library' ? { type: 'library' } : null;
      S.albumDetailPicking = false;
      S.albumDetailSelected = new Set();
      render();
    },

    toggleCleanupItem(id) {
      if (S.cleanupSelected.has(id)) S.cleanupSelected.delete(id);
      else S.cleanupSelected.add(id);
      render();
    },

    toggleGroupAll(kind, groupIdx) {
      const st = computeCleanupStats();
      const g = (st.groups[kind] || [])[groupIdx] || [];
      const avail = g.filter(x => !isProtected(x) && !S.pending.has(x.id));
      const allOn = avail.every(x => S.cleanupSelected.has(x.id));
      avail.forEach(x => {
        if (allOn) S.cleanupSelected.delete(x.id);
        else S.cleanupSelected.add(x.id);
      });
      render();
    },

    enqueueCleanupSelected() {
      const ids = [...S.cleanupSelected];
      if (!ids.length) return;
      ids.forEach(id => S.pending.add(id));
      S.cleanupSelected.clear();
      render();
      pulsePending();
      toast(`已加入待删除 · ${ids.length} 项`);
    },

    openDirectDeleteConfirm() {
      if (S.cleanupSelected.size === 0) return;
      S.sheet = { type: 'confirmDelete', ids: new Set(S.cleanupSelected), source: 'direct' };
      render();
    },

    openConfirmDelete(idSet, source) {
      S.sheet = { type: 'confirmDelete', ids: new Set(idSet), source };
      render();
    },

    triggerSystemDeletePrompt() {
      if (!S.sheet || S.sheet.type !== 'confirmDelete') return;
      const count = S.sheet.ids.size;
      S.alert = {
        title: `允许“收好相册”删除这 ${count} 张照片吗？`,
        message: '这些项目将被移入系统「最近删除」，30 天内可恢复。你可以测试系统拒绝时的保护效果。',
        buttons: [
          {
            label: `允许删除 ${count} 项`,
            danger: true,
            action: () => {
              const ids = [...S.sheet.ids];
              ids.forEach(id => {
                S.deletedIds.add(id);
                S.pending.delete(id);
                S.cleanupSelected.delete(id);
              });
              S.alert = null;
              S.sheet = null;
              render();
              toast(`已移入系统最近删除（${ids.length} 项），其余待删项完好不动`);
            }
          },
          {
            label: '模拟系统拒绝 / 取消',
            danger: false,
            action: () => {
              S.alert = null;
              render();
              toast('系统已取消本次删除，所有文件与选择均保留未变');
            }
          }
        ]
      };
      render();
    },

    handleAlertBtn(idx) {
      if (!S.alert || !S.alert.buttons[idx]) return;
      S.alert.buttons[idx].action();
    },

    removeEmptyAlbum(id) {
      S.deletedIds.add(id);
      render();
      toast('已移除空相簿（未删除任何照片）');
    },

    // Pending Sheet
    openPendingSheet() {
      S.sheet = { type: 'pending' };
      render();
    },

    unqueueOne(id) {
      S.pending.delete(id);
      render();
      toast('已从待删除撤回');
    },

    enqueueIds(ids) {
      let added = 0;
      ids.forEach(id => {
        const it = itemById(id);
        if (it && !isProtected(it)) {
          S.pending.add(id);
          added++;
        }
      });
      S.albumDetailPicking = false;
      S.albumDetailSelected.clear();
      render();
      if (added > 0) {
        pulsePending();
        toast(`已加入待删除 · ${added} 项`);
      } else {
        toast('所选项目受保护，无法加入待删除');
      }
    },

    // Review Deck
    startDeck(key, title) {
      const items = visibleItems();
      let pool = [];
      let startCursor = 0;
      if (key === 'onthisday') pool = items.filter(i => i.date.endsWith('-12-24'));
      else if (key === 'random') pool = [...items].sort(() => 0.5 - Math.random()).slice(0, 10);
      else if (key === 'size') pool = [...items].sort((a, b) => (b.bytesMB || 0) - (a.bytesMB || 0));
      else if (key.startsWith('trip-')) pool = items.filter(i => i.tripId === key);
      else if (key.startsWith('month:')) {
        const m = key.slice(6);
        pool = items.filter(i => i.month === m);
        // If there's a newly added item after marking done, jump straight to it!
        const newIdx = pool.findIndex(i => i.isNewSinceDone);
        if (newIdx >= 0) startCursor = newIdx;
      }

      const ids = pool.filter(i => !S.pending.has(i.id)).map(i => i.id);
      S.deck = {
        key,
        title,
        filterType: 'all',
        itemIds: ids,
        cursor: startCursor,
        keptIds: [],
        steps: [],
        currentJoins: new Set()
      };
      S.tab = 'review';
      S.subpage = null;
      saveDeckResume();
      render();
      if (startCursor === 0 && pool[0]?.isNewSinceDone) {
        toast('已直接定位到本月新增的 1 张照片');
      }
    },

    startDeckFromIds(title, ids) {
      S.deck = {
        key: 'custom:' + title,
        title,
        filterType: 'all',
        itemIds: ids.filter(id => !S.pending.has(id)),
        cursor: 0,
        keptIds: [],
        steps: [],
        currentJoins: new Set()
      };
      S.tab = 'review';
      S.subpage = null;
      saveDeckResume();
      render();
    },

    resumeLastDeck() {
      if (!S.lastResume) return;
      APP.startDeck(S.lastResume.key, S.lastResume.title);
      const list = deckItems();
      const idx = list.findIndex(x => x.id === S.lastResume.itemId);
      if (idx >= 0) S.deck.cursor = idx;
      render();
    },

    exitDeck() {
      saveDeckResume();
      S.deck = null;
      render();
    },

    jumpDeckTo(idx) {
      if (!S.deck) return;
      const list = deckItems();
      if (idx < 0 || idx >= list.length) return;
      S.deck.cursor = idx;
      S.deck.atEnd = false;
      S.deck.currentJoins = new Set();
      saveDeckResume();
      render();
    },

    toggleDeckScreenshotFilter() {
      if (!S.deck) return;
      S.deck.filterType = S.deck.filterType === 'screenshot' ? 'all' : 'screenshot';
      S.deck.cursor = 0;
      render();
    },

    setDeckFilter(f) {
      if (!S.deck) return;
      S.deck.filterType = f;
      S.deck.cursor = 0;
      render();
    },

    markMonthDone(monthKey) {
      const decIds = visibleItems().filter(i => i.month === monthKey).map(i => i.id);
      S.monthDone[monthKey] = { done: true, snapshotIds: decIds };
      // Clear isNewSinceDone flag after user marks done again
      S.items.forEach(it => { if (it.month === monthKey) it.isNewSinceDone = false; });
      S.deck = null;
      S.lastResume = null;
      render();
      S.tab = 'review';
      toast(`✓ ${monthKey.replace('-', '年')}月 已告一段落 · 以后只提示新增照片`);
    },

    deckAction(type) {
      if (!S.deck) return;
      const list = deckItems();
      const cur = list[S.deck.cursor];
      if (!cur) return;

      if (type === 'keep') {
        if (!S.deck.keptIds.includes(cur.id)) S.deck.keptIds.push(cur.id);
        if (S.deck.currentJoins.size === 0) {
          S.deck.steps.push({
            type: 'keep',
            photoId: cur.id,
            prevCursor: S.deck.cursor,
            summary: '已保留跳过',
            undoLabel: '返回上一张'
          });
        }
        if (S.deck.cursor < list.length - 1) S.deck.cursor += 1;
        else S.deck.atEnd = true;
        S.deck.currentJoins = new Set();
        saveDeckResume();
        render();
        return;
      }

      if (type === 'queue') {
        if (isProtected(cur)) {
          toast(cur.favorite ? '已收藏照片受保护，无法加入待删除' : '带备注原件受保护，无法加入待删除');
          return;
        }
        if (S.deck.currentJoins.size > 0) {
          S.alert = {
            title: '这张刚加入了相簿',
            message: '加入待删除前将先撤销刚才新增的相簿归属（保留照片原有相簿）。要继续吗？',
            buttons: [
              {
                label: '撤销刚加入并移入待删除',
                danger: true,
                action: () => {
                  S.deck.currentJoins.forEach(albId => {
                    cur.albums = cur.albums.filter(a => a !== albId);
                  });
                  S.deck.steps = S.deck.steps.filter(st => !(st.photoId === cur.id && st.type === 'join'));
                  S.deck.currentJoins = new Set();
                  S.alert = null;
                  commitDeckQueue(cur);
                }
              },
              {
                label: '取消，留在当前张',
                danger: false,
                action: () => { S.alert = null; render(); }
              }
            ]
          };
          render();
          return;
        }
        commitDeckQueue(cur);
      }
    },

    undoDeckStep() {
      if (!S.deck || S.deck.steps.length === 0) return;
      const step = S.deck.steps.pop();
      S.deck.atEnd = false;
      if (step.type === 'queue') {
        S.pending.delete(step.photoId);
        const list = deckItems();
        const idx = list.findIndex(x => x.id === step.photoId);
        if (idx >= 0) S.deck.cursor = idx;
        toast('已撤销待删除，回到原图');
      } else if (step.type === 'keep') {
        const list = deckItems();
        const idx = list.findIndex(x => x.id === step.photoId);
        if (idx >= 0) S.deck.cursor = idx;
        S.deck.keptIds = S.deck.keptIds.filter(id => id !== step.photoId);
        toast('已返回上一张');
      } else if (step.type === 'leave') {
        (step.photoIds || [step.photoId]).forEach(pid => {
          const it = itemById(pid);
          if (it && !it.albums.includes(step.albumId)) it.albums.push(step.albumId);
        });
        const list = deckItems();
        const idx = list.findIndex(x => x.id === step.photoId);
        if (idx >= 0) S.deck.cursor = idx;
        toast(`已撤销移出「${step.albumTitle}」`);
      } else if (step.type === 'join') {
        const targetIds = step.photoIds || [step.photoId];
        targetIds.forEach(pid => {
          const it = itemById(pid);
          if (it) it.albums = it.albums.filter(a => a !== step.albumId);
        });
        S.deck.currentJoins.delete(step.albumId);
        const list = deckItems();
        const idx = list.findIndex(x => x.id === step.photoId);
        if (idx >= 0) S.deck.cursor = idx;
        toast(`已撤销本次新增加入「${step.albumTitle}」（${targetIds.length} 项，原有相簿与原件完好）`);
      }
      saveDeckResume();
      render();
    },

    openDeckGridSheet() {
      if (!S.deck) return;
      S.subpage = { type: 'deckGrid', picking: false, batch: [] };
      render();
    },

    toggleDeckGridPicking() {
      if (!S.subpage || S.subpage.type !== 'deckGrid') return;
      S.subpage.picking = !S.subpage.picking;
      S.subpage.batch = [];
      render();
    },

    toggleDeckGridPick(id) {
      if (!S.subpage || S.subpage.type !== 'deckGrid') return;
      const idx = S.subpage.batch.indexOf(id);
      if (idx >= 0) S.subpage.batch.splice(idx, 1);
      else S.subpage.batch.push(id);
      render();
    },

    jumpFromDeckGrid(idx) {
      S.subpage = null;
      APP.jumpDeckTo(idx);
      toast(`已定位到第 ${idx + 1} 张，继续选片`);
    },

    deckGridBatchQueue() {
      if (!S.subpage || S.subpage.type !== 'deckGrid') return;
      const ids = [...S.subpage.batch];
      let cnt = 0;
      ids.forEach(id => {
        const it = itemById(id);
        if (it && !isProtected(it)) {
          S.pending.add(id);
          cnt++;
        }
      });
      S.subpage = null;
      render();
      pulsePending();
      toast(`已批量加入待删除 · ${cnt} 项`);
    },

    deckGridBatchKeep() {
      if (!S.subpage || S.subpage.type !== 'deckGrid' || !S.deck) return;
      S.subpage.batch.forEach(id => {
        if (!S.deck.keptIds.includes(id)) S.deck.keptIds.push(id);
      });
      const n = S.subpage.batch.length;
      S.subpage.batch = [];
      S.subpage.picking = false;
      render();
      toast(`已标记保留 ${n} 项`);
    },

    deckGridBatchAlbum() {
      if (!S.subpage || S.subpage.type !== 'deckGrid' || S.subpage.batch.length === 0) return;
      S.sheet = { type: 'albumPicker', ids: [...S.subpage.batch], origin: 'deck', query: '' };
      render();
    },
    deckGridShare() {
      if (!S.subpage || S.subpage.type !== 'deckGrid' || S.subpage.batch.length === 0) return;
      APP.doShare(`${S.subpage.batch.length} 项照片`);
    },

    // Album picker & membership
    openAlbumPicker(ids, origin) {
      S.sheet = { type: 'albumPicker', ids, origin, query: '' };
      render();
    },
    setAlbumQuery(v) {
      if (!S.sheet || S.sheet.type !== 'albumPicker') return;
      S.sheet.query = v;
      render();
      const inp = document.getElementById('album-q');
      if (inp) {
        inp.focus();
        if (inp.setSelectionRange) inp.setSelectionRange(v.length, v.length);
      }
    },

    toggleAutoNext() {
      S.autoNextAfterAlbum = !S.autoNextAfterAlbum;
      render();
    },

    applyAddToAlbum(albumId) {
      if (!S.sheet || S.sheet.type !== 'albumPicker') return;
      const alb = S.albums.find(a => a.id === albumId);
      if (!alb) return;
      const ids = S.sheet.ids;
      const inIds = ids.filter(id => (itemById(id)?.albums || []).includes(albumId));
      const origin = S.sheet.origin;

      // Toggle semantics: everything already inside -> remove (lossless); otherwise add the missing ones.
      if (inIds.length === ids.length) {
        ids.forEach(id => {
          const it = itemById(id);
          if (it) it.albums = it.albums.filter(a => a !== albumId);
        });
        if (origin === 'deck' && S.deck) {
          S.deck.currentJoins.delete(albumId);
          S.deck.steps.push({
            type: 'leave',
            photoId: ids[0],
            photoIds: [...ids],
            albumId,
            albumTitle: alb.title,
            summary: `已从「${alb.title}」移出`,
            undoLabel: '撤销移出'
          });
        }
        render();
        toast(`已从「${alb.title}」移出 ${ids.length} 项，原图仍保留在图库`);
        return;
      }

      const newlyAddedIds = [];
      ids.forEach(id => {
        const it = itemById(id);
        if (it && !it.albums.includes(albumId)) {
          it.albums.push(albumId);
          newlyAddedIds.push(id);
        }
      });
      alb.empty = false;
      const skipped = ids.length - newlyAddedIds.length;
      if (origin === 'deck' && S.deck) {
        S.deck.currentJoins.add(albumId);
        S.deck.steps.push({
          type: 'join',
          photoId: newlyAddedIds[0],
          photoIds: newlyAddedIds,
          albumId,
          albumTitle: alb.title,
          summary: newlyAddedIds.length > 1 ? `已将 ${newlyAddedIds.length} 张加入「${alb.title}」` : `已加入「${alb.title}」`,
          undoLabel: '撤销本次加入'
        });
      }
      S.albumDetailPicking = false;
      S.albumDetailSelected.clear();

      if (origin === 'deck' && S.autoNextAfterAlbum && ids.length === 1) {
        S.sheet = null;
        const list = deckItems();
        if (S.deck && S.deck.cursor < list.length - 1) S.deck.cursor += 1;
        if (S.deck) S.deck.currentJoins = new Set();
        saveDeckResume();
        toast(`✓ 已加入「${alb.title}」并翻到下一张`);
      } else {
        toast(skipped > 0
          ? `✓ 新增 ${newlyAddedIds.length} 项加入「${alb.title}」，${skipped} 项原已在内（再点可移出）`
          : `✓ 已加入「${alb.title}」（再点可移出，原图保留）`);
      }
      render();
    },

    createAlbumAndAdd() {
      if (!S.sheet || S.sheet.type !== 'albumPicker') return;
      const q = (S.sheet.query || '').trim();
      if (!q) {
        const inp = document.getElementById('album-q');
        if (inp) inp.focus();
        toast('先在上方输入相簿名称，再点新建');
        return;
      }
      let alb = S.albums.find(a => a.title === q && !S.deletedIds.has(a.id));
      if (!alb) {
        alb = { id: 'alb-new-' + (S.albums.length + 1) + '-' + Math.floor(Math.random() * 1000), title: q, color: '#007AFF', editable: true, canRemove: true, empty: true };
        S.albums.unshift(alb);
      }
      S.sheet.query = '';
      APP.applyAddToAlbum(alb.id);
    },

    promptCreateAlbum() {
      let name = '';
      if (typeof window.prompt === 'function') name = (window.prompt('新相簿名称', '') || '').trim();
      if (!name) name = '旅行精选 ' + (S.albums.length + 1);
      const newAlb = { id: 'alb-new-' + (S.albums.length + 1) + '-' + Math.floor(Math.random() * 1000), title: name, color: '#007AFF', editable: true, canRemove: true, empty: true };
      S.albums.unshift(newAlb);
      render();
      toast(`已新建相簿「${newAlb.title}」`);
    },

    removeFromAlbum(albumId, ids) {
      const alb = S.albums.find(a => a.id === albumId);
      ids.forEach(id => {
        const it = itemById(id);
        if (it) it.albums = it.albums.filter(a => a !== albumId);
      });
      S.albumDetailPicking = false;
      S.albumDetailSelected.clear();
      if (S.sheet?.type === 'photoDetail') S.sheet = null;
      render();
      toast(`已从「${alb?.title || '相簿'}」移出 ${ids.length} 项，原件仍保留在图库`);
    },

    // Photo Detail & Same-Day
    openPhotoDetail(id, contextAlbumId = '') {
      S.sheet = { type: 'photoDetail', id, contextAlbumId };
      render();
    },

    openSameDayFromDetail(date) {
      S.sheet = null;
      S.subpage = { type: 'dayDetail', date };
      render();
    },

    toggleFavorite(id) {
      const it = itemById(id);
      if (!it) return;
      it.favorite = !it.favorite;
      if (it.favorite) S.pending.delete(id);
      toast(it.favorite ? '已收藏并保护原件' : '已取消收藏');
      render();
    },

    // Compress Studio Actions
    setCompressGoal(g) { S.compressGoal = g; render(); },
    setCompressKind(k) {
      S.compressKind = k;
      S.compressSelectedIds = new Set();
      S.compressTrialActive = false;
      S.compressTarget = null;
      render();
    },
    toggleCompressPick(id) {
      if (S.compressSelectedIds.has(id)) S.compressSelectedIds.delete(id);
      else S.compressSelectedIds.add(id);
      S.compressTrialActive = false;
      render();
    },
    startCompressTrial() {
      S.compressTrialActive = true;
      render();
      toast(S.compressKind === 'video' ? '前 6 秒试压完成 · 音轨校验正常' : '预览生成完成，可拖动对比');
    },
    setVideoPreset(p) { S.compressVideoPreset = p; S.compressTarget = null; render(); },
    setPhotoQuality(v) { S.compressQuality = Number(v); S.compressTarget = null; render(); },
    setCompressTarget(v) { S.compressTarget = v ? Number(v) : null; render(); },

    executeCompressSave() {
      if (!S.isPro) {
        S.sheet = { type: 'pro' };
        render();
        return;
      }
      const items = compressSelected();
      if (!items.length) return;
      const tight = compressTight(items);
      const batch = tight ? [items[0]] : items;

      batch.forEach(it => {
        S.compressCopies.unshift({
          sourceId: it.id,
          copyTitle: it.title + (S.compressKind === 'live' ? '（静态副本）' : '（压缩副本）'),
          origMB: it.bytesMB || 0,
          copyMB: compressCopyMB(it),
          hasAudio: it.kind === 'video',
          isLiveStill: S.compressKind === 'live'
        });
      });
      S.compressLastBatch = batch.length;
      S.compressRemaining = items.length - batch.length;
      S.compressTrialActive = false;
      S.subpage = { type: 'compressResult' };
      render();
      toast(`已另存 ${batch.length} 份副本，原件保留未删除`);
    },

    queueOriginalAfterCompress(sourceId) {
      S.pending.add(sourceId);
      render();
      pulsePending();
      toast('已将原件移入待删除，新副本保留在图库');
    },

    openCompressSetup() {
      if (compressSelected().length === 0) { toast('先点选要压缩的文件'); return; }
      S.compressTrialActive = false;
      S.subpage = { type: 'compressSetup' };
      render();
    },
    openCompressResult() {
      S.compressLastBatch = S.compressCopies.length;
      S.compressRemaining = 0;
      S.subpage = { type: 'compressResult' };
      render();
    },
    doShare(label) {
      if (navigator.share) {
        navigator.share({ title: label }).catch(() => {});
      } else {
        toast(`已调起系统分享面板（演示）：${label}`);
      }
    },
    shareItem(id) {
      const it = itemById(id);
      APP.doShare(it ? it.title : '照片');
    },
    shareCopy(idx) {
      const c = S.compressCopies[idx];
      APP.doShare(c ? c.copyTitle : '副本');
    },
    openSearch() {
      S.tab = 'cleanup';
      S.subpage = null;
      render();
      const inp = document.getElementById('global-search-input');
      if (inp) inp.focus();
    },
    openLibrary() {
      S.tab = 'review';
      S.subpage = { type: 'library' };
      render();
    },
    openSettingsSheet() { APP.switchTab('me'); },

    // Albums Actions
    setAlbumSegment(seg) { S.albumSegment = seg; render(); },
    openAlbumDetail(id) {
      const from = S.subpage && S.subpage.type === 'library' ? 'library' : null;
      S.albumDetailPicking = false;
      S.albumDetailSelected.clear();
      S.subpage = { type: 'albumDetail', albumId: id, from };
      render();
    },
    openTripDetail(id) {
      const from = S.subpage && S.subpage.type === 'library' ? 'library' : null;
      S.albumDetailPicking = false;
      S.albumDetailSelected.clear();
      S.subpage = { type: 'tripDetail', tripId: id, from };
      render();
    },
    toggleAlbumDetailPicking() {
      S.albumDetailPicking = !S.albumDetailPicking;
      S.albumDetailSelected.clear();
      render();
    },
    toggleAlbumDetailPick(id) {
      if (S.albumDetailSelected.has(id)) S.albumDetailSelected.delete(id);
      else S.albumDetailSelected.add(id);
      render();
    },
    selectAllAlbumDetail(ids) {
      if (S.albumDetailSelected.size === ids.length) S.albumDetailSelected.clear();
      else S.albumDetailSelected = new Set(ids);
      render();
    },

    // Sheets & Utilities
    openGoalSheet() { S.sheet = { type: 'goal' }; render(); },
    openSpaceExplain() { S.sheet = { type: 'spaceExplain' }; render(); },
    closeSheet() { S.sheet = null; render(); },

    // One-click 6 Validation Scenario Runners
    runScenario(n) {
      S.sheet = null;
      S.alert = null;
      S.subpage = null;
      if (n === 1) {
        S.tab = 'cleanup';
        S.searchQuery = '';
        render();
        toast('情境 1：查看空间真相卡，并试试右侧「有限授权」和「模拟中途重启」');
      } else if (n === 2) {
        S.tab = 'cleanup';
        S.searchQuery = '车票';
        render();
        toast('情境 2：对比 12A / 13A；点车票找同日合影，再到 选片 › 相簿·行程·地点 分开两次京都');
      } else if (n === 3) {
        APP.startDeck('trip-kyoto-2025', '2025 京都秋游（含合影）');
        const list = deckItems();
        const idx = list.findIndex(i => i.id === 'm-kyoto-group-a');
        if (idx >= 0) S.deck.cursor = idx;
        render();
        toast('情境 3：用下方胶片条自由前后看，下滑将两张合影收进「家人」再撤销');
      } else if (n === 4) {
        APP.startDeck('month:2026-12', '2026年12月');
        S.deck.filterType = 'screenshot';
        S.deck.cursor = 0;
        render();
        toast('情境 4：看完截图点「本月告一段落」，再点右侧「模拟3天后(+1/-1)」');
      } else if (n === 5) {
        S.tab = 'cleanup';
        APP.openCleanupCategory('similarPhoto');
        toast('情境 5：勾选整组点「直接删除本次」，待删除箱旧项不受影响，可测系统拒绝');
      } else if (n === 6) {
        S.tab = 'compress';
        S.compressKind = 'video';
        S.compressSelectedIds = new Set(['m-concert-orig', 'm-concert-narration']);
        S.lowDisk = true;
        S.compressTarget = null;
        render();
        APP.openCompressSetup();
        toast('情境 6：已开启剩余空间紧张，体验留声试压、分批另存与两份结果');
      }
    }
  };

  function commitDeckQueue(cur) {
    S.pending.add(cur.id);
    S.deck.steps.push({
      type: 'queue',
      photoId: cur.id,
      summary: '已加入待删除',
      undoLabel: '撤销待删'
    });
    S.deck.currentJoins = new Set();
    saveDeckResume();
    render();
    pulsePending();
  }

  function saveDeckResume() {
    if (!S.deck) return;
    const list = deckItems();
    const cur = list[S.deck.cursor];
    if (!cur) {
      S.lastResume = null;
      return;
    }
    S.lastResume = {
      key: S.deck.key,
      title: S.deck.title,
      itemId: cur.id,
      position: S.deck.cursor + 1,
      total: list.length
    };
  }

  // Initial render
  render();
})();
