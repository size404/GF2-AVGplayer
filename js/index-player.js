/* =========================================================
 * index-player.js —— 官方风播放器（Player 类）
 * 打字机 / 日志面板 / transport / 自动连播。仅 index.html 使用（create.html 的执行器在 creator.js）。
 * 2026-09-25 从 index.html 内联脚本原样拆出；加载顺序见 index-model.js 头注释。
 * ========================================================= */
/* ================= A-G4：已读跳过体系（read history + 跳读模式） =================
 * 官方真值（_analyze/mech/out/ 与 _analyze/mech/AVG_PLAYBACK_MECH_SOURCES.md §8）：
 *  · 已读表 `Utage.AdvReadHistorySaveData`（SaveKey "AdvReadHistorySaveData"）：
 *    `data` = SerializableDictionary<DictionaryKeyValueInt> = (string label, int pageNo)。
 *    `AddReadPage` MethodDef#94354 rva=0x7E03E4 取 max 后写回；写入点是
 *    `AdvPage.EndPage` #15762 rva=0x28D7B0 IL_0047-0063
 *    （`ReadData.AddReadPage(ScenarioLabel, PageNo)`，每页结束写一次）；
 *    `CheckReadPage` #94355 rva=0x7E0424 = 存在且 pageNo <= 已读最大页号。
 *  · 跳读：`AdvConfig.skipSpeed = 20.0f`（ctor #4338 rva=0x1C957C IL_0024-002A）；
 *    `AdvPage.ToSkippedTime` #15769 rva=0x2B2C3 = time / SkipSpped；
 *    `AdvConfig.CheckSkip` #4328 rva=0xE33B = isSkip && (IsSkipUnread || isReadPage)；
 *    打字不是加速而是「点击直通」瞬间补全（IsInputSendMessage = 字段 || CheckSkip()）；
 *    遇选项 `StopSkipInSelection` #4332 rva=0xE38F。
 * `gf2-read-history` 按地区书名隔离。新记录按剧情标签保存最大已结束页号，
 * 旧存档的数字键仍按原始行号查询。
 *   · 上限/裁剪：每本最多 READ_HISTORY_MAX_ROWS 条、最多 READ_HISTORY_MAX_BOOKS 本，
 *     超限按时间戳丢最旧；落盘 80ms 合并（跳读 50ms/页时不逐页 stringify）。
 * 既有「跳过」(ctrl-skip) 仍是官方 OnTapSkip → AdvEngine.EndScenario 的整本收尾，
 * 语义不改；新增「跳读」按钮 = 官方 CheckSkip 的已读页放行。 */
const READ_HISTORY_KEY = 'gf2-read-history';
const READ_PAGE_PREFIX = 'page:';
const READ_HISTORY_MAX_BOOKS = 400;
const READ_HISTORY_MAX_ROWS = 6000;
/* 总行数上限：localStorage 单域约 5MB，只按「本数×每本行数」封顶仍可能写出几十 MB，
 * 所以再加一层全局裁剪（按时间戳丢最旧；60,000 行 ≈ 1.2MB，远低于配额）。 */
const READ_HISTORY_MAX_TOTAL_ROWS = 60000;
const READ_HISTORY_SAVE_DELAY = 80;
const readHistoryRecordTime = (record) => Number(record?.at ?? record) || 0;
/* 官方 SkipSpeed=20 → 1/20 s = 50ms/页；UtageStage 读同一份（globalThis.GF2_SKIP_READ）。 */
const SKIP_READ = Object.freeze({ SPEED: 20, PAGE_MS: 50 });
globalThis.GF2_SKIP_READ = SKIP_READ;

/* ---------- 官方风播放器 ---------- */
class Player {
  constructor() {
    this.refs = {
      bg: document.getElementById('stage-bg'),
      charas: document.getElementById('stage-charas'),
      win: document.getElementById('avg-window'),
      speaker: document.getElementById('avg-speaker'),
      text: document.getElementById('avg-text'),
      choices: document.getElementById('choices'),
      log: document.getElementById('log-panel'),
      logBody: document.getElementById('log-body'),
      stage: document.getElementById('stage'),
      voice: document.getElementById('avg-voice'),
    };
    this.story = null; this.shots = []; this.index = 0;
    this.typing = false; this.typeTimer = null;
    /* 播放倍速，录制时用（打字机间隔按它缩放）。访问器：调速时重排/清掉自动播放计时器，
     * 否则一个按旧倍速算出的 1.25 s 阅读停留会在新倍速下多等/少等（见 _onRateChanged）。 */
    this._rate = 1;
    Object.defineProperty(this, 'rate', {
      get: () => this._rate,
      set: (v) => {
        const n = Number(v);
        this._rate = Number.isFinite(n) && n > 0 ? n : 1;
        this._onRateChanged();
      },
      configurable: true,
      enumerable: true,
    });
    this.auto = false; this.autoTimer = null;
    /* 自动播放的「本页阅读停留到期时间」（墙钟 ms）。官方 AdvPage.waitingTimeInput
     * 在进入页尾等待输入状态时归零、按 AutoPageWaitTime(1.25s) 计时一次；
     * 旧实现每次重算都重新给一整段，空文本页（无字可计尾时）于是永远等不到翻页
     * （A18011 r14：5s 后仍停在 r14，每次重算 1250ms）。每页只记一次到期时间，
     * 复检只扣剩余；换页/打开日志/暂停/调速时按当前页复位。 */
    this._autoDueAt = 0;
    this.logs = []; this.stageImages = new Map();
    this._focusSpeaker = '';       // 当前说话人（多立绘压暗）
    this.onShot = null;
    /* 剧本结束回调（Utage 指令流模式用）。官方对应 AdvScenarioPlayer.onEndScenario
     * UnityEvent：**每个剧本只发一次**（AdvScenarioThread.EndScenario → 事件 Invoke）。
     * 这里由 UtageStage._finishScenario 保证幂等。 */
    this.onStoryEnd = null;
    this._allSkipDialog = null;
    this.onScenarioEnd = null;
    /* 打字结束通知（UtageStage 用它实现官方两个「等打完」语义：
     * ① ShouldAutoEndPage 末页放行；② 自动翻页要从末字开始算阅读停留）。 */
    this.onTypingDone = null;
    /* ---- A-G4：已读历史 + 跳读（可观测字段，探针/检查器直接读）----
     *  · `_readHistory` 懒加载 localStorage `gf2-read-history`；
     *  · `_skipReadMode` = 跳读开关（bool）；
     *  · `_readSkipCount` = 本轮跳读越过的已读页数；`_readSkipLog` = 每页时刻（算节拍）；
     *  · `_skipReadReason` = 上次停跳原因（unread/choice/video/ended/manual/tap/auto）；
     *  · `document.body.dataset.skipMode` = 'read' | 'off'。 */
    this._readHistory = null;
    this._readHistorySaveTimer = null;
    this._skipReadMode = false;
    this._skipReadReason = '';
    this._skipReadSpeed = SKIP_READ.SPEED;
    this._readSkipCount = 0;
    this._readSkipLog = [];
    this._installSkipReadButton();
    this._syncSkipReadUI();
    /* 本镜的发字度量（官方 AdvPage.deltaTimeSendMessageAll / IsFadingOutComplete）：
     * pageShownAt = 本镜文本开始显示的墙钟；pageChars/pageTypeMs = 字数×每字时间。 */
    this._pageShownAt = 0; this._pageChars = 0; this._pageTypeMs = 0;
    this._typeTotal = 0; this._typeShown = 0; this._typeInterval = 0;
    this.refs.stage.addEventListener('click', (e) => this.click(e));
    this.refs.stage.addEventListener('keydown', (e) => {
      if (e.target !== this.refs.stage || e.repeat || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      this.click(e);
    });
    window.addEventListener('pagehide', () => this.flushReadHistory());
    document.getElementById('ctrl-auto').onclick = (e) => {
      e.stopPropagation();
      if (!e.currentTarget.disabled) this.setAuto(!this.auto);
    };
    /* 跳过按钮。官方链路（_analyze/mech/out/AdvEngineController.il.txt）：
     *   OnTapSkip  → BCLDMAIFHAE.inst.BFPAIGILGJI(1) → if (!IsEndScenario) advEngine.EndScenario()
     *   OnTapAllSkip（AdvUguiMessageWindow）→ UiManager.Status = 3（AllSkip 确认框）
     *     → 确认后 AdvEngineController.DEAIEJJMOHB() → EndScenario，并置上层 allSkip 位。
     * 两者对**当前剧本**都是 EndScenario 统一收尾；全跳的「跨本」部分属于上层章节
     * 流程（本仓没有章节播放器），这里只记录 allSkipRequested 待上层实现，不臆造。
     * 指令流模式下必须驱动有效 Utage 实例 —— 旧实现 goto(终点镜) 只重渲编辑器单镜，
     * Utage 光标不动（M24017 实测停在 554）。 */
    document.getElementById('ctrl-skip').onclick = (e) => {
      e.stopPropagation();
      if (this.allSkipOpen || e.currentTarget.hidden) return;
      const U = window._utage;
      if (U && U.timeline.length && typeof U.endScenario === 'function') {
        if (U.autoPlay !== true) this.setAuto(false);
        /* AVG3D（P00101/M01001）有页级 SkipControl：跳过目标是具体页时先跳到
         * 该页（官方 AVG3DCommand_SkipControl.skipToIdWhenSkipped），PLOT_END
         * 才整本收尾。2D 剧本没有 skipScenario → 保持原 EndScenario 语义。 */
        if (typeof U.skipScenario === 'function') { U.skipScenario(); return; }
        U.endScenario('skip');
        return;
      }
      this.setAuto(false);
      const last = this.story.shots.length - 1;
      this.goto(last); toast('Skip → 终点镜');
    };
    document.getElementById('ctrl-skipall').onclick = (e) => {
      e.stopPropagation();
      if (this.allSkipOpen || e.currentTarget.hidden) return;
      const U = window._utage;
      if (U && U.timeline.length && typeof U.endScenario === 'function') {
        this.openAllSkipConfirm();
        return;
      }
      this.setAuto(false);
      this.goto(this.story.shots.length - 1); toast('全部跳过 → 终点镜');
    };
    document.getElementById('ctrl-log').onclick = (e) => {
      e.stopPropagation();
      const source = this.refs.log.dataset.logStyle === 'gf1'
        ? document.getElementById('gf1-btn-log') : e.currentTarget;
      this.toggleLog(!this.logOpen, source);
    };
    document.getElementById('ctrl-hide').onclick = (e) => {
      e.stopPropagation();
      if (e.currentTarget.disabled) return;
      document.getElementById('avg-topbar').style.opacity = '0';
      document.getElementById('avg-window').style.opacity = '0';
      const g = document.getElementById('gf1-chrome');
      if (g) g.style.opacity = '0';
      toast('已隐藏 UI，点击舞台恢复');
    };
    document.getElementById('log-close').onclick = (e) => {
      e.stopPropagation(); this.toggleLog(false);
    };
    this.refs.log.addEventListener('click', (e) => {
      e.stopPropagation();
      if (e.target === this.refs.log && this.refs.log.dataset.logStyle === 'gf1') this.toggleLog(false);
    });
    this.refs.log.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab') return;
      const stops = [...this.refs.log.querySelectorAll('button, [tabindex="0"]')]
        .filter((control) => control.getClientRects().length && control.tabIndex >= 0);
      const boundary = e.shiftKey ? stops[0] : stops.at(-1);
      if (e.target !== boundary) return;
      e.preventDefault();
      (e.shiftKey ? stops.at(-1) : stops[0]).focus();
    });
    this._wireLogPlayback();
  }

  shotAt(i) { return this.shots[i]; }
  keyOf(i) { return this.story.format === 'array' ? i + 1 : this.story.indexToWire[i]; }

  click(e) {
    if (this.allSkipOpen) return;
    if (this.refs.choices.classList.contains('on')) return;
    if (this.logOpen) {
      this.toggleLog(false); return;
    }
    // 恢复隐藏的 UI
    const lc = document.getElementById('avg-topbar');
    if (lc.style.opacity === '0') {
      lc.style.opacity = '';
      document.getElementById('avg-window').style.opacity = '';
      const g = document.getElementById('gf1-chrome');
      if (g) g.style.opacity = '';
      return;
    }
    /* A-G4：跳读中点舞台 = 停止跳读（官方 AdvUguiManager.OnInput：skip 态下点击 →
     * Config.ToggleSkip；这里不吞掉「第二下点击推进」的语义，只停模式）。 */
    if (this._skipReadMode) { this.setSkipRead(false, 'tap'); return; }
    /* AdvPage.InputSendMessage：剧本强制 Auto 时不接收舞台推进输入。 */
    if (window._utage?.autoPlay === true) return;
    if (this.typing) { this.finishTyping({ manual: true }); return; }
    this.next();
  }

  next() {
    if (this.logOpen || this.allSkipOpen) return;
    if (window._utage && window._utage.timeline.length) {
      window._utage.next();
      return;
    }
    if (this.typing) { this.finishTyping(); return; }
    const shot = this.shotAt(this.index);
    if (!shot) return;
    if (shot.branch) { this.showChoices(shot); return; }
    const ni = nextIndexOf(this.story, this.index);
    if (ni == null || shot.isEnd) {
      this.playEnd = true; this.setAuto(false); toast('剧情结束'); return;
    }
    this.index = ni;
    this.renderShot();
    if (this.auto) this.scheduleAuto();
  }

  goto(index) {
    let i = index;
    for (let g = 0; g < 32; g++) {
      const s = this.shots[i];
      if (!s) break;
      const empty = !s.content && !s.branch && (s.autoContinue || s.SkipScenario);
      if (!empty) break;
      const ni = nextIndexOf(this.story, i);
      if (ni == null) break;
      i = ni;
    }
    this.resetTyping();
    this.index = i; this.playEnd = false;
    this.renderShot({instant: true, freeze: true});
    this.setAuto(false);
  }

  clearAutoTimer() {
    clearTimeout(this.autoTimer);
    this.autoTimer = null;
    this._stopCountdown();
  }

  /** 调速后的自动播放计时重排（setPlaybackRate 直接写 player.rate 触发 setter）：
   *  复位空页的「本页到期时间」，并清掉按旧倍速排的计时器重排一次；
   *  否则调速后还会按旧倍速的剩余时间等待。 */
  _onRateChanged() {
    this._autoDueAt = 0;
    if (this.effectiveAuto()) this.scheduleAuto();
    else this.clearAutoTimer();
  }

  /* ---------- 自动播放：用户开关 + 剧本强制（官方两个轴） ----------
   * 官方 `AdvConfig.get_IsAutoBrPage` = `isAutoBrPage || ForceAutoBrPage`（IL #4333）。
   * 用户按钮只写 `isAutoBrPage`（AdvEngineController.OnTapAuto），`AutoPlay` 指令写
   * `ForceAutoBrPage` 并通知消息窗（AdvCommandAutoPlay.DoCommand：Config.set_ForceAutoBrPage
   * + MessageWindowManager.OnForceAutoPlay）。换本/EndScenario 时释放强制值
   * （AdvEngine.EndScenario：if (ForceAutoBrPage) set_ForceAutoBrPage(false)）。
   * 所以翻页器/UI 一律读**有效状态** = 用户 || 强制。 */
  effectiveAuto() {
    const U = globalThis._utage;
    return !!this.auto || !!(U && U.autoPlay === true);
  }

  /** OnForceAutoPlay 关闭自动与隐藏 UI 节点。保留用户的 Auto 偏好。 */
  applyForceAutoState() {
    const U = globalThis._utage;
    const forced = !!(U && U.autoPlay === true);
    const hide = ['ctrl-auto', 'ctrl-hide', 'gf1-btn-auto', 'gf1-btn-visual'];
    for (const id of [...hide, 'tp-play', 'tp-next', 'ctrl-skipread']) {
      const button = document.getElementById(id);
      if (!button) continue;
      if (forced && document.activeElement === button) this.refs.stage.focus({ preventScroll: true });
      const transport = id === 'tp-play' || id === 'tp-next';
      button.disabled = forced || (transport && !this.refs.stage.classList.contains('stage-ready'));
      if (hide.includes(id)) button.hidden = forced;
    }
    document.getElementById('ctrl-auto').classList.toggle('forced', forced);
    document.getElementById('tp-play').textContent = this.effectiveAuto() ? '⏸ 暂停' : '▶ 播放';
    if (forced && this._skipReadMode) this.setSkipRead(false, 'force-auto');
    U?._syncGf1Chrome?.();
  }

  /** 还有几个字没显出来（ms）。官方 EndSendChar 之前不可能翻页：
   *  auto 绝不允许提前 `finishTyping()` 把尾巴一次全出。 */
  typingRemainingMs() {
    if (!this.typing) return 0;
    const left = Math.max(0, this._typeTotal - this._typeShown);
    return left * Math.max(1, this._typeInterval || 1);
  }

  /** 自然发字尾时（AdvPage.IsFadingOutComplete）：从文本开始显示算起，
   *  累计发字时间 ≥ 每字时间×字数 + stepSecond(1.5s)。 */
  _fadingTailLeftMs() {
    if (!this._pageShownAt) return 0;
    const need = this._pageChars * this._pageTypeMs + 1500;
    return Math.max(0, this._pageShownAt + need - performance.now());
  }

  /** 请求尚在准备时，下一次 Auto 检查的间隔。 */
  _voicePrepareLeftMs() {
    const A = globalThis.StoryAudio;
    return A?.enabled && A.ctx && A.ctx.state !== 'suspended' && A.isPreparingVoice?.() ? 120 : 0;
  }

  /** 自动翻页离下一次推进还有多久（按当前有效状态算）。
   *  官方 `AdvPage.UpdateWaitInput` 的完整顺序：
   *    ① ShouldAutoEndPage 不走时等输入；走的页先看语音在播/在备 → 继续等；
   *    ② waitingTimeInput ≥ AutoPageWaitTime(1.25s) → 翻页；
   *    ③ IsFadingOutComplete（发字尾时）→ 翻页。
   *  另外官方 EndSendChar 之前（字没打完）线程根本进不到翻页判断，所以打字必须
   *  自然完成 —— 旧实现在计时器到点就 finishTyping()，A02001 行 148 的 75 字
   *  末段就是这样「突然全出」的。 */
  _autoWaitMs(gapMs) {
    /* ① 字没打完：等它自然打完（33.3ms/字 × 剩余字数）。 */
    if (this.typing) return this.typingRemainingMs() + 16;
    /* ② 页门（状态 5）没结束进不到状态 6：官方 Auto 也不跳 Skippable 门。 */
    const gateMs = () => {
      const u = globalThis._utage;
      return (u && typeof u.pageGateRemainingMs === 'function') ? u.pageGateRemainingMs() : 0;
    };
    const gate = gateMs();
    if (gate > 0) return Math.min(15000, gate + 30);
    /* ③ 语音在播（IsPlayingVoice）或在备（IsPreparingVoice）都不计时。
     *   「在备」本仓没有 SoundManager 的 Adx2 缓冲状态，映射为「本镜请求了可解析
     *   语音、还没开播也没报 miss」的窗口（见 _voicePrepareLeftMs）。 */
    const prep = this._voicePrepareLeftMs();
    if (prep > 0) return prep;
    const audio = globalThis.StoryAudio;
    const left = audio?.voiceRemaining?.() || 0;
    if (left > 0 || (audio?.ctx?.state === 'running' && audio.isVoicePlaying?.())) {
      return Math.min(15000, left * 1000 + 60);
    }
    /* ④ 阅读停留：官方两个放行条件取「先到者」——
     *    IsFadingOutComplete（末字 +1.5s 尾时）与 AutoPageWaitTime（进入页尾后的
     *    1.25s）。末字尾时通常更晚，所以实际阅停从**末字**起算 ≈1.5s。
     *    有字页尾时未走完 → 等尾时；尾时已走完 → 立刻放行（IsFadingOutComplete 为真）。
     *    只有「没有文字」的页（EndPage/非 Text 页）才用 AutoPageWaitTime 兜底。 */
    const tail = this._fadingTailLeftMs();
    if (tail > 0) return tail;
    /* ⑤ 没有正文的页（空旁白/EndPage/非 Text 页）：官方用 AutoPageWaitTime 兜底，
     *   但**只在进入页尾等待时计一次**。以前这里每次都返回一整段 gap，超时重算
     *   又得到同样的 1250 ms → 空台词页永远翻不过去（A18011 r14 卡死）。
     *   现在按页记到期时间，复检只扣剩余；到期返回 0 由 scheduleAuto 的 next() 收尾。 */
    if (!this._pageChars) {
      const now = performance.now();
      if (!this._autoDueAt) {
        this._autoDueAt = now + Math.max(0, (Number.isFinite(gapMs) ? gapMs : globalThis.PLAY_PACE.AUTO_GAP) / (this.rate || 1));
      }
      return Math.max(0, this._autoDueAt - now);
    }
    return 0;
  }

  /** gapMs：保留旧签名兼容（探针/录制器会显式传期望停顿）。 */
  scheduleAuto(gapMs) {
    const canAdvance = () => this.effectiveAuto() && !this.logOpen && !this.allSkipOpen
      && !this.refs.choices.classList.contains('on')
      && !window._utage?._pendingSelection && !this.shotAt(this.index)?.branch;
    this.clearAutoTimer();
    if (!canAdvance()) return;
    const gap = Math.max(0, this._autoWaitMs(gapMs));
    const base = gap;
    /* `--auto-left` 驱动自动图标旁的倒计时环。 */
    this._autoLeftTimer = this._countdown(Math.max(1, base));
    this.autoTimer = setTimeout(() => {
      this.autoTimer = null;
      if (!canAdvance()) return;
      /* 到点后重算一次：打字/语音/页门任一项还没放行就再排，绝不提前补字。 */
      const still = this._autoWaitMs();
      if (still > 40) { this.scheduleAuto(); return; }
      this.next();
    }, Math.max(1, base));
  }

  /** 倒计时环：把剩余比例写到 #ctrl-auto 的 `--auto-left`（1 → 0），
   *  到点由 scheduleAuto 的 setTimeout 收尾；clearAutoTimer 会一并掐掉。
   *  用 100ms 粒度刷新 —— 环是给人看进度感的，不需要跟着 rAF 跑。 */
  _countdown(gapMs) {
    const b = document.getElementById('ctrl-auto');
    if (!b) return null;
    const t0 = performance.now();
    const tick = () => {
      const left = Math.max(0, 1 - (performance.now() - t0) / gapMs);
      b.style.setProperty('--auto-left', left.toFixed(4));
      return left > 0;
    };
    tick();
    return setInterval(() => { if (!tick()) this._stopCountdown(); }, 100);
  }

  _stopCountdown() {
    if (this._autoLeftTimer) { clearInterval(this._autoLeftTimer); this._autoLeftTimer = null; }
    const b = document.getElementById('ctrl-auto');
    if (b) b.style.removeProperty('--auto-left');
  }

  setAuto(on) {
    this.auto = !!on;
    /* A-G4：Auto 与跳读互斥（同时开会双驱动翻页）；用户开 Auto 视为停跳。 */
    if (this.auto && this._skipReadMode) this.setSkipRead(false, 'auto');
    const b = document.getElementById('ctrl-auto');
    b.classList.toggle('on', this.auto);
    this.applyForceAutoState();
    /* 有效状态可能是「用户关、剧本强制开」：此时也要继续排程。 */
    if (this.effectiveAuto()) this.scheduleAuto();
    else { this._autoDueAt = 0; this.clearAutoTimer(); }
  }

  /** 打字结束的统一通知：只在「真的从打字段进入完成态」时发一次。
   *  UtageStage 用它做 ShouldAutoEndPage 的末页放行；auto 用它从末字起算阅停。 */
  _notifyTypingDone({ manual = false } = {}) {
    this._typeShown = this._typeTotal;
    try { this.onTypingDone?.({ manual }); } catch (e) { console.error('onTypingDone', e); }
  }

  finishTyping({ manual = false } = {}) {
    const was = this.typing;
    clearInterval(this.typeTimer); this.typeTimer = null; this.typing = false;
    const shot = this.shotAt(this.index);
    const pages = splitPages(shot ? playerContent(shot) : '');
    this.renderWindowText(shot, pages[0] ?? '', true);
    this._typeShown = this._typeTotal;
    if (was) this._notifyTypingDone({ manual });
  }

  resetTyping() {
    clearInterval(this.typeTimer);
    this.typeTimer = null;
    this.typing = false;
  }

  /* 窗口形态的唯一出口：类名 + CG 黑边开关都从这里走，
     免得 applyWindow（脚本的 ChangeMessageWindow）和 applyWindowClass（contentType 兜底）互相覆盖 */
  setWindowMode(mode) {
    this.windowMode = mode;
    if (mode !== 'hidden') this._setLogStyle(mode === 'gf1' ? 'gf1' : 'avg');
    const cls = { avg: ' dialogue', full: ' full', mono: ' mono-box', cg: ' cg',
                  paper: ' paper', audio: ' audio' }[mode] ?? '';
    this.refs.win.className = 'avg-layer avg-window' + cls;
    this.refs.win.style.visibility = mode === 'hidden' ? 'hidden' : '';
    this.refs.stage.classList.toggle('cg-mode', mode === 'cg');
    this.refs.stage.classList.toggle('cg-style2', mode === 'cg' && !!window._utage?.cgStyle2);
    const plate = document.getElementById('stage-nameplate');
    if (plate) plate.classList.toggle('hidden', mode !== 'avg');
  }

  /* 窗口形态：剧本没发 ChangeMessageWindow 时才按 contentType 兜底 */
  applyWindowClass(shot) {
    if (this.windowMode) { this.setWindowMode(this.windowMode); return; }
    const type = shot.contentType || 3;
    const map = CONTENT_TYPES[type] || CONTENT_TYPES[3];
    this.setWindowMode(map.window || 'avg');
  }

  renderWindowText(shot, html, done) {
    const name = speakerNameOf(shot);
    this.setSpeakerName(name);
    const win = this.refs.win;
    const arrow = document.getElementById('next-arrow');
    if (done) {
      if (win.classList.contains('cg') && name) {
        this.refs.text.innerHTML = `<span class="sp-prefix">${escapeHtml(name)}:</span> ` + decorate(html);
      } else {
        this.refs.text.innerHTML = decorate(html) || '';
      }
      // iconBrPage：有正文且非全高时显示翻页箭头
      const showArrow = !!stripMarkup(html).trim() && !win.classList.contains('full') && !win.classList.contains('cg');
      arrow?.classList.toggle('hidden', !showArrow);
    }
  }

  /** 名字牌立刻切到本句说话人（不能等打字机打完，否则会慢一拍） */
  setSpeakerName(name) {
    const n = name || '';
    this.refs.speaker.textContent = n;
    const plate = this.refs.speaker.closest('.nameplate') || this.refs.speaker;
    plate.classList.toggle('hidden', !n || this.windowMode === 'hidden');
  }

  typeText(shot, html, plain) {
    /* 覆盖前先掐掉旧 interval：否则旧闭包跑完会 clearInterval 新 timer 并回写旧文案 */
    this.resetTyping();
    this.typing = true;
    const name = speakerNameOf(shot);
    this.setSpeakerName(name);
    /* TMP 富文本按**段**逐字揭示：色/相对字号/粗斜体在打字途中就要生效，
     * 不能像旧实现那样先显示 stripMarkup 的裸文本、打完才恢复样式。 */
    const segs = parseTmpSegments(html);
    let i = 0;
    /* 发字度量：官方每字间隔 = GetTimeSendChar()（1/SubtitlesSpeed，默认 33.3ms），
     * 乘以 --rate 是录制倍速。remaining 供 auto 等待（不能提前 finishTyping）。 */
    const interval = Math.max(4, Math.round(globalThis.PLAY_PACE.TYPE_MS / (this.rate || 1)));
    this._typeInterval = interval;
    this._typeTotal = plain.length;
    this._typeShown = 0;
    this._pageShownAt = performance.now();
    this._pageChars = plain.length;
    this._pageTypeMs = interval;
    this.refs.text.innerHTML = '<span class="caret"></span>';
    this.typeTimer = setInterval(() => {
      if (this.allSkipOpen) return;
      i += 1;
      this._typeShown = i;
      const slice = tmpRender(segs, i);
      const prefix = (this.refs.win.classList.contains('cg') && name)
        ? `<span class="sp-prefix">${escapeHtml(name)}:</span> ` : '';
      this.refs.text.innerHTML = prefix + slice + '<span class="caret"></span>';
      if (i >= plain.length) {
        clearInterval(this.typeTimer); this.typeTimer = null; this.typing = false;
        this.renderWindowText(shot, html, true);
        this._notifyTypingDone();
      }
    }, interval);
  }

  renderShot({instant = false, freeze = false} = {}) {
    const shot = this.shotAt(this.index);
    if (!shot) return;
    this.clearAutoTimer();
    this.resetTyping();
    this.playEnd = false;
    /* 本镜发字度量复位（官方每页 BeginPage 重置 deltaTimeSendMessageAll）。 */
    this._pageShownAt = 0; this._pageChars = 0; this._pageTypeMs = 0;
    this._typeTotal = 0; this._typeShown = 0;
    /* 换页 = 新页的自动播放阅读停留重新计时（见 _autoWaitMs ⑤）。 */
    this._autoDueAt = 0;
    /* 多立绘说话人高亮：优先用立绘 label（秘书↔白区工作人员男），
     * 显示名只给名字牌。 */
    this._focusSpeaker = shot.speakerLabel || speakerNameOf(shot) || '';
    this.setSpeakerName(speakerNameOf(shot));
    if (globalThis.StoryPortrait) {
      // 同时喂显示名和立绘 label，命中任一即可
      globalThis.StoryPortrait.focusSpeaker?.(shot.speakerLabel
        ? `${speakerNameOf(shot) || ''}|${shot.speakerLabel}`
        : this._focusSpeaker, shot.noGrayOut || []);
    }
    this.applyImages(shot);
    this.applyTweens(shot);
    this.applyWindowClass(shot);
    if (this.refs.voice) this.refs.voice.classList.toggle('hidden', !shot.voice);
    /* 三轨音频：BGM / SE / Voice（story-audio.js） */
    if (globalThis.StoryAudio) globalThis.StoryAudio.applyShot(shot);

    const pages = splitPages(playerContent(shot));
    const text = pages[0] ?? '';
    const plain = stripMarkup(text);

    if (shot.branch) {
      this.showChoices(shot);
      this.pushLog('', shot.branch.map((o) => '◆ ' + o.content).join('\n'));
      this.onShot?.(this.index);
      return;
    }
    this.closeChoices();

    if (instant || !plain) {
      this.renderWindowText(shot, text, true);
      this._typeShown = this._typeTotal = plain.length;
      this._pageShownAt = performance.now();
      this._pageChars = plain.length;
      this._pageTypeMs = globalThis.PLAY_PACE.TYPE_MS / (this.rate || 1);
    } else this.typeText(shot, text, plain);

    /* A-G11：日志要保留正文的 TMP 字号/颜色/强调（A07005 r23 size=20、
     * A10005 r76 color=#A6A6A6 等 758 行/258 本）。以前这里传的是 stripMarkup 后的
     * `plain` —— 真实 renderShot→pushLog 链路把标签提前剥掉，旧探针直接给 pushLog
     * 喂带标签数据所以看不出来。现在传原正文，由 pushLog 走 decorateTmp 安全转换，
     * 检索用单独存的纯文本（entry.plain）。 */
    this.pushLog(speakerNameOf(shot), text, {voice: shot.voice, book: shot.book, row: shot.row});
    this.onShot?.(this.index);
    /* autoContinue 仅在「连播/Auto」时直通；编辑选镜/定格一律停住 */
    if (shot.autoContinue && !shot.isEnd && this.effectiveAuto()) {
      const at = this.index;
      setTimeout(() => {
        if (this.logOpen || this.allSkipOpen || this.index !== at || !this.effectiveAuto()) return;
        if (this.typing) { this.finishTyping(); this.scheduleAuto(); return; }
        this.next();
      }, 500);
    }
    if (this.effectiveAuto() && !shot.branch) this.scheduleAuto();
  }

  showChoices(shot) {
    this.openChoices((shot.branch || []).map((opt) => ({
      label: opt.content,
      choose: () => {
        this.pushLog('', '▶ ' + opt.content);
        const target = toWireIndex(this.story, opt.jumpAct);
        if (target != null) {
          this.index = target;
          this.renderShot();
        } else toast('jumpAct 无效');
      },
    })));
  }

  openChoices(options) {
    if (!options.length) return;
    this.closeChoices({ restoreFocus: false });
    this.clearAutoTimer();
    const { choices, stage } = this.refs;
    this._choiceInert = [...stage.querySelectorAll(':scope > :is(.avg-topbar, .avg-window, .gf1-chrome)')]
      .filter((el) => !el.inert);
    for (const el of this._choiceInert) el.inert = true;
    choices.setAttribute('role', 'dialog');
    choices.setAttribute('aria-label', '剧情选项');
    choices.setAttribute('aria-modal', 'true');
    choices.tabIndex = -1;
    const buttons = options.map(({ label, choose }, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'choice';
      button.dataset.n = String(index + 1);
      button.textContent = label;
      for (const part of ['plate', 'highlight', 'icon']) {
        const decoration = document.createElement('span');
        decoration.className = 'choice-' + part;
        decoration.setAttribute('aria-hidden', 'true');
        button.prepend(decoration);
      }
      button.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (!button.isConnected || !choices.classList.contains('on')) return;
        this.closeChoices();
        choose();
      });
      return button;
    });
    choices.replaceChildren(...buttons);
    choices.classList.add('on');
    choices.onkeydown = (ev) => {
      const index = buttons.indexOf(ev.target);
      const previous = ev.key === 'ArrowUp' || (ev.key === 'Tab' && ev.shiftKey);
      if (!['Tab', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(ev.key)) return;
      ev.preventDefault();
      let next = previous ? (index < 0 ? buttons.length - 1 : index - 1) : index + 1;
      if (ev.key === 'Home') next = 0;
      if (ev.key === 'End') next = buttons.length - 1;
      buttons[(next + buttons.length) % buttons.length].focus();
    };
    choices.focus({ preventScroll: true });
  }

  closeChoices({ restoreFocus = true } = {}) {
    const { choices, stage } = this.refs;
    const focused = choices.contains(document.activeElement);
    choices.classList.remove('on');
    choices.replaceChildren();
    choices.onkeydown = null;
    for (const el of this._choiceInert || []) el.inert = false;
    this._choiceInert = null;
    if (restoreFocus && focused) stage.focus({ preventScroll: true });
  }

  applyImages(shot) {
    for (const img of shot.images || []) {
      if (img.delete) { this.stageImages.delete(img.imgId); continue; }
      this.stageImages.set(img.imgId, {
        imgId: img.imgId, type: img.imgType, path: img.imgPath,
        alpha: img.alpha ?? 1, pos: img.posId ?? (img.imgType === 3 ? 2 : 0),
        dark: !!img.isDark,
      });
    }
  }

  applyTweens(shot) {
    for (const tw of shot.imgTween || []) {
      const cur = this.stageImages.get(tw.imgId);
      if (!cur) continue;
      if (tw.alpha !== undefined) cur.alpha = tw.alpha;
      if (tw.posId !== undefined) cur.pos = tw.posId;
      if (tw.isDark !== undefined) cur.dark = !!tw.isDark;
      if (tw.imgPath) cur.path = tw.imgPath;
    }
    this.paintStage();
  }

  paintStage() {
    /* Utage 指令流模式下舞台归 UtageStage 独占。
     * 编辑器的 stageImages 在该模式下恒为空，若继续执行会：
     *   1) 把 UtageStage.paintBg 刚画好的真背景刷成 sceneCss(undefined) 的默认渐变；
     *   2) 因 keep 为空把 #stage-charas 的子节点全部 remove()，
     *      而 StoryPortrait.slots 仍持有这些已脱 DOM 的元素 → 立绘再也挂不回去。
     * 单一数据源，二选一。 */
    if (window._utage && window._utage.timeline.length) return;
    const bgs = []; const sprites = [];
    for (const img of this.stageImages.values()) {
      if (img.type === 2) bgs.push(img);
      else if (img.type === 3) sprites.push(img);
    }
    const bg = this.refs.bg;
    const mainBg = bgs.filter((b) => b.alpha > 0.01).pop() || bgs[0];
    bg.style.background = sceneCss(mainBg?.path);
    bg.style.opacity = mainBg ? String(Math.max(0.05, mainBg.alpha)) : '1';

    const host = this.refs.charas;
    const keep = new Set();
    const visible = sprites.filter((s) => s.alpha > 0.01);
    visible.forEach((s) => {
      keep.add(String(s.imgId));
      let el = host.querySelector(`[data-img-id="${s.imgId}"]`);
      const name = CHARACTERS[guessHeroId(s.path)] || prettifyPath(s.path);
      const color = CHAR_PALETTE[name] || CHAR_PALETTE['默认'];
      const pos = [1, 2, 3].includes(s.pos) ? s.pos : 2;
      if (!el) {
        el = document.createElement('div');
        el.dataset.imgId = s.imgId;
        el.dataset.charName = name;
        el.innerHTML = `<div class="body" style="background:linear-gradient(180deg, ${color}bb, ${color}44 55%, #0b0c0eee)"><div class="face-dot"></div></div><div class="tag">${escapeHtml(name)}</div>`;
        host.append(el);
        el.classList.add('enter');
      }
      el.dataset.charName = name;
      /* 说话人高亮（B-06）：官方 GrayOutController 不按人数分叉，单人站场同样压暗
       * 非说话者（旁白/无 speaker 时保持 isDark 显式值）。 */
      let dark = !!s.dark;
      const sp = this._focusSpeaker;
      if (sp) dark = !namesMatchSpeaker(sp, name);
      el.className = `chara pos-${pos}` + (dark ? ' dark' : '');
      el.style.opacity = String(Math.min(1, Math.max(0, s.alpha)));
    });
    for (const el of [...host.children]) {
      if (!keep.has(el.dataset.imgId)) el.remove();
    }
  }

  /* ---------- 日志（带 book/row/voice 与独立试听） ----------
   * 官方 GF1 日志窗每项带 Btn_Sound：只试听该句配音，不推进剧情、不动打字机。
   * 旧实现只存 speaker/text，voice 引用与出处丢了，日志项没法试听也没法回查。 */
  pushLog(speaker, text, meta = {}) {
    if (!text && !speaker) return;
    const v = meta.voice || null;
    const entry = {
      speaker,
      /* text 保留原正文（TMP 标签原样），tmpHtml 是安全转换后的显示 HTML；
       * 检索/去标签场景统一用 plain（stripMarkup 结果），不要拿 text 当纯文本。 */
      text,
      plain: typeof stripMarkup === 'function' ? stripMarkup(text || '') : String(text || ''),
      /* 日志项保留 TMP 富文本样式（color/size/b/i/u）——旧实现 escapeHtml(text)
       * 把标签全吃掉，回看时颜色/字号丢失（A-G11）。tmpHtml 已对内部文字转义。 */
      tmpHtml: typeof decorateTmp === 'function' ? decorateTmp(text || '') : '',
      book: meta.book || '',
      row: meta.row != null && meta.row !== '' && Number.isFinite(Number(meta.row)) ? Number(meta.row) : null,
      voiceRef: v ? String(v.ref || '') : '',
      voice1: v ? String(v.voice1 || '') : '',
    };
    this.logs.push(entry);
    const itemHtml = (l, i) => {
      const canPlay = !!(l.voiceRef || l.voice1);
      const play = canPlay
        ? `<button class="log-play" type="button" data-i="${i}" aria-label="${escapeHtml(l.speaker ? `试听${l.speaker}的配音` : '试听配音')}"></button>`
        : '';
      return `<div class="log-item" data-i="${i}" data-book="${escapeHtml(l.book)}"`
        + ` data-row="${l.row == null ? '' : l.row}" data-voice="${escapeHtml(l.voiceRef)}"`
        + ` data-voice1="${escapeHtml(l.voice1)}">${play}<div class="log-line">`
        + (l.speaker ? `<div class="sp">${escapeHtml(l.speaker)}</div>` : '')
        + `<div class="log-text">${l.tmpHtml || escapeHtml(l.text || '')}</div></div></div>`;
    };
    const { logBody } = this.refs;
    const followEnd = this.logOpen && logBody.scrollHeight - logBody.scrollTop - logBody.clientHeight < 2;
    logBody.insertAdjacentHTML('beforeend', itemHtml(entry, this.logs.length - 1));
    if (followEnd) logBody.scrollTop = logBody.scrollHeight;
  }

  /** 日志项独立试听：只播 voice 轨，不触发 next()/不写分镜。 */
  _wireLogPlayback() {
    this.refs.logBody.addEventListener('click', (ev) => {
      const btn = ev.target && ev.target.closest ? ev.target.closest('.log-play') : null;
      if (!this.logOpen || !btn) return;
      ev.stopPropagation();
      const i = Number(btn.dataset.i);
      const l = this.logs[i];
      if (!l) return;
      const A = globalThis.StoryAudio;
      if (!A?.previewVoice || !A.resolveVoice) { toast('音频模块未加载'); return; }
      const target = A.resolveVoice({ voice: l.voiceRef, voice1: l.voice1 });
      if (!target || !target.resolved) { toast('该日志项没有可试听的配音'); return; }
      A.previewVoice(target);
    });
  }

  get logOpen() {
    return this.refs.log.classList.contains('on');
  }

  _saveLogScroll() {
    const { log, logBody } = this.refs;
    this._logScroll ||= {};
    this._logScroll[log.dataset.logStyle] = { top: logBody.scrollTop, count: this.logs.length };
  }

  _restoreLogScroll() {
    const { log, logBody } = this.refs;
    const position = this._logScroll?.[log.dataset.logStyle];
    logBody.scrollTop = position?.count === this.logs.length ? position.top : logBody.scrollHeight;
  }

  _setLogStyle(style) {
    const { log } = this.refs;
    if (log.dataset.logStyle === style) return;
    if (this.logOpen) this._saveLogScroll();
    log.dataset.logStyle = style;
    const close = document.getElementById('log-close');
    close.tabIndex = style === 'gf1' ? -1 : 0;
    if (this.logOpen) {
      this._restoreLogScroll();
      if (style === 'gf1' && document.activeElement === close) this.refs.logBody.focus({ preventScroll: true });
    }
  }

  resetLog() {
    if (this.logOpen) globalThis.StoryAudio?.stopPreviewVoice?.();
    this.refs.log.classList.remove('on');
    document.getElementById('ctrl-log').classList.remove('on');
    this.logs = [];
    this.refs.logBody.replaceChildren();
    this._logScroll = null;
    this._logReturnFocus = null;
  }

  toggleLog(open = !this.logOpen, source = document.activeElement) {
    if (this.logOpen === open) return;
    const { log, logBody, stage: stageElement } = this.refs;
    if (!open) this._saveLogScroll();
    log.classList.toggle('on', open);
    document.getElementById('ctrl-log').classList.toggle('on', open);
    if (open) {
      this.clearAutoTimer();
      this._autoDueAt = 0;         // 日志期间不累计阅读停留；关闭后按当前页重新计时
      this._logReturnFocus = stageElement.contains(source) ? source : stageElement;
      this._restoreLogScroll();
      const focusTarget = log.dataset.logStyle === 'gf1' ? logBody : document.getElementById('log-close');
      focusTarget.focus({ preventScroll: true });
      return;
    }
    globalThis.StoryAudio?.stopPreviewVoice?.();
    if (log.contains(document.activeElement) || document.activeElement === document.body) {
      const trigger = this._logReturnFocus;
      const restore = trigger?.getClientRects().length ? trigger : stageElement;
      restore.focus({ preventScroll: true });
    }
    this._logReturnFocus = null;
    const stage = window._utage;
    if (stage?.resumeFromLog()) return;
    if (this._skipReadMode) stage?.beginReadSkip();
    else if (this.effectiveAuto()) this.scheduleAuto();
  }

  get allSkipOpen() {
    return !!this._allSkipDialog?.open;
  }

  applySkipControls() {
    const config = globalThis._utage?.skipConfig;
    const mode = config?.mode;
    const ordinary = config?.source ? mode !== 2 : ![2, 4, 6].includes(mode);
    // Mode 1 has an internal dialog path, but SetButton hides the All Skip button.
    // Keep the local single-book confirmation for direct books without an AVG record.
    const all = mode == null || (mode > 1 && mode !== 4 && mode !== 5 && mode !== 6);
    for (const [id, visible] of [['ctrl-skip', ordinary], ['gf1-btn-skip', ordinary],
      ['ctrl-skipall', all], ['gf1-btn-skipall', all]]) {
      const button = document.getElementById(id);
      if (button) button.hidden = !visible;
    }
  }

  openAllSkipConfirm() {
    const stage = globalThis._utage;
    if (this.allSkipOpen || !stage?.timeline.length || stage._scenarioEnded) return;
    const config = stage.skipConfig;
    // Modes 5/6 use the game-level MessageBox/AutoClose path. CN 2D has no such entries.
    if (config && (config.source || ![1, 2, 3].includes(config.mode))) return;
    if (config && config.mode !== 1 && !config.content) {
      this._finishAllSkip(stage);
      return;
    }

    const dialog = document.createElement('dialog');
    dialog.id = 'allskip-confirm';
    dialog.setAttribute('aria-labelledby', 'allskip-title');
    dialog.setAttribute('aria-describedby', 'allskip-content');
    dialog.innerHTML = `
      <h2 id="allskip-title"></h2>
      <p id="allskip-content"></p>
      <div class="allskip-actions">
        <button id="allskip-cancel" type="button" autofocus>取消</button>
        <button id="allskip-ok" type="button">全部跳过</button>
      </div>`;
    dialog.querySelector('#allskip-title').textContent = config?.title || '全部跳过';
    dialog.querySelector('#allskip-content').textContent = config
      ? config.content
      : '结束当前剧本。';
    dialog.querySelector('#allskip-cancel').onclick = () => this.closeAllSkipConfirm();
    dialog.querySelector('#allskip-ok').onclick = () => {
      if (this._allSkipDialog !== dialog) return;
      this.closeAllSkipConfirm(false);
      this._finishAllSkip(stage);
    };
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      this.closeAllSkipConfirm();
    });
    this._allSkipDialog = dialog;
    this._allSkipPausedAt = performance.now();
    this.clearAutoTimer();
    stage.pauseForAllSkip();
    document.body.append(dialog);
    dialog.showModal();
  }

  closeAllSkipConfirm(resume = true) {
    const dialog = this._allSkipDialog;
    if (!dialog) return;
    this._allSkipDialog = null;
    dialog.close();
    dialog.remove();
    if (!resume) return;
    const elapsed = performance.now() - this._allSkipPausedAt;
    if (this._autoDueAt) this._autoDueAt += elapsed;
    if (this._pageShownAt) this._pageShownAt += elapsed;
    const stage = globalThis._utage;
    stage?.resumeAfterAllSkip();
    if (this._skipReadMode) stage?.beginReadSkip();
    else if (this.effectiveAuto()) this.scheduleAuto();
  }

  _finishAllSkip(stage) {
    if (globalThis._utage !== stage || stage._scenarioEnded) return;
    const config = stage.skipConfig;
    const remainingBooks = config?.books.slice(config.at + 1) || [];
    // The game advances the scenario index to the final entry, then ends once.
    stage.endScenario('skipall', { recordId: config?.recordId ?? null, remainingBooks });
  }

  /* ================= A-G4：已读历史（gf2-read-history） ================= */

  /** 懒加载已读表（对象：book → {row: ts}）。坏数据/旧格式一律当空表，不阻塞播放。 */
  loadReadHistory() {
    const empty = Object.create(null);
    try {
      const raw = (globalThis.localStorage && localStorage.getItem(READ_HISTORY_KEY)) || '';
      if (!raw) return empty;
      const obj = JSON.parse(raw);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return empty;
      const out = Object.create(null);
      for (const book of Object.keys(obj)) {
        const rows = obj[book];
        if (!rows || typeof rows !== 'object' || Array.isArray(rows)) continue;
        const clean = Object.create(null);
        for (const key of Object.keys(rows)) {
          if (key.startsWith(READ_PAGE_PREFIX)) {
            const entry = rows[key];
            if (!Number.isInteger(entry?.page) || entry.page < 0) continue;
            clean[key] = { page: entry.page, at: readHistoryRecordTime(entry), row: entry.row ?? null };
            continue;
          }
          const n = Number(key);
          if (!Number.isInteger(n) || n < 0) continue;
          const ts = Number(rows[key]);
          clean[String(n)] = Number.isFinite(ts) ? ts : 0;
        }
        if (Object.keys(clean).length) out[String(book)] = clean;
      }
      return out;
    } catch (_) {
      return empty;
    }
  }

  _ensureReadHistory() {
    if (!this._readHistory) this._readHistory = this.loadReadHistory();
    return this._readHistory;
  }

  /** 已读表快照（探针/检查器；深拷贝，不暴露内部引用）。 */
  readHistorySnapshot() {
    const hist = this._ensureReadHistory();
    const out = {};
    for (const book of Object.keys(hist)) {
      const rows = {};
      for (const [key, entry] of Object.entries(hist[book])) {
        rows[key] = typeof entry === 'object' ? { ...entry } : entry;
      }
      out[book] = rows;
    }
    return out;
  }

  /** 查询当前页所在的剧情标签，数字行键兼容旧版存档。 */
  isReadRow(book, row, page) {
    const b = String(book == null ? '' : book);
    const n = Number(row);
    if (!b || row == null || !Number.isInteger(n) || n < 0) return false;
    const rows = this._ensureReadHistory()[b];
    if (!rows) return false;
    if (Object.prototype.hasOwnProperty.call(rows, String(n))) return true;
    const stage = globalThis._utage;
    if (page === undefined && stage?.book === b) page = stage._readPageForRow?.(n);
    if (!page) return false;
    return rows[READ_PAGE_PREFIX + page.label]?.page >= page.page;
  }

  /** 某本书已读的最大 row（官方「label→最大页号」口径的本仓等价；-1 = 无记录）。 */
  readMaxRow(book) {
    const rows = this._ensureReadHistory()[String(book == null ? '' : book)];
    if (!rows) return -1;
    let max = -1;
    for (const [key, entry] of Object.entries(rows)) {
      const row = key.startsWith(READ_PAGE_PREFIX) ? entry.row : Number(key);
      if (Number.isInteger(row)) max = Math.max(max, row);
    }
    return max;
  }

  /** 保留按行写入入口，供现有工具写入旧格式的记录。 */
  markRowRead(book, row) {
    const b = String(book == null ? '' : book);
    const n = Number(row);
    if (!b || !Number.isInteger(n) || n < 0) return false;
    const hist = this._ensureReadHistory();
    const rows = hist[b] || (hist[b] = Object.create(null));
    const key = String(n);
    if (Object.prototype.hasOwnProperty.call(rows, key)) return false;
    rows[key] = Date.now();
    this.applyReadHistoryCaps(hist);
    this._scheduleReadHistorySave();
    return true;
  }

  /** AdvReadHistorySaveData.AddReadPage：每个剧情标签只记录结束过的最大页号。 */
  markPageRead(book, page) {
    if (!book || !page) return false;
    const hist = this._ensureReadHistory();
    const rows = hist[book] || (hist[book] = Object.create(null));
    const key = READ_PAGE_PREFIX + page.label;
    const previous = rows[key];
    if (previous?.page >= page.page) return false;
    rows[key] = { page: page.page, at: Date.now(), row: page.lastTextRow ?? previous?.row ?? null };
    this.applyReadHistoryCaps(hist);
    this._scheduleReadHistorySave();
    return true;
  }

  /** 上限/裁剪（官方无上限，localStorage 不能无限长）：
   *  · 书数 > READ_HISTORY_MAX_BOOKS → 丢「最大时间戳最旧」的书；
   *  · 单本行数 > READ_HISTORY_MAX_ROWS → 丢时间戳最旧的行；
   *  · 全局行数 > READ_HISTORY_MAX_TOTAL_ROWS → 按时间戳丢最旧的行。
   *  返回 {books, rows} 统计（probe 用它验上限）。 */
  applyReadHistoryCaps(hist) {
    const target = hist || this._ensureReadHistory();
    const books = Object.keys(target);
    if (books.length > READ_HISTORY_MAX_BOOKS) {
      const rank = books.map((b) => {
        let max = 0;
        const rows = target[b] || {};
        for (const k of Object.keys(rows)) max = Math.max(max, readHistoryRecordTime(rows[k]));
        return { b, max };
      }).sort((a, c) => a.max - c.max);
      for (const { b } of rank.slice(0, books.length - READ_HISTORY_MAX_BOOKS)) delete target[b];
    }
    let rowsTotal = 0;
    for (const b of Object.keys(target)) {
      const rows = target[b];
      if (!rows || typeof rows !== 'object') { delete target[b]; continue; }
      const keys = Object.keys(rows);
      if (keys.length > READ_HISTORY_MAX_ROWS) {
        keys.sort((a, c) => readHistoryRecordTime(rows[a]) - readHistoryRecordTime(rows[c]));
        for (const k of keys.slice(0, keys.length - READ_HISTORY_MAX_ROWS)) delete rows[k];
      }
      const left = Object.keys(rows).length;
      if (!left) delete target[b];
      rowsTotal += left;
    }
    /* 全局兜底：总行数超限时按时间戳丢最旧（跨书）。 */
    if (rowsTotal > READ_HISTORY_MAX_TOTAL_ROWS) {
      const pairs = [];
      for (const b of Object.keys(target)) {
        const rows = target[b];
        for (const k of Object.keys(rows)) pairs.push({ b, k, ts: readHistoryRecordTime(rows[k]) });
      }
      pairs.sort((a, c) => a.ts - c.ts);
      for (const { b, k } of pairs.slice(0, pairs.length - READ_HISTORY_MAX_TOTAL_ROWS)) {
        const rows = target[b];
        if (rows) { delete rows[k]; if (!Object.keys(rows).length) delete target[b]; }
      }
      rowsTotal = READ_HISTORY_MAX_TOTAL_ROWS;
    }
    return { books: Object.keys(target).length, rows: rowsTotal };
  }

  _scheduleReadHistorySave() {
    if (this._readHistorySaveTimer) return;
    this._readHistorySaveTimer = setTimeout(() => {
      this._readHistorySaveTimer = null;
      this.flushReadHistory();
    }, READ_HISTORY_SAVE_DELAY);
  }

  /** 落盘（80ms 合并写；跳读 50ms/页时不会逐页 stringify）。 */
  flushReadHistory() {
    if (this._readHistorySaveTimer) {
      clearTimeout(this._readHistorySaveTimer);
      this._readHistorySaveTimer = null;
    }
    if (!this._readHistory) return false;
    const write = () => {
      localStorage.setItem(READ_HISTORY_KEY, JSON.stringify(this._readHistory));
    };
    try {
      write();
      return true;
    } catch (_) {
      /* 配额满/隐私模式：再裁一次重试，仍失败就只在内存里用（不抛穿播放）。 */
      try {
        this.applyReadHistoryCaps(this._readHistory);
        write();
        return true;
      } catch (_) {
        return false;
      }
    }
  }

  /** 已读表 + 跳读状态（探针/检查器可观测汇总）。 */
  readHistoryStats() {
    const hist = this._ensureReadHistory();
    let rows = 0;
    for (const book of Object.keys(hist)) rows += Object.keys(hist[book]).length;
    return {
      key: READ_HISTORY_KEY,
      books: Object.keys(hist).length,
      rows,
      maxBooks: READ_HISTORY_MAX_BOOKS,
      maxRowsPerBook: READ_HISTORY_MAX_ROWS,
      maxTotalRows: READ_HISTORY_MAX_TOTAL_ROWS,
      skipMode: this._skipReadMode === true,
      skipReason: this._skipReadReason || '',
      skipCount: this._readSkipCount | 0,
      skipSpeed: this._skipReadSpeed,
    };
  }

  /** 清空已读表（调试/探针用；不对外暴露按钮）。 */
  clearReadHistory() {
    this._readHistory = Object.create(null);
    try { localStorage.removeItem(READ_HISTORY_KEY); } catch (_) { /* 隐私模式 */ }
    return true;
  }

  /* ================= A-G4：跳读模式（官方 CheckSkip + SkipSpeed=20） ================= */

  /** 新增「跳读」按钮：不动 index.html / 不改既有 ctrl-skip（整本跳过）语义。
   *  插在 tb-right 的「跳过」之前，复用既有 `.tb-txt` 样式与 skip 图标。 */
  _installSkipReadButton() {
    if (typeof document === 'undefined') return null;
    const host = document.querySelector('#avg-topbar .tb-right') || document.getElementById('avg-topbar');
    if (!host) return null;
    const existing = document.getElementById('ctrl-skipread');
    if (existing) { this._skipReadBtn = existing; return existing; }
    const btn = document.createElement('button');
    btn.className = 'tb-txt';
    btn.type = 'button';
    btn.id = 'ctrl-skipread';
    btn.title = '跳读（已读页快进；遇未读页/选项停下）';
    btn.innerHTML = '<img src="assets/gf2ui/ic_skip.png" alt=""><span>跳读</span>';
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.toggleSkipRead();
    });
    const skipBtn = document.getElementById('ctrl-skip');
    if (skipBtn && skipBtn.parentElement === host) host.insertBefore(btn, skipBtn);
    else host.appendChild(btn);
    this._skipReadBtn = btn;
    return btn;
  }

  _syncSkipReadUI() {
    const body = document.body;
    if (body && body.dataset) body.dataset.skipMode = this._skipReadMode ? 'read' : 'off';
    const btn = document.getElementById('ctrl-skipread') || this._skipReadBtn;
    if (!btn) return;
    btn.classList.toggle('on', this._skipReadMode === true);
    btn.title = this._skipReadMode
      ? '跳读中（点击关闭；遇未读页/选项自动停）'
      : '跳读（已读页快进；遇未读页/选项停下）';
    const label = btn.querySelector('span');
    if (label) label.textContent = this._skipReadMode ? '跳读中' : '跳读';
  }

  /** 开/关跳读。开 = 交给 UtageStage.beginReadSkip 起拍（已读页 50ms/页）；
   *  关 = 掐节拍 + 归位可观测状态。reason 记 `_skipReadReason`（unread/choice/
   *  video/ended/manual/tap/auto/toggle）。 */
  setSkipRead(on, reason = '') {
    const next = !!on;
    if (next && globalThis._utage?.autoPlay === true) return false;
    const was = this._skipReadMode === true;
    this._skipReadMode = next;
    if (!next) {
      if (reason) this._skipReadReason = reason;
      this._syncSkipReadUI();
      const U = globalThis._utage;
      if (U && typeof U.cancelReadSkip === 'function') U.cancelReadSkip();
      if (was && (this._skipReadReason === 'unread' || this._skipReadReason === 'choice'
        || this._skipReadReason === 'video')) {
        toast(`跳读停止：${this._skipReadReason === 'unread' ? '遇到未读页'
          : this._skipReadReason === 'choice' ? '遇到选项' : '遇到视频'}`);
      }
      return false;
    }
    if (was) return true;
    this._readSkipCount = 0;
    this._readSkipLog = [];
    this._skipReadReason = '';
    if (this.auto) this.setAuto(false);
    this._syncSkipReadUI();
    const U = globalThis._utage;
    if (U && Array.isArray(U.timeline) && U.timeline.length
      && typeof U.beginReadSkip === 'function') U.beginReadSkip();
    /* beginReadSkip 可能在第一拍就判定未读/选项而立刻关掉 —— 返回真实状态。 */
    return this._skipReadMode === true;
  }

  /** 按钮入口：没在播剧本/正处于选项时不开（官方 EnableSkip 的可用性门）。 */
  toggleSkipRead() {
    if (this._skipReadMode) { this.setSkipRead(false, 'toggle'); toast('跳读：已关闭'); return false; }
    const U = globalThis._utage;
    if (!(U && Array.isArray(U.timeline) && U.timeline.length)) {
      toast('跳读：当前没有可执行的 Utage 剧本');
      return false;
    }
    if (U._pendingSelection) { toast('跳读：选项处不能跳读'); return false; }
    if (!this.setSkipRead(true)) return false;
    /* 起拍后可能立刻在未读页停（reason=unread），此时由 setSkipRead 的停止提示说明。 */
    if (this._skipReadMode) toast('跳读：已读页快进；遇未读页/选项停');
    return true;
  }
}
