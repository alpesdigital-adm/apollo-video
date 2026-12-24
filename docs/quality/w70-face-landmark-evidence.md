# W70 — evidência de landmarks faciais (olhos, nariz, boca) para a legenda dentro da caixa do rosto

Ramo `claude/w70-face-landmarks`, a partir de `codex/w70-native-caption-placement` (PR #108). Escrito **antes** do código; o pré-registro
dos critérios de aceite está em `w70-face-landmark-preregistration-v1.md` (commit separado, anterior a qualquer medição).

## 1. Problema

O aceite editorial do W70 deixou uma pendência: "sobreposição inevitável em rosto grande ainda precisa de evidência própria da posição de
olhos e boca". Hoje a margem facial usa a **caixa** do rosto: a banda de legenda só é certificada se não encostar na caixa dilatada
(`face-clearance`) ou, como recurso, na caixa observada (`observed-face-clearance`). Quando o rosto ocupa quase todo o quadro não existe
banda fora da caixa, e a legenda é omitida e listada. A regra de produto (AGENTS.md: "nunca cobrir rosto ou olhos com legenda") não proíbe
legenda sobre o queixo ou o peito, que ficam dentro da caixa; falta a evidência de onde estão olhos e boca para provar isso.

## 2. Como a evidência facial chega hoje (mapa)

1. **Produtor** — `openvino_face0204_bridge.py` + `OpenvinoFace0204Detector` (V9, OMZ `face-detection-0204` FP32) rodam por janela de quadros
   da FONTE; `ffmpeg-openvino-face-video-analyzer.ts` extrai os quadros e monta amostras (6 Hz, 60 amostras/janela).
2. **Selo** — `createFaceProducerEnvelopeV3` (`face-producer-envelope/v3`): fonte (id + SHA-256), relógio, janela em quadros da fonte, política
   `w62-v9-foreground-evidence/v1`, amostras com `boxes[]` (caixa XYXY normalizada, score ≥ 0,20, `clipped`), saída bruta de 5600 bytes por
   amostra, `imageSha256` do quadro. `faceSafety` é sempre `unknown`.
3. **Fluxo** — `collectFaceSourceEvidenceStream` junta os envelopes confiáveis (selo íntegro, produtor autenticado, fonte e relógio
   esperados, sem contradição) e lista os não confiáveis como `untrusted` com motivo. `sourceStreamForClearance` renomeia os campos.
4. **Banda** — `evaluateBandFaceClearance` (`caption-face-clearance.ts`) projeta a banda do canvas de volta ao quadro da fonte, clipe a clipe
   (`canvasBandSourceAreas`), e chama `evaluateFaceCaptionClearance` (três estados, retângulos fechados, lacuna máxima 0,5 s). Geometrias:
   caixa dilatada (padrão) e caixa observada (`policy.faceMarginFallback = 'observed-box'`).
5. **Plano** — `createSubtitleAnchorPlanV3` guarda a avaliação das cinco bandas por cue; `deriveCueDecisionV3` só coloca a cue em banda
   `free-certified` (estrita, relaxada, ou "observada" com aviso `SUBTITLE_ANCHOR_FALLBACK`). `validateSubtitleAnchorPlanV3` re-deriva tudo.
6. **Final** — `certifyFinalCaptions` relê as avaliações de cada cue queimada e exige o crítico de pixels.
7. **Crítico** — `FfmpegCaptionPixelCritic` mede a tinta (MP4 entregue × mesmo render sem legenda) e `evaluateCaptionPixels` compara com o plano.
   Um `PixelFaceVetoDetector` opcional olha o quadro sem legenda; **a composição de produção não liga nenhum** (`repository-factory.ts` constrói o
   crítico sem `faceVeto`), então hoje só sai `FACE_PIXEL_CHECK_UNAVAILABLE` (aviso). O crítico W67 do MP4 (`ffmpeg-mp4-pixel-critic.ts`,
   `mp4-pixel-geometry.ts`) usa o oráculo V9 ∪ retail-0004 e proteção pela caixa inteira; não foi alterado nesta fatia.

## 3. Modelo de landmarks

OMZ `landmarks-regression-retail-0009`, FP32, OpenVINO (já é o runtime do detector). Verificado em 24/12/2026 contra o commit OMZ
`eda1863a6d60b09551df9d039cff2377d6ddd4d6` (o mesmo do pin W67):

| item | valor |
| --- | --- |
| origem | `https://storage.openvinotoolkit.org/repositories/open_model_zoo/2023.0/models_bin/1/landmarks-regression-retail-0009/FP32/` |
| `.xml` | 43 654 bytes, SHA-256 `636c547fd4d784d81be1be7bafc6376396aae60fa8e91664566ddc562f993f2c`; o SHA-384 coincide com o `checksum` do `model.yml` |
| `.bin` | 762 464 bytes, SHA-256 `0700711ab6d1a738cc16fafda2b040de8e9e0cc8b13430ee3ddd6abbe8c81969`; o SHA-384 coincide com o `checksum` do `model.yml` |
| licença | Apache-2.0 (`model.yml: license` aponta para o `LICENSE` do OMZ; SHA-256 do texto `c71d239d…0ab4`, idêntico ao pin do W67 para o retail-0004) |
| entrada | `0`, `1×3×48×48`, BGR, float32, sem normalização; "Face location requirements: Tight crop" |
| saída | `1×10×1×1`: (x0,y0,…,x4,y4) em [0,1] relativos ao recorte: dois olhos, nariz, dois cantos da boca (nesta ordem; olhos e cantos em ordem crescente de x na imagem, verificado como invariante e não suposto) |
| erro publicado | "Mean Normed Error 0,0705 (VGGFace2)", distância interocular como unidade; é média, não cauda |

Ressalvas de licença: a licença é a do repositório OMZ; o README do modelo não declara a procedência dos dados de treino (cita VGGFace2 só como
conjunto de avaliação). É a mesma postura dos modelos já aceitos (V9, retail-0004). Não há obstáculo de licença para o uso; a procedência dos dados de
treino fica como risco declarado (§9).

Operação (não ajustada): recorte = a caixa V9 observada (score ≥ 0,20 da coleta, sem expansão), redimensionado direto 48×48 `INTER_LINEAR`. Caixa
`clipped` (tocando a borda do quadro) **não** recebe landmarks: o recorte tight deixaria de ser tight e o ponto sairia errado sem aviso.

## 4. Onde a evidência entra (decisão de arquitetura)

Os landmarks **não** alteram o `face-producer-envelope/v3` (selado, persistido em Prisma, com contrato público e política hasheada). Entram como
evidência **irmã**, ligada ao quadro e à caixa que a originaram:

- **Port** `FaceLandmarkRegressor` (`application/ports/face-landmark-regressor.ts`): recebe quadros PNG da fonte e as caixas V9 de cada um, devolve
  o tensor bruto de 40 bytes por caixa.
- **Adapter** `OpenvinoLandmarks0009Regressor` + `openvino_landmarks0009_bridge.py`: um processo filho limitado, sem shell e sem rede; modelo, ponte
  e interpretador conferidos por hash antes de rodar; a ponte devolve **só o tensor bruto** (base64); quem decodifica e valida é o TypeScript.
- **Domínio** `face-landmarks.ts`: política `w70-face-landmark-zones/v1` (hasheada, com `parameterBasis` por número), decodificador do tensor,
  plausibilidade e a **zona protegida**. `face-landmark-evidence.ts`: envelope `face-landmark-envelope/v1` (selo, recomputa os pontos a partir do
  tensor guardado) e o fluxo `FaceLandmarkSourceStream`, que só aceita landmark cujo quadro (`imageSha256`) e cuja caixa batem **exatamente**
  com uma amostra confiável do fluxo de caixas; o que não bate fica listado como `untrusted`, nunca é usado.
- **Planejador**: `FaceEvidenceForSource` ganha `landmarks?: FaceLandmarkSourceStream`. `evaluateBandFaceClearance` tenta, nesta ordem: caixa
  dilatada → caixa observada (se a política deixa) → **zonas de landmarks** (se `policy.faceLandmarkClearance = 'landmark-zones'`). A avaliação
  nova tem `kind: 'landmark-face-clearance'`, o selo do `clearanceHash` cobre o hash do fluxo de landmarks, e a decisão da cue a trata como a
  "observada": só depois das bandas estritas e relaxadas, com aviso `SUBTITLE_ANCHOR_FALLBACK` que diz que os pixels ainda exigem verificação
  independente.
- **Crítico**: porta `PixelFaceLandmarkVeto` (quadro sem legenda → zonas protegidas em coordenadas do canvas). `FfmpegCaptionPixelCritic` aceita-a
  como opcional; quando devolve zonas, `evaluateCaptionPixels` emite `SUBTITLE_FACE_OVERLAP_IN_PIXELS` (hard, código já existente: a política de
  certificação não muda de hash) se a tinta medida tocar uma zona.
- **Persistência/worker/rota** do envelope de landmarks: **não implementados nesta fatia** (§8).

## 5. A regra

> Dentro da caixa de um rosto, a legenda só é certificada se, **naquele tempo amostrado**, existirem landmarks observados e válidos daquele
> rosto, e a banda **não tocar** a zona protegida (olhos, nariz e boca) mais a margem. Sem landmark — por qualquer motivo — vale o comportamento atual
> (fail-closed: a detecção ocupa a banda).

- **Zona protegida** = caixa envolvente dos 5 pontos expandida por margens proporcionais à distância interocular (IOD, em pixels do quadro): 0,5 IOD
  para os lados, 0,6 IOD acima (sobrancelhas) e 0,5 IOD abaixo (lábios). É um **superconjunto** da "faixa de olhos + faixa de boca" pedida: inclui a
  faixa vertical entre elas (o nariz), porque uma banda horizontal entre olhos e boca cobriria o rosto do mesmo jeito. Queixo e abaixo ficam livres.
- Os números 0,5/0,6/0,5 são **priors de projeto não medidos** (`parameterBasis: 'design-prior-unmeasured'`): a ordem de grandeza vem do erro médio
  publicado (0,07 IOD) mais a extensão anatômica do olho/sobrancelha e do lábio; não foram escolhidos em nenhum vídeo ou foto.
- Landmark inválido (fora de [0,1], olhos ou cantos fora de ordem, nariz fora da faixa vertical olhos–boca, IOD fora de [0,10; 0,90] da largura da
  caixa) = **sem landmark**.
- Uma amostra vale para os quadros entre suas vizinhas, como a caixa vale hoje (lacuna máxima 0,5 s). Todas as amostras que tocam a banda
  precisam de landmark; uma sem landmark ocupa a banda.
- Nada de um vídeo vira default: a política só carrega constantes de modelo e priors anatômicos genéricos; conteúdo de caso só em `tests/`.

## 6. Garantias e o que NÃO é garantido

- `faceSafety` continua `unknown`; `landmark-face-clearance` quer dizer "nenhuma zona de olhos/nariz/boca detectada toca a banda na evidência
  amostrada", não "o rosto está livre".
- A zona depende de dois modelos (V9 acha a caixa, o 0009 acha os pontos). Se o V9 falha em achar o rosto, nada muda (o mesmo furo de hoje). O
  crítico de pixels, que roda os mesmos modelos sobre o quadro sem legenda, **não** é independente deles; um crítico independente de olhos exige outro
  modelo (decisão pendente).
- Sem verdade de campo humana (olhos e boca anotados) a **exatidão** dos pontos não é medida (§7 do pré-registro). A medição desta fatia é de
  plausibilidade e de controles mecânicos.

## 7. Como se prova

Unidade: decodificador, plausibilidade, zona, selo/fluxo (cada motivo de não confiança), geometria `landmark-zones` (queixo livre, olhos e boca
ocupados, sem landmark = ocupado, caixa e landmark discordando), integração com o planejador/validador, certificação final e crítico de pixels.
Integração: ponte + OpenVINO reais sobre uma foto CC BY do corpus de calibração (se o modelo existir localmente; senão `KNOWN_UNRUN` com motivo,
como na W67): `tests/v2/face-landmarks.integration.mjs` (declarada em `KNOWN_UNRUN_SUITES`; liga por variáveis `APOLLO_W70_*`). Medição: só depois do
commit do pré-registro.

## 8. Fora do escopo desta fatia (declarado)

Persistência Prisma do envelope de landmarks, worker/rota para produzi-lo, ligação do crítico com landmarks na composição de produção, e
habilitar `faceLandmarkClearance` em `FINAL_CAPTION_ANCHOR_POLICY` (mudaria o hash da política de certificação do final, que está no id do
render: precisa de política nova e de decisão do proprietário depois da medição). Por isso **nenhum MP4 muda** com este ramo: a capacidade existe,
testada, e está desligada.
