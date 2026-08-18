import {
  PlayerConfiguration,
  PlayerContinuousChannel,
  PlayerInterruption,
  PlayerItem
} from '../core/player.models';

export type PlaybackMode = 'PLAYLIST' | 'CANAL_CONTINUO';
export type PlaybackRole = 'PLAYLIST' | 'MAIN' | 'INTERRUPTION';

export type ExecutionStatus =
  | 'RUNNING'
  | 'PAUSED'
  | 'STOPPED';

export type PlaybackPhase =
  | 'INITIALIZING'
  | 'MAIN'
  | 'BREAK'
  | 'TRANSITION'
  | 'ERROR';

export type RendererEvent =
  | RendererEventIdentity & { type: 'READY' }
  | RendererEventIdentity & { type: 'PLAYING'; positionSeconds?: number }
  | RendererEventIdentity & { type: 'PAUSED'; positionSeconds?: number }
  | RendererEventIdentity & { type: 'ENDED' }
  | RendererEventIdentity & { type: 'ERROR' };

export interface RendererEventIdentity {
  role: PlaybackRole;
  generation: number;
  sourceId?: number;
}

export type ExecutionSegmentType = 'MAIN' | 'BREAK';

export interface ExecutionSegment {
  type: ExecutionSegmentType;
  role: PlaybackRole;
  item: PlayerItem | null;
  index: number;
  sourceId?: number;
  generation: number;
  resumeStrategy: 'PERSIST' | 'RESTART' | 'SNAPSHOT';
}

export interface GlobalPlayhead {
  activeSegment: ExecutionSegmentType;
  mainIndex: number;
  breakIndex: number;
  mainPositionSeconds: number;
}

export interface PlaybackExecutionHost {
  setSegment(segment: ExecutionSegment): void;
  activateLayer(role: PlaybackRole): void;
  revealLayer(role: PlaybackRole): void;
  hideLayer(role: PlaybackRole): void;
  clearLayer(role: PlaybackRole): void;
  pauseRenderer(role: PlaybackRole): void;
  playRenderer(role: PlaybackRole, seekSeconds: number): void;
  restartRenderer(role: PlaybackRole): void;
  fadeAudioOut(role: PlaybackRole, durationMs: number): void;
  rendererPositionSeconds(role: PlaybackRole): number | null;
  mediaEnded(): void;
  log(message: string, payload?: unknown): void;
  warn(message: string, payload?: unknown): void;
}

export class ExecutionTimeline {
  readonly mainItems: PlayerItem[];
  readonly interruptions: PlayerInterruption[];
  mainIndex = 0;
  breakQueueIndex = 0;

  constructor(mainItems: PlayerItem[], interruptions: PlayerInterruption[]) {
    this.mainItems = [...mainItems].sort((first, second) => first.ordem - second.ordem);
    this.interruptions = [...interruptions];
  }

  currentMain(): PlayerItem | null {
    return this.mainItems[this.mainIndex] ?? null;
  }

  advanceMain(): PlayerItem | null {
    if (!this.mainItems.length) {
      return null;
    }
    this.mainIndex = (this.mainIndex + 1) % this.mainItems.length;
    return this.currentMain();
  }

  previousMain(): PlayerItem | null {
    if (!this.mainItems.length) {
      return null;
    }
    this.mainIndex = (this.mainIndex - 1 + this.mainItems.length) % this.mainItems.length;
    return this.currentMain();
  }

  intervalQueue(): PlayerInterruption[] {
    return this.interruptions
      .filter((item) => item.tipoAgendamento === 'INTERVALO' && item.itens?.length)
      .sort((first, second) =>
        (first.ordem ?? first.prioridade ?? 0) - (second.ordem ?? second.prioridade ?? 0)
        || first.id - second.id
      );
  }

  isNextInterval(interruption: PlayerInterruption): boolean {
    const queue = this.intervalQueue();
    if (!queue.length) {
      return true;
    }
    return queue[this.breakQueueIndex % queue.length]?.id === interruption.id;
  }

  markIntervalExecuted(interruption: PlayerInterruption): void {
    if (interruption.tipoAgendamento !== 'INTERVALO') {
      return;
    }
    const queue = this.intervalQueue();
    if (!queue.length) {
      return;
    }
    const index = queue.findIndex((item) => item.id === interruption.id);
    this.breakQueueIndex = index >= 0 ? (index + 1) % queue.length : this.breakQueueIndex;
  }
}

export class PlaybackExecution {
  status: ExecutionStatus = 'STOPPED';
  phase: PlaybackPhase = 'INITIALIZING';
  mode: PlaybackMode = 'PLAYLIST';
  role: PlaybackRole = 'PLAYLIST';
  currentItem: PlayerItem | null = null;
  currentMainIndex = 0;
  currentBreakIndex = 0;
  remainingDurationMs: number | null = null;
  remainingUntilNextBreakMs: number | null = null;

  private continuousChannel: PlayerContinuousChannel | null = null;
  private timeline: ExecutionTimeline | null = null;
  private mainItem: PlayerItem | null = null;
  private mainItems: PlayerItem[] = [];
  private mainPositionFallbackSeconds = 0;
  private mainStartedAt = 0;
  private lastMainResumeAt = 0;
  private lastInterruptionEndedAt = 0;
  private returnContext: BreakReturnContext | null = null;
  private activeItems: PlayerItem[] = [];
  private pendingItems: PlayerItem[] | null = null;
  private currentIndex = 0;
  private mediaTimer?: number;
  private mediaTimerDueAt = 0;
  private transitionTimer?: number;
  private interruptionTimer?: number;
  private interruptionTimerDueAt = 0;
  private pausedSnapshot: PausedSnapshot | null = null;
  private generation = 0;
  private mainRendererGeneration = 0;
  private breakRendererGeneration = 0;
  private timerGeneration = 0;
  private channelProgramSignature: string | null = null;
  private youtubeLoadTimer?: number;
  private readonly youtubePlaybackGenerations = new Map<PlaybackRole, number>();

  constructor(private readonly host: PlaybackExecutionHost) {}

  applyConfiguration(value: PlayerConfiguration | null): void {
    this.host.log('configuration received', this.configurationSummary(value));
    if (value?.executionPlan) {
      this.applyExecutionPlan(value);
      return;
    }
    if (value?.programacao?.tipo === 'CANAL' && value.programacao.canal?.bases?.length) {
      const signature = this.buildChannelProgramSignature(value);
      if (signature && signature === this.channelProgramSignature && this.mode === 'CANAL_CONTINUO') {
        this.refreshChannelProgram(value.programacao.canal.bases, value.programacao.canal.blocos || []);
        return;
      }
      this.channelProgramSignature = signature;
      this.applyChannelProgram(value.programacao.canal.bases, value.programacao.canal.blocos || []);
      return;
    }
    this.channelProgramSignature = null;
    if (value?.programacao?.tipo === 'PLAYLIST') {
      this.applyPlaylistItems(value?.itens ?? []);
      return;
    }
    if (value?.modo === 'CANAL_CONTINUO' && value.canalContinuo?.fontePrincipal) {
      this.applyContinuousChannel(value.canalContinuo);
      return;
    }
    this.applyPlaylistItems(value?.itens ?? []);
  }

  applyPlaylistItems(value: PlayerItem[]): void {
    const ordered = [...(value ?? [])].sort((first, second) => first.ordem - second.ordem);
    this.host.log('items input applied', {
      count: ordered.length,
      items: ordered.map((item) => this.itemSummary(item))
    });
    if (this.currentItem) {
      this.pendingItems = ordered;
      this.host.log('items queued while current item is playing', {
        pendingCount: ordered.length,
        current: this.itemSummary(this.currentItem)
      });
      return;
    }
    this.channelProgramSignature = null;
    this.continuousChannel = null;
    this.mode = 'PLAYLIST';
    this.role = 'PLAYLIST';
    this.applyItems(ordered);
  }

  onImageLoaded(): void {
    this.onRendererEvent(this.rendererEvent('READY', this.role));
  }

  onVideoReady(): void {
    this.onRendererEvent(this.rendererEvent('READY', this.role));
  }

  onExternalLoaded(role: PlaybackRole = this.role): void {
    const loadGeneration = this.generationForRole(role);
    const resumeSeconds = this.currentYoutubeResumeSeconds();
    this.host.log('youtube loaded', {
      ...this.summary(),
      role,
      resumeSeconds,
      generation: loadGeneration
    });
    this.clearYoutubeLoadTimer();
    this.youtubeLoadTimer = window.setTimeout(() => {
      this.youtubeLoadTimer = undefined;
      this.handleExternalReady(role, resumeSeconds, loadGeneration);
    }, YOUTUBE_LOAD_SETTLE_MS);
  }

  onExternalEnded(role: PlaybackRole = this.role): void {
    this.onRendererEvent(this.rendererEvent('ENDED', role));
  }

  onMediaEnded(): void {
    this.onRendererEvent(this.rendererEvent('ENDED', this.role));
  }

  onMediaError(): void {
    this.onRendererEvent(this.rendererEvent('ERROR', this.role));
  }

  onRendererEvent(event: RendererEvent): void {
    if (!this.isCurrentRendererEvent(event)) {
      this.host.log('renderer event ignored because token is stale', {
        event,
        mainRendererToken: this.mainRendererGeneration,
        breakRendererToken: this.breakRendererGeneration,
        activeRole: this.role
      });
      return;
    }
    if (event.role !== this.role && event.type !== 'PAUSED') {
      this.host.log('renderer event ignored because layer is not active', {
        event,
        activeRole: this.role,
        phase: this.phase
      });
      return;
    }
    if (event.type === 'READY') {
      this.handleRendererReady(event.role);
      return;
    }
    if (event.type === 'ENDED') {
      if (event.role === 'MAIN') {
        this.mainPositionFallbackSeconds = 0;
        this.host.log('timeline main ended', this.summary());
      }
      this.host.log('renderer ended', this.summary());
      this.startTransition();
      return;
    }
    if (event.type === 'ERROR') {
      this.phase = 'ERROR';
      this.host.warn('renderer error, advancing playback', this.summary());
      this.startTransition();
      return;
    }
    if (event.type === 'PAUSED' && event.positionSeconds !== undefined && event.role === 'MAIN') {
      this.mainPositionFallbackSeconds = Math.max(0, event.positionSeconds);
    }
    if (event.type === 'PAUSED' && this.status === 'RUNNING') {
      this.host.log('renderer native pause ignored because execution is running', this.summary());
      this.host.playRenderer(event.role, 0);
    }
  }

  play(): void {
    if (this.status === 'RUNNING') {
      return;
    }
    const snapshot = this.pausedSnapshot;
    this.pausedSnapshot = null;
    this.status = 'RUNNING';
    if (snapshot?.phaseBeforePause) {
      this.phase = snapshot.phaseBeforePause;
    }
    if (snapshot?.wasTransitioning && snapshot.transitionRemainingMs !== null) {
      this.scheduleTransition(snapshot.transitionRemainingMs);
    }
    this.host.playRenderer(this.role, 0);
    if (snapshot?.mediaRemainingMs !== null && snapshot?.mediaRemainingMs !== undefined) {
      this.scheduleMediaTimer(snapshot.mediaRemainingMs);
    }
    if (snapshot?.interruptionRemainingMs !== null && snapshot?.interruptionRemainingMs !== undefined) {
      this.scheduleInterruptionTimer(snapshot.interruptionRemainingMs, undefined, false);
    }
  }

  pause(): void {
    if (this.isPaused()) {
      return;
    }
    const wasTransitioning = this.phase === 'TRANSITION' && this.transitionTimer !== undefined;
    this.pausedSnapshot = {
      phaseBeforePause: this.phase,
      mediaRemainingMs: this.mediaTimer !== undefined ? Math.max(0, this.mediaTimerDueAt - Date.now()) : this.remainingDurationMs,
      interruptionRemainingMs: this.interruptionTimer !== undefined
        ? Math.max(0, this.interruptionTimerDueAt - Date.now())
        : this.remainingUntilNextBreakMs,
      transitionRemainingMs: wasTransitioning ? TRANSITION_DURATION_MS : null,
      wasTransitioning
    };
    this.remainingDurationMs = this.pausedSnapshot.mediaRemainingMs;
    this.remainingUntilNextBreakMs = this.pausedSnapshot.interruptionRemainingMs;
    this.clearMediaTimer();
    this.clearInterruptionTimer();
    this.clearTransitionTimer();
    this.host.pauseRenderer(this.role);
    this.status = 'PAUSED';
  }

  next(): void {
    if (this.isPaused()) {
      return;
    }
    this.clearMediaTimer();
    this.clearInterruptionTimer();
    this.clearTransitionTimer();
    this.advance();
  }

  previous(): void {
    if (this.isPaused()) {
      return;
    }
    this.clearMediaTimer();
    this.clearInterruptionTimer();
    this.clearTransitionTimer();
    if (this.role === 'INTERRUPTION') {
      this.currentIndex = this.previousIndex(this.activeItems, this.currentIndex);
      this.setCurrent(this.activeItems[this.currentIndex] ?? null, 'INTERRUPTION');
      return;
    }
    if (this.isContinuousMain()) {
      this.currentMainIndex = this.previousIndex(this.mainItems, this.currentMainIndex);
      this.mainItem = this.mainItems[this.currentMainIndex] ?? null;
      this.mainPositionFallbackSeconds = 0;
      this.setCurrent(this.mainItem, 'MAIN');
      return;
    }
    this.currentIndex = this.previousIndex(this.activeItems, this.currentIndex);
    this.setCurrent(this.activeItems[this.currentIndex] ?? null, this.role);
  }

  restart(): void {
    this.clearMediaTimer();
    this.mainPositionFallbackSeconds = this.role === 'MAIN' ? 0 : this.mainPositionFallbackSeconds;
    this.remainingDurationMs = null;
    this.host.restartRenderer(this.role);
    if (this.currentItem?.midia.tipo === 'IMAGEM') {
      this.onImageLoaded();
    } else if (this.currentItem?.midia.tipo === 'VIDEO') {
      this.scheduleVideoTimer();
    } else if (this.currentItem?.midia.tipo === 'FONTE_EXTERNA') {
      this.host.playRenderer(this.role, 0);
      this.scheduleExternalTimer();
    }
  }

  destroy(): void {
    this.stop();
  }

  stop(): void {
    this.clearMediaTimer();
    this.clearTransitionTimer();
    this.clearInterruptionTimer();
    this.clearYoutubeLoadTimer();
    this.timerGeneration += 1;
    this.status = 'STOPPED';
    this.phase = 'INITIALIZING';
    this.host.clearLayer('MAIN');
    this.host.clearLayer('INTERRUPTION');
  }

  currentYoutubeResumeSeconds(): number {
    return this.role === 'MAIN' && this.mainPositionFallbackSeconds > 0
      ? Math.floor(this.mainPositionFallbackSeconds)
      : 0;
  }

  summary(): Record<string, unknown> {
    return {
      mode: this.mode,
      role: this.role,
      state: this.status,
      phase: this.phase,
      currentIndex: this.currentIndex,
      current: this.itemSummary(this.currentItem),
      main: this.itemSummary(this.mainItem),
      mainPositionFallbackSeconds: this.mainPositionFallbackSeconds,
      mainRendererToken: this.mainRendererGeneration,
      breakRendererToken: this.breakRendererGeneration,
      remainingDurationMs: this.remainingDurationMs,
      remainingUntilNextBreakMs: this.remainingUntilNextBreakMs,
      currentBreakIndex: this.currentBreakIndex,
      returnContext: this.returnContext
    };
  }

  private applyExecutionPlan(value: PlayerConfiguration): void {
    const plan = value.executionPlan;
    if (!plan) {
      return;
    }
    if (plan.tipoAlvo === 'PROGRAMACAO' && plan.programacao?.canal?.bases?.length) {
      this.applyChannelProgram(plan.programacao.canal.bases, plan.programacao.canal.blocos || []);
      return;
    }
    if (plan.tipoAlvo === 'PLAYLIST') {
      this.applyPlaylistItems(plan.itens?.length ? plan.itens : value.itens);
      return;
    }
    if (plan.tipoAlvo === 'MIDIA' && plan.itens?.length) {
      this.applyPlaylistItems(plan.itens);
      return;
    }
    if (plan.tipoAlvo === 'GRADE') {
      this.host.warn('grade execution plan received; temporal grade switching is deferred', {
        gradeId: plan.grade?.id,
        itemCount: plan.grade?.itens?.length ?? 0
      });
      const first = plan.grade?.itens?.[0];
      if (first?.programacao?.canal?.bases?.length) {
        this.applyChannelProgram(first.programacao.canal.bases, first.programacao.canal.blocos || []);
        return;
      }
      this.applyPlaylistItems(first?.itens ?? plan.itens ?? value.itens);
      return;
    }
    this.applyPlaylistItems(plan.itens ?? value.itens);
  }

  private handleRendererReady(role: PlaybackRole): void {
    this.host.log('renderer ready', {
      ...this.summary(),
      role,
      resumeSeconds: this.mainPositionFallbackSeconds
    });
    this.host.revealLayer(role);
    this.clearMediaTimer();
    if (this.status !== 'RUNNING') {
      this.host.pauseRenderer(role);
      this.remainingDurationMs = this.defaultCurrentDurationMs();
      return;
    }
    this.host.playRenderer(role, role === 'MAIN' ? this.mainPositionFallbackSeconds : 0);
    if (this.isContinuousMain() && role === 'MAIN') {
      this.markMainStarted();
      this.scheduleNextInterruption();
      return;
    }
    if (this.currentItem?.midia.tipo === 'VIDEO') {
      this.scheduleVideoTimer();
      return;
    }
    if (this.currentItem?.midia.tipo === 'FONTE_EXTERNA') {
      this.scheduleExternalTimer();
      return;
    }
    this.scheduleMediaTimer(this.defaultCurrentDurationMs());
  }

  private defaultCurrentDurationMs(): number {
    if (this.currentItem?.midia.tipo === 'FONTE_EXTERNA') {
      return Math.max(1, this.currentItem.duracaoSegundos ?? DEFAULT_YOUTUBE_VIDEO_SECONDS) * 1000;
    }
    return Math.max(1, this.currentItem?.duracaoSegundos ?? 5) * 1000;
  }

  private startTransition(): void {
    if (this.phase === 'TRANSITION' || this.isPaused()) {
      this.host.log('transition ignored', {
        transitionInProgress: this.phase === 'TRANSITION',
        paused: this.isPaused(),
        current: this.itemSummary(this.currentItem)
      });
      return;
    }
    this.host.log('transition started', this.summary());
    this.clearMediaTimer();
    this.phase = 'TRANSITION';
    this.host.hideLayer(this.role);
    this.host.fadeAudioOut(this.role, TRANSITION_DURATION_MS);
    this.host.pauseRenderer(this.role);
    this.scheduleTransition(TRANSITION_DURATION_MS);
  }

  private scheduleTransition(delayMs: number): void {
    this.clearTransitionTimer();
    const generation = this.timerGeneration;
    this.transitionTimer = window.setTimeout(() => {
      if (generation !== this.timerGeneration || this.isPaused()) {
        return;
      }
      this.transitionTimer = undefined;
      this.advance();
    }, delayMs);
  }

  private advance(): void {
    this.host.log('advance requested', {
      role: this.role,
      currentIndex: this.currentIndex,
      activeCount: this.activeItems.length,
      current: this.itemSummary(this.currentItem)
    });
    if (this.role === 'INTERRUPTION' && this.currentIndex >= this.activeItems.length - 1) {
      this.resumeMain();
      return;
    }
    if (this.isContinuousMain()) {
      this.advanceMainAfterNaturalEnd();
      return;
    }
    if (this.pendingItems) {
      const pending = this.pendingItems;
      this.pendingItems = null;
      this.applyItems(pending);
      return;
    }
    if (this.activeItems.length === 0) {
      this.setCurrent(null, this.role);
      return;
    }
    this.currentIndex = (this.currentIndex + 1) % this.activeItems.length;
    this.setCurrent(this.activeItems[this.currentIndex], this.role);
  }

  private applyItems(items: PlayerItem[]): void {
    this.host.log('playlist applied', {
      count: items.length,
      items: items.map((item) => this.itemSummary(item))
    });
    this.stopTimersOnly();
    this.mode = 'PLAYLIST';
    this.role = 'PLAYLIST';
    this.status = 'RUNNING';
    this.phase = 'MAIN';
    this.activeItems = items;
    this.currentIndex = 0;
    this.setCurrent(items[0] ?? null, 'PLAYLIST');
  }

  private setCurrent(item: PlayerItem | null, role: PlaybackRole): void {
    const previousGeneration = this.generationForRole(role);
    const generation = previousGeneration + 1;
    if (role === 'MAIN' || role === 'PLAYLIST') {
      this.mainRendererGeneration = generation;
    } else {
      this.breakRendererGeneration = generation;
    }
    this.generation = Math.max(this.generation + 1, generation);
    this.clearMediaTimer();
    this.clearTransitionTimer();
    this.clearYoutubeLoadTimer();
    this.currentItem = item;
    this.role = role;
    this.phase = role === 'INTERRUPTION' ? 'BREAK' : 'MAIN';
    this.remainingDurationMs = null;
    this.host.setSegment({
      type: role === 'INTERRUPTION' ? 'BREAK' : 'MAIN',
      role,
      item,
      index: role === 'INTERRUPTION' ? this.currentIndex : this.currentMainIndex,
      sourceId: item?.id,
      generation,
      resumeStrategy: role === 'MAIN' ? 'PERSIST' : 'RESTART'
    });
  }

  private scheduleVideoTimer(): void {
    this.clearMediaTimer();
    const generation = this.timerGeneration;
    const duration = this.currentItem?.duracaoSegundos;
    if (duration && duration > 0) {
      this.scheduleMediaTimer(duration * 1000);
    }
  }

  private scheduleExternalTimer(): void {
    this.clearMediaTimer();
    const duration = this.currentItem?.duracaoSegundos;
    this.scheduleMediaTimer(Math.max(1, duration ?? DEFAULT_YOUTUBE_VIDEO_SECONDS) * 1000);
  }

  private scheduleMediaTimer(delayMs: number): void {
    this.clearMediaTimer();
    if (this.isPaused()) {
      this.remainingDurationMs = delayMs;
      return;
    }
    const generation = this.timerGeneration;
    this.remainingDurationMs = delayMs;
    this.mediaTimerDueAt = Date.now() + delayMs;
    this.host.log('media timer scheduled', {
      delayMs,
      dueAt: new Date(this.mediaTimerDueAt).toISOString(),
      current: this.itemSummary(this.currentItem)
    });
    this.mediaTimer = window.setTimeout(() => {
      if (generation !== this.timerGeneration || this.isPaused()) {
        return;
      }
      this.onRendererEvent(this.rendererEvent('ENDED', this.role));
    }, delayMs);
  }

  private clearMediaTimer(): void {
    if (this.mediaTimer !== undefined) {
      window.clearTimeout(this.mediaTimer);
      this.mediaTimer = undefined;
    }
    this.mediaTimerDueAt = 0;
  }

  private clearTransitionTimer(): void {
    if (this.transitionTimer !== undefined) {
      window.clearTimeout(this.transitionTimer);
      this.transitionTimer = undefined;
    }
  }

  private clearYoutubeLoadTimer(): void {
    if (this.youtubeLoadTimer !== undefined) {
      window.clearTimeout(this.youtubeLoadTimer);
      this.youtubeLoadTimer = undefined;
    }
  }

  private applyContinuousChannel(channel: PlayerContinuousChannel): void {
    this.host.log('continuous channel applied', {
      main: this.itemSummary(channel.fontePrincipal),
      interruptions: channel.interrupcoes.map((interruption) => this.interruptionSummary(interruption))
    });
    this.stopTimersOnly();
    this.continuousChannel = channel;
    this.mode = 'CANAL_CONTINUO';
    this.status = 'RUNNING';
    this.phase = 'MAIN';
    this.role = 'MAIN';
    this.mainItem = channel.fontePrincipal;
    this.mainItems = [channel.fontePrincipal];
    this.timeline = new ExecutionTimeline(this.mainItems, channel.interrupcoes);
    this.currentMainIndex = 0;
    this.returnContext = null;
    this.currentBreakIndex = 0;
    this.activeItems = [channel.fontePrincipal];
    this.currentIndex = 0;
    this.mainPositionFallbackSeconds = 0;
    this.mainStartedAt = 0;
    this.lastMainResumeAt = Date.now();
    this.setCurrent(channel.fontePrincipal, 'MAIN');
  }

  private applyChannelProgram(bases: PlayerItem[], blocos: PlayerInterruption[]): void {
    const orderedBases = [...bases].sort((first, second) => first.ordem - second.ordem);
    this.host.log('channel program applied', {
      bases: orderedBases.map((item) => this.itemSummary(item)),
      blocks: blocos.map((interruption) => this.interruptionSummary(interruption))
    });
    this.applyContinuousChannel({
      fontePrincipal: orderedBases[0],
      interrupcoes: blocos
    });
    this.mainItems = orderedBases;
    this.timeline = new ExecutionTimeline(orderedBases, blocos);
    this.currentMainIndex = 0;
  }

  private refreshChannelProgram(bases: PlayerItem[], blocos: PlayerInterruption[]): void {
    const orderedBases = [...bases].sort((first, second) => first.ordem - second.ordem);
    this.mainItems = orderedBases;
    this.timeline = new ExecutionTimeline(orderedBases, blocos);
    const currentMainIndex = orderedBases.findIndex((item) => item.id === this.mainItem?.id);
    this.currentMainIndex = currentMainIndex >= 0 ? currentMainIndex : this.currentMainIndex;
    if (currentMainIndex >= 0) {
      this.mainItem = orderedBases[currentMainIndex];
    }
    if (this.role === 'MAIN' && this.currentItem?.id === this.mainItem?.id) {
      this.currentItem = this.mainItem;
    }
    this.continuousChannel = this.mainItem
      ? {
          fontePrincipal: this.mainItem,
          interrupcoes: blocos
        }
      : null;
    this.host.log('channel program refreshed without playback reset', {
      bases: orderedBases.map((item) => this.itemSummary(item)),
      blocks: blocos.map((interruption) => this.interruptionSummary(interruption)),
      current: this.itemSummary(this.currentItem),
      main: this.itemSummary(this.mainItem)
    });
  }

  private isContinuousMain(): boolean {
    return this.mode === 'CANAL_CONTINUO' && this.role === 'MAIN';
  }

  private markMainStarted(): void {
    if (!this.mainStartedAt) {
      this.mainStartedAt = Date.now();
    }
    this.lastMainResumeAt = Date.now();
  }

  private scheduleNextInterruption(): void {
    this.clearInterruptionTimer();
    if (this.status !== 'RUNNING' || this.role !== 'MAIN' || this.phase !== 'MAIN') {
      this.host.log('interruption scheduler skipped outside active main', this.summary());
      return;
    }
    if (!this.continuousChannel?.interrupcoes?.length) {
      this.host.log('no interruptions to schedule');
      return;
    }
    const candidate = this.nextInterruptionDelay();
    if (!candidate) {
      this.host.warn('no interruption candidate found', {
        interruptions: this.continuousChannel.interrupcoes.map((interruption) => this.interruptionSummary(interruption)),
        intervalQueue: this.intervalInterruptionQueue().map((interruption) => interruption.id)
      });
      return;
    }
    this.host.log('next interruption selected', {
      delayMs: candidate.delayMs,
      dueAt: new Date(Date.now() + candidate.delayMs).toISOString(),
      interruption: this.interruptionSummary(candidate.interruption)
    });
    this.scheduleInterruptionTimer(candidate.delayMs, candidate.interruption);
  }

  private nextInterruptionDelay(): InterruptionCandidate | null {
    const now = new Date();
    const candidates = this.continuousChannel?.interrupcoes
      .filter((item) => item.itens?.length)
      .map((interruption) => ({
        interruption,
        delayMs: this.delayForInterruption(interruption, now)
      }))
      .filter((item) => item.delayMs !== null) as InterruptionCandidate[] | undefined;
    if (!candidates?.length) {
      return null;
    }
    return candidates.sort((first, second) =>
      first.delayMs - second.delayMs
      || this.schedulePriority(first.interruption, second.interruption)
    )[0];
  }

  private schedulePriority(first: PlayerInterruption, second: PlayerInterruption): number {
    const firstHorario = first.tipoAgendamento === 'HORARIO';
    const secondHorario = second.tipoAgendamento === 'HORARIO';
    if (firstHorario !== secondHorario) {
      return firstHorario ? -1 : 1;
    }
    return second.prioridade - first.prioridade || first.id - second.id;
  }

  private delayForInterruption(interruption: PlayerInterruption, now: Date): number | null {
    if (interruption.tipoAgendamento === 'INTERVALO') {
      if (!this.isNextIntervalInterruption(interruption)) {
        this.host.log('interval interruption waiting queue turn', {
          interruption: this.interruptionSummary(interruption),
          queue: this.intervalInterruptionQueue().map((item) => item.id),
          currentBreakIndex: this.currentBreakIndex
        });
        return null;
      }
      const intervalo = Math.max(1, interruption.intervaloSegundos ?? 0) * 1000;
      return Math.max(0, this.lastMainResumeAt + intervalo - now.getTime());
    }
    const next = (interruption.horarios || [])
      .map((time) => nextOccurrence(time, now))
      .filter((date): date is Date => date !== null)
      .filter((date) => !this.wasScheduledInterruptionExecuted(interruption.id, date))
      .sort((first, second) => first.getTime() - second.getTime())[0];
    return next ? Math.max(0, next.getTime() - now.getTime()) : null;
  }

  private playInterruption(interruption: PlayerInterruption): void {
    if (this.isPaused()) {
      this.remainingUntilNextBreakMs = this.interruptionTimer !== undefined
        ? Math.max(0, this.interruptionTimerDueAt - Date.now())
        : this.remainingUntilNextBreakMs;
      return;
    }
    if (Date.now() - this.lastInterruptionEndedAt < INTERRUPTION_COOLDOWN_MS) {
      this.host.warn('interruption skipped by cooldown', {
        cooldownMs: INTERRUPTION_COOLDOWN_MS,
        sinceLastEndMs: Date.now() - this.lastInterruptionEndedAt,
        interruption: this.interruptionSummary(interruption)
      });
      this.scheduleNextInterruption();
      return;
    }
    this.host.log('interruption starting', {
      interruption: this.interruptionSummary(interruption),
      currentMain: this.itemSummary(this.mainItem),
      currentPlayback: this.itemSummary(this.currentItem),
      mainPositionFallbackSeconds: this.mainPositionFallbackSeconds,
      returnContext: this.returnContext
    });
    if (!this.returnContext) {
      this.returnContext = { kind: 'INTERRUPTED_MAIN', mainIndex: this.currentMainIndex };
    }
    this.pauseMain();
    this.phase = 'BREAK';
    this.activeItems = [...interruption.itens].sort((first, second) => first.ordem - second.ordem);
    this.currentIndex = 0;
    this.setCurrent(this.activeItems[0] ?? null, 'INTERRUPTION');
    this.markScheduledInterruptionExecuted(interruption);
    this.markIntervalInterruptionExecuted(interruption);
  }

  private pauseMain(): void {
    const rendererPosition = this.host.rendererPositionSeconds('MAIN');
    const elapsed = (Date.now() - this.lastMainResumeAt) / 1000;
    this.mainPositionFallbackSeconds = Math.max(
      0,
      rendererPosition ?? (this.mainPositionFallbackSeconds + elapsed)
    );
    this.host.log('main paused', {
      elapsed,
      mainPositionFallbackSeconds: this.mainPositionFallbackSeconds,
      main: this.itemSummary(this.mainItem),
      rendererPosition,
      fallbackUsed: rendererPosition === null
    });
    this.host.pauseRenderer('MAIN');
    this.host.hideLayer('MAIN');
  }

  private resumeMain(): void {
    this.host.log('main resume requested', {
      main: this.itemSummary(this.mainItem),
      mainPositionFallbackSeconds: this.mainPositionFallbackSeconds,
      returnContext: this.returnContext
    });
    this.clearMediaTimer();
    this.lastInterruptionEndedAt = Date.now();
    this.host.hideLayer('INTERRUPTION');
    this.host.clearLayer('INTERRUPTION');
    if (this.returnContext?.kind === 'MAIN_FINISHED_BEFORE_BREAK') {
      this.advanceMainIndex();
      this.returnContext = null;
      this.activeItems = this.mainItem ? [this.mainItem] : [];
      this.currentIndex = 0;
      this.setCurrent(this.mainItem, 'MAIN');
      return;
    }
    this.returnContext = null;
    this.activeItems = this.mainItem ? [this.mainItem] : [];
    this.currentIndex = 0;
    this.currentItem = this.mainItem;
    this.role = 'MAIN';
    this.phase = 'MAIN';
    this.host.activateLayer('MAIN');
    this.host.revealLayer('MAIN');
    this.host.playRenderer('MAIN', 0);
    this.markMainStarted();
    this.scheduleNextInterruption();
  }

  private advanceMainAfterNaturalEnd(): void {
    const candidate = this.nextInterruptionDelay();
    if (candidate && candidate.delayMs <= BLOCK_ANTICIPATION_SECONDS * 1000) {
      this.host.log('natural end anticipates interruption instead of next base', {
        delayMs: candidate.delayMs,
        interruption: this.interruptionSummary(candidate.interruption)
      });
      this.returnContext = { kind: 'MAIN_FINISHED_BEFORE_BREAK', mainIndex: this.currentMainIndex };
      this.playInterruption(candidate.interruption);
      return;
    }
    this.advanceMainIndex();
    this.activeItems = this.mainItem ? [this.mainItem] : [];
    this.currentIndex = 0;
    this.setCurrent(this.mainItem, 'MAIN');
  }

  private advanceMainIndex(): void {
    if (!this.mainItems.length) {
      this.mainItem = null;
      return;
    }
    this.currentMainIndex = (this.currentMainIndex + 1) % this.mainItems.length;
    this.mainItem = this.mainItems[this.currentMainIndex];
    this.mainPositionFallbackSeconds = 0;
    if (this.timeline) {
      this.timeline.mainIndex = this.currentMainIndex;
    }
    this.host.log('main index advanced', {
      mainIndex: this.currentMainIndex,
      main: this.itemSummary(this.mainItem)
    });
  }

  private handleExternalReady(role: PlaybackRole, resumeSeconds: number, loadGeneration: number): void {
    const item = this.itemForRole(role);
    if (loadGeneration !== this.generationForRole(role) || item?.midia.tipo !== 'FONTE_EXTERNA') {
      this.host.log('youtube ready ignored because generation changed', {
        role,
        loadGeneration,
        currentGeneration: this.generationForRole(role),
        current: this.itemSummary(item)
      });
      return;
    }
    if (role !== this.role) {
      this.host.log('youtube ready ignored because layer is not active', {
        role,
        activeRole: this.role,
        loadGeneration
      });
      return;
    }
    if (this.youtubePlaybackGenerations.get(role) === loadGeneration) {
      return;
    }
    this.youtubePlaybackGenerations.set(role, loadGeneration);
    if (this.status === 'RUNNING') {
      this.host.playRenderer(role, resumeSeconds);
    }
    this.host.revealLayer(role);
    if (this.isPaused()) {
      this.host.pauseRenderer(role);
      this.remainingDurationMs = Math.max(1, item?.duracaoSegundos ?? DEFAULT_YOUTUBE_VIDEO_SECONDS) * 1000;
      return;
    }
    if (this.isContinuousMain() && role === 'MAIN') {
      this.markMainStarted();
      this.scheduleNextInterruption();
      return;
    }
    this.scheduleExternalTimer();
  }

  private clearInterruptionTimer(): void {
    if (this.interruptionTimer !== undefined) {
      window.clearTimeout(this.interruptionTimer);
      this.interruptionTimer = undefined;
    }
    this.interruptionTimerDueAt = 0;
  }

  private scheduleInterruptionTimer(delayMs: number, interruption?: PlayerInterruption, enforceMinimum = true): void {
    this.clearInterruptionTimer();
    if (this.isPaused()) {
      this.remainingUntilNextBreakMs = delayMs;
      return;
    }
    const targetInterruption = interruption ?? this.nextInterruptionDelay()?.interruption;
    if (!targetInterruption) {
      return;
    }
    const effectiveDelay = enforceMinimum ? Math.max(delayMs, MIN_MAIN_PLAY_MS) : delayMs;
    const generation = this.timerGeneration;
    this.remainingUntilNextBreakMs = effectiveDelay;
    this.interruptionTimerDueAt = Date.now() + effectiveDelay;
    this.host.log('interruption timer scheduled', {
      requestedDelayMs: delayMs,
      effectiveDelayMs: effectiveDelay,
      enforceMinimum,
      dueAt: new Date(this.interruptionTimerDueAt).toISOString(),
      interruption: this.interruptionSummary(targetInterruption)
    });
    this.interruptionTimer = window.setTimeout(() => {
      if (generation !== this.timerGeneration || this.isPaused()) {
        return;
      }
      this.playInterruption(targetInterruption);
    }, effectiveDelay);
  }

  private intervalInterruptionQueue(): PlayerInterruption[] {
    return this.timeline?.intervalQueue() ?? [];
  }

  private isNextIntervalInterruption(interruption: PlayerInterruption): boolean {
    return this.timeline?.isNextInterval(interruption) ?? true;
  }

  private markIntervalInterruptionExecuted(interruption: PlayerInterruption): void {
    if (interruption.tipoAgendamento !== 'INTERVALO') {
      return;
    }
    const queue = this.intervalInterruptionQueue();
    if (!queue.length) {
      return;
    }
    this.timeline?.markIntervalExecuted(interruption);
    this.currentBreakIndex = this.timeline?.breakQueueIndex ?? this.currentBreakIndex;
    this.host.log('interval interruption queue advanced', {
      executed: interruption.id,
      nextIndex: this.currentBreakIndex,
      queue: queue.map((item) => item.id)
    });
  }

  private wasScheduledInterruptionExecuted(id: number, date: Date): boolean {
    return window.localStorage.getItem(executionKey(id, date)) === '1';
  }

  private markScheduledInterruptionExecuted(interruption: PlayerInterruption): void {
    if (interruption.tipoAgendamento !== 'HORARIO') {
      return;
    }
    const now = new Date();
    const current = (interruption.horarios || [])
      .map((time) => occurrenceToday(time, now))
      .filter((date): date is Date => date !== null)
      .find((date) => Math.abs(now.getTime() - date.getTime()) <= 60_000);
    if (current) {
      window.localStorage.setItem(executionKey(interruption.id, current), '1');
    }
  }

  private stopTimersOnly(): void {
    this.timerGeneration += 1;
    this.clearMediaTimer();
    this.clearTransitionTimer();
    this.clearInterruptionTimer();
    this.clearYoutubeLoadTimer();
    this.pausedSnapshot = null;
  }

  private isPaused(): boolean {
    return this.status === 'PAUSED';
  }

  private rendererEvent(type: RendererEvent['type'], role: PlaybackRole): RendererEvent {
    return {
      type,
      role,
      generation: this.generationForRole(role),
      sourceId: this.itemForRole(role)?.id
    } as RendererEvent;
  }

  private isCurrentRendererEvent(event: RendererEvent): boolean {
    const expectedGeneration = this.generationForRole(event.role);
    const currentItem = this.itemForRole(event.role);
    return event.generation === expectedGeneration
      && (event.sourceId === undefined || event.sourceId === currentItem?.id);
  }

  private generationForRole(role: PlaybackRole): number {
    return role === 'INTERRUPTION'
      ? this.breakRendererGeneration
      : this.mainRendererGeneration;
  }

  private itemForRole(role: PlaybackRole): PlayerItem | null {
    if (role === 'INTERRUPTION') {
      return this.role === 'INTERRUPTION' ? this.currentItem : this.activeItems[this.currentIndex] ?? null;
    }
    return role === 'MAIN' ? this.mainItem : this.currentItem;
  }

  private previousIndex(items: PlayerItem[], index: number): number {
    if (!items.length) {
      return 0;
    }
    return (index - 1 + items.length) % items.length;
  }

  private configurationSummary(value: PlayerConfiguration | null): Record<string, unknown> {
    return {
      estado: value?.estado,
      modo: value?.modo,
      telaId: value?.tela?.id,
      versaoConfiguracao: value?.tela?.versaoConfiguracao,
      executionPlan: value?.executionPlan
        ? {
            tipoAlvo: value.executionPlan.tipoAlvo,
            alvoId: value.executionPlan.alvoId,
            itens: value.executionPlan.itens?.map((item) => this.itemSummary(item)) ?? []
          }
        : null,
      playlist: value?.playlist ? { id: value.playlist.id, versao: value.playlist.versao } : null,
      itens: value?.itens?.map((item) => this.itemSummary(item)) ?? [],
      programacao: value?.programacao
        ? {
            id: value.programacao.id,
            nome: value.programacao.nome,
            tipo: value.programacao.tipo,
            versao: value.programacao.versao,
            bases: value.programacao.canal?.bases.map((item) => this.itemSummary(item)) ?? [],
            blocos: value.programacao.canal?.blocos.map((interruption) => this.interruptionSummary(interruption)) ?? []
          }
        : null
    };
  }

  private buildChannelProgramSignature(value: PlayerConfiguration): string | null {
    const canal = value.programacao?.canal;
    if (!value.programacao || !canal) {
      return null;
    }
    return JSON.stringify({
      telaId: value.tela.id,
      versaoConfiguracao: value.tela.versaoConfiguracao,
      programacaoId: value.programacao.id,
      programacaoVersao: value.programacao.versao,
      bases: canal.bases
        .map((item) => ({ id: item.id, midiaId: item.midia.id, ordem: item.ordem }))
        .sort((first, second) => first.ordem - second.ordem || first.id - second.id),
      blocos: canal.blocos
        .map((bloco) => ({
          id: bloco.id,
          ordem: bloco.ordem,
          tipoAgendamento: bloco.tipoAgendamento,
          intervaloSegundos: bloco.intervaloSegundos,
          horarios: bloco.horarios,
          prioridade: bloco.prioridade,
          playlistId: bloco.playlist?.id,
          playlistVersao: bloco.playlist?.versao,
          itens: bloco.itens
            .map((item) => ({ id: item.id, midiaId: item.midia.id, ordem: item.ordem }))
            .sort((first, second) => first.ordem - second.ordem || first.id - second.id)
        }))
        .sort((first, second) => (first.ordem ?? 0) - (second.ordem ?? 0) || first.id - second.id)
    });
  }

  private itemSummary(item: PlayerItem | null | undefined): Record<string, unknown> | null {
    if (!item) {
      return null;
    }
    return {
      itemId: item.id,
      ordem: item.ordem,
      duracaoSegundos: item.duracaoSegundos,
      midiaId: item.midia.id,
      nome: item.midia.nome,
      tipo: item.midia.tipo,
      provedor: item.midia.provedor,
      tipoConteudo: item.midia.tipoConteudo,
      hasUrl: Boolean(item.midia.url),
      urlExpiraEm: item.midia.urlExpiraEm
    };
  }

  private interruptionSummary(interruption: PlayerInterruption): Record<string, unknown> {
    return {
      id: interruption.id,
      ordem: interruption.ordem,
      tipoAgendamento: interruption.tipoAgendamento,
      intervaloSegundos: interruption.intervaloSegundos,
      prioridade: interruption.prioridade,
      playlist: interruption.playlist ? {
        id: interruption.playlist.id,
        nome: interruption.playlist.nome,
        versao: interruption.playlist.versao
      } : null,
      itemCount: interruption.itens?.length ?? 0,
      itens: (interruption.itens ?? []).map((item) => this.itemSummary(item))
    };
  }
}

interface PausedSnapshot {
  phaseBeforePause: PlaybackPhase;
  mediaRemainingMs: number | null;
  interruptionRemainingMs: number | null;
  transitionRemainingMs: number | null;
  wasTransitioning: boolean;
}

interface BreakReturnContext {
  kind: 'INTERRUPTED_MAIN' | 'MAIN_FINISHED_BEFORE_BREAK';
  mainIndex: number;
}

interface InterruptionCandidate {
  interruption: PlayerInterruption;
  delayMs: number;
}

const TRANSITION_DURATION_MS = 500;
const DEFAULT_YOUTUBE_VIDEO_SECONDS = 3600;
const MIN_MAIN_PLAY_MS = 10_000;
const INTERRUPTION_COOLDOWN_MS = 10_000;
const BLOCK_ANTICIPATION_SECONDS = 60;
const YOUTUBE_LOAD_SETTLE_MS = 750;

function nextOccurrence(value: string, now: Date): Date | null {
  const today = occurrenceToday(value, now);
  if (!today) {
    return null;
  }
  if (today.getTime() >= now.getTime() - 1000) {
    return today;
  }
  return new Date(today.getTime() + 24 * 60 * 60 * 1000);
}

function occurrenceToday(value: string, now: Date): Date | null {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) {
    return null;
  }
  const date = new Date(now);
  date.setHours(Number(match[1]), Number(match[2]), 0, 0);
  return date;
}

function executionKey(id: number, date: Date): string {
  return `clicktv:interruption:${id}:${date.toISOString().slice(0, 10)}:${date.getHours()}:${date.getMinutes()}`;
}
