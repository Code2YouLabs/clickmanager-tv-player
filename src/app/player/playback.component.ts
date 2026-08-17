import {
  Component,
  EventEmitter,
  HostListener,
  Input,
  OnDestroy,
  Output
} from '@angular/core';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import {
  PlayerConfiguration,
  PlayerContinuousChannel,
  PlayerInterruption,
  PlayerItem
} from '../core/player.models';

@Component({
  selector: 'app-playback',
  standalone: true,
  templateUrl: './playback.component.html',
  styleUrl: './playback.component.scss'
})
export class PlaybackComponent implements OnDestroy {
  @Output() readonly mediaChange = new EventEmitter<number | undefined>();

  currentItem: PlayerItem | null = null;
  mediaUrl = '';
  youtubeUrl: SafeResourceUrl | null = null;
  mediaVisible = false;

  private activeItems: PlayerItem[] = [];
  private continuousChannel: PlayerContinuousChannel | null = null;
  private playbackMode: PlaybackMode = 'PLAYLIST';
  private playbackState: PlaybackState = 'INITIALIZING';
  private playbackRole: PlaybackRole = 'PLAYLIST';
  private mainItem: PlayerItem | null = null;
  private mainItems: PlayerItem[] = [];
  private mainIndex = 0;
  private advanceBaseAfterBreak = false;
  private mainStartedAt = 0;
  private mainResumeSeconds = 0;
  private lastMainResumeAt = 0;
  private lastInterruptionEndedAt = 0;
  private intervalInterruptionIndex = 0;
  private interruptionTimer?: number;
  private interruptionTimerDueAt = 0;
  private pausedInterruptionRemainingMs: number | null = null;
  private pendingItems: PlayerItem[] | null = null;
  private currentIndex = 0;
  private mediaTimer?: number;
  private mediaTimerDueAt = 0;
  private pausedMediaRemainingMs: number | null = null;
  private transitionTimer?: number;
  private transitionInProgress = false;
  private paused = false;
  private generation = 0;
  private activeVideo?: HTMLVideoElement;
  private activeYoutubeFrame?: HTMLIFrameElement;
  private youtubeCommandTimers: number[] = [];
  private youtubeLoadTimer?: number;
  private youtubePlaybackGeneration = 0;
  private channelProgramSignature: string | null = null;
  private readonly audioState: PlaybackAudioState = {
    muted: false,
    volume: 1
  };

  constructor(private readonly sanitizer: DomSanitizer = {
    bypassSecurityTrustResourceUrl: (value: string) => value as unknown as SafeResourceUrl
  } as DomSanitizer) {}

  @Input()
  set configuration(value: PlayerConfiguration | null) {
    this.log('configuration received', this.configurationSummary(value));
    if (value?.programacao?.tipo === 'CANAL' && value.programacao.canal?.bases?.length) {
      const signature = this.buildChannelProgramSignature(value);
      if (signature && signature === this.channelProgramSignature && this.playbackMode === 'CANAL_CONTINUO') {
        this.refreshChannelProgram(value.programacao.canal.bases, value.programacao.canal.blocos || []);
        return;
      }
      this.channelProgramSignature = signature;
      this.applyChannelProgram(
        value.programacao.canal.bases,
        value.programacao.canal.blocos || []
      );
      return;
    }
    this.channelProgramSignature = null;
    if (value?.programacao?.tipo === 'PLAYLIST') {
      this.continuousChannel = null;
      this.playbackMode = 'PLAYLIST';
      this.playbackRole = 'PLAYLIST';
      this.items = value?.itens ?? [];
      return;
    }
    if (value?.modo === 'CANAL_CONTINUO' && value.canalContinuo?.fontePrincipal) {
      this.applyContinuousChannel(value.canalContinuo);
      return;
    }
    this.continuousChannel = null;
    this.playbackMode = 'PLAYLIST';
    this.playbackRole = 'PLAYLIST';
    this.items = value?.itens ?? [];
  }

  @Input()
  set items(value: PlayerItem[]) {
    const ordered = [...(value ?? [])].sort(
      (first, second) => first.ordem - second.ordem
    );
    this.log('items input applied', {
      count: ordered.length,
      items: ordered.map((item) => this.itemSummary(item))
    });
    if (this.currentItem) {
      this.pendingItems = ordered;
      this.log('items queued while current item is playing', {
        pendingCount: ordered.length,
        current: this.itemSummary(this.currentItem)
      });
      return;
    }
    this.applyItems(ordered);
  }

  onImageLoaded(): void {
    this.log('image loaded', this.currentPlaybackSummary());
    this.revealMedia();
    this.clearMediaTimer();
    if (this.paused) {
      this.pausedMediaRemainingMs = Math.max(1, this.currentItem?.duracaoSegundos ?? 5) * 1000;
      return;
    }
    if (this.isContinuousMain()) {
      this.markMainStarted();
      this.scheduleNextInterruption();
      return;
    }
    const duration = Math.max(1, this.currentItem?.duracaoSegundos ?? 5);
    this.scheduleMediaTimer(duration * 1000);
  }

  onVideoReady(video: HTMLVideoElement): void {
    this.log('video ready', {
      ...this.currentPlaybackSummary(),
      videoDuration: Number.isFinite(video.duration) ? video.duration : null,
      resumeSeconds: this.mainResumeSeconds
    });
    this.activeVideo = video;
    this.applyAudioState(video);
    this.revealMedia();
    if (this.playbackRole === 'MAIN' && this.mainResumeSeconds > 0) {
      video.currentTime = this.mainResumeSeconds;
    }
    if (this.paused) {
      video.pause();
      return;
    }
    void video.play().catch(() => undefined);
    if (this.isContinuousMain()) {
      this.markMainStarted();
      this.scheduleNextInterruption();
      return;
    }
    this.scheduleVideoTimer();
  }

  @HostListener('document:keydown', ['$event'])
  onRemoteKeyDown(event: KeyboardEvent): void {
    switch (event.key) {
      case 'Enter':
      case ' ':
      case 'MediaPlayPause':
        if (event.repeat) {
          return;
        }
        event.preventDefault();
        if (this.paused) {
          this.playExecution();
        } else {
          this.pauseExecution();
        }
        return;
      case 'MediaPlay':
        event.preventDefault();
        this.playExecution();
        return;
      case 'MediaPause':
        event.preventDefault();
        this.pauseExecution();
        return;
    }

    const video = this.activeVideo;
    if (!video || this.currentItem?.midia.tipo !== 'VIDEO') {
      return;
    }

    switch (event.key) {
      case 'ArrowLeft':
        event.preventDefault();
        video.currentTime = Math.max(0, video.currentTime - SEEK_SECONDS);
        break;
      case 'ArrowRight': {
        event.preventDefault();
        const target = video.currentTime + SEEK_SECONDS;
        video.currentTime = Number.isFinite(video.duration)
          ? Math.min(video.duration, target)
          : target;
        break;
      }
    }
  }

  onVideoEnded(): void {
    this.log('video ended', this.currentPlaybackSummary());
    this.startTransition();
  }

  onMediaError(): void {
    this.warn('media error, advancing playback', this.currentPlaybackSummary());
    this.startTransition();
  }

  onYoutubeLoaded(frame?: HTMLIFrameElement): void {
    const loadGeneration = this.generation;
    const resumeSeconds = this.currentYoutubeResumeSeconds();
    this.log('youtube loaded', {
      ...this.currentPlaybackSummary(),
      resumeSeconds: resumeSeconds,
      generation: loadGeneration
    });
    this.activeYoutubeFrame = frame;
    this.scheduleYoutubeLoadHandling(frame, resumeSeconds, loadGeneration);
  }

  @HostListener('window:message', ['$event'])
  onYoutubeMessage(event: MessageEvent): void {
    if (event.source !== this.activeYoutubeFrame?.contentWindow) {
      return;
    }
    if (this.playbackRole !== 'MAIN' || this.currentItem?.midia.tipo !== 'FONTE_EXTERNA') {
      return;
    }
    const payload = this.parseYoutubeMessage(event.data);
    if (!payload) {
      return;
    }
    this.handleYoutubePlaybackMessage(payload);
  }

  ngOnDestroy(): void {
    this.clearMediaTimer();
    this.clearTransitionTimer();
    this.clearInterruptionTimer();
    this.clearYoutubeCommandTimers();
    this.clearYoutubeLoadTimer();
    this.mediaChange.emit(undefined);
  }

  private startTransition(): void {
    if (this.transitionInProgress || this.paused) {
      this.log('transition ignored', {
        transitionInProgress: this.transitionInProgress,
        paused: this.paused,
        current: this.itemSummary(this.currentItem)
      });
      return;
    }

    this.log('transition started', this.currentPlaybackSummary());
    this.clearMediaTimer();
    this.transitionInProgress = true;
    this.mediaVisible = false;
    this.pauseYoutube();
    if (this.activeVideo) {
      this.fadeVideoVolume(this.activeVideo, 0, TRANSITION_DURATION_MS);
    }
    this.transitionTimer = window.setTimeout(() => {
      this.transitionTimer = undefined;
      this.advance();
      this.transitionInProgress = false;
    }, TRANSITION_DURATION_MS);
  }

  private advance(): void {
    this.log('advance requested', {
      role: this.playbackRole,
      currentIndex: this.currentIndex,
      activeCount: this.activeItems.length,
      current: this.itemSummary(this.currentItem)
    });
    if (this.playbackRole === 'INTERRUPTION'
        && this.currentIndex >= this.activeItems.length - 1) {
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
      this.setCurrent(null);
      return;
    }
    this.currentIndex = (this.currentIndex + 1) % this.activeItems.length;
    this.setCurrent(this.activeItems[this.currentIndex]);
  }

  private applyItems(items: PlayerItem[]): void {
    this.log('playlist applied', {
      count: items.length,
      items: items.map((item) => this.itemSummary(item))
    });
    this.activeItems = items;
    this.currentIndex = 0;
    this.setCurrent(items[0] ?? null);
  }

  private setCurrent(item: PlayerItem | null, role: PlaybackRole = this.playbackRole): void {
    this.generation += 1;
    this.clearYoutubeCommandTimers();
    this.clearYoutubeLoadTimer();
    this.activeVideo = undefined;
    this.activeYoutubeFrame = undefined;
    this.mediaVisible = false;
    this.currentItem = item;
    this.playbackRole = role;
    this.mediaUrl = item?.midia.url ? `${item.midia.url}#clicktv-${this.generation}` : '';
    this.youtubeUrl = item?.midia.tipo === 'FONTE_EXTERNA'
      ? this.sanitizeYoutubeUrl(this.buildYoutubeUrl(item))
      : null;
    this.log('current item set', {
      role,
      generation: this.generation,
      item: this.itemSummary(item),
      hasMediaUrl: Boolean(this.mediaUrl),
      hasYoutubeUrl: Boolean(this.youtubeUrl),
      mainResumeSeconds: this.mainResumeSeconds,
      mainIndex: this.mainIndex,
      activeCount: this.activeItems.length
    });
    this.mediaChange.emit(item?.midia.id);
    if (item?.midia.tipo === 'FONTE_EXTERNA' && !navigator.onLine) {
      this.scheduleMediaTimer(1000);
    }
    this.preloadNext();
  }

  private preloadNext(): void {
    if (this.activeItems.length < 2) {
      return;
    }
    const next = this.activeItems[(this.currentIndex + 1) % this.activeItems.length];
    if (next.midia.tipo === 'IMAGEM' && next.midia.url) {
      const image = new Image();
      image.src = next.midia.url;
    }
  }

  private clearMediaTimer(): void {
    if (this.mediaTimer !== undefined) {
      window.clearTimeout(this.mediaTimer);
      this.mediaTimer = undefined;
    }
    this.mediaTimerDueAt = 0;
  }

  private playVideo(video: HTMLVideoElement): void {
    this.applyAudioState(video);
    void video.play().catch(() => undefined);
    this.scheduleVideoTimer();
  }

  private pauseVideo(video: HTMLVideoElement): void {
    video.pause();
    this.clearMediaTimer();
  }

  private scheduleVideoTimer(): void {
    this.clearMediaTimer();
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
    if (this.paused) {
      this.pausedMediaRemainingMs = delayMs;
      this.log('media timer paused', { delayMs, current: this.itemSummary(this.currentItem) });
      return;
    }
    this.mediaTimerDueAt = Date.now() + delayMs;
    this.log('media timer scheduled', {
      delayMs,
      dueAt: new Date(this.mediaTimerDueAt).toISOString(),
      current: this.itemSummary(this.currentItem)
    });
    this.mediaTimer = window.setTimeout(() => this.startTransition(), delayMs);
  }

  private buildYoutubeUrl(item: PlayerItem): string {
    const id = item.midia.identificadorExterno;
    if (!id || item.midia.provedor !== 'YOUTUBE') {
      return '';
    }
    const start = this.playbackRole === 'MAIN' && this.mainResumeSeconds > 0
      ? `&start=${Math.floor(this.mainResumeSeconds)}`
      : '';
    const autoplay = this.playbackRole === 'MAIN' && this.mainResumeSeconds > 0 ? 0 : 1;
    const params = `autoplay=${autoplay}&playsinline=1&rel=0&controls=0&modestbranding=1&enablejsapi=1${start}`;
    if (item.midia.tipoConteudo === 'PLAYLIST') {
      return `https://www.youtube.com/embed/videoseries?list=${encodeURIComponent(id)}&${params}`;
    }
    return `https://www.youtube.com/embed/${encodeURIComponent(id)}?${params}`;
  }

  private sanitizeYoutubeUrl(url: string): SafeResourceUrl | null {
    return url ? this.sanitizer.bypassSecurityTrustResourceUrl(url) : null;
  }

  private clearTransitionTimer(): void {
    if (this.transitionTimer !== undefined) {
      window.clearTimeout(this.transitionTimer);
      this.transitionTimer = undefined;
    }
    this.transitionInProgress = false;
  }

  private revealMedia(): void {
    this.mediaVisible = true;
  }

  private applyAudioState(video: HTMLVideoElement): void {
    video.muted = this.audioState.muted;
    video.defaultMuted = this.audioState.muted;
    video.volume = this.audioState.volume;
  }

  private applyContinuousChannel(channel: PlayerContinuousChannel): void {
    this.log('continuous channel applied', {
      main: this.itemSummary(channel.fontePrincipal),
      interruptions: channel.interrupcoes.map((interruption) => this.interruptionSummary(interruption))
    });
    this.clearMediaTimer();
    this.clearTransitionTimer();
    this.clearInterruptionTimer();
    this.continuousChannel = channel;
    this.playbackMode = 'CANAL_CONTINUO';
    this.playbackState = 'PLAYING_MAIN';
    this.playbackRole = 'MAIN';
    this.mainItem = channel.fontePrincipal;
    this.mainItems = [channel.fontePrincipal];
    this.mainIndex = 0;
    this.advanceBaseAfterBreak = false;
    this.intervalInterruptionIndex = 0;
    this.activeItems = [channel.fontePrincipal];
    this.currentIndex = 0;
    this.mainResumeSeconds = 0;
    this.lastMainResumeAt = Date.now();
    this.setCurrent(channel.fontePrincipal, 'MAIN');
  }

  private applyChannelProgram(bases: PlayerItem[], blocos: PlayerInterruption[]): void {
    const orderedBases = [...bases].sort((first, second) => first.ordem - second.ordem);
    this.log('channel program applied', {
      bases: orderedBases.map((item) => this.itemSummary(item)),
      blocks: blocos.map((interruption) => this.interruptionSummary(interruption))
    });
    this.applyContinuousChannel({
      fontePrincipal: orderedBases[0],
      interrupcoes: blocos
    });
    this.mainItems = orderedBases;
    this.mainIndex = 0;
  }

  private refreshChannelProgram(bases: PlayerItem[], blocos: PlayerInterruption[]): void {
    const orderedBases = [...bases].sort((first, second) => first.ordem - second.ordem);
    this.mainItems = orderedBases;
    const currentMainIndex = orderedBases.findIndex((item) => item.id === this.mainItem?.id);
    this.mainIndex = currentMainIndex >= 0 ? currentMainIndex : this.mainIndex;
    if (currentMainIndex >= 0) {
      this.mainItem = orderedBases[currentMainIndex];
    }
    if (this.playbackRole === 'MAIN' && this.currentItem?.id === this.mainItem?.id) {
      this.currentItem = this.mainItem;
    }
    this.continuousChannel = this.mainItem
      ? {
          fontePrincipal: this.mainItem,
          interrupcoes: blocos
        }
      : null;
    this.log('channel program refreshed without playback reset', {
      bases: orderedBases.map((item) => this.itemSummary(item)),
      blocks: blocos.map((interruption) => this.interruptionSummary(interruption)),
      current: this.itemSummary(this.currentItem),
      main: this.itemSummary(this.mainItem)
    });
  }

  private isContinuousMain(): boolean {
    return this.playbackMode === 'CANAL_CONTINUO'
      && this.playbackRole === 'MAIN';
  }

  private markMainStarted(): void {
    if (!this.mainStartedAt) {
      this.mainStartedAt = Date.now();
    }
    this.lastMainResumeAt = Date.now();
  }

  private scheduleNextInterruption(): void {
    this.clearInterruptionTimer();
    if (!this.continuousChannel?.interrupcoes?.length) {
      this.log('no interruptions to schedule');
      return;
    }
    const candidate = this.nextInterruptionDelay();
    if (!candidate) {
      this.warn('no interruption candidate found', {
        interruptions: this.continuousChannel.interrupcoes.map((interruption) => this.interruptionSummary(interruption)),
        intervalQueue: this.intervalInterruptionQueue().map((interruption) => interruption.id)
      });
      return;
    }
    this.log('next interruption selected', {
      delayMs: candidate.delayMs,
      dueAt: new Date(Date.now() + candidate.delayMs).toISOString(),
      interruption: this.interruptionSummary(candidate.interruption)
    });
    this.scheduleInterruptionTimer(candidate.delayMs, candidate.interruption);
  }

  private nextInterruptionDelay(): InterruptionCandidate | null {
    const now = new Date();
    const all = this.continuousChannel?.interrupcoes ?? [];
    all
      .filter((item) => !item.itens?.length)
      .forEach((interruption) => this.warn('interruption ignored because it has no items', this.interruptionSummary(interruption)));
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
      || second.interruption.prioridade - first.interruption.prioridade
      || first.interruption.id - second.interruption.id
    )[0];
  }

  private delayForInterruption(
    interruption: PlayerInterruption,
    now: Date
  ): number | null {
    if (interruption.tipoAgendamento === 'INTERVALO') {
      if (!this.isNextIntervalInterruption(interruption)) {
        this.log('interval interruption waiting queue turn', {
          interruption: this.interruptionSummary(interruption),
          queue: this.intervalInterruptionQueue().map((item) => item.id),
          intervalInterruptionIndex: this.intervalInterruptionIndex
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
    if (this.paused) {
      this.log('interruption ignored because playback is paused', this.interruptionSummary(interruption));
      return;
    }
    if (Date.now() - this.lastInterruptionEndedAt < INTERRUPTION_COOLDOWN_MS) {
      this.warn('interruption skipped by cooldown', {
        cooldownMs: INTERRUPTION_COOLDOWN_MS,
        sinceLastEndMs: Date.now() - this.lastInterruptionEndedAt,
        interruption: this.interruptionSummary(interruption)
      });
      this.scheduleNextInterruption();
      return;
    }
    this.log('interruption starting', {
      interruption: this.interruptionSummary(interruption),
      currentMain: this.itemSummary(this.mainItem),
      currentPlayback: this.itemSummary(this.currentItem),
      mainResumeSeconds: this.mainResumeSeconds,
      advanceBaseAfterBreak: this.advanceBaseAfterBreak
    });
    this.playbackState = 'PAUSING_MAIN';
    this.pauseMain();
    this.playbackState = 'PLAYING_INTERRUPTION';
    this.activeItems = [...interruption.itens].sort((first, second) => first.ordem - second.ordem);
    this.currentIndex = 0;
    this.setCurrent(this.activeItems[0] ?? null, 'INTERRUPTION');
    this.markScheduledInterruptionExecuted(interruption);
    this.markIntervalInterruptionExecuted(interruption);
  }

  private pauseMain(): void {
    const elapsed = this.activeVideo
      ? this.activeVideo.currentTime
      : (Date.now() - this.lastMainResumeAt) / 1000;
    this.mainResumeSeconds = Math.max(0, this.mainResumeSeconds + elapsed);
    this.log('main paused', {
      elapsed,
      mainResumeSeconds: this.mainResumeSeconds,
      main: this.itemSummary(this.mainItem),
      activeVideo: Boolean(this.activeVideo)
    });
    this.activeVideo?.pause();
  }

  private resumeMain(): void {
    this.log('main resume requested', {
      main: this.itemSummary(this.mainItem),
      mainResumeSeconds: this.mainResumeSeconds,
      advanceBaseAfterBreak: this.advanceBaseAfterBreak
    });
    this.playbackState = 'RESUMING_MAIN';
    this.clearMediaTimer();
    this.lastInterruptionEndedAt = Date.now();
    if (this.advanceBaseAfterBreak) {
      this.advanceBaseAfterBreak = false;
      this.advanceMainIndex();
    }
    this.activeItems = this.mainItem ? [this.mainItem] : [];
    this.currentIndex = 0;
    this.playbackState = 'PLAYING_MAIN';
    this.setCurrent(this.mainItem, 'MAIN');
  }

  private advanceMainAfterNaturalEnd(): void {
    const candidate = this.nextInterruptionDelay();
    if (candidate && candidate.delayMs <= BLOCK_ANTICIPATION_SECONDS * 1000) {
      this.log('natural end anticipates interruption instead of next base', {
        delayMs: candidate.delayMs,
        interruption: this.interruptionSummary(candidate.interruption)
      });
      this.advanceBaseAfterBreak = true;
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
    this.mainIndex = (this.mainIndex + 1) % this.mainItems.length;
    this.mainItem = this.mainItems[this.mainIndex];
    this.mainResumeSeconds = 0;
    this.log('main index advanced', {
      mainIndex: this.mainIndex,
      main: this.itemSummary(this.mainItem)
    });
  }

  private scheduleYoutubeLoadHandling(
    frame: HTMLIFrameElement | undefined,
    resumeSeconds: number,
    loadGeneration: number
  ): void {
    this.clearYoutubeLoadTimer();
    this.youtubeLoadTimer = window.setTimeout(() => {
      this.youtubeLoadTimer = undefined;
      this.handleYoutubeReady(frame, resumeSeconds, loadGeneration);
    }, YOUTUBE_LOAD_SETTLE_MS);
  }

  private handleYoutubeReady(
    frame: HTMLIFrameElement | undefined,
    resumeSeconds: number,
    loadGeneration: number
  ): void {
    if (loadGeneration !== this.generation || this.currentItem?.midia.tipo !== 'FONTE_EXTERNA') {
      this.log('youtube ready ignored because generation changed', {
        loadGeneration,
        currentGeneration: this.generation,
        current: this.itemSummary(this.currentItem)
      });
      return;
    }
    if (this.youtubePlaybackGeneration === loadGeneration) {
      this.log('youtube ready ignored because generation was already handled', {
        generation: loadGeneration,
        resumeSeconds
      });
      return;
    }
    this.youtubePlaybackGeneration = loadGeneration;
    this.requestYoutubePlayback(frame, resumeSeconds);
    this.revealMedia();
    if (this.paused) {
      this.pauseYoutube();
      this.pausedMediaRemainingMs = Math.max(
        1,
        this.currentItem?.duracaoSegundos ?? DEFAULT_YOUTUBE_VIDEO_SECONDS
      ) * 1000;
      return;
    }
    if (this.isContinuousMain()) {
      this.markMainStarted();
      this.scheduleNextInterruption();
      return;
    }
    this.scheduleExternalTimer();
  }

  private requestYoutubePlayback(frame?: HTMLIFrameElement, seekSeconds = 0): void {
    const target = frame?.contentWindow;
    if (!target) {
      return;
    }
    const seekEncodedInUrl = this.playbackRole === 'MAIN' && seekSeconds > 0;
    this.log('youtube playback requested', {
      generation: this.generation,
      seekSeconds,
      seekEncodedInUrl,
      withSeekCommand: seekSeconds > 0
    });
    this.postYoutubePlaybackCommands(target, seekSeconds);
  }

  private pauseExecution(): void {
    if (this.paused) {
      return;
    }
    this.paused = true;
    this.pausedMediaRemainingMs = this.mediaTimer !== undefined
      ? Math.max(0, this.mediaTimerDueAt - Date.now())
      : this.pausedMediaRemainingMs;
    this.pausedInterruptionRemainingMs = this.interruptionTimer !== undefined
      ? Math.max(0, this.interruptionTimerDueAt - Date.now())
      : this.pausedInterruptionRemainingMs;
    if (this.mediaTimer !== undefined) {
      window.clearTimeout(this.mediaTimer);
      this.mediaTimer = undefined;
    }
    if (this.interruptionTimer !== undefined) {
      window.clearTimeout(this.interruptionTimer);
      this.interruptionTimer = undefined;
    }
    this.clearTransitionTimer();
    this.activeVideo?.pause();
    this.pauseYoutube();
  }

  private playExecution(): void {
    if (!this.paused) {
      return;
    }
    this.paused = false;
    if (this.activeVideo) {
      this.playVideo(this.activeVideo);
    }
    if (this.currentItem?.midia.tipo === 'FONTE_EXTERNA') {
      this.requestYoutubePlayback(this.activeYoutubeFrame, this.currentYoutubeResumeSeconds());
    }
    if (this.pausedMediaRemainingMs !== null) {
      const remaining = this.pausedMediaRemainingMs;
      this.pausedMediaRemainingMs = null;
      this.scheduleMediaTimer(remaining);
    }
    if (this.pausedInterruptionRemainingMs !== null) {
      const remaining = this.pausedInterruptionRemainingMs;
      this.pausedInterruptionRemainingMs = null;
      this.scheduleInterruptionTimer(remaining, undefined, false);
    }
  }

  private pauseYoutube(): void {
    const target = this.activeYoutubeFrame?.contentWindow;
    target?.postMessage(JSON.stringify({ event: 'command', func: 'pauseVideo', args: [] }), '*');
  }

  private currentYoutubeResumeSeconds(): number {
    return this.playbackRole === 'MAIN' && this.mainResumeSeconds > 0
      ? Math.floor(this.mainResumeSeconds)
      : 0;
  }

  private postYoutubePlaybackCommands(target: Window, seekSeconds: number): void {
    target.postMessage(JSON.stringify({ event: 'command', func: 'addEventListener', args: ['onStateChange'] }), '*');
    if (seekSeconds > 0) {
      this.postYoutubeSeekCommand(target, seekSeconds);
    }
    target.postMessage(JSON.stringify({ event: 'command', func: 'playVideo', args: [] }), '*');
    target.postMessage(JSON.stringify({ event: 'command', func: 'unMute', args: [] }), '*');
  }

  private postYoutubeSeekCommand(target: Window, seekSeconds: number): void {
    target.postMessage(JSON.stringify({ event: 'command', func: 'seekTo', args: [seekSeconds, true] }), '*');
  }

  private parseYoutubeMessage(data: unknown): YoutubePlayerMessage | null {
    if (typeof data !== 'string') {
      return null;
    }
    try {
      const payload = JSON.parse(data) as { event?: unknown; info?: unknown };
      if (payload.event === 'onStateChange' && typeof payload.info === 'number') {
        return {
          event: payload.event,
          info: payload.info
        };
      }
      if (payload.event === 'infoDelivery' && isYoutubeInfoDelivery(payload.info)) {
        return {
          event: payload.event,
          info: payload.info
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  private youtubePlayerState(payload: YoutubePlayerMessage): number | null {
    if (payload.event === 'onStateChange') {
      return payload.info;
    }
    return typeof payload.info.playerState === 'number'
      ? payload.info.playerState
      : null;
  }

  private isYoutubeNearNaturalEnd(payload: YoutubePlayerMessage): boolean {
    if (payload.event !== 'infoDelivery') {
      return false;
    }
    const duration = payload.info.duration;
    const currentTime = payload.info.currentTime;
    if (typeof duration !== 'number' || typeof currentTime !== 'number') {
      return false;
    }
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(currentTime)) {
      return false;
    }
    return currentTime >= Math.max(0, duration - YOUTUBE_END_TOLERANCE_SECONDS);
  }

  private shouldAdvanceFromYoutubeMessage(payload: YoutubePlayerMessage): boolean {
    const playerState = this.youtubePlayerState(payload);
    return playerState === YOUTUBE_PLAYER_STATE_ENDED || this.isYoutubeNearNaturalEnd(payload);
  }

  private handleYoutubePlaybackMessage(payload: YoutubePlayerMessage): void {
    if (!this.shouldAdvanceFromYoutubeMessage(payload)) {
      return;
    }
    this.log('youtube ended', {
      ...this.currentPlaybackSummary(),
      event: payload.event
    });
    this.startTransition();
  }

  private scheduleYoutubeCommand(command: () => void, delayMs: number): void {
    const timer = window.setTimeout(() => {
      this.youtubeCommandTimers = this.youtubeCommandTimers.filter((item) => item !== timer);
      command();
    }, delayMs);
    this.youtubeCommandTimers.push(timer);
  }

  private clearYoutubeCommandTimers(): void {
    this.youtubeCommandTimers.forEach((timer) => window.clearTimeout(timer));
    this.youtubeCommandTimers = [];
  }

  private clearYoutubeLoadTimer(): void {
    if (this.youtubeLoadTimer !== undefined) {
      window.clearTimeout(this.youtubeLoadTimer);
      this.youtubeLoadTimer = undefined;
    }
  }

  private fadeVideoVolume(video: HTMLVideoElement, target: number, durationMs: number): void {
    const start = video.volume;
    const steps = 5;
    const delta = (target - start) / steps;
    for (let step = 1; step <= steps; step++) {
      window.setTimeout(() => {
        video.volume = Math.max(0, Math.min(this.audioState.volume, start + delta * step));
      }, (durationMs / steps) * step);
    }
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

  private clearInterruptionTimer(): void {
    if (this.interruptionTimer !== undefined) {
      window.clearTimeout(this.interruptionTimer);
      this.interruptionTimer = undefined;
    }
    this.interruptionTimerDueAt = 0;
  }

  private scheduleInterruptionTimer(
    delayMs: number,
    interruption?: PlayerInterruption,
    enforceMinimum = true
  ): void {
    this.clearInterruptionTimer();
    if (this.paused) {
      this.pausedInterruptionRemainingMs = delayMs;
      return;
    }
    const targetInterruption = interruption ?? this.nextInterruptionDelay()?.interruption;
    if (!targetInterruption) {
      return;
    }
    const effectiveDelay = enforceMinimum ? Math.max(delayMs, MIN_MAIN_PLAY_MS) : delayMs;
    this.interruptionTimerDueAt = Date.now() + effectiveDelay;
    this.log('interruption timer scheduled', {
      requestedDelayMs: delayMs,
      effectiveDelayMs: effectiveDelay,
      enforceMinimum,
      dueAt: new Date(this.interruptionTimerDueAt).toISOString(),
      interruption: this.interruptionSummary(targetInterruption)
    });
    this.interruptionTimer = window.setTimeout(
      () => this.playInterruption(targetInterruption),
      effectiveDelay
    );
  }

  private intervalInterruptionQueue(): PlayerInterruption[] {
    return [...(this.continuousChannel?.interrupcoes ?? [])]
      .filter((item) => item.tipoAgendamento === 'INTERVALO' && item.itens?.length)
      .sort((first, second) =>
        (first.ordem ?? first.prioridade ?? 0) - (second.ordem ?? second.prioridade ?? 0)
        || first.id - second.id
      );
  }

  private isNextIntervalInterruption(interruption: PlayerInterruption): boolean {
    const queue = this.intervalInterruptionQueue();
    if (!queue.length) {
      return true;
    }
    return queue[this.intervalInterruptionIndex % queue.length]?.id === interruption.id;
  }

  private markIntervalInterruptionExecuted(interruption: PlayerInterruption): void {
    if (interruption.tipoAgendamento !== 'INTERVALO') {
      return;
    }
    const queue = this.intervalInterruptionQueue();
    if (!queue.length) {
      return;
    }
    const index = queue.findIndex((item) => item.id === interruption.id);
    this.intervalInterruptionIndex = index >= 0 ? (index + 1) % queue.length : this.intervalInterruptionIndex;
    this.log('interval interruption queue advanced', {
      executed: interruption.id,
      nextIndex: this.intervalInterruptionIndex,
      queue: queue.map((item) => item.id)
    });
  }

  private currentPlaybackSummary(): Record<string, unknown> {
    return {
      mode: this.playbackMode,
      role: this.playbackRole,
      state: this.playbackState,
      currentIndex: this.currentIndex,
      current: this.itemSummary(this.currentItem),
      main: this.itemSummary(this.mainItem),
      mainResumeSeconds: this.mainResumeSeconds
    };
  }

  private configurationSummary(value: PlayerConfiguration | null): Record<string, unknown> {
    return {
      estado: value?.estado,
      modo: value?.modo,
      telaId: value?.tela?.id,
      versaoConfiguracao: value?.tela?.versaoConfiguracao,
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

  private log(message: string, payload?: unknown): void {
    console.info('[ClickTV Player]', message, payload ?? '');
  }

  private warn(message: string, payload?: unknown): void {
    console.warn('[ClickTV Player]', message, payload ?? '');
  }
}

interface PlaybackAudioState {
  muted: boolean;
  volume: number;
}

type PlaybackMode = 'PLAYLIST' | 'CANAL_CONTINUO';
type PlaybackRole = 'PLAYLIST' | 'MAIN' | 'INTERRUPTION';
type PlaybackState =
  | 'INITIALIZING'
  | 'PLAYING_MAIN'
  | 'PAUSING_MAIN'
  | 'PLAYING_INTERRUPTION'
  | 'RESUMING_MAIN'
  | 'ERROR';

interface InterruptionCandidate {
  interruption: PlayerInterruption;
  delayMs: number;
}

type YoutubePlayerMessage = YoutubeStateChangeMessage | YoutubeInfoDeliveryMessage;

interface YoutubeStateChangeMessage {
  event: 'onStateChange';
  info: number;
}

interface YoutubeInfoDeliveryMessage {
  event: 'infoDelivery';
  info: YoutubeInfoDelivery;
}

interface YoutubeInfoDelivery {
  playerState?: number;
  currentTime?: number;
  duration?: number;
}

const TRANSITION_DURATION_MS = 500;
const SEEK_SECONDS = 10;
const DEFAULT_YOUTUBE_VIDEO_SECONDS = 3600;
const MIN_MAIN_PLAY_MS = 10_000;
const INTERRUPTION_COOLDOWN_MS = 10_000;
const BLOCK_ANTICIPATION_SECONDS = 60;
const YOUTUBE_LOAD_SETTLE_MS = 750;
const YOUTUBE_PLAYER_STATE_ENDED = 0;
const YOUTUBE_END_TOLERANCE_SECONDS = 0.5;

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
  return `clicktv.continuous.executed.${id}.${date.toISOString().slice(0, 10)}.${date.toTimeString().slice(0, 5)}`;
}

function isYoutubeInfoDelivery(value: unknown): value is YoutubeInfoDelivery {
  return typeof value === 'object' && value !== null;
}
