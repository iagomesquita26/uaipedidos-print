'use strict';
/*
 * printer.js
 * Impressão silenciosa. Carrega o HTML do cupom numa janela invisível e manda
 * imprimir direto na impressora escolhida, sem diálogo e sem clique (o que o
 * navegador não deixa fazer). Espera o logo carregar antes de imprimir, com um
 * teto de 3 segundos, igual ao painel faz hoje.
 */
const { BrowserWindow } = require('electron');

function novaJanelaOculta(larguraPx) {
  return new BrowserWindow({
    show: false,
    // Garante que a janela invisivel continue "desenhando" o cupom mesmo escondida,
    // senao em alguns PCs ela imprime em branco.
    paintWhenInitiallyHidden: true,
    width: Math.max(120, Math.round(Number(larguraPx) || 480)),
    height: 800,
    webPreferences: { offscreen: false, javascript: true, images: true, backgroundThrottling: false },
  });
}

// Lista as impressoras instaladas no computador.
async function listarImpressoras() {
  const win = novaJanelaOculta();
  try {
    await win.loadURL('data:text/html;charset=utf-8,<html><body></body></html>');
    const lista = await win.webContents.getPrintersAsync();
    return (lista || []).map(p => ({
      nome: p.name,
      descricao: p.displayName || p.description || p.name,
      padrao: !!p.isDefault,
    }));
  } catch (e) {
    return [];
  } finally {
    try { win.destroy(); } catch (e) {}
  }
}

// Lista as impressoras com TODOS os detalhes que o sistema expoe (driver/modelo,
// status, se e a padrao, e o mapa cru de opcoes). Serve para o diagnostico remoto.
async function listarImpressorasDetalhado() {
  const win = novaJanelaOculta();
  try {
    await win.loadURL('data:text/html;charset=utf-8,<html><body></body></html>');
    const lista = await win.webContents.getPrintersAsync();
    return (lista || []).map(p => {
      const opt = p.options || {};
      return {
        nome: p.name,
        descricao: p.displayName || p.description || p.name,
        status: p.status, // codigo numerico de status do Windows
        padrao: !!p.isDefault,
        // no Windows o modelo/driver costuma vir em uma destas chaves
        driver: opt['printer-make-and-model'] || opt['system_driverinfo'] || opt['driver'] || '',
        local: opt['printer-location'] || '',
        // sinais que afetam ou explicam falhas de impressao
        aceitando_trabalhos: opt['printer-is-accepting-jobs'],
        estado_motivos: opt['printer-state-reasons'] || opt['printer-state'] || '',
        trabalhos_na_fila: opt['queued-job-count'],
        midia_padrao: opt['media-default'] || '',
        midias_suportadas: opt['media-supported'] || '',
        resolucao: opt['printer-resolution'] || opt['printer-resolution-default'] || '',
        opcoes: opt, // mapa cru completo, para nao perdermos nenhum detalhe
      };
    });
  } catch (e) {
    return [];
  } finally {
    try { win.destroy(); } catch (e) {}
  }
}

// Imprime um documento HTML completo. Resolve quando o sistema aceitou o trabalho.
function imprimirHtml(html, opcoes = {}) {
  const { deviceName = '', copies = 1, larguraMm = 80, margemImpressora = false, onLog } = opcoes;
  // 1.2.0: com a caixa "Usar a mesma margem do botao Imprimir" ligada, imprime
  // dentro da area que a impressora alcanca (como a janela de impressao do
  // navegador). Desligada (padrao), segue como sempre: papel inteiro, margem zero.
  const marginType = margemImpressora ? 'printableArea' : 'none';
  const log = (typeof onLog === 'function') ? onLog : function () {};
  // Largura do rolo em px de tela (96 dpi), para a janela oculta montar o cupom
  // na mesma largura em que ele sera impresso e a medida de altura bater.
  // Com a margem da impressora o cupom cabe numa faixa mais estreita (a area que a
  // impressora alcanca, cerca de 8 mm a menos no 80 mm e 10 mm no 58 mm): mede
  // nessa largura, para as linhas quebrarem como vao quebrar no papel.
  const larguraBaseMm = Number(larguraMm) || 80;
  const encolheMm = margemImpressora ? (larguraBaseMm >= 70 ? 8 : 10) : 0;
  const larguraPx = Math.round((larguraBaseMm - encolheMm) * 96 / 25.4);
  return new Promise((resolve, reject) => {
    const win = novaJanelaOculta(larguraPx);
    let terminou = false;
    const encerrar = (fn, arg) => {
      if (terminou) return;
      terminou = true;
      try { win.destroy(); } catch (e) {}
      fn(arg);
    };
    // Rede de segurança: nada pode deixar o trabalho preso para sempre.
    const guarda = setTimeout(() => encerrar(reject, new Error('Tempo esgotado ao preparar a impressão')), 20000);

    win.webContents.on('did-finish-load', async () => {
      try {
        // Espera as imagens (logo) carregarem, com teto de 3s.
        await win.webContents.executeJavaScript(`new Promise(function(r){
          var imgs = Array.prototype.slice.call(document.images || []).filter(function(i){return !i.complete;});
          if (!imgs.length) return r(true);
          var restam = imgs.length, fim = false;
          function pronto(){ if(fim) return; fim = true; r(true); }
          imgs.forEach(function(im){ im.onload = im.onerror = function(){ if(--restam <= 0) pronto(); }; });
          setTimeout(pronto, 3000);
        })`).catch(() => {});

        // Espera a pagina realmente "desenhar" (dois quadros), para a janela
        // invisivel nao ser impressa em branco em alguns PCs.
        await win.webContents.executeJavaScript(
          'new Promise(function(r){requestAnimationFrame(function(){requestAnimationFrame(function(){r(true);});});})'
        ).catch(() => {});

        // Confere se a impressora escolhida existe de fato no Windows. Um nome que
        // nao bate (uma letra, espaco ou acento diferente) faz o trabalho sumir sem
        // erro visivel. Se nao existir, para aqui e diz o porque.
        let deviceUsado = deviceName;
        let listaImp = [];
        try { listaImp = await win.webContents.getPrintersAsync(); } catch (e) { listaImp = []; }
        const nomes = (listaImp || []).map(p => p.name);

        // Impressoras "virtuais": nao sao bobina. Elas ABREM uma janela de salvar
        // arquivo (PDF/XPS) mesmo no modo silencioso, e essa janela, presa a janela
        // invisivel do cupom, trava o foco do PC (o Alt+Tab emperrado no teste).
        // Nunca imprimimos nelas; pedimos para a loja escolher a termica de verdade.
        const ehVirtual = (nome) => {
          const n = String(nome || '').toLowerCase();
          return n.includes('print to pdf') || n.includes('microsoft xps')
            || n.includes('xps document') || n.includes('onenote')
            || n.includes('fax') || n.includes('pdf24') || n.includes('cutepdf')
            || n.includes('adobe pdf') || n.includes('save as pdf');
        };

        if (deviceName && listaImp.length) {
          if (!nomes.includes(deviceName)) {
            const alvo = String(deviceName).trim().toLowerCase();
            const achou = listaImp.find(p => String(p.name).trim().toLowerCase() === alvo);
            if (achou) {
              deviceUsado = achou.name;
              log('aviso', 'Nome da impressora ajustado de "' + deviceName + '" para "' + achou.name + '".');
            } else {
              throw new Error('A impressora "' + deviceName + '" nao foi encontrada no Windows. '
                + 'Instaladas: ' + (nomes.join(', ') || 'nenhuma') + '. '
                + 'Escolha uma delas nas configuracoes.');
            }
          }
        } else if (!deviceName) {
          // Sem impressora escolhida: NAO caimos na padrao do Windows calados. Em PC
          // sem impressora a padrao e a "Microsoft Print to PDF", que abre a janela de
          // salvar e prende o Alt+Tab. So usamos a padrao se ela for uma termica real.
          const padrao = (listaImp || []).find(p => p.isDefault);
          if (padrao && !ehVirtual(padrao.name)) {
            deviceUsado = padrao.name;
            log('info', 'Nenhuma impressora escolhida, usando a padrao do Windows ("' + padrao.name + '").');
          } else {
            throw new Error('Nenhuma impressora foi escolhida nas configuracoes'
              + (padrao ? ' e a padrao do Windows ("' + padrao.name + '") so gera arquivo, nao imprime em bobina' : '')
              + '. Abra as configuracoes e escolha a sua impressora termica. '
              + 'Instaladas: ' + (nomes.join(', ') || 'nenhuma') + '.');
          }
        }

        // Trava final: se por qualquer caminho o alvo for uma impressora virtual
        // (PDF/XPS/OneNote/Fax), paramos com aviso claro em vez de abrir a janela de
        // salvar arquivo (a causa do Alt+Tab travado no teste sem impressora).
        if (deviceUsado && ehVirtual(deviceUsado)) {
          throw new Error('A impressora "' + deviceUsado + '" nao e de bobina: ela gera '
            + 'um arquivo (PDF/XPS) e abre uma janela de salvar. '
            + 'Escolha a sua impressora termica nas configuracoes.');
        }

        // Mede a altura real do cupom para informar ao Windows o tamanho EXATO do
        // papel. Sem pageSize, o Electron assume A4, e a impressora termica de
        // 80mm recebe o trabalho mas nao imprime nada. Era esse o bug.
        let alturaMm = 0;
        try {
          alturaMm = await win.webContents.executeJavaScript(
            'Math.ceil(Math.max('
            + '(document.body ? document.body.scrollHeight : 0),'
            + '(document.documentElement ? document.documentElement.scrollHeight : 0)'
            + ') * 25.4 / 96)'
          );
        } catch (e) {}
        const MICRON_POR_MM = 1000;
        const larguraFinalMm = Number(larguraMm) || 80;
        // folga de 4mm; com a margem da impressora, 12mm (o topo e o pe que ela nao alcanca)
        const alturaFinalMm = Math.max(40, (Number(alturaMm) || 200) + (margemImpressora ? 12 : 4));
        const cfgPrint = {
          silent: true,
          printBackground: true,
          margins: { marginType },
          copies: Math.max(1, Number(copies) || 1),
          pageSize: {
            width: Math.round(larguraFinalMm * MICRON_POR_MM),
            height: Math.round(alturaFinalMm * MICRON_POR_MM),
          },
        };
        if (deviceUsado) cfgPrint.deviceName = deviceUsado;

        // Diagnostico: registra para onde e em que tamanho o cupom vai. Se algo der
        // errado, esta linha no log diz exatamente o que o programa tentou fazer.
        log('info', 'Enviando para "' + (deviceUsado || 'impressora padrao') + '", '
          + 'papel ' + larguraFinalMm + 'mm x ' + alturaFinalMm + 'mm, '
          + cfgPrint.copies + ' via(s), margem ' + (marginType === 'none' ? 'zero' : 'da impressora') + '.');

        win.webContents.print(cfgPrint, (sucesso, motivo) => {
          clearTimeout(guarda);
          if (sucesso) encerrar(resolve, true);
          else encerrar(reject, new Error('O Windows recusou o trabalho na impressora "'
            + (deviceUsado || 'padrao') + '": ' + (motivo || 'motivo nao informado')));
        });
      } catch (e) {
        clearTimeout(guarda);
        encerrar(reject, e);
      }
    });

    win.webContents.on('did-fail-load', (_e, code, desc) => {
      clearTimeout(guarda);
      encerrar(reject, new Error('Falha ao montar o cupom: ' + (desc || code)));
    });

    // Carrega o HTML na janela invisível.
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(err => {
      clearTimeout(guarda);
      encerrar(reject, err);
    });
  });
}


// ---------- 1.3.0: modo Direto (ESC/POS) ----------
// Manda bytes prontos (src/escpos.js) direto para a fila da impressora, sem
// desenhar pagina. Usa a impressora que ja esta instalada: no Windows, a fila do
// spooler em modo RAW; no Mac, o "lp -o raw" da propria fila. Nao instala nada.
// Qualquer falha vira erro, e quem chamou volta para o modo Normal (imprimirHtml).
const ehVirtualNome = (nome) => {
  const n = String(nome || '').toLowerCase();
  return n.includes('print to pdf') || n.includes('microsoft xps')
    || n.includes('xps document') || n.includes('onenote')
    || n.includes('fax') || n.includes('pdf');
};

// Script do Windows: abre a fila pelo spooler (winspool) e escreve os bytes com
// o tipo de dado RAW, que a impressora recebe sem passar pelo driver de pagina.
// Sucesso e so a linha UAIRAW_OK no stdout: o PowerShell as vezes escreve
// progresso no stderr, e isso nao pode virar "falhou" (o Normal imprimiria de novo).
const PS_RAW = [
  '$ErrorActionPreference = "Stop"',
  '$ProgressPreference = "SilentlyContinue"',
  'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}',
  "Add-Type -TypeDefinition @'",
  'using System;',
  'using System.Runtime.InteropServices;',
  'public class UaiRaw {',
  '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
  '  public class DOCINFO {',
  '    [MarshalAs(UnmanagedType.LPWStr)] public string pDocName;',
  '    [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile;',
  '    [MarshalAs(UnmanagedType.LPWStr)] public string pDataType;',
  '  }',
  '  [DllImport("winspool.drv", EntryPoint = "OpenPrinterW", SetLastError = true, CharSet = CharSet.Unicode)]',
  '  public static extern bool OpenPrinter(string nome, out IntPtr h, IntPtr pd);',
  '  [DllImport("winspool.drv", SetLastError = true)] public static extern bool ClosePrinter(IntPtr h);',
  '  [DllImport("winspool.drv", EntryPoint = "StartDocPrinterW", SetLastError = true, CharSet = CharSet.Unicode)]',
  '  public static extern int StartDocPrinter(IntPtr h, int nivel, [In, MarshalAs(UnmanagedType.LPStruct)] DOCINFO di);',
  '  [DllImport("winspool.drv", SetLastError = true)] public static extern bool EndDocPrinter(IntPtr h);',
  '  [DllImport("winspool.drv", SetLastError = true)] public static extern bool AbortPrinter(IntPtr h);',
  '  [DllImport("winspool.drv", SetLastError = true)] public static extern bool StartPagePrinter(IntPtr h);',
  '  [DllImport("winspool.drv", SetLastError = true)] public static extern bool EndPagePrinter(IntPtr h);',
  '  [DllImport("winspool.drv", SetLastError = true)] public static extern bool WritePrinter(IntPtr h, byte[] b, int n, out int escritos);',
  '  public static string Enviar(string nome, byte[] dados) {',
  '    IntPtr h;',
  '    if (!OpenPrinter(nome, out h, IntPtr.Zero)) return "nao abriu a impressora (erro " + Marshal.GetLastWin32Error() + ")";',
  '    try {',
  '      DOCINFO di = new DOCINFO(); di.pDocName = "UaiPedidos"; di.pDataType = "RAW";',
  '      if (StartDocPrinter(h, 1, di) == 0) return "a impressora recusou o modo RAW (erro " + Marshal.GetLastWin32Error() + ")";',
  '      bool inteiro = false;',
  '      try {',
  '        if (!StartPagePrinter(h)) return "a impressora recusou a pagina (erro " + Marshal.GetLastWin32Error() + ")";',
  '        int escritos;',
  '        bool ok = WritePrinter(h, dados, dados.Length, out escritos);',
  '        int errEscrita = Marshal.GetLastWin32Error();',
  '        EndPagePrinter(h);',
  '        if (!ok || escritos != dados.Length) return "envio incompleto (erro " + errEscrita + ")";',
  '        inteiro = true;',
  // Cupom pela metade e cancelado no spooler: assim o Normal nao soma um pedaco ao cupom inteiro.
  '      } finally { if (inteiro) EndDocPrinter(h); else AbortPrinter(h); }',
  '    } finally { ClosePrinter(h); }',
  '    return "";',
  '  }',
  '}',
  "'@",
  '$r = [UaiRaw]::Enviar($env:UAI_IMPRESSORA, [System.IO.File]::ReadAllBytes($env:UAI_ARQUIVO))',
  'if ($r) { Write-Output $r; exit 2 }',
  'Write-Output "UAIRAW_OK"',
].join('\r\n');

// Marca de sucesso numa linha propria; aceita BOM (\uFEFF) e espacos em volta,
// que o PowerShell 5.1 pode colocar com a saida em UTF-8.
function rawOk(txt) {
  return String(txt || '').split(/\r?\n/).some(l => l.replace(/^\uFEFF/, '').trim() === 'UAIRAW_OK');
}

function rodar(cmd, args, env) {
  const { execFile } = require('child_process');
  return new Promise((resolve, reject) => {
    // 60 s: o Windows compila o envio a cada cupom, e com antivirus olhando pode demorar.
    execFile(cmd, args, { env: Object.assign({}, process.env, env || {}), timeout: 60000, windowsHide: true },
      (err, stdout, stderr) => {
        const out = String(stdout || '');
        const msg = (out + ' ' + String(stderr || '')).replace(/#< CLIXML[\s\S]*/, '').replace(/\s+/g, ' ').trim();
        if (err) {
          // Tempo esgotado: parte do cupom pode ja ter saido. O pedido ainda sai pelo
          // Normal (perder o pedido e pior), mas o aviso deixa isso visivel.
          const pre = err.killed ? 'o Windows nao respondeu em 60 s (pode ter saido um pedaco do cupom). ' : '';
          const e = new Error((pre + msg).slice(0, 300) || err.message); e.stdout = out; reject(e);
        }
        else resolve(out);
      });
  });
}

async function imprimirRaw(bytes, opcoes = {}) {
  const { deviceName = '', copies = 1, onLog } = opcoes;
  const log = (typeof onLog === 'function') ? onLog : function () {};
  const fs = require('fs'), os = require('os'), path = require('path');
  if (!bytes || !bytes.length) throw new Error('cupom vazio');

  // Mesma conferencia do modo Normal: impressora existe, nao e virtual.
  const lista = await listarImpressoras();
  let alvo = '';
  if (deviceName) {
    const achou = lista.find(p => p.nome === deviceName)
      || lista.find(p => String(p.nome).trim().toLowerCase() === String(deviceName).trim().toLowerCase());
    if (!achou) throw new Error('impressora "' + deviceName + '" nao encontrada');
    alvo = achou.nome;
  } else {
    // Sem impressora escolhida o Normal usa a padrao do Windows, que pode ser de
    // folha (A4): o Direto ali sairia como lixo. Entao so com a bobina escolhida.
    throw new Error('nenhuma impressora escolhida no programa');
  }
  if (ehVirtualNome(alvo)) throw new Error('a impressora "' + alvo + '" nao e de bobina');

  const n = Math.max(1, Math.min(10, Number(copies) || 1));
  const dados = n > 1 ? Buffer.concat(Array(n).fill(Buffer.from(bytes))) : Buffer.from(bytes);
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'uaiprint-'));
  const arq = path.join(pasta, 'cupom.bin');
  try {
    fs.writeFileSync(arq, dados);
    log('info', 'Enviando no modo Direto para "' + alvo + '", ' + dados.length + ' bytes, ' + n + ' via(s).');
    if (process.platform === 'win32') {
      const ps1 = path.join(pasta, 'raw.ps1');
      fs.writeFileSync(ps1, '﻿' + PS_RAW, 'utf8');
      const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      let saida = '';
      try {
        saida = await rodar(fs.existsSync(ps) ? ps : 'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1],
          { UAI_IMPRESSORA: alvo, UAI_ARQUIVO: arq });
      } catch (e) {
        // Saiu com erro mas o cupom ja tinha ido inteiro: conta como impresso.
        if (rawOk(e.stdout)) saida = e.stdout; else throw e;
      }
      if (!rawOk(saida)) throw new Error(saida.replace(/\s+/g, ' ').trim().slice(0, 300) || 'sem resposta do Windows');
    } else {
      // Mac (e Linux): CUPS. "-o raw" entrega os bytes sem filtro de pagina.
      await rodar(fs.existsSync('/usr/bin/lp') ? '/usr/bin/lp' : 'lp', ['-d', alvo, '-o', 'raw', '-t', 'UaiPedidos', arq]);
    }
    return true;
  } catch (e) {
    throw new Error('Modo Direto: ' + (e.message || e));
  } finally {
    // o antivirus pode segurar o arquivo por um instante: tenta de novo (o cupom tem dados do cliente)
    try { fs.rmSync(pasta, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (e) {}
  }
}

module.exports = { listarImpressoras, listarImpressorasDetalhado, imprimirHtml, imprimirRaw };
