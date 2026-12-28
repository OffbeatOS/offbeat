export interface XmlNode {
  /** Lower case, without a namespace prefix. */
  name: string;
  attrs: ReadonlyMap<string, string>;
  text: string;
  children: XmlNode[];
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,4}));/gi, (whole, dec?: string, hex?: string, name?: string) => {
    if (name) return ENTITIES[name] ?? whole;
    const code = dec ? Number(dec) : parseInt(hex!, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** Far more than any real answer has. Parsing cannot be interrupted, so a hostile answer is given up on early. */
const MAX_TAG = 64 * 1024;
const MAX_DEPTH = 50;
const MAX_NODES = 300_000;

const localName = (name: string) => name.slice(name.indexOf(':') + 1).toLowerCase();

/** Where a tag ends, minding that an attribute's value may hold ">". */
function tagEnd(text: string, from: number): number {
  let quote = '';
  for (let i = from; i < Math.min(text.length, from + MAX_TAG); i++) {
    const c = text[i]!;
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '>') return i;
  }
  return -1;
}

/**
 * Reads the small, plain XML that indexers send: elements, attributes, text, and CDATA. It
 * fetches nothing and knows no custom entities, and gives up on what is
 * too large or too deep, so a hostile answer can do no harm. Null when the text is not XML, was cut
 * off, or was given up on.
 */
export function parseXml(text: string): XmlNode | null {
  const top: XmlNode = { name: '', attrs: new Map(), text: '', children: [] };
  const open = [top];
  let at = 0;
  let nodes = 0;
  while (at < text.length) {
    const here = open[open.length - 1]!;
    const start = text.indexOf('<', at);
    if (start === -1) break;
    if (start > at) here.text += decode(text.slice(at, start));
    const skipTo = (end: string, from: number) => {
      const found = text.indexOf(end, from);
      return found === -1 ? -1 : found + end.length;
    };
    if (text.startsWith('<!--', start)) at = skipTo('-->', start + 4);
    else if (text.startsWith('<?', start)) at = skipTo('?>', start + 2);
    else if (text.startsWith('<![CDATA[', start)) {
      at = skipTo(']]>', start + 9);
      if (at !== -1) here.text += text.slice(start + 9, at - 3);
    } else if (text.startsWith('<!', start)) at = skipTo('>', start + 2);
    else {
      const end = tagEnd(text, start + 1);
      if (end === -1) return null;
      const inside = text.slice(start + 1, end);
      at = end + 1;
      if (inside.startsWith('/')) {
        if (open.length === 1 || localName(inside.slice(1).trim()) !== here.name) return null;
        open.pop();
        continue;
      }
      const name = inside.match(/^[^\s/>]+/)?.[0];
      if (!name) return null;
      const attrs = new Map<string, string>();
      for (const [, key, double, single] of inside.slice(name.length).matchAll(/(?<=[\s"'])([^\s=/"']+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        if (++nodes > MAX_NODES) return null;
        attrs.set(localName(key!), decode(double ?? single ?? ''));
      }
      if (++nodes > MAX_NODES || open.length > MAX_DEPTH) return null;
      const node: XmlNode = { name: localName(name), attrs, text: '', children: [] };
      here.children.push(node);
      if (!inside.endsWith('/')) open.push(node);
    }
    if (at === -1) return null;
  }
  return open.length === 1 ? (top.children[0] ?? null) : null;
}

export const childrenOf = (node: XmlNode | undefined, name: string): XmlNode[] => node?.children.filter((c) => c.name === name) ?? [];
export const textOf = (node: XmlNode, name: string): string => childrenOf(node, name)[0]?.text.trim() ?? '';
