export type PlayerVisualState =
  | 'INICIANDO'
  | 'AGUARDANDO_ATIVACAO'
  | 'ATIVACAO_EXPIRADA'
  | 'SINCRONIZANDO'
  | 'SEM_CONTEUDO'
  | 'REPRODUZINDO'
  | 'MODULO_SUSPENSO'
  | 'CONEXAO_INDISPONIVEL'
  | 'DISPOSITIVO_INVALIDO'
  | 'ERRO';

export type ActivationPublicStatus =
  | 'AGUARDANDO_VINCULO'
  | 'ATIVACAO_CONCLUIDA'
  | 'EXPIRADA'
  | 'CONSUMIDA_OU_INVALIDA';

export interface ActivationCreated {
  identificador: string;
  codigo: string;
  expiraEm: string;
}

export interface ActivationStatus {
  status: ActivationPublicStatus;
  expiraEm: string | null;
  credencial: string | null;
}

export type PendingActivation = ActivationCreated;

export interface PlayerScreen {
  id: number;
  nome: string;
  orientacao: 'HORIZONTAL' | 'VERTICAL' | 'QUADRADA' | 'INDEFINIDA';
  versaoConfiguracao: number;
}

export interface PlayerPlaylist {
  id: number;
  nome: string;
  orientacao: PlayerScreen['orientacao'];
  versao: number;
}

export interface PlayerMedia {
  id: number;
  nome: string;
  tipo: 'IMAGEM' | 'VIDEO' | 'FONTE_EXTERNA';
  orientacao: PlayerScreen['orientacao'];
  provedor?: 'YOUTUBE' | null;
  tipoConteudo?: 'VIDEO' | 'PLAYLIST' | 'LIVE' | null;
  identificadorExterno?: string | null;
  mimeType: string | null;
  largura: number | null;
  altura: number | null;
  url: string | null;
  urlExpiraEm: string | null;
}

export interface PlayerItem {
  id: number;
  ordem: number;
  duracaoSegundos: number | null;
  midia: PlayerMedia;
}

export type PlayerPlaybackMode = 'PLAYLIST' | 'CANAL_CONTINUO';
export type PlayerInterruptionScheduleType = 'INTERVALO' | 'HORARIO';
export type PlayerProgramType = 'PLAYLIST' | 'CANAL';

export interface PlayerContinuousChannel {
  fontePrincipal: PlayerItem;
  interrupcoes: PlayerInterruption[];
}

export interface PlayerChannelProgram {
  bases: PlayerItem[];
  blocos: PlayerInterruption[];
  janelaAntecipacaoSegundos: number;
}

export interface PlayerProgram {
  id: number;
  nome: string;
  tipo: PlayerProgramType;
  versao: number;
  playlist: PlayerPlaylist | null;
  canal: PlayerChannelProgram | null;
}

export interface PlayerInterruption {
  id: number;
  ordem?: number | null;
  tipoAgendamento: PlayerInterruptionScheduleType;
  intervaloSegundos: number | null;
  horarios: string[];
  prioridade: number;
  playlist: PlayerPlaylist;
  itens: PlayerItem[];
}

export type PlayerExecutionTargetType = 'MIDIA' | 'PLAYLIST' | 'PROGRAMACAO' | 'GRADE';

export interface PlayerGradeItem {
  id: number;
  horarioInicio: string;
  tipoReferencia: 'PLAYLIST' | 'PROGRAMACAO';
  referenciaId: number;
  playlist: PlayerPlaylist | null;
  programacao: PlayerProgram | null;
  itens: PlayerItem[];
}

export interface PlayerGrade {
  id: number;
  nome: string;
  versao: number;
  itens: PlayerGradeItem[];
}

export interface PlayerExecutionPlan {
  tipoAlvo: PlayerExecutionTargetType;
  alvoId: number;
  midia: PlayerMedia | null;
  playlist: PlayerPlaylist | null;
  programacao: PlayerProgram | null;
  grade: PlayerGrade | null;
  itens: PlayerItem[];
}

export interface PlayerConfiguration {
  alterada: boolean;
  estado: 'CONTEUDO_DISPONIVEL' | 'SEM_CONTEUDO';
  modo?: PlayerPlaybackMode;
  tela: PlayerScreen;
  playlist: PlayerPlaylist | null;
  itens: PlayerItem[];
  canalContinuo?: PlayerContinuousChannel | null;
  programacao?: PlayerProgram | null;
  executionPlan?: PlayerExecutionPlan | null;
}

export interface HeartbeatPayload {
  versaoPlayer?: string;
  modoReproducao?: PlayerPlaybackMode;
  estadoReproducao?: string;
  versaoConfiguracao?: number;
  playlistId?: number;
  playlistVersao?: number;
  midiaAtualId?: number;
  resolucaoTela?: string;
  userAgent?: string;
  ultimaSincronizacaoEm?: string;
}

export interface HeartbeatResponse {
  recebidoEm: string;
}
