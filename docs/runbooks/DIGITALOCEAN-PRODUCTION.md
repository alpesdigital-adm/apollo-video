# Produção do Apollo Video na DigitalOcean (dedicada sob demanda)

Decisão do dono (24/12/2026): produção = **dedicada sob demanda**, domínio **https://apollo.alpesd.com.br**. Uma máquina dedicada (`g5-4vcpu-16gb-80gb`, 4 vCPU dedicadas) nasce de um snapshot só quando for usada e é destruída depois. O que precisa sobreviver fica em recursos persistentes: um **Volume** (Postgres, MinIO, dumps, estado do Caddy) e um **Reserved IP**. A DigitalOcean (DO) é o único provedor; a VPS da Hostinger não é usada (AGENTS.md).

## Comandos

```bash
# a partir da raiz do repositório (Git Bash no Windows)
scripts/ops/digitalocean-prod/subir      [--sha <sha7+>] [--snapshot <id>] [--keep-on-failure]
scripts/ops/digitalocean-prod/desligar   [--no-preflight]
node scripts/ops/digitalocean-prod/snapshot.mjs [--sha <sha|branch>]   # gera a imagem de uma versão (build fora da produção)
node scripts/ops/digitalocean-prod/infra.mjs   [resources|secrets|dns|all]   # uma vez: Volume, Reserved IP, firewall, segredos, DNS
```

| Comando | O que faz |
| --- | --- |
| `snapshot.mjs` | Droplet de build descartável (Ubuntu 24.04): checkout de **um** SHA, `npm ci`, Remotion, `npm run build`, venv/modelos do oráculo de pixel, units systemd. Varre credenciais, desliga, tira o snapshot `apollo-prod-YYYYMMDD-<sha7>` e destrói o droplet de build (404 confirmado). |
| `subir` | Preflight, droplet do snapshot com o Volume anexado na criação, Reserved IP atribuído, scripts versionados + segredos (SSH stdin → tmpfs `/run/apollo`), monta o Volume, Postgres, MinIO, `prisma migrate deploy`, bootstrap idempotente, web + 7 workers (um por vez), Caddy (TLS), smoke (certificado, `/v1/health`, login e sessão), janela final de 60 s. |
| `desligar` | Preflight de 60 s, para os workers (um por vez) e o web, `pg_dump -Fc` para o Volume com verificação, rotação (3 dumps mais recentes), para Postgres/MinIO, desmonta, desanexa o Volume, libera o Reserved IP, destrói o droplet (404 confirmado) e confere que Volume e IP ficaram livres e intactos. |

Regras que ambos seguem (AGENTS.md): um dono e uma operação remota mutável por vez (trava `apollo-prod-owner.lock` em `C:/Users/leand/Documents/Apollo/prod-do/`); preflight de 60 s, monitor a cada 10 s e postflight de 60 s; qualquer métrica ausente é violação; nunca `dropdb`/`DROP DATABASE`; build, `npm ci`, testes e FFmpeg/Remotion de desenvolvimento **não** rodam na produção (o snapshot é o artefato de release).

Limites do monitor (qualquer um interrompe o `subir` e dispara o desligamento gracioso): CPU ≥ 70 % em uma amostra ou ≥ 50 % por 30 s; load1/vCPU ≥ 0,75; steal ≥ 10 %; memória disponível < 2 GiB; OOM recente; conexões Postgres > 50 % de `max_connections` (200); `/v1/health` ≠ 200 ou > 2 s.

## Recursos persistentes (criados em 25/12/2026)

| Recurso | Valor |
| --- | --- |
| Região | `ric1` (Richmond) |
| Volume | `apollo-prod-data`, 100 GB, ext4, id `3f8259b4-009a-11f2-81e6-3a99da28f7f2`; monta em `/mnt/apollo-prod-data` |
| Reserved IP | `201.79.65.73` |
| DNS | `apollo.alpesd.com.br` A → `201.79.65.73`, **DNS only** (sem proxy), TTL 120, registro Cloudflare `94ac081cc4387d1a679f66c8ea6dbffb` (antes apontava para o IP da Hostinger `187.77.245.144`) |
| Firewall | `apollo-prod-fw` (tag `apollo-prod`): 22 só do IP de quem opera (`/32`, atualizado a cada execução), 80 e 443 abertos |
| Segredos da aplicação | Brain memória #4856 (kind fact; tags apollo-video, credentials, producao). Login do dono: usuário `owner`, senha na mesma memória (`UI_LOGIN_PASSWORD`) |
| IDs e config | `scripts/ops/digitalocean-prod/prod.config.json` (sem segredo) |

**Por que DNS only (sem proxy da Cloudflare):** o plano Free limita o corpo de uma requisição a 100 MB e o master do Apollo tem 145 MB ou mais; o upload assinado passaria a falhar. Além disso o Caddy precisa responder direto ao desafio HTTP-01 da Let's Encrypt. O TLS termina no Caddy, com certificado real (Let's Encrypt) guardado no Volume (`/mnt/apollo-prod-data/caddy`), então não há nova emissão a cada subida.

## Onde ficam os dados

No Volume `/mnt/apollo-prod-data`: `postgres/` (PGDATA em `pgdata/`), `minio/` (bucket versionado `apollo-video`), `artifacts/`, `render-outputs/`, `caddy/`, `state/` e **`dumps/`**.

Dumps: `dumps/apollo_v2-<UTC AAAAMMDDTHHMMSSZ>.dump` (formato custom, `-Z 6`) + `.sha256`. Cada dump só é aceito depois de: tamanho > 1 KiB, `pg_restore --list` legível e número de tabelas `public` igual ao do banco vivo. O `desligar` mantém os **3 mais recentes** e remove apenas arquivos com esse padrão de nome além do terceiro (a única exclusão que o fluxo faz; nada mais é apagado).

Restaurar um dump em Postgres novo: `pg_restore --no-owner -d apollo_v2 apollo_v2-<ts>.dump` (num banco vazio criado do zero; nunca derrubar o banco existente).

## Versões e rollback

- Cada versão é um snapshot `apollo-prod-YYYYMMDD-<sha7>`. `subir` usa o mais recente; `--sha <sha7>` escolhe pela versão; `--snapshot <id>` pelo id.
- **Rollback de aplicação:** `desligar`; `subir --sha <sha7 anterior>`. Mantenha o snapshot da versão em uso e UM anterior (limpeza obrigatória).
- **Migrations não voltam sozinhas.** Antes de subir uma versão com migration nova, confira que o dump mais recente existe (o `desligar` anterior o gerou). Para voltar a um schema antigo, restaure o dump anterior ao deploy num banco novo.
- O rollback do Postgres é sempre por dump; o Volume nunca é recriado.

## Custo

Preços da API da DO em 25/12/2026 (a conferir na fatura; só o droplet foi medido):

| Item | Valor | Observação |
| --- | --- | --- |
| Droplet `g5-4vcpu-16gb-80gb` | US$ 0,18762/h | cobrado da criação à destruição, mesmo desligado |
| Volume 100 GB | ≈ US$ 10/mês (US$ 0,10/GB) | estimativa pela tabela pública |
| Snapshot | ≈ US$ 0,06/GB/mês | 1 snapshot de produção + 1 anterior |
| Reserved IP | grátis atribuído; ≈ US$ 5/mês sem atribuição | estimativa; fica sem atribuição entre sessões |

Medido (N = 2 ciclos `--infra-only`, cada um com o droplet vivo ≈ 6 min): US$ 0,0189 e US$ 0,0187; `subir` até "UP" 4,1 e 3,6 min (inclui 2 janelas de 60 s); `desligar` ≈ 2 min com preflight de 60 s. Snapshot: 8,7 min de build, ≈ US$ 0,04 (droplet de build, 12,3 min). CI completa na DO: 87 min, US$ 0,273. Os valores de Volume, snapshot e Reserved IP **não foram medidos**: o `month_to_date_usage` da API (US$ 6,78) foi gerado às 07:00 UTC de 25/12, antes de qualquer recurso desta tarefa; conferir na fatura depois do primeiro dia cheio.

Custo fixo mensal estimado (sem droplet): Volume ≈ 10 + 2 snapshots ≈ 2 × 25 GB × 0,06 ≈ 3 + Reserved IP ≈ 5 → **≈ US$ 18/mês**. Cada hora ligada soma US$ 0,19. Uma sessão de 4 h custa ≈ US$ 0,75 + o fixo proporcional.

## Procedimento de uso

1. `subir`. Espere a linha `UP in N min`. Abra https://apollo.alpesd.com.br e entre com `owner` + a senha da memória #4856.
2. Trabalhe. Se precisar de diagnóstico: `ssh -i ~/.ssh/apollo-do-test-env root@201.79.65.73` (somente a partir do IP que rodou o `subir`; a firewall libera 22 só para ele).
3. `desligar`. Só encerre depois de ver `destroyed (404 true)` e o dump verificado. Se falhar, o droplet **não** é destruído; corrija e rode de novo.
4. Evidência de cada execução fica em `C:/Users/leand/Documents/Apollo/prod-do/<AAAAMMDD>/` (`*-events.jsonl`, `samples-*.jsonl`, `*-summary.json`).

Se o `subir` falhar no meio, ele faz o desligamento gracioso (com dump se o Volume já estava montado) e destrói o droplet, a menos que use `--keep-on-failure`. Nada fica ligado à toa.

## Estado da validação (25/12/2026) e o que ainda falta

Provado em droplets reais (evidência em `C:/Users/leand/Documents/Apollo/prod-do/20261225/`):

- **Snapshot** `apollo-prod-20261225-b0b79de` (id 261379446, 21,1 GB, `ric1`, commit `b0b79de0`): build em 8,7 min num droplet de build, varredura de credenciais com 0 arquivos, droplet de build destruído (404).
- **Dois ciclos `subir --infra-only` → `desligar`** (droplet do snapshot, Volume anexado na criação, Reserved IP atribuído, Volume montado, Postgres 16 + MinIO saudáveis, `prisma migrate deploy` num banco vazio criando 325 tabelas `public`, Caddy com certificado Let's Encrypt válido para `apollo.alpesd.com.br` e `502` sem aplicação, dump verificado, desmonta, desanexa, libera o IP, destrói com 404). No 2º ciclo: `No pending migrations` (o banco persistiu), mesmo certificado (reaproveitado do Volume) e o dump anterior continuou no Volume.
- Janelas de 60 s (7 amostras a cada 10 s) antes e depois sem violação: CPU máx. 25,1 % (preflight, logo após o boot), steal 0 %, memória disponível mín. ≈ 15 GB.
- As 7 variáveis `APOLLO_V2_PIXEL_ORACLE_*` conferem na imagem: caminhos existem, SHA-256 do Python e da ponte batem, `import openvino, cv2, numpy` funciona com o `_MODULES` (openvino 2026.4.0, cv2 4.13.0, numpy 2.5.1).

**Não executado (de propósito):** `subir` sem `--infra-only`, isto é, subir o web e os 7 workers, o bootstrap do workspace, o login e um job. Os gates do AGENTS.md para deploy do produto **não passaram**: o gate 6 (CI completa na DO no commit `3f49c6e5`) falhou em 1 teste (`real processes: the reclaim mutex lets exactly one of two simultaneous reclaimers remove the lock`, em outras 5 execuções do mesmo teste ele passou, então parece corrida intermitente, mas não foi reexecutado), e os gates 4, 7 e 9 não têm prova nova (revisão visual do MP4 e rastreabilidade precisam do dono; `docs/PROJECT-STATUS.md` mostra 0 itens "implantado e aceito"). `--infra-only` prova os gates 2 e 8 (persistência, migrations do zero, backup/restore, TLS) sem subir o produto nem criar dados de negócio.

Quando os gates passarem: `subir` (sem flag), conferir o smoke (`/v1/health` 200, login 200, `GET /v1/session` 200), rodar um job curto pela UI e `desligar`. O `app` espera cada worker acalmar a CPU (< 35 %) antes de iniciar o próximo; se o monitor acusar violação, o `subir` desliga sozinho e a causa fica em `subir-events.jsonl`.

**Capacidade:** a criação do droplet pode falhar com `422 Size is not available in this region` (aconteceu uma vez em `ric1` às 20:08 UTC, e funcionou 1 minuto depois). Tente de novo em alguns minutos; o `subir` não deixa nada para trás nesse caso (nenhum recurso foi criado). Mudar de região exige novo Volume, Reserved IP e snapshot na região nova.

## Limites e proibições

- Nunca tocar nos snapshots 196315426, 240076873, 251294397, 261246404 (Apollo/CI), 261356030 (Guilda) nem na chave SSH 58272886.
- Segredos só pelo Brain, por variável de ambiente do processo ou stdin. O snapshot é varrido por formato de credencial (DO, Cloudflare, GitHub, Groq, OpenAI, Brain) e o build falha se achar qualquer arquivo.
- O token temporário da Cloudflare (DNS Write + Zone Read, 2 h) é emitido a partir da credencial criadora do Brain #465 e **revogado** no fim de cada execução do `infra.mjs dns`.

## Variáveis `APOLLO_V2_PIXEL_ORACLE_*` (gate de exportação W67)

As sete são **caminhos e SHA-256 de arquivos da própria imagem**, não segredos (`docs/quality/w67-final-pixel-oracle-v1.md`). `provision-prod.sh` (fase `runtime`) as calcula no droplet de build e grava em `/opt/apollo/prod/oracle.env`:

| Variável | Origem |
| --- | --- |
| `_PYTHON`, `_PYTHON_SHA256` | `/opt/apollo/venv-oracle/bin/python` e o SHA-256 do binário resolvido |
| `_MODULES` | `/opt/apollo/oracle-pydeps` (openvino 2026.4.0, opencv-python-headless 4.13.0, numpy 2.5.1, `pip --target`) |
| `_V9_MODEL_DIR`, `_RETAIL_MODEL_DIR` | `/opt/apollo/models` (face-detection-0204 e face-detection-retail-0004, baixados do Open Model Zoo 2023.0 e conferidos por SHA-256 fixado; LICENSE do commit fixado) |
| `_BRIDGE`, `_BRIDGE_SHA256` | `src/v2/infrastructure/perception/openvino_pixel_oracle_bridge.py` do checkout e seu SHA-256 |

## Fora de escopo desta etapa

Não sobem: produtores de percepção/temporais, worker de face no Linux (recusado pelo registro), worker de provedores e de tradução de localização (precisam de chaves de provedor). `GROQ_API_KEY` entra no arquivo de segredos só se existir na memória #4856. `APOLLO_RENDERER_DIGEST` e `APOLLO_OPS_STATE_DIR` ficam sem valor (renderer editorial FFmpeg; o monitor do host é o do `subir`/`desligar`).
