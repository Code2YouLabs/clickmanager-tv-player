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
  private readonly audioState: PlaybackAudioState = {
    muted: false,
    volume: 1
  };

  constructor(private readonly sanitizer: DomSanitizer = {
    bypassSecurityTrustResourceUrl: (value: string) => value as unknown as SafeResourceUrl
  } as DomSanitizer) {}

  @Input()
  set configuration(value: PlayerConfiguration | null) {
    if (value?.programacao?.tipo === 'CANAL' && value.programacao.canal?.bases?.length) {
      this.applyChannelProgram(
        value.programacao.canal.bases,
        value.programacao.canal.blocos || []
      );
      return;
    }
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
    if (this.currentItem) {
      this.pendingItems = ordered;
      return;
    }
    this.applyItems(ordered);
  }

  onImageLoaded(): void {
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
    this.startTransition();
  }

  onMediaError(): void {
    this.startTransition();
  }

  onYoutubeLoaded(frame?: HTMLIFrameElement): void {
    this.activeYoutubeFrame = frame;
    this.requestYoutubePlayback(frame, this.currentYoutubeResumeSeconds());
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

  ngOnDestroy(): void {
    this.clearMediaTimer();
    this.clearTransitionTimer();
    this.clearInterruptionTimer();
    this.clearYoutubeCommandTimers();
    this.mediaChange.emit(undefined);
  }

  private startTransition(): void {
    if (this.transitionInProgress || this.paused) {
      return;
    }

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
    this.activeItems = items;
    this.currentIndex = 0;
    this.setCurrent(items[0] ?? null);
  }

  private setCurrent(item: PlayerItem | null, role: PlaybackRole = this.playbackRole): void {
    this.generation += 1;
    this.clearYoutubeCommandTimers();
    this.activeVideo = undefined;
    this.activeYoutubeFrame = undefined;
    this.mediaVisible = false;
    this.currentItem = item;
    this.playbackRole = role;
    this.mediaUrl = item?.midia.url ? `${item.midia.url}#clicktv-${this.generation}` : '';
    this.youtubeUrl = item?.midia.tipo === 'FONTE_EXTERNA'
      ? this.sanitizeYoutubeUrl(this.buildYoutubeUrl(item))
      : null;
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
      return;
    }
    this.mediaTimerDueAt = Date.now() + delayMs;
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
    const params = `autoplay=1&playsinline=1&rel=0&controls=0&modestbranding=1&enablejsapi=1${start}`;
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
    this.applyContinuousChannel({
      fontePrincipal: orderedBases[0],
      interrupcoes: blocos
    });
    this.mainItems = orderedBases;
    this.mainIndex = 0;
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
      return;
    }
    const candidate = this.nextInterruptionDelay();
    if (!candidate) {
      return;
    }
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
      return;
    }
    if (Date.now() - this.lastInterruptionEndedAt < INTERRUPTION_COOLDOWN_MS) {
      this.scheduleNextInterruption();
      return;
    }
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
    this.activeVideo?.pause();
  }

  private resumeMain(): void {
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
  }

  private requestYoutubePlayback(frame?: HTMLIFrameElement, seekSeconds = 0): void {
    const target = frame?.contentWindow;
    if (!target) {
      return;
    }
    this.postYoutubePlaybackCommands(target, seekSeconds);
    if (seekSeconds > 0) {
      this.scheduleYoutubeCommand(() => this.postYoutubePlaybackCommands(target, seekSeconds), 500);
      this.scheduleYoutubeCommand(() => this.postYoutubePlaybackCommands(target, seekSeconds), 1500);
    }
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
    if (seekSeconds > 0) {
      target.postMessage(JSON.stringify({ event: 'command', func: 'seekTo', args: [seekSeconds, true] }), '*');
    }
    target.postMessage(JSON.stringify({ event: 'command', func: 'playVideo', args: [] }), '*');
    target.postMessage(JSON.stringify({ event: 'command', func: 'unMute', args: [] }), '*');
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

const TRANSITION_DURATION_MS = 500;
const SEEK_SECONDS = 10;
const DEFAULT_YOUTUBE_VIDEO_SECONDS = 3600;
const MIN_MAIN_PLAY_MS = 10_000;
const INTERRUPTION_COOLDOWN_MS = 10_000;
const BLOCK_ANTICIPATION_SECONDS = 60;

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
