'use strict';
/*
 * atualizador.js (1.4.0)
 * Atualiza o programa sozinho, sem ninguem clicar em instalador.
 *
 * Quando: o servidor oferece a versao nova (controle.atualizacao, com o endereco,
 * o tamanho e a assinatura sha256 do arquivo) e
 *   - automatico: a loja esta FECHADA, nada imprimindo nem na fila, o programa
 *     aberto ha pelo menos 10 min, no maximo 3 tentativas por versao (uma a cada 6 h);
 *   - "Atualizar agora" (comando do painel): na hora, assim que a fila esvaziar.
 *
 * Como:
 *   1. baixa o arquivo do mesmo site da loja;
 *   2. confere tamanho e assinatura. Qualquer diferenca: apaga e fica na versao atual;
 *   3. grava no disco "atualizando de X para Y" e fecha o programa;
 *   4. um ajudante pequeno (fora do programa) espera ele fechar, instala e abre de novo.
 *      Windows: o instalador de sempre, em modo silencioso, na mesma pasta. O ajudante
 *      e um script do PowerShell sem janela; ele confere se o programa existe antes
 *      de abrir e, se a primeira instalacao falhar, tenta mais uma vez.
 *      Mac: abre o .dmg, copia o app novo ao lado, troca com o antigo e, se a troca
 *      falhar, devolve o antigo.
 *   5. ao abrir, o programa ve se a versao mudou e registra se deu certo ou nao.
 *
 * Nao atualiza sozinho (fica no jeito antigo, baixar e instalar a mao) quando a
 * pasta do programa nao aceita gravacao sem senha de administrador (instalado
 * "para todos os usuarios" no Windows, ou Mac rodando fora da pasta Aplicativos).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ESPERA_INICIO_MS = 10 * 60 * 1000;     // programa aberto ha pouco: espera assentar
const ENTRE_TENTATIVAS_MS = 6 * 60 * 60 * 1000;
const MAX_TENTATIVAS = 3;
const BAIXAR_PRAZO_MS = 10 * 60 * 1000;
const FILA_PRAZO_MS = 3 * 60 * 1000;         // "Atualizar agora": espera a fila esvaziar ate 3 min
const PARAR_PRAZO_MS = 2 * 60 * 1000;        // antes de fechar: termina o que esta imprimindo
const ARG_APOS = '--apos-atualizar';

function criarAtualizador({ app, store, getPoller, registrarLog, versaoMaior }) {
  const inicioTs = Date.now();
  let emCurso = false;

  const log = (nivel, msg, dados) => { try { registrarLog(nivel, msg, { tipo: 'atualizacao', nivel: nivel === 'erro' ? 'erro' : undefined, dados }); } catch (e) {} };

  // Onde o programa esta instalado e se da para trocar sem senha de administrador.
  function alvo() {
    if (process.platform === 'win32') {
      const pasta = path.dirname(process.execPath);
      return { pasta, exe: process.execPath };
    }
    if (process.platform === 'darwin') {
      // .../UaiPedidos Print.app/Contents/MacOS/UaiPedidos Print
      const appDir = path.resolve(process.execPath, '..', '..', '..');
      return { pasta: path.dirname(appDir), appDir };
    }
    return null;
  }
  function podeTrocarSozinho() {
    if (!app.isPackaged) return 'programa de desenvolvimento';
    const a = alvo();
    if (!a) return 'sistema sem atualizacao automatica';
    if (process.platform === 'darwin') {
      if (/AppTranslocation/i.test(a.appDir) || !/\.app$/i.test(a.appDir)) return 'programa aberto fora da pasta Aplicativos';
    }
    try {
      const teste = path.join(a.pasta, '.uaipedidos-teste-' + process.pid);
      fs.writeFileSync(teste, 'ok');
      fs.unlinkSync(teste);
    } catch (e) { return 'pasta do programa protegida (instalado para todos os usuarios)'; }
    return '';
  }

  // Versao oferecida pelo servidor, se for maior que a instalada.
  function oferta() {
    const a = store.getControle().atualizacao;
    return (a && versaoMaior(a.versao, app.getVersion())) ? a : null;
  }

  // Mesmo site da loja: o endereco do arquivo nao pode apontar para outro lugar.
  function enderecoSeguro(url) {
    try {
      const u = new URL(url);
      const b = new URL(String(store.getConfig().base || 'https://uaipedidos.com.br'));
      return u.protocol === 'https:' && u.host === b.host;
    } catch (e) { return false; }
  }

  async function baixar(a) {
    if (!enderecoSeguro(a.url)) throw new Error('endereco da versao nova fora do site da loja');
    // Uma pasta por tentativa: limpar sobras nunca apaga o arquivo de uma troca em andamento.
    const raiz = app.getPath('temp');
    try {
      fs.readdirSync(raiz).filter(f => /^uaipedidos-print-atualizacao/.test(f)).forEach(f => {
        try {
          const c = path.join(raiz, f);
          if (Date.now() - fs.statSync(c).mtimeMs > 60 * 60 * 1000 || f === 'uaipedidos-print-atualizacao') fs.rmSync(c, { recursive: true, force: true });
        } catch (e) {}
      });
    } catch (e) {}
    const pasta = path.join(raiz, 'uaipedidos-print-atualizacao-' + Date.now());
    fs.mkdirSync(pasta, { recursive: true });
    const nome = 'UaiPedidos-Print-' + a.versao + (process.platform === 'win32' ? '-setup.exe' : '.dmg');
    const destino = path.join(pasta, nome);
    const ctl = new AbortController();
    const prazo = setTimeout(() => ctl.abort(), BAIXAR_PRAZO_MS);
    let buf;
    try {
      const resp = await fetch(a.url, { redirect: 'error', signal: ctl.signal });
      if (!resp || !resp.ok) throw new Error('download falhou (' + (resp && resp.status) + ')');
      buf = Buffer.from(await resp.arrayBuffer());
    } finally { clearTimeout(prazo); }
    if (buf.length !== a.tamanho) throw new Error('arquivo com tamanho diferente do esperado (' + buf.length + ' em vez de ' + a.tamanho + ')');
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    if (sha !== a.sha256) throw new Error('assinatura do arquivo nao confere');
    fs.writeFileSync(destino, buf);
    // confere de novo o que ficou no disco (antivirus pode mexer no arquivo)
    const disco = crypto.createHash('sha256').update(fs.readFileSync(destino)).digest('hex');
    if (disco !== a.sha256) { try { fs.unlinkSync(destino); } catch (e) {} throw new Error('arquivo mudou depois de gravado'); }
    return { pasta, arquivo: destino };
  }

  // Ajudante do Windows (PowerShell, sem janela): so texto simples no arquivo; os
  // caminhos (que podem ter acento e espaco) vao como parametros. Espera o programa
  // fechar (passado 1 minuto, fecha a forca), instala em silencio na mesma pasta e
  // abre o programa de novo (o novo, ou o antigo se o instalador falhar). Se o
  // programa sumiu (instalador parou no meio), tenta instalar mais uma vez.
  const AJUDANTE_WIN = [
    'param([string]$Setup, [string]$Exe, [int]$AppPid)',
    "$ErrorActionPreference = 'SilentlyContinue'",
    'for ($i = 0; $i -lt 60; $i++) { if (-not (Get-Process -Id $AppPid -ErrorAction SilentlyContinue)) { break }; Start-Sleep -Seconds 1 }',
    'if (Get-Process -Id $AppPid -ErrorAction SilentlyContinue) { Stop-Process -Id $AppPid -Force; Start-Sleep -Seconds 2 }',
    'Start-Sleep -Seconds 1',
    '$Pasta = Split-Path -Parent $Exe',
    'for ($t = 0; $t -lt 2; $t++) {',
    "  try { Start-Process -FilePath $Setup -ArgumentList @('--updated', '/S', ('/D=' + $Pasta)) -Wait } catch {}",
    '  Start-Sleep -Seconds 2',
    '  if (Test-Path -LiteralPath $Exe) { break }',
    '}',
    "if (Test-Path -LiteralPath $Exe) { Start-Process -FilePath $Exe -ArgumentList '" + ARG_APOS + "' }",
    '',
  ].join('\r\n');

  // Ajudante do Mac: troca o app com copia de seguranca. Se algo falhar no meio,
  // volta o antigo. Sempre termina abrindo o programa.
  const AJUDANTE_MAC = [
    '#!/bin/sh',
    'DMG="$1"; APP="$2"; PID="$3"',
    'n=0; while kill -0 "$PID" 2>/dev/null && [ $n -lt 60 ]; do sleep 1; n=$((n+1)); done',
    'if kill -0 "$PID" 2>/dev/null; then kill -9 "$PID" 2>/dev/null; sleep 2; fi',
    'VELHO="$APP.velho-$$"',
    'MNT=$(mktemp -d /tmp/uaipedidos-print.XXXXXX)',
    'if hdiutil attach -nobrowse -noautoopen -readonly -mountpoint "$MNT" "$DMG" >/dev/null 2>&1; then',
    '  SRC=$(ls -d "$MNT"/*.app 2>/dev/null | head -n 1)',
    '  if [ -n "$SRC" ] && rm -rf "$APP.novo" && ditto "$SRC" "$APP.novo"; then',
    '    if mv "$APP" "$VELHO"; then',
    '      if mv "$APP.novo" "$APP"; then rm -rf "$VELHO"; else mv "$VELHO" "$APP"; fi',
    '    fi',
    '  fi',
    '  rm -rf "$APP.novo"',
    '  hdiutil detach "$MNT" -quiet >/dev/null 2>&1 || hdiutil detach "$MNT" -force -quiet >/dev/null 2>&1',
    'fi',
    'rmdir "$MNT" 2>/dev/null',
    'if [ ! -d "$APP" ] && [ -d "$VELHO" ]; then mv "$VELHO" "$APP"; fi',
    'xattr -dr com.apple.quarantine "$APP" 2>/dev/null',
    'open "$APP" --args ' + ARG_APOS,
    '',
  ].join('\n');

  // Solta o ajudante e so responde true depois que ele de fato comecou (sem isso o
  // programa fecharia e ninguem o abriria de novo).
  function soltarAjudante(baixado) {
    return new Promise(resolve => {
      let filho;
      try {
        const a = alvo();
        if (process.platform === 'win32') {
          const script = path.join(baixado.pasta, 'atualizar.ps1');
          fs.writeFileSync(script, AJUDANTE_WIN, 'ascii');
          const ps = path.join(process.env.SystemRoot || 'C:\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
          filho = spawn(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script,
            '-Setup', baixado.arquivo, '-Exe', a.exe, '-AppPid', String(process.pid)],
            { detached: true, stdio: 'ignore', windowsHide: true });
        } else {
          const script = path.join(baixado.pasta, 'atualizar.sh');
          fs.writeFileSync(script, AJUDANTE_MAC, { mode: 0o755 });
          filho = spawn('/bin/sh', [script, baixado.arquivo, a.appDir, String(process.pid)], { detached: true, stdio: 'ignore' });
        }
      } catch (e) { resolve(false); return; }
      filho.once('spawn', () => { try { filho.unref(); } catch (e) {} resolve(true); });
      filho.once('error', () => resolve(false));
    });
  }

  // Para de pegar pedidos e espera terminar o que esta imprimindo. Se nao terminar
  // a tempo, volta a monitorar e devolve false (a troca fica para depois).
  async function pararPedidos() {
    const p = getPoller();
    if (!p) return true;
    try { if (p.parar) p.parar(); } catch (e) {}
    if (await esperarFila(PARAR_PRAZO_MS)) return true;
    try { if (p.iniciar) p.iniciar(); } catch (e) {}
    return false;
  }
  function voltarPedidos() {
    const p = getPoller();
    try { if (p && p.iniciar) p.iniciar(); } catch (e) {}
  }

  // Faz a troca de versao. Devolve { ok, msg, sair } ou { ok:false, erro }.
  // Quem chama decide quando sair (o comando do painel guarda o resultado antes).
  async function preparar(a, origem) {
    const motivo = podeTrocarSozinho();
    if (motivo) return { ok: false, erro: 'Atualizacao automatica indisponivel neste computador: ' + motivo + '.' };
    const ant = store.getAtualizacao();
    // So a troca automatica gasta as tentativas (o "Atualizar agora" e livre).
    const tentativas = (ant && ant.para === a.versao) ? (Number(ant.tentativas) || 0) : 0;
    const novasTent = origem === 'automatica' ? tentativas + 1 : tentativas;
    log('info', 'Baixando a versao ' + a.versao + ' do UaiPedidos Print (' + origem + ')...');
    let baixado;
    try { baixado = await baixar(a); }
    catch (e) {
      store.setAtualizacao({ de: app.getVersion(), para: a.versao, ts: Date.now(), tentativas: novasTent, erro: String(e.message || e).slice(0, 200), fase: 'download' });
      throw e;
    }
    log('ok', 'Versao ' + a.versao + ' baixada e conferida. O programa vai fechar e abrir de novo sozinho em cerca de 1 minuto.');
    let saindo = false;
    return {
      ok: true,
      msg: 'Atualizando para a versao ' + a.versao + '. O programa fecha e abre de novo sozinho em cerca de 1 minuto.',
      // Para de pegar pedidos e espera a impressora (false: ficou ocupada demais).
      parar: pararPedidos,
      // Desiste da troca (quem chamou parar() e ela deu false): libera para tentar de novo.
      desistir: () => { emCurso = false; },
      // Fecha e deixa o ajudante trocar. Devolve false se nao deu (o programa segue aberto).
      sair: async () => {
        if (saindo) return true;
        saindo = true;
        if (!(await pararPedidos())) {
          saindo = false; emCurso = false;
          log('info', 'Impressora ocupada: a troca para a versao ' + a.versao + ' fica para depois.');
          return false;
        }
        store.setAtualizacao({ de: app.getVersion(), para: a.versao, ts: Date.now(), tentativas: novasTent, fase: 'instalando', origem });
        if (!(await soltarAjudante(baixado))) {
          store.setAtualizacao({ de: app.getVersion(), para: a.versao, ts: Date.now(), tentativas: novasTent, fase: 'falhou', origem });
          log('erro', 'Nao deu para iniciar a troca de versao. O programa continua na versao ' + app.getVersion() + '.');
          saindo = false; emCurso = false;
          voltarPedidos();
          return false;
        }
        setTimeout(() => { try { app.isQuitting = true; app.quit(); } catch (e) {} }, 300);
        return true;
      },
    };
  }

  async function esperarFila(prazoMs) {
    const fim = Date.now() + prazoMs;
    while (Date.now() < fim) {
      const p = getPoller();
      if (!p || !p.ocioso || p.ocioso()) return true;
      await new Promise(r => setTimeout(r, 2000));
    }
    return false;
  }

  // "Atualizar agora" (comando do painel ou botao do programa). Sem versao nova
  // oferecida, ou sem poder trocar sozinho, devolve null: quem chamou usa o jeito antigo.
  async function agora(origem) {
    const a = oferta();
    if (!a || podeTrocarSozinho()) return null;
    if (emCurso) return { ok: false, erro: 'atualizacao ja em andamento' };
    emCurso = true;
    let r = null;
    try {
      if (!(await esperarFila(FILA_PRAZO_MS))) return (r = { ok: false, erro: 'impressora ocupada ha mais de 3 minutos; tente de novo daqui a pouco' });
      return (r = await preparar(a, origem));
    } catch (e) {
      const erro = String((e && e.message) || e).slice(0, 300);
      log('erro', 'Falha ao atualizar: ' + erro + '. O programa continua na versao ' + app.getVersion() + '.');
      return (r = { ok: false, erro });
    } finally {
      // Com a troca pronta, segue "em curso" ate fechar (sair() libera se desistir).
      if (!(r && r.ok)) emCurso = false;
    }
  }

  // Automatico: chamado a cada minuto.
  async function talvez() {
    if (emCurso) return;
    const a = oferta();
    if (!a || !a.auto) return;
    const ctrl = store.getControle();
    if (ctrl.loja_aberta !== false || ctrl.bloqueado) return;   // so com a loja fechada
    if (Date.now() - inicioTs < ESPERA_INICIO_MS) return;
    const p = getPoller();
    if (!p || (p.ocioso && !p.ocioso())) return;
    const ant = store.getAtualizacao();
    if (ant && ant.para === a.versao) {
      if ((Number(ant.tentativas) || 0) >= MAX_TENTATIVAS) return;
      if (Date.now() - (Number(ant.ts) || 0) < ENTRE_TENTATIVAS_MS) return;
    }
    if (podeTrocarSozinho()) return;   // fica no jeito antigo (aviso de versao nova)
    emCurso = true;
    try {
      const r = await preparar(a, 'automatica');
      // conferido de novo depois do download: a loja pode ter aberto no meio
      const c2 = store.getControle();
      if (c2.loja_aberta !== false || (p.ocioso && !p.ocioso())) { log('info', 'Loja abriu durante o download: a troca de versao fica para quando fechar.'); emCurso = false; return; }
      if (r && r.ok) { await r.sair(); return; }   // sair() libera emCurso se desistir
    } catch (e) {
      log('erro', 'Falha na atualizacao automatica: ' + String((e && e.message) || e).slice(0, 300) + '. O programa continua na versao ' + app.getVersion() + '.');
    }
    emCurso = false;
  }

  // Vai trocar sozinho? (para nao mostrar o aviso "baixe a versao nova" a toa)
  function vaiTrocarSozinho() {
    const a = oferta();
    if (!a || !a.auto || podeTrocarSozinho()) return false;
    const ant = store.getAtualizacao();
    if (ant && ant.para === a.versao && ((Number(ant.tentativas) || 0) >= MAX_TENTATIVAS || ant.fase === 'falhou')) return false;
    return true;
  }

  // Ao abrir: a troca anterior deu certo?
  function conferirAoAbrir() {
    const ant = store.getAtualizacao();
    if (!ant || ant.fase !== 'instalando') return;
    const atual = app.getVersion();
    if (atual === ant.para) {
      log('ok', 'Programa atualizado da versao ' + ant.de + ' para a ' + ant.para + '.', { de: ant.de, para: ant.para, origem: ant.origem });
      store.setAtualizacao(null);
    } else {
      log('erro', 'A atualizacao para a versao ' + ant.para + ' nao terminou. O programa continua na versao ' + atual + '.', { de: ant.de, para: ant.para, tentativas: ant.tentativas });
      store.setAtualizacao(Object.assign({}, ant, { fase: 'falhou', ts: Date.now() }));
    }
  }

  return { agora, talvez, conferirAoAbrir, podeTrocarSozinho, vaiTrocarSozinho, ARG_APOS };
}

module.exports = { criarAtualizador, ARG_APOS };
