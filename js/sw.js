/* ============================================================
   sw.js — "service worker" do MotoGiro (só para os AVISOS no celular)
   ------------------------------------------------------------
   Um service worker é um pedacinho de código que o Android mantém "de plantão"
   MESMO COM O APP FECHADO. Quando o servidor manda um aviso, o Android acorda este
   arquivo e ele mostra a notificação (como a do iFood ou do WhatsApp).

   Ele NÃO guarda páginas em cache e NÃO mexe no funcionamento do app:
   só recebe aviso e abre o app quando você toca na notificação.

   IMPORTANTE: este arquivo tem que ficar na RAIZ do site (junto do index.html),
   senão ele não "enxerga" o app.
   ============================================================ */

// Quando uma versão nova deste arquivo chega, ela assume na hora (sem esperar fechar o app).
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });

// CHEGOU UM AVISO do servidor.
self.addEventListener('push', function (e) {
  // O servidor manda um texto JSON: { titulo, corpo, tag }. Se vier vazio ou estranho, usamos um texto padrão.
  var d = {};
  try { d = e.data ? e.data.json() : {}; } catch (erro) { d = {}; }

  var titulo = d.titulo || 'MotoGiro';
  var opcoes = {
    body: d.corpo || '',
    icon: 'icons/icon-192.png',     // ícone grande da notificação
    badge: 'icons/icon-192.png',    // ícone pequeno da barra de cima
    tag: d.tag || 'motogiro',       // avisos com a mesma "tag" se substituem (não enche a tela)
    renotify: true,                 // mesmo substituindo, apita de novo
    vibrate: [200, 100, 200],
    data: { url: './index.html' }
  };

  // waitUntil: o Android só "dorme" de novo depois que a notificação foi mostrada.
  // (O Chrome EXIGE mostrar uma notificação a cada aviso recebido.)
  e.waitUntil(self.registration.showNotification(titulo, opcoes));
});

// TOCOU NA NOTIFICAÇÃO: fecha ela e abre o app (ou traz para a frente, se já estiver aberto).
self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  var destino = new URL((e.notification.data && e.notification.data.url) || './index.html', self.registration.scope).href;

  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (janelas) {
      for (var i = 0; i < janelas.length; i++) {
        // Já tem uma janela do app aberta? Só traz para a frente.
        if (janelas[i].url.indexOf(self.registration.scope) === 0 && 'focus' in janelas[i]) return janelas[i].focus();
      }
      return self.clients.openWindow(destino);   // não tinha: abre o app
    })
  );
});
