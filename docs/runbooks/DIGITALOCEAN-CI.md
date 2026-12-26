# CI do Apollo Video na DigitalOcean

A integração contínua do GitHub está desabilitada. Este runbook roda os mesmos cinco jobs dos workflows (`.github/workflows/*.yml`) num droplet descartável da DigitalOcean (DO), criado de um snapshot pronto, e destrói o droplet ao final. É um ambiente de teste, separado de produção; nada aqui toca a Hostinger.

## Resumo

```bash
# Windows ou Linux, a partir da raiz do repositório
node scripts/ops/digitalocean-ci/ci-on-do.mjs <sha|branch>
```

- Cria o droplet `g5-4vcpu-16gb-80gb` (4 vCPU dedicadas, US$ 0,18762/h, tabela da API) em `ric1` a partir do snapshot `apollo-ci-runner-*` mais recente, com a tag `apollo-ci` e firewall `apollo-ci-fw` (SSH só do IP atual).
- Espera o SSH (cerca de 80–90 s), sobe o executor, roda `run-ci.sh <sha>` como usuário `apollo`, acompanha por consultas SSH de 30 s, baixa resumo e logs para `C:/Users/leand/Documents/Apollo/ci-do/<sha>/` e destrói o droplet (confere 404 por GET).
- Opções: `--keep` (não destrói), `--jobs quality,perception,dashboard-runtime,library,local-infrastructure`, `--fail-fast`, `--budget-min 240`, `--timeout-factor 1`, `--snapshot <id>`, `--region`, `--size`, `--no-artifacts`, `--out <dir>`, `--dry-run`, `--destroy <id>`.
- Se os logs não voltarem (download falhou 3 vezes ou sem `summary.json`), o droplet é **mantido** e o id impresso: baixe à mão e destrua com `node ci-on-do.mjs --destroy <id>`.
- Regra de operação (AGENTS.md): um droplet `apollo-ci` por vez; o script aborta se já houver outro com a tag.

Saída em `<out>/`: `summary.json`, `jobs/<job>/summary.json` (status, duração, passos, primeira falha), `jobs/<job>/steps/NNN.log`, `monitor.jsonl` (CPU/memória/disco a cada 10 s), `run-ci.log`, `ci-on-do.json` (tempos e custo).

## Prazo medido no droplet (autodestruição)

O PC suspendeu duas vezes enquanto o script esperava e o droplet ficou 8–11 h ligado. O `finally` do script não roda com o PC dormindo, então o prazo agora também vive **no droplet** (`scripts/ops/digitalocean-ci/lib/deadline-guard.mjs`):

1. **PC acordado:** `ci-on-do.mjs` e `droplet-guard.mjs keep-awake -- <comando>` seguram `SetThreadExecutionState(ES_CONTINUOUS|ES_SYSTEM_REQUIRED)` num PowerShell filho preso ao PID do script (no Linux, `systemd-inhibit`). Não vence fechar a tampa nem bateria crítica; por isso existe o item 2. Não usa `powercfg /requestsoverride` (exige administrador) e não deixa nada instalado no PC.
2. **Timer systemd no droplet** (`apollo-deadline.timer`, `OnCalendar` absoluto em UTC, `Persistent=true`, `OnBootSec=3min`): no prazo, o droplet (a) apaga a si mesmo pela API se existir um **token restrito** e (b) sempre desliga (`systemctl poweroff`). **Desligar não para a cobrança** (a DigitalOcean cobra droplet desligado até destruí-lo); só a autoexclusão ou o item 3 param o dinheiro.
3. **Etiqueta `apollo-deadline-<epoch>`** em cada droplet protegido. `ci-on-do.mjs` destrói, antes de começar, qualquer droplet com etiqueta vencida; `node ci-on-do.mjs --reap` ou `node droplet-guard.mjs reap` fazem só isso (mexem apenas em droplet que tenha essa etiqueta). Ao acordar o PC, rode `--reap` primeiro.

Prazo padrão do `ci-on-do.mjs`: `--budget-min` + 30 + 20 min (`--deadline-min N` muda). Para droplets que o script não criou (jornada W70, build de snapshot): `node scripts/ops/digitalocean-ci/droplet-guard.mjs install --droplet <id> --deadline-min <N>` logo depois do SSH subir; `extend` empurra o prazo.

**Token restrito (ação única do dono).** O token completo **nunca** vai para o droplet. A DigitalOcean só cria token no painel (a API não cria), então a autoexclusão depende do dono criar um token personalizado só com a permissão de apagar droplet e guardá-lo no Brain; aí `BRAIN_DO_REAPER_MEMORY_ID=<id>` (ou `DIGITALOCEAN_REAPER_TOKEN`) o entrega por stdin SSH à tmpfs `/run/apollo-reaper-token` (0400, some no reboot). O executor recusa um token que consiga ler `/v2/account` (escopo amplo), que seja igual ao completo ou que esteja revogado. Sem esse token o droplet só desliga e fica parado até o `--reap`.

## Token da DO

O token nunca vai para arquivo, log, commit nem droplet. `lib/do.mjs` usa `DIGITALOCEAN_TOKEN` se existir; senão lê as memórias do Brain `3800` e `3407`, nessa ordem, validando cada uma por `GET /v2/account`.

**Estado em 24/12/2026:** o token da memória #3800 está **revogado** (HTTP 401). A memória #3407 ("DigitalOcean — credencial operacional Apollo fornecida pelo owner") funciona e é a que foi usada. O dono deve atualizar ou apagar a #3800.

## O que o executor faz

`lib/run-workflow.mjs` lê os próprios YAML do SHA (então mudança de workflow entra sozinha) e executa, na ordem: `quality`, `perception`, `dashboard-runtime`, `library`, `local-infrastructure`. Cada job roda com workspace novo e estado zerado: containers, volumes e redes Docker não padrão são removidos por nome (nunca `docker prune`, nunca imagens), processos do run são encerrados pela tag `APOLLO_CI_RUN_TAG` e por grupo, e há `sync` entre jobs.

- Expressões suportadas: `github.{sha,run_id,run_attempt,workflow,ref}`, `runner.temp`, `env.X`, `if` com `always()`, `!cancelled()`, `success()`, `failure()`, `steps.<id>.conclusion|outcome`, `==`, `!=`, `&&`, `||`.
- Arquivos de comando: `$GITHUB_ENV` (inclusive heredoc), `$GITHUB_PATH`, `$GITHUB_OUTPUT`, `$GITHUB_STEP_SUMMARY`.
- Actions emuladas: `actions/checkout` (fetch raso novo do SHA, repositório público, sem credencial), `actions/setup-node` (escolhe `/opt/apollo/node/22` ou `/24`), `actions/upload-artifact` (copia para `<out>/artifacts`, que **volta por padrão**; `--no-artifacts` não baixa).
- Serviços do job (`pgvector/pgvector:0.8.5-pg16-trixie`) sobem por `docker run` em 127.0.0.1.
- Por padrão todos os passos rodam mesmo após uma falha (como o GitHub com `continue-on-error` no resumo do job); `--fail-fast` interrompe no primeiro.
- Orçamento: timeouts de cada job do workflow (quality 60 min, compose 50, demais 25) × `--timeout-factor`, e `--budget-min` para o total. Limpeza em `finally` (processos 0, containers 0, portas livres, backends Postgres 0; registrados em `summary.json`).
- Repositório privado: `run-ci.sh --git-token-stdin` lê o token por stdin, usa `GIT_CONFIG_*` só no `git fetch` e nunca o grava.

## Snapshot

Atual: **`apollo-ci-runner-20261224`, id `261246404`, 47,13 GB, região `ric1`, disco mínimo 80 GB.** Sem segredos: varredura `dop_v1_`, `gsk_`, `ghp_`, `github_pat_` e `sk-` (com âncora PCRE, ver abaixo) encontrou 0 arquivos; históricos de shell e logs zerados. Não é derivado dos snapshots 250999376 nem 251294397 (este contém tokens descartáveis).

Conteúdo: Ubuntu 24.04, usuário `apollo` com uid/gid 1001 (o uid do runner do GitHub), Docker CE 28.5.2 (compose 2.40.3, buildx 0.39.1), Postgres 16 + pgvector, MinIO, Node 22 e 24 em `/opt/apollo/node`, Google Chrome estável (159.0.8154.112 na data do snapshot), FFmpeg pinado, OpenVINO 2026.4.0 / 4.13.0 / 2.5.1 em `/opt/apollo/oracle-pydeps`, `python-is-python3`, caches npm e pip e imagens Docker dos serviços já baixadas, `yaml` em `/opt/apollo/ci-tools`. O executor e o `run-ci.sh` sobem a cada execução (não ficam no snapshot), então mudar o executor não exige snapshot novo.

### Atualizar o snapshot

```bash
# do zero (Ubuntu 24.04) ou a partir do snapshot anterior, com uma rodada de aquecimento dos caches
node scripts/ops/digitalocean-ci/ci-snapshot.mjs build --warm-sha main
node scripts/ops/digitalocean-ci/ci-snapshot.mjs build --base-snapshot 261246404 --warm-sha main   # refresh
# se o build falhar o droplet é mantido: terminar com
node scripts/ops/digitalocean-ci/ci-snapshot.mjs finalize --droplet <id> [--skip-prepare]
```

O build roda `ci-provision.sh` (fases `base node chrome dockerce docker tools openvino`), opcionalmente o CI inteiro, depois `ci-prepare-snapshot.sh` (limpeza, histórico, varredura de segredos), desliga, tira o snapshot, lista, destrói o droplet e confere 404. Refaça o snapshot quando mudar `package-lock`/imagens fixadas, o FFmpeg/OpenVINO ou o Node dos workflows. Apague o snapshot antigo só depois de validar o novo (cada GB custa US$ 0,06/mês na tabela da DO).

## Paridade com o runner do GitHub (achados ao rodar)

Itens que só apareceram executando e foram corrigidos no ambiente, não no código:

1. `python-is-python3`: `tests/ops/test_remote_guard.py` chama `python -c`; sem o pacote o passo falhava.
2. Docker CE 28.5.2 (`5:28.5.2-1~ubuntu.24.04~noble`), não o `docker.io` 29.1.3 do Ubuntu: o Docker 29 escreve `error: no such object` e `tests/v2/deploy-real-docker.e2e.mjs` espera `No such object`.
3. Usuário `apollo` com uid/gid 1001: a imagem do app tem o usuário `node` com uid 1000; com `apollo` também em 1000 o teste "monitor's uid can publish the gate and cannot touch the latch" falhava.
4. Varredura de segredos: `sk-` casava com o fim de palavras (`task-…`) em botocore, fixtures de Go e CHANGELOG do Node. A varredura usa `grep -rIlP` com `(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{32,}`.

## O que não é reproduzido

- A imagem Azure do runner do GitHub é trocada por Ubuntu 24.04 mais instalações fixadas. Versões do que o GitHub atualiza sozinho (Chrome estável) são as do dia do snapshot.
- Armazenamento de artefatos do GitHub: `upload-artifact` copia para disco local e o `ci-on-do.mjs` baixa por padrão (cerca de 5 MB só no `perception`). Sem isso, o relatório interno de um passo que falhou se perde com o droplet destruído (26/12: `perception` passo 16 saiu com código 1 e a causa não pôde ser lida).
- Grupos de concorrência e refs de merge de `pull_request` não existem; roda-se o SHA exato.
- `prisma-phase-probe.yml` (só em PR) fica fora.
- Modelos OMZ do OpenVINO ficam fora (o CI do GitHub não os usa).
- Jobs que no GitHub rodam em máquinas separadas rodam em sequência na mesma máquina, com estado zerado entre eles.
- O disco do droplet é rede (DO); passos sensíveis a latência de `fsync` podem se comportar diferente (ver falhas conhecidas).

## Falhas conhecidas

Estado em 25/12/2026: as duas execuções completas mais recentes passaram 5/5 jobs e 277/277 passos (ver tabela de resultados). A única falha ainda sem causa é a do passo 9; as demais abaixo estão resolvidas e ficam como histórico para quem ler logs antigos.

### Aberta

- **dashboard-runtime, passo 9, "Acquire official CfT 157 Linux under owned cgroup"** (`perception-consumer-cgroup.mjs acquisition`): falha **de forma intermitente** com `Registry admission deadline exhausted` (orçamento de 750 ms/3,5 s de `perception-addon-registry.mjs`) e arrasta os passos 12 e 13. **Causa não identificada.** Observado: falhou em 3 de 3 execuções completas de `b9262ed1` e na de `do-test-env` (`91679441`); passou em `main` (`4a0f01e9`, 2 de 2 completas), em `aed3ed8a` e em `52fd73f3` (1 completa cada) e em 5 de 5 execuções parciais de `b9262ed1` (dashboard sozinho 3×, perception+dashboard 2×, quality→dashboard 1×, no mesmo droplet aquecido). A hipótese de escrita atrasada de disco foi testada (`sync` entre jobs, 0,0–0,7 s) e **não** explicou; não é diferença de máquina (mesmo snapshot). **Conduta:** se o passo 9 falhar, rode o job `dashboard-runtime` de novo **uma vez** (`--jobs dashboard-runtime`) antes de tratar como regressão; só se repetir, investigue o SHA.

### Resolvidas

- **local-infrastructure, `tests/v2/synthetic-wave24-journey.e2e.mjs`** (passo 40): em `b9262ed1` falhou 3 de 3 com `project-a-final render enqueue returned 409 VERSION_CONFLICT` (202 esperado). **Causa:** o `next dev` 16.5 escrevia no `AGENTS.md` do checkout. **Correção:** `agentRules: false` e `experimental.agentUpgrade: false` em `next.config.js`. Passou 64/64 em `aed3ed8a` e em `52fd73f3`.
- **Gate `npm audit`** (quality, passos de auditoria da raiz e do Remotion): falhava em SHAs sem a correção da PR #111 (`claude/deps-audit-202612`). A PR está em `main`; o gate passa em `aed3ed8a` e `52fd73f3`.
- **`claude/do-test-env` (`91679441`)**: o lint de arquitetura (passo 19) reprovava o próprio `scripts/ops/digitalocean-test-env/validate.sh` (`operational code must reset an isolated schema, never drop a remote database`), o que derrubava T-F4.016 e T-F0-032 (passo 24) e a atestação de build. Já corrigido: o lint passa na integração (`52fd73f3`, tree `f077aae4`) e `do-test-env` está em `main` (PR #110).

## Custo

Preço da API: US$ 0,18762/h por droplet `g5-4vcpu-16gb-80gb`; cobrança por tempo de vida do droplet (do pedido à destruição). Uma execução completa leva 70–84 min de vida do droplet (cinco jobs somam 71–83 min de execução; criação até SSH ~90 s; destruição com confirmação 404 ~12 s): **US$ 0,22–0,26 por execução** (execuções sem `--keep`: US$ 0,228, 0,219, 0,262, 0,245 e 0,252; N=5, faixa 0,219–0,262). **Atenção com `--keep`:** a cobrança continua até a destruição; uma rodada com `--keep` ficou 10,9 h no ar (cerca de US$ 2,05) porque o PC que rodava o wrapper suspendeu e o droplet ficou ocioso depois de terminar. Prefira rodar sem `--keep` (e veja "Prazo medido no droplet": o droplet agora desliga sozinho no prazo, mas a cobrança só para na destruição). O snapshot custa armazenamento (47,13 GB). Construção do snapshot: 3,594 h = US$ 0,674.

## Resultados medidos (24–25/12/2026, snapshot 261246404, 1 execução por SHA salvo onde dito)

| SHA | quality | perception | dashboard-runtime | library | local-infrastructure |
|---|---|---|---|---|---|
| `b9262ed1` (PR #111, deps-audit) | 166/166 · 2066 s | 20/20 · 306 s | **12/15** (#9, #12, #13) · 175 s | 12/12 · 310 s | **63/64** (#40) · 1155 s |
| `4a0f01e9` (main) | 164/166 (#16, #17 npm audit) · 2034 s | 20/20 · 317 s | 15/15 · 302 s | 12/12 · 307 s | **64/64** · 1610 s |
| `91679441` (do-test-env) | 157/162 · 2361 s | 20/20 · 343 s | 12/15 (#9..) · 179 s | 12/12 · 291 s | 63/64 (#40) · 1682 s |
| `aed3ed8a` (deps-audit com `agentRules:false`; run 1798210575) | 166/166 · 2058 s | 20/20 · 316 s | 15/15 · 318 s | 12/12 · 302 s | 64/64 · 1522 s |
| `52fd73f3` (integração, tree `f077aae4`; run 1798221424) | 166/166 · 2075 s | 20/20 · 327 s | 15/15 · 322 s | 12/12 · 291 s | 64/64 · 1649 s |

As duas últimas linhas somam 277/277 passos em 5/5 jobs (166+20+15+12+64). Duração da execução (`runSec`): 4573 s (76 min) e 4708 s (78 min); droplet vivo 1,305 h e 1,341 h, custo US$ 0,245 e US$ 0,252. Droplet destruído com 404 confirmado e 0 droplets com a tag ao final, nas duas.

Resultados completos ficam em `C:/Users/leand/Documents/Apollo/ci-do/<sha>/summary.json`. `b9262ed1` rodou 3 vezes completas (1 em droplet de build aquecido, 2 a partir do snapshot) com a mesma falha em #9 e a mesma falha em #40 nas 3; os logs por passo da tabela são da execução a partir do snapshot de 25/12 (a execução anterior perdeu os logs por um erro de download, já corrigido: agora o droplet é mantido se os logs não voltam).
