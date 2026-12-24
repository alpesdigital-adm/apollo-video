# W70 — pré-registro dos critérios de aceite da evidência de landmarks (v1)

Estado: **commitado ANTES de qualquer medição** (nenhum landmark foi calculado sobre foto do corpus até este commit). Complementa
`w70-face-landmark-evidence.md` (desenho). O resultado, qualquer que seja, será publicado em `w70-face-landmark-results-v1.md`.
Nada aqui é qualificação do produto nem medida de exatidão dos pontos: é o contrato contra o qual a capacidade nova é verificada.

## 1. O que será medido e o que não será

- **Medido**: (a) o decodificador e a política dão landmarks válidos nos rostos do corpus; (b) as regras de clearance e o crítico de pixels
  bloqueiam tinta sobre a zona de olhos/nariz/boca e deixam passar tinta fora dela; (c) o sistema falha fechado quando o landmark falta ou é
  inválido; (d) o resultado do modelo é determinístico no mesmo runtime.
- **NÃO medido**: a **exatidão** dos pontos contra olhos e boca reais. Não existe verdade de campo humana de olhos/boca neste repositório
  (a W67 declara "olhos desconhecidos, sem anotação"; só a caixa humana do Open Images existe). Medir exatidão exige anotação humana de pontos em
  N fotos: **decisão do proprietário** (§8). Também não há taxa de acerto do modelo: N é 2 rostos.

## 2. Corpus

As duas fotos CC BY 2.0 do corpus de calibração V5/W67, já usadas e já com direitos conferidos: `1580caef8efed517` (1024×1024, SHA-256
`a1984a325bbc9d3516236bd3a3fc7d82fce55c6d246a2b5f037bcfbb16c1b039`) e `9295ab265fafd8e5` (1024×768, `b3c62f4f9ccbfea418c3e007fce952339ffe6a44b635b888e5457845508aba6a`),
arquivos `corpus-v5/mirror/validation/<id>.jpg` do BASE privado. O executor recusa rodar se o SHA-256 de um arquivo diferir do acima.
**Não** entram: a foto excluída `968a460084c588a1` e **nenhuma** imagem do holdout lacrado do W62.

População primária: as detecções V9 (face-detection-0204 FP32, score ≥ 0,20 da política vigente, caixa não `clipped`) cuja caixa tem
IoU ≥ 0,50 com a caixa humana do Open Images da foto. Outras detecções V9 na mesma foto são listadas à parte, sem entrar nos critérios.

## 3. Política sob teste (congelada neste commit)

`w70-face-landmark-zones/v1`: recorte = caixa V9 sem expansão; 48×48 `INTER_LINEAR`; margens da zona em unidades de distância interocular:
**0,5 (lados), 0,6 (acima), 0,5 (abaixo)**; plausibilidade: IOD entre 0,10 e 0,90 da largura da caixa, olhos e cantos da boca em ordem de x,
nariz entre olhos e boca em y. Todos `design-prior-unmeasured`. **Nenhum desses números pode ser alterado depois de ver o resultado** sem
nova versão de política (`/v2`), nova publicação e divulgação; se qualquer critério falhar, a política NÃO é ajustada para passar.

## 4. Critérios de aceite (todos mecânicos; nenhum limiar escolhido em pixel do corpus)

- **A1 — validade**: todo rosto da população primária produz tensor de 10 floats finitos em [0,1] e passa na plausibilidade. Falhou em
  algum = critério reprovado (e o fato é publicado; a capacidade segue desligada por padrão de qualquer jeito).
- **A2 — determinismo**: duas execuções consecutivas da ponte sobre o mesmo quadro devolvem os mesmos 40 bytes (SHA-256 igual), por foto.
- **A3 — controles geométricos sobre o rosto real** (landmarks do modelo, caixa e áreas em coordenadas da foto), `evaluateFaceCaptionClearance`
  em modo `landmark-zones`, 6 amostras por foto numa janela sintética com a mesma caixa/landmarks repetidos:
  1. faixa cobrindo a linha entre os dois olhos → `occupied` (100%);
  2. faixa cobrindo os dois cantos da boca → `occupied` (100%);
  3. faixa totalmente abaixo da zona e dentro da caixa, **se existir** (altura mínima de 1 linha de pixel) → `free-certified`; se não existir
     espaço, o fato "sem faixa livre dentro da caixa" é publicado e o controle fica `não aplicável` (não conta nem a favor nem contra);
  4. mesma faixa do item 1 **sem** landmarks → `occupied` (fail-closed);
  5. mesma faixa do item 3 **sem** landmarks → `occupied` (fail-closed);
  6. landmarks de outra amostra/hash adulterado → fluxo `untrusted`, faixa do item 3 `occupied` ou `unknown`, nunca `free-certified`.
  Aceite = todos os controles aplicáveis com o resultado esperado.
- **A4 — crítico de pixels**: sobre o quadro real, tinta sintética (bloco branco com contorno, 4 × altura de caractere do plano de legenda
  padrão) desenhada (i) sobre os olhos, (ii) sobre a boca, (iii) abaixo da zona (se existir), (iv) fora da caixa. `FfmpegCaptionPixelCritic` com
  `landmarkVeto` reprova (i) e (ii) com `SUBTITLE_FACE_OVERLAP_IN_PIXELS` (100%), aprova (iii) e (iv) sem esse código (100%); sem `landmarkVeto`
  o aviso `FACE_PIXEL_CHECK_UNAVAILABLE` continua saindo (comportamento atual preservado).
- **A5 — invariantes de unidade**: todos os testes de `tests/v2/face-landmarks*.test.mjs` e as suítes afetadas passam; nenhum teste existente é
  alterado para passar (o hash de `FINAL_CAPTION_CERTIFICATION_POLICY` e de `FINAL_CAPTION_ANCHOR_POLICY` permanece idêntico).
- **A6 — integridade do modelo**: SHA-256 de `.xml` e `.bin` iguais aos do desenho (§3 do desenho) antes de cada execução; senão o executor aborta.

## 5. Métricas reportadas sem critério (nenhuma entra no aceite)

Razão altura da zona / altura da caixa; fração da caixa livre abaixo da zona; distância interocular em pixels e em largura de caixa; posição
normalizada dos 5 pontos; tempo por chamada (N pequeno, só indício). Servem para o proprietário decidir se vale a pena ligar a regra; **não**
sustentam afirmação de utilidade.

## 6. Ensaios e divulgação (anteriores a este commit)

1. Em 24/12/2026 baixei e conferi o modelo (hash, licença) e fiz **uma** inferência de fumaça com entrada de zeros para ver que o modelo compila e devolve
   10 floats; **nenhuma foto do corpus** foi passada ao modelo e nenhum landmark foi visto.
2. Li as caixas humanas e os metadados das duas fotos (já públicos no manifesto W67); não abri os pixels delas nesta frente.
3. O runtime local usa Python 3.14, OpenVINO 2026.4.0, numpy 2.5.1, **cv2 5.1.0** (a W67 pinou cv2 4.13.0.92). A diferença de `cv2` pode alterar o
   redimensionamento 48×48; o recibo guarda a versão real e a equivalência com o runtime pinado **não está provada** (pendência).
4. As margens (0,5/0,6/0,5) foram escolhidas por raciocínio anatômico e pelo erro publicado do modelo, **não** por foto do corpus.

## 7. Se um critério falhar

Publicar o resultado, manter `faceLandmarkClearance` fora de qualquer política de produção, abrir nova versão de política só com justificativa que
não use pixels do corpus de aceite, e não repetir a medição sobre as mesmas duas fotos como se fosse independente (o corpus passa a ser de
desenvolvimento para aquela versão).

## 8. Decisão pendente do proprietário

Para qualquer afirmação de **exatidão** (erro dos olhos e da boca em fração da distância interocular, com intervalo de confiança) é preciso
anotação humana de olhos e boca em um conjunto novo de fotos com direitos claros e N suficiente (sugestão: ≥ 100 rostos, estratificados por
tamanho e pose, separados do corpus de calibração e do holdout W62). Opções: (1) o proprietário anota; (2) licenciar um conjunto público
anotado (p.ex. com licença compatível) e conferir a licença; (3) ficar só com os controles mecânicos desta fatia e manter a capacidade
desligada no produto. Recomendação: (3) agora, (1) ou (2) antes de ligar `faceLandmarkClearance` no export final.

## 9. Adendo 1 (24/12/2026, ainda antes de qualquer medição; nenhuma foto do corpus passou pelo modelo de landmarks)

Escrevendo o executor (`tests/v2/face-landmarks.integration.mjs`) encontrei três pontos em que o texto acima era mais vago do que o código
precisa. Fixo-os aqui, antes de medir, sem mudar nenhum limiar:

1. **Leitura V9 da população (§2).** A detecção vem do oráculo de pixels da W67 (`OpenvinoPixelOracle`, leitura `v9`), cujo decoder usa piso de
   score **0,5**, não 0,20. A população primária é, portanto: leituras V9 do oráculo (score ≥ 0,5 do decoder dele), não `clipped`, com IoU ≥ 0,50
   com a caixa humana. O 0,20 de §2 fica sem efeito para este executor.
2. **Tinta de A4.** Altura = `round(0,045 × altura do canvas)` (24 px em 960×540), largura = 4 × altura, bloco branco com contorno preto de 3 px,
   nos quadros 100–129 de um MP4 de 10 s a 30 fps (libx264, ultrafast, crf 12) feito da foto escalada à altura do canvas 960×540 e centrada.
   Os centros dos olhos e da boca vêm da própria execução do veto sobre o quadro decodificado do vídeo de controle. "Abaixo da zona" = faixa a
   partir de 2 px abaixo da zona até a base da caixa (se tiver ≥ 4 px); "fora da caixa" = bloco à esquerda da caixa.
3. **Independência do veto em A4.** As caixas que o veto usa em A4 são as caixas V9 da população mapeadas ao canvas (não há segunda detecção
   independente no executor). A4 portanto prova o caminho crítico → veto → zona → veredito de pixels, **não** a detecção de rosto nem a exatidão
   dos landmarks. A4 também confere que, sem `landmarkVeto`, o crítico continua devolvendo `FACE_PIXEL_CHECK_UNAVAILABLE` e `landmarkVeto: 'unavailable'`.

Resultados vão para `docs/quality/w70-face-landmark-results-v1.md`, com falhas incluídas.

## 10. Adendo 2 (24/12/2026, depois da execução 1 e antes da execução 2)

**Execução 1 (executor v1, commit `3c0c84bb`)**: A1, A2, A3 e A6 passaram nas duas fotos; A4 passou em (i), (ii) e (iv) nas duas fotos, e (iii) ficou
`não aplicável` na foto `9295ab265fafd8e5` (a caixa deixa 2,6% da altura abaixo da zona). Em `1580caef8efed517` o controle A4-(iii) **reprovou**:
o crítico acusou `SUBTITLE_FACE_OVERLAP_IN_PIXELS`. Os dados brutos estão em `docs/quality/w70-face-landmark-measurements/run1-executor-v1.json`.

**Causa (do executor, não da política nem do crítico)**: a tinta sintética tem um contorno preto de 3 px ao redor do bloco branco, e o crítico mede a
caixa de TODA a tinta alterada. O executor v1 começava o bloco branco 2 px abaixo da zona, então o contorno invadia a zona em 1 px. O crítico fez o que
deve: tinta que toca a zona é reprovada.

**Mudança do executor v2** (só o estímulo de A4-(iii); nenhum limiar, política de landmarks, margem ou critério muda): o bloco branco começa
`2 + 3` px abaixo da zona, de modo que o **contorno** fica a 2 px dela; se sobrarem menos de 4 px de altura até a base da caixa, o controle é
`não aplicável`. **Divulgação**: o estímulo foi ajustado depois de eu ver que a execução 1 reprovou nele; as duas fotos continuam sendo as mesmas e a
execução 2 NÃO é independente da 1 (mesmas fotos, mesmo modelo). Ela serve para mostrar que a falha era do estímulo; a execução 1 permanece publicada
como resultado da versão anterior do executor. A afirmação de exatidão continua dependendo do §8.
