# 📡 DoomTransmit

Compartilhamento de tela em tempo real, direto do navegador, via **WebRTC** com um
servidor de mídia **[LiveKit](https://livekit.io/) (SFU)**.
Sem instalar nada: quem transmite gera um link, quem assiste só abre o link.
Feito para um grupo de amigos (streams de jogos), com foco em baixa latência e em
**transmissões leves**: o PC de quem transmite envia uma cópia só, não importa quantos assistem.

## ✨ Recursos

- **Painel do transmissor** com lista das suas transmissões ativas (espectadores, status, tempo no ar) e criação de novas salas com título.
- **Escolha da fonte**: tela inteira, janela ou aba do navegador, com áudio do sistema/aba.
- **Predefinições de qualidade** (Leve 720p30, Jogos 720p60, Alta 1080p30, Texto/código, Economia), trocáveis **durante** a transmissão.
- **Simulcast + adaptive stream**: o transmissor envia 2–3 resoluções e cada espectador recebe a que cabe na conexão e no tamanho do player dele (quem tem internet ruim não trava os outros).
- **Microfone** opcional, mixado com o áudio da tela; **pausar** a imagem; **trocar de fonte** sem derrubar os espectadores.
- **Entrada com aprovação**: cada conta tem um link fixo, `https://SEU_DOMINIO/w/<usuario>` (nome da conta em minúsculas e sem acentos; ex.: `GusSactra` → `/w/gussactra`). Quem abre pede para entrar, e o transmissor aceita ou recusa. A aprovação vale só para a transmissão atual.
- **Modo aberto** (opcional, no estúdio): gera um link com chave aleatória (`/w/<chave>`) que entra direto e deixa de valer quando a transmissão acaba.
- **Player do espectador** com controles próprios: volume, tela cheia, Picture-in-Picture, modo teatro, estatísticas (resolução, fps, bitrate, perda de pacotes, jitter, camada recebida) e atalhos de teclado.
- **Chat** e **reações** em tempo real; o transmissor vê a lista de espectadores e pode **remover** alguém.
- **Reconexão automática**: se o transmissor cair ou recarregar a página, a sala espera `HOST_GRACE_SECONDS` e os espectadores voltam sozinhos. Uma queda (ou reinício) do servidor do site não interrompe o vídeo, que passa pelo LiveKit.
- **Segurança**: login com limite de tentativas (por IP e por usuário), senhas opcionalmente em hash **scrypt**, cookies `httpOnly`/`SameSite`, CSP restritiva e outros cabeçalhos de segurança, validação de todos os eventos do Socket.IO, container rodando sem root.

## ⚙️ Como funciona

1. O **transmissor** (usuário com conta) faz login, clica em "Iniciar transmissão" no painel e escolhe a tela/janela/aba.
2. Cada conta tem um **canal fixo** com link `/w/<usuario>`. É só mandar esse link uma vez: quem abrir antes de começar (ou depois que acabar) fica aguardando e pede entrada na próxima transmissão. O painel mostra também quem está ao vivo agora.
3. Cada **espectador** que abre o link informa um nome e, depois de aceito pelo transmissor (ou direto, no modo aberto), recebe o vídeo do servidor LiveKit. Espectadores não precisam de conta.

São dois serviços no servidor:

- **App (Node.js + Socket.IO)**: login, canais, presença, chat, reações, título, remoção de espectadores e a emissão dos **tokens de acesso** ao LiveKit (JWT assinado com `LIVEKIT_API_SECRET`; o transmissor só pode publicar no próprio canal, o espectador só pode assistir).
- **LiveKit (SFU)**: recebe **uma** trilha de tela (simulcast, 2–3 camadas) + uma de áudio do transmissor e **repassa** para cada espectador, sem recodificar (por isso 1 vCPU basta). Com *dynacast*, camadas que ninguém está vendo param de ser codificadas no PC do transmissor; com *adaptive stream*, cada espectador recebe a camada que cabe no player e na conexão dele.

```mermaid
flowchart LR
    H["Transmissor<br/>(navegador)"] -- "1 cópia: tela (simulcast) + áudio<br/>UDP 7882 / TCP 7881" --> LK["LiveKit (SFU)"]
    LK -- "camada adequada a cada um" --> V1["Espectador 1"]
    LK --> V2["Espectador 2"]
    LK --> V3["Espectador N"]
    H <-. "Socket.IO: canal, chat, token" .-> APP["App Node.js"]
    V1 <-. "Socket.IO: canal, chat, token" .-> APP
    APP -. "Twirp: remover participante" .-> LK
    C["Caddy (HTTPS 443)"] --- APP
    C --- LK
```

```mermaid
sequenceDiagram
    participant Host as Transmissor
    participant S as App (Socket.IO)
    participant LK as LiveKit
    participant V as Espectador

    V->>S: viewer:join {channel, name}
    S-->>V: ack {livekit: {url, token}}
    V->>LK: conecta (wss://DOMINIO/rtc) e aguarda
    Host->>S: host:join (canal = conta da sessão)
    S-->>Host: ack {livekit: {url, token}}
    Host->>LK: publica tela (simulcast) + áudio
    S-->>V: host:online
    LK--)V: vídeo + áudio (camada adequada)
    Host->>S: host:end
    S->>LK: RemoveParticipant (transmissor)
    S-->>V: room:ended (volta a aguardar)
```

O navegador do transmissor envia sempre uma cópia só (ex.: preset "Leve" ≈ 2 Mbps no total), então o upload dele não cresce com o número de espectadores. O limite passa a ser a banda de **saída** do servidor (≈ bitrate da camada × espectadores).

## 🧱 Stack

- **[Node.js](https://nodejs.org/) 20+ + [Express](https://expressjs.com/)** — servidor HTTP, API e arquivos estáticos.
- **[Socket.IO](https://socket.io/)** — canal, presença, chat e reações em tempo real.
- **[LiveKit](https://livekit.io/) `v1.9.11`** — servidor de mídia (SFU) com simulcast, dynacast, TURN embutido.
- **WebRTC (`getDisplayMedia`)** — captura de tela nativa do navegador.
- **HTML/CSS/JS puro** no front-end, sem build step e sem CDNs externos. O cliente do LiveKit fica em `public/vendor/` (ver abaixo).
- **Docker + Caddy** — deploy com HTTPS automático (Let's Encrypt) atrás de um reverse proxy.

## 📁 Estrutura do projeto

```
server.js               # ponto de entrada: Express, sessão, API HTTP e Socket.IO
src/
  config.js             # leitura das variáveis de ambiente (contas, LiveKit, limites)
  auth.js               # parser do AUTH_USERS, verificação de senha (texto/scrypt), limite de tentativas
  rooms.js              # canais em memória + eventos do Socket.IO (presença, chat, reações, tokens de mídia)
  livekit.js            # tokens JWT do LiveKit (HS256, sem dependências) + RoomService (remover participante)
  session-store.js      # store de sessões em memória com limpeza automática
  util.js               # validações e utilitários compartilhados
scripts/
  hash-password.js      # gera hash scrypt para usar no AUTH_USERS
public/
  index.html            # painel do transmissor (criar/listar transmissões)
  login.html            # login
  host.html             # estúdio do transmissor
  view.html             # player do espectador (também servido em /w/<usuario>)
  404.html
  css/style.css
  js/common.js, login.js, dashboard.js, host.js, view.js
  vendor/livekit-client.umd.js   # cliente do LiveKit (versionado no repositório)
Dockerfile              # imagem da aplicação (usuário sem root + healthcheck)
docker-compose.yml      # app + LiveKit (SFU) + Caddy (reverse proxy/HTTPS)
Caddyfile               # configuração do Caddy
.env.example            # modelo de configuração comentado
```

## 🔐 Contas de acesso

Somente quem transmite precisa de conta. As contas ficam **no `.env`**, na variável `AUTH_USERS`:

```env
AUTH_USERS='fulano:Senha#1$forte,ciclano:0utra&Senha@2'
```

- Contas separadas por **vírgula**; usuário e senha separados pelo **primeiro `:`** (a senha pode ter `:`, mas não vírgula).
- Use **sempre aspas simples**: assim o Docker Compose e o dotenv leem `# $ & @ %` literalmente.
- Depois de alterar, recrie o container: `docker compose up -d`.

### Senhas com hash (opcional, recomendado)

Em vez da senha em texto puro, você pode guardar um hash **scrypt**:

```bash
# com Node instalado
npm run hash-password
# sem Node instalado (funciona mesmo sem o app rodando)
docker run --rm -it -v "$PWD":/app -w /app node:22-alpine node scripts/hash-password.js
# ou dentro do container, desde que ele já esteja na versão nova
# (depois de `docker compose up -d --build`)
docker exec -it doomtransmit-app node scripts/hash-password.js
```

O comando pergunta a senha (sem mostrar na tela) e imprime algo como `scrypt$AbC...$XyZ...`. Cole no lugar da senha:

```env
AUTH_USERS='fulano:scrypt$AbC...$XyZ...,ciclano:0utra&Senha@2'
```

Contas com e sem hash podem ser misturadas. O formato antigo de usuário único (`AUTH_USER` + `AUTH_PASSWORD`) ainda é aceito. O arquivo `users.json` **não é mais usado** (pode ser apagado depois de confirmar que o login funciona com o `.env`).

> 🔒 O `.env` guarda todas as senhas e o `SESSION_SECRET`. Restrinja a leitura ao dono do arquivo (ou ao grupo de quem faz deploy): `chmod 600 .env` (ou `chmod 640 .env`). O Docker Compose lê o `env_file` com o usuário que roda o comando, então isso não atrapalha o deploy.

## 🚀 Rodando localmente

Requer [Node.js](https://nodejs.org/) 20+.

```bash
npm install
cp .env.example .env   # ajuste AUTH_USERS e SESSION_SECRET
npm start
```

Acesse `http://localhost:3000`. Em desenvolvimento (`NODE_ENV` diferente de `production`) o cookie de sessão funciona sem HTTPS. WebRTC funciona em `localhost`, mas em outra rede o navegador exige uma origem segura (por isso o deploy usa Caddy com HTTPS).

Para o vídeo funcionar localmente é preciso um LiveKit rodando, por exemplo `docker run --rm -p 7880:7880 -p 7881:7881 -p 7882:7882/udp livekit/livekit-server:v1.9.11 --dev --bind 0.0.0.0` (chave `devkey`, segredo `secret`), com `LIVEKIT_API_KEY=devkey`, `LIVEKIT_API_SECRET=secret`, `LIVEKIT_URL=ws://localhost:7880` e `LIVEKIT_INTERNAL_URL=http://localhost:7880` no `.env`. (No modo `--dev` o segredo é curto; não use isso em produção.)

> Para **transmitir** é preciso um navegador de computador (Chrome, Edge ou Firefox). Para **assistir**, qualquer navegador moderno, inclusive no celular.

## 🐳 Deploy com Docker

Pré-requisitos no servidor:

- **Domínio próprio** apontando para o IP do servidor (registro DNS tipo A) — necessário para o Caddy emitir certificado HTTPS válido via Let's Encrypt.
- **Docker** e **Docker Compose**.
- Portas liberadas no firewall do servidor **e** no painel do provedor (security group / firewall da VPS):

  | Porta        | Uso                                                        |
  | ------------ | ---------------------------------------------------------- |
  | `80/tcp`     | HTTP (redireciona para HTTPS, emissão do certificado)      |
  | `443/tcp`    | HTTPS: site, Socket.IO e sinalização do LiveKit (`/rtc`)   |
  | `7881/tcp`   | LiveKit ICE/TCP (mídia quando a rede bloqueia UDP)         |
  | `7882/udp`   | LiveKit ICE/UDP (toda a mídia em uma porta só)             |
  | `3478/udp`   | LiveKit TURN/UDP embutido (redes com NAT restritivo)       |
  | `30000-30009/udp` | Portas de relay do TURN (uma por cliente usando TURN) |

  Exemplo com `ufw`: `sudo ufw allow 7881/tcp && sudo ufw allow 7882/udp && sudo ufw allow 3478/udp && sudo ufw allow 30000:30009/udp`.
  A porta `7880` (API/sinalização do LiveKit) **não** é publicada: o Caddy encaminha só `/rtc` para ela; a API Twirp (`/twirp`) fica acessível apenas ao app, pela rede interna do Docker.

1. Copie `.env.example` para `.env` e preencha (o arquivo de exemplo explica cada variável):

   ```bash
   cp .env.example .env
   nano .env
   ```

   ```env
   DOMAIN=seu-dominio-aqui.com
   EMAIL=seu-email@exemplo.com
   SESSION_SECRET=troque-por-uma-string-aleatoria-longa   # openssl rand -hex 32
   AUTH_USERS='usuario1:senha1,usuario2:senha2'
   # LiveKit: gere com `docker run --rm livekit/livekit-server:v1.9.11 generate-keys`
   LIVEKIT_API_KEY=APIxxxxxxxx
   LIVEKIT_API_SECRET=segredo-com-pelo-menos-32-caracteres
   LIVEKIT_NODE_IP=203.0.113.10   # IPv4 público do servidor (curl -4 https://ifconfig.me)
   ```

2. Suba os containers:

   ```bash
   docker compose up -d --build
   ```

O app fica disponível em `https://SEU_DOMINIO`. O Caddy cuida do certificado TLS, comprime as respostas (zstd/gzip) e faz proxy reverso: `/rtc` e `/rtc/*` vão para o LiveKit (`livekit:7880`), o resto para o container Node na porta `3000`. O Caddy só sobe depois que o app responde ao healthcheck (`GET /healthz`).

### LiveKit (servidor de mídia)

O serviço `livekit` do `docker-compose.yml` (container `doomtransmit-livekit`) é configurado pela variável `LIVEKIT_CONFIG` (YAML montado pelo Compose a partir do `.env`) e pelas chaves em `LIVEKIT_KEYS` (`"<LIVEKIT_API_KEY>: <LIVEKIT_API_SECRET>"`):

```yaml
port: 7880                 # sinalização/API, só na rede interna (Caddy -> /rtc; app -> /twirp)
rtc:
  tcp_port: 7881           # ICE/TCP (publicada)
  udp_port: 7882           # ICE/UDP, uma porta só para toda a mídia (publicada)
  use_external_ip: false
  node_ip: ${LIVEKIT_NODE_IP}   # IPv4 público anunciado aos navegadores
turn:
  enabled: true
  domain: ${DOMAIN}
  udp_port: 3478           # TURN/UDP (publicada); sem TURN/TLS, o 443 é do Caddy
  tls_port: 0
  relay_range_start: 30000 # portas de relay do TURN (publicadas, só IPv4): até 10 clientes via TURN
  relay_range_end: 30009
room:
  empty_timeout: 300
  departure_timeout: 20
logging:
  level: info
```

Para conferir as portas que o LiveKit vai usar: `docker run --rm -e LIVEKIT_CONFIG="$(...)" livekit/livekit-server:v1.9.11 ports`. Logs: `docker logs -f doomtransmit-livekit`.

**Cliente no navegador**: `public/vendor/livekit-client.umd.js` é o build UMD minificado do pacote npm **`livekit-client@2.26.2`** (global `LivekitClient`), versionado no repositório para respeitar a CSP (`script-src 'self'`, sem CDN). Ele **não** está no `package.json`. Para atualizar:

```bash
docker run --rm -v "$PWD/public/vendor":/out -w /tmp node:22-alpine sh -c \
  'npm pack livekit-client@2 && tar xzf livekit-client-*.tgz && cp package/dist/livekit-client.umd.js /out/'
```

(depois ajuste a versão citada aqui e no comentário do topo do arquivo).

O `.env` é entregue ao app via `env_file` — ele **não** é copiado para a imagem (veja `.dockerignore`).

### Variáveis de ambiente

| Variável               | Padrão                 | Descrição                                                                                                       |
| ---------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------- |
| `DOMAIN`               | —                      | Domínio público usado pelo Caddy para emitir o certificado HTTPS.                                               |
| `EMAIL`                | —                      | E-mail para registro no Let's Encrypt.                                                                          |
| `SESSION_SECRET`       | aleatório (com aviso)  | String aleatória para assinar o cookie de sessão (`openssl rand -hex 32`). Sem ela, as sessões caem a cada reinício. |
| `AUTH_USERS`           | —                      | Contas no formato `'usuario:senha,usuario2:senha2'` (senha pode ser `scrypt$...`).                              |
| `PORT`                 | `3000`                 | Porta interna do servidor Node (fixada em `3000` no `docker-compose.yml`).                                      |
| `NODE_ENV`             | `development`          | `production` no `docker-compose.yml`.                                                                           |
| `COOKIE_SECURE`        | `auto`                 | `auto` (= `true` em produção), `true` ou `false`. Use `false` só se acessar por HTTP puro.                      |
| `TRUST_PROXY`          | `1`                    | Quantos proxies confiar para obter o IP real (usado no limite de login). Evite `true`.                          |
| `LIVEKIT_API_KEY`      | —                      | Chave da API do LiveKit (usada pelo LiveKit e pelo app para assinar os tokens).                                 |
| `LIVEKIT_API_SECRET`   | —                      | Segredo da API do LiveKit (mínimo 32 caracteres; só letras e números).                                          |
| `LIVEKIT_NODE_IP`      | —                      | IPv4 público do servidor, anunciado aos navegadores para a mídia (UDP 7882 / TCP 7881).                         |
| `LIVEKIT_URL`          | mesma origem           | URL `wss://` do LiveKit para os navegadores. Vazio = `wss://DOMAIN` (Caddy encaminha `/rtc`).                   |
| `LIVEKIT_INTERNAL_URL` | `http://livekit:7880`  | URL interna do LiveKit usada pelo app (RoomService). Já definida no `docker-compose.yml`.                       |
| `HOST_GRACE_SECONDS`   | `30`                   | Quanto tempo a sala espera o transmissor voltar após cair/recarregar.                                           |
| `MAX_VIEWERS_PER_ROOM` | `50`                   | Espectadores por transmissão.                                                                                   |

### Quando alguém não consegue assistir

O LiveKit tenta, nesta ordem: UDP `7882` direto, TURN/UDP `3478` e TCP `7881`. Se alguém fica em "Conectando ao vídeo…":

- confira se as portas `7881/tcp`, `7882/udp`, `3478/udp` e `30000-30009/udp` estão abertas **também no painel do provedor**;
- confira se `LIVEKIT_NODE_IP` é o IPv4 público atual do servidor;
- veja `docker logs doomtransmit-livekit` (erros de ICE/TURN aparecem lá).

Redes que só liberam a porta 443 (algumas corporativas) precisariam de TURN/TLS na 443, que exige um IP/domínio separado do Caddy; não está configurado por padrão.

### Endpoints úteis

- `GET /healthz` — status do app (`{ ok, uptime, rooms, live }`), usado pelo healthcheck do Docker.
- `GET /api/config` — lista de reações permitidas.

## 🔧 Adaptando para outro ambiente

Alguns ajustes comuns caso o cenário de deploy seja diferente do padrão (domínio público + portas 80/443 livres):

- **Portas 80/443 já ocupadas** (ex.: outro reverse proxy na máquina): troque em `docker-compose.yml`, no serviço `caddy`, o mapeamento de portas, por exemplo `"8082:80"` e `"8444:443"`. O outro proxy precisa encaminhar também `/rtc` (WebSocket) para o Caddy ou direto para o LiveKit.
- **Sem domínio público / acesso só por IP**: use `DOMAIN=localhost` no `.env` — o Caddy emite um certificado interno autoassinado. O `Caddyfile` já traz `default_sni {$DOMAIN}` no bloco global (alguns clientes não enviam SNI ao acessar direto por IP, e sem essa diretiva o handshake TLS falha com `internal error`); inclua também o IP do servidor junto do domínio no bloco de site: `{$DOMAIN}, 192.168.0.100 { ... }`.
- **Acesso por HTTP puro, sem HTTPS** (ex.: rede local sem Caddy): defina `COOKIE_SECURE=false`, senão o navegador descarta o cookie de sessão e o login não "pega". Lembre que, fora de `localhost`, os navegadores só permitem capturar a tela em origens HTTPS.
- **Integração com Cloudflare Tunnel**: conecte o serviço `app` a uma rede Docker externa onde o `cloudflared` também esteja, para o túnel alcançar o app diretamente (sem passar pelo Caddy):

  ```yaml
  services:
    app:
      networks:
        - default
        - tunnel

  networks:
    tunnel:
      external: true
  ```

  Atenção: o túnel só leva HTTP/WebSocket. A mídia do LiveKit (UDP `7882`, TCP `7881`, TURN `3478` + relay `30000-30009`) continua indo direto ao IP do servidor, então essas portas precisam estar abertas e `LIVEKIT_NODE_IP` deve ser o IP público. Se o site ficar só no túnel, publique também `/rtc` no túnel (para `doomtransmit-livekit:7880`) ou defina `LIVEKIT_URL` apontando para um endereço que chegue ao LiveKit.

  A rede `tunnel` precisa existir antes (normalmente já é criada pelo próprio `cloudflared`); se não existir, crie com `docker network create tunnel`. Depois, configure o public hostname no painel Cloudflare Zero Trust apontando para `http://doomtransmit-app:3000`. Nesse cenário o app recebe o tráfego do `cloudflared`, que já envia `X-Forwarded-For`/`X-Forwarded-Proto`, então o `TRUST_PROXY=1` padrão continua correto.
