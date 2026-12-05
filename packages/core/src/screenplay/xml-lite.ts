/**
 * Pure-JS, zero-DOM, zero-FS XML parser with exact 1-based line and column error reporting.
 * Designed for isomorphic Final Draft (.fdx) parsing in Node.js 22 and browsers.
 */

export interface XmlNode {
  tag: string;
  attributes: Record<string, string>;
  children: Array<XmlNode | string>;
  line: number;
  column: number;
}

export class XmlParseError extends Error {
  public readonly line: number;
  public readonly column: number;

  constructor(message: string, line: number, column: number) {
    super(`XML parse error at line ${line}, column ${column}: ${message}`);
    this.name = 'XmlParseError';
    this.line = line;
    this.column = column;
  }
}

export function decodeXmlEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g,
    (match, entity: string) => {
      if (entity === 'amp') return '&';
      if (entity === 'lt') return '<';
      if (entity === 'gt') return '>';
      if (entity === 'quot') return '"';
      if (entity === 'apos') return "'";
      if (entity.startsWith('#x') || entity.startsWith('#X')) {
        const code = Number.parseInt(entity.slice(2), 16);
        return Number.isInteger(code) &&
          code > 0 &&
          code <= 0x10ffff &&
          !(code >= 0xd800 && code <= 0xdfff)
          ? String.fromCodePoint(code)
          : match;
      }
      if (entity.startsWith('#')) {
        const code = Number.parseInt(entity.slice(1), 10);
        return Number.isInteger(code) &&
          code > 0 &&
          code <= 0x10ffff &&
          !(code >= 0xd800 && code <= 0xdfff)
          ? String.fromCodePoint(code)
          : match;
      }
      return match;
    }
  );
}

export function parseXml(source: string): XmlNode {
  const input = source.replace(/^\uFEFF/, '');
  const len = input.length;
  let pos = 0;
  let line = 1;
  let col = 1;

  const advance = (count = 1) => {
    for (let i = 0; i < count && pos < len; i++) {
      if (input[pos] === '\n') {
        line += 1;
        col = 1;
      } else {
        col += 1;
      }
      pos += 1;
    }
  };

  const skipWhitespace = () => {
    while (pos < len && /\s/.test(input[pos]!)) {
      advance(1);
    }
  };

  const startsWith = (str: string) => input.startsWith(str, pos);

  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;

  while (pos < len) {
    if (stack.length === 0) {
      skipWhitespace();
      if (pos >= len) break;
    }

    if (input[pos] !== '<') {
      const startPos = pos;
      const textLine = line;
      const textCol = col;
      while (pos < len && input[pos] !== '<') {
        advance(1);
      }
      const rawText = input.slice(startPos, pos);
      if (stack.length === 0) {
        if (rawText.trim().length > 0) {
          throw new XmlParseError('Unexpected character data outside root element', textLine, textCol);
        }
      } else {
        stack[stack.length - 1]!.children.push(decodeXmlEntities(rawText));
      }
      continue;
    }

    const tagLine = line;
    const tagCol = col;

    // Processing instruction <? ... ?>
    if (startsWith('<?')) {
      const end = input.indexOf('?>', pos + 2);
      if (end === -1) {
        throw new XmlParseError('Unclosed processing instruction "<?"', tagLine, tagCol);
      }
      advance(end + 2 - pos);
      continue;
    }

    // Comment <!-- ... -->
    if (startsWith('<!--')) {
      const end = input.indexOf('-->', pos + 4);
      if (end === -1) {
        throw new XmlParseError('Unclosed XML comment "<!--"', tagLine, tagCol);
      }
      advance(end + 3 - pos);
      continue;
    }

    // CDATA <![CDATA[ ... ]]>
    if (startsWith('<![CDATA[')) {
      const end = input.indexOf(']]>', pos + 9);
      if (end === -1) {
        throw new XmlParseError('Unclosed CDATA section', tagLine, tagCol);
      }
      const cdata = input.slice(pos + 9, end);
      if (stack.length > 0) {
        stack[stack.length - 1]!.children.push(cdata);
      }
      advance(end + 3 - pos);
      continue;
    }

    // DOCTYPE <!DOCTYPE ...>
    if (startsWith('<!DOCTYPE') || startsWith('<!doctype')) {
      let depth = 1;
      advance(9);
      while (pos < len && depth > 0) {
        if (input[pos] === '<') depth += 1;
        else if (input[pos] === '>') depth -= 1;
        advance(1);
      }
      if (depth !== 0) {
        throw new XmlParseError('Unclosed DOCTYPE declaration', tagLine, tagCol);
      }
      continue;
    }

    // Closing tag </Name>
    if (startsWith('</')) {
      advance(2);
      const nameStart = pos;
      while (pos < len && /[A-Za-z0-9_.:-]/.test(input[pos]!)) {
        advance(1);
      }
      const closeName = input.slice(nameStart, pos);
      skipWhitespace();
      if (input[pos] !== '>') {
        throw new XmlParseError(`Expected ">" to close </${closeName}>`, line, col);
      }
      advance(1);

      const top = stack.pop();
      if (!top) {
        throw new XmlParseError(`Unexpected closing tag </${closeName}>`, tagLine, tagCol);
      }
      if (top.tag !== closeName) {
        throw new XmlParseError(
          `Mismatched closing tag </${closeName}>; expected </${top.tag}> opened at line ${top.line}, column ${top.column}`,
          tagLine,
          tagCol
        );
      }
      continue;
    }

    // Opening or self-closing tag <Name attr="val" ... /?>
    advance(1); // consume '<'
    const nameStart = pos;
    while (pos < len && /[A-Za-z0-9_.:-]/.test(input[pos]!)) {
      advance(1);
    }
    const tagName = input.slice(nameStart, pos);
    if (!tagName) {
      throw new XmlParseError('Expected tag name after "<"', tagLine, tagCol);
    }

    const attributes: Record<string, string> = {};
    let selfClosing = false;

    while (pos < len) {
      skipWhitespace();
      if (pos >= len) {
        throw new XmlParseError(`Unclosed start tag <${tagName}>`, tagLine, tagCol);
      }
      if (startsWith('/>')) {
        selfClosing = true;
        advance(2);
        break;
      }
      if (input[pos] === '>') {
        advance(1);
        break;
      }

      const attrLine = line;
      const attrCol = col;
      const attrStart = pos;
      while (pos < len && /[A-Za-z0-9_.:-]/.test(input[pos]!)) {
        advance(1);
      }
      const attrName = input.slice(attrStart, pos);
      if (!attrName) {
        throw new XmlParseError(
          `Malformed attribute in <${tagName}>`,
          attrLine,
          attrCol
        );
      }

      skipWhitespace();
      if (input[pos] !== '=') {
        throw new XmlParseError(
          `Expected "=" after attribute "${attrName}" in <${tagName}>`,
          line,
          col
        );
      }
      advance(1);
      skipWhitespace();

      const quote = input[pos];
      if (quote !== '"' && quote !== "'") {
        throw new XmlParseError(
          `Expected quoted value for attribute "${attrName}" in <${tagName}>`,
          line,
          col
        );
      }
      advance(1);
      const valStart = pos;
      while (pos < len && input[pos] !== quote) {
        advance(1);
      }
      if (pos >= len) {
        throw new XmlParseError(
          `Unterminated attribute value for "${attrName}" in <${tagName}>`,
          attrLine,
          attrCol
        );
      }
      const rawVal = input.slice(valStart, pos);
      advance(1); // closing quote
      attributes[attrName] = decodeXmlEntities(rawVal);
    }

    const node: XmlNode = {
      tag: tagName,
      attributes,
      children: [],
      line: tagLine,
      column: tagCol,
    };

    if (stack.length > 0) {
      stack[stack.length - 1]!.children.push(node);
    } else if (root === null) {
      root = node;
    } else {
      throw new XmlParseError(`Multiple root elements found (<${tagName}>)`, tagLine, tagCol);
    }

    if (!selfClosing) {
      stack.push(node);
    }
  }

  if (stack.length > 0) {
    const unclosed = stack[stack.length - 1]!;
    throw new XmlParseError(
      `Unclosed element <${unclosed.tag}>`,
      unclosed.line,
      unclosed.column
    );
  }

  if (!root) {
    throw new XmlParseError('Empty XML document', 1, 1);
  }

  return root;
}

export function getChildElements(node: XmlNode, tagName?: string): XmlNode[] {
  const result: XmlNode[] = [];
  for (const child of node.children) {
    if (typeof child !== 'string' && (!tagName || child.tag === tagName)) {
      result.push(child);
    }
  }
  return result;
}

export function getTextContent(node: XmlNode): string {
  let out = '';
  for (const child of node.children) {
    if (typeof child === 'string') out += child;
    else out += getTextContent(child);
  }
  return out;
}
