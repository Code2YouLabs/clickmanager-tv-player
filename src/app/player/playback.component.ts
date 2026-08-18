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
  ExecutionSegment,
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
  mainItem: PlayerItem | null = null;
  breakItem: PlayerItem | null = null;
  mediaUrl = '';
  mainMediaUrl = '';
  breakMediaUrl = '';
  youtubeUrl: SafeResourceUrl | null = null;
  mainYoutubeUrl: SafeResourceUrl | null = null;
  breakYoutubeUrl: SafeResourceUrl | null = null;
  mediaVisible = false;
  mainVisible = false;
  breakVisible = false;

  readonly execution: PlaybackExecution;

  private generation = 0;
  private mainGeneration = 0;
  private breakGeneration = 0;
  private playbackRole: PlaybackRole = 'PLAYLIST';
  private mainVideo?: HTMLVideoElement;
  private breakVideo?: HTMLVideoElement;
  private mainYoutubeFrame?: HTMLIFrameElement;
  private breakYoutubeFrame?: HTMLIFrameElement;
  private readonly youtubePositions = new Map<PlaybackRole, number>();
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

  onImageLoaded(role: PlaybackRole = this.playbackRole): void {
    this.execution.onRendererEvent(this.rendererEvent('READY', role));
  }

  onVideoReady(video: HTMLVideoElement, role: PlaybackRole = this.playbackRole): void {
    this.setVideo(role, video);
    this.applyAudioState(video);
    const resumeSeconds = role === 'MAIN' ? this.execution.currentYoutubeResumeSeconds() : 0;
    if (role === 'MAIN' && resumeSeconds > 0) {
      video.currentTime = resumeSeconds;
    }
    this.execution.onRendererEvent(this.rendererEvent('READY', role));
  }

  onVideoEnded(role: PlaybackRole = this.playbackRole): void {
    this.execution.onRendererEvent(this.rendererEvent('ENDED', role));
  }

  onMediaError(role: PlaybackRole = this.playbackRole): void {
    this.execution.onRendererEvent(this.rendererEvent('ERROR', role));
  }

  onYoutubeLoaded(frame?: HTMLIFrameElement, role: PlaybackRole = this.playbackRole): void {
    this.setYoutubeFrame(role, frame);
    this.execution.onExternalLoaded(role);
  }

  @HostListener('window:message', ['$event'])
  onYoutubeMessage(event: MessageEvent): void {
    const role = this.roleForYoutubeSource(event.source);
    if (!role) {
      return;
    }
    const item = this.itemForRole(role);
    if (item?.midia.tipo !== 'FONTE_EXTERNA') {
      return;
    }
    const payload = this.parseYoutubeMessage(event.data);
    if (!payload) {
      return;
    }
    this.trackYoutubePosition(role, payload);
    this.log('youtube state changed', {
      role,
      generation: this.generationForRole(role),
      sourceId: item.id,
      youtubeState: this.youtubeState(payload),
      currentTime: this.youtubeCurrentTime(payload)
    });
    if (this.shouldAdvanceFromYoutubeMessage(payload)) {
      this.log('youtube ended received', {
        role,
        generation: this.generationForRole(role),
        sourceId: item.id,
        youtubeState: this.youtubeState(payload),
        currentTime: this.youtubeCurrentTime(payload)
      });
      this.log('renderer ended forwarded', {
        role,
        generation: this.generationForRole(role),
        sourceId: item.id
      });
      this.execution.onRendererEvent({
        type: 'ENDED',
        role,
        generation: this.generationForRole(role),
        sourceId: item.id
      });
      return;
    }
    if (this.isYoutubePausedMessage(payload)) {
      this.execution.onRendererEvent({
        type: 'PAUSED',
        role,
        generation: this.generationForRole(role),
        sourceId: item.id,
        positionSeconds: payload.event === 'infoDelivery' && typeof payload.info.currentTime === 'number'
          ? payload.info.currentTime
          : undefined
      });
      return;
    }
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

    const video = this.videoForRole(this.playbackRole);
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
      setSegment: (segment) => this.setSegment(segment),
      activateLayer: (role) => this.activateLayer(role),
      revealLayer: (role) => this.revealLayer(role),
      hideLayer: (role) => this.hideLayer(role),
      clearLayer: (role) => this.clearLayer(role),
      pauseRenderer: (role) => this.pauseRenderer(role),
      playRenderer: (role, seekSeconds) => this.playRenderer(role, seekSeconds),
      restartRenderer: (role) => this.restartRenderer(role),
      fadeAudioOut: (role, durationMs) => this.fadeActiveAudio(role, 0, durationMs),
      rendererPositionSeconds: (role) => this.rendererPositionSeconds(role),
      mediaEnded: () => this.execution.onMediaEnded(),
      log: (message, payload) => this.log(message, payload),
      warn: (message, payload) => this.warn(message, payload)
    };
  }

  private setSegment(segment: ExecutionSegment): void {
    const { item, role, generation } = segment;
    this.clearRendererTimers(role);
    this.clearAudioFadeTimers();
    this.setVideo(role, undefined);
    this.setYoutubeFrame(role, undefined);
    if (role === 'MAIN' || role === 'PLAYLIST') {
      this.mainItem = item;
      this.mainGeneration = generation;
      this.mainVisible = false;
      this.mainMediaUrl = item?.midia.url ? `${item.midia.url}#clicktv-main-${generation}` : '';
      this.mainYoutubeUrl = item?.midia.tipo === 'FONTE_EXTERNA'
        ? this.sanitizeYoutubeUrl(this.buildYoutubeUrl(item, role))
        : null;
    } else {
      this.breakItem = item;
      this.breakGeneration = generation;
      this.breakVisible = false;
      this.breakMediaUrl = item?.midia.url ? `${item.midia.url}#clicktv-break-${generation}` : '';
      this.breakYoutubeUrl = item?.midia.tipo === 'FONTE_EXTERNA'
        ? this.sanitizeYoutubeUrl(this.buildYoutubeUrl(item, role))
        : null;
    }
    this.activateLayer(role);
    this.log('timeline segment set', {
      role,
      generation,
      segment,
      item: this.itemSummary(item),
      hasMediaUrl: Boolean(this.mediaUrlForRole(role)),
      hasYoutubeUrl: Boolean(this.youtubeUrlForRole(role)),
      resumeSeconds: this.execution.currentYoutubeResumeSeconds()
    });
    this.mediaChange.emit(item?.midia.id);
    if (item?.midia.tipo === 'FONTE_EXTERNA' && !navigator.onLine) {
      this.scheduleRendererTimer(() => this.execution.onMediaEnded(), 1000);
    }
    this.preloadNext();
  }

  private activateLayer(role: PlaybackRole): void {
    this.currentItem = this.itemForRole(role);
    this.playbackRole = role;
    this.generation = this.generationForRole(role);
    this.mediaUrl = this.mediaUrlForRole(role);
    this.youtubeUrl = this.youtubeUrlForRole(role);
    this.mediaVisible = this.visibleForRole(role);
  }

  private revealLayer(role: PlaybackRole): void {
    if (role === 'INTERRUPTION') {
      this.breakVisible = true;
    } else {
      this.mainVisible = true;
    }
    this.activateLayer(role);
    this.fadeActiveAudio(role, this.audioState.volume, TRANSITION_DURATION_MS);
  }

  private hideLayer(role: PlaybackRole): void {
    if (role === 'INTERRUPTION') {
      this.breakVisible = false;
    } else {
      this.mainVisible = false;
    }
    if (role === this.playbackRole) {
      this.mediaVisible = false;
    }
  }

  private clearLayer(role: PlaybackRole): void {
    this.clearRendererTimers(role);
    this.setVideo(role, undefined);
    this.setYoutubeFrame(role, undefined);
    this.youtubePositions.delete(role);
    if (role === 'INTERRUPTION') {
      this.breakItem = null;
      this.breakMediaUrl = '';
      this.breakYoutubeUrl = null;
      this.breakVisible = false;
    } else {
      this.mainItem = null;
      this.mainMediaUrl = '';
      this.mainYoutubeUrl = null;
      this.mainVisible = false;
    }
    if (role === this.playbackRole) {
      this.activateLayer(role);
    }
  }

  private pauseRenderer(role: PlaybackRole): void {
    const video = this.videoForRole(role);
    if (typeof video?.pause === 'function') {
      video.pause();
    }
    this.pauseYoutube(role);
  }

  private playRenderer(role: PlaybackRole, seekSeconds: number): void {
    const video = this.videoForRole(role);
    if (video) {
      this.applyAudioState(video);
      if (seekSeconds > 0) {
        video.currentTime = seekSeconds;
      }
      void video.play().catch(() => undefined);
    }
    if (this.itemForRole(role)?.midia.tipo === 'FONTE_EXTERNA') {
      this.requestYoutubePlayback(role, this.youtubeFrameForRole(role), seekSeconds);
    }
  }

  private restartRenderer(role: PlaybackRole): void {
    const video = this.videoForRole(role);
    if (video) {
      video.currentTime = 0;
      void video.play().catch(() => undefined);
    }
    if (this.itemForRole(role)?.midia.tipo === 'FONTE_EXTERNA') {
      this.requestYoutubePlayback(role, this.youtubeFrameForRole(role), 0);
    }
  }

  private rendererPositionSeconds(role: PlaybackRole): number | null {
    const video = this.videoForRole(role);
    if (video && Number.isFinite(video.currentTime)) {
      return video.currentTime;
    }
    return this.youtubePositions.get(role) ?? null;
  }

  private buildYoutubeUrl(item: PlayerItem, role: PlaybackRole): string {
    const id = item.midia.identificadorExterno;
    if (!id || item.midia.provedor !== 'YOUTUBE') {
      return '';
    }
    const resumeSeconds = role === 'MAIN' ? this.execution.currentYoutubeResumeSeconds() : 0;
    const start = role === 'MAIN' && resumeSeconds > 0
      ? `&start=${Math.floor(resumeSeconds)}`
      : '';
    const autoplay = role === 'MAIN' && resumeSeconds > 0 ? 0 : 1;
    const params = `autoplay=${autoplay}&playsinline=1&rel=0&controls=0&disablekb=1&fs=0&iv_load_policy=3&modestbranding=1&enablejsapi=1&origin=${encodeURIComponent(window.location.origin)}${start}`;
    if (item.midia.tipoConteudo === 'PLAYLIST') {
      return `https://www.youtube.com/embed/videoseries?list=${encodeURIComponent(id)}&${params}`;
    }
    return `https://www.youtube.com/embed/${encodeURIComponent(id)}?${params}`;
  }

  private sanitizeYoutubeUrl(url: string): SafeResourceUrl | null {
    return url ? this.sanitizer.bypassSecurityTrustResourceUrl(url) : null;
  }

  private requestYoutubePlayback(role: PlaybackRole, frame?: HTMLIFrameElement, seekSeconds = 0): void {
    const target = frame?.contentWindow;
    if (!target) {
      return;
    }
    this.log('youtube playback requested', {
      role,
      generation: this.generationForRole(role),
      sourceId: this.itemForRole(role)?.id,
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

  private pauseYoutube(role: PlaybackRole): void {
    const target = this.youtubeFrameForRole(role)?.contentWindow;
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

  private fadeActiveAudio(role: PlaybackRole, target: number, durationMs: number): void {
    const video = this.videoForRole(role);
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

  private clearRendererTimers(_role?: PlaybackRole): void {
    this.rendererTimers.forEach((timer) => window.clearTimeout(timer));
    this.rendererTimers = [];
  }

  private clearAudioFadeTimers(): void {
    this.audioFadeTimers.forEach((timer) => window.clearTimeout(timer));
    this.audioFadeTimers = [];
  }

  private preloadNext(): void {
    // The execution owns the order; the component only opportunistically preloads the current image URL.
    const item = this.currentItem;
    if (item?.midia.tipo === 'IMAGEM' && item.midia.url) {
      const image = new Image();
      image.src = item.midia.url;
    }
  }

  private rendererEvent(type: 'READY' | 'ENDED' | 'ERROR', role: PlaybackRole) {
    return {
      type,
      role,
      generation: this.generationForRole(role),
      sourceId: this.itemForRole(role)?.id
    };
  }

  private setVideo(role: PlaybackRole, video: HTMLVideoElement | undefined): void {
    if (role === 'INTERRUPTION') {
      this.breakVideo = video;
    } else {
      this.mainVideo = video;
    }
  }

  private videoForRole(role: PlaybackRole): HTMLVideoElement | undefined {
    return role === 'INTERRUPTION' ? this.breakVideo : this.mainVideo;
  }

  private setYoutubeFrame(role: PlaybackRole, frame: HTMLIFrameElement | undefined): void {
    if (role === 'INTERRUPTION') {
      this.breakYoutubeFrame = frame;
    } else {
      this.mainYoutubeFrame = frame;
    }
  }

  private youtubeFrameForRole(role: PlaybackRole): HTMLIFrameElement | undefined {
    return role === 'INTERRUPTION' ? this.breakYoutubeFrame : this.mainYoutubeFrame;
  }

  private roleForYoutubeSource(source: MessageEventSource | null): PlaybackRole | null {
    if (source === this.mainYoutubeFrame?.contentWindow) {
      return 'MAIN';
    }
    if (source === this.breakYoutubeFrame?.contentWindow) {
      return 'INTERRUPTION';
    }
    return null;
  }

  private itemForRole(role: PlaybackRole): PlayerItem | null {
    return role === 'INTERRUPTION' ? this.breakItem : this.mainItem;
  }

  private mediaUrlForRole(role: PlaybackRole): string {
    return role === 'INTERRUPTION' ? this.breakMediaUrl : this.mainMediaUrl;
  }

  private youtubeUrlForRole(role: PlaybackRole): SafeResourceUrl | null {
    return role === 'INTERRUPTION' ? this.breakYoutubeUrl : this.mainYoutubeUrl;
  }

  private visibleForRole(role: PlaybackRole): boolean {
    return role === 'INTERRUPTION' ? this.breakVisible : this.mainVisible;
  }

  private generationForRole(role: PlaybackRole): number {
    return role === 'INTERRUPTION' ? this.breakGeneration : this.mainGeneration;
  }

  private trackYoutubePosition(role: PlaybackRole, payload: YoutubePlayerMessage): void {
    const currentTime = this.youtubeCurrentTime(payload);
    if (typeof currentTime === 'number' && Number.isFinite(currentTime)) {
      this.youtubePositions.set(role, currentTime);
    }
  }

  private youtubeCurrentTime(payload: YoutubePlayerMessage): number | undefined {
    return payload.event === 'infoDelivery' && typeof payload.info.currentTime === 'number'
      ? payload.info.currentTime
      : undefined;
  }

  private youtubeState(payload: YoutubePlayerMessage): number | null {
    return payload.event === 'onStateChange'
      ? payload.info
      : typeof payload.info.playerState === 'number' ? payload.info.playerState : null;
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
