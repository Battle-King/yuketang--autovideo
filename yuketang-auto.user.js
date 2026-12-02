// ==UserScript==
// @name         雨课堂 Pro 自动连播助手
// @namespace    qoder.local.yuketang
// @version      1.6.1
// @description  自动最高倍速播放、播完自动跳到下一个未看视频（自动跳过作业/图文）、后台保持播放（只在你已登录的浏览器里运行，不接触账号密码）
// @author       Qoder
// @match        *://*.yuketang.cn/*
// @match        *://yuketang.cn/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  if (window.__YT_HELPER__) return;
  window.__YT_HELPER__ = true;

  // 是否在顶层窗口（iframe 里只负责管视频，不显示面板、不点目录）
  const IS_TOP = (() => {
    try { return window.top === window.self; } catch (e) { return false; }
  })();
  const log = (...a) => console.log('[雨课堂助手]', ...a);
  const VERSION = '1.6.1';
  log('脚本已注入 v' + VERSION + ' · ' + location.href);

  /* ============================================================
   * 1. 配置：存 localStorage，刷新、关浏览器都不丢
   * ============================================================ */
  const CFG_KEY = 'yt_helper_cfg_v1';
  const DEFAULT_CFG = {
    enabled: true,     // 总开关
    rate: 16,          // 目标倍速（Chromium 内核上限就是 16）
    autoNext: true,    // 播完自动切下一节
    follow: true,      // 被暂停后自动恢复播放
    mute: true,        // 自动静音（16 倍速听不清，还省 CPU）
    background: true,  // 后台保活，防止浏览器把标签页降频
  };
  let cfg = Object.assign({}, DEFAULT_CFG);
  try {
    cfg = Object.assign(cfg, JSON.parse(localStorage.getItem(CFG_KEY) || '{}'));
  } catch (e) {}
  const saveCfg = () => {
    try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (e) {}
  };

  const RATE_MAX = 16;
  const targetRate = () => Math.min(Math.max(Number(cfg.rate) || 1, 1), RATE_MAX);

  const state = {
    video: null,        // 当前正在管的主视频元素
    attempts: 0,        // 切下一节失败重试计数
    lastEndedAt: 0,
    panelReady: false,
    frameBadge: false,  // iframe 里的"运行中"小角标
    lastItemSig: '',    // 最近一次点击/切到的目录条目文字（页面不标 active 时用来定位）
    lastItemEl: null,   // 最近一次点击/切到的目录条目元素
    pendingSig: '',     // 正在等"展开 → 点击"的目标条目
    pendingAt: 0,
    lastExpandSig: '',  // 上次尝试展开过的目标（防止连续点折叠）
    lastExpandAt: 0,
    lastToggleSig: '',  // 上次点过的小节标题（防止来回折叠）
    lastToggleAt: 0,
    verifyFromEl: null, // 切换前记录的视频，用来判断是否真的换了一节
    verifyFromSrc: '',
    verifyFromTime: 0,
    verifyFromDur: 0,
    verifyRemoteCur: null, // 视频在 iframe 里时，切换前子页面回报的进度
    verifyRemoteDur: null,
    clickedItemSig: '', // 本轮点击的目录条目（切换失败时优先重点它）
    panelRebuilt: 0,    // 面板被页面移除后的重建次数
    remote: { status: null }, // 视频在 iframe 里时，子页面报上来的播放状态
    mediaObserver: null,      // 监视新插入的媒体元素
  };
  let nextTimer = null;
  let verifyTimer = null;

  /* ============================================================
   * 2. 反后台限制
   *    - 伪造 visibilityState / hidden / hasFocus，页面以为你一直在看
   *    - 用 WebAudio 发一个几乎无声的 20Hz 信号，让浏览器认为"页面在出声"
   *      从而不对定时器做 1 次/分钟 的强力降频
   * ============================================================ */
  function spoofVisibility() {
    const pairs = [
      ['hidden', () => false],
      ['visibilityState', () => 'visible'],
      ['webkitHidden', () => false],
      ['webkitVisibilityState', () => 'visible'],
    ];
    for (const [prop, get] of pairs) {
      try {
        Object.defineProperty(Document.prototype, prop, { configurable: true, get });
      } catch (e) {}
      try {
        Object.defineProperty(document, prop, { configurable: true, get });
      } catch (e) {}
    }
    try { document.hasFocus = () => true; } catch (e) {}

    // 页面自己挂的监听也别让它收到切后台事件
    const block = (e) => e.stopImmediatePropagation();
    window.addEventListener('visibilitychange', block, true);
    document.addEventListener('visibilitychange', block, true);
    // 只拦截"整个窗口失焦"，不拦截输入框等元素自己的 blur，避免影响正常交互
    window.addEventListener('blur', (e) => { if (e.target === window) e.stopImmediatePropagation(); }, true);
    window.addEventListener('pagehide', block, true);
  }

  let audioCtx = null;
  function keepAlive() {
    if (!cfg.background || !IS_TOP) return;
    if (audioCtx) {
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
      return;
    }
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      audioCtx = new AC();
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.frequency.value = 20;   // 20Hz，人耳几乎听不到
      gain.gain.value = 0.002;    // 极小音量，但足以让浏览器判定"标签页在出声"
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start();
      audioCtx.resume().catch(() => {});
      log('后台保活已开启');
    } catch (e) {}
  }
  // 浏览器要求先有一次用户手势才能出声：用户第一次点页面时补一次 resume
  ['click', 'keydown', 'touchstart'].forEach((type) => {
    window.addEventListener(type, () => keepAlive(), { once: true, capture: true });
  });

  /* ============================================================
   * 3. 倍速锁定
   *    页面/播放器随时可能把 playbackRate 改回 2，我们在元素上
   *    定义自己的 getter/setter：对外永远报 16x，对内强制写 16x
   * ============================================================ */
  const nativeRate = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'playbackRate');

  function applyRate(v) {
    if (!v || !nativeRate) return;
    try { nativeRate.set.call(v, targetRate()); } catch (e) {}
  }

  function lockRate(v) {
    if (!v || v.__ytRateLocked || !nativeRate) return;
    v.__ytRateLocked = true;
    let own = 1;
    Object.defineProperty(v, 'playbackRate', {
      configurable: true,
      enumerable: true,
      get() { return cfg.enabled ? targetRate() : own; },
      set(val) {
        own = Number(val) || 1;
        // 平台脚本想把倍速改小？只要助手开着，一律按目标倍速写回去
        try { nativeRate.set.call(v, cfg.enabled ? targetRate() : own); } catch (e) {}
      },
    });
    applyRate(v);
  }

  /* ============================================================
   * 3.5 跨 iframe 同步配置 + 静音
   *     视频可能不在面板所在的那一层框架里：面板上的开关要通过
   *     postMessage 广播给所有子框架，子框架再作用到自己的 video 上
   * ============================================================ */
  function muteAll(on) {
    try {
      document.querySelectorAll('video, audio').forEach((m) => {
        try { m.muted = !!on; } catch (e) {}
      });
    } catch (e) {}
  }

  // 拦截 play：任何媒体元素一开播就先静音，新视频来不及"漏音"
  function installPlayPatcher() {
    try {
      if (!window.HTMLMediaElement) return;
      const proto = HTMLMediaElement.prototype;
      if (proto.play.__ytPatched) return;
      const nativePlay = proto.play;
      function patchedPlay() {
        if (cfg.enabled && cfg.mute) {
          try { this.muted = true; } catch (e) {}
        }
        return nativePlay.apply(this, arguments);
      }
      patchedPlay.__ytPatched = true;
      proto.play = patchedPlay;
    } catch (e) {}
  }

  // 页面新插入的 video/audio 立刻静音（播放器换源、弹提示音时常会重建/新建元素）
  function installMediaWatcher() {
    try {
      if (state.mediaObserver || !window.MutationObserver) return;
      const root = document.documentElement;
      if (!root) return;
      state.mediaObserver = new MutationObserver((muts) => {
        if (!cfg.enabled || !cfg.mute) return;
        for (const m of muts) {
          for (const node of m.addedNodes) {
            if (!node || node.nodeType !== 1) continue;
            if (node.tagName === 'VIDEO' || node.tagName === 'AUDIO') {
              try { node.muted = true; } catch (e) {}
            } else if (node.querySelectorAll) {
              node.querySelectorAll('video, audio').forEach((x) => {
                try { x.muted = true; } catch (e) {}
              });
            }
          }
        }
      });
      state.mediaObserver.observe(root, { childList: true, subtree: true });
    } catch (e) {}
  }

  function applySettingsToMedia() {
    const v = state.video;
    if (v) {
      if (cfg.enabled) {
        applyRate(v);
      } else if (nativeRate) {
        try { nativeRate.set.call(v, 1); } catch (e) {}
      }
      try { v.muted = !!cfg.mute; } catch (e) {}
    }
    // 兜底：本框架里所有视频/音频一起静音，包括没被 attach 的那几个
    muteAll(!!cfg.mute);
  }

  function broadcastCfg() {
    const msg = {
      __yt: 'cfg',
      cfg: { enabled: cfg.enabled, rate: cfg.rate, autoNext: cfg.autoNext, follow: cfg.follow, mute: cfg.mute },
    };
    document.querySelectorAll('iframe').forEach((f) => {
      try { f.contentWindow.postMessage(msg, '*'); } catch (e) {}
    });
  }

  function reportStatusToTop() {
    try {
      if (IS_TOP || !window.top) return;
      const v = state.video;
      window.top.postMessage({
        __yt: 'status',
        status: v ? {
          paused: v.paused,
          cur: Math.round(v.currentTime || 0),
          dur: Math.round(v.duration || 0),
        } : null,
      }, '*');
    } catch (e) {}
  }

  /* ============================================================
   * 4. 视频挂载
   * ============================================================ */
  function allVideos() {
    const out = [];
    try { document.querySelectorAll('video').forEach((v) => out.push(v)); } catch (e) {}
    if (out.length) return out;
    // 少数播放器把 video 藏在 Shadow DOM 里，普通查询查不到
    try {
      const deep = (root) => {
        root.querySelectorAll('*').forEach((el) => {
          if (!el.shadowRoot) return;
          el.shadowRoot.querySelectorAll('video').forEach((v) => out.push(v));
          deep(el.shadowRoot);
        });
      };
      deep(document);
    } catch (e) {}
    return out;
  }

  function pickMainVideo() {
    let best = null;
    let area = 0;
    allVideos().forEach((v) => {
      const r = v.getBoundingClientRect();
      const a = r.width * r.height;
      if (a > area) { area = a; best = v; }
    });
    return best;
  }

  async function tryPlay(v) {
    if (!cfg.enabled || !v || v.__ytTrying) return;
    v.__ytTrying = true;
    try {
      try {
        await v.play();
      } catch (e) {
        v.muted = true; // 静音一般是允许自动播放的
        await v.play();
      }
    } catch (e2) {
      // 浏览器彻底拦截：等用户在本页点一下再补播（只挂一次监听，避免每秒钟堆积）
      if (!v.__ytWaitClick) {
        v.__ytWaitClick = true;
        window.addEventListener('click', () => {
          v.__ytWaitClick = false;
          v.play().catch(() => {});
        }, { once: true, capture: true });
      }
    } finally {
      v.__ytTrying = false;
    }
  }

  function attach(v) {
    if (!v) return;
    state.video = v;
    state.attempts = 0;
    state.pendingSig = '';
    state.lastExpandSig = '';
    state.lastToggleSig = '';
    lockRate(v);
    applyRate(v);
    if (cfg.mute) { try { v.muted = true; } catch (e) {} }

    if (!v.__ytBound) {
      v.__ytBound = true;
      v.addEventListener('ended', onEnded);
      v.addEventListener('pause', onPause);
      v.addEventListener('play', () => {
        state.attempts = 0;
        // 新视频真正开始播放了，解除"同一元素 30 秒只推进一次"的限制
        v.__ytAdvancedAt = 0;
      });
      v.addEventListener('volumechange', () => {
        // 勾了"静音"就保持静音，播放器自己把声音放出来也会被压回去
        if (cfg.mute && !v.muted) { try { v.muted = true; } catch (err) {} }
      });
      // 平台把倍速改回 2x 时，立刻再拉回 16x
      v.addEventListener('ratechange', () => {
        if (cfg.enabled && nativeRate) {
          try { if (nativeRate.get.call(v) !== targetRate()) applyRate(v); } catch (e) {}
        }
      });
    }
    tryPlay(v);
  }

  function onEnded(e) {
    const v = e.target;
    if (!cfg.enabled || !cfg.autoNext) return;
    if (v !== state.video) return; // 旧播放器/隐藏广告元素的事件，忽略
    if (!v.duration || v.duration < 30) return; // 广告/片头之类不算
    // 必须是真播完（或贴着片尾），避免播放器加载/切源时误发 ended
    if (!v.ended && v.currentTime < v.duration - 0.5) return;
    // 视频在子 iframe 里：本框架里若有目录就在本框架点，否则交给最外层
    if (!IS_TOP && !catalogRoots().length) {
      try { window.top.postMessage({ __yt: 'ended' }, '*'); } catch (err) {}
      return;
    }
    const now = Date.now();
    if (now - state.lastEndedAt < 4000) return;
    // 同一个播放器元素 30 秒内只推进一次：
    // 页面换源慢时视频会一直停在"已结束"状态，tick 兜底会反复触发，
    // 导致刚切过去的视频还没播就被再次跳掉
    if (v.__ytAdvancedAt && now - v.__ytAdvancedAt < 30000) return;
    v.__ytAdvancedAt = now;
    state.lastEndedAt = now;
    log('本节播放结束，1.5 秒后切下一节');
    clearTimeout(nextTimer);
    nextTimer = setTimeout(doGoNext, 1500);
  }

  function onPause(e) {
    const v = e.target;
    if (!cfg.enabled || !cfg.follow) return;
    if (v.ended) return;
    setTimeout(() => {
      if (!cfg.enabled || !cfg.follow) return;
      if (v.paused && !v.ended) v.play().catch(() => {});
    }, 800);
  }

  /* ============================================================
   * 5. 自动切下一节（雨课堂是 SPA，页面结构会改版，所以用多重兜底）
   *    ① 先找页面上写着"下一节/下一讲"的按钮
   *    ② 再找左侧目录里带 active 的"当前项"，点它后面第一个可点条目
   *    ③ 点完 9 秒还没看到新视频，就再往下找一个（顺带跳过非视频内容）
   * ============================================================ */
  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  }

  function inPanel(el) {
    return !!(el.closest && el.closest('#yt-helper-panel'));
  }

  function isDisabled(el) {
    try {
      if (el.disabled === true) return true;
      if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return true;
      const cls = typeof el.className === 'string' ? el.className : '';
      return /(^|\s)(disabled|is-disabled)(\s|$)/.test(cls);
    } catch (e) { return false; }
  }

  function clickByText(texts, scope) {
    const root = scope || document.body;
    if (!root) return false;
    const nodes = root.querySelectorAll('button, a, div, span, li, p');
    for (const el of nodes) {
      if (!isVisible(el) || inPanel(el) || isDisabled(el)) continue;
      if (el.closest('video')) continue;
      const txt = (el.textContent || '').trim();
      if (!txt || txt.length > 10) continue;
      if (!texts.some((t) => txt === t)) continue;
      try { el.click(); return true; } catch (e) {}
    }
    return false;
  }

  const NEXT_TEXTS = ['下一节', '下一讲', '下一课', '下一章', '下一小节', '下一段', '下一集', '下一个', '继续学习', '继续播放'];
  const NEXT_ATTRS = ['title', 'aria-label', 'data-title', 'data-tooltip', 'data-original-title'];

  // 先找文字按钮，再找 title/aria-label 里带"下一…"的图标按钮
  function clickNextControl() {
    if (clickByText(NEXT_TEXTS)) return true;
    const nodes = document.querySelectorAll('[title], [aria-label], [data-title], [data-tooltip]');
    for (const el of nodes) {
      if (!isVisible(el) || inPanel(el) || isDisabled(el) || el.closest('video')) continue;
      for (const a of NEXT_ATTRS) {
        const v = el.getAttribute(a);
        if (v && NEXT_TEXTS.some((t) => v.indexOf(t) > -1)) {
          try { el.click(); return true; } catch (e) {}
        }
      }
    }
    return false;
  }

  // 只把"看起来像目录"的容器当搜索范围，避免误点导航栏
  function catalogRoots() {
    const sel = [
      '[class*="catalog" i]', '[class*="chapter" i]', '[class*="section" i]',
      '[class*="courseware" i]', '[class*="menu" i]', '[class*="sidebar" i]',
      '[class*="tree" i]', '[class*="lesson" i]', '[class*="activity" i]',
      '[class*="node" i]', '[class*="nav" i]', '[class*="list" i]', 'aside',
    ].join(',');
    const roots = [];
    const ok = (el) => {
      if (!isVisible(el) || inPanel(el)) return false;
      const r = el.getBoundingClientRect();
      // 目录一般是：又高又窄、靠页面左侧
      return r.height > 180 && r.width > 80 &&
        r.width < window.innerWidth * 0.5 && r.left < window.innerWidth * 0.55;
    };
    document.querySelectorAll(sel).forEach((el) => {
      if (ok(el)) roots.push(el);
    });
    // 类名完全对不上时：找"≥3 个同款兄弟元素"组成的左侧竖排列表
    if (!roots.length) guessCatalogRoots().forEach((el) => roots.push(el));
    return roots;
  }

  function guessCatalogRoots() {
    const out = [];
    const candidates = document.querySelectorAll('div, ul, ol, aside, section');
    for (const p of candidates) {
      if (out.length >= 30 || !isVisible(p) || inPanel(p)) continue;
      const kids = Array.from(p.children);
      if (kids.length < 3) continue;
      const count = {};
      let repeated = false;
      for (const k of kids) {
        const c = typeof k.className === 'string' ? k.className : '';
        if (!c) continue;
        count[c] = (count[c] || 0) + 1;
        if (count[c] >= 3) { repeated = true; break; }
      }
      if (!repeated) continue;
      const r = p.getBoundingClientRect();
      if (r.height > 180 && r.width > 80 &&
          r.width < window.innerWidth * 0.5 && r.left < window.innerWidth * 0.55) {
        out.push(p);
      }
    }
    return out;
  }

  const ACTIVE_RE = /(^|[\s_-])(active|current|selected|playing)([\s_-]|$)/;
  const NEGATIVE_RE = /(inactive|in-active|deactive|not-active|disabled)/;

  function looksLikeLeaf(el) {
    const txt = (el.textContent || '').trim();
    if (!txt || txt.length > 60) return false;
    if (el.querySelector('video, input, textarea, select')) return false;
    return true;
  }

  function depthOf(el) {
    let d = 0;
    while (el && el.parentElement) { d++; el = el.parentElement; }
    return d;
  }

  function typedInfo(el) {
    const raw = (el.textContent || '').replace(/\s+/g, ' ').trim();
    const m = raw.match(/^(视频|作业|讨论|测验|考试|习题|图文|课件)\s*(.*)$/);
    if (!m) return null;
    const map = {
      视频: 'video', 作业: 'homework', 讨论: 'discussion', 测验: 'quiz',
      考试: 'exam', 习题: 'exercise', 图文: 'text', 课件: 'text',
    };
    return { type: map[m[1]] || 'other', rest: (m[2] || '').trim() };
  }

  // 只认"类型标签 + 标题"的叶子条目（视频/作业/…）；
  // "第5讲 / 5.1"这种可折叠标题没有类型标签，不算条目
  function itemType(el) {
    const info = typedInfo(el);
    return info && info.rest ? info.type : 'other';
  }

  // 按 DOM 顺序收集所有课程条目（包括折叠后不可见的）
  function catalogItems() {
    const roots = catalogRoots();
    const scope = roots.length ? roots : [document.body];

    const out = [];
    const seen = new Set();
    for (const root of scope) {
      if (!root) continue;
      root.querySelectorAll('*').forEach((el) => {
        if (out.length >= 800 || seen.has(el) || inPanel(el)) return;
        const info = typedInfo(el);
        if (!info || !info.rest || !looksLikeLeaf(el)) return;
        // 只保留最内层：内部还有带标题的条目说明它是容器
        let nested = false;
        el.querySelectorAll('*').forEach((c) => {
          if (nested) return;
          const ci = typedInfo(c);
          if (ci && ci.rest) nested = true;
        });
        if (nested) return;
        seen.add(el);
        out.push(el);
      });
    }
    out.sort((a, b) => (a.compareDocumentPosition(b) & 4 ? -1 : 1));
    return out;
  }

  // 当前正在播放/高亮的条目（active 类可能标在条目上，也可能标在它的容器上）
  function findActiveItem(items) {
    let best = null;
    let bestDepth = -1;
    for (const el of items) {
      let active = false;
      let node = el;
      for (let i = 0; node && i < 4; i++, node = node.parentElement) {
        const cls = (typeof node.className === 'string' ? node.className : '').toLowerCase();
        const aria = node.getAttribute && (
          node.getAttribute('aria-selected') === 'true' ||
          node.getAttribute('aria-current') === 'true'
        );
        if ((ACTIVE_RE.test(cls) && !NEGATIVE_RE.test(cls)) || aria) { active = true; break; }
        if (node === document.body) break;
      }
      if (!active) continue;
      const d = depthOf(el);
      if (d > bestDepth) { bestDepth = d; best = el; }
    }
    return best;
  }

  // active 可能只标在"5.1 工程管理伦理的内涵"这种小节标题上：
  // 这时取标题内部（或紧跟其后）的第一个视频条目
  function activeFallbackItem(items) {
    const roots = catalogRoots();
    const scope = roots.length ? roots : [document.body];
    const actives = [];
    for (const root of scope) {
      if (!root) continue;
      root.querySelectorAll('[class*="active" i],[class*="current" i],[aria-selected="true"]').forEach((el) => {
        if (!isVisible(el) || inPanel(el)) return;
        const cls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
        if (NEGATIVE_RE.test(cls)) return;
        actives.push(el);
      });
    }
    for (const a of actives) {
      for (const el of items) {
        if (a.contains(el)) return el;
      }
      let sib = a.nextElementSibling;
      for (let i = 0; sib && i < 4; i++, sib = sib.nextElementSibling) {
        for (const el of items) {
          if (sib.contains(el)) return el;
        }
      }
    }
    return null;
  }

  // 是否"已完成/已学完"（右侧对勾）
  function isDoneItem(el) {
    const attrs = ['title', 'aria-label', 'data-title', 'data-tooltip'];
    for (const a of attrs) {
      const v = el.getAttribute && el.getAttribute(a);
      if (v && /已学完|已完成|已看完|完成学习/.test(v)) return true;
    }
    const hit = el.querySelector(
      '[class*="finish" i],[class*="complete" i],[class*="done" i],[class*="success" i],' +
      '[class*="checked" i],[class*="check" i],[class*="duihao" i]'
    );
    if (hit) return true;
    return /已学完|已完成|已看完/.test(el.textContent || '');
  }

  function findItemBySig(sig) {
    if (!sig) return null;
    for (const el of catalogItems()) {
      if (itemSig(el) === sig) return el;
    }
    return null;
  }

  // 下一个"还没看过的视频"：跳过作业/讨论/图文，跳过已完成
  function nextVideoItem(items, anchor) {
    const start = items.indexOf(anchor);
    const seq = start >= 0 ? items.slice(start + 1) : items.slice();
    for (const el of seq) {
      if (itemType(el) !== 'video') continue;
      if (isDoneItem(el)) continue;
      return el;
    }
    return null;
  }

  // 被折叠条目的"可见祖先"，点它来展开
  function findToggleFor(el) {
    let node = el;
    let visibleAncestor = null;
    for (let i = 0; node && i < 12; i++, node = node.parentElement) {
      if (inPanel(node)) return null;
      if (isVisible(node)) { visibleAncestor = node; break; }
    }
    if (!visibleAncestor) return null;
    const aria = visibleAncestor.querySelector('[aria-expanded]');
    if (aria && isVisible(aria)) return aria;
    let p = visibleAncestor;
    for (let i = 0; p && i < 6; i++, p = p.parentElement) {
      if (p.getAttribute && p.getAttribute('aria-expanded') !== null && isVisible(p)) return p;
    }
    const rows = [visibleAncestor, ...visibleAncestor.querySelectorAll('div,li,a,span,button')];
    for (const r of rows) {
      if (!isVisible(r) || inPanel(r) || isDisabled(r)) continue;
      const t = (r.textContent || '').trim();
      if (!t || t.length > 80) continue;
      if (!isClickable(r)) continue;
      return r;
    }
    return visibleAncestor;
  }

  function clickSigWhenReady(sig, left) {
    const t2 = findItemBySig(sig);
    if (t2 && isVisible(t2)) {
      state.pendingSig = '';
      state.lastItemSig = itemSig(t2);
      state.lastItemEl = t2;
      state.clickedItemSig = itemSig(t2);
      log('自动切换：' + itemSig(t2).slice(0, 30));
      snapshotVideo();
      try { t2.click(); } catch (e) {}
      scheduleVerify();
      return;
    }
    if (left > 0) { setTimeout(() => clickSigWhenReady(sig, left - 1), 900); return; }
    state.pendingSig = '';
    log('展开后仍看不到目标条目，请手动点一次下一节');
  }

  // 目标被折叠：先展开所在小节，动画结束后再点它
  function expandAndClick(target) {
    const sig = itemSig(target);
    const now = Date.now();
    if (state.lastExpandSig === sig && now - state.lastExpandAt < 8000) {
      log('目标条目仍不可见，页面结构可能特殊，请手动点一次下一节');
      return;
    }
    const toggle = findToggleFor(target);
    if (!toggle) { log('找不到展开控件，请手动点一次下一节'); return; }
    const tsig = itemSig(toggle);
    state.pendingSig = sig;
    state.pendingAt = now;
    if (tsig === state.lastToggleSig && now - state.lastToggleAt < 6000) {
      // 刚展开过这一节，别再点（会把小节折回去），等动画结束直接点目标
      log('等小节展开完成…');
      setTimeout(() => clickSigWhenReady(sig, 1), 900);
      return;
    }
    state.lastExpandSig = sig;
    state.lastExpandAt = now;
    log('下一节还没展开，先展开：' + tsig.slice(0, 30));
    try { toggle.click(); } catch (e) {}
    setTimeout(() => clickSigWhenReady(sig, 1), 900);
  }

  // 折叠内容不在 DOM 里时：找当前条目之后的第一个小节标题，展开它
  function nextSectionToggle(anchor) {
    const roots = catalogRoots();
    const scope = roots.length ? roots : [document.body];
    const cands = [];
    const seen = new Set();
    for (const root of scope) {
      if (!root) continue;
      root.querySelectorAll('[aria-expanded],[class*="chapter" i],[class*="section" i],[class*="unit" i],[class*="collapse" i],[class*="sub" i]').forEach((el) => {
        if (seen.has(el) || inPanel(el) || !isVisible(el) || isDisabled(el)) return;
        const t = (el.textContent || '').trim();
        if (!t || t.length > 60) return;
        if (itemType(el) !== 'other') return;
        if (!/^第\d+[讲章]|^\d+(\.\d+)+/.test(t)) return;
        if (!isClickable(el)) return;
        seen.add(el);
        cands.push(el);
      });
    }
    cands.sort((a, b) => (a.compareDocumentPosition(b) & 4 ? -1 : 1));
    for (const el of cands) {
      if (el.contains(anchor)) continue;
      if (!(anchor.compareDocumentPosition(el) & 4)) continue;
      if (itemSig(el) === state.lastToggleSig && Date.now() - state.lastToggleAt < 6000) continue;
      return el;
    }
    return null;
  }

  function isClickable(el) {
    if (el.tagName === 'BUTTON' || el.tagName === 'A') return true;
    try { return getComputedStyle(el).cursor === 'pointer'; } catch (e) { return false; }
  }

  function itemSig(el) {
    return (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  }

  // 在"点击切换"之前拍个快照，之后用来判断是否真的换了视频
  function snapshotVideo() {
    state.verifyFromEl = state.video;
    state.verifyFromSrc = state.video ? (state.video.currentSrc || state.video.src || '') : '';
    state.verifyFromTime = state.video ? state.video.currentTime : 0;
    state.verifyFromDur = state.video ? (state.video.duration || 0) : 0;
    const rs = state.remote.status;
    state.verifyRemoteCur = rs ? rs.cur : null;
    state.verifyRemoteDur = rs ? rs.dur : null;
  }

  function scheduleVerify() {
    clearTimeout(verifyTimer);
    verifyTimer = setTimeout(() => {
      const v = state.video;
      // 新视频正在正常播放：一律视为切换成功。
      // 宁可漏一次重试，也绝不把正在看的视频跳掉。
      if (v && !v.paused && !v.ended) {
        state.attempts = 0;
        state.clickedItemSig = '';
        return;
      }
      if (!v) {
        // 视频在 iframe 里：子页面在正常播放就算成功
        const rs = state.remote.status;
        if (rs && !rs.paused) {
          state.attempts = 0;
          state.clickedItemSig = '';
          return;
        }
        if (rs) {
          const remoteSwitched =
            (state.verifyRemoteDur !== null && rs.dur !== state.verifyRemoteDur) ||
            (state.verifyRemoteCur !== null && rs.cur < state.verifyRemoteCur - 5);
          if (remoteSwitched) {
            state.attempts = 0;
            state.clickedItemSig = '';
            return;
          }
        }
        // 页面还在切换、视频元素暂时不在：继续等，不算失败
        state.attempts++;
        if (state.attempts <= 3) { scheduleVerify(); return; }
      } else {
        const src = v.currentSrc || v.src || '';
        const dur = v.duration || 0;
        // 视频暂停/结束时比较快照：换了元素/源/时长或进度回退才算成功
        const switched =
          v !== state.verifyFromEl ||
          (!!state.verifyFromSrc && !!src && src !== state.verifyFromSrc) ||
          (dur > 0 && state.verifyFromDur > 0 && Math.abs(dur - state.verifyFromDur) > 5) ||
          v.currentTime < state.verifyFromTime - 5 ||
          (v.currentTime < 3 && state.verifyFromTime > 3);
        let activeSig = '';
        try {
          const a = findActiveItem(catalogItems());
          activeSig = a ? itemSig(a) : '';
        } catch (e) {}
        const reached = !!activeSig && !!state.clickedItemSig && activeSig === state.clickedItemSig;
        if (switched || reached) {
          // 新视频即使被浏览器拦截自动播放，也算切换成功，交给 tryPlay 兜底
          state.attempts = 0;
          state.clickedItemSig = '';
          return;
        }
        state.attempts++;
      }
      // 校验没通过：只在视频确实没在播时重试同一个目标；
      // 绝不调用 doGoNext 去换下一个视频（那会把没播完的视频跳掉）
      if (state.attempts <= 2 && state.clickedItemSig) {
        const t = findItemBySig(state.clickedItemSig);
        if (t && isVisible(t)) {
          log('切换没生效，重新点击目标（第 ' + state.attempts + ' 次）');
          snapshotVideo();
          try { t.click(); } catch (e) {}
          scheduleVerify();
          return;
        }
      }
      log('切换校验未通过，已停手（不会跳掉正在看的视频）。可手动点一次下一节。');
      state.attempts = 0;
      state.clickedItemSig = '';
    }, 9000);
  }

  function doGoNext(force) {
    if (!cfg.enabled || !cfg.autoNext) return;
    // 正在"展开 → 点击"的过程中：别重复点，避免把小节又折回去
    if (state.pendingSig && Date.now() - state.pendingAt < 5000) return;
    // 安全闸：视频还在正常播放时绝不自动跳（防止校验重试把没播完的视频跳掉）
    if (!force) {
      const cur = state.video;
      if (cur && !cur.paused && !cur.ended) {
        const dur = cur.duration || 0;
        if (!dur || cur.currentTime < dur - 1.5) {
          log('当前视频还没播完，不自动切换');
          return;
        }
      }
    }
    // ① 页面上如果有"下一节"按钮/图标，优先点它
    snapshotVideo();
    state.clickedItemSig = '';
    if (clickNextControl()) {
      log('点击了"下一节"控件');
      scheduleVerify();
      return;
    }
    // ② 目录里"当前条目 → 下一个未看过的视频"
    const items = catalogItems();
    if (!items.length) {
      log('没找到目录条目（页面结构可能又变了），请手动点一次下一节');
      return;
    }
    let anchor = findActiveItem(items);
    if (!anchor) anchor = activeFallbackItem(items);
    if (!anchor && state.lastItemEl && state.lastItemEl.isConnected && items.indexOf(state.lastItemEl) >= 0) {
      anchor = state.lastItemEl;
    }
    if (!anchor && state.lastItemSig) anchor = findItemBySig(state.lastItemSig);
    if (!anchor) {
      log('没找到目录里的"当前项"：请在左侧目录手动点一次下一节，之后助手会自动接管');
      return;
    }
    const target = nextVideoItem(items, anchor);
    if (target && isVisible(target)) {
      state.lastItemSig = itemSig(target);
      state.lastItemEl = target;
      state.clickedItemSig = itemSig(target);
      log('自动切换：' + itemSig(target).slice(0, 30));
      snapshotVideo();
      try { target.click(); } catch (e) {}
      scheduleVerify();
      return;
    }
    if (target) { expandAndClick(target); return; }
    // ③ 没有现成的未看视频：后面可能还有没展开的小节（内容未渲染或全是已看），展开后重试
    const toggle = nextSectionToggle(anchor);
    if (!toggle) { log('后面没有更多未播放的视频了'); return; }
    const tsig = itemSig(toggle);
    if (tsig === state.lastToggleSig && Date.now() - state.lastToggleAt < 6000) {
      log('小节展开后仍没出现视频，已停手，请手动点一次下一节');
      return;
    }
    state.lastToggleSig = tsig;
    state.lastToggleAt = Date.now();
    log('后面没有现成视频，尝试展开下一节：' + tsig.slice(0, 30));
    try { toggle.click(); } catch (e) {}
    setTimeout(() => { state.pendingSig = ''; doGoNext(); }, 1200);
  }

  // 关掉"继续学习 / 知道了"这类拦路弹窗
  function killDialogs() {
    if (!IS_TOP) return;
    const roots = document.querySelectorAll(
      '[class*="dialog"], [class*="modal"], [class*="message-box"], [class*="popup"], [role="dialog"]'
    );
    for (const d of roots) {
      if (!isVisible(d)) continue;
      if (clickByText(['继续学习', '继续播放', '知道了', '我知道了', '确定'], d)) {
        log('已自动关闭弹窗');
        return;
      }
    }
  }

  /* ============================================================
   * 6. 主循环：每秒扫一次
   * ============================================================ */
  function fmt(t) {
    t = Math.max(0, Math.floor(t || 0));
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const s = t % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(s).padStart(2, '0');
    return h > 0 ? h + ':' + mm + ':' + ss : mm + ':' + ss;
  }

  function updateStatus() {
    const el = document.getElementById('yt-status');
    if (!el) return;
    if (!cfg.enabled) { el.textContent = '已停用'; return; }
    const v = state.video;
    if (!v) {
      const rs = state.remote.status;
      if (rs) {
        el.textContent = cfg.rate + 'x · ' + (rs.paused ? '暂停' : '播放中') + ' · ' +
          fmt(rs.cur) + '/' + fmt(rs.dur) + '（子页面）';
      } else {
        el.textContent = '等待视频…';
      }
      return;
    }
    const base = cfg.rate + 'x · ' + (v.paused ? '暂停' : '播放中');
    const time = v.duration ? fmt(v.currentTime) + '/' + fmt(v.duration) : fmt(v.currentTime);
    el.textContent = base + ' · ' + time;
  }

  // 非顶层窗口（视频在 iframe 里）时显示一个很小的角标，证明脚本在工作
  function buildFrameBadge() {
    if (IS_TOP || state.frameBadge || !document.body) return;
    state.frameBadge = true;
    const d = document.createElement('div');
    d.id = 'yt-helper-frame-badge';
    d.textContent = '雨课堂助手·子页面运行中';
    d.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:2147483647;' +
      'background:rgba(37,99,235,.85);color:#fff;font:11px/1.6 system-ui,sans-serif;' +
      'padding:2px 8px;border-radius:8px;pointer-events:none;';
    document.body.appendChild(d);
  }

  // 一键收集诊断信息（面板上的"诊断"按钮调用，也可在控制台手动调）
  function collectDiag() {
    const v = state.video || pickMainVideo();
    const pickCls = (el) => (typeof el.className === 'string' ? el.className : '').slice(0, 100);
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 3 && r.height > 3;
    };
    const info = {
      version: VERSION,
      url: location.href,
      isTop: IS_TOP,
      helperInjected: true,
      browser: navigator.userAgent,
      videoCount: allVideos().length,
      mainVideo: v ? {
        w: Math.round(v.getBoundingClientRect().width),
        h: Math.round(v.getBoundingClientRect().height),
        paused: v.paused,
        rate: v.playbackRate,
        duration: Math.round(v.duration || 0),
        src: (v.currentSrc || v.src || '').slice(0, 150),
      } : null,
      iframes: Array.from(document.querySelectorAll('iframe')).filter(visible).map((f) => ({
        src: (f.src || '').slice(0, 150),
        w: Math.round(f.getBoundingClientRect().width),
        h: Math.round(f.getBoundingClientRect().height),
      })),
      catalogLike: (() => {
        const out = [];
        document.querySelectorAll(
          '[class*="catalog" i], [class*="chapter" i], [class*="section" i], [class*="menu" i], [class*="sidebar" i], [class*="tree" i]'
        ).forEach((el) => {
          if (out.length >= 10 || !visible(el)) return;
          const r = el.getBoundingClientRect();
          if (r.height < 120) return;
          out.push({ cls: pickCls(el), w: Math.round(r.width), h: Math.round(r.height), text: (el.textContent || '').trim().slice(0, 40) });
        });
        return out;
      })(),
      activeCandidates: (() => {
        const out = [];
        document.querySelectorAll('[class*="active" i], [class*="current" i], [aria-selected="true"]').forEach((el) => {
          if (out.length >= 15 || !visible(el)) return;
          out.push({ tag: el.tagName, cls: pickCls(el), text: (el.textContent || '').trim().slice(0, 40) });
        });
        return out;
      })(),
      catalogItems: (() => {
        try {
          return catalogItems().slice(0, 40).map((el) => ({
            text: itemSig(el).slice(0, 40),
            type: itemType(el),
            done: isDoneItem(el),
            visible: isVisible(el),
            cls: pickCls(el),
          }));
        } catch (e) { return []; }
      })(),
    };
    return JSON.stringify(info, null, 1);
  }

  function tick() {
    if (!cfg.enabled) { updateStatus(); return; }
    keepAlive();
    // 静音开启时每秒兜底扫一遍：漏网的新元素最多响 1 秒，
    // 配合 play 拦截和 MutationObserver，基本做到"开播即静音"
    if (cfg.mute) muteAll(true);
    // 页面自带"反注入"脚本可能删掉我们的面板：被删就重建，最多 6 次
    if (IS_TOP && state.panelReady && !document.getElementById('yt-helper-panel')) {
      state.panelRebuilt++;
      if (state.panelRebuilt <= 6) state.panelReady = false;
      else log('面板被页面反复移除，已停止重建');
    }
    const v = pickMainVideo();
    if (v && !IS_TOP) buildFrameBadge();
    if (v && v !== state.video) {
      attach(v);
    } else if (v) {
      if (!v.__ytRateLocked) lockRate(v);
      if (nativeRate) {
        try { if (nativeRate.get.call(v) !== targetRate()) applyRate(v); } catch (e) {}
      }
      // 播放器有时停在片尾却不触发 ended 事件：兜底判定"播完了"
      if (cfg.autoNext && v.duration && v.paused && !v.ended &&
          v.currentTime > v.duration - 0.5 &&
          Date.now() - state.lastEndedAt > 6000) {
        onEnded({ target: v });
      }
      if (v.paused && !v.ended && cfg.follow) tryPlay(v);
    }
    if (cfg.autoNext) killDialogs();
    if (!IS_TOP) reportStatusToTop();
    updateStatus();
  }

  /* ============================================================
   * 7. 控制面板（只在顶层窗口显示，可关）
   * ============================================================ */
  function buildPanel() {
    if (!IS_TOP || state.panelReady || !document.body) return;
    state.panelReady = true;

    const style = document.createElement('style');
    style.textContent = [
      '#yt-helper-panel{position:fixed;right:16px;bottom:16px;z-index:2147483647;width:238px;',
      'background:rgba(15,23,42,.94);color:#e2e8f0;font:12px/1.7 system-ui,"Microsoft YaHei",sans-serif;',
      'border-radius:12px;padding:10px 12px;box-shadow:0 8px 24px rgba(0,0,0,.35);text-align:left}',
      '#yt-helper-panel .yt-hd{display:flex;align-items:baseline;gap:6px;margin-bottom:6px}',
      '#yt-helper-panel .yt-hd b{font-size:13px;color:#fff}',
      '#yt-helper-panel .yt-sub{color:#94a3b8;font-size:11px}',
      '#yt-helper-panel .yt-row{display:flex;align-items:center;gap:8px;margin:2px 0}',
      '#yt-helper-panel .yt-label{color:#94a3b8;min-width:28px}',
      '#yt-helper-panel label{cursor:pointer;user-select:none}',
      '#yt-helper-panel input[type=number]{background:#1e293b;color:#e2e8f0;border:1px solid #334155;border-radius:6px;padding:1px 4px;width:56px}',
      '#yt-helper-panel button{background:#2563eb;color:#fff;border:0;border-radius:6px;padding:4px 10px;cursor:pointer;font-size:12px}',
      '#yt-helper-panel button:hover{background:#1d4ed8}',
      '#yt-helper-panel .yt-tip{color:#64748b;font-size:11px;margin-top:6px;line-height:1.5}',
    ].join('');
    document.head.appendChild(style);

    const box = document.createElement('div');
    box.id = 'yt-helper-panel';
    box.innerHTML = [
      '<div class="yt-hd"><b>雨课堂助手</b><span class="yt-sub">自动连播</span></div>',
      '<div class="yt-row"><span class="yt-label">状态</span><span id="yt-status">初始化…</span></div>',
      '<div class="yt-row"><label><input type="checkbox" id="yt-enabled"> 启用</label></div>',
      '<div class="yt-row"><label><input type="checkbox" id="yt-autonext"> 自动下一节</label></div>',
      '<div class="yt-row"><label><input type="checkbox" id="yt-follow"> 自动续播</label></div>',
      '<div class="yt-row"><label><input type="checkbox" id="yt-mute"> 静音</label></div>',
      '<div class="yt-row"><span class="yt-label">倍速</span><input type="number" id="yt-rate" min="1" max="16" step="1"></div>',
      '<div class="yt-row"><button id="yt-next">立即跳到下一节</button><button id="yt-diag">诊断</button></div>',
      '<div class="yt-tip">最小化浏览器也能播。想中途休息：取消勾选"自动续播"。</div>',
    ].join('');
    document.body.appendChild(box);

    const $ = (id) => document.getElementById(id);
    $('yt-enabled').checked = cfg.enabled;
    $('yt-autonext').checked = cfg.autoNext;
    $('yt-follow').checked = cfg.follow;
    $('yt-mute').checked = cfg.mute;
    $('yt-rate').value = cfg.rate;

    $('yt-enabled').onchange = (e) => {
      cfg.enabled = e.target.checked;
      saveCfg();
      applySettingsToMedia();
      broadcastCfg();
      if (cfg.enabled && state.video) tryPlay(state.video);
    };
    $('yt-autonext').onchange = (e) => {
      cfg.autoNext = e.target.checked;
      saveCfg();
      broadcastCfg();
    };
    $('yt-follow').onchange = (e) => {
      cfg.follow = e.target.checked;
      saveCfg();
      broadcastCfg();
      if (!cfg.follow && state.video) state.video.pause();
    };
    $('yt-mute').onchange = (e) => {
      cfg.mute = e.target.checked;
      saveCfg();
      applySettingsToMedia();
      broadcastCfg();
      $('yt-status').textContent = cfg.mute ? '已静音' : '已取消静音';
    };
    $('yt-rate').onchange = (e) => {
      cfg.rate = Math.min(Math.max(Number(e.target.value) || 1, 1), RATE_MAX);
      e.target.value = cfg.rate;
      saveCfg();
      applySettingsToMedia();
      broadcastCfg();
    };
    $('yt-next').onclick = () => {
      state.attempts = 0;
      state.pendingSig = '';
      state.lastExpandSig = '';
      doGoNext(true); // 手动按钮：允许在播放中途跳到下一节
    };
    broadcastCfg(); // 面板建好后把当前配置同步给子框架
    $('yt-diag').onclick = () => {
      const text = collectDiag();
      console.log(text);
      const done = () => { $('yt-status').textContent = '诊断信息已复制/打印'; };
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(done, done);
        } else {
          done();
        }
      } catch (e) { done(); }
    };
    log('面板已加载');
  }

  /* ============================================================
   * 8. 启动
   * ============================================================ */
  spoofVisibility();
  installPlayPatcher();
  if (document.documentElement) installMediaWatcher();
  else document.addEventListener('DOMContentLoaded', () => installMediaWatcher(), { once: true });

  // SPA 路由切换时清空状态，让主循环重新找视频
  function onRouteChange() {
    state.video = null;
    state.attempts = 0;
    state.pendingSig = '';
    state.lastExpandSig = '';
    state.lastToggleSig = '';
    clearTimeout(verifyTimer);
  }
  try {
    const wrap = (name) => {
      const orig = history[name];
      history[name] = function () {
        const r = orig.apply(this, arguments);
        setTimeout(onRouteChange, 300);
        return r;
      };
    };
    wrap('pushState');
    wrap('replaceState');
  } catch (e) {}
  window.addEventListener('popstate', () => setTimeout(onRouteChange, 300));

  // 记录点击过的目录条目（页面不标 active 时，用它来定位"当前项"）
  document.addEventListener('click', (e) => {
    const t = e.target;
    if (!t || t.nodeType !== 1 || inPanel(t)) return;
    if (t.closest && t.closest('video')) return;
    const roots = catalogRoots();
    if (!roots.length) return;
    let node = t;
    for (let i = 0; node && i < 8; i++, node = node.parentElement) {
      if (!looksLikeLeaf(node)) continue;
      if (!roots.some((r) => r.contains(node))) continue;
      if (itemType(node) === 'other') continue; // 点的是可折叠小节标题，不算目录条目
      state.lastItemSig = itemSig(node);
      state.lastItemEl = node;
      return;
    }
  }, true);

  document.addEventListener('DOMContentLoaded', () => { try { buildPanel(); } catch (e) {} });
  window.addEventListener('load', () => { try { buildPanel(); } catch (e) {} });

  // 跨 iframe 通讯：
  //   子页面 → 最外层：播完了(ended)、播放状态(status)
  //   最外层 → 子页面：配置变更(cfg，比如静音/倍速)
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || !d.__yt) return;
    if (IS_TOP) {
      if (d.__yt === 'ended') {
        // 本页自己的视频还在播时，忽略子页面（可能是广告/预览）的结束消息
        const cur = state.video;
        if (cur && !cur.paused && !cur.ended) {
          const dur = cur.duration || 0;
          if (!dur || cur.currentTime < dur - 1.5) return;
        }
        log('子页面报告本节播放结束');
        clearTimeout(nextTimer);
        nextTimer = setTimeout(doGoNext, 1500);
      } else if (d.__yt === 'status') {
        state.remote.status = d.status || null;
      }
      return;
    }
    if (d.__yt !== 'cfg') return;
    const c = d.cfg || {};
    if (typeof c.enabled === 'boolean') cfg.enabled = c.enabled;
    if (c.rate !== undefined) cfg.rate = c.rate;
    if (typeof c.autoNext === 'boolean') cfg.autoNext = c.autoNext;
    if (typeof c.follow === 'boolean') {
      cfg.follow = c.follow;
      if (!c.follow && state.video) { try { state.video.pause(); } catch (err) {} }
    }
    if (typeof c.mute === 'boolean') cfg.mute = c.mute;
    saveCfg();
    applySettingsToMedia();
    if (cfg.enabled && state.video) tryPlay(state.video);
  });

  // 如果脚本是在页面加载完成后才注入的（比如手动启用脚本），直接补一次
  if (document.readyState !== 'loading') {
    try { buildPanel(); } catch (e) {}
  }

  setInterval(() => {
    try { if (!state.panelReady) buildPanel(); } catch (e) {}
    try { tick(); } catch (e) {}
  }, 1000);

  log('脚本已注入');
})();
