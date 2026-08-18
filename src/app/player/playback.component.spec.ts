import { fakeAsync, tick } from '@angular/core/testing';
import { PlayerConfiguration, PlayerItem } from '../core/player.models';
import { PlaybackComponent } from './playback.component';

describe('PlaybackComponent', () => {
  let component: PlaybackComponent;

  beforeEach(() => {
    spyOn(console, 'info');
    spyOn(console, 'warn');
    component = new PlaybackComponent();
  });

  afterEach(() => component.ngOnDestroy());

  it('ordena a playlist, respeita duração da imagem e repete', fakeAsync(() => {
    component.items = [item(2, 2, 'VIDEO', null), item(1, 1, 'IMAGEM', 2)];

    expect(component.currentItem?.id).toBe(1);
    component.onImageLoaded();
    expect(component.mediaVisible).toBeTrue();
    tick(1999);
    expect(component.currentItem?.id).toBe(1);
    tick(1);
    expect(component.currentItem?.id).toBe(1);
    expect(component.mediaVisible).toBeFalse();
    tick(500);
    expect(component.currentItem?.id).toBe(2);
    component.onVideoEnded();
    tick(500);
    expect(component.currentItem?.id).toBe(1);
  }));

  it('usa duração natural do vídeo quando não há limite', fakeAsync(() => {
    const video = jasmine.createSpyObj<HTMLVideoElement>('video', ['play']);
    video.play.and.returnValue(Promise.resolve());
    component.items = [item(1, 1, 'VIDEO', null), item(2, 2, 'IMAGEM', 1)];

    component.onVideoReady(video);
    tick(30_000);
    expect(component.currentItem?.id).toBe(1);
    component.onVideoEnded();
    expect(component.mediaVisible).toBeFalse();
    tick(500);
    expect(component.currentItem?.id).toBe(2);
  }));

  it('inicia vídeo local com áudio habilitado', () => {
    const video = document.createElement('video');
    spyOn(video, 'play').and.returnValue(Promise.resolve());
    video.muted = true;
    video.defaultMuted = true;
    video.volume = 0;
    component.items = [item(1, 1, 'VIDEO', null)];

    component.onVideoReady(video);

    expect(video.muted).toBeFalse();
    expect(video.defaultMuted).toBeFalse();
    expect(video.volume).toBe(1);
  });

  it('monta embed do YouTube sem mute permanente', () => {
    component.items = [youtubeItem(1, 'VIDEO')];

    const trustedUrl = String(component.youtubeUrl);

    expect(trustedUrl).toContain('autoplay=1');
    expect(trustedUrl).not.toContain('mute=1');
  });

  it('executa interrupção por intervalo e retoma a fonte principal', fakeAsync(() => {
    component.configuration = continuousConfiguration();

    expect(component.currentItem?.id).toBe(1);
    component.onImageLoaded();
    tick(10_000);
    expect(component.currentItem?.id).toBe(2);

    component.onImageLoaded();
    tick(1000);
    tick(500);
    expect(component.currentItem?.id).toBe(1);
  }));

  it('pause congela o timer da interrupção e play retoma o contador restante', fakeAsync(() => {
    component.configuration = continuousConfiguration();
    component.onImageLoaded();

    tick(5000);
    component.onRemoteKeyDown(new KeyboardEvent('keydown', { key: 'MediaPause' }));
    tick(20_000);
    expect(component.currentItem?.id).toBe(1);

    component.onRemoteKeyDown(new KeyboardEvent('keydown', { key: 'MediaPlay' }));
    tick(4999);
    expect(component.currentItem?.id).toBe(1);
    tick(1);
    expect(component.currentItem?.id).toBe(2);
  }));

  it('pause global preserva os 25 segundos restantes mesmo após pausa longa', fakeAsync(() => {
    component.configuration = channelProgramConfiguration(item(1, 1, 'IMAGEM', null), 30);
    component.onImageLoaded();

    tick(5000);
    component.onRemoteKeyDown(new KeyboardEvent('keydown', { key: 'MediaPause' }));
    tick(20 * 60 * 1000);
    expect(component.currentItem?.id).toBe(1);

    component.onRemoteKeyDown(new KeyboardEvent('keydown', { key: 'MediaPlay' }));
    tick(24_999);
    expect(component.currentItem?.id).toBe(1);
    tick(1);
    expect(component.currentItem?.id).toBe(2);
  }));

  it('antecipa bloco próximo e não repete no horário original', fakeAsync(() => {
    const firstBase = { ...item(1, 1, 'VIDEO', null), ordem: 1 };
    const secondBase = { ...item(4, 2, 'IMAGEM', null), ordem: 2 };
    component.configuration = channelProgramConfiguration([firstBase, secondBase], 30);
    component.onVideoReady(document.createElement('video'));

    tick(1000);
    component.onVideoEnded();
    tick(500);
    expect(component.currentItem?.id).toBe(2);

    component.onImageLoaded();
    tick(1500);
    expect(component.currentItem?.id).toBe(3);

    component.onImageLoaded();
    tick(1500);
    expect(component.currentItem?.id).toBe(4);

    component.onImageLoaded();
    tick(29_999);
    expect(component.currentItem?.id).toBe(4);
    tick(1);
    expect(component.currentItem?.id).toBe(2);
  }));

  it('comandos globais NEXT, PREVIOUS e RESTART operam na execução', fakeAsync(() => {
    component.items = [item(1, 1, 'IMAGEM', 10), item(2, 2, 'IMAGEM', 10)];

    component.onRemoteKeyDown(new KeyboardEvent('keydown', { key: 'MediaTrackNext' }));
    expect(component.currentItem?.id).toBe(2);

    component.onRemoteKeyDown(new KeyboardEvent('keydown', { key: 'MediaTrackPrevious' }));
    expect(component.currentItem?.id).toBe(1);

    component.onImageLoaded();
    tick(5000);
    component.onRemoteKeyDown(new KeyboardEvent('keydown', { key: 'Home' }));
    tick(9999);
    expect(component.currentItem?.id).toBe(1);
    tick(501);
    expect(component.currentItem?.id).toBe(2);
  }));

  it('retoma vídeo principal no ponto anterior após bloco comercial', fakeAsync(() => {
    const mainVideo = document.createElement('video');
    spyOn(mainVideo, 'play').and.returnValue(Promise.resolve());
    spyOn(mainVideo, 'pause');
    Object.defineProperty(mainVideo, 'currentTime', { value: 42, writable: true, configurable: true });
    component.configuration = continuousConfiguration(item(1, 1, 'VIDEO', null));
    component.onVideoReady(mainVideo);

    tick(10_000);
    expect(component.currentItem?.id).toBe(2);
    component.onImageLoaded();
    tick(1500);
    expect(component.currentItem?.id).toBe(1);

    const resumedVideo = document.createElement('video');
    spyOn(resumedVideo, 'play').and.returnValue(Promise.resolve());
    component.onVideoReady(resumedVideo);
    expect(resumedVideo.currentTime).toBe(42);
  }));

  it('retoma YouTube principal com um seekTo após bloco comercial', fakeAsync(() => {
    const initialFrame = youtubeFrame();
    component.configuration = continuousConfiguration(youtubeItem(1, 'VIDEO'));
    component.onYoutubeLoaded(initialFrame.frame);
    tick(750);

    tick(10_000);
    expect(component.currentItem?.id).toBe(2);
    component.onImageLoaded();
    tick(1500);
    expect(component.currentItem?.id).toBe(1);
    expect(String(component.youtubeUrl)).toContain('start=10');
    expect(String(component.youtubeUrl)).toContain('autoplay=0');

    const resumedFrame = youtubeFrame();
    component.onYoutubeLoaded(resumedFrame.frame);
    tick(300);
    component.onYoutubeLoaded(resumedFrame.frame);
    tick(750);

    const commands = resumedFrame.postMessage.calls.allArgs()
      .map(([message]) => JSON.parse(message as string));
    expect(commands.filter((command) => command.func === 'seekTo').length).toBe(1);
    expect(commands.find((command) => command.func === 'seekTo')?.args).toEqual([10, true]);
    expect(commands.filter((command) => command.func === 'playVideo').length).toBe(1);
  }));

  it('não reinicia canal quando a mesma programação sincroniza novamente', fakeAsync(() => {
    const configuration = channelProgramConfiguration(youtubeItem(1, 'VIDEO'));
    component.configuration = configuration;
    component.onYoutubeLoaded(youtubeFrame().frame);
    tick(750);

    tick(5000);
    component.configuration = configuration;
    expect(component.currentItem?.id).toBe(1);

    tick(5000);
    expect(component.currentItem?.id).toBe(2);
  }));

  it('retoma o mesmo vídeo base após bloco comercial quando há múltiplas bases', fakeAsync(() => {
    const firstBase = { ...youtubeItem(1, 'VIDEO'), ordem: 1 };
    const secondBase = { ...youtubeItem(4, 'VIDEO'), ordem: 2 };
    const configuration = channelProgramConfiguration([firstBase, secondBase]);
    component.configuration = configuration;
    component.onYoutubeLoaded(youtubeFrame().frame);
    tick(750);

    tick(10_000);
    expect(component.currentItem?.id).toBe(2);

    component.onImageLoaded();
    tick(1500);
    expect(component.currentItem?.id).toBe(3);

    component.onImageLoaded();
    tick(1500);
    expect(component.currentItem?.id).toBe(1);
    expect(String(component.youtubeUrl)).toContain('start=10');
  }));

  it('avança para o próximo vídeo base quando o YouTube principal termina', fakeAsync(() => {
    const firstFrame = youtubeFrame();
    const firstBase = { ...youtubeItem(1, 'VIDEO'), ordem: 1 };
    const secondBase = { ...youtubeItem(4, 'VIDEO'), ordem: 2 };
    const configuration = channelProgramConfiguration([firstBase, secondBase], 120);
    component.configuration = configuration;
    component.onYoutubeLoaded(firstFrame.frame);
    tick(750);

    const endedMessage = new MessageEvent('message', {
      data: JSON.stringify({ event: 'onStateChange', info: 0 })
    });
    Object.defineProperty(endedMessage, 'source', {
      value: firstFrame.frame.contentWindow,
      configurable: true
    });
    component.onYoutubeMessage(endedMessage);
    tick(500);

    expect(component.currentItem?.id).toBe(4);
    expect(String(component.youtubeUrl)).not.toContain('start=');
  }));

  it('avança para o próximo vídeo base quando o YouTube envia infoDelivery finalizado', fakeAsync(() => {
    const firstFrame = youtubeFrame();
    const firstBase = { ...youtubeItem(1, 'VIDEO'), ordem: 1 };
    const secondBase = { ...youtubeItem(4, 'VIDEO'), ordem: 2 };
    const configuration = channelProgramConfiguration([firstBase, secondBase], 120);
    component.configuration = configuration;
    component.onYoutubeLoaded(firstFrame.frame);
    tick(750);

    const endedMessage = new MessageEvent('message', {
      data: JSON.stringify({ event: 'infoDelivery', info: { playerState: 0 } })
    });
    Object.defineProperty(endedMessage, 'source', {
      value: firstFrame.frame.contentWindow,
      configurable: true
    });
    component.onYoutubeMessage(endedMessage);
    tick(500);

    expect(component.currentItem?.id).toBe(4);
    expect(String(component.youtubeUrl)).not.toContain('start=');
  }));

  it('avança após erro e aplica atualização somente ao terminar o item atual', fakeAsync(() => {
    component.items = [item(1, 1, 'VIDEO', null), item(2, 2, 'IMAGEM', 1)];
    component.items = [item(3, 1, 'IMAGEM', 1)];

    expect(component.currentItem?.id).toBe(1);
    component.onMediaError();
    tick(499);
    expect(component.currentItem?.id).toBe(1);
    tick(1);
    expect(component.currentItem?.id).toBe(3);
  }));

  it('repete playlist de item único sem travar', fakeAsync(() => {
    const changes: Array<number | undefined> = [];
    component.mediaChange.subscribe((id) => changes.push(id));
    component.items = [item(1, 1, 'IMAGEM', 1)];
    component.onImageLoaded();
    tick(1500);

    expect(component.currentItem?.id).toBe(1);
    expect(changes).toEqual([11, 11]);
  }));

  it('só revela a próxima mídia depois que ela estiver pronta', fakeAsync(() => {
    component.items = [item(1, 1, 'IMAGEM', 1), item(2, 2, 'VIDEO', null)];
    component.onImageLoaded();

    tick(1000);
    expect(component.mediaVisible).toBeFalse();
    tick(500);
    expect(component.currentItem?.id).toBe(2);
    expect(component.mediaVisible).toBeFalse();

    const video = jasmine.createSpyObj<HTMLVideoElement>('video', ['play']);
    video.play.and.returnValue(Promise.resolve());
    component.onVideoReady(video);
    expect(component.mediaVisible).toBeTrue();
  }));

  it('controla vídeo com o direcional do controle remoto', () => {
    const video = document.createElement('video');
    const play = spyOn(video, 'play').and.returnValue(Promise.resolve());
    const pause = spyOn(video, 'pause');
    Object.defineProperty(video, 'paused', { value: false, configurable: true });
    Object.defineProperty(video, 'duration', { value: 60, configurable: true });
    video.currentTime = 20;
    component.items = [item(1, 1, 'VIDEO', null)];
    component.onVideoReady(video);

    component.onRemoteKeyDown(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(pause).toHaveBeenCalled();

    Object.defineProperty(video, 'paused', { value: true, configurable: true });
    component.onRemoteKeyDown(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(play).toHaveBeenCalledTimes(2);

    component.onRemoteKeyDown(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    expect(video.currentTime).toBe(30);
    component.onRemoteKeyDown(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
    expect(video.currentTime).toBe(20);
  });

  function item(
    id: number,
    order: number,
    type: 'IMAGEM' | 'VIDEO',
    duration: number | null
  ): PlayerItem {
    return {
      id,
      ordem: order,
      duracaoSegundos: duration,
      midia: {
        id: id + 10,
        nome: `Mídia ${id}`,
        tipo: type,
        orientacao: 'HORIZONTAL',
        mimeType: type === 'IMAGEM' ? 'image/png' : 'video/mp4',
        largura: 1920,
        altura: 1080,
        url: `https://media/${id}`,
        urlExpiraEm: null
      }
    };
  }

  function youtubeItem(
    id: number,
    type: 'VIDEO' | 'PLAYLIST' | 'LIVE'
  ): PlayerItem {
    return {
      id,
      ordem: 1,
      duracaoSegundos: 30,
      midia: {
        id: id + 10,
        nome: `YouTube ${id}`,
        tipo: 'FONTE_EXTERNA',
        orientacao: 'HORIZONTAL',
        provedor: 'YOUTUBE',
        tipoConteudo: type,
        identificadorExterno: 'abc123',
        mimeType: null,
        largura: null,
        altura: null,
        url: null,
        urlExpiraEm: null
      }
    };
  }

  function continuousConfiguration(main: PlayerItem = item(1, 1, 'IMAGEM', null)): PlayerConfiguration {
    return {
      alterada: true,
      estado: 'CONTEUDO_DISPONIVEL',
      modo: 'CANAL_CONTINUO',
      tela: {
        id: 1,
        nome: 'TV',
        orientacao: 'HORIZONTAL',
        versaoConfiguracao: 1
      },
      playlist: null,
      itens: [],
      canalContinuo: {
        fontePrincipal: main,
        interrupcoes: [
          {
            id: 99,
            ordem: 0,
            tipoAgendamento: 'INTERVALO',
            intervaloSegundos: 1,
            horarios: [],
            prioridade: 10,
            playlist: {
              id: 5,
              nome: 'Ofertas',
              orientacao: 'HORIZONTAL',
              versao: 1
            },
            itens: [item(2, 1, 'IMAGEM', 1)]
          }
        ]
      }
    };
  }

  function channelProgramConfiguration(
    main: PlayerItem | PlayerItem[] = item(1, 1, 'IMAGEM', null),
    intervaloSegundos = 1
  ): PlayerConfiguration {
    const bases = Array.isArray(main) ? main : [main];
    return {
      alterada: true,
      estado: 'CONTEUDO_DISPONIVEL',
      modo: 'CANAL_CONTINUO',
      tela: {
        id: 1,
        nome: 'TV',
        orientacao: 'HORIZONTAL',
        versaoConfiguracao: 4
      },
      playlist: {
        id: 1,
        nome: 'Principal',
        orientacao: 'HORIZONTAL',
        versao: 21
      },
      itens: [],
      programacao: {
        id: 4,
        nome: 'Tv sala',
        tipo: 'CANAL',
        versao: 3,
        playlist: null,
        canal: {
          bases,
          blocos: [
            {
              id: 6,
              ordem: 0,
              tipoAgendamento: 'INTERVALO',
              intervaloSegundos,
              horarios: [],
              prioridade: 0,
              playlist: {
                id: 3,
                nome: 'Imagens grafica',
                orientacao: 'HORIZONTAL',
                versao: 41
              },
              itens: [item(2, 1, 'IMAGEM', 1), item(3, 2, 'IMAGEM', 1)]
            }
          ],
          janelaAntecipacaoSegundos: 60
        }
      }
    };
  }

  function youtubeFrame(): {
    frame: HTMLIFrameElement;
    postMessage: jasmine.Spy;
  } {
    const postMessage = jasmine.createSpy('postMessage');
    return {
      frame: { contentWindow: { postMessage } } as unknown as HTMLIFrameElement,
      postMessage,
    };
  }
});
