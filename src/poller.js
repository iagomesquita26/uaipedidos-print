'use strict';
/*
 * poller.js
 * O cérebro do programa. De tempos em tempos pergunta ao UaiPedidos se há pedidos
 * abertos, avisa quando chega um novo (som) e imprime os que estão "em preparo" e
 * ainda não foram impressos. Espelha a lógica do painel:
 *   - fila de um pedido por vez;
 *   - trava anti duplicidade no servidor (marcar_impresso) antes de imprimir;
 *   - as duas vias de um mesmo pedido saem juntas, num papel só.
 * A diferença é que aqui nada depende de navegador aberto.
 *
 * Controle remoto (store.getControle()): se "bloqueado", para tudo e se comporta
 * como desconectado (o navegador volta a assumir). Se "pausar", comporta como se
 * o lojista tivesse pausado no proprio PC.
 */
const api = require('./api');
const render = require('./render');
const printer = require('./printer');
const escpos = require('./escpos');
const store = require('./store');
const alertas = require('./alertas');

// Atualiza as preferências da loja a cada 1 min. Desde a 1.1.0 as vias vem so do
// painel, entao uma troca la precisa chegar rapido aqui.
const CACHE_PREFS_MS = 60 * 1000;
const PREFS_FRESCAS_MS = 5 * 1000; // 1.2.0: antes de imprimir, preferencias com no maximo 5s

function criarPoller({ onLog = () => {}, onStatus = () => {}, onAlertas = () => {} } = {}) {
  let timer = null;
  let rodando = false;      // um tick por vez
  let primeiraVolta = true; // não avisa/soa pedidos que já existiam ao ligar
  let prefs = null;         // resposta de /api/estab/me (cfg + dados da loja)
  let prefsTs = 0;
  let conectado = false;
  let ultimoErro = '';

  // Avisos de pedido novo (1.1.0). Mesma regra do painel (pedidos-motor.js):
  // pedido novo = id acima do ultimo visto, menos os recebidos com a loja fechada,
  // os agendados (esses avisam quando a hora chega, pelo "despertar") e os lancados
  // pela propria loja no painel. O alarme vale enquanto o pedido espera aceite.
  let alertaUltimoId = -1;          // -1 = ainda nao leu (primeira volta so memoriza)
  const despertados = new Set();    // agendados que ja avisaram
  let alertaLoja = null;            // base|email da loja dos avisos (trocou = recomeca)
  let alertaRelembrar = false;      // proxima "primeira volta" repete o lembrete de pendentes
  let alertaParadoDesde = 0;        // avisos parados por falta de acesso desde (epoch ms)
  let geracao = 0;                  // muda no logout e na troca de loja: volta antiga nao avisa depois
  const PARADO_RECOMECA_MS = 10 * 60 * 1000; // parado mais que isso: recomeca so memorizando

  // Espera crescente quando o login falha (senha trocada/expirada). Em vez de
  // martelar o servidor a cada 5s de forma muda, espera 15s, 30s, 60s... ate 5 min,
  // e avisa uma vez de forma clara que a senha mudou e e preciso entrar de novo.
  let backoffAuth = 0;      // nivel atual da espera (0 = sem espera)
  let proximaAuthTs = 0;    // so tenta logar de novo depois deste instante (epoch ms)
  let avisouSenha = false;  // ja avisou "senha mudou" nesta sequencia de falhas

  const fila = [];          // pedidos aguardando impressão (det)
  const naFila = new Set(); // ids já enfileirados, para não duplicar
  let ocupado = false;

  // Esvazia a fila local. Usado ao pausar/bloquear: assim "desconectado" significa
  // de verdade que nao estamos segurando nenhum pedido. Na proxima volta sem bloqueio,
  // o tick reescaneia os pedidos em preparo ainda nao impressos e reenfileira.
  function limparFila() { fila.length = 0; naFila.clear(); }

  // Se o cupom cair no modo de reserva, aparece no log (e chega ao suporte).
  try { render.definirAvisoFalha(msg => onLog('aviso', msg, { tipo: 'impressao' })); } catch (e) {}

  // Preferencias de impressao resolvidas da loja (largura, fonte, margens).
  function prefsImpressao() {
    try { return render.normalizarCfg(prefs || {}); } catch (e) { return null; }
  }

  function status() {
    const ctrl = store.getControle();
    return {
      // sob bloqueio, reportamos desconectado para o navegador voltar a assumir
      conectado: ctrl.bloqueado ? false : conectado,
      pausado: !!store.getConfig().pausado,
      bloqueado: !!ctrl.bloqueado,
      pausadoRemoto: !!ctrl.pausar,
      // true enquanto o login esta falhando (senha trocada/expirada): a janela mostra
      // um aviso fixo ate o lojista entrar de novo.
      precisaLogin: !!avisouSenha,
      versaoRecomendada: ctrl.versao_recomendada || '',
      loja: prefs && (prefs.nome || (prefs.estabelecimento && prefs.estabelecimento.nome)) || '',
      viasLoja: escolhaVias(),
      fila: fila.length,
      ultimoErro,
    };
  }
  function emitirStatus() { onStatus(status()); }

  // Senha trocada ou acesso expirado: limpa o token e espera cada vez mais antes de
  // tentar de novo (15s, 30s, 60s, 120s... ate 5 min). Avisa uma vez.
  function falhaDeLogin() {
    store.limparToken();
    backoffAuth = Math.min(backoffAuth + 1, 5);
    const esperaMs = Math.min(15000 * Math.pow(2, backoffAuth - 1), 5 * 60 * 1000);
    proximaAuthTs = Date.now() + esperaMs;
    if (!avisouSenha) {
      avisouSenha = true;
      onLog('erro', 'Sua senha mudou ou o acesso expirou. Abra as configurações e entre de novo com e-mail e senha. (nova tentativa em ' + Math.round(esperaMs / 1000) + 's)', { tipo: 'conexao', nivel: 'erro' });
    }
  }
  function loginOk() { backoffAuth = 0; proximaAuthTs = 0; avisouSenha = false; }

  // Sem acesso a loja (bloqueio, senha, logout): o alarme para, porque nao da mais
  // para saber se o pedido foi aceito. Parado por muito tempo, recomeca do zero.
  function avisosParados() {
    if (!alertaParadoDesde) alertaParadoDesde = Date.now();
    avisar({ ativo: false, suspender: true }); // o alarme volta se o pedido ainda esperar
  }

  // Garante um token válido. Faz login com email/senha guardados se preciso.
  async function garantirToken() {
    let token = store.getToken();
    if (token) return token;
    const cfg = store.getConfig();
    const senha = store.getSenha();
    if (!cfg.email || !senha) throw new api.ApiError('Configure o e-mail e a senha da loja', 401);
    onLog('info', 'Entrando na conta da loja...');
    token = await api.login(cfg.base, cfg.email, senha);
    store.setToken(token);
    onLog('ok', 'Conectado ao UaiPedidos.');
    return token;
  }

  // Busca (com cache) as preferências e os dados da loja.
  async function pegarPrefs(base, token, forcar, timeoutMs) {
    if (!forcar && prefs && (Date.now() - prefsTs) < CACHE_PREFS_MS) return prefs;
    const g = geracao;
    try { render.definirBase(base); } catch (e) {}
    try {
      const j = await api.me(base, token, timeoutMs);
      // o endpoint pode devolver a loja direto ou dentro de uma chave
      const novo = j && (j.estabelecimento || j.loja || j);
      // Logout ou troca de loja durante a busca: descarta a resposta da loja antiga.
      if (g !== geracao) return prefs || {};
      // Resposta sem cara de loja (ex.: pagina de erro): fica com o ultimo ajuste conhecido.
      if (!novo || typeof novo !== 'object' || (novo.id == null && novo.imp_largura == null)) throw new Error('resposta invalida');
      prefs = novo;
      prefsTs = Date.now();
      try { store.setViasLoja(prefs.impressao_vias); } catch (e) {}
      try { store.setPrefsGuardadas(prefs); } catch (e) {}
    } catch (e) {
      // 1.4.0: sem resposta logo ao abrir, usa o ultimo ajuste guardado no disco
      // (cupom montado, margens...) em vez do cupom de sempre.
      if (!prefs) { try { prefs = store.getPrefsGuardadas(); } catch (e2) { prefs = null; } }
      if (!prefs) prefs = {}; // segue com padrões
      onLog('aviso', 'Não consegui ler as preferências da loja agora, usando o último ajuste conhecido.');
    }
    return prefs;
  }

  // 1.2.0: as margens valem na hora de imprimir. Busca as preferencias de novo se
  // ja tem mais de alguns segundos (falhou: segue com o ultimo ajuste conhecido).
  // So nas lojas com a 1.2.0 liberada (o servidor manda loja_aberta); nas outras
  // segue o cache de sempre. Espera no maximo 5s e, se falhar, nao tenta de novo
  // por 1 min: internet lenta nao pode segurar a fila de pedidos.
  let prefsFalhaTs = 0;
  async function prefsFrescas(base, token) {
    const v120 = store.getControle().loja_aberta !== null;
    const velhas = !prefs || (Date.now() - prefsTs) > PREFS_FRESCAS_MS;
    if (prefs && (Date.now() - prefsFalhaTs) < 60 * 1000) return prefs; // falhou ha pouco: usa o ultimo ajuste
    const forcar = v120 && velhas;
    const antes = prefsTs;
    try { await pegarPrefs(base, token, forcar, 5000); } catch (e) {}
    if (prefsTs === antes && (Date.now() - prefsTs) >= CACHE_PREFS_MS) prefsFalhaTs = Date.now();
    return prefs || {};
  }
  // Preferencias como vao para o papel deste computador. Margem lateral negativa
  // so vale com a caixa "Usar a mesma margem do botao Imprimir" ligada para ele;
  // sem a caixa, vale 0. Devolve tambem o resumo que vai para o historico.
  function prefsDoPapel() {
    const p = Object.assign({}, prefs || {});
    const margemImpressora = !!store.getControle().margem_impressora;
    if (!margemImpressora) {
      ['imp_margem_esq', 'imp_margem_dir', 'margem_esq', 'margem_dir'].forEach(k => { if (Number(p[k]) < 0) p[k] = 0; });
    }
    const n = render.normalizarCfg(p) || {};
    return {
      p, margemImpressora, largura: n.largura,
      dados: { largura: n.largura, margem_esq: n.margem_esq, margem_dir: n.margem_dir,
               margem_impressora: margemImpressora, margem_tipo: margemImpressora ? 'impressora' : 'zero' },
    };
  }

  // Quais vias imprimir: desde a 1.1.0 so o painel decide (aba Impressao), igual a
  // impressao pelo navegador. Se o servidor nao respondeu ainda, usa a ultima
  // escolha conhecida da loja, guardada no disco.
  function escolhaVias() {
    const ok = v => (v === 'cozinha' || v === 'motoboy' || v === 'ambas') ? v : '';
    const v = prefs && ok(prefs.impressao_vias || (prefs.automacoes && prefs.automacoes.impressao_vias));
    if (v) return v;
    try { const g = ok(store.getEstado().viasLoja); if (g) return g; } catch (e) {}
    return 'cozinha';
  }

  // Coloca um pedido na fila de impressão (sem duplicar).
  function enfileirar(det) {
    const id = Number(det.pedido.id);
    if (naFila.has(id) || store.jaProcessado(id)) return;
    naFila.add(id);
    fila.push(det);
    emitirStatus();
    processarFila();
  }

  // Processa a fila, um pedido por vez.
  async function processarFila() {
    if (ocupado) return;
    const ctrl = store.getControle();
    // Bloqueio/pausa (do usuario ou remota): nao imprime e nao "assume" o pedido
    // (nao chama marcar_impresso), deixando o navegador cuidar. Esvazia a fila para
    // nao deixar pedidos presos aqui enquanto o navegador reassume.
    if (store.getConfig().pausado || ctrl.pausar || ctrl.bloqueado) { limparFila(); return; }
    const det = fila.shift();
    if (!det) return;
    ocupado = true;
    const id = Number(det.pedido.id);
    const numero = det.pedido.numero || id;
    try {
      const cfg = store.getConfig();
      const token = await garantirToken();
      // Margens da hora (1.2.0) antes de assumir o pedido: se demorar, o pedido ainda e de ninguem.
      await prefsFrescas(cfg.base, token);
      // Trava no servidor: só imprime quem vence a corrida.
      const r = await api.marcarImpresso(cfg.base, token, id);
      if (!r || !r.imprimir) {
        onLog('info', 'Pedido #' + numero + ' já foi impresso em outro ponto, ignorando.');
        store.marcarProcessado(id);
      } else {
        const escolha = escolhaVias();
        const papel = prefsDoPapel();
        const html = render.montarDocumento(det, papel.p, papel.p, escolha);
        if (!html) { onLog('aviso', 'Pedido #' + numero + ' sem vias para imprimir.'); }
        else {
          onLog('info', 'Imprimindo o pedido #' + numero + '...', { tipo: 'impressao', pedido: numero, impressora: cfg.impressora });
          await imprimirComTentativas(html, cfg.impressora, cfg.copiasCozinha, papel.largura, papel.margemImpressora, { det, escolha, papel });
          onLog('ok', 'Pedido #' + numero + ' enviado para a impressora.', { tipo: 'impressao', pedido: numero, impressora: cfg.impressora, dados: papel.dados });
        }
        store.marcarProcessado(id);
      }
    } catch (e) {
      ultimoErro = e.message || String(e);
      if (e.status === 401) { store.limparToken(); conectado = false; }
      onLog('erro', 'Falha no pedido #' + numero + ': ' + ultimoErro + ' (se o cupom nao saiu, reimprima pelo painel).', { tipo: 'impressao', nivel: 'erro', pedido: numero, dados: { erro: ultimoErro } });
      // não marca como processado: tenta de novo na próxima volta, a menos que
      // o servidor já tenha carimbado (então marcar_impresso devolverá imprimir=false).
    } finally {
      naFila.delete(id);
      ocupado = false;
      emitirStatus();
      if (fila.length) processarFila();
    }
  }

  // 1.3.0, modo Direto: com a chave do computador ligada (ou num teste pedido no
  // modo Direto), o cupom vai em ESC/POS, uma tentativa so. Se falhar por qualquer
  // motivo, avisa e imprime na hora pelo modo Normal, igual a sempre: o pedido
  // nunca fica sem sair. "direto" = { det, escolha, papel, modo? }.
  // Depois de 2 falhas seguidas na mesma impressora, o Direto fica de lado ate o
  // programa reabrir (sem esperar o Windows a cada pedido). O teste forcado sempre tenta.
  const falhasDireto = {};
  async function tentarDireto(impressora, copias, direto) {
    const forcado = !!(direto && direto.modo);
    const querDireto = direto && (forcado ? direto.modo === 'direto' : !!store.getControle().modo_direto);
    if (!querDireto) return false;
    const chave = String(impressora || '');
    if (!forcado && (falhasDireto[chave] || 0) >= 2) {
      if (direto.papel.dados) { direto.papel.dados.modo = 'normal'; direto.papel.dados.direto_falhou = 'Direto parado apos 2 falhas'; }
      return false;
    }
    const numero = direto.det && direto.det.pedido ? (direto.det.pedido.numero || direto.det.pedido.id) : undefined;
    try {
      const vias = render.montarVias(direto.det, direto.papel.p, direto.papel.p, direto.escolha);
      const n = render.normalizarCfg(direto.papel.p) || {};
      const opcoes = escpos.opcoesDoCfg(n);
      // 1.4.0: letras por linha escolhidas no teste (sem escolha: pela largura do papel)
      const cols = store.getControle().colunas_direto;
      if (cols) opcoes.colunas = cols;
      if (direto.regua) opcoes.regua = true;
      const bytes = escpos.montarBytes(vias, opcoes);
      await printer.imprimirRaw(bytes, { deviceName: impressora, copies: copias, onLog: onLog });
      if (direto.papel.dados) {
        direto.papel.dados.modo = 'direto';
        if (opcoes.corteVias === 'parcial') direto.papel.dados.corte_parcial = true;
      }
      falhasDireto[chave] = 0;   // um Teste Direto que deu certo tambem destrava
      return true;
    } catch (e) {
      const erro = e.message || String(e);
      direto.falhou = erro;
      if (direto.papel.dados) { direto.papel.dados.modo = 'normal'; direto.papel.dados.direto_falhou = erro; }
      let parou = false;
      if (!forcado) { falhasDireto[chave] = (falhasDireto[chave] || 0) + 1; parou = falhasDireto[chave] >= 2; }
      onLog('aviso', 'O modo Direto nao funcionou nesta impressora (' + erro + '). Imprimindo no modo Normal.'
        + (parou ? ' Depois de 2 falhas seguidas, este computador usa o modo Normal ate o programa ser reaberto.' : ''),
        { tipo: 'impressao', nivel: 'aviso', pedido: numero, impressora: impressora, dados: { modo_direto_falhou: erro, direto_parado: parou || undefined } });
      return false;
    }
  }

  async function imprimirComTentativas(html, impressora, copias, larguraMm, margemImpressora, direto) {
    if (await tentarDireto(impressora, copias, direto)) return;
    let ultima = null;
    for (let i = 0; i < 3; i++) {
      try { await printer.imprimirHtml(html, { deviceName: impressora, copies: copias, larguraMm: larguraMm, margemImpressora: !!margemImpressora, onLog: onLog }); return; }
      catch (e) { ultima = e; await new Promise(r => setTimeout(r, 1500)); }
    }
    throw ultima || new Error('Não foi possível imprimir');
  }

  // Uma volta do laço.
  async function tick() {
    if (rodando) return;
    rodando = true;
    const g = geracao;
    try {
      const cfg = store.getConfig();
      const ctrl = store.getControle();
      // Bloqueio remoto, pausa do usuario ou pausa remota: nao busca nem imprime
      // pedidos. Reporta desconectado para o navegador voltar a assumir.
      if (cfg.pausado || ctrl.pausar || ctrl.bloqueado) {
        conectado = false; ultimoErro = ''; limparFila();
        // Impressao pausada nao cala o aviso de pedido novo (a loja ainda precisa
        // aceitar). So o bloqueio do suporte desliga tudo neste PC.
        if (ctrl.bloqueado || (proximaAuthTs && Date.now() < proximaAuthTs)) avisosParados();
        else {
          try {
            const token = await garantirToken();
            await pegarPrefs(cfg.base, token, false);
            const l = await api.listaAbertos(cfg.base, token, 2);
            loginOk();
            await verificarAlertas(cfg, token, (l && l.pedidos) || [], g);
          } catch (e) {
            if (g !== geracao) return; // volta antiga: logout ou outra loja no meio
            if (e && e.status === 401) { falhaDeLogin(); avisosParados(); }
            else if (!alertaParadoDesde) alertaParadoDesde = Date.now(); // sem internet: so marca
          }
        }
        emitirStatus(); return;
      }
      // Espera crescente apos falha de login: nao tenta de novo antes da hora.
      if (proximaAuthTs && Date.now() < proximaAuthTs) { conectado = false; avisosParados(); emitirStatus(); return; }
      const token = await garantirToken();
      await pegarPrefs(cfg.base, token, false);

      const lista = await api.listaAbertos(cfg.base, token, 2);
      if (g !== geracao) return; // saiu ou trocou de loja enquanto esperava
      conectado = true; ultimoErro = '';
      loginOk(); // login e lista ok: zera a espera
      const pedidos = (lista && lista.pedidos) || [];
      const maxId = pedidos.reduce((m, p) => Math.max(m, Number(p.id) || 0), 0);

      if (maxId > 0) store.setLastSeen(maxId);
      primeiraVolta = false;

      // Impressão dos pedidos em preparo ainda não impressos.
      for (const p of pedidos) {
        if (p.status !== 'em_preparo') continue;
        const id = Number(p.id);
        if (store.jaProcessado(id) || naFila.has(id)) continue;
        try {
          const d = await api.detalhe(cfg.base, token, id);
          if (!d || !d.pedido) continue;
          if (g !== geracao) return;
          if (d.pedido.impresso_em) { store.marcarProcessado(id); continue; }
          enfileirar({ pedido: d.pedido, itens: d.itens || [], pagamentos: d.pagamentos || [] });
        } catch (e) {
          if (e.status === 401) { store.limparToken(); conectado = false; throw e; }
          onLog('aviso', 'Não consegui ler o pedido #' + (p.numero || id) + ' agora, tento de novo.');
        }
      }
      // Avisos depois da impressao, para nunca atrasar o cupom. Erro aqui nao
      // derruba a volta.
      try { await verificarAlertas(cfg, token, pedidos, g); } catch (e) {
        if (e && e.status === 401) throw e;
      }
      emitirStatus();
    } catch (e) {
      if (g !== geracao) return; // volta antiga: logout ou outra loja no meio
      conectado = false;
      ultimoErro = e.message || String(e);
      if (e.status === 401) { falhaDeLogin(); avisosParados(); }
      else {
        // Sem internet: o alarme segue (para sozinho em 5 min sem noticia), so marca o
        // inicio para, se demorar, recomecar memorizando em vez de despejar tudo.
        if (!alertaParadoDesde) alertaParadoDesde = Date.now();
        onLog('erro', ultimoErro);
      }
      emitirStatus();
    } finally {
      rodando = false;
    }
  }

  // Escolha da loja (aba Impressao do painel). O sinal de vida traz a mais nova
  // (controle.alertas, a cada ~30s); as preferencias da loja servem de reserva.
  function configAlertas() {
    const c = store.getControle();
    if (c && c.alertas) return c.alertas;
    return (prefs && prefs.print_alertas) || null;
  }

  function avisar(ev) { try { onAlertas(Object.assign({ cfg: configAlertas() }, ev)); } catch (e) {} }

  async function verificarAlertas(cfg, token, pedidos, g) {
    if (g !== geracao) return;
    const al = alertas.normalizar(configAlertas());
    // cfg.som: chave "Avisos de pedido novo neste computador" (tela do programa).
    if (cfg.som === false || (!al.aviso && !al.alarme)) { alertaUltimoId = -1; avisar({ ativo: false }); return; }
    const pg = await api.ping(cfg.base, token);
    if (g !== geracao) return; // desconectou enquanto esperava
    const pendentes = ((pg && pg.pendentes) || []).map(Number).filter(Boolean);
    const despertar = ((pg && pg.despertar) || []).map(Number).filter(Boolean);
    const maxServ = Number(pg && pg.max_id) || 0;
    // Ficou muito tempo sem acesso: nao despeja tudo o que chegou nesse meio tempo,
    // recomeca memorizando e repete o lembrete dos que esperam aceite.
    if (alertaParadoDesde && Date.now() - alertaParadoDesde > PARADO_RECOMECA_MS) { alertaUltimoId = -1; alertaRelembrar = true; }
    alertaParadoDesde = 0;
    if (alertaUltimoId < 0) {
      alertaUltimoId = maxServ;
      despertar.forEach(id => despertados.add(id));
      avisar({ ativo: true, inicio: true, relembrar: alertaRelembrar, pendentes });
      alertaRelembrar = false;
      return;
    }
    const novos = pedidos.filter(p => {
      const id = Number(p.id);
      return id > alertaUltimoId && Number(p.recebido_fechado) !== 1 && !p.agendado_para && p.canal !== 'painel';
    });
    // Agendados cuja hora chegou: avisam uma vez (podem ser antigos, fora da lista).
    for (const id of despertar) {
      if (despertados.has(id)) continue;
      despertados.add(id);
      let p = pedidos.find(x => Number(x.id) === id);
      if (!p) { try { const d = await api.detalhe(cfg.base, token, id); p = d && d.pedido; } catch (e) { p = null; } }
      // Igual ao painel: so avisa o agendado que ainda espera aceite.
      if (p && p.status && p.status !== 'criado') continue;
      novos.push(p || { id, numero: id });
    }
    if (despertados.size > 500) { const a = Array.from(despertados).slice(-200); despertados.clear(); a.forEach(i => despertados.add(i)); }
    // Avanca pelo maior id da propria lista (lida ANTES do ping): pedido que entrou
    // entre a lista e o ping fica para a proxima volta, em vez de sumir.
    const maxLista = pedidos.reduce((m, p) => Math.max(m, Number(p.id) || 0), 0);
    if (g !== geracao) return;
    alertaUltimoId = Math.max(alertaUltimoId, maxLista);
    novos.sort((a, b) => Number(a.id) - Number(b.id));
    avisar({ ativo: true, novos, pendentes });
  }

  function iniciar() {
    parar();
    primeiraVolta = true;
    prefsTs = 0; // reconexao/config nova: busca as preferencias da loja de novo
    // Avisos so recomecam do zero se mudou a loja. Retomar ou salvar a configuracao
    // nao pode engolir o pedido que acabou de chegar.
    const c0 = store.getConfig();
    const loja = String(c0.base || '') + '|' + String(c0.email || '').toLowerCase();
    if (loja !== alertaLoja) {
      if (alertaLoja !== null) { prefs = null; alertaRelembrar = true; geracao++; avisar({ ativo: false }); }
      alertaLoja = loja; alertaUltimoId = -1; alertaParadoDesde = 0;
    }
    backoffAuth = 0; proximaAuthTs = 0; avisouSenha = false; // reconexao manual: tenta ja
    const seg = Math.max(5, Number(store.getConfig().intervalo) || 12);
    onLog('info', 'Monitorando pedidos a cada ' + seg + ' segundos.');
    tick();
    timer = setInterval(tick, seg * 1000);
  }
  function parar() { if (timer) { clearInterval(timer); timer = null; } }
  // Logout: para tudo, cala o alarme e esquece a loja (o selo do painel nao mostra
  // mais a loja antiga).
  function desligar() {
    parar();
    geracao++;
    avisar({ ativo: false });
    prefs = null; prefsTs = 0;
    alertaLoja = null; alertaUltimoId = -1; alertaParadoDesde = 0; alertaRelembrar = true;
  }
  function reiniciar() { iniciar(); }

  // Impressão de teste com o pedido de exemplo (não usa a trava do servidor).
  async function imprimirTeste(modo) {
    // 1.3.0: modo 'direto' ou 'normal' forca o jeito de imprimir so neste teste
    // (para a loja comparar os dois); sem modo, segue o que vale para o computador.
    if (modo !== 'direto' && modo !== 'normal') modo = '';
    const cfg = store.getConfig();
    try {
      // tenta atualizar as preferências para o teste sair com a cara da loja
      try { const token = store.getToken(); if (token) await pegarPrefs(cfg.base, token, true); } catch (e) {}
      // O teste sempre mostra as duas vias, para a loja conferir o papel inteiro.
      const escolha = 'ambas';
      const papel = prefsDoPapel();
      const html = render.montarDocumento(render.PEDIDO_EXEMPLO, papel.p, papel.p, escolha);
      onLog('info', 'Imprimindo cupom de teste' + (modo ? ' (modo ' + ({ direto: 'Direto', normal: 'Normal' })[modo] + ')' : '') + '...', { tipo: 'teste', impressora: cfg.impressora });
      // 1.4.0: o teste do Direto comeca com a regua de letras por linha
      const direto = { det: render.PEDIDO_EXEMPLO, escolha, papel, modo, regua: modo === 'direto' };
      await imprimirComTentativas(html, cfg.impressora, cfg.copiasCozinha, papel.largura, papel.margemImpressora, direto);
      onLog('ok', 'Cupom de teste enviado. Confira se saiu certo na bobina.', { tipo: 'teste', impressora: cfg.impressora, dados: papel.dados });
      return direto.falhou ? { ok: true, direto_falhou: direto.falhou } : { ok: true };
    } catch (e) {
      onLog('erro', 'Falha no teste: ' + (e.message || e), { tipo: 'teste', nivel: 'erro', dados: { erro: e.message || String(e) } });
      return { ok: false, erro: e.message || String(e) };
    }
  }

  // Reimpressao a pedido do suporte (painel/admin). Ao contrario da fila normal,
  // NAO usa a trava do servidor (marcar_impresso): e uma segunda via proposital,
  // mesmo que o pedido ja tenha sido impresso antes. Aceita { pedido_id } ou
  // { pedido_numero }. Devolve { ok } ou { ok:false, erro }.
  // Imprime uma segunda via de um pedido ja conhecido (por id). Nao usa a trava do
  // servidor. Usado tanto pela reimpressao de um pedido quanto pela de varios.
  async function reimprimirUmId(cfg, token, id) {
    const d = await api.detalhe(cfg.base, token, id);
    if (!d || !d.pedido) return { ok: false, erro: 'pedido nao encontrado' };
    const det = { pedido: d.pedido, itens: d.itens || [], pagamentos: d.pagamentos || [] };
    const numero = d.pedido.numero || id;
    await prefsFrescas(cfg.base, token);
    const escolha = escolhaVias();
    const papel = prefsDoPapel();
    const html = render.montarDocumento(det, papel.p, papel.p, escolha);
    if (!html) return { ok: false, erro: 'pedido sem vias para imprimir', numero };
    onLog('info', 'Reimprimindo o pedido #' + numero + ' (pedido do suporte)...', { tipo: 'impressao', pedido: numero, impressora: cfg.impressora });
    await imprimirComTentativas(html, cfg.impressora, cfg.copiasCozinha, papel.largura, papel.margemImpressora, { det, escolha, papel });
    onLog('ok', 'Pedido #' + numero + ' reimpresso (segunda via do suporte).', { tipo: 'impressao', pedido: numero, impressora: cfg.impressora, dados: papel.dados });
    return { ok: true, numero: numero };
  }

  async function reimprimir(sel) {
    const cfg = store.getConfig();
    try {
      const token = await garantirToken();
      try { await pegarPrefs(cfg.base, token, false); } catch (e) {}
      let id = Number(sel && sel.pedido_id) || 0;
      const numeroBusca = sel && (sel.pedido_numero != null ? String(sel.pedido_numero) : '');
      if (!id && numeroBusca) {
        const lista = await api.listaAbertos(cfg.base, token, 7);
        const ped = ((lista && lista.pedidos) || []).find(p => String(p.numero) === numeroBusca);
        if (ped) id = Number(ped.id);
      }
      if (!id) return { ok: false, erro: 'pedido nao encontrado' };
      return await reimprimirUmId(cfg, token, id);
    } catch (e) {
      const erro = e.message || String(e);
      if (e.status === 401) store.limparToken();
      onLog('erro', 'Falha ao reimprimir: ' + erro, { tipo: 'impressao', nivel: 'erro', dados: { erro: erro } });
      return { ok: false, erro: erro };
    }
  }

  // Reimpressao em lote a pedido do suporte: os N pedidos EM ABERTO mais recentes
  // (o endpoint so lista pedidos abertos), do mais novo para o mais antigo. Pedido ja
  // finalizado nao entra. Devolve a lista de numeros feitos e os que deram erro.
  async function reimprimirUltimos(n) {
    const cfg = store.getConfig();
    const quantos = Math.max(1, Math.min(20, Number(n) || 1));
    try {
      const token = await garantirToken();
      try { await pegarPrefs(cfg.base, token, false); } catch (e) {}
      const lista = await api.listaAbertos(cfg.base, token, 7);
      const pedidos = ((lista && lista.pedidos) || [])
        .slice()
        .sort((a, b) => Number(b.id) - Number(a.id))
        .slice(0, quantos);
      if (!pedidos.length) return { ok: false, erro: 'nenhum pedido em aberto para reimprimir' };
      const feitos = [], erros = [];
      for (const p of pedidos) {
        try {
          const r = await reimprimirUmId(cfg, token, Number(p.id));
          if (r && r.ok) feitos.push(r.numero); else erros.push(p.numero || p.id);
        } catch (e) {
          if (e.status === 401) { store.limparToken(); throw e; }
          erros.push(p.numero || p.id);
        }
      }
      return { ok: true, feitos, erros };
    } catch (e) {
      const erro = e.message || String(e);
      if (e.status === 401) store.limparToken();
      onLog('erro', 'Falha ao reimprimir em lote: ' + erro, { tipo: 'impressao', nivel: 'erro', dados: { erro: erro } });
      return { ok: false, erro: erro };
    }
  }

  // 1.2.0: botao Imprimir do painel aberto neste PC. Imprime a via escolhida no
  // painel, com as mesmas preferencias e a mesma margem da impressao automatica.
  // Nao usa a trava do servidor (e uma via pedida pela pessoa). Responde na hora se
  // aceitou; um pedido por vez, na ordem dos cliques. Recusa (o painel imprime pelo
  // navegador) se o programa estiver pausado, desconectado ou em outra loja.
  let cadeiaManual = Promise.resolve();
  let manualNaFila = 0;
  function imprimirManual({ pedido_id, via, estabelecimento_id } = {}) {
    const ctrl = store.getControle();
    if (store.getConfig().pausado || ctrl.pausar || ctrl.bloqueado) return { ok: false, status: 409, erro: 'programa pausado' };
    if (!store.getToken()) return { ok: false, status: 409, erro: 'programa desconectado' };
    const minha = (prefs && Number(prefs.id)) || 0;
    if (!minha || Number(estabelecimento_id) !== minha) return { ok: false, status: 409, erro: 'programa em outra loja' };
    const id = Number(pedido_id) || 0;
    if (id <= 0) return { ok: false, status: 400, erro: 'pedido invalido' };
    if (via !== 'cozinha' && via !== 'motoboy' && via !== 'ambas') return { ok: false, status: 400, erro: 'via invalida' };
    if (manualNaFila >= 10) return { ok: false, status: 429, erro: 'muitos pedidos na fila' };
    manualNaFila++;
    const g = geracao;
    cadeiaManual = cadeiaManual.then(() => imprimirManualJa(id, via, g)).catch(() => {}).then(() => { manualNaFila--; });
    return { ok: true };
  }
  async function imprimirManualJa(id, via, g) {
    const cfg = store.getConfig();
    let numero = id, achou = false;
    const extra = { origem: 'manual', via: via };
    try {
      if (g !== geracao) return;   // saiu da loja enquanto esperava
      const token = await garantirToken();
      const d = await api.detalhe(cfg.base, token, id);
      if (!d || !d.pedido) throw new Error('pedido nao encontrado');
      numero = d.pedido.numero || id; achou = true;
      const det = { pedido: d.pedido, itens: d.itens || [], pagamentos: d.pagamentos || [] };
      await prefsFrescas(cfg.base, token);
      if (g !== geracao) return;
      const papel = prefsDoPapel();
      const html = render.montarDocumento(det, papel.p, papel.p, via);
      if (!html) throw new Error('pedido sem vias para imprimir');
      onLog('info', 'Imprimindo o pedido #' + numero + ' (botao Imprimir do painel)...', { tipo: 'impressao', pedido: numero, impressora: cfg.impressora });
      await imprimirComTentativas(html, cfg.impressora, cfg.copiasCozinha, papel.largura, papel.margemImpressora, { det, escolha: via, papel });
      onLog('ok', 'Pedido #' + numero + ' enviado para a impressora (botao Imprimir do painel).', { tipo: 'impressao', pedido: numero, impressora: cfg.impressora, dados: Object.assign({}, papel.dados, extra) });
    } catch (e) {
      const erro = e.message || String(e);
      if (e.status === 401) store.limparToken();
      onLog('erro', 'Falha ao imprimir o pedido #' + numero + ' pelo botao Imprimir do painel: ' + erro, { tipo: 'impressao', nivel: 'erro', pedido: achou ? numero : undefined, dados: Object.assign({ erro: erro }, extra) });
    }
  }

  // Limpa a fila local a pedido do suporte, e deixa claro no diario de bordo.
  function limparFilaPublica() {
    limparFila();
    onLog('info', 'Fila de impressao limpa pelo suporte.', { tipo: 'impressao' });
    emitirStatus();
  }

  // 1.4.0: nada imprimindo nem esperando para imprimir (hora segura de atualizar).
  function ocioso() { return !ocupado && !rodando && !fila.length && manualNaFila === 0; }

  return { iniciar, parar, desligar, reiniciar, tick, imprimirTeste, imprimirManual, reimprimir, reimprimirUltimos, limparFila: limparFilaPublica, status, prefsImpressao, ocioso,
    estabId: () => (prefs && Number(prefs.id)) || 0, get conectado() { return conectado; } };
}

module.exports = { criarPoller };
