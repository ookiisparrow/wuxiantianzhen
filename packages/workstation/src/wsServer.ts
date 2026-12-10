import crypto from "node:crypto";
import type http from "node:http";
import type { Duplex } from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const MAX_WS_BUFFER_BYTES = 4 * 1024 * 1024;

function encodeTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const len = payload.length;
  if (len < 126) {
    const header = Buffer.alloc(2);
    header[0] = 0x81; // FIN + text opcode
    header[1] = len;
    return Buffer.concat([header, payload]);
  }
  if (len < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([header, payload]);
}

function encodePongFrame(payload: Buffer): Buffer {
  const len = Math.min(payload.length, 125);
  const header = Buffer.alloc(2);
  header[0] = 0x8a; // FIN + pong
  header[1] = len;
  return Buffer.concat([header, payload.subarray(0, len)]);
}

/**
 * 零依赖轻量 RFC 6455 WebSocket 广播中心，供 `packages/admin` 单屏实时接收工作站自动驾驶态势与 L3 异常卡片。
 */
export class MinimalWsHub {
  private readonly clients = new Set<Duplex>();
  private readonly onMessage?: (msg: string, socket: Duplex) => void;

  constructor(opts?: { onMessage?: (msg: string, socket: Duplex) => void }) {
    this.onMessage = opts?.onMessage;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  handleUpgrade(req: http.IncomingMessage, socket: Duplex, initialPayload?: string): boolean {
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string" || !key.trim()) {
      socket.destroy();
      return false;
    }
    const accept = crypto.createHash("sha1").update(key.trim() + WS_GUID).digest("base64");
    const responseHeaders = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      "",
    ].join("\r\n");
    socket.write(responseHeaders);
    this.clients.add(socket);

    if (initialPayload) {
      try { socket.write(encodeTextFrame(initialPayload)); } catch {}
    }

    let recvBuf = Buffer.alloc(0);
    const abortOversizedSocket = () => {
      recvBuf = Buffer.alloc(0);
      this.clients.delete(socket);
      socket.destroy();
    };
    socket.on("data", (chunk: Buffer) => {
      if (recvBuf.length + chunk.length > MAX_WS_BUFFER_BYTES) {
        abortOversizedSocket();
        return;
      }
      recvBuf = Buffer.concat([recvBuf, chunk]);
      while (recvBuf.length >= 2) {
        const opcode = recvBuf[0]! & 0x0f;
        const masked = (recvBuf[1]! & 0x80) !== 0;
        let payloadLen = recvBuf[1]! & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (recvBuf.length < 4) return;
          payloadLen = recvBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (recvBuf.length < 10) return;
          const bigLen = recvBuf.readBigUInt64BE(2);
          if (bigLen > BigInt(MAX_WS_BUFFER_BYTES)) {
            abortOversizedSocket();
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }
        if (payloadLen > MAX_WS_BUFFER_BYTES) {
          abortOversizedSocket();
          return;
        }
        const maskLen = masked ? 4 : 0;
        if (recvBuf.length < offset + maskLen + payloadLen) return;

        const maskKey = masked ? recvBuf.subarray(offset, offset + 4) : null;
        const rawPayload = Buffer.from(recvBuf.subarray(offset + maskLen, offset + maskLen + payloadLen));
        recvBuf = recvBuf.subarray(offset + maskLen + payloadLen);

        if (maskKey) {
          for (let i = 0; i < rawPayload.length; i++) {
            rawPayload[i] = rawPayload[i]! ^ maskKey[i % 4]!;
          }
        }
        if (opcode === 0x08) {
          this.clients.delete(socket);
          socket.end();
          return;
        }
        if (opcode === 0x09) {
          try { socket.write(encodePongFrame(rawPayload)); } catch {}
          continue;
        }
        if (opcode === 0x01 && this.onMessage) {
          this.onMessage(rawPayload.toString("utf8"), socket);
        }
      }
    });

    const cleanup = () => { this.clients.delete(socket); };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
    return true;
  }

  broadcastJson(payload: unknown): void {
    if (this.clients.size === 0) return;
    const frame = encodeTextFrame(JSON.stringify(payload));
    for (const client of this.clients) {
      if (client.destroyed) {
        this.clients.delete(client);
        continue;
      }
      try {
        client.write(frame);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  closeAll(): void {
    for (const c of this.clients) {
      try { c.end(); } catch {}
    }
    this.clients.clear();
  }
}
