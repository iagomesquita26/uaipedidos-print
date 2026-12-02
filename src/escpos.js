'use strict';
/*
 * escpos.js (1.3.0, modo Direto)
 * Traduz as vias que o nucleo monta (o MESMO HTML do painel, com tudo que a loja
 * escolheu na aba Impressao) em comandos ESC/POS, a lingua das impressoras
 * termicas. Assim o cupom sai com a fonte da propria impressora, letra nitida e
 * corte de papel de verdade, sem passar pelo desenho de pagina do sistema.
 *
 * Nao instala nada e nao mexe no modo Normal: se qualquer coisa der errado aqui,
 * quem chamou volta para o modo Normal (imprimirHtml) na hora.
 *
 * O HTML das vias e "plano": uma lista de <div class="..."> sem divs dentro de
 * divs. Cada div vira uma ou mais linhas no papel:
 *   c (centro), b (negrito), sep (tracejado), cat (categoria), it (item),
 *   desc, opc, obs, lin (texto a esquerda e valor a direita), feedpont.
 *   style="font-size:Xem" vira letra dupla (altura e/ou largura).
 */

// ---------- texto ----------

// Codigo de pagina 850 (Latin-1 do DOS), que quase toda termica conhece (ESC t 2).
const CP850 = {
  'Ç':0x80,'ü':0x81,'é':0x82,'â':0x83,'ä':0x84,'à':0x85,'å':0x86,'ç':0x87,'ê':0x88,'ë':0x89,
  'è':0x8A,'ï':0x8B,'î':0x8C,'ì':0x8D,'Ä':0x8E,'Å':0x8F,'É':0x90,'æ':0x91,'Æ':0x92,'ô':0x93,
  'ö':0x94,'ò':0x95,'û':0x96,'ù':0x97,'ÿ':0x98,'Ö':0x99,'Ü':0x9A,'ø':0x9B,'£':0x9C,'Ø':0x9D,
  '×':0x9E,'á':0xA0,'í':0xA1,'ó':0xA2,'ú':0xA3,'ñ':0xA4,'Ñ':0xA5,'ª':0xA6,'º':0xA7,'¿':0xA8,
  '®':0xA9,'¬':0xAA,'½':0xAB,'¼':0xAC,'¡':0xAD,'«':0xAE,'»':0xAF,'Á':0xB5,'Â':0xB6,'À':0xB7,
  '©':0xB8,'¢':0xBD,'¥':0xBE,'ã':0xC6,'Ã':0xC7,'Ê':0xD2,'Ë':0xD3,'È':0xD4,'Í':0xD6,'Î':0xD7,
  'Ï':0xD8,'Ì':0xDE,'Ó':0xE0,'ß':0xE1,'Ô':0xE2,'Ò':0xE3,'õ':0xE4,'Õ':0xE5,'µ':0xE6,'Ú':0xE9,
  'Û':0xEA,'Ù':0xEB,'ý':0xEC,'Ý':0xED,'°':0xF8,'·':0xFA,
};
// Sinais que nao existem na impressora viram o parecido mais simples.
const TROCAS = {
  '—':'-','–':'-','−':'-','•':'*','…':'...','“':'"','”':'"',
  '‘':"'",'’':"'",' ':' ',' ':' ',' ':' ','€':'EUR','→':'->',
};

function decodificar(s) {
  return String(s || '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0*39;/g, "'").replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

// Texto puro de um pedaco de HTML (tira tags, <br> vira quebra de linha).
// Letras que a impressora nao tem (emoji etc.) somem aqui, antes de medir as
// linhas, para nao sobrar espaco duplo no lugar delas.
function textoDe(html) {
  // Como no navegador: quebra de linha crua no HTML e espaco; so o <br> pula linha.
  const t = decodificar(String(html || '').replace(/[\r\n]+/g, ' ').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, ''))
    // tab e espacos especiais (colados de planilha) viram espaco, como no navegador
    .replace(/[\t\v\f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/g, ' ');
  return Array.from(t).filter(ch => ch === '\n' || byteDe(ch, true).length).join('')
    .replace(/[ \t\r]+/g, ' ').replace(/ ?\n ?/g, '\n');
}

// Uma letra para o byte da impressora. Sem acento conhecido: tira o acento; se
// ainda assim nao for texto simples (emoji etc.), some.
function byteDe(ch, comAcento) {
  const c = ch.charCodeAt(0);
  if (c >= 0x20 && c < 0x7F) return [c];
  if (TROCAS[ch]) return Array.from(TROCAS[ch]).map(x => x.charCodeAt(0));
  if (comAcento && CP850[ch] != null) return [CP850[ch]];
  const sem = ch.normalize('NFD').replace(/[̀-ͯ]/g, '');
  if (sem && sem !== ch && sem.charCodeAt(0) >= 0x20 && sem.charCodeAt(0) < 0x7F) return [sem.charCodeAt(0)];
  if (ch === 'º' || ch === '°') return [0x6F]; // "o"
  if (ch === 'ª') return [0x61];
  return [];
}
// Largura do texto em colunas, contando so o que vai sair no papel.
function largura(s, comAcento) {
  let n = 0;
  for (const ch of String(s)) n += byteDe(ch, comAcento).length;
  return n;
}

// Quebra um texto em linhas de no maximo "cols" colunas, sem cortar palavra
// (a nao ser que a palavra sozinha seja maior que a linha).
function quebrar(texto, cols, comAcento) {
  const saida = [];
  String(texto).split('\n').forEach(par => {
    const palavras = par.split(' ').filter(p => p !== '');
    let linha = '';
    palavras.forEach(p => {
      while (largura(p, comAcento) > cols) {
        if (linha) { saida.push(linha); linha = ''; }
        const ch = Array.from(p);
        let corte = '', i = 0;
        while (i < ch.length && largura(corte + ch[i], comAcento) <= cols) corte += ch[i++];
        saida.push(corte);
        p = ch.slice(i).join('');
      }
      if (!p) return;
      const tent = linha ? linha + ' ' + p : p;
      if (largura(tent, comAcento) <= cols) linha = tent;
      else { saida.push(linha); linha = p; }
    });
    if (linha || !palavras.length) saida.push(linha);
  });
  return saida;
}

// ---------- comandos ----------

const ESC = 0x1B, GS = 0x1D, FS = 0x1C, LF = 0x0A;

function novoBuffer(comAcento) {
  const b = [];
  return {
    b,
    raw(...xs) { xs.forEach(x => b.push(x & 0xFF)); },
    texto(s) { for (const ch of String(s)) byteDe(ch, comAcento).forEach(x => b.push(x)); },
    lf() { b.push(LF); },
  };
}

// Tamanho da letra a partir do font-size relativo (em) do HTML do painel.
// largura x altura: 1 = normal, 2 = dupla.
function tamanhoDe(em) {
  if (em >= 1.7) return { w: 2, h: 2 };
  if (em >= 1.15) return { w: 1, h: 2 };
  return { w: 1, h: 1 };
}

function atributos(attrs) {
  const cls = ((attrs.match(/class="([^"]*)"/) || [])[1] || '').split(/\s+/).filter(Boolean);
  const style = (attrs.match(/style="([^"]*)"/) || [])[1] || '';
  const tem = c => cls.indexOf(c) >= 0;
  const fs = style.match(/font-size:\s*([\d.]+)em/);
  let em = fs ? Number(fs[1]) : 1;
  if (tem('opc') || tem('obs') || tem('cat')) em = Math.min(em, 0.9);
  const al = style.match(/text-align:\s*(left|center|right)/);
  return {
    tem,
    em,
    centro: tem('c') || (al && al[1] === 'center') || tem('corte-tx') || tem('feedpont'),
    direita: !!(al && al[1] === 'right'),
    negrito: tem('b') || tem('obs') || tem('cat') || /font-weight:\s*(bold|[6-9]00)/.test(style),
    maiusculo: tem('obs') || tem('cat') || /text-transform:\s*uppercase/.test(style),
  };
}

/*
 * Monta os bytes de um papel com uma ou mais vias.
 * opcoes:
 *   largura      mm do rolo (80 ou 58; o resto cai no mais perto)
 *   colunas      forca o numero de colunas (sem isso: 48 no 80 mm, 32 no 58 mm)
 *   corteVias    'manual' (padrao: so o "CORTE AQUI" entre as vias), 'auto'
 *                (corte total entre as vias tambem) ou 'parcial' (corte parcial
 *                entre as vias: ficam presas por um pedacinho). O fim e sempre
 *                corte total.
 *   margemTopo, margemBaixo, espacoFim   mm, como na aba Impressao
 *   compacto     linhas mais juntas (densidade compacta)
 *   acentos      true (padrao): pagina 850 com acentos; false: tudo sem acento
 *   cortar       true (padrao): corta o papel no fim
 */
function montarBytes(vias, opcoes = {}) {
  const lista = (Array.isArray(vias) ? vias : [vias]).filter(v => v && v.corpo);
  if (!lista.length) throw new Error('sem vias para imprimir');
  const largMm = Number(opcoes.largura) || 80;
  const COLS = Number(opcoes.colunas) || (largMm >= 70 ? 48 : 32);
  const comAcento = opcoes.acentos !== false;
  const cortar = opcoes.cortar !== false;
  const out = novoBuffer(comAcento);
  const avancoMm = mm => {
    let pontos = Math.round(Math.max(0, Number(mm) || 0) * 8); // 203 dpi = 8 pontos por mm
    while (pontos > 0) { const n = Math.min(255, pontos); out.raw(ESC, 0x4A, n); pontos -= n; }
  };
  const alinhar = a => out.raw(ESC, 0x61, a);       // 0 esq, 1 centro, 2 dir
  const negrito = on => out.raw(ESC, 0x45, on ? 1 : 0);
  const tamanho = t => out.raw(GS, 0x21, ((t.w - 1) << 4) | (t.h - 1));
  const normal = () => { alinhar(0); negrito(false); tamanho({ w: 1, h: 1 }); };
  const linhaDe = (ch, cols) => ch.repeat(cols);

  out.raw(ESC, 0x40);                                // reinicia a impressora
  // Impressoras genericas (placa chinesa) ligam com o modo de letras chinesas: ali
  // um byte de acento junta com a letra seguinte e vira um ideograma. FS . desliga.
  out.raw(FS, 0x2E);
  out.raw(ESC, 0x52, 0);                             // letras do padrao internacional (EUA)
  if (comAcento) out.raw(ESC, 0x74, 2);              // pagina 850
  if (opcoes.compacto) out.raw(ESC, 0x33, 26); else out.raw(ESC, 0x32);
  avancoMm(opcoes.margemTopo);

  lista.forEach((via, iv) => {
    if (iv > 0) {
      normal();
      out.texto(linhaDe('=', COLS)); out.lf();
      alinhar(1); out.texto('- - - CORTE AQUI - - -'); out.lf();
      if (opcoes.corteVias === 'auto' || opcoes.corteVias === 'parcial') {
        avancoMm((Number(opcoes.margemBaixo) || 0) + (Number(opcoes.espacoFim) || 0));
        // avanca ate a faca e corta: total (65) ou parcial (66, deixa um pedacinho
        // preso, as vias do mesmo pedido saem juntas e destacam na mao)
        out.raw(GS, 0x56, opcoes.corteVias === 'parcial' ? 66 : 65, 4);
        avancoMm(opcoes.margemTopo);
      } else {
        out.lf();
      }
    }
    // Texto fora de uma div ou div dentro de div: o cupom mudou de formato. Em vez
    // de sumir com parte do pedido so no Direto, desiste e o Normal imprime.
    const sobra = t => { if (textoDe(t).trim()) throw new Error('formato do cupom desconhecido'); };
    const re = /<div([^>]*)>([\s\S]*?)<\/div>/gi;
    let m, fimAnt = 0;
    const corpo = String(via.corpo);
    while ((m = re.exec(corpo))) {
      sobra(corpo.slice(fimAnt, m.index)); fimAnt = re.lastIndex;
      const a = atributos(m[1]);
      const inner = m[2];
      if (/<div\b/i.test(inner)) throw new Error('formato do cupom desconhecido');
      if (a.tem('feedpont') || a.tem('corte-pg') || a.tem('corte')) continue;
      normal();
      if (a.tem('sep')) { out.texto(linhaDe('-', COLS)); out.lf(); continue; }
      const t = tamanhoDe(a.em);
      const cols = Math.floor(COLS / t.w);
      negrito(a.negrito);
      tamanho(t);
      const caixa = s => a.maiusculo ? s.toUpperCase() : s;

      if (a.tem('lin')) {
        // Duas colunas: texto a esquerda e valor encostado na direita.
        const spans = [];
        const rs = /<span([^>]*)>([\s\S]*?)<\/span>/gi;
        let s;
        while ((s = rs.exec(inner))) spans.push(caixa(textoDe(s[2]).trim()));
        // Formato que nao conhecemos (sem span, mais de 2, texto fora): volta ao Normal.
        if (!spans.length || spans.length > 2 || textoDe(inner.replace(rs, '')).trim()) throw new Error('formato do cupom desconhecido');
        const esq = spans[0] || '';
        const dir = spans.length > 1 ? spans[spans.length - 1] : '';
        let ld = largura(dir, comAcento);
        if (ld > cols - 8) {
          // Valor grande demais para dividir a linha: texto em cima, valor embaixo a direita.
          quebrar(esq, cols, comAcento).forEach(l => { out.texto(l); out.lf(); });
          quebrar(dir, cols, comAcento).forEach(l => { out.texto(' '.repeat(Math.max(0, cols - largura(l, comAcento))) + l); out.lf(); });
          continue;
        }
        const linhas = quebrar(esq, Math.max(8, cols - (ld ? ld + 1 : 0)), comAcento);
        linhas.forEach((l, i) => {
          if (i === linhas.length - 1 && ld) {
            const vazio = cols - largura(l, comAcento) - ld;
            if (vazio >= 1) { out.texto(l + ' '.repeat(vazio) + dir); out.lf(); }
            else { out.texto(l); out.lf(); out.texto(' '.repeat(Math.max(0, cols - ld)) + dir); out.lf(); }
          } else { out.texto(l); out.lf(); }
        });
        continue;
      }

      if (/<img\b/i.test(inner) && !textoDe(inner).trim()) continue; // logo: fica para depois
      let texto = caixa(textoDe(inner).trim());
      if (!texto) continue;
      if (a.tem('cat')) { out.lf(); }
      const recuo = a.tem('opc') ? '  ' : '';
      alinhar(a.centro ? 1 : (a.direita ? 2 : 0));
      quebrar(texto, cols - recuo.length, comAcento).forEach(l => { out.texto(recuo + l); out.lf(); });
      if (a.tem('cat')) { normal(); out.texto(linhaDe('-', Math.min(COLS, Math.max(8, largura(texto, comAcento))))); out.lf(); }
    }
    sobra(corpo.slice(fimAnt));
  });

  normal();
  avancoMm((Number(opcoes.margemBaixo) || 0) + (Number(opcoes.espacoFim) || 0));
  if (cortar) out.raw(GS, 0x56, 65, 4);              // avanca ate a faca e corta
  else { out.lf(); out.lf(); out.lf(); }
  out.raw(ESC, 0x40);   // devolve a impressora ao padrao (pagina, espacamento) para outros programas
  return Buffer.from(out.b);
}

// Preferencias resolvidas (render.normalizarCfg) para as opcoes acima.
// O corte entre as vias vem da loja ("Corte entre as vias" na aba Impressao):
// manual (sem corte), auto (corte total) ou parcial (vias presas por um pedacinho).
// Impressora sem corte parcial costuma fazer corte total ou nao cortar; segue no Direto.
function opcoesDoCfg(n) {
  const av = (n && n.av) || {};
  return {
    largura: n && n.largura,
    corteVias: (av.corte_vias === 'auto' || av.corte_vias === 'parcial') ? av.corte_vias : 'manual',
    margemTopo: n && n.margem_topo,
    margemBaixo: n && n.margem_baixo,
    espacoFim: Math.min(40, Math.max(0, Number(av.espaco_fim) || 0)),
    compacto: av.densidade === 'compacto',
  };
}

// Mostra os bytes como o papel vai sair (para conferir sem impressora): respeita
// centro/direita e a letra larga (cada letra ocupa duas colunas). Letra alta
// aparece com "^" na margem; negrito, com "*".
function previa(buf, colunas) {
  const COLS = Number(colunas) || 48;
  const inv = {};
  Object.keys(CP850).forEach(k => { inv[CP850[k]] = k; });
  const linhas = [];
  let al = 0, w = 1, h = 1, neg = false, atual = '', marcaAlto = false, marcaNeg = false;
  const fecha = () => {
    let t = w === 2 ? Array.from(atual).join(' ') : atual;
    const sobra = Math.max(0, COLS - t.length);
    if (al === 1) t = ' '.repeat(Math.floor(sobra / 2)) + t;
    else if (al === 2) t = ' '.repeat(sobra) + t;
    linhas.push((marcaAlto ? '^' : ' ') + (marcaNeg ? '*' : ' ') + '|' + t.padEnd(COLS) + '|');
    atual = ''; marcaAlto = false; marcaNeg = false;
  };
  let i = 0;
  while (i < buf.length) {
    const c = buf[i];
    if (c === FS) { i += 2; continue; }
    if (c === ESC || c === GS) {
      const cmd = buf[i + 1], n = buf[i + 2];
      const tam = (c === GS && cmd === 0x56) ? 4 : (c === ESC && (cmd === 0x40 || cmd === 0x32)) ? 2 : 3;
      if (c === GS && cmd === 0x56) linhas.push('  ' + (n === 66 ? '✂ - '.repeat(Math.floor(COLS / 4) + 1) + '(parcial)' : '✂ '.repeat(Math.floor(COLS / 2) + 1)));
      else if (c === GS && cmd === 0x21) { w = (n >> 4) + 1; h = (n & 15) + 1; }
      else if (c === ESC && cmd === 0x61) al = n;
      else if (c === ESC && cmd === 0x45) neg = !!n;
      else if (c === ESC && cmd === 0x4A) linhas.push('  [avanço ' + Math.round(n / 8) + ' mm]');
      i += tam;
      continue;
    }
    if (c === LF) fecha();
    else {
      atual += c < 0x80 ? String.fromCharCode(c) : (inv[c] || '?');
      if (h === 2) marcaAlto = true;
      if (neg) marcaNeg = true;
    }
    i++;
  }
  if (atual) fecha();
  return linhas.join('\n');
}

module.exports = { montarBytes, opcoesDoCfg, previa, quebrar, largura };
