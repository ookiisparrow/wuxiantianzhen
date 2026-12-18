import crypto from "node:crypto";
import type http from "node:http";
import type { Duplex } from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const MAX_WS_BUFFER_BYTES = 4 * 1024 * 1024;

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const header = Buffer.alloc(len < 126 ? 2 : len < 65536 ? 4 : 10);
  header[0] = 0x80 | opcode;
  if (len < 126) header[1] = len;
  else if (len < 65536) { header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([header, payload]);
}

export class MinimalWsHub {
  private readonly clients = new Set<Duplex>();
  private readonly onMessage?: (msg: string, socket: Duplex) => void;
  constructor(opts?: { onMessage?: (msg: string, socket: Duplex) => void }) { this.onMessage = opts?.onMessage; }
  get clientCount(): number { return this.clients.size; }

  handleUpgrade(req: http.IncomingMessage, socket: Duplex, initialPayload?: string, head?: Buffer): boolean {
    const cleanup = () => { this.clients.delete(socket); };
    socket.on("error", cleanup);
    socket.on("close", cleanup);
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string" || !key.trim()) { socket.destroy(); return false; }
    const accept = crypto.createHash("sha1").update(key.trim() + WS_GUID).digest("base64");
    try {
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    } catch {
      cleanup();
      try { socket.destroy(); } catch (destroyErr) { console.warn("[wsServer] socket destroy failed:", destroyErr); }
      return false;
    }
    this.clients.add(socket);
    if (initialPayload) try { socket.write(encodeFrame(0x01, Buffer.from(initialPayload, "utf8"))); } catch (err) { console.warn("[wsServer] initial payload write failed:", err); }

    let recvBuf = Buffer.alloc(0);
    const abortOversized = () => { recvBuf = Buffer.alloc(0); this.clients.delete(socket); socket.destroy(); };
    const processChunk = (chunk: Buffer) => {
      if (!chunk || chunk.length === 0) return;
      if (recvBuf.length + chunk.length > MAX_WS_BUFFER_BYTES) return abortOversized();
      recvBuf = Buffer.concat([recvBuf, chunk]);
      while (recvBuf.length >= 2) {
        const opcode = recvBuf[0]! & 0x0f, masked = (recvBuf[1]! & 0x80) !== 0;
        let payloadLen = recvBuf[1]! & 0x7f, offset = 2;
        if (payloadLen === 126) { if (recvBuf.length < 4) return; payloadLen = recvBuf.readUInt16BE(2); offset = 4; }
        else if (payloadLen === 127) {
          if (recvBuf.length < 10) return;
          const bigLen = recvBuf.readBigUInt64BE(2);
          if (bigLen > BigInt(MAX_WS_BUFFER_BYTES)) return abortOversized();
          payloadLen = Number(bigLen); offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (payloadLen > MAX_WS_BUFFER_BYTES) return abortOversized();
        if (recvBuf.length < offset + maskLen + payloadLen) return;
        const maskKey = masked ? recvBuf.subarray(offset, offset + 4) : null;
        const rawPayload = Buffer.from(recvBuf.subarray(offset + maskLen, offset + maskLen + payloadLen));
        recvBuf = recvBuf.subarray(offset + maskLen + payloadLen);
        if (maskKey) for (let i = 0; i < rawPayload.length; i++) rawPayload[i] = rawPayload[i]! ^ maskKey[i % 4]!;
        if (opcode === 0x08) { this.clients.delete(socket); socket.end(); return; }
        if (opcode === 0x09) try { socket.write(encodeFrame(0x0a, rawPayload.subarray(0, Math.min(rawPayload.length, 125)))); } catch (err) { console.warn("[wsServer] pong write failed:", err); }
        else if (opcode === 0x01 && this.onMessage) this.onMessage(rawPayload.toString("utf8"), socket);
      }
    };
    socket.on("data", processChunk);
    if (head && head.length > 0) processChunk(head);
    return true;
  }

  broadcastJson(payload: unknown): void {
    if (this.clients.size === 0) return;
    const frame = encodeFrame(0x01, Buffer.from(JSON.stringify(payload), "utf8"));
    for (const client of this.clients) {
      if (client.destroyed) { this.clients.delete(client); continue; }
      try { client.write(frame); } catch { this.clients.delete(client); }
    }
  }
  closeAll(): void { for (const c of this.clients) try { c.destroy(); } catch (err) { console.warn("[wsServer] client destroy failed:", err); } this.clients.clear(); }
}
