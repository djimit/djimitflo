'use strict';
const byId = id => document.getElementById(id);
const source = byId('src'), output = byId('out'), copy = byId('copy');
const options = Array.from(document.querySelectorAll('input'));
const punctuation = new Map(Array.from('“”‘’–—', (c,i) => [c, i < 2 ? '"' : i < 4 ? "'" : '-']));
function classify(c, first) {
  if (c === '\u200b' || c === '\u00ad' || (first && c === '\ufeff'))
    return ['hidden', '', c === '\u200b' ? 'Nulbreedtespatie' : c === '\u00ad' ? 'Zacht afbreekteken' : 'BOM'];
  if (c !== ' ' && /\p{Zs}/u.test(c)) return ['spaces', ' ', 'Bijzondere spatie'];
  if (punctuation.has(c)) return ['punct', punctuation.get(c), 'Typografie'];
  if (/\p{Bidi_Control}/u.test(c)) return ['controls', '', 'Richtingscode'];
  if (/[\u{e0001}\u{e0020}-\u{e007f}]/u.test(c)) return ['controls', '', 'Tagteken'];
  if (c !== '\n' && c !== '\t' && /[\p{Cf}\p{Cc}\p{Default_Ignorable_Code_Point}]/u.test(c))
    return [null, c, 'Opmaak of besturing'];
  return null;
}
// Local, rule-based tidy (no model, no network): trailing spaces, repeated spaces and a space before , . ; : ! ? are fixed
// in prose lines. Fenced code, indented code and lines with inline code or a URL are left exactly as they are.
function tidy(text) {
  let fenced = false, lines = 0;
  const out = text.split('\n').map(line => {
    if (/^\s*```/.test(line)) { fenced = !fenced; return line; }
    if (fenced || /^( {4}|\t)/.test(line)) return line;
    let fixed = line.replace(/[ \t]+$/, '');
    if (!/`|:\/\//.test(fixed)) {
      fixed = fixed.replace(/(\S) {2,}(?=\S)/g, '$1 ').replace(/(\S) +([,.;:!?])(?=\s|$)/g, '$1$2');
    }
    if (fixed !== line) lines++;
    return fixed;
  });
  return [out.join('\n'), lines];
}
function metrics(text) {
  if (!text) return 'Geen tekst';
  const words = text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || [];
  const seen = new Set();
  for (let i=2; i<words.length; i++) seen.add(words.slice(i-2,i+1).join(' '));
  const repeats = Math.max(0, words.length-2) - seen.size;
  return Array.from(text).length + ' tekens · ' + words.length + ' woorden · ' + repeats + ' herhaalde woordgroepen';
}
function render() {
  const text = source.value;
  byId('demo').disabled = !!text;
  byId('status').textContent = '';
  byId('findings').replaceChildren();
  output.value = '';
  copy.disabled = true;
  if (text.length > 100000) {
    for (const id of ['count','before','after','changed']) byId(id).textContent = '';
    byId('summary').textContent = 'Niet geanalyseerd';
    byId('status').textContent = 'Te lang. Verdeel de tekst in stukken van maximaal 100.000 UTF-16-eenheden.';
    return;
  }
  let line=1, column=1, count=0, changed=0, result='';
  const enabled = new Set(options.filter(el=>el.checked).map(el=>el.id));
  for (const c of text) {
    const rule = classify(c, line===1 && column===1);
    if (rule) {
      const [id, replacement, label] = rule;
      const apply = enabled.has(id);
      result += apply ? replacement : c;
      if (apply) changed++;
      if (++count <= 100) {
        const item = document.createElement('li');
        const code = c.codePointAt(0).toString(16).toUpperCase().padStart(4,'0');
        const action = !apply ? 'behouden' : replacement === '' ? 'verwijderd' : 'vervangen';
        item.textContent = 'Regel '+line+', kolom '+column+' · U+'+code+' · '+label+' · '+action;
        byId('findings').append(item);
      }
    } else result += c;
    if (c === '\n') { line++; column=1; } else column++;
  }
  if (enabled.has('tidy')) { const [t, n] = tidy(result); result = t; changed += n; }
  output.value = result;
  byId('count').textContent = count + ' bevindingen';
  byId('changed').textContent = changed + ' wijzigingen';
  byId('before').textContent = metrics(text);
  byId('after').textContent = metrics(result);
  byId('summary').textContent = 'Tekeninspectie (' + count + ')' + (count>100 ? ' · eerste 100 getoond' : '');
  copy.disabled = !result;
}
source.addEventListener('input',render);
options.forEach(el=>el.addEventListener('change',render));
byId('demo').onclick = () => {
  if (source.value) return;
  source.value = '“Artikel\u00a06” — data\u200bkwaliteit en trans\u00adparantie.\nDeze tekst blijft staan. Deze tekst blijft staan. 👩‍💻';
  render();
};
byId('clear').onclick = () => {
  source.value='';
  byId('audit').open=false;
  render();
  source.focus();
};
// The opaque sandbox does not grant asynchronous clipboard access.
// Copy the user-selected result during the gesture, or leave it selected.
copy.onclick = () => {
  if (!output.value) return;
  output.focus();
  output.select();
  let copied = false;
  try { copied = document.execCommand('copy'); } catch { /* use manual selection */ }
  byId('status').textContent = copied ? 'Gekopieerd' : 'Kopieer de selectie handmatig.';
};
render();
