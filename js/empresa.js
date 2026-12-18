/* ============================================================
   empresa.js  —  A interface da conta de EMPRESA (ex.: Paradise Food)
   ------------------------------------------------------------
   Quem entra com uma conta do tipo "empresa" NÃO vê o app do motoboy.
   Vê esta tela, onde a empresa:
     1. escolhe para qual motoboy vai mandar ("Meus motoboys");
     2. cola as mensagens do WhatsApp (o MESMO leitor do app, o parser.js);
     3. confere cada pedido e marca refri, observação, talher e a urgência;
     4. toca em "Enviar" e o lote chega no celular do motoboy;
     5. acompanha o que já foi entregue ("Enviados");
     6. NOVO: abre e fecha o DIA (as entregas do dia), com o relatório no fechamento.

   O auth.js decide qual tela mostrar e chama:
     empresaUI.mostrar()   -> abre esta tela (conta de empresa logada)
     empresaUI.esconder()  -> fecha e esquece tudo (saiu da conta / é motoboy)

   Este arquivo é carregado ANTES do auth.js e usa, só na hora de rodar:
     conta (auth.js)   -> fala com o servidor, já com o "crachá" do login
     parseOrders       -> parser.js
     icones            -> icones.js
   ============================================================ */
var empresaUI = (function () {

  /* ------------------------------------------------------------
     1. PREPARO
     ------------------------------------------------------------ */

  // Gaveta onde o rascunho (pedidos lidos e ainda não enviados) fica guardado neste celular,
  // para não perder tudo se a página recarregar sem querer.
  var CHAVE_RASCUNHO = 'empresa:rascunho';

  // O painel da empresa. É criado aqui (como a "porta" do auth.js), então o index.html quase não muda.
  var painel = document.createElement('section');
  painel.className = 'wrap empresa';
  painel.id = 'empresaApp';
  painel.hidden = true;
  painel.setAttribute('aria-label', 'Painel da empresa');
  document.body.appendChild(painel);

  // Tudo que a tela "sabe" fica aqui dentro (a memória da tela).
  var E = vazio();
  var timerEnviados = null;   // relógio que atualiza a lista "Enviados"
  var contaId = 0;            // contador para dar um número único a cada pedido lido

  function vazio() {
    return {
      iniciado: false,    // já abriu a tela?
      carregou: false,    // a lista "Meus motoboys" já veio do servidor?
      motoboys: [],       // [{ motoboy_id, nome }]
      motoboyId: null,    // para quem vai o lote
      pedidos: [],        // os pedidos lidos, em ordem de entrega (o 1º da lista é a 1ª entrega)
      enviados: [],       // lotes já enviados (vêm do servidor)
      addAberto: false,   // a caixinha "Adicionar motoboy" está aberta?
      emailBusca: '',     // e-mail digitado na caixinha
      achado: null,       // motoboy encontrado pela busca: { motoboy_id, nome }
      texto: '',          // texto colado na caixa grande
      ocupado: false,     // esperando o servidor responder o envio?
      // NOVO (dia da empresa): o dia que está aberto e as contas dele.
      diaCarregou: false, // o servidor já respondeu se tem dia aberto?
      dia: null,          // null = dia fechado; { id, aberto_em } = dia aberto
      parcial: null,      // contas do dia ATÉ AGORA (entregas, recebido, a pagar)
      ultimo: null,       // relatório do último dia fechado (para rever)
      relatorio: null,    // relatório que está aparecendo na tela agora (null = nenhum)
      diaOcupado: false,  // esperando o servidor abrir ou fechar o dia?
      // avisos no celular (notificação com o app fechado).
      //   estado: 'checando' | 'desligado' | 'ligado' | 'bloqueado' (o Android negou) | 'sem-suporte'
      avisos: { estado: 'checando', ocupado: false, msg: '', ok: false }
    };
  }


  /* ------------------------------------------------------------
     2. AJUDANTES
     ------------------------------------------------------------ */

  var $ = function (id) { return document.getElementById(id); };

  // Protege o HTML (troca < > & " ' por códigos seguros). Tudo que vem de fora passa por aqui.
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // "6", "6,50", "6.5" -> número. Texto inválido vira 0.
  function lerDinheiro(txt) {
    var t = String(txt == null ? '' : txt).trim();
    if (t.indexOf(',') >= 0) t = t.replace(/\./g, '').replace(',', '.');
    var n = parseFloat(t);
    return isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
  }

  // 42.5 -> "42,5" (para mostrar dentro do campo). Vazio/nulo -> "".
  function fmtNum(n) {
    return n == null || n === '' ? '' : String(n).replace('.', ',');
  }

  // 750 (centavos) -> "R$ 7,50". Usa só números inteiros até o último momento.
  function reais(centavos) {
    var c = Math.round(centavos || 0);
    var r = Math.floor(c / 100), cc = c % 100;
    return 'R$ ' + r + ',' + (cc < 10 ? '0' : '') + cc;
  }

  // "2026-11-29T15:30:00Z" -> "29/11 12:30" (na hora do celular).
  function quando(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    function dois(n) { return (n < 10 ? '0' : '') + n; }
    return dois(d.getDate()) + '/' + dois(d.getMonth() + 1) + ' ' + dois(d.getHours()) + ':' + dois(d.getMinutes());
  }

  // Fala com o servidor já com o crachá do login. Devolve { status, dados } (nunca dá erro).
  function api(metodo, caminho, corpo) {
    return conta.chamar(metodo, caminho, corpo, conta.token());
  }

  // Traduz a resposta do servidor numa frase para a tela.
  function textoDoErro(r, padrao) {
    if (r.status === 0) return 'Não consegui falar com o servidor. Confira a internet e tente de novo.';
    if (r.status === 401) return 'Sua sessão venceu. Toque em Sair e entre de novo.';
    if (r.status === 403) return 'Esta conta não é de empresa.';
    if (r.status === 413) return 'Lote grande demais. Envie em partes.';
    if (r.status === 422) return 'Confira os campos e tente de novo.';
    if (r.status >= 500) return 'O servidor teve um problema. Tente de novo em instantes.';
    if (r.dados && typeof r.dados.detail === 'string') return r.dados.detail;   // frase pronta do servidor
    return padrao;
  }

  // Mostra (ou esconde, se vazio) a mensagem do topo. tipo: 'warn' (laranja) ou 'ok' (verde).
  function aviso(texto, tipo) {
    var el = $('emp-msg');
    if (!el) return;
    el.className = 'notice ' + (tipo || 'warn');
    el.textContent = texto || '';
    el.hidden = !texto;
    if (texto) el.scrollIntoView({ block: 'nearest' });
  }

  // O nome do motoboy escolhido (para escrever no botão "Enviar para Glauco").
  function nomeDoMotoboy() {
    for (var i = 0; i < E.motoboys.length; i++) {
      if (E.motoboys[i].motoboy_id === E.motoboyId) return E.motoboys[i].nome;
    }
    return '';
  }

  function achar(uid) {
    for (var i = 0; i < E.pedidos.length; i++) if (E.pedidos[i].uid === uid) return i;
    return -1;
  }


  /* ------------------------------------------------------------
     3. RASCUNHO (guardado só neste celular)
     Fica amarrado ao e-mail da conta: outra conta no mesmo celular não vê o rascunho.
     ------------------------------------------------------------ */
  function emailDaConta() {
    var u = conta.usuario() || {};
    return u.email || '';
  }

  function salvarRascunho() {
    try {
      localStorage.setItem(CHAVE_RASCUNHO, JSON.stringify({
        email: emailDaConta(), motoboyId: E.motoboyId, pedidos: E.pedidos, texto: E.texto
      }));
    } catch (e) {}   // celular bloqueando o armazenamento: segue sem rascunho
  }

  function lerRascunho() {
    try {
      var d = JSON.parse(localStorage.getItem(CHAVE_RASCUNHO) || 'null');
      if (!d || d.email !== emailDaConta()) return;
      E.motoboyId = d.motoboyId || null;
      E.pedidos = Array.isArray(d.pedidos) ? d.pedidos : [];
      E.texto = typeof d.texto === 'string' ? d.texto : '';
    } catch (e) {}
  }

  function limparRascunho() {
    try { localStorage.removeItem(CHAVE_RASCUNHO); } catch (e) {}
  }


  /* ------------------------------------------------------------
     4. PEDIDOS
     ------------------------------------------------------------ */

  // Transforma o pedido que o parser leu num pedido "editável" da tela.
  // Os números ficam como TEXTO ("42,5") para dar para digitar à vontade.
  function novoPedido(o) {
    var pay = o.pay || {};
    contaId++;
    return {
      uid: 'p' + Date.now().toString(36) + contaId,
      name: o.name || '',
      bairro: o.bairro || '',
      addr: o.addr || '',
      link: o.link || '',                  // NOVO: link do mapa que veio na mensagem (vai junto para o motoboy)
      tel: o.tel || '',                    // NOVO: telefone do cliente (vai junto para o motoboy)
      forma: pay.kind || 'unknown',        // 'dinheiro' | 'cartao' | 'pix' | 'pago' | 'unknown' | 'none'
      valor: fmtNum(pay.amount),
      troco: fmtNum(pay.trocoPara),
      via: pay.via || '',
      refriTxt: (o.refri || []).join(', '),
      obsTxt: (o.obs || []).join(' · '),
      talher: null,                         // null = não informado | true = com talher | false = sem talher
      urgOrdem: 0,                          // 0 = sem pressa (o motoboy entrega na ordem que quiser) | 1, 2, 3... = urgente, nessa ordem
      date: o.date || '',
      time: o.time || ''
    };
  }

  // O que está faltando conferir neste pedido? (lista de textos; vazia = tudo certo)
  // Endereço NÃO entra aqui: a empresa pode mandar só o nome quando o motoboy já conhece o cliente.
  function problemas(p) {
    var r = [];
    if (!p.name.trim()) r.push('sem nome');
    if (p.forma === 'unknown' || p.forma === 'none') r.push('forma de pagamento');
    else if (p.forma !== 'pago' && !lerDinheiro(p.valor)) r.push('valor');
    return r;
  }

  // Renumera os urgentes sem buracos (1, 2, 3...), mantendo a ordem em que foram marcados.
  // Roda sempre que um urgente é desmarcado ou um pedido sai da lista.
  function renumerarUrgentes() {
    E.pedidos.filter(function (p) { return (p.urgOrdem || 0) > 0; })
      .sort(function (a, b) { return a.urgOrdem - b.urgOrdem; })
      .forEach(function (p, k) { p.urgOrdem = k + 1; });
  }

  // Monta o pedido no formato que o servidor guarda (os mesmos nomes de campo do app do motoboy).
  function paraEnvio(p, i) {
    var troco = lerDinheiro(p.troco);
    var forma = (p.forma === 'none') ? 'unknown' : p.forma;
    return {
      name: p.name.trim(),
      bairro: p.bairro.trim(),
      addr: p.addr.trim(),
      link: (p.link || '').trim(),          // NOVO: o servidor confere (só aceita http/https)
      tel: (p.tel || '').trim(),            // NOVO: o servidor confere (só números e sinais de telefone)
      semEnd: false,
      pay: {
        kind: forma,
        amount: lerDinheiro(p.valor) || null,
        trocoPara: forma === 'dinheiro' && troco ? troco : null,
        via: p.via || ''
      },
      refri: p.refriTxt.split(',').map(function (x) { return x.trim(); }).filter(Boolean),
      obs: p.obsTxt.trim() ? [p.obsTxt.trim()] : [],
      talher: p.talher,
      // Urgência: só quem foi marcado "Urgente" leva ordem (1, 2, 3...). Os outros vão com 0 = sem pressa.
      urgente: (p.urgOrdem || 0) > 0,
      ordem: p.urgOrdem || 0,
      date: p.date,
      time: p.time
    };
  }


  /* ------------------------------------------------------------
     5. DESENHO DA TELA
     ------------------------------------------------------------ */

  // NOVO: bloco "Avisos no celular". Mostra o estado e os botões certos para cada estado.
  function avisosHTML() {
    var A = E.avisos;
    var off = A.ocupado ? ' disabled' : '';
    var h = '<section class="emp-bloco" aria-labelledby="emp-t-av"><h2 id="emp-t-av">Avisos no celular</h2>';

    if (A.estado === 'sem-suporte') {
      h += '<p class="hint">Este navegador não recebe avisos. Abra o MotoGiro pelo Chrome do Android.</p>';
    } else if (A.estado === 'bloqueado') {
      h += '<p class="hint">' + (nativo()
             ? 'Os avisos estão bloqueados neste celular. Nos Ajustes do Android: Apps › MotoGiro › Notificações, permita e volte aqui.'
             : 'Os avisos estão bloqueados neste celular. No Chrome: ⋮ › Configurações › Configurações do site › Notificações, permita este site e volte aqui.') + '</p>' +
           '<button class="b2" type="button" data-emp="avisos-ver"' + off + '>Já permiti, tentar de novo</button>';
    } else if (A.estado === 'ligado') {
      h += '<p class="hint">✓ Avisos ativos neste celular: você é avisado a cada entrega e quando o motoboy está voltando, mesmo com o app fechado.</p>' +
           '<div class="row"><button class="b2" type="button" data-emp="avisos-teste"' + off + '>' + (A.ocupado ? 'Aguarde…' : 'Enviar aviso de teste') + '</button>' +
           '<button class="b2" type="button" data-emp="avisos-desligar"' + off + '>Desativar</button></div>';
    } else if (A.estado === 'checando') {
      h += '<p class="hint">Verificando os avisos…</p>';
    } else {   // 'desligado'
      h += '<p class="hint">Receba um aviso a cada entrega feita e quando o motoboy estiver voltando, mesmo com o app fechado.</p>' +
           '<button class="b1" type="button" data-emp="avisos-ligar"' + off + '>' + (A.ocupado ? 'Ativando…' : 'Ativar avisos') + '</button>';
    }

    // Resultado da última ação (verde = deu certo, laranja = deu problema).
    if (A.msg) h += '<p class="notice ' + (A.ok ? 'ok' : 'warn') + '" role="status">' + esc(A.msg) + '</p>';
    return h + '</section>';
  }

  // Bloco "Enviar para": os motoboys cadastrados + a caixinha de adicionar.
  function motoboysHTML() {
    var h = '<section class="emp-bloco" aria-labelledby="emp-t-mb"><h2 id="emp-t-mb">Enviar para</h2>';

    if (!E.carregou) {
      h += '<p class="hint">Conectando ao servidor… pode levar até 1 minuto na primeira vez.</p>';
    } else if (!E.motoboys.length) {
      h += '<p class="hint">Você ainda não cadastrou nenhum motoboy. Toque em “Adicionar motoboy” e digite o e-mail da conta dele.</p>';
    } else {
      h += '<div class="seg" role="radiogroup" aria-label="Motoboy">';
      E.motoboys.forEach(function (m) {
        h += '<button class="b2" type="button" role="radio" data-emp="mb" data-id="' + m.motoboy_id + '" aria-checked="' +
             (m.motoboy_id === E.motoboyId) + '" aria-pressed="' + (m.motoboy_id === E.motoboyId) + '">' + esc(m.nome) + '</button>';
      });
      h += '</div>';
    }

    if (E.carregou) {
      if (!E.addAberto) {
        h += '<button class="b2 emp-add-btn" type="button" data-emp="add-abrir">' + icones.svg('mais', 20) + '<span>Adicionar motoboy</span></button>';
      } else {
        h += '<div class="emp-add">' +
          '<div class="f"><label class="lab" for="emp-mb-email">E-mail do motoboy</label>' +
          '<input class="in" id="emp-mb-email" type="email" autocomplete="off" autocapitalize="none" spellcheck="false" ' +
          'placeholder="o e-mail da conta dele no MotoGiro" value="' + esc(E.emailBusca) + '" data-emp-email="1"></div>';
        if (E.achado) {
          h += '<div class="notice ok">Encontrei: <b>' + esc(E.achado.nome) + '</b></div>' +
               '<div class="row"><button class="b1" type="button" data-emp="add-ok">Adicionar à minha lista</button>' +
               '<button class="b2" type="button" data-emp="add-fechar">Cancelar</button></div>';
        } else {
          h += '<div class="row"><button class="b1" type="button" data-emp="buscar">Buscar</button>' +
               '<button class="b2" type="button" data-emp="add-fechar">Cancelar</button></div>';
        }
        h += '</div>';
      }
    }
    return h + '</section>';
  }

  // Bloco "Pedidos": caixa de colar + botões.
  function colarHTML() {
    return '<section class="emp-bloco" aria-labelledby="emp-t-pd"><h2 id="emp-t-pd">Pedidos</h2>' +
      '<label class="lab" for="emp-src">Cole as mensagens do WhatsApp</label>' +
      '<textarea class="in emp-src" id="emp-src" spellcheck="false" placeholder="Cole aqui as mensagens do WhatsApp">' + esc(E.texto) + '</textarea>' +
      '<div class="row"><button class="b2" type="button" data-emp="colar">' + icones.svg('prancheta', 20) + '<span>Colar</span></button>' +
      '<button class="b1" type="button" data-emp="ler">Ler pedidos</button></div>' +
      // NOVO: pedido digitado na mão (quando a mensagem não vem no padrão, ou o cliente fez o pedido por fora).
      '<button class="b2 emp-add-btn" type="button" data-emp="manual">' + icones.svg('mais', 20) + '<span>Inserir pedido manualmente</span></button></section>';
  }

  // Um card de pedido, para conferir e marcar.
  function cardHTML(p, i) {
    var id = 'emp-' + p.uid + '-';
    var ruins = problemas(p);
    var urg = (p.urgOrdem || 0) > 0;   // este pedido foi marcado como urgente?

    var formas = [['dinheiro', 'Dinheiro'], ['cartao', 'Cartão'], ['pix', 'Pix'], ['pago', 'Pago']].map(function (f) {
      return '<button class="b2" type="button" data-emp="forma" data-uid="' + p.uid + '" data-v="' + f[0] + '" aria-pressed="' + (p.forma === f[0]) + '">' + f[1] + '</button>';
    }).join('');

    var h = '<article class="card emp-card' + (urg ? ' urg' : '') + '" data-uid="' + p.uid + '">' +
      '<div class="meta emp-meta"><span class="idx">Pedido ' + (i + 1) + '</span>' +
      (ruins.length ? '<span class="chip warn">Conferir: ' + esc(ruins.join(', ')) + '</span>' : '<span class="chip ok">Pronto</span>') +
      '<span class="emp-ord">' +
        // Urgente: toque marca (ganha o próximo número: 1, 2, 3...) e toque de novo desmarca.
        '<button class="emp-urg' + (urg ? ' on' : '') + '" type="button" data-emp="urg" data-uid="' + p.uid + '" aria-pressed="' + urg + '">' +
          (urg ? '<span class="emp-bola">' + p.urgOrdem + '</span>' : '') + '<span>Urgente</span></button>' +
        '<button class="emp-mini" type="button" data-emp="tira" data-uid="' + p.uid + '" aria-label="Tirar este pedido">' + icones.svg('fechar', 18) + '</button>' +
      '</span></div>' +
      '<div class="body">' +
        '<div class="two">' +
          '<div class="f"><label class="lab" for="' + id + 'name">Nome</label><input class="in" id="' + id + 'name" data-campo="name" data-uid="' + p.uid + '" value="' + esc(p.name) + '" autocomplete="off"></div>' +
          '<div class="f"><label class="lab" for="' + id + 'bairro">Bairro</label><input class="in" id="' + id + 'bairro" data-campo="bairro" data-uid="' + p.uid + '" value="' + esc(p.bairro) + '" autocomplete="off"></div>' +
        '</div>' +
        '<div class="f"><label class="lab" for="' + id + 'addr">Endereço (pode deixar em branco se o motoboy já conhece)</label>' +
          '<input class="in ad" id="' + id + 'addr" data-campo="addr" data-uid="' + p.uid + '" value="' + esc(p.addr) + '" placeholder="Rua X, 123" autocomplete="off"></div>' +
        '<div class="f"><span class="lab">Pagamento</span><div class="seg">' + formas + '</div>' +
          '<div class="pay-in">' +
            '<div class="f"><label class="lab" for="' + id + 'valor">Valor (R$)</label><input class="in sm" id="' + id + 'valor" inputmode="decimal" data-campo="valor" data-uid="' + p.uid + '" value="' + esc(p.valor) + '" autocomplete="off"></div>' +
            (p.forma === 'dinheiro'
              ? '<div class="f"><label class="lab" for="' + id + 'troco">Troco pra (R$)</label><input class="in sm" id="' + id + 'troco" inputmode="decimal" data-campo="troco" data-uid="' + p.uid + '" value="' + esc(p.troco) + '" placeholder="opcional" autocomplete="off"></div>'
              : '') +
          '</div></div>' +
        '<div class="f"><label class="lab" for="' + id + 'tel">Telefone do cliente (opcional)</label>' +
          '<input class="in" id="' + id + 'tel" inputmode="tel" data-campo="tel" data-uid="' + p.uid + '" value="' + esc(p.tel) + '" placeholder="(32) 99999-9999" autocomplete="off"></div>' +
        '<div class="f"><label class="lab" for="' + id + 'refriTxt">Refri</label>' +
          '<input class="in refri' + (p.refriTxt.trim() ? ' has' : '') + '" id="' + id + 'refriTxt" data-campo="refriTxt" data-uid="' + p.uid + '" value="' + esc(p.refriTxt) + '" placeholder="sem refri" autocomplete="off"></div>' +
        '<div class="f"><label class="lab" for="' + id + 'obsTxt">Observação</label>' +
          '<input class="in" id="' + id + 'obsTxt" data-campo="obsTxt" data-uid="' + p.uid + '" value="' + esc(p.obsTxt) + '" placeholder="sem observação" autocomplete="off"></div>' +
        '<div class="f"><span class="lab">Talher</span><div class="seg">' +
          '<button class="b2" type="button" data-emp="talher" data-uid="' + p.uid + '" data-v="sim" aria-pressed="' + (p.talher === true) + '">Com talher</button>' +
          '<button class="b2" type="button" data-emp="talher" data-uid="' + p.uid + '" data-v="nao" aria-pressed="' + (p.talher === false) + '">Sem talher</button>' +
        '</div></div>' +
      '</div></article>';
    return h;
  }

  // Redesenha a tela toda. Só é chamado quando algo MUDA DE FORMA (adicionar/tirar/mover pedido,
  // trocar forma de pagamento...), nunca a cada letra digitada. Guarda o campo onde o cursor estava
  // e devolve o cursor para lá depois.
  function desenhar() {
    var ativo = document.activeElement;
    var idAtivo = (ativo && painel.contains(ativo)) ? ativo.id : '';
    var iniSel = null, fimSel = null;
    try { if (idAtivo) { iniSel = ativo.selectionStart; fimSel = ativo.selectionEnd; } } catch (e) {}

    var u = conta.usuario() || {};
    var n = E.pedidos.length;
    var nomeMb = nomeDoMotoboy();

    var h = '<header class="topo emp-topo">' +
        '<div class="saud"><span class="saud-1">Conta de empresa</span><b class="saud-2">' + esc(u.nome || u.email || '') + '</b></div>' +
        '<button class="b2 emp-sair" type="button" data-c="sair">' + icones.svg('sair', 20) + '<span>Sair</span></button>' +
      '</header>' +
      '<div class="notice warn" id="emp-msg" hidden></div>' +
      avisosHTML() +      // botão para ligar os avisos no celular
      '<div id="emp-dia"></div>' +   // NOVO: cartão "Dia de hoje" (desenhado pelo desenharDia)
      motoboysHTML() +
      colarHTML();

    if (n) {
      h += '<div class="rota-h"><div class="rota-tx"><h2 class="rota-t">Pedidos para enviar</h2>' +
           '<p class="rota-sub">' + n + (n === 1 ? ' pedido' : ' pedidos') + ' · marque Urgente só nos que têm pressa (1º, 2º, 3º…)</p></div>' +
           '<button class="icon-btn" type="button" data-emp="limpar" aria-label="Limpar a lista">' + icones.svg('lixeira', 22) + '</button></div>' +
           '<section class="list" aria-label="Pedidos">' + E.pedidos.map(cardHTML).join('') + '</section>' +
           '<div class="emp-enviar"><button class="b1" type="button" data-emp="enviar"' + (E.ocupado ? ' disabled' : '') + '>' +
           (E.ocupado ? 'Enviando… o servidor pode demorar até 1 minuto' :
             (nomeMb ? 'Enviar para ' + esc(nomeMb) + ' (' + n + ')' : 'Escolha o motoboy para enviar')) +
           '</button></div>';
    }

    h += '<section class="emp-bloco" aria-labelledby="emp-t-env"><div class="emp-env-h"><h2 id="emp-t-env">Enviados hoje</h2>' +
         '<button class="link" type="button" data-emp="atualizar">Atualizar</button></div>' +
         '<div id="emp-enviados"></div></section>';

    painel.innerHTML = h;
    desenharDia();        // NOVO
    desenharEnviados();

    if (idAtivo) {
      var el = $(idAtivo);
      if (el) {
        el.focus();
        try { if (iniSel !== null) el.setSelectionRange(iniSel, fimSel); } catch (e) {}
      }
    }
  }

  // Só a lista "Enviados" (separada, para poder atualizar sozinha sem tirar o cursor dos campos).
  function desenharEnviados() {
    var el = $('emp-enviados');
    if (!el) return;
    // NOVO: a lista agora mostra só os lotes do DIA ABERTO (fechou o dia, a lista fica limpa).
    if (!E.enviados.length) {
      el.innerHTML = '<p class="hint">' + (E.diaCarregou && !E.dia ? 'Nenhum dia aberto.' : 'Nada enviado hoje ainda.') + '</p>';
      return;
    }

    el.innerHTML = E.enviados.map(function (l) {
      var total = l.pedidos.length;
      var feitos = l.pedidos.filter(function (p) { return p.entregue; }).length;
      var faltam = total - feitos;
      var estado = faltam === 0 ? 'Tudo entregue' : (l.recebido_em ? 'Faltam ' + faltam : 'Aguardando o motoboy abrir o app');
      // NOVO: gorjetas que o motoboy anotou neste lote (vêm em centavos; 300 = R$ 3,00).
      var gorLote = l.pedidos.reduce(function (a, p) { return a + (p.gorjeta_centavos || 0); }, 0);
      if (gorLote > 0) estado += ' · gorjetas ' + reais(gorLote);
      return '<div class="emp-lote">' +
        '<div class="emp-lote-h"><b>' + esc(quando(l.criado_em)) + ' · ' + esc(l.motoboy_nome) + '</b>' +
        '<span class="chip ' + (faltam === 0 ? 'ok' : 'warn') + '">' + feitos + ' de ' + total + '</span></div>' +
        '<p class="hint">' + esc(estado) + '</p>' +
        '<ul class="emp-lote-ped">' + l.pedidos.map(function (p) {
          return '<li class="' + (p.entregue ? 'feito' : '') + '"><span aria-hidden="true">' + (p.entregue ? '✓' : '○') + '</span> ' +
                 esc(p.name || 'sem nome') +
                 (p.gorjeta_centavos > 0 ? ' <small>+ gorjeta ' + reais(p.gorjeta_centavos) + '</small>' : '') + '</li>';
        }).join('') + '</ul></div>';
    }).join('');
  }


  /* ------------------------------------------------------------
     5b. NOVO: CARTÃO "DIA DE HOJE" E RELATÓRIO
     Fica num pedaço separado (#emp-dia) para a atualização automática
     (a cada 15 s) redesenhar só ele, sem tirar o cursor dos campos.
     ------------------------------------------------------------ */

  // "1 entrega" / "3 entregas"
  function plural(n, um, varios) { return n + ' ' + (n === 1 ? um : varios); }

  function desenharDia() {
    var el = $('emp-dia');
    if (!el) return;
    // Se tem relatório na tela, ele ocupa o lugar do cartão até a pessoa tocar em "Fechar relatório".
    el.innerHTML = E.relatorio ? relatorioHTML(E.relatorio) : cartaoDiaHTML();
  }

  // O cartão do dia (mesmo visual do cartão do app do motoboy).
  function cartaoDiaHTML() {
    if (!E.diaCarregou) {
      return '<div class="dia"><span class="dia-l">Dia de hoje</span><p class="dia-s">Carregando…</p></div>';
    }
    var trava = E.diaOcupado ? ' disabled' : '';

    // Dia FECHADO: botão para abrir (e, se tiver, o link do último relatório).
    if (!E.dia) {
      return '<div class="dia">' +
        '<span class="dia-l">Dia de hoje</span><b class="dia-t">Fechado</b>' +
        '<p class="dia-s">Abra o dia para enviar pedidos. No fim, feche o dia para ver o relatório.</p>' +
        '<button class="dia-btn" type="button" data-emp="dia-abrir"' + trava + '>' + (E.diaOcupado ? 'Abrindo…' : 'Abrir o dia') + '</button>' +
        (E.ultimo ? '<button class="link emp-dia-link" type="button" data-emp="rel-ultimo">Ver relatório do último dia</button>' : '') +
        '</div>';
    }

    // Dia ABERTO: a hora em que abriu, o "a pagar" até agora e o botão de fechar.
    var t = (E.parcial && E.parcial.total) || {};
    var resumo = plural(t.entregas || 0, 'entrega feita', 'entregas feitas') +
                 (t.pendentes ? (t.pendentes === 1 ? ' · falta 1' : ' · faltam ' + t.pendentes) : '') +
                 (t.recebido_total_centavos ? ' · motoboy recebeu ' + reais(t.recebido_total_centavos) : '');
    return '<div class="dia">' +
      '<span class="dia-l">Dia aberto · desde ' + esc(quando(E.dia.aberto_em)) + '</span>' +
      '<b class="dia-valor">' + reais(t.a_pagar_centavos || 0) + '</b>' +
      '<span class="dia-s">a pagar ao motoboy até agora</span>' +
      '<span class="dia-m">' + esc(resumo) + '</span>' +
      '<button class="dia-btn" type="button" data-emp="dia-fechar"' + trava + '>' + (E.diaOcupado ? 'Fechando…' : 'Fechar o dia') + '</button>' +
      '</div>';
  }

  // As contas de um motoboy (ou do total) em linhas: "Dinheiro ...... R$ 42,50".
  function contasHTML(c) {
    var rec = c.recebido || {};
    function linha(rot, val, forte) {
      return '<li class="emp-rel-li' + (forte ? ' forte' : '') + '"><span>' + rot + '</span><b>' + val + '</b></li>';
    }
    return '<ul class="emp-rel-l">' +
      linha('Entregas feitas', String(c.entregas || 0)) +
      linha('Valor das entregas', reais(c.valor_entregas_centavos)) +
      linha('Gorjetas', reais(c.gorjetas_centavos)) +
      linha('A pagar ao motoboy', reais(c.a_pagar_centavos), true) +
      '</ul>' +
      '<p class="emp-rel-sub">O motoboy recebeu dos clientes</p>' +
      '<ul class="emp-rel-l">' +
      linha('Dinheiro', reais(rec.dinheiro)) +
      linha('Cartão', reais(rec.cartao)) +
      linha('Pix', reais(rec.pix)) +
      linha('Total recebido', reais(c.recebido_total_centavos), true) +
      '</ul>';
  }

  // Avisos do relatório: o que ficou pendente ou sem informação (para conferir).
  function alertasHTML(c) {
    var a = [];
    if (c.pendentes) a.push(plural(c.pendentes, 'pedido ficou', 'pedidos ficaram') + ' sem entregar (não entram na conta).');
    if (c.sem_forma_centavos) a.push(reais(c.sem_forma_centavos) + ' em pedidos entregues sem forma de pagamento: confira com o motoboy.');
    if (c.sem_valor) a.push(plural(c.sem_valor, 'entrega chegou', 'entregas chegaram') + ' sem o valor da corrida (app do motoboy desatualizado).');
    return a.map(function (t) { return '<p class="notice warn">' + esc(t) + '</p>'; }).join('');
  }

  // Lista de clientes de um motoboy (fica recolhida; toca para abrir).
  function clientesHTML(m) {
    var nomes = { dinheiro: 'dinheiro', cartao: 'cartão', pix: 'Pix', pago: 'pago' };
    var itens = (m.pedidos || []).map(function (p) {
      var forma = nomes[p.forma] || 'conferir';
      return '<li class="' + (p.entregue ? '' : 'pend') + '"><span>' + (p.entregue ? '✓ ' : '○ ') + esc(p.cliente || 'sem nome') + '</span>' +
             '<small>' + (p.valor_pedido_centavos ? reais(p.valor_pedido_centavos) + ' · ' : '') + forma +
             (p.gorjeta_centavos ? ' · gorjeta ' + reais(p.gorjeta_centavos) : '') + '</small></li>';
    }).join('');
    return '<details class="emp-rel-cli"><summary>Pedidos (' + (m.pedidos || []).length + ')</summary><ul>' + itens + '</ul></details>';
  }

  // O relatório inteiro (aparece ao fechar o dia, ou ao tocar em "Ver relatório do último dia").
  function relatorioHTML(r) {
    var t = r.total || {};
    var mbs = r.motoboys || [];
    var h = '<section class="emp-bloco emp-rel" aria-labelledby="emp-t-rel">' +
      '<div class="emp-env-h"><h2 id="emp-t-rel">Relatório do dia</h2>' +
      '<button class="link" type="button" data-emp="rel-fechar">Fechar</button></div>' +
      '<p class="hint">' + esc(quando(r.aberto_em)) + ' até ' + esc(quando(r.fechado_em)) + ' · ' + plural(r.lotes || 0, 'lote', 'lotes') + '</p>' +
      '<div class="emp-rel-g"><span>A pagar ao motoboy</span><b>' + reais(t.a_pagar_centavos) + '</b></div>' +
      alertasHTML(t);

    if (mbs.length > 1) {
      // Mais de um motoboy: primeiro o TOTAL somado, depois um bloco para cada um.
      h += '<h3 class="emp-rel-h">Total de todos</h3>' + contasHTML(t);
      mbs.forEach(function (m) {
        h += '<h3 class="emp-rel-h">' + esc(m.nome || 'Motoboy') + '</h3>' + contasHTML(m) + clientesHTML(m);
      });
    } else {
      // Um motoboy só (o normal hoje): o total já é dele.
      h += contasHTML(t) + (mbs[0] ? clientesHTML(mbs[0]) : '');
    }
    return h + '</section>';
  }


  /* ------------------------------------------------------------
     6. AÇÕES
     ------------------------------------------------------------ */

  // Traz do servidor a lista "Meus motoboys".
  function carregarMotoboys() {
    return api('GET', '/contatos').then(function (r) {
      if (r.status === 200 && Array.isArray(r.dados)) {
        E.motoboys = r.dados;
        var existe = E.motoboys.some(function (m) { return m.motoboy_id === E.motoboyId; });
        if (!existe) E.motoboyId = E.motoboys.length === 1 ? E.motoboys[0].motoboy_id : null;   // só 1 motoboy: já vem escolhido
        E.carregou = true;
        desenhar();
      } else {
        E.carregou = true;
        desenhar();
        aviso(textoDoErro(r, 'Não consegui carregar sua lista de motoboys.'));
      }
    });
  }

  // NOVO: traz do servidor o DIA (aberto ou não), os lotes do dia e as contas até agora.
  // (Antes vinha só a lista "Enviados"; agora vem tudo numa resposta só.)
  function guardarDia(d) {
    E.diaCarregou = true;
    E.dia = d.dia || null;
    E.enviados = Array.isArray(d.lotes) ? d.lotes : [];
    E.parcial = d.parcial || null;
    E.ultimo = d.ultimo || null;
  }

  function carregarEnviados() {
    return api('GET', '/dia').then(function (r) {
      if (r.status === 200 && r.dados) { guardarDia(r.dados); desenharDia(); desenharEnviados(); }
    });
  }

  // NOVO: abre o dia. Devolve uma promessa com true (abriu) ou false (deu erro).
  function abrirDia() {
    if (E.diaOcupado) return Promise.resolve(false);
    E.diaOcupado = true; desenharDia();
    return api('POST', '/dia/abrir').then(function (r) {
      E.diaOcupado = false;
      if (r.status === 200 && r.dados) {
        guardarDia(r.dados);
        E.relatorio = null;       // abriu um dia novo: tira o relatório antigo da tela
        desenharDia(); desenharEnviados();
        return true;
      }
      desenharDia();
      aviso(textoDoErro(r, 'Não consegui abrir o dia. Tente de novo.'));
      return false;
    });
  }

  // NOVO: fecha o dia e mostra o relatório.
  function fecharDia() {
    if (E.diaOcupado || !E.dia) return;
    var falta = (E.parcial && E.parcial.total && E.parcial.total.pendentes) || 0;
    var pergunta = falta
      ? 'Ainda ' + (falta === 1 ? 'falta 1 entrega' : 'faltam ' + falta + ' entregas') + '. Fechar o dia mesmo assim? Elas aparecem no relatório como pendentes.'
      : 'Fechar o dia agora? A lista de enviados fica limpa e o relatório fica salvo.';
    if (!window.confirm(pergunta)) return;

    E.diaOcupado = true; desenharDia();
    api('POST', '/dia/fechar').then(function (r) {
      E.diaOcupado = false;
      if (r.status === 200 && r.dados && r.dados.resumo) {
        E.relatorio = r.dados.resumo;
        E.ultimo = r.dados.resumo;
        E.dia = null; E.parcial = null; E.enviados = [];
        desenharDia(); desenharEnviados();
        aviso('');
        var el = $('emp-dia'); if (el) try { el.scrollIntoView({ block: 'start' }); } catch (e) {}
        return;
      }
      if (r.status === 409) { carregarEnviados(); aviso('Este dia já tinha sido fechado.'); return; }
      desenharDia();
      aviso(textoDoErro(r, 'Não consegui fechar o dia. Tente de novo.'));
    });
  }

  // "Adicionar motoboy", passo 1: procura pelo e-mail e mostra só o nome.
  function buscar() {
    var email = ($('emp-mb-email').value || '').trim();
    E.emailBusca = email;
    if (!/^\S+@\S+\.\S+$/.test(email)) { aviso('Confira o e-mail do motoboy.'); return; }
    aviso('');
    api('POST', '/contatos/buscar', { email: email }).then(function (r) {
      if (r.status === 200 && r.dados) { E.achado = r.dados; desenhar(); return; }
      if (r.status === 404) { aviso('Não encontramos um motoboy com esse e-mail. Confira se ele criou a conta como motoboy e confirmou o e-mail.'); return; }
      aviso(textoDoErro(r, 'Não consegui buscar agora.'));
    });
  }

  // "Adicionar motoboy", passo 2: a empresa confirmou o nome, então guarda na lista.
  function adicionar() {
    if (!E.achado) return;
    var id = E.achado.motoboy_id;
    api('POST', '/contatos', { motoboy_id: id }).then(function (r) {
      if (r.status === 200) {
        E.motoboyId = id;
        E.addAberto = false; E.achado = null; E.emailBusca = '';
        salvarRascunho();
        carregarMotoboys().then(function () { aviso('Motoboy adicionado.', 'ok'); });
        return;
      }
      aviso(textoDoErro(r, 'Não consegui adicionar o motoboy.'));
    });
  }

  // Lê o texto colado e acrescenta os pedidos à lista.
  function ler() {
    var caixa = $('emp-src');
    var txt = caixa ? caixa.value : E.texto;
    if (!String(txt || '').trim()) { aviso('Cole as mensagens do WhatsApp primeiro.'); return; }
    var r = parseOrders(txt);    // o mesmo leitor do app do motoboy (parser.js)
    if (!r.orders.length) { aviso('Não consegui ler nenhum pedido nesse texto.'); return; }
    r.orders.forEach(function (o) { E.pedidos.push(novoPedido(o)); });
    E.texto = '';
    salvarRascunho();
    desenhar();
    aviso(r.orders.length + (r.orders.length === 1 ? ' pedido lido.' : ' pedidos lidos.') +
          (r.ignored ? ' ' + r.ignored + ' mensagem(ns) não deu para entender.' : '') + ' Confira cada um antes de enviar.', 'ok');
  }

  // NOVO: "Inserir pedido manualmente": acrescenta um card em branco no fim da lista, já com o cursor no nome.
  // O card tem os mesmos campos dos outros (nome, bairro, endereço, pagamento, refri, observação, talher).
  function manual() {
    var p = novoPedido({});
    E.pedidos.push(p);
    salvarRascunho();
    desenhar();
    var campo = $('emp-' + p.uid + '-name');
    if (campo) {
      try { campo.scrollIntoView({ block: 'center' }); } catch (e) {}
      campo.focus();
    }
  }

  // Botão "Colar": lê a área de transferência. Se o celular não deixar, a pessoa cola na caixa.
  function colar() {
    if (!(navigator.clipboard && navigator.clipboard.readText)) {
      aviso('Seu celular não deixou colar sozinho. Segure o dedo na caixa abaixo e toque em Colar.');
      var c = $('emp-src'); if (c) c.focus();
      return;
    }
    navigator.clipboard.readText().then(function (txt) {
      if (!String(txt || '').trim()) { aviso('Não há nada copiado.'); return; }
      var c = $('emp-src'); if (c) c.value = txt;
      E.texto = txt;
      ler();
    }).catch(function () {
      aviso('Não consegui colar sozinho. Segure o dedo na caixa abaixo e toque em Colar.');
      var c = $('emp-src'); if (c) c.focus();
    });
  }

  // Envia o lote para o motoboy escolhido.
  function enviar() {
    if (E.ocupado) return;
    if (!E.motoboyId) { aviso('Escolha para qual motoboy enviar.'); return; }
    if (!E.pedidos.length) { aviso('Leia os pedidos antes de enviar.'); return; }
    var ruins = E.pedidos.filter(function (p) { return problemas(p).length; }).length;
    if (ruins && !window.confirm(ruins + (ruins === 1 ? ' pedido ainda tem' : ' pedidos ainda têm') + ' algo para conferir. Enviar mesmo assim?')) return;

    // NOVO: sem dia aberto, pergunta antes. Se disser sim, abre o dia e já envia.
    if (E.diaCarregou && !E.dia) {
      if (!window.confirm('O dia está fechado. Deseja abrir o dia agora?')) {
        aviso('Para enviar, abra o dia primeiro.');
        return;
      }
      abrirDia().then(function (ok) { if (ok) mandarLote(); });
      return;
    }
    mandarLote();
  }

  // A parte que realmente manda o lote para o servidor (separada para poder vir depois do "abrir o dia").
  function mandarLote() {
    if (E.ocupado) return;
    var nomeMb = nomeDoMotoboy();
    var corpo = { motoboy_id: E.motoboyId, pedidos: E.pedidos.map(paraEnvio) };
    E.ocupado = true;
    desenhar();
    api('POST', '/lotes', corpo).then(function (r) {
      E.ocupado = false;
      if (r.status === 201) {
        var enviados = E.pedidos.length;
        E.pedidos = []; E.texto = '';
        limparRascunho();
        desenhar();
        aviso('Enviado para ' + nomeMb + ': ' + enviados + (enviados === 1 ? ' pedido.' : ' pedidos.'), 'ok');
        carregarEnviados();
        return;
      }
      desenhar();
      aviso(textoDoErro(r, 'Não consegui enviar. Seus pedidos continuam aqui; tente de novo.'));
    });
  }


  /* ------------------------------------------------------------
     6b. AVISOS NO CELULAR (notificação push, funciona com o app fechado)
     Passo a passo de ligar:
       1) o Android pergunta "permitir notificações?"  2) registramos o sw.js (o "plantão")
       3) pedimos a chave pública ao servidor          4) o celular gera a inscrição
       5) entregamos a inscrição ao servidor, que passa a avisar este celular.
     ------------------------------------------------------------ */

  // ---- AVISOS DO APP ANDROID (APK) ----
  // Dentro do app, o aviso vem pelo Firebase (FCM) e o Android mostra com o som do canal.
  // O navegador não usa nada disso: tudo abaixo só roda quando nativo() é verdadeiro.

  // Estamos dentro do app Android do MotoGiro (e não no Chrome)?
  function nativo() {
    var C = window.Capacitor;
    return !!(C && typeof C.isNativePlatform === 'function' && C.isNativePlatform());
  }

  // O "plugin" de avisos que vem dentro do app.
  function PN() {
    var C = window.Capacitor;
    return (C.Plugins && C.Plugins.PushNotifications) || C.registerPlugin('PushNotifications');
  }

  // Os dois canais, cada um com o seu som (arquivos motogiro_*.ogg dentro do app).
  // Os ids PRECISAM ser iguais aos do servidor (push.py, CANAIS). O som de um canal não muda depois de criado:
  // para trocar o som no futuro, crie um id novo (entrega_v2) nos dois lugares.
  function criarCanais() {
    var p = PN();
    return Promise.all([
      p.createChannel({ id: 'entrega_v1', name: 'Pedido entregue', description: 'Aviso a cada entrega feita',
                        sound: 'motogiro_entrega', importance: 5, visibility: 1, vibration: true }),
      p.createChannel({ id: 'voltando_v1', name: 'Motoboy voltando', description: 'Aviso quando o motoboy terminou e está voltando',
                        sound: 'motogiro_voltando', importance: 5, visibility: 1, vibration: true })
    ]);
  }

  var nat = { ouvintes: false, espera: null };   // ouvintes ligados? / quem está esperando o token chegar

  // Quando o app está ABERTO o Android não mostra a notificação sozinho: tocamos o som certo daqui.
  function somComAppAberto(n) {
    try {
      var canal = n && n.data && n.data.canal === 'voltando' ? 'voltando' : 'entrega';
      var a = new Audio('sons/motogiro_' + canal + '.mp3');
      var r = a.play();
      if (r && r.catch) r.catch(function () {});
    } catch (e) { /* sem som, sem problema */ }
  }

  function ligarOuvintesNativos() {
    if (nat.ouvintes) return;
    nat.ouvintes = true;
    var p = PN();
    p.addListener('registration', function (t) {
      if (nat.espera) nat.espera.ok(t.value);
      try { localStorage.setItem('motogiro:fcm', t.value); } catch (e) { /* ok */ }
    });
    p.addListener('registrationError', function (er) {
      if (nat.espera) nat.espera.erro(new Error('O Android não liberou o aviso: ' + ((er && er.error) || 'erro desconhecido')));
    });
    p.addListener('pushNotificationReceived', somComAppAberto);
  }

  // Pede o "endereço" deste celular ao Firebase (o token) e espera ele chegar.
  function obterToken() {
    ligarOuvintesNativos();
    return new Promise(function (ok, erro) {
      var t = setTimeout(function () {
        nat.espera = null;
        erro(new Error('O Android demorou para responder. Confira a internet e tente de novo.'));
      }, 20000);
      nat.espera = {
        ok: function (v) { clearTimeout(t); nat.espera = null; ok(v); },
        erro: function (er) { clearTimeout(t); nat.espera = null; erro(er); }
      };
      PN().register();
    });
  }

  // Entrega o token ao nosso servidor (é por ele que o servidor sabe para onde mandar o aviso).
  function enviarToken(tok) {
    return api('POST', '/push/fcm/inscrever', { token: tok }).then(function (r) {
      if (r.status !== 200) throw new Error(textoDoErro(r, 'O servidor não guardou o aviso deste celular.'));
      try { localStorage.removeItem('motogiro:fcm-off'); } catch (e) { /* ok */ }
    });
  }

  // Ao abrir a tela, dentro do app.
  function verificarNativo() {
    var A = E.avisos;
    A.msg = '';
    var desligouAntes = false;
    try { desligouAntes = localStorage.getItem('motogiro:fcm-off') === '1'; } catch (e) { /* ok */ }
    PN().checkPermissions().then(function (p) {
      if (p.receive === 'denied') { A.estado = 'bloqueado'; return; }
      if (p.receive !== 'granted' || desligouAntes) { A.estado = 'desligado'; return; }
      // Já permitido: recria os canais (se já existem, não muda nada) e RENOVA o token no servidor.
      return criarCanais().then(obterToken).then(enviarToken).then(function () { A.estado = 'ligado'; });
    }).catch(function () {
      A.estado = 'desligado';
    }).then(function () {
      if (E.iniciado) desenhar();
    });
  }

  // Botão "Ativar avisos", dentro do app.
  function ligarNativo() {
    var A = E.avisos;
    if (A.ocupado) return;
    A.ocupado = true; A.msg = ''; desenhar();
    PN().requestPermissions().then(function (p) {
      if (p.receive === 'denied') { A.estado = 'bloqueado'; throw new Error('As notificações foram bloqueadas.'); }
      if (p.receive !== 'granted') throw new Error('Sem a permissão não dá para avisar. Toque em Ativar avisos e escolha Permitir.');
      return criarCanais();
    }).then(obterToken).then(enviarToken).then(function () {
      A.estado = 'ligado'; A.ok = true;
      A.msg = 'Avisos ativados! Toque em “Enviar aviso de teste” para conferir.';
    }).catch(function (e) {
      A.ok = false;
      A.msg = (e && e.message) ? e.message : 'Não consegui ativar os avisos.';
    }).then(function () {
      A.ocupado = false;
      if (E.iniciado) desenhar();
    });
  }

  // Botão "Desativar", dentro do app: tira o token do servidor e lembra que o usuário quis desligar.
  function desligarNativo() {
    var A = E.avisos;
    if (A.ocupado) return;
    A.ocupado = true; A.msg = ''; desenhar();
    var tok = '';
    try { tok = localStorage.getItem('motogiro:fcm') || ''; } catch (e) { /* ok */ }
    var tira = tok ? api('POST', '/push/fcm/desinscrever', { token: tok }) : Promise.resolve();
    tira.then(function () {
      try { localStorage.setItem('motogiro:fcm-off', '1'); localStorage.removeItem('motogiro:fcm'); } catch (e) { /* ok */ }
      A.estado = 'desligado'; A.ok = true; A.msg = 'Avisos desativados neste celular.';
    }).catch(function () {
      A.ok = false; A.msg = 'Não consegui desativar agora. Tente de novo.';
    }).then(function () {
      A.ocupado = false;
      if (E.iniciado) desenhar();
    });
  }

  // Este navegador sabe receber avisos? (Chrome do Android sabe.)
  function suportaAvisos() {
    return ('serviceWorker' in navigator) && ('PushManager' in window) && ('Notification' in window);
  }

  // A chave pública do servidor vem em texto; o navegador quer em bytes.
  function chaveParaBytes(b64) {
    var pad = new Array((4 - b64.length % 4) % 4 + 1).join('=');
    var bin = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  // Registra o sw.js (se já estava registrado, não faz nada) e espera ele ficar pronto.
  function registrarSW() {
    return navigator.serviceWorker.register('sw.js').then(function () { return navigator.serviceWorker.ready; });
  }

  // Entrega ao servidor a inscrição deste celular (o servidor guarda para mandar os avisos).
  function enviarInscricao(sub) {
    return api('POST', '/push/inscrever', sub.toJSON());
  }

  // Ao abrir a tela: descobre em que estado os avisos estão neste celular.
  function verificarAvisos() {
    var A = E.avisos;
    A.msg = '';
    if (nativo()) return verificarNativo();   // dentro do app Android é outro caminho
    if (!suportaAvisos()) { A.estado = 'sem-suporte'; desenhar(); return; }
    if (Notification.permission === 'denied') { A.estado = 'bloqueado'; desenhar(); return; }
    if (Notification.permission !== 'granted') { A.estado = 'desligado'; desenhar(); return; }

    // Já permitido: vê se existe inscrição e RENOVA ela no servidor (cobre troca de conta ou endereço novo).
    registrarSW().then(function (reg) { return reg.pushManager.getSubscription(); }).then(function (sub) {
      if (!sub) { A.estado = 'desligado'; return; }
      A.estado = 'ligado';
      return enviarInscricao(sub);
    }).catch(function () {
      A.estado = 'desligado';
    }).then(function () {
      if (E.iniciado) desenhar();   // se a tela já foi fechada (saiu da conta), não redesenha
    });
  }

  // Botão "Ativar avisos".
  function ligarAvisos() {
    var A = E.avisos;
    if (A.ocupado) return;
    if (nativo()) return ligarNativo();
    if (!suportaAvisos()) { A.estado = 'sem-suporte'; desenhar(); return; }

    // IMPORTANTE: o pedido de permissão precisa sair AQUI, direto do toque, senão o Chrome ignora.
    var pedido = Notification.requestPermission();
    A.ocupado = true; A.msg = ''; desenhar();

    Promise.resolve(pedido).then(function (perm) {
      if (perm === 'denied') { A.estado = 'bloqueado'; throw new Error('As notificações foram bloqueadas.'); }
      if (perm !== 'granted') throw new Error('Sem a permissão não dá para avisar. Toque em Ativar avisos e escolha Permitir.');
      return registrarSW();
    }).then(function (reg) {
      return reg.pushManager.getSubscription().then(function (sub) {
        if (sub) return sub;   // este celular já tinha inscrição: reaproveita
        return api('GET', '/push/chave').then(function (r) {
          if (r.status !== 200 || !r.dados || !r.dados.chave) throw new Error(textoDoErro(r, 'Não consegui a chave de avisos do servidor.'));
          return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: chaveParaBytes(r.dados.chave) });
        });
      });
    }).then(function (sub) {
      return enviarInscricao(sub).then(function (r) {
        if (r.status !== 200) throw new Error(textoDoErro(r, 'O servidor não guardou a inscrição.'));
        A.estado = 'ligado'; A.ok = true;
        A.msg = 'Avisos ativados! Toque em “Enviar aviso de teste” para conferir.';
      });
    }).catch(function (e) {
      A.ok = false;
      A.msg = (e && e.message) ? e.message : 'Não consegui ativar os avisos.';
    }).then(function () {
      A.ocupado = false;
      if (E.iniciado) desenhar();
    });
  }

  // Botão "Desativar": avisa o servidor e cancela a inscrição deste celular.
  function desligarAvisos() {
    var A = E.avisos;
    if (A.ocupado) return;
    if (nativo()) return desligarNativo();
    A.ocupado = true; A.msg = ''; desenhar();
    navigator.serviceWorker.getRegistration('sw.js').then(function (reg) {
      return reg ? reg.pushManager.getSubscription() : null;
    }).then(function (sub) {
      if (!sub) return;
      return api('POST', '/push/desinscrever', { endpoint: sub.endpoint }).then(function () { return sub.unsubscribe(); });
    }).then(function () {
      A.estado = 'desligado'; A.ok = true; A.msg = 'Avisos desativados neste celular.';
    }).catch(function () {
      A.ok = false; A.msg = 'Não consegui desativar agora. Tente de novo.';
    }).then(function () {
      A.ocupado = false;
      if (E.iniciado) desenhar();
    });
  }

  // Botão "Enviar aviso de teste": o servidor manda um aviso de verdade para este celular.
  function testarAvisos() {
    var A = E.avisos;
    if (A.ocupado) return;
    A.ocupado = true; A.msg = ''; desenhar();
    api('POST', '/push/teste').then(function (r) {
      if (r.status === 200 && r.dados && r.dados.enviados > 0) {
        A.ok = true;
        A.msg = 'Aviso de teste enviado. Ele deve aparecer em instantes (feche o app para ver como será).';
      } else if (r.status === 200) {
        A.ok = false;
        // Se o servidor informou o motivo da falha, mostra na tela (ajuda a achar o problema sem abrir os logs).
        var motivo = r.dados && r.dados.erro ? ' Motivo: ' + r.dados.erro : '';
        A.msg = 'O servidor não conseguiu entregar o aviso' +
          (r.dados && r.dados.removidos ? ' (este celular estava inscrito de forma antiga: toque em Desativar e Ativar de novo).' : '.' + (motivo || ' Tente de novo em instantes.'));
      } else {
        A.ok = false;
        A.msg = textoDoErro(r, 'Não consegui enviar o teste.');
      }
    }).then(function () {
      A.ocupado = false;
      if (E.iniciado) desenhar();
    });
  }


  /* ------------------------------------------------------------
     7. EVENTOS (um ouvinte só para a tela inteira)
     ------------------------------------------------------------ */

  // Cliques nos botões (todos têm data-emp="...").
  painel.addEventListener('click', function (e) {
    var b = e.target.closest('[data-emp]');
    if (!b || b.disabled) return;
    var a = b.getAttribute('data-emp');
    var uid = b.getAttribute('data-uid');
    var i = uid ? achar(uid) : -1;

    if (a === 'mb') { E.motoboyId = parseInt(b.getAttribute('data-id'), 10); salvarRascunho(); desenhar(); }
    else if (a === 'add-abrir') { E.addAberto = true; E.achado = null; desenhar(); var m = $('emp-mb-email'); if (m) m.focus(); }
    else if (a === 'add-fechar') { E.addAberto = false; E.achado = null; E.emailBusca = ''; desenhar(); }
    else if (a === 'buscar') buscar();
    else if (a === 'add-ok') adicionar();
    else if (a === 'colar') colar();
    else if (a === 'ler') ler();
    else if (a === 'manual') manual();
    else if (a === 'atualizar') carregarEnviados();
    else if (a === 'enviar') enviar();
    else if (a === 'dia-abrir') abrirDia();                // NOVO: dia da empresa
    else if (a === 'dia-fechar') fecharDia();
    else if (a === 'rel-ultimo') { E.relatorio = E.ultimo; desenharDia(); }
    else if (a === 'rel-fechar') { E.relatorio = null; desenharDia(); }
    else if (a === 'avisos-ligar') ligarAvisos();         // NOVO: avisos no celular
    else if (a === 'avisos-desligar') desligarAvisos();
    else if (a === 'avisos-teste') testarAvisos();
    else if (a === 'avisos-ver') verificarAvisos();
    else if (a === 'limpar') {
      if (window.confirm('Tirar todos os pedidos da lista?')) { E.pedidos = []; limparRascunho(); desenhar(); }
    }
    else if (i >= 0) {
      var p = E.pedidos[i];
      if (a === 'urg') {
        if ((p.urgOrdem || 0) > 0) { p.urgOrdem = 0; renumerarUrgentes(); }          // desmarca e fecha o buraco na numeração
        else p.urgOrdem = E.pedidos.filter(function (x) { return (x.urgOrdem || 0) > 0; }).length + 1;   // vai para o fim da fila de urgentes
      }
      else if (a === 'tira') { E.pedidos.splice(i, 1); renumerarUrgentes(); }
      else if (a === 'forma') {
        p.forma = b.getAttribute('data-v');
        if (p.forma !== 'dinheiro') p.troco = '';   // troco só existe em dinheiro
      }
      else if (a === 'talher') {
        var v = b.getAttribute('data-v') === 'sim';
        p.talher = (p.talher === v) ? null : v;     // tocar de novo no que já está marcado desmarca
      }
      salvarRascunho();
      desenhar();
    }
  });

  // Digitando nos campos: só atualiza a memória (não redesenha, para o cursor não pular).
  painel.addEventListener('input', function (e) {
    var el = e.target;
    if (el.id === 'emp-src') { E.texto = el.value; salvarRascunho(); return; }
    if (el.hasAttribute('data-emp-email')) { E.emailBusca = el.value; return; }
    var campo = el.getAttribute('data-campo');
    if (!campo) return;
    var i = achar(el.getAttribute('data-uid'));
    if (i < 0) return;
    E.pedidos[i][campo] = el.value;
    if (campo === 'refriTxt') el.classList.toggle('has', !!el.value.trim());   // refri preenchido fica colorido
    salvarRascunho();
  });


  /* ------------------------------------------------------------
     8. ABRIR E FECHAR (chamados pelo auth.js)
     ------------------------------------------------------------ */
  function mostrar() {
    if (E.iniciado) return;          // já está aberta
    E.iniciado = true;
    lerRascunho();
    painel.hidden = false;
    window.scrollTo(0, 0);
    desenhar();
    carregarMotoboys();
    carregarEnviados();
    verificarAvisos();   // NOVO: descobre se os avisos já estão ligados neste celular
    // A cada 15 segundos atualiza "Enviados" (só se a tela estiver à vista).
    clearInterval(timerEnviados);
    timerEnviados = setInterval(function () { if (!document.hidden) carregarEnviados(); }, 15000);
  }

  function esconder() {
    clearInterval(timerEnviados);
    painel.hidden = true;
    painel.innerHTML = '';
    E = vazio();                     // esquece tudo (o rascunho continua guardado no celular, amarrado ao e-mail)
  }

  return { mostrar: mostrar, esconder: esconder };

})();
