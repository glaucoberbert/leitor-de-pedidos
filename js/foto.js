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
  function desenhar(img, lado, cinza) {
    var esc = Math.min(1, lado / Math.max(img.naturalWidth, img.naturalHeight));
    var c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * esc);
    c.height = Math.round(img.naturalHeight * esc);
    var g = c.getContext('2d');
    g.drawImage(img, 0, 0, c.width, c.height);
    if (cinza) {
      var d = g.getImageData(0, 0, c.width, c.height), px = d.data;
      for (var i = 0; i < px.length; i += 4) {
        var y = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];   // brilho do ponto
        y = (y - 128) * 1.5 + 128;                                       // aumenta o contraste
        y = y < 0 ? 0 : y > 255 ? 255 : y;
        px[i] = px[i + 1] = px[i + 2] = y;
      }
      g.putImageData(d, 0, 0);
    }
    return c;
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
     O cupom tem muita coisa que não interessa (CNPJ, telefone, subtotal...).
     Aqui tiramos o lixo e montamos o pedido no jeito que o parser.js entende:
       Nome
       Rua, número - Bairro (complemento)
       2 Coca 2L
       Dinheiro R$ 42,50 troco para 50                                   */

  function semAcento(t) { return t.normalize('NFD').replace(/[̀-ͯ]/g, ''); }

  // Linhas que nunca são dado de entrega.
  var LIXO = /\b(CNPJ|CPF|INSCRI|I\.E\.|TELEFONE|FONE|TEL|WHATS\w*|CELULAR|WWW|HTTP\S*|OBRIGAD\w*|VOLTE SEMPRE|DOCUMENTO|CUPOM|SENHA|ATENDENTE|OPERADOR|CAIXA|EMISSAO|DATA|HORA|SUB-?TOTAL|DESCONTO|ACRESCIMO|TAXA|QTD|QTDE|ITENS?|DESCRICAO|VL\.?\s*UNIT\w*|UNIT\w*|PRECO|VIA\s+(DO\s+)?(CLIENTE|ENTREGADOR|COZINHA)|PEDIDO\s*(N|NO|NUMERO|#)\b|COMANDA|MESA)\b/;
  var RUA = /^(R|RUA|AV|AVENIDA|AL|ALAMEDA|TV|TRAVESSA|BECO|ESTRADA|ROD|RODOVIA|PRACA|PCA|LARGO|VILA)\b\.?/;
  var DINHEIRO = /(?:R\$\s*)?(\d{1,4}(?:\.\d{3})*,\d{2}|\d{1,4}\.\d{2})/;

  function limparCupom(texto) {
    var nome = '', end = '', bairro = '', compl = '', forma = '', total = '', troco = '', obs = [], itens = [], soltas = [];

    texto.replace(/\r/g, '').split('\n').forEach(function (bruta) {
      // Limpa a "sujeira" típica da leitura: aspas, barras, tracinhos soltos no começo,
      // e junta valor quebrado ("36, 00" -> "36,00").
      var l = bruta.replace(/[“”"'‘’|_*•«»]+/g, ' ')
                   .replace(/(\d)\s*([.,])\s+(\d{2})\b/g, '$1$2$3')
                   .replace(/\s+/g, ' ').trim()
                   .replace(/^[^A-Za-zÀ-ú0-9(]+/, '');
      // Uma letra perdida antes do rótulo ("E Endereço: ...") também sai.
      if (/^[A-Za-z]\s+(CLIENTE|NOME|ENDERE|END\.|BAIRRO|COMPL|REF|OBS|TROCO|FORMA|PAGAMENTO|TOTAL)/i.test(semAcento(l))) l = l.slice(2);
      if (!l) return;
      var L = semAcento(l).toUpperCase();
      if (/^[-=*.~•:\s]{3,}$/.test(l)) return;                          // linha de tracinhos
      if (/^\(?\d{2}\)?\s*9?\s?\d{4}-?\s?\d{4}$/.test(l)) return;       // só um telefone

      // Campos com rótulo ("Cliente: Fulano"). fim() tira pontinhos e sinais soltos do fim.
      var m;
      function fim(v) { return v.replace(/[\s.=:;,\-–—]+$/, '').trim(); }
      if ((m = L.match(/^(CLIENTE|NOME|DESTINATARIO)\s*:?\s*(.+)$/))) { nome = fim(l.slice(l.length - m[2].length)); return; }
      if ((m = L.match(/^(ENDERECO( DE ENTREGA)?|END\.?|ENTREGA|LOGRADOURO)\s*:\s*(.+)$/))) { end = fim(l.slice(l.length - m[3].length)); return; }
      if ((m = L.match(/^BAIRRO\s*:?\s*(.+)$/))) { bairro = fim(l.slice(l.length - m[1].length)); return; }
      if ((m = L.match(/^(COMPLEMENTO|COMPL\.?|REFERENCIA|REF\.?|PONTO DE REFERENCIA)\s*:?\s*(.+)$/))) { compl = fim(l.slice(l.length - m[2].length)); return; }
      if ((m = L.match(/^(OBS\.?|OBSERVACAO|OBSERVACOES)\s*:?\s*(.+)$/))) { obs.push(fim(l.slice(l.length - m[2].length))); return; }
      var ehTroco = L.match(/TROCO\s*(PARA|P\/|P)?\s*:?\s*(R\$\s*)?([\d.,]+)/);
      if (ehTroco) troco = ehTroco[3];
      if (/\b(FORMA|PAGAMENTO|PGTO|PAGTO)\b/.test(L) || /^(DINHEIRO|CARTAO|CREDITO|DEBITO|PIX|PAGO)\b/.test(L)) {
        if (/PIX/.test(L)) forma = 'Pix';
        else if (/CARTAO|CREDITO|DEBITO|MAQUIN/.test(L)) forma = 'Cartão';
        else if (/DINHEIRO|ESPECIE/.test(L)) forma = 'Dinheiro';
        else if (/\bPAGO\b|ONLINE|IFOOD/.test(L)) forma = 'Pago';
        var vf = l.match(DINHEIRO); if (vf && !total) total = vf[1];   // "Dinheiro R$ 60,00": já pega o valor
        return;
      }
      if (/^(VALOR\s+)?TOTAL\b|^A\s+(PAGAR|RECEBER)|^COBRAR/.test(L)) {
        var v = l.match(DINHEIRO); if (v) total = v[1];
        return;
      }
      if (ehTroco) return;                                               // a linha do troco já foi lida
      if (LIXO.test(L)) return;

      // Item ("1 Coca-Cola 2L ..... 12,00"): tira o preço do fim. A comida o parser ignora sozinho.
      if (/^\d{1,2}\s*(X\s+|UN\s+|\s)/i.test(l)) {
        var item = l.split(',')[0]                                   // item quase nunca tem vírgula: o resto é sujeira
                    .replace(/(\w)-\s+(\w)/g, '$1-$2')                   // "Coca- Cola" -> "Coca-Cola"
                    .replace(/(\s*(R\$\s*)?\d{1,4}[.,]\d{2})+\s*$/, '').trim();
        // tira pedacinhos soltos do fim ("o", "E", "RE"), mas guarda tamanho de bebida ("2L", "600ml")
        var pal = item.split(' ');
        while (pal.length > 2 && pal[pal.length - 1].length <= 2 && !/^\d+(L|ML)$/i.test(pal[pal.length - 1])) pal.pop();
        item = pal.join(' ');
        if (/[A-Za-zÀ-ú]{2,}/.test(item)) itens.push(item);
        return;
      }
      if (RUA.test(L) && !end) { end = fim(l); return; }
      soltas.push(l);
    });

    // Monta o pedido.
    var linhas = [];
    if (nome) linhas.push(nome);
    if (end) linhas.push(end + (bairro ? ' - ' + bairro : ''));
    else if (bairro) linhas.push(bairro);
    if (compl) obs.unshift(compl);           // complemento vira observação ("Obs: Apto 302")
    linhas = linhas.concat(itens);
    var pag = (forma && forma !== 'Pago' ? forma + ' ' : forma === 'Pago' ? 'Pago' : '') +
              (forma !== 'Pago' && total ? 'R$ ' + total : '') +
              (forma === 'Dinheiro' && troco ? ' troco para ' + troco : '');
    if (pag.trim()) linhas.push(pag.trim());
    obs.forEach(function (o) { linhas.push('Obs: ' + o); });

    // Sem o nome com rótulo, o cupom é de um jeito que a gente não conhece:
    // devolve também as linhas soltas para o parser tentar achar o nome sozinho.
    if (!nome) linhas = soltas.concat(linhas);
    return linhas.join('\n');
  }
  window.limparCupom = limparCupom;   // (fica visível para testar no console)


  /* ---------- 5. LER COM IA (servidor + Gemini) ---------- */

  function lerComIA() {
    if (estado.ocupado || !estado.ultima) return;
    var token = window.conta && conta.token();
    if (!token) { caixa('Entre na sua conta para usar a leitura com IA.', 'warn', true); return; }
    estado.ocupado = true;
    caixa('Lendo com IA… (pode levar uns segundos)', 'info', true);
    var foto = estado.ultima;
    conta.chamar('POST', '/ler-foto', { imagem_base64: foto.jpeg, tipo: 'image/jpeg' }, token).then(function (r) {
      estado.ocupado = false;
      if (r.status === 200 && r.dados) {
        var texto = (r.dados.texto || '').trim();
        if (!texto) { caixa('A IA não achou um pedido nessa foto. Tente outra foto, mais de perto.', 'warn', false); return; }
        // A IA separa vários pedidos da mesma foto com uma linha "---".
        var blocos = texto.split(/\n\s*-{3,}\s*\n?/);
        var n = window.appFoto.adicionar(blocos, foto.id);
        caixa(n > 0 ? 'Lido com IA: ' + (n === 1 ? '1 pedido.' : n + ' pedidos.') + ' Confira os cards.' : 'A IA leu, mas não consegui montar o pedido. Use o + para inserir à mão.', n > 0 ? 'ok' : 'warn', false);
        return;
      }
      var msg = (r.dados && typeof r.dados.detail === 'string') ? r.dados.detail
              : r.status === 0 ? 'Sem internet agora. Tente de novo.' : 'A IA não respondeu. Tente de novo.';
      caixa(msg, 'warn', true);
    });
  }


  /* ---------- 6. O FLUXO DE UMA FOTO ---------- */

  function aoEscolherFoto(arquivo) {
    if (!arquivo || estado.ocupado) return;
    if (!window.appFoto) return;
    estado.ocupado = true;
    var id = ++estado.contador;
    caixa('Abrindo a foto…', 'info', false);

    abrirImagem(arquivo).then(function (r) {
      // Versão pequena (JPEG) guardada para o "Ler com IA"; versão cinza maior para a leitura normal.
      var jpeg = desenhar(r.img, 1280, false).toDataURL('image/jpeg', 0.75).split(',')[1];
      var cinza = desenhar(r.img, 1800, true);
      URL.revokeObjectURL(r.url);
      estado.ultima = { id: id, jpeg: jpeg };
      return lerNormal(cinza);
    }).then(function (texto) {
      estado.ocupado = false;
      var limpo = limparCupom(texto);
      var n = limpo.trim() ? window.appFoto.adicionar([limpo], id) : 0;
      if (n < 0) { caixa('O app ainda está carregando. Tente de novo em instantes.', 'warn', false); return; }
      caixa(n > 0
        ? 'Cupom lido: ' + (n === 1 ? '1 pedido.' : n + ' pedidos.') + ' Ficou errado? Toque em Ler com IA.'
        : 'Não consegui ler o pedido. Toque em Ler com IA.', n > 0 ? 'ok' : 'warn', true);
    }).catch(function (e) {
      estado.ocupado = false;
      if (!estado.ultima || estado.ultima.id !== id) { caixa('Não consegui abrir essa foto. Tente de novo.', 'warn', false); return; }
      // A leitura normal falhou (ex.: sem internet na 1ª vez): oferece a IA direto.
      caixa(e && e.message === 'sem-tesseract'
        ? 'A leitura normal não carregou (precisa de internet na 1ª vez). Toque em Ler com IA.'
        : 'A leitura normal deu erro. Toque em Ler com IA.', 'warn', true);
    });
  }


  /* ---------- 7. BOTÕES ---------- */

  function ligar() {
    if (!$('fotoBtn')) return;
    $('fotoBtn').addEventListener('click', function () { $('fotoCam').click(); });     // abre a câmera
    $('galeriaBtn').addEventListener('click', function () { $('fotoGal').click(); });  // abre a galeria
    ['fotoCam', 'fotoGal'].forEach(function (id) {
      $(id).addEventListener('change', function (e) {
        var f = e.target.files && e.target.files[0];
        e.target.value = '';          // limpa, para a mesma foto poder ser escolhida de novo
        aoEscolherFoto(f);
      });
    });
    $('fotoIA').addEventListener('click', lerComIA);
    $('fotoX').addEventListener('click', function () { caixa(''); });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ligar);
  else ligar();
})();
