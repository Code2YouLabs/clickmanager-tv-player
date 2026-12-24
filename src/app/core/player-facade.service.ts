import { HttpErrorResponse } from '@angular/common/http';
import { Injectable, OnDestroy, signal } from '@angular/core';
import { EMPTY, Subscription, catchError, exhaustMap, filter, timer } from 'rxjs';
import { DeviceStorageService } from './device-storage.service';
import { PlayerApiService } from './player-api.service';
import {
  ActivationStatus,
  HeartbeatPayload,
  PendingActivation,
  PlayerConfiguration,
  PlayerVisualState
} from './player.models';
import { RuntimeConfigService } from './runtime-config.service';

@Injectable({ providedIn: 'root' })
export class PlayerFacadeService implements OnDestroy {
  readonly state = signal<PlayerVisualState>('INICIANDO');
  readonly activation = signal<PendingActivation | null>(null);
  readonly configuration = signal<PlayerConfiguration | null>(null);
  readonly connectionUnavailable = signal(false);

  private activationPolling?: Subscription;
  private syncPolling?: Subscription;
  private heartbeatPolling?: Subscription;
  private invalidationTimer?: number;
  private currentMediaId?: number;
  private lastSynchronization?: string;
  private invalidating = false;
  private revisaoSuspensao = 0;

  constructor(
    private readonly api: PlayerApiService,
    private readonly storage: DeviceStorageService,
    private readonly runtimeConfig: RuntimeConfigService
  ) {}

  start(): void {
    const credential = this.storage.getCredential();
    if (credential) {
      this.startAuthenticated(credential);
      return;
    }
    const pending = this.storage.getPendingActivation();
    if (pending && new Date(pending.expiraEm).getTime() > Date.now()) {
      this.activation.set(pending);
      this.state.set('AGUARDANDO_ATIVACAO');
      this.startActivationPolling(pending.identificador);
      return;
    }
    this.createActivation();
  }

  createActivation(): void {
    this.stopAllPolling();
    this.storage.clearPendingActivation();
    this.activation.set(null);
    this.state.set('INICIANDO');
    this.api.createActivation().subscribe({
      next: (created) => {
        this.storage.savePendingActivation(created);
        this.activation.set(created);
        this.connectionUnavailable.set(false);
        this.state.set('AGUARDANDO_ATIVACAO');
        this.startActivationPolling(created.identificador);
      },
      error: () => {
        this.connectionUnavailable.set(true);
        this.state.set('CONEXAO_INDISPONIVEL');
      }
    });
  }

  resetDevice(): void {
    this.stopAllPolling();
    this.storage.reset();
    this.configuration.set(null);
    this.currentMediaId = undefined;
    this.lastSynchronization = undefined;
    this.createActivation();
  }

  shutdown(): void {
    this.stopAllPolling();
  }

  setCurrentMedia(mediaId: number | undefined): void {
    this.currentMediaId = mediaId;
    if (mediaId !== undefined) {
      this.state.set('REPRODUZINDO');
    }
  }

  retry(): void {
    if (this.storage.getCredential()) {
      this.startAuthenticated(this.storage.getCredential()!);
    } else {
      this.createActivation();
    }
  }

  ngOnDestroy(): void {
    this.stopAllPolling();
  }

  private startActivationPolling(identifier: string): void {
    this.activationPolling?.unsubscribe();
    this.activationPolling = timer(
      0,
      this.runtimeConfig.value.activationPollIntervalMs
    )
      .pipe(
        exhaustMap(() =>
          this.api.getActivationStatus(identifier).pipe(
            catchError(() => {
              this.connectionUnavailable.set(true);
              return EMPTY;
            })
          )
        )
      )
      .subscribe((status) => this.handleActivationStatus(status));
  }

  private handleActivationStatus(status: ActivationStatus): void {
    this.connectionUnavailable.set(false);
    if (status.status === 'AGUARDANDO_VINCULO') {
      return;
    }
    if (status.status === 'ATIVACAO_CONCLUIDA' && status.credencial) {
      this.activationPolling?.unsubscribe();
      this.storage.saveCredential(status.credencial);
      this.storage.clearPendingActivation();
      this.activation.set(null);
      this.startAuthenticated(status.credencial);
      return;
    }
    this.activationPolling?.unsubscribe();
    this.storage.clearPendingActivation();
    this.state.set('ATIVACAO_EXPIRADA');
  }

  private startAuthenticated(credential: string): void {
    this.stopAllPolling();
    this.invalidating = false;
    this.state.set('SINCRONIZANDO');
    this.syncPolling = timer(0, this.runtimeConfig.value.syncIntervalMs)
      .pipe(
        exhaustMap(() => {
          const versions = this.versionsForNextSync();
          const revisao = this.revisaoSuspensao;
          return this.api
            .getConfiguration(
              credential,
              versions.configurationVersion,
              versions.playlistVersion
            )
            .pipe(filter(() => revisao === this.revisaoSuspensao), catchError((error) => this.handleAuthenticatedError(error)));
        })
      )
      .subscribe((response) => this.handleConfiguration(response));

    this.heartbeatPolling = timer(
      0,
      this.runtimeConfig.value.heartbeatIntervalMs
    )
      .pipe(
        exhaustMap(() =>
          this.api
            .sendHeartbeat(credential, this.heartbeatPayload())
            .pipe(catchError((error) => this.handleAuthenticatedError(error)))
        )
      )
      .subscribe(() => this.connectionUnavailable.set(false));
  }

  private handleConfiguration(response: PlayerConfiguration): void {
    this.connectionUnavailable.set(false);
    this.lastSynchronization = new Date().toISOString();
    if (!response.alterada && this.configuration()) {
      return;
    }
    const normalized: PlayerConfiguration = {
      ...response,
      itens: [...response.itens].sort((first, second) => first.ordem - second.ordem)
    };
    console.info('[ClickTV Player]', 'configuration synchronized', {
      alterada: normalized.alterada,
      estado: normalized.estado,
      modo: normalized.modo,
      telaId: normalized.tela.id,
      versaoConfiguracao: normalized.tela.versaoConfiguracao,
      playlistId: normalized.playlist?.id,
      playlistVersao: normalized.playlist?.versao,
      itens: normalized.itens.length,
      programacao: normalized.programacao ? {
        id: normalized.programacao.id,
        nome: normalized.programacao.nome,
        tipo: normalized.programacao.tipo,
        versao: normalized.programacao.versao,
        bases: normalized.programacao.canal?.bases.length ?? 0,
        blocos: normalized.programacao.canal?.blocos.map((bloco) => ({
          id: bloco.id,
          ordem: bloco.ordem,
          playlistId: bloco.playlist?.id,
          playlistVersao: bloco.playlist?.versao,
          tipoAgendamento: bloco.tipoAgendamento,
          intervaloSegundos: bloco.intervaloSegundos,
          itens: bloco.itens.length,
          midias: bloco.itens.map((item) => ({
            itemId: item.id,
            midiaId: item.midia.id,
            nome: item.midia.nome,
            tipo: item.midia.tipo,
            hasUrl: Boolean(item.midia.url),
            urlExpiraEm: item.midia.urlExpiraEm
          }))
        })) ?? []
      } : null
    });
    this.configuration.set(normalized);
    const hasPlayback = normalized.itens.length > 0
      || Boolean(normalized.canalContinuo?.fontePrincipal)
      || Boolean(normalized.programacao?.canal?.bases?.length)
      || normalized.programacao?.tipo === 'PLAYLIST';
    this.state.set(
      normalized.estado === 'SEM_CONTEUDO' || !hasPlayback
        ? 'SEM_CONTEUDO'
        : 'REPRODUZINDO'
    );
  }

  private versionsForNextSync(): {
    configurationVersion?: number;
    playlistVersion?: number;
  } {
    const current = this.configuration();
    if (!current || this.urlsNeedRenewal(current)) {
      return {};
    }
    return {
      configurationVersion: current.tela.versaoConfiguracao,
      playlistVersion: current.playlist?.versao
    };
  }

  private urlsNeedRenewal(configuration: PlayerConfiguration): boolean {
    const threshold =
      Date.now() + Math.max(120_000, this.runtimeConfig.value.syncIntervalMs * 2);
    return this.allPlaybackItems(configuration).some((item) => {
      const expiration = item.midia.urlExpiraEm;
      return expiration !== null && new Date(expiration).getTime() <= threshold;
    });
  }

  private allPlaybackItems(configuration: PlayerConfiguration) {
    return [
      ...configuration.itens,
      ...(configuration.canalContinuo?.fontePrincipal ? [configuration.canalContinuo.fontePrincipal] : []),
      ...(configuration.canalContinuo?.interrupcoes.flatMap((interruption) => interruption.itens) ?? []),
      ...(configuration.programacao?.canal?.bases ?? []),
      ...(configuration.programacao?.canal?.blocos.flatMap((bloco) => bloco.itens) ?? [])
    ];
  }

  private heartbeatPayload(): HeartbeatPayload {
    const current = this.configuration();
    return {
      versaoPlayer: '1.0.2',
      modoReproducao: current?.modo ?? 'PLAYLIST',
      estadoReproducao: current?.programacao?.tipo === 'CANAL' ? 'PLAYING_BASE' : current?.modo === 'CANAL_CONTINUO' ? 'CANAL_CONTINUO' : 'PLAYLIST',
      versaoConfiguracao: current?.tela.versaoConfiguracao,
      playlistId: current?.playlist?.id,
      playlistVersao: current?.playlist?.versao,
      midiaAtualId: this.currentMediaId,
      resolucaoTela: `${window.screen.width}x${window.screen.height}`,
      userAgent: navigator.userAgent.slice(0, 500),
      ultimaSincronizacaoEm: this.lastSynchronization
    };
  }

  private handleAuthenticatedError(error: unknown) {
    if (error instanceof HttpErrorResponse && error.status === 401) {
      this.invalidateCredential();
    } else if (error instanceof HttpErrorResponse && error.status === 403) {
      // A suspensão não desvincula o dispositivo; descarta a configuração e continua consultando.
      this.revisaoSuspensao++;
      this.configuration.set(null);
      this.currentMediaId = undefined;
      this.connectionUnavailable.set(false);
      this.state.set('MODULO_SUSPENSO');
    } else {
      this.connectionUnavailable.set(true);
      if (!this.configuration() && this.state() !== 'MODULO_SUSPENSO') {
        this.state.set('CONEXAO_INDISPONIVEL');
      }
    }
    return EMPTY;
  }

  private invalidateCredential(): void {
    if (this.invalidating) {
      return;
    }
    this.invalidating = true;
    this.stopAllPolling();
    this.storage.reset();
    this.configuration.set(null);
    this.activation.set(null);
    this.state.set('DISPOSITIVO_INVALIDO');
    this.invalidationTimer = window.setTimeout(() => {
      this.invalidating = false;
      this.createActivation();
    }, 1500);
  }

  private stopAllPolling(): void {
    this.activationPolling?.unsubscribe();
    this.syncPolling?.unsubscribe();
    this.heartbeatPolling?.unsubscribe();
    this.activationPolling = undefined;
    this.syncPolling = undefined;
    this.heartbeatPolling = undefined;
    if (this.invalidationTimer !== undefined) {
      window.clearTimeout(this.invalidationTimer);
      this.invalidationTimer = undefined;
    }
  }
}
