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
 *      Windows: o instalador de sempre, em modo silencioso.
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
    const pasta = path.join(app.getPath('temp'), 'uaipedidos-print-atualizacao');
    fs.mkdirSync(pasta, { recursive: true });
    // limpa sobras de tentativas antigas
    try { fs.readdirSync(pasta).forEach(f => { try { fs.rmSync(path.join(pasta, f), { recursive: true, force: true }); } catch (e) {} }); } catch (e) {}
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

  // Ajudante do Windows: so texto simples no arquivo; os caminhos (que podem ter
  // acento) vao como argumentos. Espera o programa fechar, instala em silencio e
  // abre o programa de novo (o novo, ou o antigo se o instalador falhar).
  const AJUDANTE_WIN = [
    '@echo off',
    'set n=0',
    ':espera',
    'tasklist /FI "PID eq %~3" 2>nul | find "%~3" >nul || goto instalar',
    'set /a n+=1',
    'if %n% geq 60 goto instalar',
    'ping -n 2 127.0.0.1 >nul',
    'goto espera',
    ':instalar',
    'ping -n 2 127.0.0.1 >nul',
    '"%~1" /S',
    'ping -n 3 127.0.0.1 >nul',
    'start "" "%~2" ' + ARG_APOS,
    '',
  ].join('\r\n');

  // Ajudante do Mac: troca o app com copia de seguranca. Se algo falhar no meio,
  // volta o antigo. Sempre termina abrindo o programa.
  const AJUDANTE_MAC = [
    '#!/bin/sh',
    'DMG="$1"; APP="$2"; PID="$3"',
    'n=0; while kill -0 "$PID" 2>/dev/null && [ $n -lt 60 ]; do sleep 1; n=$((n+1)); done',
    'MNT=$(mktemp -d /tmp/uaipedidos-print.XXXXXX)',
    'if hdiutil attach -nobrowse -noautoopen -readonly -mountpoint "$MNT" "$DMG" >/dev/null 2>&1; then',
    '  SRC=$(ls -d "$MNT"/*.app 2>/dev/null | head -n 1)',
    '  if [ -n "$SRC" ] && rm -rf "$APP.novo" && ditto "$SRC" "$APP.novo"; then',
    '    rm -rf "$APP.velho"',
    '    if mv "$APP" "$APP.velho"; then',
    '      if mv "$APP.novo" "$APP"; then rm -rf "$APP.velho"; else mv "$APP.velho" "$APP"; fi',
    '    fi',
    '  fi',
    '  rm -rf "$APP.novo"',
    '  hdiutil detach "$MNT" -quiet >/dev/null 2>&1 || hdiutil detach "$MNT" -force -quiet >/dev/null 2>&1',
    'fi',
    'rmdir "$MNT" 2>/dev/null',
    'if [ ! -d "$APP" ] && [ -d "$APP.velho" ]; then mv "$APP.velho" "$APP"; fi',
    'xattr -dr com.apple.quarantine "$APP" 2>/dev/null',
    'open "$APP" --args ' + ARG_APOS,
    '',
  ].join('\n');

  function soltarAjudante(baixado) {
    const a = alvo();
    if (process.platform === 'win32') {
      const script = path.join(baixado.pasta, 'atualizar.cmd');
      fs.writeFileSync(script, AJUDANTE_WIN, 'ascii');
      const filho = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', script, baixado.arquivo, a.exe, String(process.pid)],
        { detached: true, stdio: 'ignore', windowsHide: true });
      filho.unref();
      return;
    }
    const script = path.join(baixado.pasta, 'atualizar.sh');
    fs.writeFileSync(script, AJUDANTE_MAC, { mode: 0o755 });
    const filho = spawn('/bin/sh', [script, baixado.arquivo, a.appDir, String(process.pid)], { detached: true, stdio: 'ignore' });
    filho.unref();
  }

  // Faz a troca de versao. Devolve { ok, msg, sair } ou { ok:false, erro }.
  // Quem chama decide quando sair (o comando do painel guarda o resultado antes).
  async function preparar(a, origem) {
    const motivo = podeTrocarSozinho();
    if (motivo) return { ok: false, erro: 'Atualizacao automatica indisponivel neste computador: ' + motivo + '.' };
    const ant = store.getAtualizacao();
    const tentativas = (ant && ant.para === a.versao) ? (Number(ant.tentativas) || 0) : 0;
    log('info', 'Baixando a versao ' + a.versao + ' do UaiPedidos Print (' + origem + ')...');
    let baixado;
    try { baixado = await baixar(a); }
    catch (e) {
      store.setAtualizacao({ de: app.getVersion(), para: a.versao, ts: Date.now(), tentativas: tentativas + 1, erro: String(e.message || e).slice(0, 200), fase: 'download' });
      throw e;
    }
    log('ok', 'Versao ' + a.versao + ' baixada e conferida. O programa vai fechar e abrir de novo sozinho em cerca de 1 minuto.');
    return {
      ok: true,
      msg: 'Atualizando para a versao ' + a.versao + '. O programa fecha e abre de novo sozinho em cerca de 1 minuto.',
      sair: () => {
        store.setAtualizacao({ de: app.getVersion(), para: a.versao, ts: Date.now(), tentativas: tentativas + 1, fase: 'instalando', origem });
        soltarAjudante(baixado);
        setTimeout(() => { try { app.isQuitting = true; app.quit(); } catch (e) {} }, 300);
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
    try {
      if (!(await esperarFila(FILA_PRAZO_MS))) return { ok: false, erro: 'impressora ocupada ha mais de 3 minutos; tente de novo daqui a pouco' };
      return await preparar(a, origem);
    } catch (e) {
      const erro = String((e && e.message) || e).slice(0, 300);
      log('erro', 'Falha ao atualizar: ' + erro + '. O programa continua na versao ' + app.getVersion() + '.');
      return { ok: false, erro };
    } finally { emCurso = false; }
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
      if (c2.loja_aberta !== false || (p.ocioso && !p.ocioso())) { log('info', 'Loja abriu durante o download: a troca de versao fica para quando fechar.'); return; }
      if (r && r.ok) r.sair();
    } catch (e) {
      log('erro', 'Falha na atualizacao automatica: ' + String((e && e.message) || e).slice(0, 300) + '. O programa continua na versao ' + app.getVersion() + '.');
    } finally { emCurso = false; }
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

  return { agora, talvez, conferirAoAbrir, podeTrocarSozinho, ARG_APOS };
}

module.exports = { criarAtualizador, ARG_APOS };
