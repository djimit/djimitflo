import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import page from './TextGuard.html?raw';
import client from './textguard-client.js?raw';

// Only execute the checked-in document. Input is always assigned via textarea.value.
function createTool() {
  const dom = new JSDOM(page, { runScripts: 'outside-only' });
  dom.window.eval(client);
  const doc = dom.window.document;
  const src = doc.querySelector<HTMLTextAreaElement>('#src')!;
  const out = doc.querySelector<HTMLTextAreaElement>('#out')!;
  const set = (value: string) => {
    src.value = value;
    src.dispatchEvent(new dom.window.Event('input'));
    return out.value;
  };
  return { doc, src, out, set, close: () => dom.window.close() };
}

describe('TextGuard', () => {
  it('uses an external script under the production script policy', () => {
    const doc = new JSDOM(page).window.document;
    expect(doc.scripts).toHaveLength(1);
    expect(doc.scripts[0].getAttribute('src')).toBe('TEXTGUARD_SCRIPT_URL');
    expect(doc.scripts[0].textContent).toBe('');
    expect(page).toContain("script-src 'self'");
    expect(page).toContain("connect-src 'none'");
  });

  it('removes hidden characters, directional codes and typographic quotes by default', () => {
    const { doc, src, out, set, close } = createTool();
    const raw = '\ufeffA\u200bB\u00ad\u00a0👩‍💻 می‌خواهم\u202e\u{e0061}“x” – y\n<img src=x>';
    expect(set(raw)).toBe('AB 👩‍💻 می‌خواهم"x" - y\n<img src=x>');
    expect(src.value).toBe(raw);
    expect(doc.querySelector('img')).toBeNull();
    doc.querySelector<HTMLInputElement>('#controls')!.click();
    doc.querySelector<HTMLInputElement>('#punct')!.click();
    expect(out.value).toBe('AB 👩‍💻 می‌خواهم\u202e\u{e0061}“x” – y\n<img src=x>');
    expect(doc.body.textContent).toContain('niet toetsbaar');
    close();
  });

  it('tidies spacing in prose but leaves code and URLs alone', () => {
    const { doc, set, close } = createTool();
    expect(set('Dit  is een zin , met fout .  \nTwee   spaties!')).toBe('Dit is een zin, met fout.\nTwee spaties!');
    expect(set('```\na  =  1 ;\n```\n    x  ,  y\n`a  b` ,c\nzie https://x.nl/a  b .')).toBe('```\na  =  1 ;\n```\n    x  ,  y\n`a  b` ,c\nzie https://x.nl/a  b .');
    doc.querySelector<HTMLInputElement>('#tidy')!.click();
    expect(set('a  b')).toBe('a  b');
    close();
  });

  it('counts repeats, caps details and clears stale copy on oversized input', () => {
    const { doc, src, out, set, close } = createTool();
    set('Een twee drie. Een twee drie.');
    expect(doc.querySelector('#after')!.textContent).toContain('1 herhaalde');
    set('\u200b'.repeat(101));
    expect(doc.querySelectorAll('li')).toHaveLength(100);
    set('woord');
    expect(set('a'.repeat(100001))).toBe('');
    expect(doc.querySelector<HTMLButtonElement>('#copy')!.disabled).toBe(true);
    doc.querySelector<HTMLButtonElement>('#clear')!.click();
    expect(src.value + out.value).toBe('');
    close();
  });
});
