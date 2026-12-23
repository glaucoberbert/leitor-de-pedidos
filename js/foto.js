/* ============================================================
   foto.js — NOVO: ler a FOTO de um cupom impresso.

   Duas leituras:
   1. LEITURA NORMAL (sempre a primeira): o próprio celular transforma
      a foto em texto com o Tesseract (grátis, nada sai do celular).
      Na primeira vez ele baixa o "dicionário" de português (alguns MB);
      depois fica guardado no aparelho.
   2. LER COM IA (só se a normal ficar ruim): manda a foto reduzida
      para o nosso servidor, que pergunta ao Gemini.

   Nas duas, o texto vai para o MESMO leitor de pedidos (parser.js),
   pelo app.js (window.appFoto.adicionar). Cada foto entra JUNTO com
   os cards que já estão na tela.
   ============================================================ */
(function () {
  'use strict';

  function $(id) { return document.getElementById(id); }

  // Endereço da biblioteca de leitura (versão fixa, para não mudar sozinha).
  var TESSERACT_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';

  var estado = {
    contador: 0,        // número da última foto (cada foto ganha um)
    ultima: null,       // { id, jpeg } a última foto (para o "Ler com IA")
    ocupado: false,     // lendo alguma coisa agora?
    worker: null,       // o "leitor" do Tesseract já carregado (reaproveitado entre fotos)
    carregando: null    // promessa do carregamento do Tesseract (para não carregar duas vezes)
  };


  /* ---------- 0. MODO DE LEITURA E "ACORDAR" O SERVIDOR ----------
     Modo "ia" (padrão): a foto vai direto para a IA; se a IA falhar (sem internet, limite do dia, erro),
     o celular lê sozinho (leitura normal). Modo "normal": lê no celular e a IA fica no botão "Ler com IA".
     Fica guardado no aparelho (localStorage), com try/catch porque o navegador pode negar o acesso. */
  var CHAVE_MODO = 'motogiro:leitura';
  function modoLeitura() {
    try { return localStorage.getItem(CHAVE_MODO) === 'normal' ? 'normal' : 'ia'; } catch (e) { return 'ia'; }
  }
  function guardarModo(m) {
    try { localStorage.setItem(CHAVE_MODO, m === 'normal' ? 'normal' : 'ia'); } catch (e) {}
  }

  // O servidor grátis do Render dorme depois de 15 min sem uso e leva ~1 min para acordar.
  // Chamar a rota leve /saude logo ao abrir o app (e ao tocar em Foto, Galeria ou Sair com entregas)
  // faz ele acordar enquanto você ainda está na câmera, e não na hora de ler ou de avisar a empresa.
  // No máximo uma vez a cada 4 minutos, e só quando o app está na tela.
  var ultimoPing = 0;
  function acordar() {
    if (document.hidden || !(window.conta && conta.chamar)) return;
    var agora = Date.now();
    if (agora - ultimoPing < 4 * 60 * 1000) return;
    ultimoPing = agora;
    try { conta.chamar('GET', '/saude'); } catch (e) {}
  }


  /* ---------- 1. A CAIXINHA DE STATUS DA FOTO ---------- */

  // Mostra a caixinha embaixo do botão. "ia" = mostrar o botão "Ler com IA".
  function caixa(msg, tipo, ia) {
    var box = $('fotoBox');
    box.hidden = !msg;
    box.className = 'foto-box ' + (tipo || '');
    $('fotoMsg').textContent = msg || '';
    $('fotoIA').hidden = !ia;
    $('fotoIA').disabled = estado.ocupado;
  }


  /* ---------- 2. PREPARAR A FOTO (reduzir, cinza) ---------- */

  // Abre o arquivo da foto como imagem.
  function abrirImagem(arquivo) {
    return new Promise(function (ok, erro) {
      var url = URL.createObjectURL(arquivo);
      var img = new Image();
      img.onload = function () { ok({ img: img, url: url }); };
      img.onerror = function () { URL.revokeObjectURL(url); erro(new Error('foto')); };
      img.src = url;
    });
  }

  // Desenha a foto num "canvas" com no máximo "lado" pixels no lado maior.
  // cinza = true deixa em preto e branco com mais contraste (ajuda a leitura do cupom térmico).
  // cinza = 'limiar' faz preto OU branco comparando cada ponto com a vizinhança
  //         (tira a sombra da mão/papel curvado; é a 2ª tentativa quando a 1ª lê mal).
  // girar = true: gira a foto 90° (a foto saiu de lado); usado só na 3ª tentativa.
  function desenhar(img, lado, cinza, girar) {
    var esc = Math.min(1, lado / Math.max(img.naturalWidth, img.naturalHeight));
    var c = document.createElement('canvas');
    var w = Math.round(img.naturalWidth * esc), h = Math.round(img.naturalHeight * esc);
    c.width = girar ? h : w;
    c.height = girar ? w : h;
    var g = c.getContext('2d');
    if (girar) { g.translate(0, w); g.rotate(-Math.PI / 2); }    // gira 90° para a esquerda
    g.drawImage(img, 0, 0, w, h);
    if (cinza) {
      var d = g.getImageData(0, 0, c.width, c.height), px = d.data;
      for (var i = 0; i < px.length; i += 4) {
        var y = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];   // brilho do ponto
        y = (y - 128) * 1.5 + 128;                                       // aumenta o contraste
        y = y < 0 ? 0 : y > 255 ? 255 : y;
        px[i] = px[i + 1] = px[i + 2] = y;
      }
      if (cinza === 'limiar') limiarLocal(px, c.width, c.height);
      g.putImageData(d, 0, 0);
    }
    return c;
  }

  // Limiar local: um ponto vira PRETO se for bem mais escuro que a média dos vizinhos
  // (janela de ~1/36 da foto). Usa "imagem integral" para a média sair rápido.
  function limiarLocal(px, w, h) {
    var r = Math.max(8, Math.round(Math.max(w, h) / 72));
    var soma = new Float64Array((w + 1) * (h + 1));
    for (var y = 0; y < h; y++) {
      var linha = 0;
      for (var x = 0; x < w; x++) {
        linha += px[(y * w + x) * 4];
        soma[(y + 1) * (w + 1) + x + 1] = soma[y * (w + 1) + x + 1] + linha;
      }
    }
    var saida = new Uint8ClampedArray(w * h);
    for (y = 0; y < h; y++) {
      var y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
      for (x = 0; x < w; x++) {
        var x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
        var area = (x1 - x0) * (y1 - y0);
        var media = (soma[y1 * (w + 1) + x1] - soma[y0 * (w + 1) + x1] - soma[y1 * (w + 1) + x0] + soma[y0 * (w + 1) + x0]) / area;
        saida[y * w + x] = px[(y * w + x) * 4] < media - 12 ? 0 : 255;
      }
    }
    for (var i = 0; i < saida.length; i++) px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = saida[i];
  }


  /* ---------- 3. LEITURA NORMAL (Tesseract) ---------- */

  // Carrega a biblioteca da internet (só na primeira vez) e prepara o leitor em português.
  function prepararTesseract(progresso) {
    if (estado.worker) return Promise.resolve(estado.worker);
    if (estado.carregando) return estado.carregando;
    estado.carregando = new Promise(function (ok, erro) {
      if (window.Tesseract) { ok(); return; }
      var s = document.createElement('script');
      s.src = TESSERACT_URL;
      s.onload = function () { ok(); };
      s.onerror = function () { erro(new Error('sem-tesseract')); };
      document.head.appendChild(s);
    }).then(function () {
      // createWorker('por', 1, opções): português, motor de leitura padrão.
      return window.Tesseract.createWorker('por', 1, {
        logger: function (m) { if (progresso) progresso(m); }
      });
    }).then(function (w) {
      estado.worker = w;
      return w;
    });
    // Se falhar (ex.: sem internet na primeira vez), deixa tentar de novo na próxima foto.
    estado.carregando.catch(function () { estado.carregando = null; });
    return estado.carregando;
  }

  // Lê o texto da foto. Mostra o andamento na caixinha.
  function lerNormal(canvas) {
    function progresso(m) {
      if (!m || typeof m.progress !== 'number') return;
      var pct = Math.round(m.progress * 100);
      if (m.status === 'recognizing text') caixa('Lendo o cupom… ' + pct + '%', 'info', false);
      else if (/load|download|initializ/i.test(m.status || '')) caixa('Preparando a leitura (só demora na 1ª vez)… ' + pct + '%', 'info', false);
    }
    return prepararTesseract(progresso).then(function (w) {
      return w.recognize(canvas);
    }).then(function (r) {
      return (r && r.data && r.data.text) || '';
    });
  }


  /* ---------- 4. ARRUMAR O TEXTO DO CUPOM ----------
     O cupom tem muita coisa que não interessa (CNPJ, telefone, taxa, cashback...).
     Aqui tiramos o lixo e montamos o pedido no jeito que o parser.js entende:
       Nome
       Rua, número - Bairro
       2 Coca 2L
       Dinheiro R$ 42,50 troco para 50
       Obs: Apto 302 · Entregar até 15:01

     Feito para servir a QUALQUER cupom, testado com os dois modelos de etiqueta
     mais comuns por aqui:
       - iFood: o nome vem SEM rótulo, na linha antes do "0800 ... ID:";
         pagamento em "Pagamento realizado / Online" e "Cobrar do cliente: R$ X".
       - Brendi: tudo com rótulo ("Nome:", "Endereco:", "Forma de pagamento:"),
         mas o valor às vezes vem na LINHA DE BAIXO e o endereço quebra em
         várias linhas (até no meio da palavra: "de A" + "ndrade").            */

  function semAcento(t) { return t.normalize('NFD').replace(/[̀-ͯ]/g, ''); }

  // Linhas que nunca são dado de entrega (comparadas sem acento e em MAIÚSCULAS).
  var LIXO = /\b(CNPJ|CPF|INSCRI|I\.E\.|TELEFONE|FONE|TEL|WHATS\w*|CELULAR|WWW|HTTP\S*|\S+\.COM(\.BR)?|OBRIGAD\w*|VOLTE SEMPRE|DOCUMENTO|CUPOM|SENHA|ATENDENTE|OPERADOR|EMISSAO|DATA|HORA|SUB-?TOTAL|DESCONTOS?|ACRESCIMO|TAXA|QTD|QTDE|ITENS|DESCRICAO|VL\.?\s*UNIT\w*|PRECO|VIA\s+(DO\s+)?(CLIENTE|ENTREGADOR|COZINHA)|PEDIDO\s*(N|NO|NUMERO|#|:)|COMANDA|MESA|CIDADE|CEP|LOCALIZADOR|PRIMEIRO PEDIDO|COLETA|PARCEIRA|PRIM\w*\s+PEDID\w*|CONFIRME|EXPEDICAO|ENTREGA PROPRIA|GESTOR|IMPRESSO|BRENDI|CASHBACK|CRIADO EM|TOTAL DE (ITENS|PEDIDOS)|PAGAMENTO VIA|[0GOPQ]800|[I1L]D\s*:)/;
  // Títulos de seção que aparecem sozinhos na linha.
  var TITULO = /^(CLIENTE|PAGAMENTO|PRODUTOS|PEDIDO|ENTREGA|DELIVERY|CASHBACK|EGA|IFOOD|INFORMACOES DE ENTR\w*|DADOS (DO CLIENTE|DA ENTREGA))$/;
  // Começo de endereço: "Rua ...", "Av. ...", "R. ..." (mas não "R$ 10,00").
  var RUA = /^(R|RUA|AV|AVENIDA|AL|ALAMEDA|TV|TRAVESSA|BECO|ESTRADA|ROD|RODOVIA|PRACA|PCA|LARGO|VILA)\.?\s+[A-Z]/;
  // A linha "0800 705 1020 ID: 66673450" do iFood (a leitura às vezes troca 0 por G/P/Q e I por 1).
  var ZERO800 = /(^|\s)[0GOPQ]800\b|\b[I1L]D\s*:\s*\d/;
  var DINHEIRO = /(?:R\$\s*)?-?\s*(\d{1,4}(?:\.\d{3})*,\d{2}|\d{1,4}\.\d{2})/;

  // Rótulos que a gente entende. "campo" = onde o valor vai; os de texto livre
  // (endereço, complemento, referência, obs) continuam nas linhas de baixo.
  var ROTULOS = [
    { re: /^(CLIENTE|NOME( DO CLIENTE)?|DESTINATARIO)\s*:\s*(.*)$/, campo: 'nome' },
    { re: /^(ENDERECO( DE ENTREGA)?|END\.?|LOGRADOURO)\s*:\s*(.*)$/, campo: 'end', livre: true },
    { re: /^(BAIRRO)\s*:\s*(.*)$/, campo: 'bairro' },
    { re: /^(COMPLEMENTO|COMPL?\.?)\s*:\s*(.*)$/, campo: 'compl', livre: true },
    { re: /^(PONTO DE REFERENCIA|REFERENCIA|REF\.?)\s*:\s*(.*)$/, campo: 'ref', livre: true },
    { re: /^(OBS\.?|OBSERVACAO|OBSERVACOES)\s*:\s*(.*)$/, campo: 'obs', livre: true },
    { re: /^(FORMA DE PAGAMENTO|PAGAMENTO|PGTO|PAGTO)\s*:\s*(.*)$/, campo: 'forma' },
    { re: /^(COBRAR DO CLIENTE|VALOR A COBRAR( DO CLIENTE)?|A COBRAR|COBRAR|A RECEBER|VALOR A RECEBER)\s*:?\s*(.*)$/, campo: 'cobrar' },
    { re: /^(VALOR TOTAL( DO PEDIDO)?|TOTAL( DO PEDIDO)?|TOTAL A PAGAR)\s*:?\s*(.*)$/, campo: 'total' },
    { re: /^(TROCO( PARA| P\/)?)\s*:?\s*(.*)$/, campo: 'troco' },
    { re: /^(ENTREGA PREVISTA|PREVISAO( DE ENTREGA)?|ENTREGAR ATE)\s*:?\s*(.*)$/, campo: 'prazo' }
  ];

  // Junta duas linhas de um texto que quebrou. Se a de cima encheu a largura do
  // cupom e a de baixo começa com letra minúscula, a palavra foi cortada no meio
  // ("Meirel" + "es" = "Meireles"); se não, junta com espaço.
  function juntar(a, b, largura, tamAnterior) {
    if (!a) return b;
    var cheia = tamAnterior >= largura - 2;     // a ÚLTIMA linha lida encheu a largura do cupom?
    if (cheia && /^[a-zà-ú]/.test(b)) return a + b;                // palavra cortada no meio
    // NOVO: número cortado no meio ("..., 5" no fim da linha cheia e "01" embaixo = 501), não "5, apto 01".
    if (cheia && /\d$/.test(a) && /^\d/.test(b)) return a + b;
    return a + ' ' + b;
  }

  // "R. Argelia, numero 8" -> "R. Argelia, 8"; "Santo Antonio. 653" -> "Santo Antonio, 653"
  function arrumarEndereco(e) {
    return e.replace(/,?\s*n(u|ú)mero\s*(\d)/i, ', $2')
            .replace(/(\D)[.;]\s+(\d+\s*(-|$))/, '$1, $2')
            .replace(/\s*-\s*$/, '')
            .trim();
  }

  // Nome sem rótulo (iFood): só letras e espaços, de 1 a 5 palavras.
  // Corta o que vier depois (ex.: anotação à caneta "1+ Taxa" lida junto).
  function pareceNome(l) {
    var m = l.match(/^[A-Za-zÀ-ú][A-Za-zÀ-ú' ]{1,60}/);
    if (!m) return '';
    var n = m[0].trim();
    var palavras = n.split(/\s+/);
    if (palavras.length > 5 || n.length < 3) return '';
    if (LIXO.test(semAcento(n).toUpperCase()) || TITULO.test(semAcento(n).toUpperCase())) return '';
    return n;
  }

  // Tira o preço do fim de uma linha de item ("1 Coca-Cola 2L ..... 12,00" -> "1 Coca-Cola 2L").
  // Devolve '' se a linha não é um item. (A comida o parser.js ignora sozinho; só bebida vira "refri".)
  function limparItem(l) {
    if (!/^\d{1,2}\s*(X\b|UN\b|\s)/i.test(l)) return '';
    var item = l.replace(/\(\s*R?\$?\s*\d{1,4}[.,]\d{2}\s*\)/g, ' ')
                .split(',')[0]
                .replace(/(\w)-\s+(\w)/g, '$1-$2')
                .replace(/(\s*(R\$\s*)?-?\d{1,4}[.,]\d{0,2})+\s*$/, '')
                .replace(/\s*R\$\s*$/, '').trim();
    var pal = item.split(' ');
    while (pal.length > 2 && pal[pal.length - 1].length <= 2 && !/^\d+(L|ML)$/i.test(pal[pal.length - 1])) pal.pop();
    item = pal.join(' ');
    return /[A-Za-zÀ-ú]{3,}/.test(item) ? item : '';
  }

  // O último valor em dinheiro de uma linha ("= TOTAL A PAGAR: 33,90" -> "33,90").
  function ultimoValor(l) {
    var todos = l.match(/\d{1,4}(?:\.\d{3})*,\d{2}/g);
    return todos ? todos[todos.length - 1] : '';
  }

  var TEL_NA_LINHA = /\(?\d{2}\)?\s*9?\s?\d{4}-?\s?\d{4}/;
  // Telefone do cupom lido com ruído: "(31; 9292-2543" -> o ")" virou ";" ou ":".
  var TEL_RUIM = /\(?\d{2}[\);:.,]?\s*9?\s?\d{4}-?\s?\d{4}/;
  function formatarFone(t) {
    var d = t.replace(/\D/g, '');
    if (d.length === 11) return '(' + d.slice(0, 2) + ') ' + d.slice(2, 7) + '-' + d.slice(7);
    if (d.length === 10) return '(' + d.slice(0, 2) + ') ' + d.slice(2, 6) + '-' + d.slice(6);
    return t;
  }
  // Nome do cliente com lixo do OCR: tira símbolos do começo e pedaços de 1-2 letras do fim.
  function limparNome(l) {
    var t = l.replace(/^[^A-Za-zÀ-ú]+/, '').replace(/[|_~=<>]+/g, ' ');
    var pal = t.split(/\s+/);
    while (pal.length > 1 && pal[pal.length - 1].replace(/[^A-Za-zÀ-ú]/g, '').length <= 2) pal.pop();
    return pareceNome(pal.join(' ')) || pal.join(' ');
  }

  // ---------- CUPOM DO "PROGRAMA CONSUMER" (Menudino) ----------
  // Jeito do cupom (de cima para baixo):
  //   ... *** NAO E DOCUMENTO FISCAL ***
  //   NOME DO CLIENTE                       <- sem rótulo
  //   / (32) 9824-9779                      <- telefone
  //   (Entregar no endereço)
  //   Rua Tal, 336                          <- a rua pode quebrar em 2 linhas (até no meio da palavra)
  //   Bairro, Cidade                        <- última linha do endereço
  //   Entregador: ... / ABERTO EM ... / (Pedido N.: 5691)
  //   ITEM (V.Unit) ... itens ... TOTAL / + ENTREGA / = TOTAL A PAGAR: 140,43
  //   TOTAL PAGO
  //   CARTAO DE CREDITO VISA   140,43       <- (ou "PIX MANUAL <chave>   33,90")
  // Devolve o texto no formato do parser.js, ou '' se não parece esse cupom (aí vale a leitura genérica).
  function numero(t) { var n = parseFloat(String(t || '').replace(/\./g, '').replace(',', '.')); return isNaN(n) ? null : n; }
  // Primeiro valor em dinheiro da primeira linha (depois de "ini") que bate com o padrão, ou null.
  function valorLinha(linhas, U, ini, padrao) {
    for (var k = ini; k < linhas.length; k++) if (padrao.test(U[k])) { var v = numero(ultimoValor(linhas[k])); if (v != null) return v; }
    return null;
  }

  function limparConsumer(linhas, largura) {
    var U = linhas.map(function (l) { return semAcento(l).toUpperCase(); });
    var iEnt = -1, i;
    for (i = 0; i < U.length; i++) if (/\([^)]{0,18}\bNO\s+END\w{2,}/.test(U[i]) || /ENTREGAR NO ENDERE/.test(U[i])) { iEnt = i; break; }
    if (iEnt < 0) return '';                                   // não é esse cupom

    // ---- Nome e telefone: as linhas de cima do "(Entregar no endereço)", depois de "NAO E DOCUMENTO FISCAL" ----
    var ini = 0;
    for (i = 0; i < iEnt; i++) if (/DOCUMENTO\s+FISCAL/.test(U[i])) ini = i + 1;
    var nome = '', tel = '', iTel = -1;
    var CABECALHO = /PEDIDO|IMPRESSO|ENDERECO|CONSUMER|PROGRAMA|GERADO|ESTABELEC|DELIVERY|SUSHI|FISCAL|ENTREGAR/;
    for (i = ini; i < iEnt; i++) {
      if (!linhas[i]) continue;
      var mt = linhas[i].match(TEL_RUIM);
      if (mt) { if (!tel) { tel = formatarFone(mt[0]); iTel = i; } continue; }
    }
    // O nome é a linha logo ACIMA do telefone (se não achou telefone, a primeira linha que não é cabeçalho).
    var cand = [];
    for (i = ini; i < iEnt; i++) if (linhas[i] && i !== iTel && !CABECALHO.test(U[i])) cand.push(i);
    var iNome = -1;
    if (iTel >= 0) { cand.forEach(function (k) { if (k < iTel) iNome = k; }); }
    else if (cand.length) iNome = cand[0];
    if (iNome >= 0 && iNome - 1 >= ini && linhas[iNome - 1] && linhas[iNome - 1].length >= 40 && !CABECALHO.test(U[iNome - 1]) && iNome - 1 !== iTel) {
      nome = limparNome(juntar(linhas[iNome - 1], linhas[iNome], 42, linhas[iNome - 1].length));   // nome em 2 linhas
    } else if (iNome >= 0) nome = limparNome(linhas[iNome]);
    if (iNome >= 0 && nome.replace(/[^A-Za-zÀ-ú]/g, '').length < 3) nome = '';

    // ---- Endereço: linhas coladas até a linha em branco / "Entregador" / "ABERTO" ----
    var bloco = [];
    for (i = iEnt + 1; i < linhas.length; i++) {
      if (!linhas[i] || /^(ENTREGADOR|ABERTO|FECHADO|\(?PEDIDO)/.test(U[i])) break;
      bloco.push(i);
    }
    if (!bloco.length) return '';
    var bairro = '', rua = '';
    // A última linha do bloco é "Bairro, Cidade" (tem vírgula) quando existe mais de uma linha.
    var ult = bloco[bloco.length - 1];
    if (bloco.length >= 2 && /^[^,]{2,40},\s*[^\d\s]/.test(linhas[ult])) {
      bairro = linhas[ult].split(',')[0].trim();
      bloco.pop();
    } else if (bloco.length >= 2 && !/,/.test(linhas[ult]) && linhas[ult].length <= 25 && !/\d/.test(linhas[ult])) {
      bairro = linhas[ult].trim();                              // só o bairro, sem cidade
      bloco.pop();
    }
    var tam = 0;
    bloco.forEach(function (k) { rua = juntar(rua, linhas[k], 42, tam); tam = linhas[k].length; });
    // "Av Fulano, 169 Apt 201" -> rua "Av Fulano, 169" + complemento "Apt 201" ("..., 120 201" -> "201").
    var compl = '';
    var mc = rua.match(/^(.*?,\s*\d+[A-Za-z]?)\s+(?:-\s*)?(.+)$/);
    if (mc) { rua = mc[1]; compl = /^\d+$/.test(mc[2]) ? 'Compl. ' + mc[2] : mc[2]; }
    rua = arrumarEndereco(rua);

    // ---- Itens (só ajuda a achar refri) ----
    var itens = [];
    for (i = iEnt; i < linhas.length; i++) {
      if (/^TOTAL\b/.test(U[i])) break;
      var it = limparItem(linhas[i]);
      if (it && (typeof isDrinkLine === 'function' ? isDrinkLine(it) : /COCA|GUARANA|FANTA|SPRITE|PEPSI|SUCO|AGUA|REFRI|CERVEJA|\d\s*(L|ML)\b/i.test(semAcento(it)))) itens.push(it);
    }

    // ---- Pagamento: "TOTAL A PAGAR" e o bloco "TOTAL PAGO" ----
    var totalPagar = '', iPago = -1, pgCaneta = false;
    for (i = iEnt; i < linhas.length; i++) {
      if (/TOTAL A PAGAR/.test(U[i])) totalPagar = ultimoValor(linhas[i]) || totalPagar;
      if (/\bTOTAL\s+PAGO\b/.test(U[i]) && iPago < 0) iPago = i;
      if (/^P[GQ]\.?$/.test(U[i]) || /\bPG\b/.test(U[i])) pgCaneta = true;      // "PG" escrito à caneta = pago
    }
    var forma = '', pago = '';
    if (iPago < 0) {                                          // bloco "TOTAL PAGO" estragado: procura a forma no cupom todo
      for (i = iEnt; i < linhas.length; i++) {
        if (/PIX\s+MANUAL|\bPIX\b/.test(U[i])) { forma = 'pix'; break; }
        if (/CARTAO|CREDITO|DEBITO|\bVISA\b|MASTERCARD/.test(U[i]) && !/PRE?FER/.test(U[i])) { forma = 'cartao'; pago = ultimoValor(linhas[i]); }
      }
    }
    if (iPago >= 0) {
      for (i = iPago + 1; i < linhas.length && !/^\W*(ATENDENTE|OBRIGAD)/.test(U[i]); i++) {
        if (!linhas[i]) continue;
        var vlr = ultimoValor(linhas[i]);
        if (/PIX/.test(U[i])) { forma = 'pix'; break; }
        if (/CARTAO|CREDITO|DEBITO|MAQUINA/.test(U[i]) && !forma) { forma = 'cartao'; pago = vlr; }
        else if (/DINHEIRO|ESPECIE/.test(U[i]) && !forma) { forma = 'dinheiro'; pago = vlr; }
      }
    }
    var pag = '';
    if (forma === 'pix' || pgCaneta) pag = 'Pago';              // Pix manual vai para a chave do restaurante; "PG" = já pago
    else if (forma === 'cartao') {
      var vTot = valorLinha(linhas, U, iEnt, /^\W*TOTAL\s*[:;.,]?\s*\d/), vEnt = valorLinha(linhas, U, iEnt, /ENTREGA/), vDesc = valorLinha(linhas, U, iEnt, /DESCONTO/);
      var calc = vTot != null ? vTot + (vEnt || 0) - (vDesc || 0) : null;
      var cands = [totalPagar, pago].map(numero).concat([calc]).filter(function (x) { return x != null && x > 0; });
      var certo = null;
      cands.forEach(function (a, ia) { cands.forEach(function (b, ib) { if (ia < ib && Math.abs(a - b) < 0.006 && certo == null) certo = a; }); });
      if (certo == null && cands.length === 1 && cands[0] >= 15) certo = cands[0];   // só uma leitura: usa (total abaixo de R$ 15 é leitura suspeita: a entrega sozinha já é R$ 8-10)
      pag = certo != null ? 'Cartão R$ ' + certo.toFixed(2).replace('.', ',') : 'Cartão';   // leituras diferentes: deixa o valor para você conferir
    }
    else if (forma === 'dinheiro') {
      var nTotal = parseFloat((totalPagar || '0').replace(/\./g, '').replace(',', '.'));
      var nPago = parseFloat((pago || '0').replace(/\./g, '').replace(',', '.'));
      pag = 'Dinheiro R$ ' + (totalPagar || pago) + (nPago > nTotal && nTotal > 0 ? ' troco para ' + pago : '');
    } else if (totalPagar) pag = 'R$ ' + totalPagar;

    // ---- Monta no jeito do parser.js ----
    var saida = [];
    if (nome) saida.push(nome);
    if (rua) saida.push(rua + (bairro && rua.indexOf(' - ') < 0 ? ' - ' + bairro : ''));
    if (tel) saida.push(tel);
    saida = saida.concat(itens);
    if (pag) saida.push(pag);
    if (compl) saida.push('Obs: ' + compl);
    limparCupom.nota = (nome ? 2 : 0) + (rua ? 2 : 0) + (bairro ? 1 : 0) + (pag ? 1 : 0) + (tel ? 1 : 0);
    return saida.join('\n');
  }

  function limparCupom(texto) {
    var d = { tel: '', nome: '', end: '', bairro: '', compl: '', ref: '', obs: '', forma: '', total: '', cobrar: '', troco: '', prazo: '' };
    var pagoOnline = false, itens = [], soltas = [], candidato = '';
    var aberto = null;     // campo de texto livre que ainda pode continuar na linha de baixo
    var esperando = null;  // rótulo que veio vazio: o valor está na próxima linha

    // Limpa a "sujeira" típica da leitura: aspas, barras, asteriscos, junta "36, 00" -> "36,00".
    var linhas = texto.replace(/\r/g, '').split('\n').map(function (bruta) {
      return bruta.replace(/[“”"‘’|_*•«»]+/g, ' ')
                  .replace(/(\d)\s*([.,])\s+(\d{2})\b/g, '$1$2$3')
                  .replace(/\s+/g, ' ').trim()
                  .replace(/^[^A-Za-zÀ-ú0-9(]+/, '');
    });
    var largura = Math.max.apply(null, linhas.map(function (l) { return l.length; }).concat([20]));

    // NOVO: cupom do "Programa Consumer" / Menudino (restaurantes que imprimem em papel).
    // Se der para ler pelo jeito dele, usa; senão segue para a leitura genérica logo abaixo.
    var pronto = limparConsumer(linhas, largura);
    if (pronto) return pronto;

    function guardar(campo, valor) {
      valor = valor.replace(/[\s.=:;,\-–—]+$/, '').trim();
      if (!valor) return;
      if (campo === 'forma') {
        var V = semAcento(valor).toUpperCase();
        if (/PAGO|ONLINE/.test(V)) pagoOnline = true;
        if (/PIX/.test(V)) d.forma = 'Pix';
        else if (/CARTAO|CREDITO|DEBITO|MAQUIN/.test(V)) d.forma = 'Cartão';
        else if (/DINHEIRO|ESPECIE/.test(V)) d.forma = 'Dinheiro';
        return;
      }
      if (campo === 'total' || campo === 'cobrar' || campo === 'troco') {
        var v = valor.match(DINHEIRO) || valor.match(/(\d{1,4})/);
        if (v) d[campo] = v[1];
        return;
      }
      if (campo === 'prazo') {
        var h = valor.match(/\d{1,2}:\d{2}/g);
        if (h) d.prazo = h[h.length - 1];       // "16:05 - 16:15" -> o limite é 16:15
        return;
      }
      if (campo === 'nome') { d.nome = pareceNome(valor) || valor; return; }
      if (campo === 'end' || campo === 'bairro') { d[campo] = valor; return; }   // com rótulo, substitui
      d[campo] = d[campo] ? d[campo] + ' · ' + valor : valor;
    }

    var tamAnterior = 0;   // tamanho da linha anterior (para saber se o texto quebrou no meio da palavra)
    var nLinha = -1, linhaCand = -2, tamCand = 0;   // NOVO: onde estava a última linha com cara de nome (nome em 2 linhas)
    linhas.forEach(function (l) {
      var tam = tamAnterior; tamAnterior = l.length; nLinha++;
      if (!l) { aberto = null; return; }                                  // linha em branco fecha o campo
      var L = semAcento(l).toUpperCase();
      if (/^[-=*.~•:\s]{2,}$/.test(l) || /^-+$/.test(l)) { aberto = null; return; }   // tracinhos
      if (/^\(?\d{2}\)?\s*9?\s?\d{4}-?\s?\d{4}$/.test(l)) { if (!d.tel) d.tel = l; return; }   // só um telefone: guarda o 1º (é do cliente)
      if (/^\d{5}-?\d{3}$/.test(l)) return;                               // só um CEP

      // Pagamento já feito pelo app/online ("Pagamento realizado", "Ja pago online - NAO COBRAR").
      if (/PAGAMENTO REALIZADO|JA PAGO|PAGO ONLINE|NAO COBRAR|^ONLINE\b|^PAGO\b/.test(L)) { pagoOnline = true; aberto = null; return; }

      // Rótulo conhecido?
      for (var i = 0; i < ROTULOS.length; i++) {
        var m = L.match(ROTULOS[i].re);
        if (!m) continue;
        var valor = l.slice(l.length - m[m.length - 1].length);         // o valor com acento original
        var campo = ROTULOS[i].campo;
        esperando = null; aberto = null;
        if (valor.trim()) guardar(campo, valor);
        else esperando = campo;                                           // valor na linha de baixo
        if (ROTULOS[i].livre || (campo === 'nome' && l.length >= largura - 2)) aberto = campo;   // nome que encheu a linha continua embaixo
        return;
      }

      // Linha que começa com a forma de pagamento ("Dinheiro - Troco para R$ 50,00", "Cartão de crédito").
      if (/^(DINHEIRO|CARTAO|CREDITO|DEBITO|PIX|ESPECIE)\b/.test(L)) {
        guardar('forma', l);
        var tr = L.match(/TROCO\s*(PARA|P\/)?\s*:?\s*(R\$\s*)?([\d.,]+)/);
        if (tr) guardar('troco', tr[3]);
        esperando = null; aberto = null;
        return;
      }

      // O valor de um rótulo que veio vazio ("TOTAL:" e embaixo "R$ 28,31").
      if (esperando) { guardar(esperando, l); esperando = null; return; }

      if (TITULO.test(L)) { aberto = null; return; }

      // Guarda a última linha com cara de nome (mesmo que tenha sujeira depois, ex.: "Adrieli Ventura 1+ Taxa").
      var pn = ZERO800.test(L) ? '' : pareceNome(l);
      if (pn) {
        // Nome quebrado em duas linhas: a de cima encheu a largura e esta vem logo em seguida.
        if (candidato && linhaCand === nLinha - 1 && tamCand >= largura - 2) pn = juntar(candidato, pn, largura, tamCand);
        candidato = pn; linhaCand = nLinha; tamCand = l.length;
      }

      if (LIXO.test(L)) {
        // iFood: o nome do cliente é a linha logo ANTES do "0800 ... ID:".
        if (ZERO800.test(L) && !d.nome && candidato) d.nome = candidato;
        aberto = null;
        return;
      }

      // Continuação de endereço / complemento / referência quebrados em várias linhas.
      if (aberto === 'nome' && !pareceNome(l)) aberto = null;            // só continua o nome se a linha de baixo parece nome
      if (aberto) { d[aberto] = juntar(d[aberto], l, largura, tam); return; }

      // Item ("1 Coca-Cola 2L ..... 12,00"): tira o preço do fim. A comida o parser ignora sozinho.
      if (/^\d{1,2}\s*(X\b|UN\b|\s)/i.test(l)) {
        var item = limparItem(l);
        if (item) itens.push(item);
        return;
      }
      if (RUA.test(L) && !d.end) { d.end = l; aberto = 'end'; return; }

      soltas.push(l);   // linha que a gente não reconheceu (usada só se não achar o nome)
    });

    // ---- Monta o pedido ----
    var saida = [];
    if (d.nome) saida.push(d.nome);
    if (d.end) {
      var e = arrumarEndereco(d.end);
      // Se o bairro veio separado e o endereço ainda não tem " - Bairro", junta.
      saida.push(e + (d.bairro && e.indexOf(' - ') < 0 ? ' - ' + d.bairro : ''));
    } else if (d.bairro) saida.push(d.bairro);
    if (d.tel) saida.push(d.tel);        // NOVO: telefone do cliente numa linha só (o parser.js põe no campo Telefone)
    saida = saida.concat(itens);

    // Pagamento: "Cobrar do cliente" manda (R$ 0,00 = já pago). Senão, forma + total.
    var cobrar = d.cobrar ? parseFloat(d.cobrar.replace(/\./g, '').replace(',', '.')) : null;
    var pag = '';
    if (cobrar === 0 || (pagoOnline && !cobrar)) pag = 'Pago';
    else {
      var valor = cobrar ? d.cobrar : d.total;
      pag = (d.forma ? d.forma + ' ' : '') + (valor ? 'R$ ' + valor : '') +
            (d.forma === 'Dinheiro' && d.troco ? ' troco para ' + d.troco : '');
    }
    if (pag.trim()) saida.push(pag.trim());

    var obs = [d.compl, d.ref, d.obs].filter(Boolean);
    if (d.prazo) obs.push('Entregar até ' + d.prazo);
    if (obs.length) saida.push('Obs: ' + obs.join(' · '));

    // Nota da leitura (para escolher a melhor entre as tentativas): nome e endereço valem mais.
    limparCupom.nota = (d.nome ? 2 : 0) + (d.end ? 2 : 0) + (d.bairro ? 1 : 0) + (pag.trim() ? 1 : 0);

    // Sem nome nenhum, o cupom é de um jeito que a gente não conhece:
    // devolve também as linhas soltas para o parser tentar achar o nome sozinho.
    if (!d.nome) saida = soltas.concat(saida);
    return saida.join('\n');
  }
  window.limparCupom = limparCupom;   // (fica visível para testar no console)


  /* ---------- 5. LER COM IA (servidor + Gemini) ---------- */

  // Manda a foto para o servidor (Gemini) e monta os cards. Devolve uma promessa com:
  //   { ok: true, n }                         = deu certo, n pedidos criados
  //   { ok: false, msg, motivo, vazio? }      = não deu (msg = frase para a tela; motivo = curto, para o aviso da reserva)
  function pedirIA(foto) {
    var token = window.conta && conta.token();
    if (!token) return Promise.resolve({ ok: false, msg: 'Entre na sua conta para usar a leitura com IA.', motivo: 'sem login', semLogin: true });
    return conta.chamar('POST', '/ler-foto', { imagem_base64: foto.jpeg, tipo: 'image/jpeg' }, token).then(function (r) {
      if (r.status === 200 && r.dados) {
        var texto = (r.dados.texto || '').trim();
        if (!texto) return { ok: false, vazio: true, msg: 'A IA não achou um pedido nessa foto. Tente outra foto, mais de perto.', motivo: 'não achou pedido' };
        // A IA separa vários pedidos da mesma foto com uma linha "---".
        var blocos = texto.split(/\n\s*-{3,}\s*\n?/);
        var n = window.appFoto.adicionar(blocos, foto.id);
        if (n > 0) return { ok: true, n: n };
        return { ok: false, vazio: true, msg: 'A IA leu, mas não consegui montar o pedido. Use o + para inserir à mão.', motivo: 'não montou o pedido' };
      }
      var msg = (r.dados && typeof r.dados.detail === 'string') ? r.dados.detail
              : r.status === 0 ? 'Sem internet agora. Tente de novo.' : 'A IA não respondeu. Tente de novo.';
      var motivo = r.status === 0 ? 'sem internet ou demorou' : r.status === 429 ? 'limite de hoje' : r.status === 401 ? 'login vencido' : 'erro do servidor';
      return { ok: false, msg: msg, motivo: motivo };
    });
  }

  // Botão "Ler com IA" (leitura sob pedido, depois da leitura normal).
  function lerComIA() {
    if (estado.ocupado || !estado.ultima) return;
    if (!(window.conta && conta.token())) { caixa('Entre na sua conta para usar a leitura com IA.', 'warn', true); return; }
    estado.ocupado = true;
    caixa('Lendo com IA… (pode levar uns segundos)', 'info', true);
    pedirIA(estado.ultima).then(function (r) {
      estado.ocupado = false;
      if (r.ok) { caixa('Lido com IA: ' + (r.n === 1 ? '1 pedido.' : r.n + ' pedidos.') + ' Confira os cards.', 'ok', false); return; }
      caixa(r.msg, 'warn', !r.vazio);
    });
  }


  /* ---------- 6. O FLUXO DE UMA FOTO ---------- */

  function aoEscolherFoto(arquivo) {
    if (!arquivo || estado.ocupado) return;
    if (!window.appFoto) return;
    estado.ocupado = true;
    var id = ++estado.contador;
    caixa('Abrindo a foto…', 'info', false);

    var foto = null;
    var avisoIA = '';   // se a IA falhar no modo "IA primeiro": o motivo (para avisar na caixinha)
    abrirImagem(arquivo).then(function (r) {
      foto = r;
      // Versão pequena (JPEG) guardada para o "Ler com IA"; versão cinza maior para a leitura normal.
      var jpeg = desenhar(r.img, 1280, false).toDataURL('image/jpeg', 0.75).split(',')[1];
      estado.ultima = { id: id, jpeg: jpeg };
      // IA PRIMEIRO: manda a foto para a IA e só lê no celular se a IA não conseguir.
      if (modoLeitura() === 'ia' && navigator.onLine !== false && window.conta && conta.token()) {
        caixa('Lendo com IA… (pode levar uns segundos)', 'info', false);
        // Servidor dormindo demora ~1 min: avisa para você não achar que travou.
        var espera = setTimeout(function () {
          if (estado.ocupado && estado.contador === id) caixa('Ainda lendo com IA… o servidor pode estar acordando (até 1 minuto).', 'info', false);
        }, 12000);
        return pedirIA(estado.ultima).then(function (ia) {
          clearTimeout(espera);
          if (ia.ok) return { ia: ia };
          avisoIA = ia.motivo;
          caixa('IA indisponível (' + ia.motivo + '). Lendo pelo celular…', 'info', false);
          return lerNormal(desenhar(r.img, 1800, true)).then(function (t) { return depoisDaLeituraNormal(r, t); });
        });
      }
      return lerNormal(desenhar(r.img, 1800, true)).then(function (t) { return depoisDaLeituraNormal(r, t); });
    }).then(function (limpo) {
      estado.ocupado = false;
      if (foto) URL.revokeObjectURL(foto.url);
      if (limpo && limpo.ia) {   // a IA leu e os cards já foram criados
        caixa('Lido com IA: ' + (limpo.ia.n === 1 ? '1 pedido.' : limpo.ia.n + ' pedidos.') + ' Confira os cards.', 'ok', false);
        return;
      }
      var n = limpo.trim() ? window.appFoto.adicionar([limpo], id) : 0;
      if (n < 0) { caixa('O app ainda está carregando. Tente de novo em instantes.', 'warn', false); return; }
      var pre = avisoIA ? 'IA indisponível (' + avisoIA + '). ' : '';
      caixa(n > 0
        ? pre + 'Cupom lido pelo celular: ' + (n === 1 ? '1 pedido.' : n + ' pedidos.') + ' Confira os cards.' + (avisoIA ? '' : ' Ficou errado? Toque em Ler com IA.')
        : pre + 'Não consegui ler o pedido. Toque em Ler com IA.', n > 0 ? 'ok' : 'warn', true);
    }).catch(function (e) {
      estado.ocupado = false;
      if (!estado.ultima || estado.ultima.id !== id) { caixa('Não consegui abrir essa foto. Tente de novo.', 'warn', false); return; }
      // A leitura normal falhou (ex.: sem internet na 1ª vez): oferece a IA direto.
      caixa(e && e.message === 'sem-tesseract'
        ? 'A leitura normal não carregou (precisa de internet na 1ª vez). Toque em Ler com IA.'
        : 'A leitura normal deu erro. Toque em Ler com IA.', 'warn', true);
    });
  }

  // A parte "leitura normal" do fluxo (tentativa 1, depois mais contraste, depois a foto girada).
  // "foto" = { img, url } da foto aberta; "texto" = o que a 1ª leitura devolveu. Devolve o texto já arrumado.
  // Fica fora da corrente principal para servir tanto ao modo "normal primeiro" quanto à reserva do "IA primeiro".
  function depoisDaLeituraNormal(foto, texto) {
    var limpo = limparCupom(texto), nota = limparCupom.nota;
    // Leu mal (sem nome ou sem endereço)? Tenta de novo com o "limiar" (tira sombra) e fica com a melhor.
    if (nota >= 6 || (nota >= 4 && !/PROGRAMA|CONSUMER/i.test(texto))) return limpo;   // cupom Consumer só dispensa a 2ª tentativa com nota 6+
    caixa('Tentando ler de novo, com mais contraste…', 'info', false);
    return lerNormal(desenhar(foto.img, 1800, 'limiar')).then(function (texto2) {
      var limpo2 = limparCupom(texto2), nota2 = limparCupom.nota;
      var melhor = nota2 > nota ? limpo2 : limpo, notaM = Math.max(nota, nota2);
      if (notaM >= 4) return melhor;
      // Ainda ilegível: a foto pode ter saído DE LADO. Tenta girada 90° e fica com a melhor.
      caixa('Tentando ler de novo, com a foto girada…', 'info', false);
      return lerNormal(desenhar(foto.img, 1800, 'limiar', true)).then(function (texto3) {
        var limpo3 = limparCupom(texto3);
        return limparCupom.nota > notaM ? limpo3 : melhor;
      });
    });
  }


  /* ---------- 7. BOTÕES ---------- */

  function ligar() {
    if (!$('fotoBtn')) return;
    $('fotoBtn').addEventListener('click', function () { acordar(); $('fotoCam').click(); });     // abre a câmera (e acorda o servidor)
    $('galeriaBtn').addEventListener('click', function () { acordar(); $('fotoGal').click(); });  // abre a galeria
    ['fotoCam', 'fotoGal'].forEach(function (id) {
      $(id).addEventListener('change', function (e) {
        var f = e.target.files && e.target.files[0];
        e.target.value = '';          // limpa, para a mesma foto poder ser escolhida de novo
        aoEscolherFoto(f);
      });
    });
    $('fotoIA').addEventListener('click', lerComIA);
    $('fotoX').addEventListener('click', function () { caixa(''); });

    // Acordar o servidor: ao abrir o app, ao voltar para ele e ao tocar em "Sair com entregas".
    acordar();
    document.addEventListener('visibilitychange', function () { if (!document.hidden) acordar(); });
    if ($('saiEntregas')) $('saiEntregas').addEventListener('click', acordar);

    // Chave do Perfil: "IA primeiro" ou "Normal primeiro".
    var opcoes = document.querySelectorAll('#modosLeitura [data-modo]');
    function marcarModo() {
      var atual = modoLeitura();
      Array.prototype.forEach.call(opcoes, function (b) {
        var on = b.getAttribute('data-modo') === atual;
        b.classList.toggle('on', on);
        b.setAttribute('aria-checked', on ? 'true' : 'false');
      });
    }
    Array.prototype.forEach.call(opcoes, function (b) {
      b.addEventListener('click', function () { guardarModo(b.getAttribute('data-modo')); marcarModo(); });
    });
    marcarModo();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ligar);
  else ligar();
})();
