# W70 — resultado da evidência de landmarks (v1)

Medição pré-registrada em `docs/quality/w70-face-landmark-preregistration-v1.md` (commits `a40d02d2`, adendo 1 `66bc269c`, adendo 2 `32a4f2ce`), executada
por ``tests/v2/face-landmarks.integration.mjs` com OpenVINO real. Dados brutos: `docs/quality/w70-face-landmark-measurements/run1-executor-v1.json` e
`run2-executor-v2.json`. Este documento afirma **só** o que as duas execuções mostram; N = 2 rostos, uma foto cada.

## Ambiente (recibo do produtor, igual nas duas execuções)

Windows (`win32`), Python 3.14, OpenVINO 2026.4.0-22959, **OpenCV 5.1.0** (a W67 pinou 4.13.0.92; equivalência não provada), NumPy 2.5.1. Modelo
`landmarks-regression-retail-0009` FP32, SHA-256 do `.xml` `636c547f…f993f2c` e do `.bin` `0700711a…8c81969` (conferidos antes de cada execução, A6).
SHA-256 do executável Python `46701461…a685aec`, da ponte `e5b94099…20a9e35`. Hash da política final de certificação `7963dcdc…52f09` e da política
de âncora `d52ca36f…cc504`: inalterados (a capacidade não toca em nenhuma delas).

## Execução 1 (executor v1, `3c0c84bb`)

| Critério | `1580caef8efed517` | `9295ab265fafd8e5` |
|---|---|---|
| A6 modelo | passou | passou |
| A1 validade (tensor finito, plausível) | passou | passou |
| A2 determinismo (2 execuções, 40 bytes iguais) | passou | passou |
| A3 controles geométricos (6) | passou, 6/6 aplicáveis | passou, 6/6 aplicáveis |
| A4 (i) tinta sobre os olhos → reprova | passou | passou |
| A4 (ii) tinta sobre a boca → reprova | passou | passou |
| A4 (iii) tinta abaixo da zona → aprova | **reprovou** | não aplicável (2,6% da caixa abaixo da zona) |
| A4 (iv) tinta fora da caixa → aprova | passou | passou |

A reprovação de A4-(iii) é do **estímulo** do executor: o contorno preto de 3 px da tinta sintética chegava a 1 px da zona e o crítico (corretamente) mede a
caixa de toda a tinta. Disclosure completo no adendo 2 do pré-registro. Esta execução fica publicada como o resultado do executor v1.

## Execução 2 (executor v2, `32a4f2ce`)

Só o estímulo de A4-(iii) mudou (contorno a 2 px da zona). Resultado: **A1, A2, A3, A4 e A6 passaram nas duas fotos** (A4-(iii) aplicável e aprovada em
`1580caef8efed517`, não aplicável em `9295ab265fafd8e5`). A execução 2 **não é independente** da 1 (mesmas fotos, mesmo modelo) e o estímulo foi
ajustado depois de eu ver a falha; ela prova que a falha era do estímulo, não é um segundo ensaio cego.

## Métricas sem critério (§5 do pré-registro)

| | `1580caef8efed517` | `9295ab265fafd8e5` |
|---|---|---|
| distância interocular / largura da caixa | 0,450 | 0,397 |
| distância interocular em px da foto | 50,5 | 44,0 |
| altura da zona / altura da caixa | **0,732** | **0,890** |
| fração da caixa livre abaixo da zona | 0,151 | 0,026 |
| inclinação da linha dos olhos, derivada dos próprios landmarks em px (indício, não verificada) | ≈ 6° | ≈ 27° |

## O que isto significa (e o que não)

- **Mecânica provada, nas duas fotos**: o fluxo ponte → envelope selado → fluxo → geometria `landmark-zones` → crítico de pixels funciona com o modelo
  real; é determinístico; faixa sobre olhos ou boca nunca é certificada nem passa no crítico; sem landmark continua fail-closed; evidência adulterada nunca é
  `free-certified`.
- **Exatidão dos landmarks NÃO foi medida.** Não há anotação humana de olhos e boca; N = 2. "Plausível" (A1) é uma checagem de ordem e escala, não de acerto.
  Não afirmo taxa de acerto, nem erro em fração da distância interocular. Decisão do proprietário no §8 do pré-registro (recomendação: opção 3 agora; 1 ou 2
  antes de ligar no export final).
- **Utilidade de produto ainda pequena nestas duas fotos**: com as margens de projeto (0,5/0,6/0,5 de distância interocular, `design-prior-unmeasured`) a zona
  cobre 73% e 89% da altura da caixa e deixa 15% e 2,6% livres abaixo dela. A zona é a caixa dos 5 pontos, então não depende da rotação da cabeça (os landmarks da foto 2 indicam cabeça
  inclinada, o que não foi verificado contra anotação), ao custo de ser grande. Não ajustei margem nenhuma para "liberar mais" (regra pétrea). Se o proprietário quiser mais espaço, é uma `/v2`
  da política com margens medidas contra anotação humana.
- **A4 usa as caixas V9 da própria leitura** para dizer onde estão os rostos no canvas (não é uma segunda opinião de detecção): prova o caminho crítico → veto
  → zona → veredito, não a detecção de rosto.
- **O que continua desligado**: nenhum MP4 muda. `faceLandmarkClearance` não está em `FINAL_CAPTION_ANCHOR_POLICY`; a persistência do envelope de landmarks, o
  worker/rota que o produz e a composição do veto em `repository-factory.ts` não existem nesta fatia.
