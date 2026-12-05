import dgram from 'node:dgram';

export type OscArg =
  | { type: 'i'; value: number }
  | { type: 'f'; value: number }
  | { type: 's'; value: string }
  | { type: 'b'; value: Buffer }
  | { type: 'T'; value: true }
  | { type: 'F'; value: false };

export interface OscMessage {
  kind: 'message';
  address: string;
  args: OscArg[];
}

export interface OscBundle {
  kind: 'bundle';
  timetag: bigint;
  elements: OscPacket[];
}

export type OscPacket = OscMessage | OscBundle;

const IMMEDIATE_TIMETAG = 1n;

const MAX_OSC_BUNDLE_DEPTH = 32;

/**
 * Encodes an OSC 1.0 string with exact 4-byte null termination padding:
 * Always appends 4 - (byteLen % 4) null bytes (so len=4 -> 8 bytes with 4 trailing nulls).
 */
export function encodeOscString(value: string): Buffer {
  if (value.includes('\0')) {
    throw new Error('OSC string must not contain embedded NUL (\\0) bytes');
  }
  const utf8 = Buffer.from(value, 'utf8');
  const padLen = 4 - (utf8.length % 4);
  const out = Buffer.alloc(utf8.length + padLen);
  utf8.copy(out, 0);
  return out;
}

/**
 * Decodes a 4-byte padded OSC 1.0 string starting at offset.
 */
export function decodeOscString(buf: Buffer, offset: number): { value: string; nextOffset: number } {
  const zeroIdx = buf.indexOf(0, offset);
  if (zeroIdx < 0) {
    throw new Error(`Unterminated OSC string at offset ${offset}`);
  }
  const value = buf.toString('utf8', offset, zeroIdx);
  const byteLen = zeroIdx - offset;
  const padLen = 4 - (byteLen % 4);
  const nextOffset = offset + byteLen + padLen;
  if (nextOffset > buf.length) {
    throw new Error(`Truncated OSC string padding at offset ${offset}`);
  }
  return { value, nextOffset };
}

/**
 * Encodes a spec-compliant OSC 1.0 message buffer.
 */
export function encodeOscMessage(address: string, args: readonly OscArg[] = []): Buffer {
  if (!address.startsWith('/')) {
    throw new Error(`OSC address must start with '/': ${address}`);
  }

  const addrBuf = encodeOscString(address);
  let typeTags = ',';
  const argBuffers: Buffer[] = [];

  for (const arg of args) {
    typeTags += arg.type;
    switch (arg.type) {
      case 'i': {
        if (!Number.isFinite(arg.value)) {
          throw new Error(`OSC int32 argument must be finite: ${arg.value}`);
        }
        const intVal = Math.trunc(arg.value);
        if (intVal < -2147483648 || intVal > 2147483647) {
          throw new Error(
            `OSC int32 argument out of range [-2147483648, 2147483647]: ${arg.value}`
          );
        }
        const b = Buffer.alloc(4);
        b.writeInt32BE(intVal, 0);
        argBuffers.push(b);
        break;
      }
      case 'f': {
        if (!Number.isFinite(arg.value)) {
          throw new Error(`OSC float32 argument must be finite: ${arg.value}`);
        }
        const b = Buffer.alloc(4);
        b.writeFloatBE(arg.value, 0);
        argBuffers.push(b);
        break;
      }
      case 's': {
        argBuffers.push(encodeOscString(arg.value));
        break;
      }
      case 'b': {
        const raw = arg.value;
        const padLen = (4 - (raw.length % 4)) % 4;
        const b = Buffer.alloc(4 + raw.length + padLen);
        b.writeInt32BE(raw.length, 0);
        raw.copy(b, 4);
        argBuffers.push(b);
        break;
      }
      case 'T':
      case 'F':
        // Zero-byte payload in OSC 1.0
        break;
    }
  }

  const tagBuf = encodeOscString(typeTags);
  return Buffer.concat([addrBuf, tagBuf, ...argBuffers]);
}

/**
 * Encodes a spec-compliant OSC 1.0 #bundle buffer.
 */
export function encodeOscBundle(
  elements: readonly (Buffer | OscPacket)[],
  timetag: bigint = IMMEDIATE_TIMETAG
): Buffer {
  const header = Buffer.alloc(16);
  header.write('#bundle\0', 0, 8, 'ascii');
  header.writeBigUInt64BE(timetag, 8);

  const parts: Buffer[] = [header];
  for (const el of elements) {
    const payload = Buffer.isBuffer(el)
      ? el
      : el.kind === 'message'
        ? encodeOscMessage(el.address, el.args)
        : encodeOscBundle(el.elements, el.timetag);
    const sizeBuf = Buffer.alloc(4);
    sizeBuf.writeInt32BE(payload.length, 0);
    parts.push(sizeBuf, payload);
  }
  return Buffer.concat(parts);
}

/**
 * Decodes an OSC 1.0 message or #bundle packet.
 */
export function decodeOscPacket(buffer: Buffer, depth = 0): OscPacket {
  if (depth > MAX_OSC_BUNDLE_DEPTH) {
    throw new Error(`OSC bundle nesting depth exceeded maximum (${MAX_OSC_BUNDLE_DEPTH})`);
  }
  if (buffer.length >= 16 && buffer.toString('ascii', 0, 8) === '#bundle\0') {
    const timetag = buffer.readBigUInt64BE(8);
    const elements: OscPacket[] = [];
    let offset = 16;
    while (offset + 4 <= buffer.length) {
      const len = buffer.readInt32BE(offset);
      offset += 4;
      if (len < 0 || offset + len > buffer.length) {
        throw new Error(`Invalid OSC bundle element length ${len} at offset ${offset - 4}`);
      }
      const slice = buffer.subarray(offset, offset + len);
      elements.push(decodeOscPacket(slice, depth + 1));
      offset += len;
    }
    return { kind: 'bundle', timetag, elements };
  }

  const addrRes = decodeOscString(buffer, 0);
  if (!addrRes.value.startsWith('/')) {
    throw new Error(`Invalid OSC message address: "${addrRes.value}"`);
  }

  let offset = addrRes.nextOffset;
  const args: OscArg[] = [];

  if (offset < buffer.length) {
    const tagRes = decodeOscString(buffer, offset);
    offset = tagRes.nextOffset;
    if (!tagRes.value.startsWith(',')) {
      throw new Error(`Invalid OSC type tag string: "${tagRes.value}"`);
    }
    const tags = tagRes.value.slice(1);
    for (const tag of tags) {
      switch (tag) {
        case 'i': {
          if (offset + 4 > buffer.length) throw new Error('Truncated OSC int32');
          args.push({ type: 'i', value: buffer.readInt32BE(offset) });
          offset += 4;
          break;
        }
        case 'f': {
          if (offset + 4 > buffer.length) throw new Error('Truncated OSC float32');
          args.push({ type: 'f', value: buffer.readFloatBE(offset) });
          offset += 4;
          break;
        }
        case 's': {
          const strRes = decodeOscString(buffer, offset);
          args.push({ type: 's', value: strRes.value });
          offset = strRes.nextOffset;
          break;
        }
        case 'b': {
          if (offset + 4 > buffer.length) throw new Error('Truncated OSC blob length');
          const len = buffer.readInt32BE(offset);
          offset += 4;
          const padLen = (4 - (len % 4)) % 4;
          if (len < 0 || offset + len + padLen > buffer.length) {
            throw new Error('Truncated OSC blob payload');
          }
          args.push({ type: 'b', value: Buffer.from(buffer.subarray(offset, offset + len)) });
          offset += len + padLen;
          break;
        }
        case 'T':
          args.push({ type: 'T', value: true });
          break;
        case 'F':
          args.push({ type: 'F', value: false });
          break;
        default:
          throw new Error(`Unsupported OSC type tag: '${tag}'`);
      }
    }
  }

  return { kind: 'message', address: addrRes.value, args };
}

export interface OscUdpTransportOptions {
  host?: string;
  sendPort?: number;
  listenPort?: number;
  onPacket?: (packet: OscPacket, rinfo: dgram.RemoteInfo) => void;
  onError?: (err: Error) => void;
}

/**
 * UDP transport for OSC 1.0 messages using Node `node:dgram` with guaranteed idempotent cleanup.
 */
export class OscUdpTransport {
  private socket: dgram.Socket | null = null;
  private bound = false;
  private readonly host: string;
  private readonly sendPort: number;
  private readonly listenPort?: number;
  private readonly onPacket?: (packet: OscPacket, rinfo: dgram.RemoteInfo) => void;
  private readonly onError?: (err: Error) => void;

  constructor(options: OscUdpTransportOptions) {
    this.host = options.host ?? '127.0.0.1';
    this.sendPort = options.sendPort ?? 8000;
    this.listenPort = options.listenPort;
    this.onPacket = options.onPacket;
    this.onError = options.onError;
  }

  public isOpen(): boolean {
    return this.socket !== null && this.bound;
  }

  public getBoundPort(): number | undefined {
    if (!this.socket || !this.bound) return undefined;
    try {
      return this.socket.address().port;
    } catch {
      return undefined;
    }
  }

  public async open(): Promise<{ port: number }> {
    if (this.socket && this.bound) {
      return { port: this.socket.address().port };
    }

    const sock = dgram.createSocket('udp4');
    this.socket = sock;

    sock.on('message', (msg, rinfo) => {
      if (!this.onPacket) return;
      try {
        const packet = decodeOscPacket(msg);
        this.onPacket(packet, rinfo);
      } catch (err) {
        this.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    });

    sock.on('error', (err) => {
      this.onError?.(err);
    });

    await new Promise<void>((resolve, reject) => {
      const onErr = (err: Error) => {
        sock.off('listening', onListen);
        this.bound = false;
        if (this.socket === sock) {
          this.socket = null;
        }
        try {
          sock.close();
        } catch {
          // ignore close error on failed bind
        }
        reject(err);
      };
      const onListen = () => {
        sock.off('error', onErr);
        this.bound = true;
        resolve();
      };
      sock.once('error', onErr);
      sock.once('listening', onListen);
      sock.bind(this.listenPort ?? 0, '127.0.0.1');
    });

    return { port: sock.address().port };
  }

  public async sendPacket(
    packet: Buffer | OscPacket,
    targetHost = this.host,
    targetPort = this.sendPort
  ): Promise<void> {
    if (!this.socket || !this.bound) {
      await this.open();
    }
    const buf = Buffer.isBuffer(packet)
      ? packet
      : packet.kind === 'message'
        ? encodeOscMessage(packet.address, packet.args)
        : encodeOscBundle(packet.elements, packet.timetag);

    await new Promise<void>((resolve, reject) => {
      this.socket!.send(buf, targetPort, targetHost, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  public async sendMessage(
    address: string,
    args: readonly OscArg[] = [],
    targetHost = this.host,
    targetPort = this.sendPort
  ): Promise<void> {
    return this.sendPacket(encodeOscMessage(address, args), targetHost, targetPort);
  }

  public async close(): Promise<void> {
    const sock = this.socket;
    this.socket = null;
    this.bound = false;
    if (!sock) return;

    await new Promise<void>((resolve) => {
      try {
        sock.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}
