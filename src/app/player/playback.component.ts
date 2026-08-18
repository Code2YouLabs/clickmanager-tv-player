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
  PlayerItem
} from '../core/player.models';
import {
  PlaybackExecution,
  PlaybackExecutionHost,
  PlaybackRole
} from './playback-execution';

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

  readonly execution: PlaybackExecution;

  private generation = 0;
  private playbackRole: PlaybackRole = 'PLAYLIST';
  private activeVideo?: HTMLVideoElement;
  private activeYoutubeFrame?: HTMLIFrameElement;
  private rendererTimers: number[] = [];
  private audioFadeTimers: number[] = [];
  private readonly audioState: PlaybackAudioState = {
    muted: false,
    volume: 1
  };

  constructor(private readonly sanitizer: DomSanitizer = {
    bypassSecurityTrustResourceUrl: (value: string) => value as unknown as SafeResourceUrl
  } as DomSanitizer) {
    this.execution = new PlaybackExecution(this.executionHost());
  }

  @Input()
  set configuration(value: PlayerConfiguration | null) {
    this.execution.applyConfiguration(value);
  }

  @Input()
  set items(value: PlayerItem[]) {
    this.execution.applyPlaylistItems(value);
  }

  onImageLoaded(): void {
    this.execution.onImageLoaded();
  }

  onVideoReady(video: HTMLVideoElement): void {
    this.activeVideo = video;
    this.applyAudioState(video);
    const resumeSeconds = this.execution.currentYoutubeResumeSeconds();
    if (this.playbackRole === 'MAIN' && resumeSeconds > 0) {
      video.currentTime = resumeSeconds;
    }
    this.execution.onVideoReady();
  }

  onVideoEnded(): void {
    this.execution.onMediaEnded();
  }

  onMediaError(): void {
    this.execution.onMediaError();
  }

  onYoutubeLoaded(frame?: HTMLIFrameElement): void {
    this.activeYoutubeFrame = frame;
    this.execution.onExternalLoaded();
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
    if (this.isYoutubePausedMessage(payload)) {
      this.execution.onRendererEvent({
        type: 'PAUSED',
        positionSeconds: payload.event === 'infoDelivery' && typeof payload.info.currentTime === 'number'
          ? payload.info.currentTime
          : undefined
      });
      return;
    }
    if (!this.shouldAdvanceFromYoutubeMessage(payload)) {
      return;
    }
    this.execution.onExternalEnded();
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
        if (this.execution.status === 'PAUSED') {
          this.execution.play();
        } else {
          this.execution.pause();
        }
        return;
      case 'MediaPlay':
        event.preventDefault();
        this.execution.play();
        return;
      case 'MediaPause':
        event.preventDefault();
        this.execution.pause();
        return;
      case 'MediaTrackNext':
      case 'PageDown':
        event.preventDefault();
        this.execution.next();
        return;
      case 'MediaTrackPrevious':
      case 'PageUp':
        event.preventDefault();
        this.execution.previous();
        return;
      case 'Home':
        event.preventDefault();
        this.execution.restart();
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

  ngOnDestroy(): void {
    this.execution.destroy();
    this.clearRendererTimers();
    this.clearAudioFadeTimers();
    this.mediaChange.emit(undefined);
  }

  get isPaused(): boolean {
    return this.execution.status === 'PAUSED';
  }

  togglePlayPause(): void {
    if (this.execution.status === 'PAUSED') {
      this.execution.play();
    } else {
      this.execution.pause();
    }
  }

  previous(): void {
    this.execution.previous();
  }

  next(): void {
    this.execution.next();
  }

  restart(): void {
    this.execution.restart();
  }

  private executionHost(): PlaybackExecutionHost {
    return {
      setCurrent: (item, role, generation) => this.setCurrent(item, role, generation),
      revealMedia: () => this.revealMedia(),
      hideMedia: () => this.hideMedia(),
      pauseRenderer: () => this.pauseRenderer(),
      playRenderer: (seekSeconds) => this.playRenderer(seekSeconds),
      restartRenderer: () => this.restartRenderer(),
      fadeAudioOut: (durationMs) => this.fadeActiveAudio(0, durationMs),
      rendererPositionSeconds: () => this.rendererPositionSeconds(),
      mediaEnded: () => this.execution.onMediaEnded(),
      log: (message, payload) => this.log(message, payload),
      warn: (message, payload) => this.warn(message, payload)
    };
  }

  private setCurrent(item: PlayerItem | null, role: PlaybackRole, generation: number): void {
    this.clearRendererTimers();
    this.clearAudioFadeTimers();
    this.activeVideo = undefined;
    this.activeYoutubeFrame = undefined;
    this.currentItem = item;
    this.playbackRole = role;
    this.generation = generation;
    this.mediaVisible = false;
    this.mediaUrl = item?.midia.url ? `${item.midia.url}#clicktv-${generation}` : '';
    this.youtubeUrl = item?.midia.tipo === 'FONTE_EXTERNA'
      ? this.sanitizeYoutubeUrl(this.buildYoutubeUrl(item))
      : null;
    this.log('current item set', {
      role,
      generation,
      item: this.itemSummary(item),
      hasMediaUrl: Boolean(this.mediaUrl),
      hasYoutubeUrl: Boolean(this.youtubeUrl),
      resumeSeconds: this.execution.currentYoutubeResumeSeconds()
    });
    this.mediaChange.emit(item?.midia.id);
    if (item?.midia.tipo === 'FONTE_EXTERNA' && !navigator.onLine) {
      this.scheduleRendererTimer(() => this.execution.onMediaEnded(), 1000);
    }
    this.preloadNext();
  }

  private revealMedia(): void {
    this.mediaVisible = true;
    this.fadeActiveAudio(this.audioState.volume, TRANSITION_DURATION_MS);
  }

  private hideMedia(): void {
    this.mediaVisible = false;
  }

  private pauseRenderer(): void {
    if (typeof this.activeVideo?.pause === 'function') {
      this.activeVideo.pause();
    }
    this.pauseYoutube();
  }

  private playRenderer(seekSeconds: number): void {
    if (this.activeVideo) {
      this.applyAudioState(this.activeVideo);
      if (seekSeconds > 0) {
        this.activeVideo.currentTime = seekSeconds;
      }
      void this.activeVideo.play().catch(() => undefined);
    }
    if (this.currentItem?.midia.tipo === 'FONTE_EXTERNA') {
      this.requestYoutubePlayback(this.activeYoutubeFrame, seekSeconds);
    }
  }

  private restartRenderer(): void {
    if (this.activeVideo) {
      this.activeVideo.currentTime = 0;
      void this.activeVideo.play().catch(() => undefined);
    }
    if (this.currentItem?.midia.tipo === 'FONTE_EXTERNA') {
      this.requestYoutubePlayback(this.activeYoutubeFrame, 0);
    }
  }

  private rendererPositionSeconds(): number | null {
    if (this.activeVideo && Number.isFinite(this.activeVideo.currentTime)) {
      return this.activeVideo.currentTime;
    }
    return null;
  }

  private buildYoutubeUrl(item: PlayerItem): string {
    const id = item.midia.identificadorExterno;
    if (!id || item.midia.provedor !== 'YOUTUBE') {
      return '';
    }
    const resumeSeconds = this.execution.currentYoutubeResumeSeconds();
    const start = this.playbackRole === 'MAIN' && resumeSeconds > 0
      ? `&start=${Math.floor(resumeSeconds)}`
      : '';
    const autoplay = this.playbackRole === 'MAIN' && resumeSeconds > 0 ? 0 : 1;
    const params = `autoplay=${autoplay}&playsinline=1&rel=0&controls=0&disablekb=1&fs=0&iv_load_policy=3&modestbranding=1&enablejsapi=1&origin=${encodeURIComponent(window.location.origin)}${start}`;
    if (item.midia.tipoConteudo === 'PLAYLIST') {
      return `https://www.youtube.com/embed/videoseries?list=${encodeURIComponent(id)}&${params}`;
    }
    return `https://www.youtube.com/embed/${encodeURIComponent(id)}?${params}`;
  }

  private sanitizeYoutubeUrl(url: string): SafeResourceUrl | null {
    return url ? this.sanitizer.bypassSecurityTrustResourceUrl(url) : null;
  }

  private requestYoutubePlayback(frame?: HTMLIFrameElement, seekSeconds = 0): void {
    const target = frame?.contentWindow;
    if (!target) {
      return;
    }
    this.log('youtube playback requested', {
      generation: this.generation,
      seekSeconds,
      withSeekCommand: seekSeconds > 0
    });
    target.postMessage(JSON.stringify({ event: 'command', func: 'addEventListener', args: ['onStateChange'] }), '*');
    target.postMessage(JSON.stringify({ event: 'command', func: 'addEventListener', args: ['onError'] }), '*');
    if (seekSeconds > 0) {
      target.postMessage(JSON.stringify({ event: 'command', func: 'seekTo', args: [seekSeconds, true] }), '*');
    }
    target.postMessage(JSON.stringify({ event: 'command', func: 'setVolume', args: [Math.round(this.audioState.volume * 100)] }), '*');
    target.postMessage(JSON.stringify({ event: 'command', func: this.audioState.muted ? 'mute' : 'unMute', args: [] }), '*');
    target.postMessage(JSON.stringify({ event: 'command', func: 'playVideo', args: [] }), '*');
  }

  private pauseYoutube(): void {
    const target = this.activeYoutubeFrame?.contentWindow;
    target?.postMessage(JSON.stringify({ event: 'command', func: 'pauseVideo', args: [] }), '*');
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

  private shouldAdvanceFromYoutubeMessage(payload: YoutubePlayerMessage): boolean {
    const playerState = payload.event === 'onStateChange'
      ? payload.info
      : typeof payload.info.playerState === 'number' ? payload.info.playerState : null;
    if (playerState === YOUTUBE_PLAYER_STATE_ENDED) {
      return true;
    }
    if (payload.event !== 'infoDelivery') {
      return false;
    }
    const duration = payload.info.duration;
    const currentTime = payload.info.currentTime;
    return typeof duration === 'number'
      && typeof currentTime === 'number'
      && Number.isFinite(duration)
      && duration > 0
      && Number.isFinite(currentTime)
      && currentTime >= Math.max(0, duration - YOUTUBE_END_TOLERANCE_SECONDS);
  }

  private isYoutubePausedMessage(payload: YoutubePlayerMessage): boolean {
    const playerState = payload.event === 'onStateChange'
      ? payload.info
      : typeof payload.info.playerState === 'number' ? payload.info.playerState : null;
    return playerState === YOUTUBE_PLAYER_STATE_PAUSED;
  }

  private applyAudioState(video: HTMLVideoElement): void {
    video.muted = this.audioState.muted;
    video.defaultMuted = this.audioState.muted;
    video.volume = this.audioState.volume;
  }

  private fadeActiveAudio(target: number, durationMs: number): void {
    const video = this.activeVideo;
    if (!video || this.audioState.muted) {
      return;
    }
    this.clearAudioFadeTimers();
    const permanentVolume = this.audioState.volume;
    const boundedTarget = Math.max(0, Math.min(permanentVolume, target));
    const start = video.volume;
    const steps = 5;
    const delta = (boundedTarget - start) / steps;
    for (let step = 1; step <= steps; step++) {
      const timer = window.setTimeout(() => {
        video.volume = Math.max(0, Math.min(permanentVolume, start + delta * step));
        if (step === steps && boundedTarget === permanentVolume) {
          video.volume = permanentVolume;
        }
      }, (durationMs / steps) * step);
      this.audioFadeTimers.push(timer);
    }
  }

  private scheduleRendererTimer(callback: () => void, delayMs: number): void {
    const timer = window.setTimeout(() => {
      this.rendererTimers = this.rendererTimers.filter((item) => item !== timer);
      callback();
    }, delayMs);
    this.rendererTimers.push(timer);
  }

  private clearRendererTimers(): void {
    this.rendererTimers.forEach((timer) => window.clearTimeout(timer));
    this.rendererTimers = [];
  }

  private clearAudioFadeTimers(): void {
    this.audioFadeTimers.forEach((timer) => window.clearTimeout(timer));
    this.audioFadeTimers = [];
  }

  private preloadNext(): void {
    // The execution owns the order; the component only opportunistically preloads the current image URL.
    if (this.currentItem?.midia.tipo === 'IMAGEM' && this.currentItem.midia.url) {
      const image = new Image();
      image.src = this.currentItem.midia.url;
    }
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
const YOUTUBE_PLAYER_STATE_ENDED = 0;
const YOUTUBE_PLAYER_STATE_PAUSED = 2;
const YOUTUBE_END_TOLERANCE_SECONDS = 0.5;

function isYoutubeInfoDelivery(value: unknown): value is YoutubeInfoDelivery {
  return typeof value === 'object' && value !== null;
}
