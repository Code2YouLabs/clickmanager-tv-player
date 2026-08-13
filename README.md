# ClickManager TV Player

Player web independente do ClickTV para navegadores de Smart TV, Android TV,
TV Box e computadores. O player usa somente a API pública do ClickTV.

## Documentação do ecossistema

A documentação geral da arquitetura, infraestrutura, ambiente local e operação
do ClickManager está em:

https://github.com/Code2YouLabs/clickmanager-docs

## Executar localmente

```bash
npm install
npm start
```

Por padrão, o frontend fica em `http://localhost:4400` e usa a API em
`http://localhost:8080`. Para alterar a API local, edite `src/assets/env.js`.

Para testar em uma TV na mesma rede, mantenha o backend na porta `8080` e use:

```bash
npm run start:lan
```

O player ficará disponível na porta `4400` de todos os endereços locais da
máquina. O endereço da API é calculado automaticamente com o mesmo host usado
para abrir o player.

## Testar e gerar o build

```bash
npm test
npm run test:legacy
npm run lint
npm run build:prod
```

O build web é gerado em `dist/clickmanager-tv-player/browser`.

## Smart TVs legadas

O mesmo endereço detecta automaticamente navegadores antigos e carrega um
player ES5 independente do Angular. O modo legado suporta:

- Samsung Tizen anterior à versão 8, incluindo a UN40J5500 com Tizen 2.3;
- ativação por código e credencial permanente;
- sincronização periódica e heartbeat;
- imagens e vídeos;
- repetição contínua e avanço quando uma mídia falha;
- atualização da playlist ao finalizar a mídia atual.

Para validar o modo legado em um navegador moderno, acrescente `?legacy=1` à
URL. Esse parâmetro é apenas uma ferramenta de diagnóstico.

## Configuração Docker

```bash
docker build -t clickmanager-tv-player .
docker run --rm -p 8081:80 \
  -e CLICKTV_API_BASE_URL=https://api.clickmanager.com.br \
  -e CLICKTV_SYNC_INTERVAL_SECONDS=60 \
  -e CLICKTV_HEARTBEAT_INTERVAL_SECONDS=30 \
    clickmanager-tv-player
```

Acesse `http://localhost:8081`.

Variáveis:

- `CLICKTV_API_BASE_URL`: endereço público do backend, sem barra final.
- `CLICKTV_SYNC_INTERVAL_SECONDS`: intervalo de sincronização; padrão `60`.
- `CLICKTV_HEARTBEAT_INTERVAL_SECONDS`: intervalo do heartbeat; padrão `30`.
- `CLICKTV_ACTIVATION_POLL_INTERVAL_SECONDS`: consulta da ativação; padrão `3`.

## Fluxo de teste

1. Abra o player no navegador.
2. Copie o código de seis dígitos exibido.
3. No ClickManager, vincule uma tela usando esse código.
4. Associe uma playlist padrão à tela.
5. O player sincronizará e iniciará a reprodução automaticamente.

A credencial permanente fica somente no armazenamento local do navegador e é
enviada exclusivamente no header `Authorization`.

## Player Android

O contêiner Android TV em Kotlin e Jetpack Compose está em
[`android/`](android/README.md). Ele carrega este mesmo player Angular em uma
WebView, mantendo a URL configurável no aparelho para testes locais,
homologação e produção.

Em produção, a página `https://tv.clickmanager.com.br/download` apresenta as
instruções de instalação e entrega o APK mais recente pelo endereço estável
`https://tv.clickmanager.com.br/downloads/clicktv-player.apk`.

## CI/CD

O GitHub Actions valida o player web e Android a cada pull request. Ao publicar
na branch `main`, o pipeline:

1. executa testes, lint e build de produção do Angular;
2. valida o player legado;
3. executa testes e lint do Android;
4. gera e verifica o APK e o App Bundle de produção assinados;
5. incorpora o APK ao site e publica a imagem Docker no GHCR com as tags
   `latest` e SHA;
6. após sucesso, atualiza somente o serviço `tv-player` na VPS.

Imagem oficial:

```text
ghcr.io/leonardombr89/clickmanager-tv-player:latest
```

O deploy exige os secrets `SSH_HOST`, `SSH_USER` e `SSH_PRIVATE_KEY`. A
assinatura Android usa `CLICKTV_ANDROID_KEYSTORE_BASE64`,
`CLICKTV_ANDROID_KEYSTORE_PASSWORD`, `CLICKTV_ANDROID_KEY_ALIAS` e
`CLICKTV_ANDROID_KEY_PASSWORD`. O envio automático para o teste interno usa o
secret `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`, contendo o JSON completo de uma
conta de serviço autorizada no Google Play Console a publicar em faixas de
teste. Na VPS, o serviço deve se chamar `tv-player` no arquivo
`/opt/clickmanager/docker-compose.prod.yml`.

O `versionCode` dos builds publicados pelo CI é calculado automaticamente com o
número e a tentativa da execução do GitHub Actions. Builds locais continuam
usando o valor declarado no Gradle.

A chave de assinatura é permanente: sua cópia local deve ser preservada para
que novas versões possam atualizar o aplicativo já instalado.

Na primeira configuração do Play App Signing, a chave deste APK deve ser
fornecida como chave de assinatura do app. Não escolha uma chave nova gerada
pelo Google, pois isso impediria que instalações feitas pelo APK direto fossem
atualizadas pela Play Store. O certificado esperado tem SHA-256:

```text
A1:62:A0:14:9F:C8:69:DD:C9:A0:72:00:3E:7D:9E:F6:
DE:5E:66:59:1B:0F:8A:11:47:9D:08:C1:78:A8:F2:35
```

Deploy manual na VPS:

```bash
cd /opt/clickmanager
docker-compose -f docker-compose.prod.yml pull tv-player
docker-compose -f docker-compose.prod.yml up -d --no-deps tv-player
docker-compose -f docker-compose.prod.yml ps tv-player
```
